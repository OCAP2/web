package conversion

// A recording that can be played from its JSON copy does not need to be
// converted. Missions launches it by its status, so that has to outlive a
// conversion somebody asked for, whatever becomes of it.

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"github.com/OCAP2/web/internal/server"
	"github.com/OCAP2/web/internal/storage"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// get serves a public request, and fails rather than hangs when the answer
// waits for a conversion the test has paused.
func (a *agentServer) get(path string) *httptest.ResponseRecorder {
	a.t.Helper()
	answered := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		rec := httptest.NewRecorder()
		a.mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		answered <- rec
	}()
	select {
	case rec := <-answered:
		return rec
	case <-time.After(30 * time.Second):
		a.t.Fatalf("%s is not answered", path)
		return nil
	}
}

// replay fetches the JSON copy of a recording.
func (a *agentServer) replay(filename string) []byte {
	a.t.Helper()
	rec := a.get("/ocap/data/" + filename + ".json.gz")
	require.Equal(a.t, http.StatusOK, rec.Code, rec.Body.String())
	return rec.Body.Bytes()
}

// listed returns the recording as the recording list shows it.
func (a *agentServer) listed(id int64) server.Operation {
	a.t.Helper()
	rec := a.get("/ocap/api/v1/operations")
	require.Equal(a.t, http.StatusOK, rec.Code)
	var ops []server.Operation
	require.NoError(a.t, json.Unmarshal(rec.Body.Bytes(), &ops))
	for _, op := range ops {
		if op.ID == id {
			return op
		}
	}
	a.t.Fatalf("recording %d is not listed", id)
	return server.Operation{}
}

// requireReady checks that a recording is launched, from the same JSON bytes
// as before.
func (a *agentServer) requireReady(op server.Operation, replay []byte, when string) {
	a.t.Helper()
	listed := a.listed(op.ID)
	assert.Equal(a.t, server.ConversionStatusCompleted, listed.ConversionStatus, when)
	assert.Equal(a.t, "json", listed.StorageFormat, when)
	assert.Equal(a.t, replay, a.replay(op.Filename), when)
	entries, err := os.ReadDir(filepath.Join(a.data, ".upload-staging"))
	if !errors.Is(err, os.ErrNotExist) {
		require.NoError(a.t, err)
		assert.Empty(a.t, entries, "nothing is left staged %s", when)
	}
}

// failingConverter converts nothing.
type failingConverter struct{ storage.Engine }

func (failingConverter) Convert(context.Context, string, string) error {
	return errors.New("synthetic converter failure")
}

func TestFailedOptionalConversionKeepsTheRecordingReady(t *testing.T) {
	for _, fault := range []struct {
		name, filename, want string
		// begin makes the conversion fail, and returns what makes it work.
		begin func(a *agentServer) func()
	}{
		{"the final write is refused", "uploaded", "synthetic final write failure", func(a *agentServer) func() {
			a.exec(`CREATE TRIGGER reject_conversion BEFORE UPDATE OF storage_format ON operations
				BEGIN SELECT RAISE(FAIL, 'synthetic final write failure'); END`)
			return func() { a.exec(`DROP TRIGGER reject_conversion`) }
		}},
		{"the converter fails", "uploaded", "synthetic converter failure", func(a *agentServer) func() {
			engine := a.worker.engine
			a.worker.engine = failingConverter{engine}
			return func() { a.worker.engine = engine }
		}},
		{"another recording's file is in the way", "debrief.json", errKeptAsJSON.Error(), func(a *agentServer) func() {
			neighbor := filepath.Join(a.data, "debrief.json")
			require.NoError(a.t, os.WriteFile(neighbor, []byte(`{"missionName":"Neighbor","events":[]}`), 0o644))
			return func() { require.NoError(a.t, os.Remove(neighbor)) }
		}},
	} {
		t.Run(fault.name, func(t *testing.T) {
			a := newAgentServer(t)
			op := a.upload(fault.filename)
			replay := a.replay(op.Filename)
			a.requireReady(op, replay, "after the upload")
			repair := fault.begin(a)

			status, answer := a.call("convert_recording", map[string]any{"id": op.ID})
			require.Equal(t, http.StatusOK, status, answer.Summary)
			job := finishJob(t, a, answer)
			assert.Equal(t, "failed", job.Status, "the job says what became of the conversion")
			assert.Contains(t, job.Error, fault.want)
			assert.Nil(t, job.Result)
			a.requireReady(op, replay, "after the failed conversion")

			// The command line converts the same way.
			err := a.worker.ConvertOne(t.Context(), op.ID, op.Filename)
			if fault.want == errKeptAsJSON.Error() {
				require.NoError(t, err)
			} else {
				require.ErrorContains(t, err, fault.want)
			}
			a.requireReady(op, replay, "after the command line failed to convert it")

			// And at the next start nothing is left to be taken up again.
			a.worker.RecoverInterrupted(t.Context())
			a.worker.processOnce(t.Context())
			a.requireReady(op, replay, "after a restart")

			repair()
			status, answer = a.call("convert_recording", map[string]any{"id": op.ID})
			require.Equal(t, http.StatusOK, status, answer.Summary)
			assert.Equal(t, "succeeded", finishJob(t, a, answer).Status)
			assert.Equal(t, "protobuf", a.listed(op.ID).StorageFormat)
			assert.Equal(t, http.StatusOK, a.get("/ocap/data/"+op.Filename+"/manifest.pb").Code)
		})
	}
}

// Work that stops in the middle of a conversion, however far it got, leaves
// nothing to be converted again first.
func TestInterruptedOptionalConversionKeepsTheRecordingReady(t *testing.T) {
	restart := func(t *testing.T, a *agentServer) *agentServer {
		require.NoError(t, a.repo.Close())
		restarted := openAgentServer(t, a.dir)
		restarted.worker.RecoverInterrupted(t.Context()) // as at startup, with automatic conversion off
		return restarted
	}

	t.Run("while the replacement is written", func(t *testing.T) {
		a := newAgentServer(t)
		op := a.upload("uploaded")
		replay := a.replay(op.Filename)
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		started, result := make(chan struct{}), make(chan error, 1)
		a.worker.engine = pausedConverter{Engine: a.worker.engine, started: started}
		go func() {
			_, err := a.worker.ConvertPending(ctx, op.ID, op.Filename, true)
			result <- err
		}()
		<-started
		cancel()
		require.ErrorIs(t, <-result, context.Canceled)
		a.requireReady(op, replay, "after the interruption")
		restart(t, a).requireReady(op, replay, "after the restart")
	})

	t.Run("after the replacement was installed", func(t *testing.T) {
		a := newAgentServer(t)
		op := a.upload("uploaded")
		replay := a.replay(op.Filename)
		// Neither the commit nor the rollback can clear the journal, as when
		// the process ends here.
		a.exec(`CREATE TRIGGER keep_journal BEFORE DELETE ON upload_swaps
			BEGIN SELECT RAISE(FAIL, 'synthetic interruption'); END`)
		_, err := a.worker.ConvertPending(t.Context(), op.ID, op.Filename, true)
		require.ErrorContains(t, err, "synthetic interruption")
		assert.Equal(t, http.StatusServiceUnavailable, a.get("/ocap/data/"+op.Filename+".json.gz").Code)
		assert.Equal(t, server.ConversionStatusCompleted, a.status(op))
		a.exec(`DROP TRIGGER keep_journal`)
		restart(t, a).requireReady(op, replay, "after the restart")
	})
}

// A recording plays from its JSON copy while it is being converted, also when
// its chat has yet to be checked, which is done under a lock of its files.
func TestRecordingPlaysWhileItIsConverted(t *testing.T) {
	for _, checked := range []bool{true, false} {
		t.Run("checked before "+strconv.FormatBool(checked), func(t *testing.T) {
			a := newAgentServer(t)
			op := a.upload("uploaded")
			replay := a.replay(op.Filename)
			if !checked {
				a.exec(`UPDATE operations SET chat_redaction_revision = 0`)
			}
			started, resume := make(chan struct{}), make(chan struct{})
			a.worker.engine = pausedConverter{Engine: a.worker.engine, started: started, resume: resume}
			status, answer := a.call("convert_recording", map[string]any{"id": op.ID})
			require.Equal(t, http.StatusOK, status, answer.Summary)
			<-started

			assert.Equal(t, replay, a.replay(op.Filename))
			assert.Equal(t, server.ConversionStatusCompleted, a.listed(op.ID).ConversionStatus)
			assert.Equal(t, "json", a.listed(op.ID).StorageFormat)
			status, again := a.call("convert_recording", map[string]any{"id": op.ID})
			assert.Equal(t, http.StatusConflict, status, "it is not converted twice")
			assert.Equal(t, "job_running", again.Error.Code)

			close(resume)
			assert.Equal(t, "succeeded", finishJob(t, a, answer).Status)
			assert.Equal(t, "protobuf", a.listed(op.ID).StorageFormat)
			assert.Equal(t, replay, a.replay(op.Filename), "the JSON copy is kept")
		})
	}
}

// Converting every recording, as the command line can, does not take a ready
// or a live one out of the list.
func TestConvertOneLeavesOtherStatesAlone(t *testing.T) {
	for _, status := range []string{server.ConversionStatusCompleted, server.ConversionStatusStreaming} {
		a := newAgentServer(t)
		op := a.store(server.Operation{Filename: "other", WorldName: "altis", MissionName: "Other",
			StorageFormat: "protobuf", ConversionStatus: status})
		require.ErrorContains(t, a.worker.ConvertOne(t.Context(), op.ID, op.Filename), "JSON file not found")
		assert.Equal(t, status, a.status(op))
	}
	a := newAgentServer(t)
	op := a.store(server.Operation{Filename: "failed", WorldName: "altis", MissionName: "Failed",
		StorageFormat: "json", ConversionStatus: server.ConversionStatusPending})
	require.ErrorContains(t, a.worker.ConvertOne(t.Context(), op.ID, op.Filename), "JSON file not found")
	assert.Equal(t, server.ConversionStatusFailed, a.status(op), "one that was not ready has failed")
}

// A refused conversion of a pending recording ends with the recording ready,
// and is still no conversion to whoever asked for it.
func TestConvertPendingReportsRecordingsKeptAsJSON(t *testing.T) {
	a := newAgentServer(t)
	op := a.upload("debrief.json")
	require.NoError(t, os.WriteFile(filepath.Join(a.data, "debrief.json"), []byte(`{"missionName":"Neighbor","events":[]}`), 0o644))
	replay := a.replay(op.Filename)
	require.NoError(t, a.repo.UpdateConversionStatus(t.Context(), op.ID, server.ConversionStatusPending))
	status, answer := a.call("convert_pending", nil)
	require.Equal(t, http.StatusOK, status, answer.Summary)
	job := finishJob(t, a, answer)
	assert.Equal(t, "failed", job.Status)
	assert.Equal(t, "1 of 1 conversions failed", job.Error)
	assert.EqualValues(t, 0, job.Result["converted"])
	require.Len(t, job.Result["failures"], 1)
	assert.Contains(t, job.Result["failures"].([]any)[0].(map[string]any)["error"], errKeptAsJSON.Error())
	a.requireReady(op, replay, "after the refusal")
}
