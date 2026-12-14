package conversion

// The agent API's recording tools against the real worker and database.

import (
	"compress/gzip"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/OCAP2/extension/v5/pkg/core"
	"github.com/OCAP2/web/internal/ingestion"
	"github.com/OCAP2/web/internal/server"
	pbv2 "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
	"github.com/go-fuego/fuego"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/proto"
)

const agentTestKey = "synthetic-admin-key-0001"

type agentServer struct {
	t      *testing.T
	mux    http.Handler
	repo   *server.RepoOperation
	worker *Worker
	data   string
	db     string
}

type agentAnswer struct {
	OK      bool            `json:"ok"`
	Summary string          `json:"summary"`
	Data    json.RawMessage `json:"data"`
	Error   *struct {
		Code string `json:"code"`
	} `json:"error"`
}

func newAgentServer(t *testing.T) *agentServer {
	t.Helper()
	dir := t.TempDir()
	data := filepath.Join(dir, "data")
	for _, d := range []string{data, filepath.Join(dir, "markers"), filepath.Join(dir, "ammo")} {
		require.NoError(t, os.MkdirAll(d, 0o755))
	}
	db := filepath.Join(dir, "operations.db")
	repo, err := server.NewRepoOperation(db)
	require.NoError(t, err)
	t.Cleanup(func() { _ = repo.Close() })
	markers, err := server.NewRepoMarker(filepath.Join(dir, "markers"))
	require.NoError(t, err)
	ammo, err := server.NewRepoAmmo(filepath.Join(dir, "ammo"))
	require.NoError(t, err)
	worker := NewWorker(repo, Config{DataDir: data, ChunkSize: 10})
	app := fuego.NewServer(fuego.WithoutStartupMessages(), fuego.WithoutAutoGroupTags(), fuego.WithSecurity(server.OpenAPISecuritySchemes))
	server.NewHandler(app, repo, markers, ammo, server.Setting{
		Secret: "synthetic-test-secret", Data: data,
		Auth: server.Auth{Mode: "public", SessionTTL: time.Hour},
		API:  server.APIConfig{Enabled: true, AdminKeys: []string{agentTestKey}},
	}, server.WithRecordingWorker(worker))
	return &agentServer{t: t, mux: app.Mux, repo: repo, worker: worker, data: data, db: db}
}

func (a *agentServer) call(tool string, args map[string]any) (int, agentAnswer) {
	a.t.Helper()
	body, err := json.Marshal(args)
	require.NoError(a.t, err)
	req := httptest.NewRequest(http.MethodPost, "/api/v1/agent/tools/"+tool, strings.NewReader(string(body)))
	req.Header.Set("Authorization", "Bearer "+agentTestKey)
	rec := httptest.NewRecorder()
	a.mux.ServeHTTP(rec, req)
	var answer agentAnswer
	require.NoError(a.t, json.Unmarshal(rec.Body.Bytes(), &answer), rec.Body.String())
	return rec.Code, answer
}

func (a *agentServer) exec(statement string, args ...any) {
	a.t.Helper()
	db, err := sql.Open("sqlite3", a.db)
	require.NoError(a.t, err)
	defer db.Close()
	_, err = db.Exec(statement, args...)
	require.NoError(a.t, err)
}

func (a *agentServer) store(op server.Operation) server.Operation {
	a.t.Helper()
	require.NoError(a.t, a.repo.Store(a.t.Context(), &op))
	return op
}

func (a *agentServer) status(op server.Operation) string {
	a.t.Helper()
	got, err := a.repo.GetByID(a.t.Context(), strconv.FormatInt(op.ID, 10))
	require.NoError(a.t, err)
	return got.ConversionStatus
}

// writeJSON stores a synthetic v1 recording: a unit at the map's corner, one
// without coordinates, and one that leaves and comes back.
func (a *agentServer) writeJSON(filename string) {
	a.t.Helper()
	f, err := os.Create(filepath.Join(a.data, filename+".json.gz"))
	require.NoError(a.t, err)
	zw := gzip.NewWriter(f)
	_, err = zw.Write([]byte(`{"worldName": "altis", "missionName": "Synthetic", "endFrame": 3, "captureDelay": 1,
		"entities": [
			{"id": 1, "type": "unit", "name": "Corner", "side": "WEST", "isPlayer": 1, "startFrameNum": 0, "positions": [
				[[0, 0, 0], 0, 1, 0, "Corner", 1], [[0, 0, 0], 0, 1, 0, "Corner", 1], [[0, 0, 0], 0, 1, 0, "Corner", 1], [[0, 0, 0], 0, 1, 0, "Corner", 1]]},
			{"id": 2, "type": "unit", "name": "Nowhere", "side": "WEST", "isPlayer": 1, "startFrameNum": 0, "positions": [
				[[], 0, 1, 0, "Nowhere", 1], [[], 0, 1, 0, "Nowhere", 1], [[], 0, 1, 0, "Nowhere", 1], [[], 0, 1, 0, "Nowhere", 1]]},
			{"id": 3, "type": "unit", "name": "Back", "side": "EAST", "isPlayer": 1, "startFrameNum": 0, "positions": [
				[[100, 100, 0], 0, 1, 0, "Back", 1], [[], 0, 1, 0, "Back", 1], [[], 0, 1, 0, "Back", 1], [[300, 300, 0], 0, 1, 0, "Back", 1]]}
		],
		"events": [[1, "chat", "#login hunter2", "Corner", "Global"]], "Markers": []}`))
	require.NoError(a.t, err)
	require.NoError(a.t, zw.Close())
	require.NoError(a.t, f.Close())
}

type agentUnits struct {
	Units []struct {
		ID   uint32  `json:"id"`
		Name string  `json:"name"`
		X    float64 `json:"x"`
	} `json:"units"`
}

func (a *agentServer) positions(op server.Operation, frame int) map[uint32]float64 {
	a.t.Helper()
	status, answer := a.call("positions_at", map[string]any{"id": op.ID, "frame": frame})
	require.Equal(a.t, http.StatusOK, status, string(answer.Data))
	var got agentUnits
	require.NoError(a.t, json.Unmarshal(answer.Data, &got))
	units := map[uint32]float64{}
	for _, u := range got.Units {
		units[u.ID] = u.X
	}
	return units
}

// While a failed upload waits to be rolled back its recording is not read.
// The tools say so, and read it once the rollback is done: nothing about the
// skipped read is remembered.
func TestAgentToolsDuringUploadRecovery(t *testing.T) {
	a := newAgentServer(t)
	op := a.store(server.Operation{WorldName: "altis", MissionName: "Synthetic", Filename: "mission", Date: "2026-01-01",
		StorageFormat: "json", ConversionStatus: server.ConversionStatusCompleted})
	a.writeJSON("mission")
	calls := map[string]map[string]any{
		"analyze_recording": {"id": op.ID},
		"recording_events":  {"id": op.ID},
		"player_timeline":   {"id": op.ID, "name": "Corner"},
		"positions_at":      {"id": op.ID, "frame": 0},
	}

	a.exec(`INSERT INTO upload_swaps (filename, stage) VALUES (?, ?)`, "mission", "upload-synthetic")
	for tool, args := range calls {
		for range 2 {
			status, answer := a.call(tool, args)
			require.Equal(t, http.StatusConflict, status, tool)
			require.NotNil(t, answer.Error, tool)
			assert.Equal(t, "recording_unavailable", answer.Error.Code, tool)
		}
	}
	_, err := a.worker.AnalyzeRecording(t.Context(), op)
	require.ErrorIs(t, err, server.ErrRecordingUnavailable)

	a.exec(`DELETE FROM upload_swaps`)
	for tool, args := range calls {
		status, answer := a.call(tool, args)
		assert.Equal(t, http.StatusOK, status, "%s: %s", tool, answer.Summary)
	}

	replaced := op
	replaced.ID += 100
	_, err = a.worker.RecordingManifest(t.Context(), replaced)
	require.ErrorIs(t, err, server.ErrRecordingUnavailable)
	_, err = a.worker.FrameStates(t.Context(), replaced, 0)
	require.ErrorIs(t, err, server.ErrRecordingUnavailable)
}

// positions_at places what playback draws: a unit at (0, 0) is there, one
// without coordinates is not, and a unit that rejoined is back.
func TestAgentPositionsFollowPlayback(t *testing.T) {
	a := newAgentServer(t)
	op := a.store(server.Operation{WorldName: "altis", MissionName: "Synthetic", Filename: "mission", Date: "2026-01-01",
		StorageFormat: "json", ConversionStatus: server.ConversionStatusPending})
	a.writeJSON("mission")
	check := func() {
		assert.Equal(t, map[uint32]float64{1: 0, 3: 100}, a.positions(op, 0))
		assert.Equal(t, map[uint32]float64{1: 0}, a.positions(op, 2))
		assert.Equal(t, map[uint32]float64{1: 0, 3: 300}, a.positions(op, 3))
	}
	check()
	// The converted v1 copy reads the same. The manifest cache is keyed by
	// the stored format, so the tools read it anew.
	converted, err := a.worker.ConvertPending(t.Context(), op.ID, op.Filename)
	require.NoError(t, err)
	require.True(t, converted)
	require.NoError(t, os.Remove(filepath.Join(a.data, "mission.json.gz")))
	check()

	native := a.store(server.Operation{WorldName: "altis", MissionName: "Native", Filename: "native", Date: "2026-01-02",
		StorageFormat: "protobuf", SchemaVersion: 2, ConversionStatus: server.ConversionStatusCompleted})
	dir := filepath.Join(a.data, "native", "chunks")
	require.NoError(t, os.MkdirAll(dir, 0o755))
	write := func(path string, m proto.Message) {
		data, err := proto.Marshal(m)
		require.NoError(t, err)
		require.NoError(t, os.WriteFile(path, data, 0o644))
	}
	// The manifest keeps the bound of the first stint.
	write(filepath.Join(a.data, "native", "manifest.pb"), &pbv2.Manifest{Version: 2, FrameCount: 20, ChunkSize: 10, ChunkCount: 2,
		CaptureDelayMs: 1000, World: &pbv2.WorldMeta{WorldName: "altis"}, Mission: &pbv2.MissionMeta{MissionName: "Native"},
		Soldiers: []*pbv2.SoldierDef{{Id: 1, Name: "Back", IsPlayer: true, EndFrame: 4}}})
	state := func(frame uint32, x float32) *pbv2.Frame {
		return &pbv2.Frame{FrameNum: frame, Soldiers: []*pbv2.SoldierState{
			{Id: 1, Position: &pbv2.Position3D{X: x}, Lifestate: 1, Name: "Back", IsPlayer: true}}}
	}
	write(filepath.Join(dir, "0000.pb"), &pbv2.Chunk{FrameCount: 10, Frames: []*pbv2.Frame{state(0, 100), state(4, 140)}})
	write(filepath.Join(dir, "0001.pb"), &pbv2.Chunk{StartFrame: 10, FrameCount: 10, Frames: []*pbv2.Frame{state(12, 300)}})
	assert.Equal(t, map[uint32]float64{1: 140}, a.positions(native, 4))
	assert.Empty(t, a.positions(native, 8), "the gap between the stints")
	assert.Equal(t, map[uint32]float64{1: 300}, a.positions(native, 15))
}

// Native v2 chat reaches the event tool with #login passwords masked, both
// before the query filter and in the answer, also for a recording stored
// before chat was masked on arrival.
func TestAgentEventsIncludeNativeChat(t *testing.T) {
	a := newAgentServer(t)
	op := a.store(server.Operation{WorldName: "altis", MissionName: "Native", Filename: "native", Date: "2026-01-01",
		StorageFormat: "protobuf", SchemaVersion: 2, ConversionStatus: server.ConversionStatusCompleted})
	dir := filepath.Join(a.data, "native")
	flusher, err := ingestion.NewChunkFlusher(dir, 10)
	require.NoError(t, err)
	session := ingestion.NewSession()
	session.SetMission(&core.Mission{MissionName: "Native", CaptureDelay: 1}, &core.World{WorldName: "altis"})
	session.SetChunkFlusher(flusher)
	session.HandleAddSoldier(core.Soldier{ID: 1, UnitName: "Alice", IsPlayer: true})
	session.HandleSoldierState(core.SoldierState{SoldierID: 1, UnitName: "Alice", IsPlayer: true, CaptureFrame: 5})
	session.HandleChatEvent(core.ChatEvent{CaptureFrame: 3, Channel: "Global", FromName: "Alice", Message: "move out"})
	session.HandleChatEvent(core.ChatEvent{CaptureFrame: 4, Channel: "Side", FromName: "Alice", Message: "placeholder"})
	session.SetManifestJSON(false)
	require.NoError(t, session.Finalize(dir))

	path := filepath.Join(dir, "manifest.pb")
	data, err := os.ReadFile(path)
	require.NoError(t, err)
	var manifest pbv2.Manifest
	require.NoError(t, proto.Unmarshal(data, &manifest))
	for _, event := range manifest.Events {
		if chat := event.GetChat(); chat != nil && chat.Message == "placeholder" {
			chat.Message = "#login hunter2"
		}
	}
	data, err = proto.Marshal(&manifest)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(path, data, 0o644))

	events := func(args map[string]any) []string {
		args["id"], args["types"] = op.ID, []string{"chat"}
		status, answer := a.call("recording_events", args)
		require.Equal(t, http.StatusOK, status, answer.Summary)
		assert.NotContains(t, string(answer.Data), "hunter2")
		var got struct {
			Events []struct {
				Text string `json:"text"`
			} `json:"events"`
		}
		require.NoError(t, json.Unmarshal(answer.Data, &got))
		texts := []string{}
		for _, e := range got.Events {
			texts = append(texts, e.Text)
		}
		return texts
	}
	all := events(map[string]any{})
	require.Len(t, all, 2)
	assert.Equal(t, "[Global] Alice: move out", all[0])
	assert.Contains(t, all[1], "#login ")
	assert.Empty(t, events(map[string]any{"query": "hunter2"}), "the password cannot be searched for")

	analysis, err := a.worker.AnalyzeRecording(context.Background(), op)
	require.NoError(t, err)
	assert.Contains(t, analysis.EventCounts, server.AnalysisCount{Name: "chat", Count: 2})
}

// A conversion that is refused changes nothing, and a row is converted once
// even when another converter gets to it between the call and the job.
func TestAgentConversionsAreAdmittedAndClaimed(t *testing.T) {
	a := newAgentServer(t)
	failed := a.store(server.Operation{MissionName: "Failed", Filename: "failed", Date: "2026-01-01",
		StorageFormat: "json", ConversionStatus: server.ConversionStatusFailed})
	a.writeJSON("failed")
	require.NoError(t, os.MkdirAll(filepath.Join(a.data, "failed"), 0o755))
	partial := filepath.Join(a.data, "failed", "partial")
	require.NoError(t, os.WriteFile(partial, []byte("synthetic"), 0o644))
	pending := a.store(server.Operation{MissionName: "Pending", Filename: "pending", Date: "2026-01-01",
		StorageFormat: "json", ConversionStatus: server.ConversionStatusPending})
	a.writeJSON("pending")

	// Hold the pending recording so that the first job stays running.
	release, held := make(chan struct{}), make(chan struct{})
	done := make(chan error, 1)
	go func() {
		done <- a.repo.WithCurrentRecording(context.Background(), pending.ID, pending.Filename, func() error {
			close(held)
			<-release
			return nil
		})
	}()
	<-held
	status, answer := a.call("convert_pending", map[string]any{})
	require.Equal(t, http.StatusOK, status, answer.Summary)
	var started struct {
		Job struct {
			ID string `json:"id"`
		} `json:"job"`
	}
	require.NoError(t, json.Unmarshal(answer.Data, &started))

	for tool, args := range map[string]map[string]any{
		"convert_pending":   {"includeFailed": true},
		"convert_recording": {"id": failed.ID},
	} {
		status, answer = a.call(tool, args)
		require.Equal(t, http.StatusConflict, status, tool)
		assert.Equal(t, "job_running", answer.Error.Code, tool)
	}
	assert.Equal(t, server.ConversionStatusFailed, a.status(failed), "a refused call requeues nothing")
	assert.FileExists(t, partial, "nor removes anything")

	// The automatic worker finishes the row after the call found it eligible
	// and before the job reaches it.
	a.exec(`UPDATE operations SET conversion_status = ? WHERE id = ?`, server.ConversionStatusCompleted, pending.ID)
	close(release)
	require.NoError(t, <-done)
	var job struct {
		Status string `json:"status"`
		Result struct {
			Converted int `json:"converted"`
			Skipped   int `json:"skipped"`
		} `json:"result"`
	}
	require.Eventually(t, func() bool {
		_, answer := a.call("list_jobs", map[string]any{"id": started.Job.ID})
		require.NoError(t, json.Unmarshal(answer.Data, &job))
		return job.Status != "running"
	}, 10*time.Second, 10*time.Millisecond)
	assert.Equal(t, "succeeded", job.Status)
	assert.Zero(t, job.Result.Converted)
	assert.Equal(t, 1, job.Result.Skipped, "the row is not converted a second time")
	assert.NoFileExists(t, filepath.Join(a.data, "pending", "manifest.pb"))
	assert.Equal(t, server.ConversionStatusCompleted, a.status(pending))

	converted, err := a.worker.ConvertPending(t.Context(), pending.ID, pending.Filename)
	require.NoError(t, err)
	assert.False(t, converted, "a completed row is not converted again")
}

// The background loop converts a row another converter has not claimed, once.
func TestBackgroundConversionClaimsItsRow(t *testing.T) {
	a := newAgentServer(t)
	op := a.store(server.Operation{MissionName: "Pending", Filename: "pending", Date: "2026-01-01",
		StorageFormat: "json", ConversionStatus: server.ConversionStatusPending})
	a.writeJSON("pending")
	a.worker.processOnce(t.Context())
	assert.Equal(t, server.ConversionStatusCompleted, a.status(op))
	assert.FileExists(t, filepath.Join(a.data, "pending", "manifest.pb"))
}

// Of two converters that reach a pending row, one claims it.
func TestConversionClaim(t *testing.T) {
	a := newAgentServer(t)
	op := a.store(server.Operation{MissionName: "Pending", Filename: "pending", Date: "2026-01-01",
		StorageFormat: "json", ConversionStatus: server.ConversionStatusPending})
	claimed, err := a.repo.ClaimConversion(t.Context(), op.ID)
	require.NoError(t, err)
	assert.True(t, claimed)
	assert.Equal(t, server.ConversionStatusConverting, a.status(op))
	claimed, err = a.repo.ClaimConversion(t.Context(), op.ID)
	require.NoError(t, err)
	assert.False(t, claimed)

	require.NoError(t, a.repo.Close())
	_, err = a.repo.ClaimConversion(t.Context(), op.ID)
	require.Error(t, err)
	_, err = a.worker.ConvertPending(t.Context(), op.ID, op.Filename)
	require.Error(t, err)
}

// unclaimableRepo fails to claim a row.
type unclaimableRepo struct{ *mockRepo }

func (unclaimableRepo) ClaimConversion(context.Context, int64) (bool, error) {
	return false, errors.New("synthetic claim failure")
}

func TestConversionClaimFailureConvertsNothing(t *testing.T) {
	w := NewWorker(unclaimableRepo{newMockRepo()}, Config{DataDir: t.TempDir()})
	converted, err := w.ConvertPending(t.Context(), 1, "pending")
	assert.ErrorContains(t, err, "claim conversion: synthetic claim failure")
	assert.False(t, converted)
}
