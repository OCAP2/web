package maptool

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func noopPipeline() *Pipeline {
	return NewPipeline([]Stage{
		{Name: "noop", Run: func(ctx context.Context, job *Job) error { return nil }},
	})
}

func TestJobManager_Submit(t *testing.T) {
	jm := NewJobManager(t.TempDir(), func() *Pipeline { return noopPipeline() })
	go jm.Start(context.Background())
	defer jm.Stop()

	job, err := jm.Submit("/tmp/altis", "altis")
	require.NoError(t, err)
	assert.Equal(t, "altis", job.WorldName)
	assert.Equal(t, StatusPending, job.Status)

	time.Sleep(500 * time.Millisecond)

	got := jm.GetJob(job.ID)
	require.NotNil(t, got)
	assert.Equal(t, StatusDone, got.Status)
}

func TestJobManager_ListJobs(t *testing.T) {
	jm := NewJobManager(t.TempDir(), func() *Pipeline { return noopPipeline() })
	jobs := jm.ListJobs()
	assert.Empty(t, jobs)
}

func TestJobManager_ListJobs_WithItems(t *testing.T) {
	jm := NewJobManager(t.TempDir(), func() *Pipeline { return noopPipeline() })
	go jm.Start(context.Background())
	defer jm.Stop()

	jm.SubmitFunc("job-1", "world1", func(ctx context.Context, job *Job) error { return nil })
	jm.SubmitFunc("job-2", "world2", func(ctx context.Context, job *Job) error { return nil })

	require.Eventually(t, func() bool {
		jobs := jm.ListJobs()
		if len(jobs) != 2 {
			return false
		}
		doneCount := 0
		for _, j := range jobs {
			if j.Status == StatusDone {
				doneCount++
			}
		}
		return doneCount == 2
	}, 2*time.Second, 50*time.Millisecond)

	jobs := jm.ListJobs()
	assert.Len(t, jobs, 2)
}

func TestJobManager_SubmitFunc(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		jm := NewJobManager(t.TempDir(), func() *Pipeline { return noopPipeline() })
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		go jm.Start(ctx)

		called := false
		snap, err := jm.SubmitFunc("test-1", "restyle", func(ctx context.Context, job *Job) error {
			called = true
			return nil
		})
		require.NoError(t, err)
		assert.Equal(t, "restyle", snap.WorldName)

		synctest.Wait()
		assert.True(t, called)
		got := jm.GetJob("test-1")
		require.NotNil(t, got)
		assert.Equal(t, StatusDone, got.Status)
	})
}

func TestJobManager_SubmitFunc_Error(t *testing.T) {
	jm := NewJobManager(t.TempDir(), func() *Pipeline { return noopPipeline() })
	go jm.Start(context.Background())
	defer jm.Stop()

	jm.SubmitFunc("fail-1", "world", func(ctx context.Context, job *Job) error {
		return fmt.Errorf("something broke")
	})

	time.Sleep(500 * time.Millisecond)

	got := jm.GetJob("fail-1")
	require.NotNil(t, got)
	assert.Equal(t, StatusFailed, got.Status)
	assert.Contains(t, got.Error, "something broke")
}

func TestJobManager_SubmitWithCleanup(t *testing.T) {
	mapsDir := t.TempDir()
	cleanupDir := filepath.Join(t.TempDir(), "extract-123")
	require.NoError(t, os.MkdirAll(cleanupDir, 0755))
	require.NoError(t, os.WriteFile(filepath.Join(cleanupDir, "file.txt"), []byte("data"), 0644))

	jm := NewJobManager(mapsDir, func() *Pipeline { return noopPipeline() })
	go jm.Start(context.Background())
	defer jm.Stop()

	snap, err := jm.SubmitWithCleanup("/some/input", "altis", cleanupDir)
	require.NoError(t, err)
	assert.Equal(t, "altis", snap.WorldName)

	time.Sleep(500 * time.Millisecond)

	got := jm.GetJob(snap.ID)
	require.NotNil(t, got)
	assert.Equal(t, StatusDone, got.Status)

	// CleanupDir should be removed on success
	_, err = os.Stat(cleanupDir)
	assert.True(t, os.IsNotExist(err), "cleanupDir should be removed after successful job")
}

func TestJobManager_CancelJob(t *testing.T) {
	jm := NewJobManager(t.TempDir(), func() *Pipeline { return noopPipeline() })
	go jm.Start(context.Background())
	defer jm.Stop()

	// Submit a long-running job
	jm.SubmitFunc("cancel-1", "world", func(ctx context.Context, job *Job) error {
		<-ctx.Done()
		return ctx.Err()
	})

	time.Sleep(200 * time.Millisecond)

	err := jm.CancelJob("cancel-1")
	require.NoError(t, err)

	time.Sleep(500 * time.Millisecond)

	got := jm.GetJob("cancel-1")
	require.NotNil(t, got)
	assert.Equal(t, StatusCancelled, got.Status)
}

func TestJobManager_CancelJob_NotFound(t *testing.T) {
	jm := NewJobManager(t.TempDir(), func() *Pipeline { return noopPipeline() })
	err := jm.CancelJob("nonexistent")
	assert.Error(t, err)
	assert.Contains(t, err.Error(), "not found")
}

func TestJobManager_CancelJob_AlreadyDone(t *testing.T) {
	jm := NewJobManager(t.TempDir(), func() *Pipeline { return noopPipeline() })
	go jm.Start(context.Background())
	defer jm.Stop()

	snap, err := jm.SubmitFunc("done-1", "world", func(ctx context.Context, job *Job) error {
		return nil
	})
	require.NoError(t, err)

	// Wait for job to complete
	require.Eventually(t, func() bool {
		got := jm.GetJob(snap.ID)
		return got != nil && got.Status == StatusDone
	}, 2*time.Second, 50*time.Millisecond)

	// Cancelling a done job should fail
	err = jm.CancelJob(snap.ID)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "not running")
}

func TestJobManager_PipelineError(t *testing.T) {
	failPipeline := func() *Pipeline {
		return NewPipeline([]Stage{
			{Name: "fail", Run: func(ctx context.Context, job *Job) error {
				return fmt.Errorf("pipeline error")
			}},
		})
	}

	jm := NewJobManager(t.TempDir(), failPipeline)
	go jm.Start(context.Background())
	defer jm.Stop()

	snap, err := jm.Submit(t.TempDir(), "testworld")
	require.NoError(t, err)

	require.Eventually(t, func() bool {
		got := jm.GetJob(snap.ID)
		return got != nil && got.Status == StatusFailed
	}, 2*time.Second, 50*time.Millisecond)

	got := jm.GetJob(snap.ID)
	assert.Equal(t, StatusFailed, got.Status)
	assert.Contains(t, got.Error, "pipeline error")
}

func TestJobManager_OnProgressWithPipeline(t *testing.T) {
	jm := NewJobManager(t.TempDir(), func() *Pipeline { return noopPipeline() })
	go jm.Start(context.Background())
	defer jm.Stop()

	var received []Progress
	jm.OnProgress(func(p Progress) {
		received = append(received, p)
	})

	snap, err := jm.Submit(t.TempDir(), "testworld")
	require.NoError(t, err)

	require.Eventually(t, func() bool {
		got := jm.GetJob(snap.ID)
		return got != nil && got.Status == StatusDone
	}, 2*time.Second, 50*time.Millisecond)

	assert.NotEmpty(t, received, "should have received progress callbacks")
}

func TestJobManager_GetJob_NotFound(t *testing.T) {
	jm := NewJobManager(t.TempDir(), func() *Pipeline { return noopPipeline() })
	got := jm.GetJob("nonexistent")
	assert.Nil(t, got)
}

func TestJobManager_OnProgress(t *testing.T) {
	jm := NewJobManager(t.TempDir(), func() *Pipeline { return noopPipeline() })
	called := false
	jm.OnProgress(func(p Progress) { called = true })
	// OnProgress is only used when pipeline.Run is invoked, which triggers
	// the callback. We just verify it can be set without panic.
	assert.False(t, called)
}

func TestJobManager_Submit_OutputDirFails(t *testing.T) {
	// Use a file as mapsDir so checkWritable fails
	tmpFile := filepath.Join(t.TempDir(), "not-a-dir")
	require.NoError(t, os.WriteFile(tmpFile, []byte("blocker"), 0644))

	jm := NewJobManager(tmpFile, func() *Pipeline { return noopPipeline() })
	go jm.Start(context.Background())
	defer jm.Stop()

	snap, err := jm.Submit(t.TempDir(), "testworld")
	require.NoError(t, err)

	require.Eventually(t, func() bool {
		got := jm.GetJob(snap.ID)
		return got != nil && got.Status == StatusFailed
	}, 2*time.Second, 50*time.Millisecond)

	got := jm.GetJob(snap.ID)
	assert.Equal(t, StatusFailed, got.Status)
}

func TestJobManager_Submit_OutputDirBlockedByFile(t *testing.T) {
	// mapsDir is writable (checkWritable passes) but a file at the
	// worldName path blocks MkdirAll(outputDir).
	mapsDir := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(mapsDir, "testworld"), []byte("blocker"), 0644))

	jm := NewJobManager(mapsDir, func() *Pipeline { return noopPipeline() })
	go jm.Start(context.Background())
	defer jm.Stop()

	snap, err := jm.Submit(t.TempDir(), "testworld")
	require.NoError(t, err)

	require.Eventually(t, func() bool {
		got := jm.GetJob(snap.ID)
		return got != nil && got.Status == StatusFailed
	}, 2*time.Second, 50*time.Millisecond)

	got := jm.GetJob(snap.ID)
	assert.Equal(t, StatusFailed, got.Status)
}

// ─── EventHub tests ───

func TestEventHub_SubscribeUnsubscribe(t *testing.T) {
	hub := newEventHub()

	id1, ch1 := hub.subscribe()
	id2, _ := hub.subscribe()
	assert.NotEqual(t, id1, id2)

	hub.broadcast(Event{Type: "status"})

	select {
	case evt := <-ch1:
		assert.Equal(t, "status", evt.Type)
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for broadcast")
	}

	hub.unsubscribe(id1)
	// Unsubscribing again should not panic
	hub.unsubscribe(id1)
}

func TestEventHub_BroadcastToMultiple(t *testing.T) {
	hub := newEventHub()

	_, ch1 := hub.subscribe()
	_, ch2 := hub.subscribe()

	hub.broadcast(Event{Type: "progress"})

	for _, ch := range []<-chan Event{ch1, ch2} {
		select {
		case evt := <-ch:
			assert.Equal(t, "progress", evt.Type)
		case <-time.After(time.Second):
			t.Fatal("timed out")
		}
	}
}

func TestEventHub_DropOnSlowSubscriber(t *testing.T) {
	hub := newEventHub()
	_, ch := hub.subscribe()

	// Fill the channel buffer (capacity 64)
	for range 64 {
		hub.broadcast(Event{Type: "fill"})
	}

	// This should not block — event is dropped for slow subscriber
	hub.broadcast(Event{Type: "dropped"})

	// Drain and verify we got 64 events
	count := 0
	for {
		select {
		case <-ch:
			count++
		default:
			goto done
		}
	}
done:
	assert.Equal(t, 64, count)
}

func TestCheckWritable_OK(t *testing.T) {
	dir := t.TempDir()
	err := checkWritable(dir)
	assert.NoError(t, err)
}

func TestCheckWritable_NotWritable(t *testing.T) {
	// Use a file as "directory" — MkdirAll will fail
	f := filepath.Join(t.TempDir(), "not-a-dir")
	require.NoError(t, os.WriteFile(f, []byte("x"), 0644))
	err := checkWritable(f)
	assert.Error(t, err)
}

func TestCheckWritable_ReadOnlyDir(t *testing.T) {
	// MkdirAll succeeds (dir exists) but CreateTemp fails. Permission bits
	// cannot cause that on every OS, so fail the call itself.
	dir := filepath.Join(t.TempDir(), "readonly")
	require.NoError(t, os.MkdirAll(dir, 0755))
	createTemp = func(string, string) (*os.File, error) { return nil, os.ErrPermission }
	t.Cleanup(func() { createTemp = os.CreateTemp })

	err := checkWritable(dir)
	assert.ErrorIs(t, err, os.ErrPermission)
}

func TestCheckWritable_NotADirectory(t *testing.T) {
	file := filepath.Join(t.TempDir(), "file")
	require.NoError(t, os.WriteFile(file, []byte("x"), 0644))

	assert.Error(t, checkWritable(file))
}

func TestWriteErrorJSON(t *testing.T) {
	dir := t.TempDir()
	job := &Job{
		OutputDir: dir,
		Error:     "stage render: GDAL failed",
		Stage:     "render",
		StageNum:  3,
	}

	writeErrorJSON(job)

	data, err := os.ReadFile(filepath.Join(dir, "error.json"))
	require.NoError(t, err)

	var errInfo struct {
		Error    string `json:"error"`
		Stage    string `json:"stage"`
		StageNum int    `json:"stageNum"`
		Time     string `json:"timestamp"`
	}
	require.NoError(t, json.Unmarshal(data, &errInfo))
	assert.Equal(t, "stage render: GDAL failed", errInfo.Error)
	assert.Equal(t, "render", errInfo.Stage)
	assert.Equal(t, 3, errInfo.StageNum)
	assert.NotEmpty(t, errInfo.Time)
}

func TestWriteErrorJSON_NoOutputDir(t *testing.T) {
	// Should not panic when OutputDir is empty
	job := &Job{OutputDir: "", Error: "something"}
	writeErrorJSON(job) // should be a no-op
}

func TestWriteErrorJSON_WriteFailure(t *testing.T) {
	// OutputDir does not exist — WriteFile should fail and log a warning
	job := &Job{
		OutputDir: filepath.Join(t.TempDir(), "nonexistent", "deep", "path"),
		Error:     "some error",
	}
	writeErrorJSON(job) // should log warning, not panic
}

func TestJobManager_PipelineError_WritesErrorJSON(t *testing.T) {
	mapsDir := t.TempDir()
	failPipeline := func() *Pipeline {
		return NewPipeline([]Stage{
			{Name: "fail", Run: func(ctx context.Context, job *Job) error {
				return fmt.Errorf("GDAL OOM")
			}},
		})
	}

	jm := NewJobManager(mapsDir, failPipeline)
	go jm.Start(context.Background())
	defer jm.Stop()

	snap, err := jm.Submit(t.TempDir(), "testworld")
	require.NoError(t, err)

	require.Eventually(t, func() bool {
		got := jm.GetJob(snap.ID)
		return got != nil && got.Status == StatusFailed
	}, 2*time.Second, 50*time.Millisecond)

	// error.json should have been written to the output dir
	data, err := os.ReadFile(filepath.Join(mapsDir, "testworld", "error.json"))
	require.NoError(t, err)

	var errInfo struct {
		Error string `json:"error"`
	}
	require.NoError(t, json.Unmarshal(data, &errInfo))
	assert.Contains(t, errInfo.Error, "GDAL OOM")
}

func TestJobManager_StaleErrorJSON_RemoveWarning(t *testing.T) {
	mapsDir := t.TempDir()

	// Pipeline creates a directory named "error.json" in OutputDir.
	// After the pipeline succeeds, processJob tries os.Remove("error.json")
	// which fails with EISDIR (not ENOENT), hitting the warning log path.
	dirPipeline := func() *Pipeline {
		return NewPipeline([]Stage{
			{Name: "mkdir", Run: func(ctx context.Context, job *Job) error {
				dir := filepath.Join(job.OutputDir, "error.json")
				if err := os.MkdirAll(dir, 0755); err != nil {
					return err
				}
				// Put a file inside so os.Remove fails with ENOTEMPTY (not EISDIR)
				return os.WriteFile(filepath.Join(dir, "keep"), []byte("x"), 0644)
			}},
		})
	}

	jm := NewJobManager(mapsDir, dirPipeline)
	go jm.Start(context.Background())
	defer jm.Stop()

	snap, err := jm.Submit(t.TempDir(), "testworld")
	require.NoError(t, err)

	require.Eventually(t, func() bool {
		got := jm.GetJob(snap.ID)
		return got != nil && got.Status == StatusDone
	}, 2*time.Second, 50*time.Millisecond)

	// error.json directory should still exist (Remove failed, warning logged)
	fi, err := os.Stat(filepath.Join(mapsDir, "testworld", "error.json"))
	require.NoError(t, err)
	assert.True(t, fi.IsDir())
}

func TestJobManager_Subscribe(t *testing.T) {
	jm := NewJobManager(t.TempDir(), func() *Pipeline { return noopPipeline() })
	go jm.Start(context.Background())
	defer jm.Stop()

	subID, events := jm.Subscribe()
	defer jm.Unsubscribe(subID)

	// Submit a job — should receive status broadcasts
	jm.SubmitFunc("sub-1", "world", func(ctx context.Context, job *Job) error {
		return nil
	})

	// Should receive at least one status event (pending broadcast)
	select {
	case evt := <-events:
		assert.Equal(t, "status", evt.Type)
		assert.NotNil(t, evt.Job)
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for event")
	}
}

// A job cancelled while it waits never runs and publishes nothing, and its
// upload's staging is removed. A cancel that lands as the job is taken holds
// too.
func TestJobManager_CancelQueuedJob(t *testing.T) {
	maps := t.TempDir()
	var ran sync.Map
	jm := NewJobManager(maps, func() *Pipeline {
		return NewPipeline([]Stage{{Name: "record", Run: func(_ context.Context, job *Job) error {
			ran.Store(job.WorldName, true)
			return nil
		}}})
	})
	staging := t.TempDir()
	extracted := filepath.Join(staging, "extracted")
	require.NoError(t, os.MkdirAll(extracted, 0o755))
	cancelled, err := jm.SubmitWithCleanup(extracted, "cancelled", extracted)
	require.NoError(t, err)
	_, events := jm.Subscribe()

	require.NoError(t, jm.CancelJob(cancelled.ID))
	assert.Equal(t, StatusCancelled, jm.GetJob(cancelled.ID).Status)
	assert.NoDirExists(t, extracted)
	evt := <-events
	require.NotNil(t, evt.Job)
	assert.Equal(t, StatusCancelled, evt.Job.Status)
	require.Error(t, jm.CancelJob(cancelled.ID), "it is no longer queued")

	kept, err := jm.Submit(t.TempDir(), "kept")
	require.NoError(t, err)
	go jm.Start(t.Context())
	defer jm.Stop()
	require.Eventually(t, func() bool { return jm.GetJob(kept.ID).Status == StatusDone }, 5*time.Second, time.Millisecond)
	_, didRun := ran.Load("cancelled")
	assert.False(t, didRun, "a cancelled job never runs")
	assert.NoDirExists(t, filepath.Join(maps, "cancelled"), "nor publishes a map")
	assert.Equal(t, StatusCancelled, jm.GetJob(cancelled.ID).Status)

	// Taken off the queue with its context already cancelled.
	stopped, stop := context.WithCancel(t.Context())
	stop()
	called := false
	job := &Job{ID: "late", Status: StatusPending, customRun: func(context.Context, *Job) error {
		called = true
		return nil
	}}
	jm.processJob(stopped, job)
	assert.False(t, called)
	assert.Equal(t, StatusCancelled, job.Snapshot().Status)
}

func TestJobRemoveStagingReportsWhatItCannotRemove(t *testing.T) {
	var logged bytes.Buffer
	previous := log.Writer()
	log.SetOutput(&logged)
	defer log.SetOutput(previous)

	job := &Job{TempDir: "invalid\x00path"}
	job.removeStaging()
	assert.Contains(t, logged.String(), "failed to remove job directory")
}
