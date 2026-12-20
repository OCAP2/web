package server

import (
	"archive/zip"
	"context"
	"errors"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/OCAP2/extension/v5/pkg/streaming"
	"github.com/OCAP2/web/internal/maptool"
	"github.com/OCAP2/web/internal/storage"
	"github.com/gorilla/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// adminCall is a call of an admin tool made without the HTTP layer, for a
// handler that does not serve the agent API.
func adminCall(args map[string]any) *agentCall {
	return &agentCall{r: httptest.NewRequest(http.MethodPost, "/", nil),
		p: principal{role: roleAdmin, subject: "config:admin#1"}, role: roleAdmin, args: args}
}

func TestAgentLiveSessions(t *testing.T) {
	rh := newResumeHarness(t, time.Minute)
	fed := rh.dial()
	startResumable(t, fed, "Fed", "m-fed", "p-1")
	last := sendStates(t, fed, 2, 1, 3)
	rh.waitSeq("m-fed", last)
	quiet := rh.dial()
	startResumable(t, quiet, "Quiet", "m-quiet", "p-2")
	stuck := rh.dial()
	startResumable(t, stuck, "Stuck", "m-stuck", "p-3")
	orphan := Operation{MissionName: "Orphan", Filename: "orphan-stream", Date: "2026-01-01", ConversionStatus: ConversionStatusStreaming}
	require.NoError(t, rh.h.repoOperation.Store(t.Context(), &orphan))

	// A session being finalized is not listed.
	done := rh.h.streamRegistry().get("m-stuck")
	done.mu.Lock()
	done.done = true
	done.mu.Unlock()

	result, err := rh.h.toolListLiveSessions(t.Context(), adminCall(nil))
	require.NoError(t, err)
	assert.Equal(t, "2 live sessions; 2 streaming recordings without a resumable session.", result.Summary)
	listed := result.Data.(map[string]any)
	sessions := listed["sessions"].([]liveSession)
	require.Len(t, sessions, 2)
	assert.Equal(t, "m-fed", sessions[0].MissionID)
	assert.Equal(t, "Fed", sessions[0].MissionName)
	assert.Equal(t, "p-1", sessions[0].Producer)
	assert.True(t, sessions[0].Connected)
	assert.Equal(t, last, sessions[0].LastSeq)
	assert.Equal(t, 3, sessions[0].Counts[streaming.TypeSoldierState])
	assert.Equal(t, "m-quiet", sessions[1].MissionID)
	assert.Len(t, listed["withoutSession"], 2, "the orphan row and the finalizing session's row")

	// Finalizing needs a session to name.
	_, err = rh.h.toolFinalizeLiveSession(t.Context(), adminCall(map[string]any{}))
	assertAgentError(t, err, http.StatusBadRequest, "missing_argument")
	_, err = rh.h.toolFinalizeLiveSession(t.Context(), adminCall(map[string]any{"missionId": "m-none"}))
	assertAgentError(t, err, http.StatusNotFound, "not_found")
	_, err = rh.h.toolFinalizeLiveSession(t.Context(), adminCall(map[string]any{"missionId": "m-stuck"}))
	assertAgentError(t, err, http.StatusConflict, "conflict")

	result, err = rh.h.toolFinalizeLiveSession(t.Context(), adminCall(map[string]any{"missionId": "m-fed"}))
	require.NoError(t, err)
	assert.Equal(t, "The session was saved as a partial recording.", result.Summary)
	assert.Equal(t, true, result.Data.(map[string]any)["saved"])
	assert.Nil(t, rh.h.streamRegistry().get("m-fed"))
	_ = fed.SetReadDeadline(time.Now().Add(5 * time.Second))
	for {
		if _, _, err := fed.ReadMessage(); err != nil {
			break // the producer was disconnected
		}
	}
}

func TestAgentFinalizeEmptySessionByRecordingID(t *testing.T) {
	rh := newResumeHarness(t, time.Minute)
	c := rh.dial()
	startResumable(t, c, "Quiet", "m-quiet", "p-2")
	ss := rh.h.streamRegistry().get("m-quiet")
	require.NotNil(t, ss)
	result, err := rh.h.toolFinalizeLiveSession(t.Context(), adminCall(map[string]any{"id": int(ss.opID)}))
	require.NoError(t, err)
	assert.Equal(t, "The session recorded nothing and was dropped.", result.Summary)
	assert.Empty(t, rh.ops())

	breakQueries(t, rh.h.repoOperation, `CREATE TEMP VIEW operations AS SELECT 1 AS x`)
	_, err = rh.h.toolListLiveSessions(t.Context(), adminCall(nil))
	require.Error(t, err)
}

func TestAgentFinalizeRejectsConflictingLiveSessions(t *testing.T) {
	a := newAgentHarness(t, "public")
	a.h.setting.Streaming = Streaming{Enabled: true, ResumeGrace: time.Minute}
	var streams sync.WaitGroup
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		streams.Add(1)
		defer streams.Done()
		a.srv.Mux.ServeHTTP(w, r)
	}))
	t.Cleanup(streams.Wait)
	t.Cleanup(srv.Close)
	t.Cleanup(func() { retire(a.h) })
	url := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ocap/api/v1/stream?secret=" + testSecret
	first, _, err := websocket.DefaultDialer.Dial(url, nil)
	require.NoError(t, err)
	t.Cleanup(func() { first.Close() })
	second, _, err := websocket.DefaultDialer.Dial(url, nil)
	require.NoError(t, err)
	t.Cleanup(func() { second.Close() })
	startResumable(t, first, "Active", "mission-first", "producer-first")
	startResumable(t, second, "Quiet", "mission-second", "producer-second")
	rh := &resumeHarness{t: t, h: a.h}
	firstSeq := sendStates(t, first, 2, 1, 3)
	rh.waitSeq("mission-first", firstSeq)
	secondSession := rh.waitSeq("mission-second", 1)
	before := rh.ops()
	require.Len(t, before, 2)
	for _, op := range before {
		require.Equal(t, ConversionStatusStreaming, op.ConversionStatus)
	}

	status, env := a.call("finalize_live_session", testAdminKey, map[string]any{"missionId": "mission-first", "id": secondSession.opID})
	require.Equal(t, http.StatusBadRequest, status)
	assert.Equal(t, "invalid_argument", env.Error.Code)
	assert.ElementsMatch(t, before, rh.ops())
	status, env = a.call("list_live_sessions", testAdminKey, nil)
	require.Equal(t, http.StatusOK, status, env.Error)
	live := data[struct{ Sessions []liveSession }](t, env).Sessions
	require.Len(t, live, 2)
	for _, session := range live {
		assert.True(t, session.Connected, session.MissionID)
	}
	// Each original connection can still contribute new frames to its session.
	rh.waitSeq("mission-first", sendStates(t, first, firstSeq+1, 4, 4))
	rh.waitSeq("mission-second", sendStates(t, second, 2, 1, 1))
}

func assertAgentError(t *testing.T, err error, status int, code string) {
	t.Helper()
	var aerr *agentError
	require.ErrorAs(t, err, &aerr)
	assert.Equal(t, status, aerr.Status)
	assert.Equal(t, code, aerr.Code)
}

// writeGradMehZip writes a minimal grad_meh export of world as a .zip.
func writeGradMehZip(t *testing.T, path, world string) {
	t.Helper()
	f, err := os.Create(path)
	require.NoError(t, err)
	defer f.Close()
	zw := zip.NewWriter(f)
	w, err := zw.Create(world + "/meta.json")
	require.NoError(t, err)
	_, err = w.Write([]byte(`{"worldName":"` + world + `","worldSize":10240}`))
	require.NoError(t, err)
	_, err = zw.Create(world + "/sat/")
	require.NoError(t, err)
	require.NoError(t, zw.Close())
}

func TestAgentMapTools(t *testing.T) {
	without := newAgentHarness(t, "public")
	for tool, args := range map[string]map[string]any{
		"import_map": {"path": "x"}, "restyle_maps": nil, "cancel_map_job": {"id": "x"}, "delete_map": {"name": "x"},
	} {
		status, env := without.call(tool, testAdminKey, args)
		assert.Equal(t, http.StatusServiceUnavailable, status, tool)
		assert.Equal(t, "unavailable", env.Error.Code)
	}

	extractRoot := t.TempDir()
	mkdirTemp := mtMkdirTemp
	mtMkdirTemp = func(_, pattern string) (string, error) { return os.MkdirTemp(extractRoot, pattern) }
	defer func() { mtMkdirTemp = mkdirTemp }()

	exports := t.TempDir()
	a := newAgentHarness(t, "public", func(h *Handler) {
		h.setting.API.MapImportDir = exports
		WithMapTool(maptool.NewJobManager(h.setting.Maps, nil), nil, h.setting.Maps)(h)
	})
	zipPath := filepath.Join(exports, "Tanoa.ZIP")
	writeGradMehZip(t, zipPath, "tanoa")
	status, env := a.call("import_map", testAdminKey, map[string]any{"path": zipPath})
	require.Equal(t, http.StatusOK, status, env.Error)
	job := data[maptool.JobInfo](t, env)
	assert.Equal(t, "tanoa", job.WorldName)
	assert.Equal(t, "Importing tanoa as map job "+job.ID+".", env.Summary)

	dir := filepath.Join(exports, "export")
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "sat"), 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "meta.json"), []byte(`{"worldName":"altis","worldSize":30720}`), 0o644))
	status, env = a.call("import_map", testAdminKey, map[string]any{"path": dir})
	require.Equal(t, http.StatusOK, status, env.Error)
	dirJob := data[maptool.JobInfo](t, env)
	assert.Equal(t, "altis", dirJob.WorldName)

	status, env = a.call("cancel_map_job", testAdminKey, map[string]any{"id": dirJob.ID})
	require.Equal(t, http.StatusOK, status, env.Error)
	assert.Equal(t, "Map job "+dirJob.ID+" cancelled.", env.Summary)
	status, env = a.call("cancel_map_job", testAdminKey, map[string]any{"id": "nope"})
	assert.Equal(t, http.StatusNotFound, status)

	notExport := filepath.Join(exports, "empty")
	require.NoError(t, os.Mkdir(notExport, 0o755))
	badZip := filepath.Join(exports, "bad.zip")
	require.NoError(t, os.WriteFile(badZip, []byte("not a zip"), 0o644))
	text := filepath.Join(exports, "notes.txt")
	require.NoError(t, os.WriteFile(text, nil, 0o644))
	badMeta := filepath.Join(exports, "badmeta")
	require.NoError(t, os.MkdirAll(filepath.Join(badMeta, "sat"), 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(badMeta, "meta.json"), []byte(`{`), 0o644))
	for path, want := range map[string]string{
		filepath.Join(exports, "missing.zip"): "cannot read",
		text:                                  "neither a .zip nor a directory",
		notExport:                             "not a valid grad_meh export",
		badZip:                                "failed to extract zip",
		badMeta:                               "invalid grad_meh meta.json",
	} {
		status, env = a.call("import_map", testAdminKey, map[string]any{"path": path})
		assert.Equal(t, http.StatusBadRequest, status, path)
		assert.Contains(t, env.Error.Message, want, path)
	}
	entries, err := os.ReadDir(extractRoot)
	require.NoError(t, err)
	assert.Len(t, entries, 1, "a failed import removes its extraction")

	mtMkdirTemp = func(string, string) (string, error) { return "", errors.New("disk full") }
	status, _ = a.call("import_map", testAdminKey, map[string]any{"path": zipPath})
	assert.Equal(t, http.StatusInternalServerError, status)

	status, env = a.call("restyle_maps", testAdminKey, nil)
	assert.Equal(t, http.StatusBadRequest, status)
	assert.Equal(t, "no maps found", env.Error.Message)
	world := filepath.Join(a.maps, "stratis")
	require.NoError(t, os.MkdirAll(world, 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(world, "map.json"), []byte(`{"worldName":"stratis"}`), 0o644))
	status, env = a.call("restyle_maps", testAdminKey, nil)
	require.Equal(t, http.StatusOK, status, env.Error)
	assert.Contains(t, env.Summary, "Restyling every map as job restyle-")

	status, env = a.call("delete_map", testAdminKey, map[string]any{"name": "stratis"})
	require.Equal(t, http.StatusOK, status, env.Error)
	assert.NoDirExists(t, world)
	status, _ = a.call("delete_map", testAdminKey, map[string]any{"name": "../escape"})
	assert.Equal(t, http.StatusBadRequest, status)
	require.NoError(t, os.MkdirAll(filepath.Join(world, "tiles"), 0o755))
	status, _ = a.call("delete_map", testAdminKey, map[string]any{"name": "stratis/tiles"})
	assert.Equal(t, http.StatusBadRequest, status, "a nested path is not a world")
	assert.DirExists(t, filepath.Join(world, "tiles"))

	broken := newAgentHarness(t, "public", func(h *Handler) {
		WithMapTool(maptool.NewJobManager(h.setting.Maps, nil), nil, "invalid\x00path")(h)
	})
	status, _ = broken.call("restyle_maps", testAdminKey, nil)
	assert.Equal(t, http.StatusInternalServerError, status)
}

func TestAgentImportsMapsOnlyFromTheirDirectory(t *testing.T) {
	base := t.TempDir()
	exports := filepath.Join(base, "exports")
	outside := filepath.Join(base, "exports-private")
	a := newAgentHarness(t, "public", func(h *Handler) {
		WithMapTool(maptool.NewJobManager(h.setting.Maps, nil), nil, h.setting.Maps)(h)
	})
	status, env := a.call("import_map", testAdminKey, map[string]any{"path": exports})
	assert.Equal(t, http.StatusServiceUnavailable, status, "off until a directory is configured")
	assert.Contains(t, env.Error.Hint, "api.mapImportDir")
	a.h.setting.API.MapImportDir = exports
	status, _ = a.call("import_map", testAdminKey, map[string]any{"path": exports})
	assert.Equal(t, http.StatusServiceUnavailable, status, "the directory does not exist")

	for _, dir := range []string{filepath.Join(exports, "inside", "sat"), filepath.Join(outside, "sat")} {
		require.NoError(t, os.MkdirAll(dir, 0o755))
		require.NoError(t, os.WriteFile(filepath.Join(filepath.Dir(dir), "meta.json"), []byte(`{"worldName":"tanoa","worldSize":10240}`), 0o644))
	}
	for _, path := range []string{"inside", filepath.Join(exports, "inside"), filepath.Join("x", "..", "inside")} {
		status, env = a.call("import_map", testAdminKey, map[string]any{"path": path})
		require.Equal(t, http.StatusOK, status, env.Error)
		assert.Equal(t, "tanoa", data[maptool.JobInfo](t, env).WorldName)
	}
	refused := []string{outside, filepath.Join("..", "exports-private"), filepath.Join(exports, "..", "exports-private"), base, filepath.Join(base, "missing.zip")}
	if os.Symlink(outside, filepath.Join(exports, "link")) == nil {
		refused = append(refused, "link")
	}
	for _, path := range refused {
		status, env = a.call("import_map", testAdminKey, map[string]any{"path": path})
		assert.Equal(t, http.StatusBadRequest, status, path)
		assert.Contains(t, env.Error.Message, "is not inside api.mapImportDir", path)
	}
}

// A cancelled queued import never runs: no map is published and its
// extraction is removed.
func TestAgentCancelQueuedMapJobNeverRuns(t *testing.T) {
	extractRoot := t.TempDir()
	mkdirTemp := mtMkdirTemp
	mtMkdirTemp = func(_, pattern string) (string, error) { return os.MkdirTemp(extractRoot, pattern) }
	defer func() { mtMkdirTemp = mkdirTemp }()

	var mu sync.Mutex
	var ran []string
	var manager *maptool.JobManager
	exports := t.TempDir()
	a := newAgentHarness(t, "public", func(h *Handler) {
		h.setting.API.MapImportDir = exports
		manager = maptool.NewJobManager(h.setting.Maps, func() *maptool.Pipeline {
			return maptool.NewPipeline([]maptool.Stage{{Name: "publish", Run: func(_ context.Context, job *maptool.Job) error {
				mu.Lock()
				defer mu.Unlock()
				ran = append(ran, job.WorldName)
				return nil
			}}})
		})
		WithMapTool(manager, nil, h.setting.Maps)(h)
	})
	imported := map[string]string{}
	for _, world := range []string{"tanoa", "stratis"} {
		path := filepath.Join(exports, world+".zip")
		writeGradMehZip(t, path, world)
		status, env := a.call("import_map", testAdminKey, map[string]any{"path": path})
		require.Equal(t, http.StatusOK, status, env.Error)
		imported[world] = data[maptool.JobInfo](t, env).ID
	}
	status, env := a.call("cancel_map_job", testAdminKey, map[string]any{"id": imported["tanoa"]})
	require.Equal(t, http.StatusOK, status, env.Error)

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	go manager.Start(ctx)
	require.Eventually(t, func() bool {
		return manager.GetJob(imported["stratis"]).Status == maptool.StatusDone
	}, 5*time.Second, time.Millisecond)
	mu.Lock()
	defer mu.Unlock()
	assert.Equal(t, []string{"stratis"}, ran)
	assert.NoDirExists(t, filepath.Join(a.maps, "tanoa"))
	assert.Equal(t, maptool.StatusCancelled, manager.GetJob(imported["tanoa"]).Status)
	require.Eventually(t, func() bool {
		entries, err := os.ReadDir(extractRoot)
		return err == nil && len(entries) == 0
	}, 5*time.Second, time.Millisecond, "both extractions are removed")
}

// Two imports of the same export, submitted at once, are two jobs: cancelling
// the first by the id it returned leaves the second to run with its staging,
// and the cancelled one never runs.
func TestAgentCancelOneOfTwoImportsOfTheSameWorld(t *testing.T) {
	var mu sync.Mutex
	var ran []string
	var manager *maptool.JobManager
	export := t.TempDir()
	a := newAgentHarness(t, "public", func(h *Handler) {
		h.setting.API.MapImportDir = export
		manager = maptool.NewJobManager(h.setting.Maps, func() *maptool.Pipeline {
			return maptool.NewPipeline([]maptool.Stage{{Name: "publish", Run: func(_ context.Context, job *maptool.Job) error {
				if _, err := os.Stat(job.TempDir); err != nil {
					return err // the staging of this job was removed
				}
				mu.Lock()
				defer mu.Unlock()
				ran = append(ran, job.ID)
				return nil
			}}})
		})
		WithMapTool(manager, nil, h.setting.Maps)(h)
	})
	require.NoError(t, os.MkdirAll(filepath.Join(export, "tanoa", "sat"), 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(export, "tanoa", "meta.json"), []byte(`{"worldName":"tanoa","worldSize":10240}`), 0o644))
	var ids []string
	for range 2 {
		status, env := a.call("import_map", testAdminKey, map[string]any{"path": export})
		require.Equal(t, http.StatusOK, status, env.Error)
		ids = append(ids, data[maptool.JobInfo](t, env).ID)
	}
	require.NotEqual(t, ids[0], ids[1], "each import has an id of its own")
	first, second := manager.GetJob(ids[0]), manager.GetJob(ids[1])
	require.NotNil(t, first)
	require.NotNil(t, second)
	assert.NotEqual(t, first.ID, second.ID)

	status, env := a.call("cancel_map_job", testAdminKey, map[string]any{"id": ids[0]})
	require.Equal(t, http.StatusOK, status, env.Error)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	go manager.Start(ctx)
	require.Eventually(t, func() bool { return manager.GetJob(ids[1]).Status == maptool.StatusDone }, 5*time.Second, time.Millisecond)
	assert.Equal(t, maptool.StatusCancelled, manager.GetJob(ids[0]).Status)
	mu.Lock()
	defer mu.Unlock()
	assert.Equal(t, []string{ids[1]}, ran, "only the second import ran")
}

const orphanJSON = `{"worldName":"altis","missionName":"Synthetic","endFrame":5,"entities":[],"events":[]}`

// archiveHarness is the seeded archive with unlisted files around it.
func archiveHarness(t *testing.T, opts ...HandlerOption) (*agentHarness, archiveFixture) {
	t.Helper()
	a := newAgentHarness(t, "public", opts...)
	f := a.seedArchive()
	writeReplayCopy(t, filepath.Join(a.data, "lost"), "lost")
	a.write("orphan.json.gz", string(gzipBytes(t, orphanJSON)))
	a.write("stray.json", orphanJSON)
	a.write("notes.txt", "not a recording")
	a.write("empty/readme", "a directory without a manifest")
	a.write(".upload-staging/x/recording.json.gz", "staged")
	a.h.now = func() time.Time { return time.Now().Add(time.Hour) }
	return a, f
}

func TestAgentCheckArchive(t *testing.T) {
	a, f := archiveHarness(t)
	failed := a.store(Operation{MissionName: "Failed", Filename: "failed", Date: "2026-01-01", ConversionStatus: ConversionStatusFailed})
	a.write("failed.json.gz", "synthetic")

	status, env := a.call("check_archive", testAdminKey, nil)
	require.Equal(t, http.StatusOK, status, env.Error)
	assert.Equal(t, "7 recordings: 1 without files, 3 unlisted files, 1 failed conversions, 4 stale indexes.", env.Summary)
	report := data[archiveReport](t, env)
	assert.Equal(t, []archiveItem{item(f.ghost)}, report.MissingFiles)
	assert.Equal(t, []archiveItem{item(failed)}, report.FailedConversions)
	assert.Equal(t, 1, report.PendingCount)
	var orphans []string
	for _, o := range report.OrphanFiles {
		orphans = append(orphans, o.Name+":"+o.Kind)
	}
	assert.Equal(t, []string{"lost:protobuf", "orphan.json.gz:json.gz", "stray.json:json"}, orphans)
	assert.Equal(t, dirSize(filepath.Join(a.data, "lost")), report.OrphanFiles[0].Bytes)
	assert.False(t, report.Truncated)
	require.Len(t, env.Next, 1)
	assert.Equal(t, "cleanup_archive", env.Next[0].Tool)

	clean := newAgentHarness(t, "public")
	status, env = clean.call("check_archive", testAdminKey, nil)
	require.Equal(t, http.StatusOK, status)
	assert.Empty(t, env.Next, "nothing to clean up")
}

func TestCheckArchiveTruncatesLongLists(t *testing.T) {
	a := newAgentHarness(t, "public")
	for i := range maxArchiveItems + 1 {
		name := "f" + string(rune('a'+i/26)) + string(rune('a'+i%26))
		a.store(Operation{MissionName: name, Filename: name, Date: "2026-01-01", ConversionStatus: ConversionStatusFailed})
		a.write("o-"+name+".json", orphanJSON)
	}
	report, err := a.h.checkArchive(t.Context())
	require.NoError(t, err)
	assert.True(t, report.Truncated)
	assert.Len(t, report.MissingFiles, maxArchiveItems)
	assert.Len(t, report.OrphanFiles, maxArchiveItems)
}

func TestCheckArchiveFailures(t *testing.T) {
	a := newAgentHarness(t, "public")
	breakQueries(t, a.repo, `CREATE TEMP VIEW operations AS SELECT 1 AS x`)
	_, err := a.h.checkArchive(t.Context())
	require.Error(t, err, "the list fails")

	// The list works and the player index query does not.
	b := newAgentHarness(t, "public")
	breakQueries(t, b.repo, `CREATE TEMP VIEW operations AS SELECT id, world_name, mission_name, mission_duration, filename, date, tag,
		storage_format, conversion_status, schema_version, chunk_count, player_count, kill_count, side_composition, player_kill_count,
		focus_start, focus_end, mission_author, stats_revision FROM main.operations`)
	_, err = b.h.checkArchive(t.Context())
	require.Error(t, err)

	c := newAgentHarness(t, "public")
	c.h.setting.Data = filepath.Join(c.data, "missing")
	_, err = c.h.checkArchive(t.Context())
	require.Error(t, err, "an unreadable data directory fails the check")
	status, _ := c.call("check_archive", testAdminKey, nil)
	assert.Equal(t, http.StatusInternalServerError, status)
	status, _ = c.call("cleanup_archive", testAdminKey, map[string]any{"actions": []string{"retryFailed"}})
	assert.Equal(t, http.StatusInternalServerError, status)
}

func TestAgentCleanupArchiveDryRun(t *testing.T) {
	a, f := archiveHarness(t)
	failed := a.store(Operation{MissionName: "Failed", Filename: "failed", Date: "2026-01-01", ConversionStatus: ConversionStatusFailed})
	a.write("failed.json.gz", "synthetic")
	a.store(Operation{MissionName: "Native failed", Filename: "nativefail", Date: "2026-01-01", ConversionStatus: ConversionStatusFailed})
	a.writeNativeRecording("nativefail")
	status, env := a.call("cleanup_archive", testAdminKey, map[string]any{"actions": cleanupActions})
	require.Equal(t, http.StatusOK, status, env.Error)
	assert.Equal(t, "Would change: deleteMissingRows 1, removeOrphanFiles 3, retryFailed 1, reindexStale 4.", env.Summary)
	retry := data[struct {
		Outcomes []cleanupOutcome `json:"outcomes"`
	}](t, env).Outcomes[2]
	assert.Equal(t, []string{"failed"}, retry.Changed)
	assert.Equal(t, []string{"nativefail: native v2 recording cannot be replaced by legacy conversion; its files are kept"}, retry.Skipped,
		"the dry run skips what the cleanup would skip")
	unchanged, err := a.repo.GetByID(t.Context(), idOf(failed))
	require.NoError(t, err)
	assert.Equal(t, ConversionStatusFailed, unchanged.ConversionStatus)
	assert.FileExists(t, filepath.Join(a.data, "stray.json"))
	got, err := a.repo.GetByID(t.Context(), idOf(f.ghost))
	require.NoError(t, err)
	assert.Equal(t, "Ghost", got.MissionName, "a dry run changes nothing")

	status, env = a.call("cleanup_archive", testAdminKey, map[string]any{"actions": []string{}})
	assert.Equal(t, http.StatusBadRequest, status)
	assert.Equal(t, "missing_argument", env.Error.Code)
}

func TestAgentCleanupArchive(t *testing.T) {
	a, f := archiveHarness(t)
	failed := a.store(Operation{MissionName: "Failed", Filename: "failed", Date: "2026-01-01", ConversionStatus: ConversionStatusFailed})
	a.write("failed.json.gz", "synthetic")
	native := a.store(Operation{MissionName: "Native failed", Filename: "nativefail", Date: "2026-01-01", ConversionStatus: ConversionStatusFailed})
	a.writeNativeRecording("nativefail")
	// A file written moments ago may belong to an upload in progress.
	recent := filepath.Join(a.data, "stray.json")
	require.NoError(t, os.Chtimes(recent, time.Now().Add(2*time.Hour), time.Now().Add(2*time.Hour)))
	remove := archiveRemoveAll
	archiveRemoveAll = func(path string) error {
		if filepath.Base(path) == "lost" {
			return errors.New("in use")
		}
		return remove(path)
	}
	defer func() { archiveRemoveAll = remove }()

	status, env := a.call("cleanup_archive", testAdminKey, map[string]any{"actions": cleanupActions, "dryRun": false})
	require.Equal(t, http.StatusOK, status, env.Error)
	assert.Equal(t, "Changed: deleteMissingRows 1, removeOrphanFiles 1, retryFailed 1, reindexStale 4.", env.Summary)
	outcomes := data[struct {
		Outcomes []cleanupOutcome `json:"outcomes"`
	}](t, env).Outcomes
	assert.Equal(t, []string{"lost: in use", "stray.json: changed in the last 10 minutes"}, outcomes[1].Skipped)
	assert.Equal(t, []string{"nativefail: native v2 recording cannot be replaced by legacy conversion; its files are kept"}, outcomes[2].Skipped)
	require.NotEmpty(t, outcomes[3].Job)
	job := a.finishedJob(outcomes[3].Job)
	assert.Equal(t, jobSucceeded, job.Status, job.Error)
	assert.Equal(t, map[string]any{"reindexed": float64(3), "deleted": float64(1), "failed": []any{}, "incomplete": []any{}}, roundTrip(t, job.Result))
	assert.Len(t, a.worker.reindexed, 3, "the deleted listing is not reindexed")

	_, err := a.repo.GetByID(t.Context(), idOf(f.ghost))
	require.Error(t, err, "the listing without files is deleted")
	assert.NoFileExists(t, filepath.Join(a.data, "orphan.json.gz"))
	assert.Equal(t, ConversionStatusPending, a.status(failed))
	assert.Equal(t, ConversionStatusFailed, a.status(native))

	// With nothing stale, no job starts.
	clean := newAgentHarness(t, "public")
	status, env = clean.call("cleanup_archive", testAdminKey, map[string]any{"actions": []string{"reindexStale"}, "dryRun": false})
	require.Equal(t, http.StatusOK, status)
	assert.Empty(t, data[struct {
		Outcomes []cleanupOutcome `json:"outcomes"`
	}](t, env).Outcomes[0].Job)
}

func TestAgentCleanupArchiveFailures(t *testing.T) {
	a, f := archiveHarness(t)
	breakQueries(t, a.repo, `CREATE TRIGGER keep_rows BEFORE DELETE ON operations BEGIN SELECT RAISE(ABORT, 'kept'); END`)
	status, env := a.call("cleanup_archive", testAdminKey, map[string]any{"actions": []string{"deleteMissingRows"}, "dryRun": false})
	require.Equal(t, http.StatusOK, status, env.Error)
	outcome := data[struct {
		Outcomes []cleanupOutcome `json:"outcomes"`
	}](t, env).Outcomes[0]
	assert.Empty(t, outcome.Changed)
	require.Len(t, outcome.Skipped, 1)
	assert.Contains(t, outcome.Skipped[0], f.ghost.Filename+": ")

	// A reindex job is already running.
	a.worker.block = make(chan struct{})
	status, _ = a.call("cleanup_archive", testAdminKey, map[string]any{"actions": []string{"reindexStale"}, "dryRun": false})
	require.Equal(t, http.StatusOK, status)
	status, env = a.call("cleanup_archive", testAdminKey, map[string]any{"actions": []string{"reindexStale"}, "dryRun": false})
	assert.Equal(t, http.StatusConflict, status)
	assert.Equal(t, "job_running", env.Error.Code)
	close(a.worker.block)

	// Combined with destructive actions, a refused reindex changes nothing:
	// the busy job, or one that cannot be recorded.
	for name, refuse := range map[string]func(*agentHarness) func(){
		"busy": func(b *agentHarness) func() {
			release, err := b.h.agentJobs.admit("reindex")
			require.NoError(t, err)
			return release
		},
		"unrecordable": func(b *agentHarness) func() {
			breakQueries(t, b.repo, `CREATE TRIGGER refuse_jobs BEFORE INSERT ON agent_jobs BEGIN SELECT RAISE(ABORT, 'refused'); END`)
			return func() {}
		},
	} {
		b, bf := archiveHarness(t)
		failed := b.store(Operation{MissionName: "Failed", Filename: "failed", Date: "2026-01-01", ConversionStatus: ConversionStatusFailed})
		b.write("failed.json.gz", "synthetic")
		b.write("failed/partial.pb", "partial")
		release := refuse(b)
		status, env = b.call("cleanup_archive", testAdminKey, map[string]any{"actions": cleanupActions, "dryRun": false})
		release()
		assert.NotEqual(t, http.StatusOK, status, name)
		assert.Nil(t, env.Data, name)
		_, err := b.repo.GetByID(t.Context(), idOf(bf.ghost))
		require.NoError(t, err, "%s: the listing without files is kept", name)
		assert.DirExists(t, filepath.Join(b.data, "lost"), "%s: the orphan is kept", name)
		assert.Equal(t, ConversionStatusFailed, b.status(failed), "%s: the failed row is not reset", name)
		assert.FileExists(t, filepath.Join(b.data, "failed", "partial.pb"), name)
	}

	without := newAgentHarness(t, "public", WithRecordingWorker(nil))
	status, env = without.call("cleanup_archive", testAdminKey, map[string]any{"actions": []string{"reindexStale"}, "dryRun": false})
	assert.Equal(t, http.StatusServiceUnavailable, status)
	status, _ = without.call("cleanup_archive", testAdminKey, map[string]any{"actions": []string{"reindexStale"}})
	assert.Equal(t, http.StatusOK, status, "a dry run needs no worker")
}

func TestReindexJobFailures(t *testing.T) {
	a, f := archiveHarness(t)
	a.worker.statsErr = errors.New("synthetic stats failure")
	job, err := a.h.launchReindexJob([]archiveItem{item(f.alpha), {ID: 9999, Filename: "gone"}}, "test", nil)
	require.NoError(t, err)
	done := a.finishedJob(job.ID)
	assert.Equal(t, jobFailed, done.Status)
	assert.Equal(t, "1 recordings could not be reindexed (0 incomplete)", done.Error, "a deleted one is not a failure")

	// A recording whose control and position data is incomplete was not
	// rebuilt: it is not counted as reindexed.
	a.worker.statsErr = errors.Join(ErrPlayerIndexIncomplete, errors.New("movement chunk 2: missing"))
	job, err = a.h.launchReindexJob([]archiveItem{item(f.alpha), item(f.bravo)}, "test", nil)
	require.NoError(t, err)
	done = a.finishedJob(job.ID)
	assert.Equal(t, jobFailed, done.Status)
	assert.Equal(t, "2 recordings could not be reindexed (2 incomplete)", done.Error)
	result := roundTrip(t, done.Result).(map[string]any)
	assert.EqualValues(t, 0, result["reindexed"])
	assert.Len(t, result["incomplete"], 2)
	assert.Empty(t, result["failed"])

	canceled, cancel := context.WithCancel(t.Context())
	cancel()
	b := newAgentHarness(t, "public", WithBackgroundContext(canceled))
	bf := b.seedArchive()
	job, err = b.h.launchReindexJob([]archiveItem{item(bf.alpha)}, "test", nil)
	require.NoError(t, err)
	done = b.finishedJob(job.ID)
	assert.Equal(t, jobFailed, done.Status)
	assert.Equal(t, context.Canceled.Error(), done.Error)
}

// A stored key may itself end in .json or .gz. Its artifacts are named after
// the whole key, so cleanup must not look for them under a shorter one.
func TestAgentCleanupKeepsRecordingsWithSuffixedKeys(t *testing.T) {
	a := newAgentHarness(t, "public")
	a.h.now = func() time.Time { return time.Now().Add(time.Hour) }
	debrief := a.store(Operation{MissionName: "Debrief", Filename: "debrief.json", Date: "2026-01-01", ConversionStatus: ConversionStatusCompleted})
	a.write("debrief.json.json.gz", "playable bytes")
	a.writeNativeRecording("debrief.json")
	packed := a.store(Operation{MissionName: "Packed", Filename: "packed.gz", Date: "2026-01-01", ConversionStatus: ConversionStatusCompleted})
	a.write("packed.gz.json", "playable json")

	// An older row may name its file exactly. Neither of them is removed.
	named := a.store(Operation{MissionName: "Named", Filename: "named.json.gz", Date: "2026-01-01", ConversionStatus: ConversionStatusCompleted})
	a.write("named.json.gz", "kept")
	owned, err := a.h.artifactOwned(t.Context(), orphanFile{Name: "named.json.gz", Kind: "json.gz", key: "named", path: filepath.Join(a.data, "named.json.gz")})
	require.NoError(t, err)
	assert.True(t, owned)

	report, err := a.h.checkArchive(t.Context())
	require.NoError(t, err)
	assert.Empty(t, report.MissingFiles)
	assert.Empty(t, report.OrphanFiles)

	status, env := a.call("cleanup_archive", testAdminKey, map[string]any{"actions": []string{"deleteMissingRows", "removeOrphanFiles"}, "dryRun": false})
	require.Equal(t, http.StatusOK, status, env.Error)
	assert.Equal(t, "Changed: deleteMissingRows 0, removeOrphanFiles 0.", env.Summary)
	for _, op := range []Operation{debrief, packed, named} {
		_, err := a.repo.GetByID(t.Context(), idOf(op))
		require.NoError(t, err)
	}
	for name, content := range map[string]string{"debrief.json.json.gz": "playable bytes", "packed.gz.json": "playable json"} {
		got, err := os.ReadFile(filepath.Join(a.data, name))
		require.NoError(t, err)
		assert.Equal(t, content, string(got))
	}
	assert.FileExists(t, filepath.Join(a.data, "debrief.json", "manifest.pb"))
}

// What the scan found is only a candidate: a recording published, or an upload
// left to roll back, before the removal keeps its row and its bytes.
func TestAgentCleanupRechecksUnderThePublicationReservation(t *testing.T) {
	a, f := archiveHarness(t)
	ctx := t.Context()
	report, err := a.h.checkArchive(ctx)
	require.NoError(t, err)
	orphans := map[string]orphanFile{}
	for _, o := range report.OrphanFiles {
		orphans[o.Name] = o
	}
	cutoff := a.h.clock()

	// An upload publishes the orphan's name while the removal waits.
	release := a.repo.holdPublication("orphan")
	removed := make(chan error, 1)
	go func() { removed <- a.h.removeOrphan(ctx, orphans["orphan.json.gz"], cutoff, false) }()
	published := a.store(Operation{MissionName: "Published", Filename: "orphan", Date: "2026-01-01", ConversionStatus: ConversionStatusCompleted})
	a.write("orphan.json.gz", "published bytes")
	release()
	require.EqualError(t, <-removed, "belongs to a listed recording")
	got, err := os.ReadFile(filepath.Join(a.data, "orphan.json.gz"))
	require.NoError(t, err)
	assert.Equal(t, "published bytes", string(got))
	_, err = a.repo.GetByID(ctx, idOf(published))
	require.NoError(t, err)

	// The row without files gets them before it is deleted.
	ghost := report.MissingFiles[0]
	a.write(f.ghost.Filename+".json.gz", "late bytes")
	require.EqualError(t, a.h.deleteMissingRow(ctx, ghost, false), "changed since the check")
	assert.FileExists(t, filepath.Join(a.data, f.ghost.Filename+".json.gz"))

	// A failed rollback's journal reserves both.
	require.NoError(t, os.Remove(filepath.Join(a.data, f.ghost.Filename+".json.gz")))
	for _, name := range []string{f.ghost.Filename, "stray"} {
		_, err = a.repo.db.ExecContext(ctx, `INSERT INTO upload_swaps (filename, stage) VALUES (?, ?)`, name, "upload-"+name)
		require.NoError(t, err)
	}
	require.EqualError(t, a.h.deleteMissingRow(ctx, ghost, false), "recording upload recovery is pending")
	require.EqualError(t, a.h.removeOrphan(ctx, orphans["stray.json"], cutoff, false), "recording upload recovery is pending")
	assert.FileExists(t, filepath.Join(a.data, "stray.json"))
	_, err = a.repo.db.ExecContext(ctx, `DELETE FROM upload_swaps`)
	require.NoError(t, err)

	// An orphan that turned into something else, or is being written.
	require.NoError(t, os.Remove(filepath.Join(a.data, "stray.json")))
	require.ErrorIs(t, a.h.removeOrphan(ctx, orphans["stray.json"], cutoff, false), fs.ErrNotExist)
	a.write("stray.json/kept", "a directory now")
	require.EqualError(t, a.h.removeOrphan(ctx, orphans["stray.json"], cutoff, false), "changed since the check")
	require.EqualError(t, a.h.removeOrphan(ctx, orphans["lost"], time.Now().Add(-time.Minute), false), "changed in the last 10 minutes")
	require.NoError(t, a.h.removeOrphan(ctx, orphans["lost"], cutoff, true))
	assert.DirExists(t, filepath.Join(a.data, "lost"))

	// A row deleted since the scan is left alone, as are files written under
	// its name afterwards.
	require.NoError(t, a.repo.Delete(ctx, ghost.ID))
	require.EqualError(t, a.h.deleteMissingRow(ctx, ghost, false), "already removed")
}

// On a disk that ignores case, another spelling of a stored name is its file.
func TestArtifactOwnedFollowsTheDisk(t *testing.T) {
	a := newAgentHarness(t, "public")
	a.store(Operation{MissionName: "Cased", Filename: "Cased", Date: "2026-01-01", ConversionStatus: ConversionStatusCompleted})
	a.write("cased.json.gz", "synthetic")
	orphan := orphanFile{Name: "cased.json.gz", Kind: "json.gz", key: "cased", path: filepath.Join(a.data, "cased.json.gz")}
	owned, err := a.h.artifactOwned(t.Context(), orphan)
	require.NoError(t, err)
	_, statErr := os.Stat(filepath.Join(a.data, "Cased.json.gz"))
	assert.Equal(t, statErr == nil, owned, "owned exactly when the disk reads it as the stored name")
}

func TestRecordingArtifactsMissing(t *testing.T) {
	a := newAgentHarness(t, "public")
	assert.True(t, a.h.recordingArtifactsMissing(".."), "no name a recording can use")
	assert.True(t, a.h.recordingArtifactsMissing("absent"))
	a.write("chunksonly/chunks/0000.pb", "synthetic")
	assert.False(t, a.h.recordingArtifactsMissing("chunksonly"), "chunks without a manifest may still be recovered")
	assert.Equal(t, artifactsPartial, a.h.recordingArtifacts("chunksonly"))
	a.write("packedmanifest/manifest.pb.zst", "synthetic")
	assert.False(t, a.h.recordingArtifactsMissing("packedmanifest"))
	// A name the disk refuses to look up is not proof of absence.
	long := strings.Repeat("n", 300)
	if _, err := os.Stat(filepath.Join(a.data, long)); !errors.Is(err, fs.ErrNotExist) {
		assert.False(t, a.h.recordingArtifactsMissing(long))
	}
}

// A native stream flushes chunks before finalization writes its manifest, and
// startup marks such an interrupted row failed. Its row and chunks are a
// partial recording, reported apart and never deleted as missing.
func TestAgentCleanupKeepsPartialRecordings(t *testing.T) {
	a := newAgentHarness(t, "public")
	a.h.now = func() time.Time { return time.Now().Add(time.Hour) }
	// A stream the server stopped during: its row is native and was
	// streaming, its chunks were flushed, and the manifest never written.
	interrupted := a.store(Operation{MissionName: "Interrupted", Filename: "interrupted", Date: "2026-01-01",
		StorageFormat: "protobuf", SchemaVersion: uint32(storage.SchemaVersionV2), ConversionStatus: ConversionStatusStreaming})
	a.write("interrupted/chunks/0000.pb", "synthetic chunk")
	failed, err := FailInterruptedStreams(t.Context(), a.repo)
	require.NoError(t, err)
	require.EqualValues(t, 1, failed)
	interrupted.ConversionStatus = ConversionStatusFailed
	// A legacy row whose JSON is gone: the directory is all that is left.
	sourceless := a.store(Operation{MissionName: "Sourceless", Filename: "sourceless", Date: "2026-01-02",
		StorageFormat: "json", ConversionStatus: ConversionStatusFailed})
	a.write("sourceless/chunks/0000.pb", "synthetic partial")

	status, env := a.call("check_archive", testAdminKey, nil)
	require.Equal(t, http.StatusOK, status, env.Error)
	report := data[archiveReport](t, env)
	assert.Empty(t, report.MissingFiles)
	assert.Equal(t, []archiveItem{item(interrupted), item(sourceless)}, report.PartialFiles)
	assert.Empty(t, report.OrphanFiles, "a listed directory is not an orphan either")

	status, env = a.call("cleanup_archive", testAdminKey, map[string]any{"actions": cleanupActions[:3], "dryRun": false})
	require.Equal(t, http.StatusOK, status, env.Error)
	assert.Equal(t, "Changed: deleteMissingRows 0, removeOrphanFiles 0, retryFailed 0.", env.Summary)
	answer := data[struct {
		Outcomes []cleanupOutcome `json:"outcomes"`
	}](t, env)
	require.Len(t, answer.Outcomes, 3)
	retry := answer.Outcomes[2]
	require.Len(t, retry.Skipped, 2, "neither row is reset")
	assert.Contains(t, retry.Skipped[0], "interrupted: native v2 recording cannot be replaced by legacy conversion")
	assert.Contains(t, retry.Skipped[1], "sourceless: recording has no JSON copy to convert from")
	for name, op := range map[string]Operation{"synthetic chunk": interrupted, "synthetic partial": sourceless} {
		got, err := a.repo.GetByID(t.Context(), idOf(op))
		require.NoError(t, err, "the row survives")
		assert.Equal(t, ConversionStatusFailed, got.ConversionStatus, "the row is not queued for a conversion it cannot have")
		chunk, err := os.ReadFile(filepath.Join(a.data, op.Filename, "chunks", "0000.pb"))
		require.NoError(t, err, "the chunk survives")
		assert.Equal(t, name, string(chunk))
	}
}

func TestAgentCleanupRecheckFailures(t *testing.T) {
	a, f := archiveHarness(t)
	ctx := t.Context()
	ghost := item(f.ghost)
	stray := orphanFile{Name: "stray.json", Kind: "json", key: "stray", path: filepath.Join(a.data, "stray.json")}

	b, bf := archiveHarness(t)
	breakQueries(t, b.repo, `CREATE TEMP VIEW operations AS SELECT 1 AS x`)
	require.Error(t, b.h.deleteMissingRow(ctx, item(bf.ghost), false), "the row cannot be read")
	require.Error(t, b.h.removeOrphan(ctx, orphanFile{Kind: "json", key: "stray", path: filepath.Join(b.data, "stray.json")}, time.Now(), false), "ownership cannot be read")

	breakQueries(t, a.repo, `CREATE TEMP VIEW upload_swaps AS SELECT 1 AS x`)
	require.Error(t, a.h.deleteMissingRow(ctx, ghost, false))
	require.Error(t, a.h.removeOrphan(ctx, stray, a.h.clock(), false))
	assert.FileExists(t, stray.path)
}

// finalizeTool is the finalize_live_session tool of h.
func finalizeTool(t *testing.T, h *Handler) *agentTool {
	t.Helper()
	for _, tool := range h.opsAgentTools() {
		if tool.Name == "finalize_live_session" {
			return tool
		}
	}
	t.Fatal("no finalize_live_session tool")
	return nil
}

// An empty session whose recording cannot be removed is not reported as
// dropped: the caller and the audit log learn it failed, and the row is
// marked failed rather than left live.
func TestAgentFinalizeReportsAFailedDrop(t *testing.T) {
	rh := newResumeHarness(t, time.Minute)
	rh.h.setting.API.AdminKeys = []string{testAdminKey}
	streamTestHooks.beforeRemove = func() error { return errors.New("database is locked") }
	t.Cleanup(func() { streamTestHooks.beforeRemove = nil })
	c := rh.dial()
	startResumable(t, c, "Empty", "m-empty", "p-1")
	ss := rh.h.streamRegistry().get("m-empty")
	require.NotNil(t, ss)

	req := httptest.NewRequest(http.MethodPost, "/", nil)
	req.Header.Set(apiKeyHeader, testAdminKey)
	rec := httptest.NewRecorder()
	rh.h.runAgentTool(rec, req, finalizeTool(t, rh.h), map[string]any{"missionId": "m-empty"})

	require.Equal(t, http.StatusInternalServerError, rec.Code)
	env := decodeEnvelope(t, rec)
	require.NotNil(t, env.Error)
	assert.Equal(t, "drop_failed", env.Error.Code)
	ops := rh.ops()
	require.Len(t, ops, 1)
	assert.Equal(t, ConversionStatusFailed, ops[0].ConversionStatus, "no longer shown as live")
	assert.Nil(t, rh.h.streamRegistry().get("m-empty"))
	entries, total, err := listAudit(t, rh.h.repoOperation, auditFilter{Limit: 10})
	require.NoError(t, err)
	require.Equal(t, 1, total)
	assert.False(t, entries[0].OK)
	assert.Equal(t, "drop_failed", entries[0].ErrorCode)
}

// A save that fails is reported as such, to the caller and in the audit log:
// the producer is gone and the recording is marked failed.
func TestAgentFinalizeReportsAFailedSave(t *testing.T) {
	rh := newResumeHarness(t, time.Minute)
	rh.h.setting.API.AdminKeys = []string{testAdminKey}
	c := rh.dial()
	startResumable(t, c, "Broken", "m-broken", "p-1")
	rh.waitSeq("m-broken", sendStates(t, c, 2, 1, 3))
	ss := rh.h.streamRegistry().get("m-broken")
	require.NotNil(t, ss)
	op, err := rh.h.repoOperation.GetByID(t.Context(), strconv.FormatInt(ss.opID, 10))
	require.NoError(t, err)
	// A journalled upload of the same name keeps the save from publishing.
	_, err = rh.h.repoOperation.db.ExecContext(t.Context(),
		`INSERT INTO upload_swaps (filename, stage) VALUES (?, ?)`, op.Filename, "upload-synthetic")
	require.NoError(t, err)

	var finalize *agentTool
	for _, tool := range rh.h.opsAgentTools() {
		if tool.Name == "finalize_live_session" {
			finalize = tool
		}
	}
	require.NotNil(t, finalize)
	req := httptest.NewRequest(http.MethodPost, "/", nil)
	req.Header.Set(apiKeyHeader, testAdminKey)
	rec := httptest.NewRecorder()
	rh.h.runAgentTool(rec, req, finalize, map[string]any{"missionId": "m-broken"})

	require.Equal(t, http.StatusInternalServerError, rec.Code)
	env := decodeEnvelope(t, rec)
	assert.False(t, env.OK)
	require.NotNil(t, env.Error)
	assert.Equal(t, "save_failed", env.Error.Code)
	failed, err := rh.h.repoOperation.GetByID(t.Context(), strconv.FormatInt(op.ID, 10))
	require.NoError(t, err)
	assert.Equal(t, ConversionStatusFailed, failed.ConversionStatus)
	assert.Nil(t, rh.h.streamRegistry().get("m-broken"))
	entries, total, err := listAudit(t, rh.h.repoOperation, auditFilter{Limit: 10})
	require.NoError(t, err)
	require.Equal(t, 1, total)
	assert.False(t, entries[0].OK)
	assert.Equal(t, "save_failed", entries[0].ErrorCode)
	assert.Equal(t, "finalize_live_session", entries[0].Action)
}

func TestCleanupRequiresRecordingContent(t *testing.T) {
	a, _ := archiveHarness(t)
	other := map[string]string{
		"settings.json":     `{"worldName":"altis","events":[]}`,
		"export.json":       "{}",
		"backup.json.gz":    string(gzipBytes(t, "{}")),
		"broken.json.gz":    "not gzip",
		"extra.json":        orphanJSON + "{}",
		"docs/manifest.pb":  "not protobuf",
		"docs/notes.txt":    "notes",
		"mixed/private.txt": "private",
	}
	writeReplayCopy(t, filepath.Join(a.data, "mixed"), "real")
	for name, body := range other {
		a.write(name, body)
	}
	status, env := a.call("cleanup_archive", testAdminKey, map[string]any{"actions": []string{"removeOrphanFiles"}, "dryRun": false})
	require.Equal(t, 200, status, env.Error)
	for name, body := range other {
		got, err := os.ReadFile(filepath.Join(a.data, name))
		require.NoError(t, err, name)
		assert.Equal(t, body, string(got))
	}
	assert.NoDirExists(t, filepath.Join(a.data, "lost"))
	assert.NoFileExists(t, filepath.Join(a.data, "stray.json"))
	assert.NoFileExists(t, filepath.Join(a.data, "orphan.json.gz"))
	a.write("changed.json", orphanJSON)
	list, err := a.h.orphanFiles(map[string]bool{})
	require.NoError(t, err)
	var candidate orphanFile
	for _, o := range list {
		if o.Name == "changed.json" {
			candidate = o
		}
	}
	a.write("changed.json", "{}")
	require.ErrorContains(t, a.h.removeOrphan(t.Context(), candidate, a.h.clock(), false), "unrecognized")
	assert.FileExists(t, candidate.path)
	info, err := os.Stat(a.data)
	require.NoError(t, err)
	assert.False(t, candidate.recording(info))
	require.NoError(t, os.Remove(candidate.path))
	info, err = os.Stat(filepath.Join(a.data, "settings.json"))
	require.NoError(t, err)
	assert.False(t, candidate.recording(info))
	candidate.Kind = "protobuf"
	assert.False(t, candidate.recording(info))
	dirInfo, err := os.Stat(a.data)
	require.NoError(t, err)
	assert.False(t, candidate.recording(dirInfo), "directory removed since discovery")
}

func TestDeleteRecordingKeepsCaseAlias(t *testing.T) {
	a := newAgentHarness(t, "public")
	first := a.store(Operation{Filename: "Debrief", MissionName: "First", Date: "2026-01-01"})
	second := a.store(Operation{Filename: "debrief", MissionName: "Second", Date: "2026-01-02"})
	parts := map[string]string{".json": orphanJSON, ".json.gz": string(gzipBytes(t, orphanJSON)), "/manifest.pb": "original manifest", "/chunks/0000.pb": "original chunk"}
	for part, body := range parts {
		a.write("debrief"+part, body)
	}
	status, env := a.call("delete_recordings", testAdminKey, map[string]any{"ids": []string{idOf(first)}, "dryRun": false})
	require.Equal(t, 200, status, env.Error)
	_, err := a.repo.GetByID(t.Context(), idOf(first))
	require.Error(t, err)
	_, err = a.repo.GetByID(t.Context(), idOf(second))
	require.NoError(t, err)
	for part, body := range parts {
		got, err := os.ReadFile(filepath.Join(a.data, "debrief"+part))
		require.NoError(t, err)
		assert.Equal(t, body, string(got))
	}
	for _, part := range []string{".json", "/chunks/0000.pb"} {
		rec := a.serve(http.MethodGet, "/ocap/data/debrief"+part, "", "")
		require.Equal(t, 200, rec.Code, part)
		assert.Equal(t, parts[part], rec.Body.String())
	}
}
