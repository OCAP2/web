package server

import (
	"archive/zip"
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/OCAP2/extension/v5/pkg/streaming"
	"github.com/OCAP2/web/internal/maptool"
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

	a := newAgentHarness(t, "public", func(h *Handler) {
		WithMapTool(maptool.NewJobManager(h.setting.Maps, nil), nil, h.setting.Maps)(h)
	})
	exports := t.TempDir()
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

	notExport := t.TempDir()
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

	broken := newAgentHarness(t, "public", func(h *Handler) {
		WithMapTool(maptool.NewJobManager(h.setting.Maps, nil), nil, "invalid\x00path")(h)
	})
	status, _ = broken.call("restyle_maps", testAdminKey, nil)
	assert.Equal(t, http.StatusInternalServerError, status)
}

// archiveHarness is the seeded archive with unlisted files around it.
func archiveHarness(t *testing.T, opts ...HandlerOption) (*agentHarness, archiveFixture) {
	t.Helper()
	a := newAgentHarness(t, "public", opts...)
	f := a.seedArchive()
	a.write("lost/manifest.pb.zst", "synthetic")
	a.write("lost/chunks/0000.pb", "synthetic chunk")
	a.write("stray.json", "{}")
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
	assert.Equal(t, int64(len("synthetic")+len("synthetic chunk")), report.OrphanFiles[0].Bytes)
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
		a.write("o-"+name+".json", "{}")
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
	status, env := a.call("cleanup_archive", testAdminKey, map[string]any{"actions": cleanupActions})
	require.Equal(t, http.StatusOK, status, env.Error)
	assert.Equal(t, "Would change: deleteMissingRows 1, removeOrphanFiles 3, retryFailed 0, reindexStale 4.", env.Summary)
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
	assert.Equal(t, []string{"nativefail: native v2 recording cannot be replaced by legacy conversion"}, outcomes[2].Skipped)
	require.NotEmpty(t, outcomes[3].Job)
	job := a.finishedJob(outcomes[3].Job)
	assert.Equal(t, jobSucceeded, job.Status, job.Error)
	assert.Equal(t, map[string]any{"reindexed": float64(3), "deleted": float64(1), "failed": []any{}}, roundTrip(t, job.Result))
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

	without := newAgentHarness(t, "public", WithRecordingWorker(nil))
	status, env = without.call("cleanup_archive", testAdminKey, map[string]any{"actions": []string{"reindexStale"}, "dryRun": false})
	assert.Equal(t, http.StatusServiceUnavailable, status)
	status, _ = without.call("cleanup_archive", testAdminKey, map[string]any{"actions": []string{"reindexStale"}})
	assert.Equal(t, http.StatusOK, status, "a dry run needs no worker")
}

func TestReindexJobFailures(t *testing.T) {
	a, f := archiveHarness(t)
	a.worker.statsErr = errors.New("synthetic stats failure")
	job, err := a.h.startReindexJob([]archiveItem{item(f.alpha), {ID: 9999, Filename: "gone"}}, "test")
	require.NoError(t, err)
	done := a.finishedJob(job.ID)
	assert.Equal(t, jobFailed, done.Status)
	assert.Equal(t, "1 recordings could not be reindexed", done.Error, "a deleted one is not a failure")

	canceled, cancel := context.WithCancel(t.Context())
	cancel()
	b := newAgentHarness(t, "public", WithBackgroundContext(canceled))
	bf := b.seedArchive()
	job, err = b.h.startReindexJob([]archiveItem{item(bf.alpha)}, "test")
	require.NoError(t, err)
	done = b.finishedJob(job.ID)
	assert.Equal(t, jobFailed, done.Status)
	assert.Equal(t, context.Canceled.Error(), done.Error)
}
