package server

import (
	"bytes"
	"context"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/OCAP2/web/internal/storage"
	pbv2 "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
	"github.com/go-fuego/fuego"
	"github.com/gorilla/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/proto"
)

func TestStream_UsesMissionMakerDisplayNameWithPBOFallback(t *testing.T) {
	cases := []struct {
		name            string
		missionPayload  map[string]any
		wantDisplayName string
		wantRawPBO      string
	}{
		{
			name: "prefers briefingName over PBO missionName",
			missionPayload: map[string]any{
				"MissionName":  "op_alpha_v1",
				"BriefingName": "Operation Alpha",
				"CaptureDelay": 1.0,
				"Tag":          "COOP",
			},
			wantDisplayName: "Operation Alpha",
			wantRawPBO:      "op_alpha_v1",
		},
		{
			name: "uses description.ext onLoadName when briefingName defaults to PBO name",
			missionPayload: map[string]any{
				"MissionName":  "op_bravo_v2",
				"BriefingName": "op_bravo_v2",
				"OnLoadName":   "Operation Bravo",
				"CaptureDelay": 1.0,
				"Tag":          "COOP",
			},
			wantDisplayName: "Operation Bravo",
			wantRawPBO:      "op_bravo_v2",
		},
		{
			name: "falls back to PBO missionName when display names are absent",
			missionPayload: map[string]any{
				"MissionName":  "op_charlie_v1",
				"CaptureDelay": 1.0,
				"Tag":          "COOP",
			},
			wantDisplayName: "op_charlie_v1",
			wantRawPBO:      "op_charlie_v1",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			hdlr, e, dir := newTestStreamHandlerWithRepo(t)
			srv := httptest.NewServer(e)
			defer srv.Close()

			wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/v1/stream?secret=test-secret"
			conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
			require.NoError(t, err)
			defer conn.Close()

			startPayload, err := json.Marshal(map[string]any{
				"mission": tc.missionPayload,
				"world":   map[string]any{"WorldName": "altis"},
			})
			require.NoError(t, err)
			require.NoError(t, conn.WriteJSON(map[string]any{
				"type":    "start_mission",
				"payload": json.RawMessage(startPayload),
			}))

			var ack map[string]string
			require.NoError(t, conn.ReadJSON(&ack))
			require.Equal(t, "start_mission", ack["for"])

			// While streaming, the row already shows the mission maker's display name.
			liveOps, err := hdlr.repoOperation.Select(context.Background(), Filter{})
			require.NoError(t, err)
			require.Len(t, liveOps, 1)
			assert.Equal(t, tc.wantDisplayName, liveOps[0].MissionName)

			require.NoError(t, conn.WriteJSON(map[string]any{
				"type":    "end_mission",
				"payload": json.RawMessage("{}"),
			}))
			require.NoError(t, conn.ReadJSON(&ack))
			require.Equal(t, "end_mission", ack["for"])

			ops, err := hdlr.repoOperation.Select(context.Background(), Filter{})
			require.NoError(t, err)
			require.Len(t, ops, 1)
			assert.Equal(t, tc.wantDisplayName, ops[0].MissionName)

			legacy, err := storage.NewJSONEngine(dir).GetManifest(context.Background(), ops[0].Filename)
			require.NoError(t, err)
			assert.Equal(t, tc.wantDisplayName, legacy.MissionName)

			rawManifest, err := os.ReadFile(filepath.Join(dir, ops[0].Filename, "manifest.pb"))
			require.NoError(t, err)
			var pbManifest pbv2.Manifest
			require.NoError(t, proto.Unmarshal(rawManifest, &pbManifest))
			require.NotNil(t, pbManifest.Mission)
			assert.Equal(t, tc.wantRawPBO, pbManifest.Mission.MissionName)
		})
	}
}

func TestStoreOperation_ResolvesMissionDisplayName(t *testing.T) {
	cases := []struct {
		name   string
		fields map[string]string
		want   string
	}{
		{
			name: "briefingName overrides PBO missionName",
			fields: map[string]string{
				"missionName":  "op_delta_v1",
				"briefingName": "Operation Delta",
			},
			want: "Operation Delta",
		},
		{
			name: "onLoadName overrides PBO missionName when briefingName matches PBO",
			fields: map[string]string{
				"missionName":  "op_echo_v1",
				"briefingName": "op_echo_v1",
				"onLoadName":   "Operation Echo",
			},
			want: "Operation Echo",
		},
		{
			name: "falls back to PBO missionName",
			fields: map[string]string{
				"missionName": "op_foxtrot_v1",
			},
			want: "op_foxtrot_v1",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			hdlr, _, _ := newTestStreamHandlerWithRepo(t)
			body := &bytes.Buffer{}
			w := multipart.NewWriter(body)
			require.NoError(t, w.WriteField("secret", "test-secret"))
			require.NoError(t, w.WriteField("worldName", "altis"))
			require.NoError(t, w.WriteField("missionDuration", "120"))
			require.NoError(t, w.WriteField("filename", "op_test.json"))
			for k, v := range tc.fields {
				require.NoError(t, w.WriteField(k, v))
			}
			part, err := w.CreateFormFile("file", "op_test.json")
			require.NoError(t, err)
			_, err = part.Write([]byte(`{"worldName":"altis","missionName":"op_test","endFrame":1,"captureDelay":1,"entities":[],"events":[]}`))
			require.NoError(t, err)
			require.NoError(t, w.Close())

			req := httptest.NewRequest(http.MethodPost, "/api/v1/operations/add", body)
			req.Header.Set("Content-Type", w.FormDataContentType())
			rec := httptest.NewRecorder()
			hdlr.StoreOperation(rec, req)
			require.Equal(t, http.StatusOK, rec.Code)

			ops, err := hdlr.repoOperation.Select(context.Background(), Filter{})
			require.NoError(t, err)
			require.Len(t, ops, 1)
			assert.Equal(t, tc.want, ops[0].MissionName)
		})
	}
}

func TestStream_LongDisplayNameSavesV1CopyThroughPrefixedMux(t *testing.T) {
	dir := t.TempDir()
	dataDir := filepath.Join(dir, "data")
	markersDir := filepath.Join(dir, "markers")
	ammoDir := filepath.Join(dir, "ammo")
	for _, sub := range []string{dataDir, markersDir, ammoDir} {
		require.NoError(t, os.MkdirAll(sub, 0755))
	}

	repo, err := NewRepoOperation(filepath.Join(dir, "data.db"))
	require.NoError(t, err)
	t.Cleanup(func() { _ = repo.db.Close() })
	repoMarker, err := NewRepoMarker(markersDir)
	require.NoError(t, err)
	repoAmmo, err := NewRepoAmmo(ammoDir)
	require.NoError(t, err)

	const streamSecret = "synthetic-long-title-secret"
	setting := Setting{
		PrefixURL: "/ocap",
		Secret:    streamSecret,
		Data:      dataDir,
		Auth:      Auth{SessionTTL: time.Hour, SessionSecret: testSessionSecret},
		Streaming: Streaming{Enabled: true, ProtobufOnly: false},
	}
	fuegoSrv := fuego.NewServer(fuego.WithoutStartupMessages(), fuego.WithoutAutoGroupTags(), fuego.WithSecurity(OpenAPISecuritySchemes))
	NewHandler(fuegoSrv, repo, repoMarker, repoAmmo, setting)

	srv := httptest.NewServer(fuegoSrv.Mux)
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ocap/api/v1/stream?secret=" + streamSecret
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	require.NoError(t, err)
	defer conn.Close()

	// 228-byte description.ext onLoadName alongside a short PBO missionName.
	longTitle := strings.Repeat("Operation Dunes ", 14) + "XXXX"
	require.Len(t, longTitle, 228)

	startPayload, err := json.Marshal(map[string]any{
		"mission": map[string]any{
			"MissionName":  "op_dunes",
			"BriefingName": "op_dunes",
			"OnLoadName":   longTitle,
			"CaptureDelay": 1.0,
			"Tag":          "COOP",
		},
		"world": map[string]any{"WorldName": "altis"},
	})
	require.NoError(t, err)
	require.NoError(t, conn.WriteJSON(map[string]any{
		"type":    "start_mission",
		"payload": json.RawMessage(startPayload),
	}))

	var ack map[string]string
	require.NoError(t, conn.ReadJSON(&ack))
	require.Equal(t, "ack", ack["type"])
	require.Equal(t, "start_mission", ack["for"])

	solPayload, err := json.Marshal(map[string]any{
		"ID": 1, "JoinFrame": 0, "OcapType": "unit",
		"UnitName": "Scout", "Side": "WEST", "GroupID": "Alpha", "IsPlayer": true,
	})
	require.NoError(t, err)
	require.NoError(t, conn.WriteJSON(map[string]any{"type": "add_soldier", "payload": json.RawMessage(solPayload)}))

	require.NoError(t, conn.WriteJSON(map[string]any{"type": "end_mission", "payload": json.RawMessage("{}")}))
	require.NoError(t, conn.ReadJSON(&ack))
	require.Equal(t, "ack", ack["type"])
	require.Equal(t, "end_mission", ack["for"])

	ops, err := repo.Select(context.Background(), Filter{})
	require.NoError(t, err)
	require.Len(t, ops, 1)
	op := ops[0]
	assert.Equal(t, ConversionStatusCompleted, op.ConversionStatus)
	assert.Equal(t, longTitle, op.MissionName)
	assert.LessOrEqual(t, len(op.Filename)+len(".json.gz"), 255)
	assert.FileExists(t, filepath.Join(dataDir, op.Filename, "manifest.pb"))
	assert.FileExists(t, filepath.Join(dataDir, op.Filename+".json.gz"))

	legacy, err := storage.NewJSONEngine(dataDir).GetManifest(context.Background(), op.Filename)
	require.NoError(t, err)
	assert.Equal(t, longTitle, legacy.MissionName)

	// Confirm the prefixed operations list endpoint serves the full display title.
	viewerToken, err := NewJWTManager(setting.Auth.SessionSecret, setting.Auth.SessionTTL).Create("synthetic-viewer", WithRole("viewer"))
	require.NoError(t, err)
	listReq, err := http.NewRequest(http.MethodGet, srv.URL+"/ocap/api/v1/operations", nil)
	require.NoError(t, err)
	listReq.Header.Set("Authorization", "Bearer "+viewerToken)
	resp, err := http.DefaultClient.Do(listReq)
	require.NoError(t, err)
	defer resp.Body.Close()
	require.Equal(t, http.StatusOK, resp.StatusCode)
	var listed []Operation
	require.NoError(t, json.NewDecoder(resp.Body).Decode(&listed))
	require.Len(t, listed, 1)
	assert.Equal(t, longTitle, listed[0].MissionName)
}
