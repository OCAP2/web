package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/OCAP2/extension/v5/pkg/streaming"
	"github.com/OCAP2/web/internal/storage"
	pbv2 "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
	"github.com/go-fuego/fuego"
	"github.com/gorilla/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/proto"
)

func TestStreamingSettingDefaults(t *testing.T) {
	s := Setting{}
	// Verify Streaming field exists and has zero values
	assert.False(t, s.Streaming.Enabled)
	assert.Equal(t, time.Duration(0), s.Streaming.PingInterval)
	assert.Equal(t, time.Duration(0), s.Streaming.PingTimeout)
	// Native v2 recordings keep their v1 JSON copy and fallback.
	assert.False(t, s.Streaming.ProtobufOnly)
	assert.False(t, s.Streaming.DisableV1Fallback)
}

func TestSendStreamPings_StopsOnWriteError(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const interval = 30 * time.Second
		ctx, cancel := context.WithTimeout(t.Context(), 2*interval)
		defer cancel()

		start := time.Now()
		writes := 0
		sendStreamPings(ctx.Done(), interval, func() error {
			writes++
			return errors.New("ping write failed")
		})
		require.NoError(t, ctx.Err(), "the ping loop must stop on the write error")
		require.Equal(t, 1, writes, "the ping loop must not retry a broken transport")
		require.Equal(t, interval, time.Since(start), "the loop stopped at the failed ping")
	})
}

func TestSendStreamPings_StopsWhenDoneCloses(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const interval = 30 * time.Second
		done := make(chan struct{})
		pings := make(chan struct{}, 4)
		stopped := make(chan struct{})
		go func() {
			defer close(stopped)
			sendStreamPings(done, interval, func() error {
				pings <- struct{}{}
				return nil
			})
		}()

		synctest.Wait()
		synctest.Sleep(interval)
		select {
		case <-pings:
		default:
			t.Fatal("the loop should send a ping at its first interval")
		}

		close(done)
		synctest.Wait()
		select {
		case <-stopped:
		default:
			t.Fatal("the loop should stop after done closes")
		}

		synctest.Sleep(2 * interval)
		select {
		case <-pings:
			t.Fatal("the stopped loop must not send another ping")
		default:
		}
	})
}

func TestHandleStream_InvalidStartMetadata(t *testing.T) {
	for _, payload := range []string{`null`, `{}`, `{"mission":null,"world":{}}`, `{"mission":{"MissionName":"Bad","CaptureDelay":0},"world":{"WorldName":"altis"}}`} {
		t.Run(payload, func(t *testing.T) {
			h, mux, _ := newTestStreamHandlerWithRepo(t)
			srv := httptest.NewServer(mux)
			defer srv.Close()
			c, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http")+"/api/v1/stream?secret=test-secret", nil)
			require.NoError(t, err)
			defer c.Close()
			require.NoError(t, c.WriteJSON(map[string]any{"type": "start_mission", "payload": json.RawMessage(payload)}))
			c.SetReadDeadline(time.Now().Add(time.Second))
			_, _, err = c.ReadMessage()
			require.Error(t, err)
			ops, err := h.repoOperation.Select(context.Background(), Filter{})
			require.NoError(t, err)
			require.Empty(t, ops)
		})
	}
}

// dialTestStream connects a producer to the stream endpoint served by mux.
func dialTestStream(t *testing.T, mux http.Handler) *websocket.Conn {
	t.Helper()
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	c, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http")+"/api/v1/stream?secret=test-secret", nil)
	require.NoError(t, err)
	t.Cleanup(func() { c.Close() })
	return c
}

// blockV2Chunks makes the final flush of a recording's v2 chunks fail.
func blockV2Chunks(t *testing.T, dir, filename string) {
	t.Helper()
	chunkDir := filepath.Join(dir, filename, "chunks")
	require.NoError(t, os.Rename(chunkDir, chunkDir+".unavailable"))
	require.NoError(t, os.WriteFile(chunkDir, []byte("blocked"), 0600))
}

// requireSaveRefused waits for the server to close the connection without
// acknowledging end_mission, and returns the operation it marked failed.
func requireSaveRefused(t *testing.T, h *Handler, c *websocket.Conn, filename string) *Operation {
	t.Helper()
	require.NoError(t, c.SetReadDeadline(time.Now().Add(time.Second)))
	_, _, err := c.ReadMessage()
	require.True(t, websocket.IsCloseError(err, websocket.CloseInternalServerErr), "%v", err)
	stored, err := h.repoOperation.GetByFilename(context.Background(), filename)
	require.NoError(t, err)
	require.Equal(t, ConversionStatusFailed, stored.ConversionStatus)
	return stored
}

func TestHandleStream_FinalizationFailureIsNotAcknowledged(t *testing.T) {
	h, mux, dir := newTestStreamHandlerWithRepo(t)
	c := dialTestStream(t, mux)
	sendStartMission(t, c, "Failure", "altis")
	ops, err := h.repoOperation.Select(context.Background(), Filter{})
	require.NoError(t, err)
	require.Len(t, ops, 1)
	// A directory blocks atomic publication of the legacy backup.
	require.NoError(t, os.Mkdir(filepath.Join(dir, ops[0].Filename+".json.gz"), 0755))
	require.NoError(t, c.WriteJSON(map[string]string{"type": "end_mission"}))
	requireSaveRefused(t, h, c, ops[0].Filename)
}

func TestHandleStream_V2FailurePreservesLegacyFallback(t *testing.T) {
	for _, tc := range []struct {
		name         string
		protobufOnly bool // the v1 JSON is written only once v2 failed
	}{{name: "v1 copy"}, {name: "protobuf only", protobufOnly: true}} {
		t.Run(tc.name, func(t *testing.T) {
			h, mux, dir := newTestStreamHandlerWithRepo(t)
			h.setting.Streaming.ProtobufOnly = tc.protobufOnly
			c := dialTestStream(t, mux)
			sendStartMission(t, c, "Fallback", "altis")
			ops, err := h.repoOperation.Select(context.Background(), Filter{})
			require.NoError(t, err)
			require.Len(t, ops, 1)
			blockV2Chunks(t, dir, ops[0].Filename)
			require.NoError(t, c.WriteJSON(map[string]string{"type": "end_mission"}))
			var ack streaming.AckMessage
			require.NoError(t, c.ReadJSON(&ack))
			require.Equal(t, "end_mission", ack.For)
			stored, err := h.repoOperation.GetByFilename(context.Background(), ops[0].Filename)
			require.NoError(t, err)
			require.Equal(t, "json", stored.StorageFormat)
			require.Equal(t, uint32(1), stored.SchemaVersion)
			require.Equal(t, ConversionStatusCompleted, stored.ConversionStatus)
			_, err = storage.NewJSONEngine(dir).GetManifest(context.Background(), stored.Filename)
			require.NoError(t, err)
		})
	}
}

func TestHandleStream_V2AndLegacyFallbackFailureIsNotAcknowledged(t *testing.T) {
	h, mux, dir := newTestStreamHandlerWithRepo(t)
	h.setting.Streaming.ProtobufOnly = true
	c := dialTestStream(t, mux)
	sendStartMission(t, c, "No Fallback Left", "altis")
	ops, err := h.repoOperation.Select(context.Background(), Filter{})
	require.NoError(t, err)
	require.Len(t, ops, 1)
	blockV2Chunks(t, dir, ops[0].Filename)
	require.NoError(t, os.Mkdir(filepath.Join(dir, ops[0].Filename+".json.gz"), 0755))
	require.NoError(t, c.WriteJSON(map[string]string{"type": "end_mission"}))
	requireSaveRefused(t, h, c, ops[0].Filename)
}

func TestHandleStream_V2FailureWithoutFallbackLeavesNoLegacyRecording(t *testing.T) {
	for _, tc := range []struct {
		name         string
		protobufOnly bool // no v1 copy was written before v2 failed
	}{{name: "v1 copy"}, {name: "protobuf only", protobufOnly: true}} {
		t.Run(tc.name, func(t *testing.T) {
			h, mux, dir := newTestStreamHandlerWithRepo(t)
			h.setting.Streaming.ProtobufOnly = tc.protobufOnly
			h.setting.Streaming.DisableV1Fallback = true
			c := dialTestStream(t, mux)
			sendStartMission(t, c, "Fallback", "altis")
			ops, err := h.repoOperation.Select(context.Background(), Filter{})
			require.NoError(t, err)
			require.Len(t, ops, 1)
			blockV2Chunks(t, dir, ops[0].Filename)
			require.NoError(t, c.WriteJSON(map[string]string{"type": "end_mission"}))
			stored := requireSaveRefused(t, h, c, ops[0].Filename)
			require.Equal(t, "protobuf", stored.StorageFormat)
			require.Equal(t, uint32(storage.SchemaVersionV2), stored.SchemaVersion)
			require.NoFileExists(t, filepath.Join(dir, stored.Filename+".json.gz"))
		})
	}
}

func newTestStreamHandler(enabled bool) (*Handler, *http.ServeMux) {
	mux := http.NewServeMux()
	hdlr := &Handler{
		setting: Setting{
			Secret: "test-secret",
			Streaming: Streaming{
				Enabled:      enabled,
				PingInterval: 30 * time.Second,
				PingTimeout:  10 * time.Second,
			},
		},
	}
	mux.HandleFunc("GET /api/v1/stream", hdlr.HandleStream)
	return hdlr, mux
}

func newTestStreamHandlerWithRepo(t *testing.T) (*Handler, *http.ServeMux, string) {
	t.Helper()
	dir := t.TempDir()
	pathDB := filepath.Join(dir, "test.db")
	repo, err := NewRepoOperation(pathDB)
	require.NoError(t, err)
	t.Cleanup(func() { repo.db.Close() })

	mux := http.NewServeMux()
	hdlr := &Handler{
		repoOperation: repo,
		setting: Setting{
			Secret: "test-secret",
			Data:   dir,
			Streaming: Streaming{
				Enabled:      true,
				PingInterval: 30 * time.Second,
				PingTimeout:  10 * time.Second,
			},
		},
	}
	var streams sync.WaitGroup
	mux.HandleFunc("GET /api/v1/stream", func(w http.ResponseWriter, r *http.Request) {
		streams.Add(1)
		defer streams.Done()
		hdlr.HandleStream(w, r)
	})
	t.Cleanup(streams.Wait)
	return hdlr, mux, dir
}

// sendStartMission sends a properly formatted start_mission envelope and reads the ack.
func sendStartMission(t *testing.T, conn *websocket.Conn, missionName, worldName string) {
	t.Helper()
	startPayload, _ := json.Marshal(map[string]any{
		"mission": map[string]any{"MissionName": missionName, "CaptureDelay": 1.0},
		"world":   map[string]any{"WorldName": worldName},
	})
	err := conn.WriteJSON(map[string]any{
		"type":    "start_mission",
		"payload": json.RawMessage(startPayload),
	})
	require.NoError(t, err)
	var ack map[string]string
	err = conn.ReadJSON(&ack)
	require.NoError(t, err)
	require.Equal(t, "start_mission", ack["for"])
}

func TestHandleStream_Disabled(t *testing.T) {
	_, mux := newTestStreamHandler(false)
	srv := httptest.NewServer(mux)
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/v1/stream?secret=test-secret"
	_, resp, err := websocket.DefaultDialer.Dial(wsURL, nil)
	require.Error(t, err)
	assert.Equal(t, http.StatusNotFound, resp.StatusCode)
}

func TestHandleStream_WrongSecret(t *testing.T) {
	_, mux := newTestStreamHandler(true)
	srv := httptest.NewServer(mux)
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/v1/stream?secret=wrong"
	_, resp, err := websocket.DefaultDialer.Dial(wsURL, nil)
	require.Error(t, err)
	assert.Equal(t, http.StatusForbidden, resp.StatusCode)
}

func TestHandleStream_BrowserOriginRejected(t *testing.T) {
	_, mux := newTestStreamHandler(true)
	srv := httptest.NewServer(mux)
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/v1/stream?secret=test-secret"
	_, resp, err := websocket.DefaultDialer.Dial(wsURL, http.Header{"Origin": {"https://evil.example.com"}})
	require.Error(t, err)
	assert.Equal(t, http.StatusForbidden, resp.StatusCode)
}

func TestHandleStream_UpgradeSuccess(t *testing.T) {
	_, mux := newTestStreamHandler(true)
	srv := httptest.NewServer(mux)
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/v1/stream?secret=test-secret"
	conn, resp, err := websocket.DefaultDialer.Dial(wsURL, nil)
	require.NoError(t, err)
	assert.Equal(t, http.StatusSwitchingProtocols, resp.StatusCode)
	conn.Close()
}

func TestHandleStream_StartMissionAck(t *testing.T) {
	_, mux, _ := newTestStreamHandlerWithRepo(t)
	srv := httptest.NewServer(mux)
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/v1/stream?secret=test-secret"
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	require.NoError(t, err)
	defer conn.Close()

	sendStartMission(t, conn, "Test Mission", "altis")
}

func TestHandleStream_EndMissionAckAndClose(t *testing.T) {
	_, mux, _ := newTestStreamHandlerWithRepo(t)
	srv := httptest.NewServer(mux)
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/v1/stream?secret=test-secret"
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	require.NoError(t, err)
	defer conn.Close()

	sendStartMission(t, conn, "Test", "altis")

	// Send some state messages (no payload — will be skipped with a warning)
	for i := 0; i < 5; i++ {
		conn.WriteJSON(map[string]any{"type": "soldier_state"})
	}

	// Send end_mission
	err = conn.WriteJSON(map[string]string{"type": "end_mission"})
	require.NoError(t, err)

	// Read ack
	var ack map[string]string
	err = conn.ReadJSON(&ack)
	require.NoError(t, err)
	assert.Equal(t, "ack", ack["type"])
	assert.Equal(t, "end_mission", ack["for"])

	// Connection should be closed by server — next read should fail
	_, _, err = conn.ReadMessage()
	assert.Error(t, err)
}

func TestHandleStream_EndMissionTagOverride(t *testing.T) {
	cases := []struct {
		name     string
		startTag string
		endTag   string // "" sends a null payload (no override)
		wantTag  string
	}{
		{"save-time override wins", "coop", "override", "override"},
		{"null payload keeps mission-start tag", "coop", "", "coop"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h, mux, dir := newTestStreamHandlerWithRepo(t)
			srv := httptest.NewServer(mux)
			defer srv.Close()

			wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/v1/stream?secret=test-secret"
			conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
			require.NoError(t, err)
			defer conn.Close()

			startPayload, _ := json.Marshal(map[string]any{
				"mission": map[string]any{"MissionName": "TagOp", "CaptureDelay": 1.0, "Tag": tc.startTag},
				"world":   map[string]any{"WorldName": "altis"},
			})
			require.NoError(t, conn.WriteJSON(map[string]any{"type": "start_mission", "payload": json.RawMessage(startPayload)}))
			var ack map[string]string
			require.NoError(t, conn.ReadJSON(&ack))
			require.Equal(t, "start_mission", ack["for"])

			var endPayload json.RawMessage
			if tc.endTag != "" {
				endPayload = json.RawMessage(`{"tag":"` + tc.endTag + `"}`)
			} else {
				endPayload = json.RawMessage(`null`)
			}
			require.NoError(t, conn.WriteJSON(map[string]any{"type": "end_mission", "payload": endPayload}))
			require.NoError(t, conn.ReadJSON(&ack))
			require.Equal(t, "end_mission", ack["for"])

			ops, err := h.repoOperation.Select(context.Background(), Filter{})
			require.NoError(t, err)
			require.Len(t, ops, 1)
			assert.Equal(t, tc.wantTag, ops[0].Tag)

			// The v2 manifest must carry the same tag as the operation row.
			data, err := os.ReadFile(filepath.Join(dir, ops[0].Filename, "manifest.pb"))
			require.NoError(t, err)
			var m pbv2.Manifest
			require.NoError(t, proto.Unmarshal(data, &m))
			require.NotNil(t, m.Mission)
			assert.Equal(t, tc.wantTag, m.Mission.Tag)
		})
	}
}

func TestHandleStream_UnknownTypesAccepted(t *testing.T) {
	_, mux := newTestStreamHandler(true)
	srv := httptest.NewServer(mux)
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/v1/stream?secret=test-secret"
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	require.NoError(t, err)
	defer conn.Close()

	// Send unknown message types — should not error
	err = conn.WriteJSON(map[string]string{"type": "unknown_type_1"})
	require.NoError(t, err)
	err = conn.WriteJSON(map[string]string{"type": "unknown_type_2"})
	require.NoError(t, err)

	// Send end_mission to cleanly close
	conn.WriteJSON(map[string]string{"type": "end_mission"})
	var ack map[string]string
	err = conn.ReadJSON(&ack)
	require.NoError(t, err)
	assert.Equal(t, "end_mission", ack["for"])
}

func TestHandleStream_InvalidJSON(t *testing.T) {
	_, mux, _ := newTestStreamHandlerWithRepo(t)
	srv := httptest.NewServer(mux)
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/v1/stream?secret=test-secret"
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	require.NoError(t, err)

	// Send invalid JSON — should be skipped, not crash
	err = conn.WriteMessage(websocket.TextMessage, []byte("not json"))
	require.NoError(t, err)

	// Server should still be alive — send valid start_mission
	sendStartMission(t, conn, "Test", "altis")

	// Close and wait for finalization to complete before TempDir cleanup.
	conn.Close()
	time.Sleep(200 * time.Millisecond)
}

func TestHandleStream_NormalClose(t *testing.T) {
	_, mux := newTestStreamHandler(true)
	srv := httptest.NewServer(mux)
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/v1/stream?secret=test-secret"
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	require.NoError(t, err)

	// Send a proper WebSocket close frame (triggers normal close path)
	err = conn.WriteMessage(websocket.CloseMessage,
		websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""))
	require.NoError(t, err)
	conn.Close()
}

func TestHandleStream_ZeroConfigFallbacks(t *testing.T) {
	mux := http.NewServeMux()
	hdlr := &Handler{
		setting: Setting{
			Secret: "test-secret",
			Streaming: Streaming{
				Enabled: true,
				// PingInterval and PingTimeout intentionally zero
			},
		},
	}
	mux.HandleFunc("GET /api/v1/stream", hdlr.HandleStream)

	srv := httptest.NewServer(mux)
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/v1/stream?secret=test-secret"
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	require.NoError(t, err)
	defer conn.Close()

	// Verify connection works with fallback values
	err = conn.WriteJSON(map[string]string{"type": "end_mission"})
	require.NoError(t, err)
	var ack map[string]string
	err = conn.ReadJSON(&ack)
	require.NoError(t, err)
	assert.Equal(t, "end_mission", ack["for"])
}

func TestNewHandler_StreamRouteRegistered(t *testing.T) {
	dir := t.TempDir()
	pathDB := filepath.Join(dir, "test.db")
	repo, err := NewRepoOperation(pathDB)
	require.NoError(t, err)
	defer repo.db.Close()
	repoMarker, _ := NewRepoMarker(filepath.Join(dir, "markers"))
	repoAmmo, _ := NewRepoAmmo(filepath.Join(dir, "ammo"))

	s := fuego.NewServer(fuego.WithoutStartupMessages(), fuego.WithoutAutoGroupTags(), fuego.WithSecurity(OpenAPISecuritySchemes))
	NewHandler(s, repo, repoMarker, repoAmmo, Setting{PrefixURL: "/sub/"})

	// Verify the stream route is accessible by making a request
	ts := httptest.NewServer(s.Mux)
	defer ts.Close()

	// The stream endpoint should respond (even if not upgraded) — 404 because streaming disabled
	resp, err := http.Get(ts.URL + "/sub/api/v1/stream")
	require.NoError(t, err)
	defer resp.Body.Close()
	// With streaming disabled (default), should get 404
	assert.Equal(t, http.StatusNotFound, resp.StatusCode)
}

func TestHandleStream_FullLifecycle(t *testing.T) {
	t.Run("v1 copy", func(t *testing.T) { testStreamFullLifecycle(t, false) })
	t.Run("protobuf only", func(t *testing.T) { testStreamFullLifecycle(t, true) })
}

func testStreamFullLifecycle(t *testing.T, protobufOnly bool) {
	hdlr, e, dir := newTestStreamHandlerWithRepo(t)
	hdlr.setting.Streaming.ProtobufOnly = protobufOnly
	srv := httptest.NewServer(e)
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/v1/stream?secret=test-secret"
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	require.NoError(t, err)
	defer conn.Close()

	// Send start_mission with envelope format
	startPayload, _ := json.Marshal(map[string]any{
		"mission": map[string]any{
			"MissionName":  "Lifecycle Test",
			"CaptureDelay": 1.0,
			"Tag":          "TvT",
		},
		"world": map[string]any{
			"WorldName": "altis",
		},
	})
	conn.WriteJSON(map[string]any{
		"type":    "start_mission",
		"payload": json.RawMessage(startPayload),
	})
	var ack map[string]string
	conn.ReadJSON(&ack)
	require.Equal(t, "start_mission", ack["for"])

	// Send add_soldier
	solPayload, _ := json.Marshal(map[string]any{
		"ID": 1, "JoinFrame": 0, "OcapType": "unit",
		"UnitName": "TestPlayer", "Side": "WEST",
		"GroupID": "Alpha", "IsPlayer": true,
	})
	conn.WriteJSON(map[string]any{"type": "add_soldier", "payload": json.RawMessage(solPayload)})

	// Send soldier states
	for i := 0; i < 3; i++ {
		stPayload, _ := json.Marshal(map[string]any{
			"SoldierID": 1, "CaptureFrame": i,
			"Position": map[string]any{"x": 100 + i, "y": 200, "z": 10},
			"Bearing":  90, "Lifestate": 0, "IsPlayer": true,
			"UnitName": "TestPlayer", "GroupID": "Alpha", "Side": "WEST",
		})
		conn.WriteJSON(map[string]any{"type": "soldier_state", "payload": json.RawMessage(stPayload)})
	}

	// Send end_mission
	conn.WriteJSON(map[string]any{"type": "end_mission", "payload": json.RawMessage("{}")})
	conn.ReadJSON(&ack)
	require.Equal(t, "end_mission", ack["for"])

	// Verify operation was stored in DB
	ops, err := hdlr.repoOperation.Select(context.Background(), Filter{})
	require.NoError(t, err)
	require.Len(t, ops, 1, "finalization must update the streaming row")
	op := ops[0]
	assert.Equal(t, "Lifecycle Test", op.MissionName)
	assert.Equal(t, "altis", op.WorldName)
	assert.Equal(t, ConversionStatusCompleted, op.ConversionStatus)
	assert.Equal(t, "protobuf", op.StorageFormat)
	assert.Equal(t, uint32(storage.SchemaVersionV2), op.SchemaVersion)
	assert.Equal(t, 1, op.PlayerCount)
	assert.Equal(t, 1, op.SideComposition["WEST"].Players)
	assert.FileExists(t, filepath.Join(dir, op.Filename, "manifest.pb"))
	if protobufOnly {
		assert.NoFileExists(t, filepath.Join(dir, op.Filename, "manifest.json"))
		assert.NoFileExists(t, filepath.Join(dir, op.Filename+".json.gz"))
	} else {
		assert.FileExists(t, filepath.Join(dir, op.Filename, "manifest.json"))
		legacy, err := storage.NewJSONEngine(dir).GetManifest(context.Background(), op.Filename)
		require.NoError(t, err, "the v1 JSON copy shares the recording's storage key")
		assert.Equal(t, "Lifecycle Test", legacy.MissionName)
		// Legacy JSON uses entity IDs as array indexes, including empty slots.
		require.Len(t, legacy.Entities, 2)
		assert.Equal(t, uint32(1), legacy.Entities[1].ID)
		assert.Equal(t, "TestPlayer", legacy.Entities[1].Name)
	}

	// Upstream's revision-based backfill must not replace freshly finalized stats.
	backfill, err := hdlr.repoOperation.SelectStatsBackfill(context.Background())
	require.NoError(t, err)
	assert.Empty(t, backfill)
}

func TestHandleStream_CrashDisconnectFinalizes(t *testing.T) {
	h, e, dir := newTestStreamHandlerWithRepo(t)
	srv := httptest.NewServer(e)
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/v1/stream?secret=test-secret"
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	require.NoError(t, err)

	// Start mission
	sendStartMission(t, conn, "Crash Test", "altis")

	// Send some data
	solPayload, _ := json.Marshal(map[string]any{
		"ID": 1, "JoinFrame": 0, "OcapType": "unit", "UnitName": "P1", "Side": "WEST",
	})
	conn.WriteJSON(map[string]any{"type": "add_soldier", "payload": json.RawMessage(solPayload)})

	stPayload, _ := json.Marshal(map[string]any{
		"SoldierID": 1, "CaptureFrame": 0,
		"Position": map[string]any{"x": 100, "y": 200, "z": 10},
	})
	conn.WriteJSON(map[string]any{"type": "soldier_state", "payload": json.RawMessage(stPayload)})

	// Simulate crash: just close without end_mission
	conn.Close()

	// A legacy producer disconnect still publishes a partial recording.
	require.Eventually(t, func() bool {
		ops, err := h.repoOperation.Select(context.Background(), Filter{})
		return err == nil && len(ops) == 1 && ops[0].ConversionStatus == ConversionStatusCompleted
	}, time.Second, time.Millisecond)
	ops, err := h.repoOperation.Select(context.Background(), Filter{})
	require.NoError(t, err)
	require.Len(t, ops, 1)
	require.FileExists(t, filepath.Join(dir, ops[0].Filename, "manifest.pb"))
	require.FileExists(t, filepath.Join(dir, ops[0].Filename+".json.gz"))
}
