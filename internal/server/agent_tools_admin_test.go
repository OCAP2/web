package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"github.com/OCAP2/extension/v5/pkg/core"
	"github.com/OCAP2/web/internal/ingestion"
	"github.com/OCAP2/web/internal/maptool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// job decodes the job a tool started.
func startedJob(t *testing.T, env envelope) agentJob {
	t.Helper()
	return data[struct {
		Job agentJob `json:"job"`
	}](t, env).Job
}

// finishedJob waits for the harness's jobs and returns the job with id.
func (a *agentHarness) finishedJob(id string) agentJob {
	a.t.Helper()
	a.h.agentJobs.wait()
	job, ok, err := a.h.agentJobs.get(a.t.Context(), id)
	require.NoError(a.t, err)
	require.True(a.t, ok)
	return job
}

func (a *agentHarness) status(op Operation) string {
	a.t.Helper()
	current, err := a.repo.GetByID(a.t.Context(), idOf(op))
	require.NoError(a.t, err)
	return current.ConversionStatus
}

// writeNativeRecording finalizes a native v2 recording under the harness's
// data directory, whose manifest a legacy conversion must not replace.
func (a *agentHarness) writeNativeRecording(filename string) {
	a.t.Helper()
	dir := filepath.Join(a.data, filename)
	flusher, err := ingestion.NewChunkFlusher(dir, 300)
	require.NoError(a.t, err)
	session := ingestion.NewSession()
	session.SetMission(&core.Mission{MissionName: filename, CaptureDelay: 1}, &core.World{WorldName: "altis"})
	session.SetChunkFlusher(flusher)
	session.HandleAddSoldier(core.Soldier{ID: 1, UnitName: "Synthetic player", IsPlayer: true})
	session.HandleSoldierState(core.SoldierState{SoldierID: 1, UnitName: "Synthetic player", IsPlayer: true})
	require.NoError(a.t, session.Finalize(dir))
}

func TestAgentServerStatusAndConversionStatus(t *testing.T) {
	a := newAgentHarness(t, "public", WithPrecompress(func(context.Context, string, bool, bool) (any, error) { return nil, nil }))
	a.seedArchive()

	status, env := a.call("server_status", testAdminKey, nil)
	require.Equal(t, http.StatusOK, status)
	assert.Contains(t, env.Summary, "6 recordings, 0 active streams, 0 jobs running.")
	server := data[map[string]any](t, env)
	assert.EqualValues(t, 6, server["recordings"].(map[string]any)["total"])
	config := server["configuration"].(map[string]any)
	assert.Equal(t, map[string]any{"enabled": true, "adminKeys": 1.0, "viewerKeys": 1.0}, config["api"])
	assert.Equal(t, true, config["precompress"])
	assert.NotContains(t, string(env.Data), testAdminKey)
	assert.NotContains(t, string(env.Data), testSecret)
	assert.NotContains(t, string(env.Data), "synthetic-password")

	status, env = a.call("conversion_status", testAdminKey, map[string]any{"limit": 1})
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, "6 recordings: 4 completed, 1 pending, 0 converting, 0 failed, 1 streaming.", env.Summary)
	conversion := data[struct {
		ByStatus   map[string]int   `json:"byStatus"`
		ByFormat   map[string]int   `json:"byFormat"`
		Incomplete []agentRecording `json:"incomplete"`
	}](t, env)
	assert.Equal(t, 3, conversion.ByFormat["json"])
	assert.Len(t, conversion.Incomplete, 1)
	require.Len(t, env.Next, 1)
	assert.Equal(t, map[string]any{"includeFailed": false}, env.Next[0].Arguments)

	done := newAgentHarness(t, "public")
	done.store(Operation{MissionName: "Done", Filename: "done", Date: "2026-01-01", ConversionStatus: ConversionStatusCompleted})
	status, env = done.call("conversion_status", testAdminKey, nil)
	require.Equal(t, http.StatusOK, status)
	assert.Empty(t, env.Next)

	for _, tool := range []string{"server_status", "conversion_status"} {
		b := newAgentHarness(t, "public")
		breakQueries(t, b.repo, `CREATE TEMP VIEW operations AS SELECT id FROM main.operations`)
		status, _ := b.call(tool, testAdminKey, nil)
		assert.Equal(t, http.StatusInternalServerError, status, tool)
	}
}

func TestAgentConvertRecording(t *testing.T) {
	a := newAgentHarness(t, "public")
	f := a.seedArchive()

	status, env := a.call("convert_recording", testAdminKey, map[string]any{"id": f.bravo.ID})
	require.Equal(t, http.StatusOK, status)
	job := startedJob(t, env)
	assert.Equal(t, "convert", job.Kind)
	assert.Equal(t, jobRunning, job.Status)
	assert.Equal(t, "list_jobs", env.Next[0].Tool)
	assert.Equal(t, job.ID, env.Next[0].Arguments["id"])
	finished := a.finishedJob(job.ID)
	assert.Equal(t, jobSucceeded, finished.Status)
	assert.Equal(t, "converting bravo", finished.Progress)
	assert.Equal(t, []int64{f.bravo.ID}, a.worker.converted)
	assert.NotNil(t, finished.FinishedAt)

	failed := a.store(Operation{MissionName: "Failed", Filename: "failed", Date: "2026-01-01", ConversionStatus: ConversionStatusFailed})
	a.write("failed/partial.pb", "partial")
	a.worker.convertErr = errors.New("synthetic conversion failure")
	status, env = a.call("convert_recording", testAdminKey, map[string]any{"id": failed.ID})
	require.Equal(t, http.StatusOK, status)
	finished = a.finishedJob(startedJob(t, env).ID)
	assert.Equal(t, jobFailed, finished.Status)
	assert.Contains(t, finished.Error, "synthetic conversion failure")
	assert.Equal(t, ConversionStatusFailed, a.status(failed), "a failed conversion is marked failed again")
	assert.NoDirExists(t, filepath.Join(a.data, "failed"), "the retry removed the partial output")

	a.worker.convertErr = nil
	a.worker.onConvert = func(id int64) { _ = a.repo.Delete(context.Background(), id) }
	status, env = a.call("convert_recording", testAdminKey, map[string]any{"id": failed.ID})
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, jobFailed, a.finishedJob(startedJob(t, env).ID).Status, "a recording deleted while converting fails the job")
	a.worker.onConvert = nil

	native := a.store(Operation{MissionName: "Native failed", Filename: "native_failed", Date: "2026-01-01", ConversionStatus: ConversionStatusFailed})
	a.writeNativeRecording("native_failed")
	status, env = a.call("convert_recording", testAdminKey, map[string]any{"id": native.ID})
	assert.Equal(t, http.StatusConflict, status)
	assert.Equal(t, "conflict", env.Error.Code)
	assert.Contains(t, env.Error.Message, "native v2")

	converting := a.store(Operation{MissionName: "Busy", Filename: "busy", Date: "2026-01-01", ConversionStatus: ConversionStatusConverting})
	for _, op := range []Operation{f.live, f.alpha, converting} {
		status, env = a.call("convert_recording", testAdminKey, map[string]any{"id": op.ID})
		assert.Equal(t, http.StatusConflict, status, op.MissionName)
	}
	status, _ = a.call("convert_recording", testAdminKey, map[string]any{"id": "nothing"})
	assert.Equal(t, http.StatusNotFound, status)

	a.worker.block = make(chan struct{})
	status, env = a.call("convert_recording", testAdminKey, map[string]any{"id": f.bravo.ID})
	require.Equal(t, http.StatusOK, status)
	status, env = a.call("convert_recording", testAdminKey, map[string]any{"id": f.bravo.ID})
	assert.Equal(t, http.StatusConflict, status)
	assert.Equal(t, "job_running", env.Error.Code)
	close(a.worker.block)

	without := newAgentHarness(t, "public", WithRecordingWorker(nil))
	for tool, args := range map[string]map[string]any{
		"convert_recording": {"id": "1"},
		"convert_pending":   nil,
		"reindex_recording": {"id": "1"},
	} {
		status, env = without.call(tool, testAdminKey, args)
		assert.Equal(t, http.StatusServiceUnavailable, status, tool)
		assert.Equal(t, "unavailable", env.Error.Code)
	}
}

func TestAgentConvertPending(t *testing.T) {
	a := newAgentHarness(t, "public")
	status, env := a.call("convert_pending", testAdminKey, nil)
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, "No recordings are waiting for conversion.", env.Summary)

	first := a.store(Operation{MissionName: "First", Filename: "first", Date: "2026-01-01", ConversionStatus: ConversionStatusPending})
	second := a.store(Operation{MissionName: "Second", Filename: "second", Date: "2026-01-02", ConversionStatus: ConversionStatusPending})
	status, env = a.call("convert_pending", testAdminKey, map[string]any{"limit": 10})
	require.Equal(t, http.StatusOK, status)
	assert.Contains(t, env.Summary, "Converting 2 recordings (0 failed ones reset).")
	finished := a.finishedJob(startedJob(t, env).ID)
	assert.Equal(t, jobSucceeded, finished.Status)
	assert.Equal(t, map[string]any{"converted": 2.0, "failed": 0.0, "failures": []any{}}, roundTrip(t, finished.Result))
	assert.Equal(t, []int64{first.ID, second.ID}, a.worker.converted)

	failed := a.store(Operation{MissionName: "Failed", Filename: "failed", Date: "2026-01-03", ConversionStatus: ConversionStatusFailed})
	nativeFailed := a.store(Operation{MissionName: "Native failed", Filename: "native_failed", Date: "2026-01-04", ConversionStatus: ConversionStatusFailed})
	a.writeNativeRecording("native_failed")
	a.worker.convertErr = errors.New("synthetic conversion failure")
	status, env = a.call("convert_pending", testAdminKey, map[string]any{"includeFailed": true})
	require.Equal(t, http.StatusOK, status)
	assert.Contains(t, env.Summary, "(1 failed ones reset)")
	finished = a.finishedJob(startedJob(t, env).ID)
	assert.Equal(t, jobFailed, finished.Status)
	assert.Equal(t, "3 of 3 conversions failed", finished.Error)
	assert.EqualValues(t, 3, roundTrip(t, finished.Result).(map[string]any)["failed"])
	assert.Equal(t, ConversionStatusFailed, a.status(failed))
	assert.Equal(t, ConversionStatusFailed, a.status(nativeFailed), "a native recording is not reset")

	canceled, cancel := context.WithCancel(t.Context())
	cancel()
	b := newAgentHarness(t, "public", WithBackgroundContext(canceled))
	b.store(Operation{MissionName: "Pending", Filename: "pending", Date: "2026-01-01", ConversionStatus: ConversionStatusPending})
	status, env = b.call("convert_pending", testAdminKey, nil)
	require.Equal(t, http.StatusOK, status)
	finished = b.finishedJob(startedJob(t, env).ID)
	assert.Equal(t, jobFailed, finished.Status)
	assert.Equal(t, context.Canceled.Error(), finished.Error)
	assert.Empty(t, b.worker.converted)

	b.worker.block = make(chan struct{})
	b2 := newAgentHarness(t, "public")
	b2.worker.block = make(chan struct{})
	op := b2.store(Operation{MissionName: "Pending", Filename: "pending", Date: "2026-01-01", ConversionStatus: ConversionStatusPending})
	status, _ = b2.call("convert_recording", testAdminKey, map[string]any{"id": op.ID})
	require.Equal(t, http.StatusOK, status)
	status, env = b2.call("convert_pending", testAdminKey, nil)
	assert.Equal(t, http.StatusConflict, status)
	assert.Equal(t, "job_running", env.Error.Code)
	close(b2.worker.block)

	for name, args := range map[string]map[string]any{"pending": nil, "failed": {"includeFailed": true}} {
		c := newAgentHarness(t, "public")
		breakQueries(t, c.repo, `CREATE TEMP VIEW operations AS SELECT id FROM main.operations`)
		status, _ = c.call("convert_pending", testAdminKey, args)
		assert.Equal(t, http.StatusInternalServerError, status, name)
	}
}

// roundTrip returns v as a JSON client decodes it.
func roundTrip(t *testing.T, v any) any {
	t.Helper()
	encoded, err := json.Marshal(v)
	require.NoError(t, err)
	var decoded any
	require.NoError(t, json.Unmarshal(encoded, &decoded))
	return decoded
}

func TestAgentSetStorageFormat(t *testing.T) {
	a := newAgentHarness(t, "public")
	f := a.seedArchive()

	status, env := a.call("set_storage_format", testAdminKey, map[string]any{"id": f.ghost.ID, "format": "protobuf"})
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, `"Ghost" is now recorded as protobuf.`, env.Summary)
	current, err := a.repo.GetByID(t.Context(), idOf(f.ghost))
	require.NoError(t, err)
	assert.Equal(t, "protobuf", current.StorageFormat)

	status, env = a.call("set_storage_format", testAdminKey, map[string]any{"id": f.live.ID, "format": "json"})
	assert.Equal(t, http.StatusConflict, status)
	status, env = a.call("set_storage_format", testAdminKey, map[string]any{"id": f.ghost.ID, "format": "xml"})
	assert.Equal(t, http.StatusBadRequest, status)
	assert.Equal(t, "invalid_argument", env.Error.Code)
	status, _ = a.call("set_storage_format", testAdminKey, map[string]any{"id": "nothing", "format": "json"})
	assert.Equal(t, http.StatusNotFound, status)

	breakQueries(t, a.repo, `CREATE TEMP VIEW operations AS SELECT * FROM main.operations`)
	status, _ = a.call("set_storage_format", testAdminKey, map[string]any{"id": f.ghost.ID, "format": "json"})
	assert.Equal(t, http.StatusInternalServerError, status, "a view cannot be updated")
}

func TestAgentReindexRecording(t *testing.T) {
	a := newAgentHarness(t, "public")
	f := a.seedArchive()

	status, env := a.call("reindex_recording", testAdminKey, map[string]any{"id": f.alpha.ID})
	require.Equal(t, http.StatusOK, status)
	finished := a.finishedJob(startedJob(t, env).ID)
	assert.Equal(t, jobSucceeded, finished.Status)
	assert.Equal(t, "reading alpha", finished.Progress)
	assert.Equal(t, []int64{f.alpha.ID}, a.worker.reindexed)

	a.worker.statsErr = errors.New("synthetic reindex failure")
	status, env = a.call("reindex_recording", testAdminKey, map[string]any{"id": f.alpha.ID})
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, "synthetic reindex failure", a.finishedJob(startedJob(t, env).ID).Error)

	status, env = a.call("reindex_recording", testAdminKey, map[string]any{"id": f.live.ID})
	assert.Equal(t, http.StatusConflict, status)
	assert.Equal(t, "recording_in_progress", env.Error.Code)
	status, _ = a.call("reindex_recording", testAdminKey, map[string]any{"id": "nothing"})
	assert.Equal(t, http.StatusNotFound, status)

	a.worker.block = make(chan struct{})
	status, _ = a.call("reindex_recording", testAdminKey, map[string]any{"id": f.alpha.ID})
	require.Equal(t, http.StatusOK, status)
	status, env = a.call("reindex_recording", testAdminKey, map[string]any{"id": f.alpha.ID})
	assert.Equal(t, http.StatusConflict, status)
	assert.Equal(t, "job_running", env.Error.Code)
	close(a.worker.block)
}

func TestAgentEditRecording(t *testing.T) {
	a := newAgentHarness(t, "public")
	f := a.seedArchive()

	status, env := a.call("edit_recording", testAdminKey, map[string]any{"id": f.alpha.ID})
	assert.Equal(t, http.StatusBadRequest, status)
	assert.Equal(t, "missing_argument", env.Error.Code)

	status, env = a.call("edit_recording", testAdminKey, map[string]any{"id": f.alpha.ID, "missionName": "Renamed", "tag": "tvt", "date": "2026-01-11"})
	require.Equal(t, http.StatusOK, status)
	edited := data[agentRecording](t, env)
	assert.Equal(t, "Renamed", edited.MissionName)
	current, err := a.repo.GetByID(t.Context(), idOf(f.alpha))
	require.NoError(t, err)
	assert.Equal(t, []string{"Renamed", "tvt", "2026-01-11"}, []string{current.MissionName, current.Tag, current.Date})

	status, env = a.call("edit_recording", testAdminKey, map[string]any{"id": f.alpha.ID, "tag": "coop"})
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, "Renamed", data[agentRecording](t, env).MissionName, "omitted fields keep their value")

	status, _ = a.call("edit_recording", testAdminKey, map[string]any{"id": "nothing", "tag": "x"})
	assert.Equal(t, http.StatusNotFound, status)

	breakQueries(t, a.repo, `CREATE TEMP VIEW operations AS SELECT * FROM main.operations`)
	status, _ = a.call("edit_recording", testAdminKey, map[string]any{"id": f.alpha.ID, "tag": "x"})
	assert.Equal(t, http.StatusInternalServerError, status)
}

func TestAgentDeleteRecordings(t *testing.T) {
	a := newAgentHarness(t, "public")
	f := a.seedArchive()

	status, env := a.call("delete_recordings", testAdminKey, nil)
	assert.Equal(t, http.StatusBadRequest, status)
	assert.Equal(t, "missing_argument", env.Error.Code)

	many := make([]string, maxAgentDeletes+1)
	for i := range many {
		many[i] = "x"
	}
	status, env = a.call("delete_recordings", testAdminKey, map[string]any{"ids": many})
	assert.Equal(t, http.StatusBadRequest, status)

	args := map[string]any{"ids": []string{idOf(f.alpha), "999"}, "filenames": []string{"legacy", "alpha.json.gz", "missing", ".."}}
	status, env = a.call("delete_recordings", testAdminKey, args)
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, "Dry run: 2 recordings would be deleted, 3 not found.", env.Summary)
	preview := data[struct {
		DryRun     bool            `json:"dryRun"`
		Recordings []deleteOutcome `json:"recordings"`
		NotFound   []string        `json:"notFound"`
	}](t, env)
	assert.True(t, preview.DryRun)
	assert.Equal(t, []string{"999", "missing", ".."}, preview.NotFound)
	require.Len(t, preview.Recordings, 2)
	assert.False(t, preview.Recordings[0].Deleted)
	require.Len(t, env.Next, 1)
	assert.Equal(t, false, env.Next[0].Arguments["dryRun"])
	assert.FileExists(t, filepath.Join(a.data, "alpha.json.gz"))

	status, env = a.call("delete_recordings", testAdminKey, map[string]any{"filenames": []string{"missing"}})
	require.Equal(t, http.StatusOK, status)
	assert.Empty(t, env.Next, "nothing to suggest deleting")

	status, env = a.call("delete_recordings", testAdminKey, map[string]any{"ids": []string{idOf(f.alpha)}, "filenames": []string{"legacy"}, "dryRun": false})
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, "2 of 2 recordings deleted, 0 not found.", env.Summary)
	assert.NoFileExists(t, filepath.Join(a.data, "alpha.json.gz"))
	_, err := a.repo.GetByID(t.Context(), idOf(f.alpha))
	assert.Error(t, err)

	breakQueries(t, a.repo, `CREATE TEMP VIEW operations AS SELECT * FROM main.operations`)
	status, env = a.call("delete_recordings", testAdminKey, map[string]any{"ids": []string{idOf(f.ghost)}, "dryRun": false})
	require.Equal(t, http.StatusOK, status)
	outcome := data[struct {
		Recordings []deleteOutcome `json:"recordings"`
	}](t, env).Recordings
	require.Len(t, outcome, 1)
	assert.False(t, outcome[0].Deleted)
	assert.NotEmpty(t, outcome[0].Error)

	for name, args := range map[string]map[string]any{
		"ids":       {"ids": []string{"1"}},
		"filenames": {"filenames": []string{"alpha"}},
	} {
		b := newAgentHarness(t, "public")
		breakQueries(t, b.repo, `CREATE TEMP VIEW operations AS SELECT id FROM main.operations`)
		status, _ = b.call("delete_recordings", testAdminKey, args)
		assert.Equal(t, http.StatusInternalServerError, status, name)
	}
}

func TestAgentPrecompress(t *testing.T) {
	a := newAgentHarness(t, "public")
	status, env := a.call("precompress", testAdminKey, nil)
	assert.Equal(t, http.StatusServiceUnavailable, status)
	assert.Equal(t, "unavailable", env.Error.Code)

	release := make(chan struct{})
	var gotRoot string
	var gotDryRun, gotForce bool
	b := newAgentHarness(t, "public", WithPrecompress(func(ctx context.Context, root string, dryRun, force bool) (any, error) {
		<-release
		gotRoot, gotDryRun, gotForce = root, dryRun, force
		return map[string]int{"written": 3}, nil
	}))
	status, env = b.call("precompress", testAdminKey, map[string]any{"dryRun": true, "force": true})
	require.Equal(t, http.StatusOK, status)
	job := startedJob(t, env)
	assert.Equal(t, map[string]any{"dryRun": true, "force": true}, job.Arguments)
	status, env = b.call("precompress", testAdminKey, nil)
	assert.Equal(t, http.StatusConflict, status)
	close(release)
	finished := b.finishedJob(job.ID)
	assert.Equal(t, jobSucceeded, finished.Status)
	assert.Equal(t, map[string]any{"written": 3.0}, roundTrip(t, finished.Result))
	assert.Equal(t, b.data, gotRoot)
	assert.True(t, gotDryRun)
	assert.True(t, gotForce)
}

func TestAgentMaptoolStatus(t *testing.T) {
	a := newAgentHarness(t, "public")
	status, env := a.call("maptool_status", testAdminKey, nil)
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, false, data[map[string]any](t, env)["enabled"])

	tools := maptool.ToolSet{{Name: "pmtiles", Required: true, Found: true, Path: "/usr/bin/pmtiles"}}
	b := newAgentHarness(t, "public", func(h *Handler) {
		WithMapTool(maptool.NewJobManager(h.setting.Maps, nil), tools, h.setting.Maps)(h)
	})
	require.NoError(t, os.MkdirAll(filepath.Join(b.maps, "altis"), 0o755))
	status, env = b.call("maptool_status", testAdminKey, nil)
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, "Map tool enabled, 1 maps installed, 0 jobs.", env.Summary)

	c := newAgentHarness(t, "public", func(h *Handler) {
		WithMapTool(maptool.NewJobManager(h.setting.Maps, nil), tools, "invalid\x00path")(h)
	})
	status, _ = c.call("maptool_status", testAdminKey, nil)
	assert.Equal(t, http.StatusInternalServerError, status)
}

func TestAgentListJobs(t *testing.T) {
	a := newAgentHarness(t, "public")
	f := a.seedArchive()
	status, env := a.call("list_jobs", testAdminKey, nil)
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, "0 jobs listed, 0 running.", env.Summary)

	_, env = a.call("reindex_recording", testAdminKey, map[string]any{"id": f.alpha.ID})
	id := startedJob(t, env).ID
	a.h.agentJobs.wait()
	status, env = a.call("list_jobs", testAdminKey, map[string]any{"id": id})
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, "Job "+id+" (reindex) succeeded.", env.Summary)

	status, env = a.call("list_jobs", testAdminKey, nil)
	require.Equal(t, http.StatusOK, status)
	assert.Len(t, data[struct {
		Jobs []agentJob `json:"jobs"`
	}](t, env).Jobs, 1)

	status, env = a.call("list_jobs", testAdminKey, map[string]any{"id": "job-999"})
	assert.Equal(t, http.StatusNotFound, status)

	breakQueries(t, a.repo, `CREATE TEMP VIEW agent_jobs AS SELECT 'x' AS id, '' AS kind, '' AS status, '{}' AS arguments, '' AS started_by,
		'' AS started_at, NULL AS finished_at, '' AS progress, NULL AS result, '' AS error`)
	status, _ = a.call("list_jobs", testAdminKey, nil)
	assert.Equal(t, http.StatusInternalServerError, status, "a row that does not scan")
	breakQueries(t, a.repo, `DROP VIEW temp.agent_jobs`, `CREATE TEMP VIEW agent_jobs AS SELECT 1 AS x`)
	status, _ = a.call("list_jobs", testAdminKey, map[string]any{"id": "job-1"})
	assert.Equal(t, http.StatusInternalServerError, status)
}

func TestAgentJobsPersist(t *testing.T) {
	repo := newTestRepo(t)
	fixed := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	jobs := newAgentJobs(t.Context(), repo)
	jobs.now = func() time.Time { return fixed }

	release := make(chan struct{})
	progressed := make(chan struct{})
	running, err := jobs.start("long", map[string]any{"n": 1}, "key:ci", func(ctx context.Context, progress func(string)) (any, error) {
		progress("half way")
		close(progressed)
		<-release
		return map[string]int{"done": 1}, nil
	})
	require.NoError(t, err)
	assert.Equal(t, "job-1", running.ID)
	<-progressed
	_, err = jobs.start("long", nil, "key:ci", func(context.Context, func(string)) (any, error) { return nil, nil })
	var conflict *agentError
	require.ErrorAs(t, err, &conflict)
	assert.Equal(t, "job_running", conflict.Code)

	live, ok, err := jobs.get(t.Context(), running.ID)
	require.NoError(t, err)
	require.True(t, ok)
	assert.Equal(t, "half way", live.Progress, "a running job is served live")
	list, err := jobs.list(t.Context(), 10)
	require.NoError(t, err)
	require.Len(t, list, 1)
	assert.Equal(t, "half way", list[0].Progress)
	assert.Equal(t, 1, jobs.runningCount())

	close(release)
	jobs.wait()
	assert.Equal(t, 0, jobs.runningCount())

	failed, err := jobs.start("broken", nil, "login:someone", func(context.Context, func(string)) (any, error) {
		return func() {}, errors.New("synthetic failure")
	})
	require.NoError(t, err)
	jobs.wait()

	// A new process reads the history from the database.
	again := newAgentJobs(t.Context(), repo)
	done, ok, err := again.get(t.Context(), running.ID)
	require.NoError(t, err)
	require.True(t, ok)
	assert.Equal(t, jobSucceeded, done.Status)
	assert.Equal(t, "key:ci", done.StartedBy)
	assert.Equal(t, fixed, done.StartedAt)
	require.NotNil(t, done.FinishedAt)
	assert.JSONEq(t, `{"done":1}`, string(done.Result.(json.RawMessage)))
	assert.Equal(t, map[string]any{"n": float64(1)}, done.Arguments)

	broken, ok, err := again.get(t.Context(), failed.ID)
	require.NoError(t, err)
	require.True(t, ok)
	assert.Equal(t, jobFailed, broken.Status)
	assert.Equal(t, "synthetic failure", broken.Error)
	assert.Contains(t, string(broken.Result.(json.RawMessage)), "unencodable", "a result that cannot be encoded is replaced by a note")

	for _, id := range []string{"job-99", "job-x", "other-1"} {
		_, ok, err = again.get(t.Context(), id)
		require.NoError(t, err)
		assert.False(t, ok, id)
	}
}

func TestAgentJobsInterruptStale(t *testing.T) {
	repo := newTestRepo(t)
	at := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	id, err := repo.InsertAgentJob(t.Context(), agentJob{Kind: "convert_all", Status: jobRunning, StartedAt: at})
	require.NoError(t, err)

	jobs := newAgentJobs(t.Context(), repo)
	jobs.now = func() time.Time { return at.Add(time.Hour) }
	jobs.interruptStale()
	job, err := repo.GetAgentJob(t.Context(), id)
	require.NoError(t, err)
	assert.Equal(t, jobInterrupted, job.Status)
	assert.Equal(t, "the server stopped before the job finished", job.Error)
	require.NotNil(t, job.FinishedAt)
	assert.Nil(t, job.Result)
	jobs.interruptStale() // nothing left to mark

	newAgentJobs(t.Context(), nil).interruptStale() // no database: nothing to do

	require.NoError(t, repo.Close())
	jobs.interruptStale() // logs the database error
	_, err = jobs.start("any", nil, "", func(context.Context, func(string)) (any, error) { return nil, nil })
	require.ErrorContains(t, err, "record job")
	_, err = jobs.list(t.Context(), 5)
	require.Error(t, err)
	_, _, err = jobs.get(t.Context(), "job-1")
	require.Error(t, err)
}

func TestAgentJobsFinishWithClosedDatabase(t *testing.T) {
	repo := newTestRepo(t)
	jobs := newAgentJobs(t.Context(), repo)
	release := make(chan struct{})
	_, err := jobs.start("slow", nil, "", func(context.Context, func(string)) (any, error) {
		<-release
		return nil, nil
	})
	require.NoError(t, err)
	require.NoError(t, repo.Close())
	close(release)
	jobs.wait() // the outcome cannot be recorded; it is logged
	assert.Equal(t, 0, jobs.runningCount())
}

func TestAgentJobsKeepNewestFinished(t *testing.T) {
	repo := newTestRepo(t)
	at := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	running, err := repo.InsertAgentJob(t.Context(), agentJob{Kind: "long", Status: jobRunning, StartedAt: at})
	require.NoError(t, err)
	var last int64
	for range maxAgentJobs + 5 {
		last, err = repo.InsertAgentJob(t.Context(), agentJob{Kind: "short", Status: jobRunning, StartedAt: at})
		require.NoError(t, err)
		_, err = repo.db.ExecContext(t.Context(), `UPDATE agent_jobs SET status = ? WHERE id = ?`, jobSucceeded, last)
		require.NoError(t, err)
	}
	require.NoError(t, repo.FinishAgentJob(t.Context(), last, agentJob{Status: jobSucceeded, FinishedAt: &at}))
	list, err := repo.ListAgentJobs(t.Context(), 1000)
	require.NoError(t, err)
	assert.Len(t, list, maxAgentJobs+1, "the finished jobs over the cap are deleted; the running one stays")
	assert.Equal(t, "job-"+strconv.FormatInt(running, 10), list[len(list)-1].ID)
}
