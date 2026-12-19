package conversion

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"testing"

	"github.com/OCAP2/web/internal/server"
	"github.com/OCAP2/web/internal/storage"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type observedConversionRepo struct {
	*server.RepoOperation
	afterSelect func(string, []server.Operation)
	getByIDErr  error
}

func (r observedConversionRepo) SelectByStatus(ctx context.Context, status string) ([]server.Operation, error) {
	ops, err := r.RepoOperation.SelectByStatus(ctx, status)
	r.afterSelect(status, ops)
	return ops, err
}

func (r observedConversionRepo) GetByID(ctx context.Context, id string) (*server.Operation, error) {
	if r.getByIDErr != nil {
		return nil, r.getByIDErr
	}
	return r.RepoOperation.GetByID(ctx, id)
}

type pausedConverter struct {
	storage.Engine
	started chan<- struct{}
	resume  <-chan struct{}
}

func (p pausedConverter) Convert(ctx context.Context, source, output string) error {
	close(p.started)
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-p.resume:
		return p.Engine.Convert(ctx, source, output)
	}
}

func TestRecoveryDoesNotRequeueACompletedConversion(t *testing.T) {
	a := newAgentServer(t)
	ctx := t.Context()
	op := a.store(server.Operation{Filename: "converting", WorldName: "altis", MissionName: "Synthetic", ConversionStatus: server.ConversionStatusPending})
	a.writeJSON(op.Filename)
	started, resume := make(chan struct{}), make(chan struct{})
	defer func() {
		select {
		case <-resume:
		default:
			close(resume)
		}
	}()
	a.worker.engine = pausedConverter{Engine: a.worker.engine, started: started, resume: resume}
	conversion := make(chan error, 1)
	go func() {
		_, err := a.worker.ConvertPending(ctx, op.ID, op.Filename, false)
		conversion <- err
	}()
	<-started
	selected, recovered := make(chan []server.Operation), make(chan struct{})
	repo := observedConversionRepo{
		RepoOperation: a.repo,
		afterSelect:   func(_ string, rows []server.Operation) { selected <- rows },
	}
	recovery := NewWorker(repo, Config{DataDir: a.data})
	go func() {
		recovery.RecoverInterrupted(ctx)
		close(recovered)
	}()
	rows := <-selected
	require.Len(t, rows, 1)
	require.Equal(t, op.ID, rows[0].ID)
	close(resume)
	require.NoError(t, <-conversion)
	<-recovered
	require.NoError(t, a.repo.Close())
	reopened, err := server.NewRepoOperationWithDataDir(a.db, a.data)
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, reopened.Close()) })
	got, err := reopened.GetByFilename(ctx, op.Filename)
	require.NoError(t, err)
	assert.Equal(t, op.ID, got.ID)
	assert.Equal(t, server.ConversionStatusCompleted, got.ConversionStatus)
	engine := storage.NewProtobufEngine(a.data)
	manifest, err := engine.GetManifest(ctx, op.Filename)
	require.NoError(t, err)
	assert.Equal(t, "Synthetic", manifest.MissionName)
	frames, err := storage.ReadProtobufFrameStates(ctx, a.data, op.Filename, manifest, 3)
	require.NoError(t, err)
	require.NotEmpty(t, frames)
}

func TestRecoveryRechecksSelectedFailedRecordings(t *testing.T) {
	for _, readFailed := range []bool{false, true} {
		name := "completed since selection"
		if readFailed {
			name = "cannot read current state"
		}
		t.Run(name, func(t *testing.T) {
			a := newAgentServer(t)
			ctx := t.Context()
			op := a.store(server.Operation{Filename: "failed", WorldName: "altis", MissionName: "Synthetic", ConversionStatus: server.ConversionStatusFailed})
			repo := observedConversionRepo{RepoOperation: a.repo}
			want := server.ConversionStatusCompleted
			if readFailed {
				repo.getByIDErr = errors.New("recording lookup failed")
				want = server.ConversionStatusFailed
			}
			repo.afterSelect = func(status string, ops []server.Operation) {
				if status != server.ConversionStatusFailed {
					return
				}
				require.Len(t, ops, 1)
				require.Equal(t, op.ID, ops[0].ID)
				if !readFailed {
					require.NoError(t, a.repo.UpdateConversionStatus(ctx, op.ID, want))
				}
			}
			recovery := NewWorker(repo, Config{DataDir: a.data, RetryFailed: true})
			recovery.RecoverInterrupted(ctx)
			assert.Equal(t, want, a.status(op))
		})
	}
}

func TestRecoveryRequeuesCanceledConversion(t *testing.T) {
	a := newAgentServer(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	op := a.store(server.Operation{Filename: "canceling", WorldName: "altis", MissionName: "Synthetic", ConversionStatus: server.ConversionStatusPending})
	a.writeJSON(op.Filename)
	started := make(chan struct{})
	engine := a.worker.engine
	a.worker.engine = pausedConverter{Engine: engine, started: started}
	result := make(chan error, 1)
	go func() {
		_, err := a.worker.ConvertPending(ctx, op.ID, op.Filename, false)
		result <- err
	}()
	select {
	case err := <-result:
		t.Fatalf("conversion finished before cancellation: %v", err)
	case <-started:
		cancel()
	}
	require.ErrorIs(t, <-result, context.Canceled)
	assert.Equal(t, server.ConversionStatusConverting, a.status(op))
	a.worker.engine = engine
	a.worker.RecoverInterrupted(t.Context())
	assert.Equal(t, server.ConversionStatusPending, a.status(op))
	converted, err := a.worker.ConvertPending(t.Context(), op.ID, op.Filename, false)
	require.NoError(t, err)
	assert.True(t, converted)
	assert.Equal(t, server.ConversionStatusCompleted, a.status(op))
}

func TestRetryAndRecoveryPreserveConvertedV1WithoutAUsableSource(t *testing.T) {
	for _, source := range []string{"missing", "truncated"} {
		t.Run(source, func(t *testing.T) {
			a := newAgentServer(t)
			ctx := t.Context()
			op := a.store(server.Operation{Filename: "archive", WorldName: "altis", MissionName: "Synthetic", ConversionStatus: server.ConversionStatusPending})
			a.writeJSON(op.Filename)
			require.NoError(t, a.worker.ConvertOne(ctx, op.ID, op.Filename))
			artifacts := []string{"manifest.pb", "chunks/0000.pb"}
			read := func(artifact string) []byte {
				t.Helper()
				req := httptest.NewRequest(http.MethodGet, "/ocap/data/"+op.Filename+"/"+artifact, nil)
				res := httptest.NewRecorder()
				a.mux.ServeHTTP(res, req)
				require.Equal(t, http.StatusOK, res.Code, res.Body.String())
				return res.Body.Bytes()
			}
			before := make(map[string][]byte)
			for _, artifact := range artifacts {
				before[artifact] = read(artifact)
			}
			jsonPath := filepath.Join(a.data, op.Filename+".json.gz")
			if source == "missing" {
				require.NoError(t, os.Remove(jsonPath))
			} else {
				gz, err := os.ReadFile(jsonPath)
				require.NoError(t, err)
				require.NoError(t, os.WriteFile(jsonPath, gz[:len(gz)-4], 0o644))
			}
			require.NoError(t, a.repo.UpdateConversionStatus(ctx, op.ID, server.ConversionStatusFailed))
			status, answer := a.call("convert_recording", map[string]any{"id": op.ID})
			require.Equal(t, http.StatusConflict, status, answer)
			assert.Equal(t, server.ConversionStatusFailed, a.status(op))
			NewWorker(a.repo, Config{DataDir: a.data, RetryFailed: true}).RecoverInterrupted(ctx)
			assert.Equal(t, server.ConversionStatusFailed, a.status(op))
			for _, artifact := range artifacts {
				assert.Equal(t, before[artifact], read(artifact))
			}
			require.NoError(t, a.repo.UpdateConversionStatus(ctx, op.ID, server.ConversionStatusConverting))
			require.NoError(t, a.repo.Close())
			reopened, err := server.NewRepoOperationWithDataDir(a.db, a.data)
			require.NoError(t, err)
			t.Cleanup(func() { require.NoError(t, reopened.Close()) })
			worker := NewWorker(reopened, Config{DataDir: a.data})
			worker.RecoverInterrupted(ctx)
			current, err := reopened.GetByFilename(ctx, op.Filename)
			require.NoError(t, err)
			assert.Equal(t, op.ID, current.ID)
			assert.Equal(t, server.ConversionStatusPending, current.ConversionStatus)
			_, err = worker.ConvertPending(ctx, op.ID, op.Filename, false)
			require.Error(t, err)
			for _, artifact := range artifacts {
				bytes, err := os.ReadFile(filepath.Join(a.data, op.Filename, artifact))
				require.NoError(t, err)
				assert.Equal(t, before[artifact], bytes)
			}
		})
	}
}

func TestConversionFinalSQLFailurePreservesRecordingAfterReopen(t *testing.T) {
	for _, previous := range []bool{false, true} {
		for _, column := range []string{"storage_format", "conversion_status"} {
			name := "first publication"
			if previous {
				name = "replace previous"
			}
			t.Run(name+"/"+column, func(t *testing.T) {
				a := newAgentServer(t)
				ctx := t.Context()
				op := a.store(server.Operation{Filename: "archive", WorldName: "altis", MissionName: "Synthetic",
					StorageFormat: "json", ConversionStatus: server.ConversionStatusPending})
				artifacts := []string{"manifest.pb", "chunks/0000.pb"}
				snapshot := make(map[string][]byte)
				if previous {
					a.writeJSON(op.Filename)
					require.NoError(t, a.worker.ConvertOne(ctx, op.ID, op.Filename))
					for _, artifact := range artifacts {
						raw, err := os.ReadFile(filepath.Join(a.data, op.Filename, artifact))
						require.NoError(t, err)
						snapshot[artifact] = raw
					}
					require.NoError(t, a.repo.UpdateConversionStatus(ctx, op.ID, server.ConversionStatusPending))
				}
				before, err := a.repo.GetByID(ctx, strconv.FormatInt(op.ID, 10))
				require.NoError(t, err)
				writeRecording(t, a.data, op.Filename, `{"worldName":"altis","missionName":"Replacement","captureDelay":2,"endFrame":5,"entities":[],"events":[]}`)
				a.exec(`CREATE TRIGGER reject_conversion BEFORE UPDATE OF ` + column + ` ON operations
					WHEN NEW.conversion_status = 'completed' BEGIN SELECT RAISE(FAIL, 'final write failed'); END`)
				converted, err := a.worker.ConvertPending(ctx, op.ID, op.Filename, false)
				require.ErrorContains(t, err, "final write failed")
				require.True(t, converted)
				require.NoError(t, a.repo.Close())
				reopened, err := server.NewRepoOperationWithDataDir(a.db, a.data)
				require.NoError(t, err)
				t.Cleanup(func() { require.NoError(t, reopened.Close()) })
				current, err := reopened.GetByFilename(ctx, op.Filename)
				require.NoError(t, err)
				before.ConversionStatus = server.ConversionStatusFailed
				assert.Equal(t, before, current, "the failed status is the only recording metadata change")
				if previous {
					for _, artifact := range artifacts {
						raw, err := os.ReadFile(filepath.Join(a.data, op.Filename, artifact))
						require.NoError(t, err)
						assert.Equal(t, snapshot[artifact], raw)
					}
				} else {
					assert.NoDirExists(t, filepath.Join(a.data, op.Filename))
				}
				stages, err := os.ReadDir(filepath.Join(a.data, ".upload-staging"))
				require.NoError(t, err)
				assert.Empty(t, stages)
			})
		}
	}
}
