package maptool

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"testing/synctest"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestJobManager_FullQueueUnblocksOnStop(t *testing.T) {
	dir := t.TempDir()
	extracted := filepath.Join(dir, "accepted")
	blockedDir := filepath.Join(dir, "blocked")
	for _, path := range []string{extracted, blockedDir} {
		require.NoError(t, os.Mkdir(path, 0o755))
		require.NoError(t, os.WriteFile(filepath.Join(path, "export"), []byte("synthetic map"), 0o644))
	}
	synctest.Test(t, func(t *testing.T) {
		jm := NewJobManager(dir, nil)
		started := make(chan struct{})
		done := make(chan struct{})
		go func() {
			defer close(done)
			jm.Start(t.Context())
		}()
		active, err := jm.SubmitFunc("active", "world", func(ctx context.Context, job *Job) error {
			close(started)
			<-ctx.Done()
			return ctx.Err()
		})
		require.NoError(t, err)
		<-started
		imported, err := jm.SubmitWithCleanup(extracted, "accepted-map", extracted)
		require.NoError(t, err)
		for range cap(jm.queue) - 1 {
			_, err := jm.Submit("input", "world")
			require.NoError(t, err)
		}

		errCh := make(chan error, 1)
		go func() {
			_, err := jm.SubmitWithCleanup(blockedDir, "blocked-map", blockedDir)
			errCh <- err
		}()
		synctest.Wait()

		select {
		case err := <-errCh:
			t.Fatalf("submit should block on full queue, returned early: %v", err)
		default:
		}

		jm.Stop()
		synctest.Wait()
		<-done
		assert.Equal(t, StatusCancelled, jm.GetJob(active.ID).Status)
		assert.Equal(t, StatusCancelled, jm.GetJob(imported.ID).Status)
		assert.NoDirExists(t, extracted, "the manager owns and removes an accepted upload")
		assert.NoDirExists(t, filepath.Join(dir, "accepted-map"), "the queued import never starts")
		assert.DirExists(t, blockedDir, "a rejected upload is still owned by the caller")
		require.Empty(t, jm.queue)
		for _, job := range jm.ListJobs() {
			assert.Equal(t, StatusCancelled, job.Status)
		}
		select {
		case err := <-errCh:
			assert.ErrorIs(t, err, ErrShuttingDown)
		default:
			t.Fatal("submit remained blocked after Stop")
		}

		_, err = jm.SubmitFunc("after-stop", "world", nil)
		assert.ErrorIs(t, err, ErrShuttingDown)
		jm.Stop()
	})
}

func TestJobManager_StopBeforeStart(t *testing.T) {
	dir := t.TempDir()
	jm := NewJobManager(dir, nil)
	extracted := filepath.Join(dir, "extracted")
	require.NoError(t, os.Mkdir(extracted, 0o755))
	job, err := jm.SubmitWithCleanup(extracted, "world", extracted)
	require.NoError(t, err)
	_, events := jm.Subscribe()
	jm.Stop()
	require.Equal(t, StatusCancelled, jm.GetJob(job.ID).Status)
	assert.NoDirExists(t, extracted)
	assert.Equal(t, StatusCancelled, (<-events).Job.Status)
	jm.Start(t.Context())
}
