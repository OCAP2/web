package conversion

// The agent API's recording tools against the real worker and database.

import (
	"bytes"
	"compress/gzip"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"mime/multipart"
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
	"github.com/OCAP2/web/internal/storage"
	pbv1 "github.com/OCAP2/web/pkg/schemas/protobuf/v1"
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
	dir    string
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
	return openAgentServer(t, t.TempDir())
}

// openAgentServer starts the server on a directory, as a restart does when it
// was used before.
func openAgentServer(t *testing.T, dir string) *agentServer {
	t.Helper()
	data := filepath.Join(dir, "data")
	for _, d := range []string{data, filepath.Join(dir, "markers"), filepath.Join(dir, "ammo")} {
		require.NoError(t, os.MkdirAll(d, 0o755))
	}
	db := filepath.Join(dir, "operations.db")
	repo, err := server.NewRepoOperationWithDataDir(db, data)
	require.NoError(t, err)
	t.Cleanup(func() { _ = repo.Close() })
	markers, err := server.NewRepoMarker(filepath.Join(dir, "markers"))
	require.NoError(t, err)
	ammo, err := server.NewRepoAmmo(filepath.Join(dir, "ammo"))
	require.NoError(t, err)
	worker := NewWorker(repo, Config{DataDir: data, ChunkSize: 10})
	app := fuego.NewServer(fuego.WithoutStartupMessages(), fuego.WithoutAutoGroupTags(), fuego.WithSecurity(server.OpenAPISecuritySchemes))
	server.NewHandler(app, repo, markers, ammo, server.Setting{
		PrefixURL: "/ocap", Secret: "synthetic-test-secret", Data: data,
		Auth: server.Auth{Mode: "public", SessionTTL: time.Hour},
		API:  server.APIConfig{Enabled: true, AdminKeys: []string{agentTestKey}},
	}, server.WithRecordingWorker(worker), server.WithChatRedactor(server.NewChatRedactor(repo, data)))
	return &agentServer{t: t, mux: app.Mux, repo: repo, worker: worker, dir: dir, data: data, db: db}
}

func (a *agentServer) call(tool string, args map[string]any) (int, agentAnswer) {
	a.t.Helper()
	body, err := json.Marshal(args)
	require.NoError(a.t, err)
	req := httptest.NewRequest(http.MethodPost, "/ocap/api/v1/agent/tools/"+tool, strings.NewReader(string(body)))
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

	// Warm the caches first: a cached read is not served during recovery.
	for tool, args := range calls {
		status, answer := a.call(tool, args)
		require.Equal(t, http.StatusOK, status, "%s: %s", tool, answer.Summary)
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
	_, err = a.worker.FrameStates(t.Context(), replaced, func(*storage.Manifest) uint32 { return 0 })
	require.ErrorIs(t, err, server.ErrRecordingUnavailable)
}

// A read that fell back to the v1 JSON copy, while the native manifest was
// away, is not served from the cache once the manifest is back: analysis and
// positions_at read the preferred copy again.
func TestAgentCachesFollowTheRestoredCopy(t *testing.T) {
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
	session.HandleSoldierState(core.SoldierState{SoldierID: 1, UnitName: "Alice", IsPlayer: true, CaptureFrame: 0})
	session.HandleSoldierState(core.SoldierState{SoldierID: 1, UnitName: "Alice", IsPlayer: true, CaptureFrame: 3})
	session.SetManifestJSON(false)
	require.NoError(t, session.Finalize(dir))
	a.writeJSON("native") // the v1 copy, with other units

	source := func() string {
		status, answer := a.call("analyze_recording", map[string]any{"id": op.ID, "sections": []string{"summary"}})
		require.Equal(t, http.StatusOK, status, answer.Summary)
		var got struct {
			Summary struct {
				Source string `json:"source"`
			} `json:"summary"`
		}
		require.NoError(t, json.Unmarshal(answer.Data, &got))
		return got.Summary.Source
	}
	manifest := filepath.Join(dir, "manifest.pb")
	require.NoError(t, os.Rename(manifest, manifest+".away"))
	assert.Equal(t, "json", source(), "the fallback is read while the manifest is away")
	assert.Equal(t, "json", source())
	require.NoError(t, os.Rename(manifest+".away", manifest))
	assert.Equal(t, "native", source(), "the restored manifest is read, not the cached fallback")

	// An existing but damaged native manifest can also fall back to JSON.
	// If gzip is damaged too, a repaired plain JSON copy must invalidate the
	// cached analysis even with the same size and timestamp.
	require.NoError(t, os.WriteFile(manifest, nil, 0o644))
	require.NoError(t, os.WriteFile(filepath.Join(a.data, "native.json.gz"), []byte("broken"), 0o644))
	plain := filepath.Join(a.data, "native.json")
	writePlain := func(name string) {
		data := fmt.Sprintf(`{"worldName":"altis","missionName":%q,"endFrame":3,"captureDelay":1,"entities":[],"events":[]}`, name)
		require.NoError(t, os.WriteFile(plain, []byte(data), 0o644))
	}
	mission := func() string {
		status, answer := a.call("analyze_recording", map[string]any{"id": op.ID, "sections": []string{"summary"}})
		require.Equal(t, http.StatusOK, status, answer.Summary)
		var got struct {
			Summary struct {
				MissionName string `json:"missionName"`
			} `json:"summary"`
		}
		require.NoError(t, json.Unmarshal(answer.Data, &got))
		return got.Summary.MissionName
	}
	writePlain("Before")
	assert.Equal(t, "Before", mission())
	info, err := os.Stat(plain)
	require.NoError(t, err)
	writePlain("Repair")
	require.NoError(t, os.Chtimes(plain, info.ModTime(), info.ModTime()))
	assert.Equal(t, "Repair", mission())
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
	converted, err := a.worker.ConvertPending(t.Context(), op.ID, op.Filename, false)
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
		Vehicles: []*pbv2.VehicleDef{{Id: 9, Name: "Truck", EndFrame: 19}, {Id: 0, Name: "Jeep", EndFrame: 19}},
		Soldiers: []*pbv2.SoldierDef{{Id: 1, Name: "Back", IsPlayer: true, EndFrame: 4}}})
	state := func(frame uint32, x float32) *pbv2.Frame {
		return &pbv2.Frame{FrameNum: frame, Soldiers: []*pbv2.SoldierState{
			{Id: 1, Position: &pbv2.Position3D{X: x}, Lifestate: 1, Name: "Back", VehicleId: 9, IsPlayer: true}}}
	}
	write(filepath.Join(dir, "0000.pb"), &pbv2.Chunk{FrameCount: 10, Frames: []*pbv2.Frame{state(0, 100), state(4, 140)}})
	resumed := state(12, 300)
	resumed.Soldiers[0].VehicleId = 0
	resumed.Soldiers[0].InVehicle = true
	write(filepath.Join(dir, "0001.pb"), &pbv2.Chunk{Index: 1, StartFrame: 10, FrameCount: 10, Frames: []*pbv2.Frame{resumed}})
	assert.Equal(t, map[uint32]float64{1: 140}, a.positions(native, 4))
	status, answer := a.call("positions_at", map[string]any{"id": native.ID, "frame": 4})
	require.Equal(t, http.StatusOK, status)
	var mounted struct{ Units []struct{ Vehicle string } }
	require.NoError(t, json.Unmarshal(answer.Data, &mounted))
	require.Len(t, mounted.Units, 1)
	assert.Equal(t, "Truck", mounted.Units[0].Vehicle)
	status, answer = a.call("positions_at", map[string]any{"id": native.ID, "frame": 15})
	require.Equal(t, http.StatusOK, status)
	require.NoError(t, json.Unmarshal(answer.Data, &mounted))
	require.Len(t, mounted.Units, 1)
	assert.Equal(t, "Jeep", mounted.Units[0].Vehicle)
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

	converted, err := a.worker.ConvertPending(t.Context(), pending.ID, pending.Filename, false)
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

// upload stores a recording as the addon does, and returns its row. No
// automatic conversion callback is installed on the handler, so it is ready to
// play from its JSON at once.
func (a *agentServer) upload(filename string) server.Operation {
	a.t.Helper()
	var body bytes.Buffer
	form := multipart.NewWriter(&body)
	for key, value := range map[string]string{
		"secret": "synthetic-test-secret", "filename": filename + ".json", "worldName": "altis",
		"missionName": "Manual conversion", "missionDuration": "4",
	} {
		require.NoError(a.t, form.WriteField(key, value))
	}
	part, err := form.CreateFormFile("file", filename+".json")
	require.NoError(a.t, err)
	_, err = part.Write([]byte(`{"worldName":"altis","missionName":"Manual conversion","captureDelay":1,"endFrame":3,"entities":[],"events":[]}`))
	require.NoError(a.t, err)
	require.NoError(a.t, form.Close())
	req := httptest.NewRequest(http.MethodPost, "/ocap/api/v1/operations/add", &body)
	req.Header.Set("Content-Type", form.FormDataContentType())
	res := httptest.NewRecorder()
	a.mux.ServeHTTP(res, req)
	require.Equal(a.t, http.StatusOK, res.Code, res.Body.String())
	op, err := a.repo.GetByFilename(a.t.Context(), filename)
	require.NoError(a.t, err)
	require.Equal(a.t, "json", op.StorageFormat)
	require.Equal(a.t, server.ConversionStatusCompleted, op.ConversionStatus)
	return *op
}

func TestAgentConvertsCompletedJSONUpload(t *testing.T) {
	a := newAgentServer(t)
	op := a.upload("uploaded")
	a.worker.processOnce(t.Context())
	assert.NoDirExists(t, filepath.Join(a.data, op.Filename), "the background worker leaves it as JSON")

	status, answer := a.call("convert_recording", map[string]any{"id": op.ID})
	require.Equal(t, http.StatusOK, status, answer.Summary)
	var started struct {
		Job struct {
			ID string `json:"id"`
		} `json:"job"`
	}
	require.NoError(t, json.Unmarshal(answer.Data, &started))
	var job struct {
		Status string `json:"status"`
		Result struct {
			ID            int64  `json:"id"`
			Status        string `json:"status"`
			StorageFormat string `json:"storageFormat"`
		} `json:"result"`
	}
	require.Eventually(t, func() bool {
		_, answer := a.call("list_jobs", map[string]any{"id": started.Job.ID})
		require.NoError(t, json.Unmarshal(answer.Data, &job))
		return job.Status != "running"
	}, 10*time.Second, 10*time.Millisecond)
	require.Equal(t, "succeeded", job.Status)
	assert.Equal(t, op.ID, job.Result.ID)
	assert.Equal(t, server.ConversionStatusCompleted, job.Result.Status)
	assert.Equal(t, "protobuf", job.Result.StorageFormat)
	current, err := a.repo.GetByFilename(t.Context(), op.Filename)
	require.NoError(t, err)
	assert.Equal(t, op.ID, current.ID)
	assert.Equal(t, "protobuf", current.StorageFormat)
	assert.Equal(t, uint32(1), current.SchemaVersion)
	assert.Equal(t, 4.0, current.MissionDuration)
	assert.Equal(t, 1, current.ChunkCount)
	for _, artifact := range []string{"manifest.pb", "chunks/0000.pb"} {
		res := httptest.NewRecorder()
		a.mux.ServeHTTP(res, httptest.NewRequest(http.MethodGet, "/ocap/data/"+op.Filename+"/"+artifact, nil))
		require.Equal(t, http.StatusOK, res.Code, res.Body.String())
		raw, err := os.ReadFile(filepath.Join(a.data, op.Filename, artifact))
		require.NoError(t, err)
		assert.Equal(t, raw, res.Body.Bytes())
	}
	converted, err := a.worker.ConvertPending(t.Context(), op.ID, op.Filename, true)
	require.NoError(t, err)
	assert.False(t, converted, "a completed protobuf recording cannot be claimed again")
	status, _ = a.call("convert_recording", map[string]any{"id": op.ID})
	assert.Equal(t, http.StatusConflict, status)
}

func TestManualConversionRefusesNativeManifestOnCompletedJSONRow(t *testing.T) {
	a := newAgentServer(t)
	op := a.store(server.Operation{Filename: "native", WorldName: "altis", MissionName: "Native",
		StorageFormat: "json", ConversionStatus: server.ConversionStatusCompleted})
	a.writeJSON(op.Filename)
	path := filepath.Join(a.data, op.Filename, "manifest.pb")
	require.NoError(t, os.Mkdir(filepath.Dir(path), 0o755))
	raw, err := proto.Marshal(&pbv2.Manifest{Version: 2, FrameCount: 4, ChunkCount: 1, ChunkSize: 10})
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(path, raw, 0o644))
	status, _ := a.call("convert_recording", map[string]any{"id": op.ID})
	assert.Equal(t, http.StatusConflict, status)
	converted, err := a.worker.ConvertPending(t.Context(), op.ID, op.Filename, true)
	require.ErrorContains(t, err, "native v2 recording")
	assert.False(t, converted)
	assert.Equal(t, server.ConversionStatusCompleted, a.status(op))
	after, err := os.ReadFile(path)
	require.NoError(t, err)
	assert.Equal(t, raw, after)
}

// Of two converters that reach a pending row, one claims it.
func TestConversionClaim(t *testing.T) {
	a := newAgentServer(t)
	op := a.store(server.Operation{MissionName: "Pending", Filename: "pending", Date: "2026-01-01",
		StorageFormat: "json", ConversionStatus: server.ConversionStatusPending})
	claimed, err := a.repo.ClaimConversion(t.Context(), op.ID, false)
	require.NoError(t, err)
	assert.True(t, claimed)
	assert.Equal(t, server.ConversionStatusConverting, a.status(op))
	claimed, err = a.repo.ClaimConversion(t.Context(), op.ID, false)
	require.NoError(t, err)
	assert.False(t, claimed)

	require.NoError(t, a.repo.Close())
	_, err = a.repo.ClaimConversion(t.Context(), op.ID, false)
	require.Error(t, err)
	_, err = a.worker.ConvertPending(t.Context(), op.ID, op.Filename, false)
	require.Error(t, err)
}

// unclaimableRepo fails to claim a row.
type unclaimableRepo struct{ *mockRepo }

func (unclaimableRepo) ClaimConversion(context.Context, int64, bool) (bool, error) {
	return false, errors.New("synthetic claim failure")
}

func TestConversionClaimFailureConvertsNothing(t *testing.T) {
	w := NewWorker(unclaimableRepo{newMockRepo()}, Config{DataDir: t.TempDir()})
	converted, err := w.ConvertPending(t.Context(), 1, "pending", false)
	assert.ErrorContains(t, err, "claim conversion: synthetic claim failure")
	assert.False(t, converted)
	converted, err = w.ConvertPending(t.Context(), 1, "pending", true)
	assert.ErrorIs(t, err, sql.ErrNoRows)
	assert.False(t, converted)
}

// A reindex the worker cannot run, because the recording's upload is being
// rolled back, ends as not done, with the index left stale: neither the
// single reindex nor the archive cleanup's counts it as rebuilt.
func TestAgentReindexOfAnUnavailableRecordingIsNotASuccess(t *testing.T) {
	a := newAgentServer(t)
	op := a.store(server.Operation{WorldName: "altis", MissionName: "Synthetic", Filename: "mission", Date: "2026-01-01",
		StorageFormat: "json", ConversionStatus: server.ConversionStatusCompleted})
	a.writeJSON("mission")
	stale := func() bool {
		ops, err := a.repo.SelectStatsBackfill(t.Context())
		require.NoError(t, err)
		return len(ops) == 1 && ops[0].ID == op.ID
	}
	require.True(t, stale(), "a new recording's stats are still to be computed")
	finish := func(answer agentAnswer) agentJobView { return finishJob(t, a, answer) }

	a.exec(`INSERT INTO upload_swaps (filename, stage) VALUES (?, ?)`, "mission", "upload-synthetic")
	status, answer := a.call("reindex_recording", map[string]any{"id": op.ID})
	require.Equal(t, http.StatusOK, status, answer.Summary)
	job := finish(answer)
	assert.Equal(t, "failed", job.Status)
	assert.Equal(t, server.ErrRecordingUnavailable.Error(), job.Error)
	assert.True(t, stale(), "nothing was rebuilt")

	status, answer = a.call("cleanup_archive", map[string]any{"actions": []string{"reindexStale"}, "dryRun": false})
	require.Equal(t, http.StatusOK, status, answer.Summary)
	var cleanup struct {
		Outcomes []struct {
			Job string `json:"job"`
		} `json:"outcomes"`
	}
	require.NoError(t, json.Unmarshal(answer.Data, &cleanup))
	job = finish(agentAnswer{Data: json.RawMessage(`{"job":{"id":"` + cleanup.Outcomes[0].Job + `"}}`)})
	assert.Equal(t, "failed", job.Status)
	assert.EqualValues(t, 0, job.Result["reindexed"])
	assert.Equal(t, []any{strconv.FormatInt(op.ID, 10) + ": " + server.ErrRecordingUnavailable.Error()}, job.Result["failed"])
	assert.True(t, stale())

	a.exec(`DELETE FROM upload_swaps`)
	status, answer = a.call("reindex_recording", map[string]any{"id": op.ID})
	require.Equal(t, http.StatusOK, status, answer.Summary)
	assert.Equal(t, "succeeded", finish(answer).Status)
	assert.False(t, stale(), "the index is rebuilt once the recording can be read")
}

// takeoverUIDs are the players of writeTakeover's recording.
const (
	takeoverUID = "76561190000000555"
	civilianUID = "76561190000000556"
)

// writeTakeover stores a native recording in which a player takes over an
// AI unit and fights on another side than the one it spawned with, a
// civilian player kills a civilian, and a vehicle is destroyed. Its 13 frames
// are two chunks of 10.
func writeTakeover(t *testing.T, a *agentServer) server.Operation {
	t.Helper()
	op := a.store(server.Operation{WorldName: "altis", MissionName: "Takeover", Filename: "takeover", Date: "2026-01-01",
		StorageFormat: "protobuf", SchemaVersion: 2, ConversionStatus: server.ConversionStatusCompleted})
	dir := filepath.Join(a.data, "takeover")
	flusher, err := ingestion.NewChunkFlusher(dir, 10)
	require.NoError(t, err)
	session := ingestion.NewSession()
	session.SetMission(&core.Mission{MissionName: "Takeover", CaptureDelay: 1}, &core.World{WorldName: "altis"})
	session.SetChunkFlusher(flusher)
	session.HandleAddSoldier(core.Soldier{ID: 1, UnitName: "Takeover", Side: "WEST", IsPlayer: true, PlayerUID: takeoverUID})
	session.HandleAddSoldier(core.Soldier{ID: 2, UnitName: "Victim", Side: "EAST"})
	session.HandleAddSoldier(core.Soldier{ID: 3, UnitName: "Ally", Side: "WEST"})
	session.HandleAddSoldier(core.Soldier{ID: 4, UnitName: "Villager", Side: "CIV"})
	session.HandleAddSoldier(core.Soldier{ID: 5, UnitName: "Farmer", Side: "CIV", IsPlayer: true, PlayerUID: civilianUID})
	session.HandleAddVehicle(core.Vehicle{ID: 6, ClassName: "Truck", OcapType: "car"})
	for f := core.Frame(0); f <= 12; f++ {
		// AI has the unit until frame 5; the player, now on EAST, after.
		player, side := f > 5, "WEST"
		if player {
			side = "EAST"
		}
		session.HandleSoldierState(core.SoldierState{CaptureFrame: f, SoldierID: 1, UnitName: "Takeover", Side: side, IsPlayer: player, Lifestate: 1})
		session.HandleSoldierState(core.SoldierState{CaptureFrame: f, SoldierID: 2, UnitName: "Victim", Side: "EAST", Lifestate: 1})
		session.HandleSoldierState(core.SoldierState{CaptureFrame: f, SoldierID: 3, UnitName: "Ally", Side: "WEST", Lifestate: 1})
		session.HandleSoldierState(core.SoldierState{CaptureFrame: f, SoldierID: 4, UnitName: "Villager", Side: "CIV", Lifestate: 1})
		session.HandleSoldierState(core.SoldierState{CaptureFrame: f, SoldierID: 5, UnitName: "Farmer", Side: "CIV", IsPlayer: true, Lifestate: 1})
		session.HandleVehicleState(core.VehicleState{CaptureFrame: f, VehicleID: 6, IsAlive: true, Crew: "[]"})
	}
	killer, victim, ally, villager, farmer, truck := uint(1), uint(2), uint(3), uint(4), uint(5), uint(6)
	session.HandleKillEvent(core.KillEvent{CaptureFrame: 3, KillerSoldierID: &killer, VictimSoldierID: &victim, WeaponName: "Rifle", Distance: 50})
	session.HandleKillEvent(core.KillEvent{CaptureFrame: 10, KillerSoldierID: &killer, VictimSoldierID: &ally, WeaponName: "Rifle", Distance: 30})
	session.HandleKillEvent(core.KillEvent{CaptureFrame: 11, KillerSoldierID: &farmer, VictimSoldierID: &villager, WeaponName: "Pistol", Distance: 5})
	session.HandleKillEvent(core.KillEvent{CaptureFrame: 12, KillerSoldierID: &killer, VictimVehicleID: &truck, WeaponName: "Launcher", Distance: 80})
	session.SetManifestJSON(false)
	require.NoError(t, session.Finalize(dir))
	return op
}

type agentJobView struct {
	Status string         `json:"status"`
	Error  string         `json:"error"`
	Result map[string]any `json:"result"`
}

// finishJob waits for the job a tool started and returns how it ended.
func finishJob(t *testing.T, a *agentServer, answer agentAnswer) agentJobView {
	t.Helper()
	var started struct {
		Job struct {
			ID string `json:"id"`
		} `json:"job"`
	}
	require.NoError(t, json.Unmarshal(answer.Data, &started))
	var job agentJobView
	require.Eventually(t, func() bool {
		_, answer := a.call("list_jobs", map[string]any{"id": started.Job.ID})
		require.NoError(t, json.Unmarshal(answer.Data, &job))
		return job.Status != "running"
	}, 10*time.Second, 10*time.Millisecond)
	return job
}

// A player who took over an AI unit, then fought on another side than the
// one the unit spawned with, a civilian team kill and a vehicle destroyed:
// analyze_recording and player_timeline count kills, team kills and vehicle
// kills as the statistics do.
func TestAgentCombatAgreesWithStatisticsAfterTakeoverAndSideChange(t *testing.T) {
	a := newAgentServer(t)
	op := writeTakeover(t, a)

	require.NoError(t, a.worker.IndexPlayersFor(t.Context(), op))
	report, err := a.repo.MissionStatistics(t.Context(), op.ID)
	require.NoError(t, err)
	require.Len(t, report.Players, 2)
	byUID := map[string]server.PlayerMission{}
	kills, teamKills, vehicleKills := 0, 0, 0
	for _, p := range report.Players {
		byUID[p.UID] = p
		kills, teamKills, vehicleKills = kills+p.Kills, teamKills+p.TeamKills, vehicleKills+p.VehicleKills
	}
	assert.Equal(t, 1, byUID[takeoverUID].Kills, "the statistics credit the kill under player control")
	assert.Equal(t, 1, byUID[takeoverUID].VehicleKills)
	assert.Zero(t, byUID[takeoverUID].TeamKills)
	assert.Equal(t, 1, byUID[civilianUID].TeamKills, "a civilian killing a civilian is a team kill")

	status, answer := a.call("analyze_recording", map[string]any{"id": op.ID, "sections": []string{"combat"}})
	require.Equal(t, http.StatusOK, status, answer.Summary)
	var analysis struct {
		Combat server.AnalysisCombat `json:"combat"`
	}
	require.NoError(t, json.Unmarshal(answer.Data, &analysis))
	assert.Equal(t, server.AttributionEventFrame, analysis.Combat.Attribution)
	assert.Equal(t, 4, analysis.Combat.Kills)
	assert.Equal(t, 1, analysis.Combat.VehicleKills)
	assert.Equal(t, kills, analysis.Combat.KillsByPlayers)
	assert.Equal(t, teamKills, analysis.Combat.TeamKillsByPlayers)
	assert.Equal(t, vehicleKills, analysis.Combat.VehicleKillsByPlayers)
	assert.Equal(t, 1, analysis.Combat.SameSideKills, "the civilian one")

	for uid, player := range byUID {
		status, answer = a.call("player_timeline", map[string]any{"id": op.ID, "uid": uid})
		require.Equal(t, http.StatusOK, status, answer.Summary)
		var timeline struct {
			Attribution string         `json:"attribution"`
			Totals      map[string]int `json:"totals"`
		}
		require.NoError(t, json.Unmarshal(answer.Data, &timeline))
		assert.Equal(t, server.AttributionEventFrame, timeline.Attribution, uid)
		assert.Equal(t, player.Kills, timeline.Totals["kills"], uid)
		assert.Equal(t, player.TeamKills, timeline.Totals["teamKills"], uid)
		assert.Equal(t, player.VehicleKills, timeline.Totals["vehicleKills"], uid)
	}
}

// An analysis read while a chunk was missing is an estimate; restoring only
// the chunk, which leaves the manifest and the row as they were, brings the
// event-frame figures back from a warm cache.
func TestAgentCachesFollowARestoredChunk(t *testing.T) {
	a := newAgentServer(t)
	op := writeTakeover(t, a)
	attribution := func(tool string, args map[string]any) string {
		status, answer := a.call(tool, args)
		require.Equal(t, http.StatusOK, status, answer.Summary)
		var view struct {
			Attribution string `json:"attribution"`
			Combat      struct {
				Attribution string `json:"attribution"`
			} `json:"combat"`
		}
		require.NoError(t, json.Unmarshal(answer.Data, &view))
		return view.Attribution + view.Combat.Attribution
	}
	analyze := map[string]any{"id": op.ID, "sections": []string{"combat"}}
	timeline := map[string]any{"id": op.ID, "uid": takeoverUID}

	chunk := filepath.Join(a.data, "takeover", "chunks", "0001.pb")
	require.NoError(t, os.Rename(chunk, chunk+".aside"))
	assert.Equal(t, server.AttributionEstimate, attribution("analyze_recording", analyze))
	assert.Equal(t, server.AttributionEstimate, attribution("player_timeline", timeline))

	require.NoError(t, os.Rename(chunk+".aside", chunk))
	assert.Equal(t, server.AttributionEventFrame, attribution("analyze_recording", analyze))
	assert.Equal(t, server.AttributionEventFrame, attribution("player_timeline", timeline))
}

// A previously indexed recording whose declared chunk goes missing is not
// rebuilt: the reindex reports it incomplete, the archive cleanup does not
// count it as reindexed, and the stored index stays, marked not ready.
func TestAgentReindexWithAMissingChunkIsIncomplete(t *testing.T)    { checkIncompleteReindex(t, false) }
func TestAgentReindexWithAMissingSnapshotIsIncomplete(t *testing.T) { checkIncompleteReindex(t, true) }

func checkIncompleteReindex(t *testing.T, snapshot bool) {
	a := newAgentServer(t)
	op := writeTakeover(t, a)
	if snapshot {
		dir := filepath.Join(a.data, op.Filename)
		path := filepath.Join(dir, "manifest.pb")
		raw, err := os.ReadFile(path)
		require.NoError(t, err)
		var m pbv2.Manifest
		require.NoError(t, proto.Unmarshal(raw, &m))
		m.SnapshotUnitIds = []uint32{1}
		raw, err = proto.Marshal(&m)
		require.NoError(t, err)
		require.NoError(t, os.WriteFile(path, raw, 0644))
		require.NoError(t, storage.WritePlayerSnapshots(dir, map[uint32][]*pbv1.Event{1: {{Type: "medicalSnapshot", Message: `{"unitId":1,"ace":{"unconscious":false}}`}}}))
	}
	require.NoError(t, a.worker.IndexPlayersFor(t.Context(), op))
	indexed, err := a.repo.MissionStatistics(t.Context(), op.ID)
	require.NoError(t, err)
	require.True(t, indexed.IndexReady)

	artifact := filepath.Join(a.data, "takeover", "chunks", "0001.pb")
	if snapshot {
		artifact = filepath.Join(a.data, "takeover", "snapshots", "1.pb")
	}
	require.NoError(t, os.Rename(artifact, artifact+".aside"))
	status, answer := a.call("reindex_recording", map[string]any{"id": op.ID})
	require.Equal(t, http.StatusOK, status, answer.Summary)
	job := finishJob(t, a, answer)
	assert.Equal(t, "failed", job.Status)
	assert.Contains(t, job.Error, server.ErrPlayerIndexIncomplete.Error())
	assert.Equal(t, map[string]any{"id": float64(op.ID), "reindexed": false, "incomplete": true}, job.Result)
	during, err := a.repo.MissionStatistics(t.Context(), op.ID)
	require.NoError(t, err)
	assert.False(t, during.IndexReady, "the index is marked to be read again")
	assert.Equal(t, indexed.Players, during.Players, "the stored index is kept")

	status, answer = a.call("cleanup_archive", map[string]any{"actions": []string{"reindexStale"}, "dryRun": false})
	require.Equal(t, http.StatusOK, status, answer.Summary)
	var cleanup struct {
		Outcomes []struct {
			Job string `json:"job"`
		} `json:"outcomes"`
	}
	require.NoError(t, json.Unmarshal(answer.Data, &cleanup))
	require.NotEmpty(t, cleanup.Outcomes[0].Job)
	job = finishJob(t, a, agentAnswer{Data: json.RawMessage(`{"job":{"id":"` + cleanup.Outcomes[0].Job + `"}}`)})
	assert.Equal(t, "failed", job.Status)
	assert.EqualValues(t, 0, job.Result["reindexed"])
	assert.Len(t, job.Result["incomplete"], 1)

	require.NoError(t, os.Rename(artifact+".aside", artifact))
	status, answer = a.call("reindex_recording", map[string]any{"id": op.ID})
	require.Equal(t, http.StatusOK, status, answer.Summary)
	assert.Equal(t, "succeeded", finishJob(t, a, answer).Status)
	after, err := a.repo.MissionStatistics(t.Context(), op.ID)
	require.NoError(t, err)
	assert.True(t, after.IndexReady)
}

// Without the control and side samples the analysis still answers, marked as
// an estimate; a cancelled read and a recording without files are errors.
func TestAnalysisWithoutEventResolution(t *testing.T) {
	a := newAgentServer(t)
	op := a.store(server.Operation{WorldName: "altis", MissionName: "Synthetic", Filename: "mission", Date: "2026-01-01",
		StorageFormat: "json", ConversionStatus: server.ConversionStatusPending})
	a.writeJSON("mission")

	res, err := a.worker.RecordingTimeline(t.Context(), op)
	require.NoError(t, err)
	require.NotNil(t, res.Resolution)

	original := readPlayerTelemetry
	t.Cleanup(func() { readPlayerTelemetry = original })
	readPlayerTelemetry = func(context.Context, string, server.Operation, recordingCopy, map[uint32]string) (storage.PlayerTelemetry, error) {
		return storage.PlayerTelemetry{}, errors.New("synthetic telemetry failure")
	}
	res, err = a.worker.RecordingTimeline(t.Context(), op)
	require.NoError(t, err)
	assert.Nil(t, res.Resolution)
	analysis, err := a.worker.AnalyzeRecording(t.Context(), op)
	require.NoError(t, err)
	assert.Equal(t, server.AttributionEstimate, analysis.Combat.Attribution)

	ctx, cancel := context.WithCancel(t.Context())
	readPlayerTelemetry = func(ctx context.Context, _ string, _ server.Operation, _ recordingCopy, _ map[uint32]string) (storage.PlayerTelemetry, error) {
		cancel()
		return storage.PlayerTelemetry{}, ctx.Err()
	}
	_, err = a.worker.RecordingTimeline(ctx, op)
	require.ErrorIs(t, err, context.Canceled)
	ctx, cancel = context.WithCancel(t.Context())
	defer cancel()
	_, err = a.worker.AnalyzeRecording(ctx, op)
	require.ErrorIs(t, err, context.Canceled)

	readPlayerTelemetry = original
	missing := a.store(server.Operation{WorldName: "altis", MissionName: "Missing", Filename: "missing", Date: "2026-01-02",
		StorageFormat: "json", ConversionStatus: server.ConversionStatusCompleted})
	_, err = a.worker.RecordingTimeline(t.Context(), missing)
	require.ErrorContains(t, err, "read manifest")
}

func TestMissionHistoryKeepsStoredPlayerKillsAcrossUnreadableRuns(t *testing.T) {
	a := newAgentServer(t)
	op := writeTakeover(t, a)
	require.NoError(t, a.worker.IndexPlayersFor(t.Context(), op))
	stored, err := a.repo.GetByFilename(t.Context(), op.Filename)
	require.NoError(t, err)
	a.store(server.Operation{Filename: "missing", WorldName: "altis", MissionName: op.MissionName, Date: "2025-01-01", PlayerKillCount: stored.PlayerKillCount, ConversionStatus: server.ConversionStatusCompleted})
	status, answer := a.call("mission_history", map[string]any{"missionName": op.MissionName})
	require.Equal(t, http.StatusOK, status)
	var history struct {
		Runs []struct {
			PlayerKills    int
			KillsByPlayers *int
			AnalysisError  string
		}
	}
	require.NoError(t, json.Unmarshal(answer.Data, &history))
	require.Len(t, history.Runs, 2)
	fresh, missing := history.Runs[0], history.Runs[1]
	require.NotNil(t, fresh.KillsByPlayers)
	assert.NotEqual(t, *fresh.KillsByPlayers, fresh.PlayerKills)
	assert.Equal(t, stored.PlayerKillCount, fresh.PlayerKills)
	assert.Equal(t, fresh.PlayerKills, missing.PlayerKills)
	assert.Nil(t, missing.KillsByPlayers)
	assert.NotEmpty(t, missing.AnalysisError)
}

func TestAgentConvertPlainLegacy(t *testing.T) {
	for _, name := range []string{"plain", "damaged gzip"} {
		t.Run(name, func(t *testing.T) {
			a := newAgentServer(t)
			op := a.store(server.Operation{Filename: "legacy", WorldName: "altis", MissionName: "Plain", Date: "2026-01-01", StorageFormat: "json", ConversionStatus: server.ConversionStatusCompleted})
			require.NoError(t, os.WriteFile(filepath.Join(a.data, "legacy.json"), []byte(`{"worldName":"altis","missionName":"Plain","captureDelay":1,"endFrame":3,"entities":[],"events":[]}`), 0644))
			if name == "damaged gzip" {
				require.NoError(t, os.WriteFile(filepath.Join(a.data, "legacy.json.gz"), []byte("broken"), 0644))
			}
			status, answer := a.call("convert_recording", map[string]any{"id": op.ID})
			require.Equal(t, 200, status, answer.Error)
			job := finishJob(t, a, answer)
			require.Equal(t, "succeeded", job.Status, job.Error)
			assert.FileExists(t, filepath.Join(a.data, "legacy", "manifest.pb"))
			assert.FileExists(t, filepath.Join(a.data, "legacy", "chunks", "0000.pb"))
		})
	}
}

func TestConversionRejectsTwoDamagedCopies(t *testing.T) {
	a := newAgentServer(t)
	op := a.store(server.Operation{Filename: "legacy", WorldName: "altis", MissionName: "Plain", Date: "2026-01-01", StorageFormat: "json", ConversionStatus: server.ConversionStatusCompleted})
	require.NoError(t, os.WriteFile(filepath.Join(a.data, "legacy.json.gz"), []byte{0x1f, 0x8b}, 0o644))
	require.NoError(t, os.WriteFile(filepath.Join(a.data, "legacy.json"), []byte("{"), 0o644))
	require.ErrorContains(t, a.worker.ConvertOne(t.Context(), op.ID, op.Filename), "no readable JSON copy")
	assert.NoDirExists(t, filepath.Join(a.data, op.Filename))
}

// JSON playback reads vehicle id 1 and the role of each frame, so the tool
// does, from either stored copy and after a conversion.
func TestAgentPositionsFollowJSONPlayback(t *testing.T) {
	const recording = `{"worldName":"altis","missionName":"Mounted","captureDelay":1,"endFrame":2,"events":[],"entities":[
		{"id":0,"type":"vehicle","name":"Jeep","class":"car","startFrameNum":0,"positions":[[[1,1,0],0,1,[],[0,2]]]},
		{"id":1,"type":"%s","name":"Truck","class":"truck","startFrameNum":0,"positions":[[[5,5,0],0,1,[2],[0,2]]]},
		{"id":2,"type":"unit","name":"Alice","side":"WEST","group":"Alpha","role":"Rifleman","isPlayer":1,"startFrameNum":0,"positions":[
			[[1,2,0],0,1,0,"Alice",1,"Rifleman","Alpha","WEST"],
			[[2,3,0],0,1,1,"Alice",1,"Driver","Alpha","WEST"],
			[[3,4,0],0,1,0,"Alice",1,"","Alpha","WEST"]]}]}`
	for _, gzipped := range []bool{false, true} {
		t.Run(fmt.Sprintf("gzip %t", gzipped), func(t *testing.T) {
			a := newAgentServer(t)
			write := func(name, text string) server.Operation {
				content, path := []byte(text), filepath.Join(a.data, name+".json")
				if gzipped {
					var packed bytes.Buffer
					zw := gzip.NewWriter(&packed)
					_, err := zw.Write(content)
					require.NoError(t, err)
					require.NoError(t, zw.Close())
					content, path = packed.Bytes(), path+".gz"
				}
				require.NoError(t, os.WriteFile(path, content, 0o644))
				return a.store(server.Operation{WorldName: "altis", MissionName: "Mounted", Filename: name, Date: "2026-01-01",
					StorageFormat: "json", ConversionStatus: server.ConversionStatusPending})
			}
			type unit struct{ Role, Vehicle string }
			at := func(op server.Operation, frame int) unit {
				t.Helper()
				status, answer := a.call("positions_at", map[string]any{"id": op.ID, "frame": frame, "player": "Alice"})
				require.Equal(t, http.StatusOK, status, answer.Error)
				var got struct{ Units []unit }
				require.NoError(t, json.Unmarshal(answer.Data, &got))
				require.Len(t, got.Units, 1)
				return got.Units[0]
			}
			op := write("mounted", fmt.Sprintf(recording, "vehicle"))
			assert.Equal(t, unit{Role: "Rifleman"}, at(op, 0))
			assert.Equal(t, unit{Role: "Driver", Vehicle: "Truck"}, at(op, 1))
			assert.Equal(t, unit{Role: "Rifleman"}, at(op, 2), "a frame without a role has the unit's")

			// The converted copy holds no role per frame, in playback either.
			converted, err := a.worker.ConvertPending(t.Context(), op.ID, op.Filename, false)
			require.NoError(t, err)
			require.True(t, converted)
			for _, extension := range []string{".json", ".json.gz"} {
				_ = os.Remove(filepath.Join(a.data, op.Filename+extension))
			}
			assert.Equal(t, unit{Role: "Rifleman"}, at(op, 0))
			assert.Equal(t, unit{Role: "Rifleman", Vehicle: "Truck"}, at(op, 1))

			// Where entity 1 is no vehicle, 1 says only that the unit is mounted.
			flagged := write("flagged", fmt.Sprintf(recording, "unit"))
			assert.Equal(t, unit{Role: "Driver"}, at(flagged, 1))
		})
	}
}

// A URL handed out for a recording serves that recording or nothing, also
// once an upload of the same name has taken its place.
func TestAgentDownloadURLStaysWithItsRecording(t *testing.T) {
	a := newAgentServer(t)
	fetch := func(method, target string, headers ...string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, target, nil)
		for i := 0; i < len(headers); i += 2 {
			req.Header.Set(headers[i], headers[i+1])
		}
		rec := httptest.NewRecorder()
		a.mux.ServeHTTP(rec, req)
		return rec
	}
	urls := func(op server.Operation) []string {
		status, answer := a.call("download_recording", map[string]any{"id": op.ID})
		require.Equal(t, http.StatusOK, status, answer.Error)
		var download struct {
			URL       string
			Recording struct{ Links struct{ Download string } }
		}
		require.NoError(t, json.Unmarshal(answer.Data, &download))
		return []string{download.URL, download.Recording.Links.Download}
	}
	replaced := a.upload("same name")
	old := urls(replaced)
	var tag string
	for _, target := range old {
		rec := fetch(http.MethodGet, target)
		require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
		tag = rec.Header().Get("Etag")
	}

	current := a.upload("same name")
	require.NotEqual(t, replaced.ID, current.ID)
	retired := func(targets []string) {
		t.Helper()
		for _, target := range targets {
			for _, rec := range []*httptest.ResponseRecorder{
				fetch(http.MethodGet, target), fetch(http.MethodHead, target),
				fetch(http.MethodGet, target, "Range", "bytes=0-3"), fetch(http.MethodGet, target, "If-None-Match", tag),
			} {
				assert.Equal(t, http.StatusNotFound, rec.Code, rec.Body.String())
				assert.Equal(t, "private, no-store", rec.Header().Get("Cache-Control"))
				assert.Empty(t, rec.Header().Get("Etag"))
			}
		}
	}
	retired(old)
	latest := urls(current)
	for _, target := range append(latest, "/ocap/data/same%20name.json.gz") {
		rec := fetch(http.MethodGet, target)
		assert.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	}
	retired([]string{"/ocap/data/same%20name.json.gz?id=", "/ocap/data/same%20name.json.gz?id=x"})

	status, answer := a.call("delete_recordings", map[string]any{"filenames": []string{"same name"}, "dryRun": false})
	require.Equal(t, http.StatusOK, status, answer.Error)
	_, err := a.repo.GetByFilename(t.Context(), "same name")
	require.Error(t, err)
	retired(latest)
}
