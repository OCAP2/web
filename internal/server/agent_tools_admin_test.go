package server

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"github.com/OCAP2/extension/v5/pkg/core"
	"github.com/OCAP2/web/internal/ingestion"
	"github.com/OCAP2/web/internal/maptool"
	"github.com/OCAP2/web/internal/storage"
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

func (a *agentHarness) writeRetrySource(filename string) {
	a.t.Helper()
	a.write(filename+".json.gz", string(gzipBytes(a.t, `{"worldName":"altis","missionName":"Synthetic retry","endFrame":2}`)))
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
	a := newAgentHarness(t, "public", WithPrecompress(func(context.Context, string, bool, bool) (PrecompressResult, error) {
		return PrecompressResult{}, nil
	}))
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
	a.writeRetrySource("failed")
	a.write("failed/partial.pb", "partial")
	a.worker.convertErr = errors.New("synthetic conversion failure")
	a.worker.onConvert = func(id int64) {
		assert.NoError(t, a.repo.UpdateConversionStatus(t.Context(), id, ConversionStatusFailed))
	}
	status, env = a.call("convert_recording", testAdminKey, map[string]any{"id": failed.ID})
	require.Equal(t, http.StatusOK, status)
	finished = a.finishedJob(startedJob(t, env).ID)
	assert.Equal(t, jobFailed, finished.Status)
	assert.Contains(t, finished.Error, "synthetic conversion failure")
	assert.Equal(t, ConversionStatusFailed, a.status(failed), "a failed conversion is marked failed again")
	assert.FileExists(t, filepath.Join(a.data, "failed", "partial.pb"), "the failed retry kept the previous output")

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
	assert.Equal(t, map[string]any{"converted": 2.0, "skipped": 0.0, "failed": 0.0, "failures": []any{}, "refused": []any{}}, roundTrip(t, finished.Result))
	assert.Equal(t, []int64{first.ID, second.ID}, a.worker.converted)

	// A row another converter took since the list was read is skipped.
	a.worker.notPending = true
	status, env = a.call("convert_pending", testAdminKey, nil)
	require.Equal(t, http.StatusOK, status)
	finished = a.finishedJob(startedJob(t, env).ID)
	assert.Equal(t, jobSucceeded, finished.Status)
	assert.EqualValues(t, 2, roundTrip(t, finished.Result).(map[string]any)["skipped"])
	status, env = a.call("convert_recording", testAdminKey, map[string]any{"id": first.ID})
	require.Equal(t, http.StatusOK, status)
	finished = a.finishedJob(startedJob(t, env).ID)
	assert.Equal(t, "it was no longer waiting for conversion", roundTrip(t, finished.Result).(map[string]any)["skipped"])
	a.worker.notPending = false

	failed := a.store(Operation{MissionName: "Failed", Filename: "failed", Date: "2026-01-03", ConversionStatus: ConversionStatusFailed})
	nativeFailed := a.store(Operation{MissionName: "Native failed", Filename: "native_failed", Date: "2026-01-04", ConversionStatus: ConversionStatusFailed})
	a.writeNativeRecording("native_failed")
	a.worker.convertErr = errors.New("synthetic conversion failure")
	a.worker.onConvert = func(id int64) {
		assert.NoError(t, a.repo.UpdateConversionStatus(t.Context(), id, ConversionStatusFailed))
	}
	status, env = a.call("convert_pending", testAdminKey, map[string]any{"includeFailed": true})
	require.Equal(t, http.StatusOK, status)
	assert.Contains(t, env.Summary, "(1 failed ones reset, 1 refused)")
	finished = a.finishedJob(startedJob(t, env).ID)
	assert.Equal(t, jobFailed, finished.Status)
	assert.Equal(t, "3 of 3 conversions failed", finished.Error)
	result := roundTrip(t, finished.Result).(map[string]any)
	assert.EqualValues(t, 3, result["failed"])
	require.Len(t, result["refused"], 1)
	assert.EqualValues(t, nativeFailed.ID, result["refused"].([]any)[0].(map[string]any)["id"])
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

	// The failed rows are read after the pending ones: an unreadable failed
	// row fails the call, and nothing is reset.
	d := newAgentHarness(t, "public")
	d.store(Operation{MissionName: "Pending", Filename: "pending", Date: "2026-01-01", ConversionStatus: ConversionStatusPending})
	unreadable := d.store(Operation{MissionName: "Failed", Filename: "failed", Date: "2026-01-01", ConversionStatus: ConversionStatusFailed})
	_, err := d.repo.db.ExecContext(t.Context(), `UPDATE operations SET chunk_count = 'not a number' WHERE id = ?`, unreadable.ID)
	require.NoError(t, err)
	status, env = d.call("convert_pending", testAdminKey, map[string]any{"includeFailed": true})
	assert.Equal(t, http.StatusInternalServerError, status)
	assert.Nil(t, env.Data)
	assert.Empty(t, d.worker.converted)
}

// The limit chooses the rows before any is reset: a failed row past the
// limit keeps its status and its partial output.
func TestAgentConvertPendingResetsOnlyWithinTheLimit(t *testing.T) {
	a := newAgentHarness(t, "public")
	native := a.store(Operation{MissionName: "Oldest native", Filename: "native", Date: "2025-12-31", ConversionStatus: ConversionStatusFailed})
	a.writeNativeRecording(native.Filename)
	older := a.store(Operation{MissionName: "Older", Filename: "older", Date: "2026-01-01", ConversionStatus: ConversionStatusPending})
	newer := a.store(Operation{MissionName: "Newer", Filename: "newer", Date: "2026-01-02", ConversionStatus: ConversionStatusFailed})
	a.writeRetrySource(newer.Filename)
	a.write("newer/partial.pb", "partial")

	status, env := a.call("convert_pending", testAdminKey, map[string]any{"includeFailed": true, "limit": 1})
	require.Equal(t, http.StatusOK, status, env.Error)
	assert.Contains(t, env.Summary, "Converting 1 recordings (0 failed ones reset, 1 refused).")
	result := roundTrip(t, a.finishedJob(startedJob(t, env).ID).Result).(map[string]any)
	assert.EqualValues(t, native.ID, result["refused"].([]any)[0].(map[string]any)["id"])
	assert.Equal(t, ConversionStatusFailed, a.status(native))
	assert.Equal(t, []int64{older.ID}, a.worker.converted)
	assert.Equal(t, ConversionStatusFailed, a.status(newer), "the row past the limit is not reset")
	assert.FileExists(t, filepath.Join(a.data, "newer", "partial.pb"), "nor its output removed")

	// Within the limit it is reset and converted, oldest first.
	status, env = a.call("convert_pending", testAdminKey, map[string]any{"includeFailed": true, "limit": 2})
	require.Equal(t, http.StatusOK, status, env.Error)
	assert.Contains(t, env.Summary, "Converting 2 recordings (1 failed ones reset, 1 refused).")
	a.finishedJob(startedJob(t, env).ID)
	assert.Equal(t, []int64{older.ID, older.ID, newer.ID}, a.worker.converted)
	assert.FileExists(t, filepath.Join(a.data, "newer", "partial.pb"), "only publication replaces existing output")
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

// A conversion in this process reserves the recording, and one in the convert
// CLI marks it or journals its swap.
func TestStorageFormatIsNotChangedUnderAConversion(t *testing.T) {
	a := newAgentHarness(t, "public")
	op := a.store(Operation{MissionName: "Busy", Filename: "busy", StorageFormat: "json", ConversionStatus: ConversionStatusCompleted})
	set := func() (int, envelope) {
		return a.call("set_storage_format", testAdminKey, map[string]any{"id": op.ID, "format": "protobuf"})
	}
	release := a.repo.holdPublication(op.Filename)
	answered := make(chan int, 1)
	go func() {
		status, _ := set()
		answered <- status
	}()
	require.NoError(t, a.repo.UpdateConversionStatus(t.Context(), op.ID, ConversionStatusConverting))
	release()
	assert.Equal(t, http.StatusConflict, <-answered, "the status is read once the reservation is held")

	require.NoError(t, a.repo.UpdateConversionStatus(t.Context(), op.ID, ConversionStatusCompleted))
	_, err := a.repo.db.Exec(`INSERT INTO upload_swaps (filename, stage) VALUES ('busy', 'conversion-synthetic')`)
	require.NoError(t, err)
	status, env := set()
	assert.Equal(t, http.StatusConflict, status, "a swap is pending")
	assert.Equal(t, "conflict", env.Error.Code)
	_, err = a.repo.db.Exec(`DELETE FROM upload_swaps`)
	require.NoError(t, err)
	current, err := a.repo.GetByID(t.Context(), idOf(op))
	require.NoError(t, err)
	assert.Equal(t, "json", current.StorageFormat)

	breakQueries(t, a.repo, `CREATE TEMP TRIGGER replaced BEFORE UPDATE ON main.operations BEGIN DELETE FROM operations WHERE id = OLD.id; END`)
	status, env = set()
	assert.Equal(t, http.StatusNotFound, status, "the recording went away meanwhile")
	assert.Equal(t, "not_found", env.Error.Code)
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

	a.worker.statsErr = errors.Join(ErrPlayerIndexIncomplete, errors.New("movement chunk 2: missing"))
	status, env = a.call("reindex_recording", testAdminKey, map[string]any{"id": f.alpha.ID})
	require.Equal(t, http.StatusOK, status)
	incomplete := a.finishedJob(startedJob(t, env).ID)
	assert.Equal(t, jobFailed, incomplete.Status)
	assert.Equal(t, map[string]any{"id": float64(f.alpha.ID), "reindexed": false, "incomplete": true}, roundTrip(t, incomplete.Result))
	a.worker.statsErr = nil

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

// A same-name upload between the preview and its confirmation replaces the
// previewed row with a new one; confirming deletes neither it nor its bytes.
func TestAgentDeleteConfirmationKeepsReplacement(t *testing.T) {
	a := newAgentHarness(t, "public")
	original := a.store(Operation{MissionName: "Original", Filename: "same", Date: "2026-01-01", ConversionStatus: ConversionStatusCompleted})
	a.write("same.json.gz", "original")
	// A recording stored under the previewed row's id as its filename.
	numeric := a.store(Operation{MissionName: "Numeric", Filename: idOf(original), Date: "2026-01-03", ConversionStatus: ConversionStatusCompleted})
	a.write(idOf(original)+".json.gz", "numeric")

	status, env := a.call("delete_recordings", testAdminKey, map[string]any{"filenames": []string{"same"}})
	require.Equal(t, http.StatusOK, status, env.Error)
	require.Len(t, env.Next, 1)

	replacement := Operation{MissionName: "Replacement", Filename: "same", Date: "2026-01-02", ConversionStatus: ConversionStatusCompleted}
	require.NoError(t, a.repo.StoreReplacingByFilename(t.Context(), &replacement))
	a.write("same.json.gz", "replacement")

	status, env = a.call(env.Next[0].Tool, testAdminKey, env.Next[0].Arguments)
	require.Equal(t, http.StatusOK, status, env.Error)
	assert.Equal(t, "0 of 0 recordings deleted, 1 not found.", env.Summary)
	got, err := a.repo.GetByID(t.Context(), idOf(replacement))
	require.NoError(t, err, "the replacement row survives")
	assert.Equal(t, "Replacement", got.MissionName)
	content, err := os.ReadFile(filepath.Join(a.data, "same.json.gz"))
	require.NoError(t, err)
	assert.Equal(t, "replacement", string(content), "the replacement bytes survive")
	got, err = a.repo.GetByID(t.Context(), idOf(numeric))
	require.NoError(t, err, "the recording whose filename is the retired id survives")
	assert.Equal(t, "Numeric", got.MissionName)
	assert.FileExists(t, filepath.Join(a.data, idOf(original)+".json.gz"))

	// A filename given as an id names nothing.
	status, env = a.call("delete_recordings", testAdminKey, map[string]any{"ids": []string{"same", "-1"}})
	require.Equal(t, http.StatusOK, status, env.Error)
	assert.Equal(t, "Dry run: 0 recordings would be deleted, 2 not found.", env.Summary)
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
	assert.Equal(t, []any{idOf(f.alpha), idOf(f.legacy)}, roundTrip(t, env.Next[0].Arguments).(map[string]any)["ids"],
		"the confirmation names the previewed rows")
	assert.NotContains(t, env.Next[0].Arguments, "filenames")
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

func TestAgentDeleteRecordingAliasFailures(t *testing.T) {
	a := newAgentHarness(t, "public")
	op := a.store(Operation{Filename: "debrief", Date: "2026-12-01"})
	a.write("debrief.json.gz", "synthetic replay")

	status, env := a.call("delete_recordings", testAdminKey, map[string]any{"filenames": []string{".json.gz"}})
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, []any{".json.gz"}, roundTrip(t, env.Data).(map[string]any)["notFound"])
	assert.Empty(t, env.Next)

	// An exact lookup finds no row, but the alias lookup encounters an
	// unreadable stored row. Abort the entire request before any deletion.
	breakQueries(t, a.repo, `CREATE TEMP VIEW operations AS SELECT `+
		`id, NULL AS world_name, mission_name, mission_duration, filename, date, tag, storage_format, conversion_status, `+
		`schema_version, chunk_count, player_count, kill_count, side_composition, player_kill_count, focus_start, focus_end, mission_author, stats_revision `+
		`FROM main.operations`)
	status, _ = a.call("delete_recordings", testAdminKey, map[string]any{"filenames": []string{"debrief.json.gz"}, "dryRun": false})
	assert.Equal(t, http.StatusInternalServerError, status)
	breakQueries(t, a.repo, `DROP VIEW temp.operations`)
	kept, err := a.repo.GetByID(t.Context(), idOf(op))
	require.NoError(t, err)
	assert.Equal(t, op.Filename, kept.Filename)
	assert.FileExists(t, filepath.Join(a.data, "debrief.json.gz"))
}

func TestCheckPrecompressArtifactsMissingAndUnprotected(t *testing.T) {
	dir := t.TempDir()
	protectedPath := filepath.Join(t.TempDir(), "archive.db")
	require.NoError(t, os.WriteFile(protectedPath, []byte("synthetic database"), 0o600))
	protected := protectedDatabaseFiles(protectedPath)
	artifact := filepath.Join(dir, "manifest.pb")
	require.NoError(t, os.Link(protectedPath, artifact))
	// Without a configured database, no paths are protected.
	require.NoError(t, checkPrecompressArtifacts(dir, nil))
	require.Error(t, checkPrecompressArtifacts(dir, protected))
	// The artifact can disappear between enumeration and validation.
	paths := recordingArtifactPaths(dir)
	require.Equal(t, []string{artifact}, paths)
	require.NoError(t, os.Remove(artifact))
	require.NoError(t, checkPrecompressArtifact(paths[0], protected))
}

func TestAgentPrecompress(t *testing.T) {
	a := newAgentHarness(t, "public")
	status, env := a.call("precompress", testAdminKey, nil)
	assert.Equal(t, http.StatusServiceUnavailable, status)
	assert.Equal(t, "unavailable", env.Error.Code)

	release := make(chan struct{})
	var roots []string
	var gotDryRun, gotForce bool
	b := newAgentHarness(t, "public", WithPrecompress(func(ctx context.Context, root string, dryRun, force bool) (PrecompressResult, error) {
		<-release
		roots = append(roots, root)
		gotDryRun, gotForce = dryRun, force
		return PrecompressResult{Stats: PrecompressStats{Scanned: 2, Written: 1, Skipped: 1, RawBytes: 100, BestBytes: 10}}, nil
	}))
	// Only a completed recording's own directory is stable enough to read.
	for name, state := range map[string]string{
		"alpha": ConversionStatusCompleted, "bravo": ConversionStatusCompleted,
		"live": ConversionStatusStreaming, "busy": ConversionStatusConverting,
		"waiting": ConversionStatusPending, "broken": ConversionStatusFailed,
	} {
		b.store(Operation{Filename: name, ConversionStatus: state})
		b.write(name+"/chunks/0000.pb", "synthetic")
	}
	b.store(Operation{Filename: "json-only", ConversionStatus: ConversionStatusCompleted})
	b.store(Operation{Filename: "not-a-directory", ConversionStatus: ConversionStatusCompleted})
	b.write("not-a-directory", "a neighbor's file")
	b.write("unowned/chunks/0000.pb", "synthetic")

	status, env = b.call("precompress", testAdminKey, map[string]any{"dryRun": true, "force": true})
	require.Equal(t, http.StatusOK, status)
	job := startedJob(t, env)
	assert.Equal(t, map[string]any{"dryRun": true, "force": true}, job.Arguments)
	status, env = b.call("precompress", testAdminKey, nil)
	assert.Equal(t, http.StatusConflict, status)
	close(release)
	finished := b.finishedJob(job.ID)
	assert.Equal(t, jobSucceeded, finished.Status)
	assert.ElementsMatch(t, []string{filepath.Join(b.data, "alpha"), filepath.Join(b.data, "bravo")}, roots)
	assert.True(t, gotDryRun)
	assert.True(t, gotForce)
	assert.Equal(t, map[string]any{"root": b.data, "dryRun": true, "stats": map[string]any{
		"scanned": 4.0, "written": 2.0, "skipped": 2.0, "failed": 0.0, "rawBytes": 200.0, "bestBytes": 20.0,
	}}, roundTrip(t, finished.Result))
}

func TestAgentPrecompressStaysCurrentThroughAReplacement(t *testing.T) {
	old := bytes.Repeat([]byte("the chunk the backfill reads "), 200)
	replacement := bytes.Repeat([]byte("the chunk that replaces it "), 200)
	read, resume := make(chan struct{}), make(chan struct{})
	a := newAgentHarness(t, "public", WithPrecompress(func(_ context.Context, root string, _, _ bool) (PrecompressResult, error) {
		chunk := filepath.Join(root, "chunks", "0000.pb")
		data, err := os.ReadFile(chunk)
		if err != nil {
			return PrecompressResult{}, err
		}
		close(read)
		<-resume
		return PrecompressResult{}, storage.WriteSidecars(chunk, data)
	}))
	op := a.store(Operation{Filename: "alpha", ConversionStatus: ConversionStatusCompleted})
	a.write("alpha/chunks/0000.pb", string(old))
	chunk := filepath.Join(a.data, "alpha", "chunks", "0000.pb")

	status, env := a.call("precompress", testAdminKey, nil)
	require.Equal(t, http.StatusOK, status)
	job := startedJob(t, env)
	<-read
	replaced := make(chan error, 1)
	go func() {
		replaced <- a.repo.WithCurrentRecording(context.Background(), op.ID, "alpha", func() error {
			return storage.ReplaceArtifact(chunk, replacement)
		})
	}()
	select {
	case <-replaced:
		t.Error("the recording was replaced while its sidecars were being written")
	case <-time.After(50 * time.Millisecond):
	}
	close(resume)
	require.NoError(t, <-replaced)
	assert.Equal(t, jobSucceeded, a.finishedJob(job.ID).Status)

	req := httptest.NewRequest(http.MethodGet, "/ocap/data/alpha/chunks/0000.pb", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	rec := httptest.NewRecorder()
	a.srv.Mux.ServeHTTP(rec, req)
	require.Equal(t, http.StatusOK, rec.Code)
	require.Equal(t, "gzip", rec.Header().Get("Content-Encoding"))
	decoded, err := gzip.NewReader(rec.Body)
	require.NoError(t, err)
	served, err := io.ReadAll(decoded)
	require.NoError(t, err)
	assert.Equal(t, replacement, served)
}

func TestAgentPrecompressFailures(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	calls := 0
	var outcome func() (PrecompressResult, error)
	a := newAgentHarness(t, "public", WithPrecompress(func(context.Context, string, bool, bool) (PrecompressResult, error) {
		calls++
		return outcome()
	}))
	var ops []Operation
	for _, name := range []string{"alpha", "bravo"} {
		ops = append(ops, a.store(Operation{Filename: name, ConversionStatus: ConversionStatusCompleted}))
		a.write(name+"/chunks/0000.pb", "synthetic")
	}
	progress := func(string) {}

	// Failed artifacts fail the job, with a bounded list of what went wrong.
	outcome = func() (PrecompressResult, error) {
		problems := make([]string, maxPrecompressErrors-1)
		for i := range problems {
			problems[i] = "synthetic failure"
		}
		return PrecompressResult{Stats: PrecompressStats{Failed: 2}, Errors: problems}, errors.New("2 artifacts failed")
	}
	result, err := a.h.precompressRecordings(ctx, false, false, progress)
	assert.EqualError(t, err, "4 artifacts failed")
	assert.Len(t, result.Errors, maxPrecompressErrors)

	// A recording that fails as a whole is counted and named.
	outcome = func() (PrecompressResult, error) { return PrecompressResult{}, errors.New("synthetic") }
	result, err = a.h.precompressRecordings(ctx, false, false, progress)
	assert.EqualError(t, err, "2 artifacts failed")
	assert.Equal(t, []string{"alpha: synthetic", "bravo: synthetic"}, result.Errors)

	outcome = func() (PrecompressResult, error) { cancel(); return PrecompressResult{}, nil }
	calls = 0
	_, err = a.h.precompressRecordings(ctx, false, false, progress)
	assert.ErrorIs(t, err, context.Canceled)
	assert.Equal(t, 1, calls, "no recording is started after cancellation")

	// What changed since the list was read is left alone.
	outcome = func() (PrecompressResult, error) { return PrecompressResult{}, nil }
	calls = 0
	stale := ops[0]
	require.NoError(t, a.repo.UpdateConversionStatus(t.Context(), stale.ID, ConversionStatusConverting))
	_, err = a.h.precompressRecording(t.Context(), stale, false, false)
	require.NoError(t, err)
	replaced := ops[1]
	replaced.ID += 100
	_, err = a.h.precompressRecording(t.Context(), replaced, false, false)
	require.NoError(t, err)
	_, err = a.h.precompressRecording(t.Context(), Operation{Filename: ".."}, false, false)
	require.NoError(t, err)
	assert.Zero(t, calls)

	data := a.h.setting.Data
	a.h.setting.Data = "invalid\x00path"
	_, err = a.h.precompressRecording(t.Context(), ops[1], false, false)
	assert.Error(t, err, "a directory that cannot be read is reported")
	a.h.setting.Data = data

	breakQueries(t, a.repo, `CREATE TEMP VIEW operations AS SELECT id, filename FROM main.operations`)
	_, err = a.h.precompressRecording(t.Context(), ops[1], false, false)
	assert.Error(t, err)
	_, err = a.h.precompressRecordings(t.Context(), false, false, progress)
	assert.Error(t, err)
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

// While a conversion job is being prepared no other is admitted, so the
// second caller changes nothing either.
func TestAgentJobAdmission(t *testing.T) {
	a := newAgentHarness(t, "public")
	failed := a.store(Operation{MissionName: "Failed", Filename: "failed", Date: "2026-01-01", ConversionStatus: ConversionStatusFailed})
	a.writeRetrySource("failed")
	a.write("failed/partial.pb", "partial")
	release, err := a.h.agentJobs.admit("convert")
	require.NoError(t, err)
	for tool, args := range map[string]map[string]any{
		"convert_pending":   {"includeFailed": true},
		"convert_recording": {"id": failed.ID},
	} {
		status, env := a.call(tool, testAdminKey, args)
		require.Equal(t, http.StatusConflict, status, tool)
		assert.Equal(t, "job_running", env.Error.Code, tool)
	}
	assert.Equal(t, ConversionStatusFailed, a.status(failed))
	assert.FileExists(t, filepath.Join(a.data, "failed", "partial.pb"))

	release()
	status, env := a.call("convert_recording", testAdminKey, map[string]any{"id": failed.ID})
	require.Equal(t, http.StatusOK, status, env.Error)
	a.finishedJob(startedJob(t, env).ID)
}

// A job that cannot be recorded changes nothing: the failed row is not
// reset, its partial output stays, and the background worker finds nothing
// newly pending.
func TestAgentConversionJobRecordedBeforeReset(t *testing.T) {
	a := newAgentHarness(t, "public")
	failed := a.store(Operation{MissionName: "Failed", Filename: "failed", Date: "2026-01-01", ConversionStatus: ConversionStatusFailed})
	a.write("failed/partial.pb", "partial")
	breakQueries(t, a.repo, `CREATE TRIGGER refuse_jobs BEFORE INSERT ON agent_jobs BEGIN SELECT RAISE(ABORT, 'refused'); END`)
	for tool, args := range map[string]map[string]any{
		"convert_pending":   {"includeFailed": true},
		"convert_recording": {"id": failed.ID},
	} {
		status, env := a.call(tool, testAdminKey, args)
		require.Equal(t, http.StatusInternalServerError, status, tool)
		assert.Nil(t, env.Data, tool)
		assert.Equal(t, ConversionStatusFailed, a.status(failed), tool)
		assert.FileExists(t, filepath.Join(a.data, "failed", "partial.pb"), tool)
	}
	pending, err := a.repo.SelectPending(t.Context(), 10)
	require.NoError(t, err)
	assert.Empty(t, pending)
	assert.Empty(t, a.worker.converted)

	// A reset the retry refuses fails the job it was recorded for.
	b := newAgentHarness(t, "public")
	native := b.store(Operation{MissionName: "Native", Filename: "native_failed", Date: "2026-01-01", ConversionStatus: ConversionStatusFailed})
	b.writeNativeRecording("native_failed")
	status, env := b.call("convert_recording", testAdminKey, map[string]any{"id": native.ID})
	require.Equal(t, http.StatusConflict, status)
	jobs, err := b.h.agentJobs.list(t.Context(), 10)
	require.NoError(t, err)
	require.Len(t, jobs, 1)
	assert.Equal(t, jobFailed, jobs[0].Status)
	assert.Contains(t, jobs[0].Error, "native v2")
	assert.Equal(t, env.Error.Message, jobs[0].Error)

	// The refusal is answered even when the job's outcome cannot be stored.
	breakQueries(t, b.repo, `CREATE TRIGGER keep_jobs BEFORE UPDATE ON agent_jobs BEGIN SELECT RAISE(ABORT, 'kept'); END`)
	status, _ = b.call("convert_recording", testAdminKey, map[string]any{"id": native.ID})
	assert.Equal(t, http.StatusConflict, status)
}

func TestAgentEditRecordingInterleavedSave(t *testing.T) {
	a := newAgentHarness(t, "public")
	op := a.seedArchive().alpha
	snapshot, err := a.repo.GetByID(t.Context(), idOf(op))
	require.NoError(t, err)
	start, end := int64(10), int64(20)
	require.NoError(t, editMetadata(t.Context(), a.repo, op.ID, "Playback edit", "old", "2026-03-01"))
	_, err = a.repo.EditOperation(t.Context(), op.ID, operationEdit{FocusStart: focusEdit{true, &start}, FocusEnd: focusEdit{true, &end}})
	require.NoError(t, err)
	call := adminCall(map[string]any{"tag": "new"})
	_, err = a.h.editRecordingFields(t.Context(), snapshot.ID, call)
	require.NoError(t, err)
	current, err := a.repo.GetByID(t.Context(), idOf(op))
	require.NoError(t, err)
	assert.Equal(t, "new", current.Tag)
	assert.Equal(t, "Playback edit", current.MissionName)
	assert.Equal(t, &start, current.FocusStart)
	assert.Equal(t, &end, current.FocusEnd)
	replacement := Operation{Filename: op.Filename, MissionName: "New", Date: "2026-03-02"}
	require.NoError(t, a.repo.StoreReplacingByFilename(t.Context(), &replacement))
	_, err = a.h.editRecordingFields(t.Context(), snapshot.ID, call)
	var missing *agentError
	require.ErrorAs(t, err, &missing)
	assert.Equal(t, 404, missing.Status)
}
