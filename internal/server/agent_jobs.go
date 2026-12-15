package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Job states. A job that was running when the server stopped is
// interrupted: its work ended with the process.
const (
	jobRunning     = "running"
	jobSucceeded   = "succeeded"
	jobFailed      = "failed"
	jobInterrupted = "interrupted"
)

// maxAgentJobs is how many finished jobs the database keeps; older ones are
// deleted as new ones finish.
const maxAgentJobs = 500

// agentJob is a CLI command an admin tool runs in the background, because it
// can take longer than an HTTP request may.
type agentJob struct {
	ID         string         `json:"id"`
	Kind       string         `json:"kind"`
	Status     string         `json:"status"`
	Arguments  map[string]any `json:"arguments,omitempty"`
	StartedBy  string         `json:"startedBy,omitempty"`
	StartedAt  time.Time      `json:"startedAt"`
	FinishedAt *time.Time     `json:"finishedAt,omitempty"`
	Progress   string         `json:"progress,omitempty"`
	Result     any            `json:"result,omitempty"`
	Error      string         `json:"error,omitempty"`
}

// agentJobRun is a job's work. progress replaces the job's progress line.
type agentJobRun func(ctx context.Context, progress func(string)) (any, error)

// agentJobs runs jobs and records them in the database, so their outcome
// outlives the process. Running jobs are also kept in memory, where their
// progress changes.
type agentJobs struct {
	repo *RepoOperation
	// ctx outlives the request that started a job.
	ctx context.Context
	now func() time.Time
	wg  sync.WaitGroup

	mu       sync.Mutex
	stopping bool
	running  map[string]*agentJob
	// admitted are the kinds whose job is being prepared.
	admitted map[string]bool
}

func newAgentJobs(ctx context.Context, repo *RepoOperation) *agentJobs {
	return &agentJobs{repo: repo, ctx: ctx, now: time.Now, running: map[string]*agentJob{}, admitted: map[string]bool{}}
}

// interruptStale marks the jobs a previous process left running.
func (j *agentJobs) interruptStale() {
	if j.repo == nil {
		return
	}
	n, err := j.repo.InterruptAgentJobs(j.ctx, j.now())
	if err != nil {
		slog.Error("mark interrupted agent jobs", "error", err)
		return
	}
	if n > 0 {
		slog.Warn("agent jobs were interrupted by a restart", "count", n)
	}
}

// start runs work as a new job of kind, unless one of that kind is running:
// two backfills or conversions of the same library would race each other.
func (j *agentJobs) start(kind string, args map[string]any, startedBy string, work agentJobRun) (agentJob, error) {
	release, err := j.admit(kind)
	if err != nil {
		return agentJob{}, err
	}
	defer release()
	return j.launch(kind, args, startedBy, work)
}

// admit holds the one job of kind for the caller, so that a tool changes
// nothing before it knows its job can run. The caller launches the job and
// then releases the hold.
func (j *agentJobs) admit(kind string) (release func(), err error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.stopping {
		return nil, agentErrorf(http.StatusServiceUnavailable, "unavailable", "retry after the server restarts", "the server is shutting down")
	}
	for _, job := range j.running {
		if job.Kind == kind {
			return nil, agentErrorf(http.StatusConflict, "job_running",
				fmt.Sprintf("call list_jobs with id %q to follow it", job.ID),
				"a %s job is already running", kind)
		}
	}
	if j.admitted[kind] {
		return nil, agentErrorf(http.StatusConflict, "job_running", "call list_jobs to follow it",
			"a %s job is already starting", kind)
	}
	j.admitted[kind] = true
	// An admitted request may still be recording or preparing its job.
	j.wg.Add(1)
	return func() {
		j.mu.Lock()
		defer j.mu.Unlock()
		delete(j.admitted, kind)
		j.wg.Done()
	}, nil
}

// StopAgentJobs prevents new jobs from being admitted during shutdown.
func (h *Handler) StopAgentJobs() {
	if h.agentJobs != nil {
		h.agentJobs.mu.Lock()
		h.agentJobs.stopping = true
		h.agentJobs.mu.Unlock()
	}
}

// WaitForAgentJobs waits for admitted requests and their terminal job writes.
// Call StopAgentJobs first so new requests cannot extend the wait.
func (h *Handler) WaitForAgentJobs() {
	if h.agentJobs != nil {
		h.agentJobs.wg.Wait()
	}
}

// launch records and starts a job of an admitted kind.
func (j *agentJobs) launch(kind string, args map[string]any, startedBy string, work agentJobRun) (agentJob, error) {
	return j.launchPrepared(kind, args, startedBy, nil, work)
}

// launchPrepared records a job of an admitted kind, then makes prepare, the
// change of the archive its work starts from, and only then starts the work.
// Nothing is changed for a job that could not be recorded; a prepare that
// fails finishes its recorded job as failed and returns the error.
func (j *agentJobs) launchPrepared(kind string, args map[string]any, startedBy string, prepare func() error, work agentJobRun) (agentJob, error) {
	job := &agentJob{Kind: kind, Status: jobRunning, Arguments: args, StartedBy: startedBy, StartedAt: j.now().UTC()}
	// An admitted job may finish preparing during shutdown. Keep its writes
	// independent of cancellation of the work context.
	record := context.WithoutCancel(j.ctx)
	id, err := j.repo.InsertAgentJob(record, *job)
	if err != nil {
		return agentJob{}, fmt.Errorf("record job: %w", err)
	}
	job.ID = "job-" + strconv.FormatInt(id, 10)
	if prepare != nil {
		if err := prepare(); err != nil {
			finished := j.now().UTC()
			job.Status, job.Error, job.FinishedAt = jobFailed, err.Error(), &finished
			if ferr := j.repo.FinishAgentJob(record, id, *job); ferr != nil {
				slog.Error("record agent job outcome", "job", job.ID, "error", ferr)
			}
			return agentJob{}, err
		}
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	j.running[job.ID] = job
	snapshot := *job
	j.wg.Add(1)
	go j.run(job, id, work)
	return snapshot, nil
}

func (j *agentJobs) run(job *agentJob, id int64, work agentJobRun) {
	defer j.wg.Done()
	progress := func(line string) {
		j.mu.Lock()
		job.Progress = line
		j.mu.Unlock()
	}
	result, err := work(j.ctx, progress)
	j.mu.Lock()
	finished := j.now().UTC()
	job.FinishedAt = &finished
	job.Result = result
	job.Status = jobSucceeded
	if err != nil {
		job.Status = jobFailed
		job.Error = err.Error()
		slog.Warn("agent job failed", "job", job.ID, "kind", job.Kind, "error", err)
	}
	snapshot := *job
	delete(j.running, job.ID)
	j.mu.Unlock()
	// The server may be stopping, which cancels j.ctx; the outcome is still
	// recorded.
	ctx := context.WithoutCancel(j.ctx)
	if err := j.repo.FinishAgentJob(ctx, id, snapshot); err != nil {
		slog.Error("record agent job outcome", "job", job.ID, "error", err)
	}
}

// list returns the newest jobs first, with the live progress of running ones.
func (j *agentJobs) list(ctx context.Context, limit int) ([]agentJob, error) {
	jobs, err := j.repo.ListAgentJobs(ctx, limit)
	if err != nil {
		return nil, err
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	for i, job := range jobs {
		if live := j.running[job.ID]; live != nil {
			jobs[i] = *live
		}
	}
	return jobs, nil
}

// get returns one job, live while it runs.
func (j *agentJobs) get(ctx context.Context, id string) (agentJob, bool, error) {
	j.mu.Lock()
	live := j.running[id]
	var snapshot agentJob
	if live != nil {
		snapshot = *live
	}
	j.mu.Unlock()
	if live != nil {
		return snapshot, true, nil
	}
	digits, found := strings.CutPrefix(id, "job-")
	n, err := strconv.ParseInt(digits, 10, 64)
	if !found || err != nil {
		return agentJob{}, false, nil
	}
	job, err := j.repo.GetAgentJob(ctx, n)
	if errors.Is(err, sql.ErrNoRows) {
		return agentJob{}, false, nil
	}
	return job, err == nil, err
}

func (j *agentJobs) runningCount() int {
	j.mu.Lock()
	defer j.mu.Unlock()
	return len(j.running)
}

// InsertAgentJob records a started job and returns its row id.
func (r *RepoOperation) InsertAgentJob(ctx context.Context, job agentJob) (int64, error) {
	args, _ := json.Marshal(job.Arguments) // tool arguments always encode
	res, err := r.db.ExecContext(ctx,
		`INSERT INTO agent_jobs (kind, status, arguments, started_by, started_at) VALUES (?, ?, ?, ?, ?)`,
		job.Kind, job.Status, string(args), job.StartedBy, formatTime(job.StartedAt))
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

// FinishAgentJob records a job's outcome and deletes the oldest finished
// jobs over maxAgentJobs.
func (r *RepoOperation) FinishAgentJob(ctx context.Context, id int64, job agentJob) error {
	result, err := json.Marshal(job.Result)
	if err != nil {
		result, _ = json.Marshal(map[string]string{"unencodable": err.Error()})
	}
	if _, err := r.db.ExecContext(ctx,
		`UPDATE agent_jobs SET status = ?, finished_at = ?, progress = ?, result = ?, error = ? WHERE id = ?`,
		job.Status, formatTimePtr(job.FinishedAt), job.Progress, string(result), job.Error, id); err != nil {
		return err
	}
	_, err = r.db.ExecContext(ctx,
		`DELETE FROM agent_jobs WHERE status != ? AND id NOT IN (
			SELECT id FROM agent_jobs WHERE status != ? ORDER BY id DESC LIMIT ?)`,
		jobRunning, jobRunning, maxAgentJobs)
	return err
}

// InterruptAgentJobs marks the jobs recorded as running as interrupted.
func (r *RepoOperation) InterruptAgentJobs(ctx context.Context, at time.Time) (int64, error) {
	res, err := r.db.ExecContext(ctx,
		`UPDATE agent_jobs SET status = ?, finished_at = ?, error = ? WHERE status = ?`,
		jobInterrupted, formatTime(at), "the server stopped before the job finished", jobRunning)
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

const agentJobColumns = `id, kind, status, arguments, started_by, started_at, finished_at, progress, result, error`

// ListAgentJobs returns the newest jobs first.
func (r *RepoOperation) ListAgentJobs(ctx context.Context, limit int) ([]agentJob, error) {
	rows, err := r.db.QueryContext(ctx, `SELECT `+agentJobColumns+` FROM agent_jobs ORDER BY id DESC LIMIT ?`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	jobs := []agentJob{}
	for rows.Next() {
		job, err := scanAgentJob(rows)
		if err != nil {
			return nil, err
		}
		jobs = append(jobs, job)
	}
	return jobs, rows.Err()
}

// GetAgentJob returns one job by row id.
func (r *RepoOperation) GetAgentJob(ctx context.Context, id int64) (agentJob, error) {
	return scanAgentJob(r.db.QueryRowContext(ctx, `SELECT `+agentJobColumns+` FROM agent_jobs WHERE id = ?`, id))
}

func scanAgentJob(row interface{ Scan(...any) error }) (agentJob, error) {
	var job agentJob
	var id int64
	var args, started string
	var finished, result sql.NullString
	if err := row.Scan(&id, &job.Kind, &job.Status, &args, &job.StartedBy, &started, &finished, &job.Progress, &result, &job.Error); err != nil {
		return agentJob{}, err
	}
	job.ID = "job-" + strconv.FormatInt(id, 10)
	_ = json.Unmarshal([]byte(args), &job.Arguments) // written by InsertAgentJob
	job.StartedAt = parseTime(started)
	job.FinishedAt = parseTimePtr(finished)
	if result.Valid && result.String != "null" {
		job.Result = json.RawMessage(result.String)
	}
	return job, nil
}
