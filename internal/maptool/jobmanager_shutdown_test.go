package maptool

import (
	"testing"
	"testing/synctest"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestJobManager_FullQueueUnblocksOnStop(t *testing.T) {
	dir := t.TempDir()
	synctest.Test(t, func(t *testing.T) {
		jm := NewJobManager(dir, nil)
		for range cap(jm.queue) {
			_, err := jm.Submit("input", "world")
			require.NoError(t, err)
		}

		errCh := make(chan error, 1)
		go func() {
			_, err := jm.SubmitWithCleanup("input", "blocked", "")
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
		select {
		case err := <-errCh:
			assert.ErrorIs(t, err, ErrShuttingDown)
		default:
			t.Fatal("submit remained blocked after Stop")
		}

		_, err := jm.SubmitFunc("after-stop", "world", nil)
		assert.ErrorIs(t, err, ErrShuttingDown)
	})
}
