package maptool

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"
)

// ErrShuttingDown is returned when a job is submitted after the manager stops.
var ErrShuttingDown = errors.New("map tool is shutting down")

// Event is broadcast to all SSE subscribers.
type Event struct {
	Type     string    `json:"type"`           // "progress" | "status"
	Progress *Progress `json:"data,omitempty"` // for progress events
	Job      *JobInfo  `json:"job,omitempty"`  // for status events (done/failed/cancelled)
}

// eventHub manages SSE subscribers.
type eventHub struct {
	mu          sync.RWMutex
	subscribers map[uint64]chan Event
	nextID      uint64
}

func newEventHub() *eventHub {
	return &eventHub{
		subscribers: make(map[uint64]chan Event),
	}
}

func (h *eventHub) subscribe() (uint64, <-chan Event) {
	h.mu.Lock()
	defer h.mu.Unlock()
	id := h.nextID
	h.nextID++
	ch := make(chan Event, 64)
	h.subscribers[id] = ch
	return id, ch
}

func (h *eventHub) unsubscribe(id uint64) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if ch, ok := h.subscribers[id]; ok {
		close(ch)
		delete(h.subscribers, id)
	}
}

func (h *eventHub) broadcast(evt Event) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	for _, ch := range h.subscribers {
		select {
		case ch <- evt:
		default:
			// subscriber too slow, drop event
		}
	}
}

// JobManager manages import jobs — one active, rest queued.
// TODO: job history is in-memory only — lost on restart, grows unbounded.
// Consider capping to last N jobs or persisting to disk.
type JobManager struct {
	mapsDir     string
	newPipeline func() *Pipeline
	mu          sync.RWMutex
	jobs        map[string]*Job
	queue       chan *Job
	queueSpace  *sync.Cond
	cancel      context.CancelFunc
	stopped     bool
	onProgress  func(Progress)
	hub         *eventHub
	// ids numbers the jobs, so two submitted in one millisecond, as two
	// imports of the same world can be, have ids and staging of their own.
	ids atomic.Uint64
}

// NewJobManager creates a job manager.
func NewJobManager(mapsDir string, newPipeline func() *Pipeline) *JobManager {
	jm := &JobManager{
		mapsDir:     mapsDir,
		newPipeline: newPipeline,
		jobs:        make(map[string]*Job),
		queue:       make(chan *Job, 100),
		hub:         newEventHub(),
	}
	jm.queueSpace = sync.NewCond(&jm.mu)
	return jm
}

// OnProgress sets a callback for job progress updates (used by standalone CLI).
func (jm *JobManager) OnProgress(fn func(Progress)) {
	jm.mu.Lock()
	defer jm.mu.Unlock()
	jm.onProgress = fn
}

// Subscribe registers an SSE subscriber and returns its ID and event channel.
func (jm *JobManager) Subscribe() (uint64, <-chan Event) {
	return jm.hub.subscribe()
}

// Unsubscribe removes an SSE subscriber.
func (jm *JobManager) Unsubscribe(id uint64) {
	jm.hub.unsubscribe(id)
}

// Start begins processing queued jobs. Blocks until context is cancelled.
func (jm *JobManager) Start(ctx context.Context) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	jm.mu.Lock()
	if jm.stopped {
		jm.mu.Unlock()
		return
	}
	jm.cancel = cancel
	jm.mu.Unlock()
	defer jm.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case job := <-jm.queue:
			jm.mu.Lock()
			jm.queueSpace.Signal()
			jm.mu.Unlock()
			jm.processJob(ctx, job)
		}
	}
}

// Stop closes admission, cancels the active job and removes the staging of
// jobs that have been accepted but have not started.
func (jm *JobManager) Stop() {
	jm.mu.Lock()
	defer jm.mu.Unlock()
	if jm.stopped {
		return
	}
	jm.stopped = true
	jm.queueSpace.Broadcast()
	if jm.cancel != nil {
		jm.cancel()
	}

	// A worker may already have taken a job off the queue without starting
	// it. Check ownership under the same job lock as processJob.
	for _, job := range jm.jobs {
		job.mu.Lock()
		queued := job.Status == StatusPending && job.cancelFunc == nil
		if queued {
			job.Status = StatusCancelled
			job.Error = ErrShuttingDown.Error()
			job.removeStaging()
		}
		job.mu.Unlock()
		if queued {
			jm.broadcastStatus(job)
		}
	}
	for {
		select {
		case <-jm.queue:
		default:
			return
		}
	}
}

func (jm *JobManager) enqueue(job *Job) (JobInfo, error) {
	jm.mu.Lock()
	defer jm.mu.Unlock()
	for !jm.stopped && len(jm.queue) == cap(jm.queue) {
		jm.queueSpace.Wait()
	}
	if jm.stopped {
		return JobInfo{}, ErrShuttingDown
	}
	// Transfer staging ownership and admit the job atomically with respect
	// to Stop. The caller still owns staging while waiting for queue space.
	jm.jobs[job.ID] = job
	snap := job.Snapshot()
	jm.broadcastStatus(job)
	jm.queue <- job
	return snap, nil
}

// NewID returns a job id that no other job of this manager has: prefix, the
// time and a sequence number.
func (jm *JobManager) NewID(prefix string) string {
	return fmt.Sprintf("%s-%d-%d", prefix, time.Now().UnixMilli(), jm.ids.Add(1))
}

// Submit adds a new import job to the queue. Returns a snapshot of the job.
func (jm *JobManager) Submit(inputPath, worldName string) (JobInfo, error) {
	id := jm.NewID(worldName)
	return jm.enqueue(&Job{
		ID:        id,
		WorldName: worldName,
		InputPath: inputPath,
		OutputDir: filepath.Join(jm.mapsDir, worldName),
		TempDir:   filepath.Join(os.TempDir(), "ocap-maptool", id),
		Status:    StatusPending,
	})
}

// SubmitWithCleanup is like Submit but sets CleanupDir for safe post-job cleanup.
func (jm *JobManager) SubmitWithCleanup(inputPath, worldName, cleanupDir string) (JobInfo, error) {
	id := jm.NewID(worldName)
	return jm.enqueue(&Job{
		ID:         id,
		WorldName:  worldName,
		InputPath:  inputPath,
		OutputDir:  filepath.Join(jm.mapsDir, worldName),
		TempDir:    filepath.Join(os.TempDir(), "ocap-maptool", id),
		Status:     StatusPending,
		CleanupDir: cleanupDir,
	})
}

// SubmitFunc adds a custom job to the queue that runs fn instead of the pipeline.
func (jm *JobManager) SubmitFunc(id, worldName string, fn func(ctx context.Context, job *Job) error) (JobInfo, error) {
	return jm.enqueue(&Job{
		ID:        id,
		WorldName: worldName,
		Status:    StatusPending,
		customRun: fn,
	})
}

// GetJob returns a snapshot of a job by ID, or nil if not found.
func (jm *JobManager) GetJob(id string) *JobInfo {
	jm.mu.RLock()
	job := jm.jobs[id]
	jm.mu.RUnlock()
	if job == nil {
		return nil
	}
	snap := job.Snapshot()
	return &snap
}

// ListJobs returns snapshots of all jobs.
func (jm *JobManager) ListJobs() []JobInfo {
	jm.mu.RLock()
	defer jm.mu.RUnlock()
	result := make([]JobInfo, 0, len(jm.jobs))
	for _, j := range jm.jobs {
		result = append(result, j.Snapshot())
	}
	return result
}

// CancelJob cancels a queued or running job. A queued job never runs, and
// the staging directories of its upload are removed.
func (jm *JobManager) CancelJob(id string) error {
	jm.mu.RLock()
	job := jm.jobs[id]
	jm.mu.RUnlock()
	if job == nil {
		return fmt.Errorf("job %q not found", id)
	}

	// Deciding and marking under one lock: the job is either marked before
	// processJob takes it, or already has its cancel function.
	job.mu.Lock()
	cancelFn := job.cancelFunc
	status := job.Status
	queued := status == StatusPending && cancelFn == nil
	if queued {
		job.Status = StatusCancelled
		job.removeStaging()
	}
	job.mu.Unlock()

	if status != StatusRunning && status != StatusPending {
		return fmt.Errorf("job %q is not running (status: %s)", id, status)
	}
	if queued {
		jm.broadcastStatus(job)
		return nil
	}
	if cancelFn != nil {
		cancelFn()
	}
	return nil
}

// removeStaging removes a job's temporary and upload extraction directories.
func (j *Job) removeStaging() {
	for _, dir := range []string{j.TempDir, j.CleanupDir} {
		if dir == "" {
			continue
		}
		if err := os.RemoveAll(dir); err != nil {
			log.Printf("WARNING: failed to remove job directory %s: %v", dir, err)
		}
	}
}

func (jm *JobManager) processJob(ctx context.Context, job *Job) {
	// Create per-job context for cancellation
	jobCtx, jobCancel := context.WithCancel(ctx)
	defer jobCancel()
	job.mu.Lock()
	if job.Status == StatusCancelled { // cancelled while queued
		job.mu.Unlock()
		return
	}
	if jobCtx.Err() != nil {
		job.Status = StatusCancelled
		job.Error = ErrShuttingDown.Error()
		job.removeStaging()
		job.mu.Unlock()
		jm.broadcastStatus(job)
		return
	}
	job.cancelFunc = jobCancel
	job.mu.Unlock()

	if job.customRun != nil {
		job.Start()
		jm.broadcastStatus(job)
		// A cancel that arrived while the job was being taken still holds.
		err := jobCtx.Err()
		if err == nil {
			err = job.customRun(jobCtx, job)
		}
		if err != nil {
			if jobCtx.Err() != nil {
				job.setStatus(StatusCancelled, "")
				jm.broadcastStatus(job)
			} else {
				job.setStatus(StatusFailed, err.Error())
				jm.broadcastStatus(job)
			}
			return
		}
		job.setStatus(StatusDone, "")
		jm.broadcastStatus(job)
		return
	}

	// Writability precheck: verify the maps directory is writable before
	// creating subdirectories. Catches permission errors early with a
	// clear message (e.g. read-only Docker mounts).
	if err := checkWritable(jm.mapsDir); err != nil {
		job.setStatus(StatusFailed, fmt.Sprintf("maps directory not writable: %v", err))
		jm.broadcastStatus(job)
		return
	}

	if err := os.MkdirAll(job.OutputDir, 0755); err != nil {
		job.setStatus(StatusFailed, err.Error())
		jm.broadcastStatus(job)
		return
	}
	if err := os.MkdirAll(job.TempDir, 0755); err != nil {
		job.setStatus(StatusFailed, err.Error())
		jm.broadcastStatus(job)
		return
	}

	job.SubDirs = true
	job.Start()
	jm.broadcastStatus(job)

	pipeline := jm.newPipeline()

	// Wire progress to both the callback (standalone CLI) and broadcast hub
	jm.mu.RLock()
	onProgress := jm.onProgress
	jm.mu.RUnlock()
	pipeline.OnProgress = func(p Progress) {
		if onProgress != nil {
			onProgress(p)
		}
		jm.hub.broadcast(Event{
			Type:     "progress",
			Progress: &p,
		})
	}

	if err := pipeline.Run(jobCtx, job); err != nil {
		// Only persist error for actual failures, not cancellations.
		job.mu.RLock()
		status := job.Status
		job.mu.RUnlock()
		if status == StatusFailed {
			writeErrorJSON(job)
		}
		jm.broadcastStatus(job)
		return
	}

	// Remove any stale error.json from a previous failed run.
	if err := os.Remove(filepath.Join(job.OutputDir, "error.json")); err != nil && !os.IsNotExist(err) {
		log.Printf("WARNING: failed to remove stale error.json: %v", err)
	}

	jm.broadcastStatus(job)

	// Clean up temp directory and uploaded extraction directory on success
	os.RemoveAll(job.TempDir)
	if job.CleanupDir != "" {
		os.RemoveAll(job.CleanupDir)
	}
}

// writeErrorJSON persists pipeline failure details to the output directory
// so they survive server restarts and are visible via the map scanner.
func writeErrorJSON(job *Job) {
	if job.OutputDir == "" {
		return
	}
	job.mu.RLock()
	errInfo := struct {
		Error    string `json:"error"`
		Stage    string `json:"stage,omitempty"`
		StageNum int    `json:"stageNum,omitempty"`
		Time     string `json:"timestamp"`
	}{
		Error:    job.Error,
		Stage:    job.Stage,
		StageNum: job.StageNum,
		Time:     time.Now().UTC().Format(time.RFC3339),
	}
	job.mu.RUnlock()

	data, _ := json.MarshalIndent(errInfo, "", "  ")
	path := filepath.Join(job.OutputDir, "error.json")
	if err := os.WriteFile(path, data, 0644); err != nil {
		log.Printf("WARNING: write error.json: %v", err)
	}
}

// checkWritable verifies that a directory is writable by creating and
// immediately removing a temp file.
// createTemp creates checkWritable's probe file; tests replace it to simulate
// a directory that exists but cannot be written.
var createTemp = os.CreateTemp

func checkWritable(dir string) error {
	if err := os.MkdirAll(dir, 0755); err != nil {
		return err
	}
	f, err := createTemp(dir, ".writable-check-*")
	if err != nil {
		return err
	}
	name := f.Name()
	f.Close()
	return os.Remove(name)
}

func (jm *JobManager) broadcastStatus(job *Job) {
	snap := job.Snapshot()
	jm.hub.broadcast(Event{
		Type: "status",
		Job:  &snap,
	})
}
