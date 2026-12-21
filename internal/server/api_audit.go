package server

import (
	"context"
	"encoding/json"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"time"

	"golang.org/x/time/rate"
)

// The audit log records who called what with which arguments and how it
// ended: every agent tool that is admin-only or changes state, and every
// admin REST request that changes state. Read calls of viewers are not
// recorded.

// auditPruneEvery spaces the deletion of entries past api.auditRetention.
const auditPruneEvery = 100

// rejectedAuditsPerMinute bounds the entries refused calls may write, over all
// callers together: anyone can cause one, so a budget per caller would not
// bound how fast the database grows.
const rejectedAuditsPerMinute = 30

// auditEntry is one recorded call.
type auditEntry struct {
	ID         int64          `json:"id"`
	At         time.Time      `json:"at"`
	Subject    string         `json:"subject"`
	Role       string         `json:"role"`
	Action     string         `json:"action"`
	Arguments  map[string]any `json:"arguments"`
	Status     int            `json:"status"`
	OK         bool           `json:"ok"`
	ErrorCode  string         `json:"errorCode,omitempty"`
	DurationMs int64          `json:"durationMs"`
	ClientIP   string         `json:"clientIp,omitempty"`
}

// auditFilter selects audit entries. Text fields match a part, in any case.
type auditFilter struct {
	Subject string
	Action  string
	Failed  bool
	Limit   int
	// Before continues after the entry with this id; 0 starts at the newest.
	// Entries are added at the top, also by whoever reads the log with the
	// audit_log tool, so a count of entries to skip would repeat some.
	Before int64
}

func newRejectedAuditBudget() *rate.Limiter {
	return rate.NewLimiter(rate.Every(time.Minute/rejectedAuditsPerMinute), rejectedAuditsPerMinute)
}

// redactedArguments are argument names whose values the audit log hides. Only
// validated arguments are recorded, which are flat: strings, numbers, booleans
// and lists of strings.
var redactedArguments = []string{"password", "secret", "token"}

// redactArguments copies args with sensitive values replaced.
func redactArguments(args map[string]any) map[string]any {
	out := make(map[string]any, len(args))
	for name, value := range args {
		lower := strings.ToLower(name)
		for _, word := range redactedArguments {
			if strings.Contains(lower, word) {
				value = "[redacted]"
				break
			}
		}
		out[name] = value
	}
	return out
}

// recordAudit stores an entry. A failure is logged, not returned: the call
// it describes has already happened.
func (h *Handler) recordAudit(r *http.Request, p principal, action string, args map[string]any, status int, errorCode string, started time.Time) {
	now := h.clock()
	entry := auditEntry{
		At: now, Subject: p.subject, Role: roleName(p.role), Action: action, Arguments: redactArguments(args),
		Status: status, OK: status < 400, ErrorCode: errorCode, DurationMs: now.Sub(started).Milliseconds(),
		ClientIP: clientHost(r),
	}
	// The request may be cancelled once it is answered; the entry is kept.
	ctx := context.WithoutCancel(r.Context())
	if err := h.repoOperation.InsertAudit(ctx, entry); err != nil {
		slog.Error("record audit entry", "action", action, "subject", p.subject, "error", err)
		return
	}
	retention := h.setting.API.AuditRetention
	if h.auditWrites.Add(1)%auditPruneEvery == 0 && retention > 0 {
		h.pruneAudit(ctx, now, retention)
	}
}

func clientHost(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

// statusRecorder keeps the status an admin REST handler answered with.
type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (s *statusRecorder) WriteHeader(status int) {
	if s.status == 0 {
		s.status = status
	}
	s.ResponseWriter.WriteHeader(status)
}

func (s *statusRecorder) Write(b []byte) (int, error) {
	if s.status == 0 {
		s.status = http.StatusOK
	}
	return s.ResponseWriter.Write(b)
}

// auditAdminWrites records the admin REST requests that change state. It
// runs behind requireAdmin, so every recorded request was authorized.
func (h *Handler) auditAdminWrites(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodGet, http.MethodHead, http.MethodOptions:
			next.ServeHTTP(w, r)
			return
		}
		started := h.clock()
		// Who was authorized, taken before the handler runs: a key that
		// revokes itself no longer names anyone afterwards.
		actor := h.authorizedPrincipal(r)
		rec := &statusRecorder{ResponseWriter: w}
		next.ServeHTTP(rec, r)
		if rec.status == 0 {
			rec.status = http.StatusOK
		}
		path := strings.TrimPrefix(r.URL.Path, strings.TrimRight(h.setting.PrefixURL, "/"))
		h.recordAudit(r, actor, r.Method+" "+path, map[string]any{}, rec.status, "", started)
	})
}

// clock is the handler's time source.
func (h *Handler) clock() time.Time {
	if h.now != nil {
		return h.now()
	}
	return time.Now()
}

// InsertAudit stores an audit entry.
func (r *RepoOperation) InsertAudit(ctx context.Context, e auditEntry) error {
	args, _ := json.Marshal(e.Arguments) // decoded JSON always encodes again
	ok := 0
	if e.OK {
		ok = 1
	}
	_, err := r.db.ExecContext(ctx,
		`INSERT INTO api_audit (at, subject, role, action, arguments, status, ok, error_code, duration_ms, client_ip)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		formatTime(e.At), e.Subject, e.Role, e.Action, string(args), e.Status, ok, e.ErrorCode, e.DurationMs, e.ClientIP)
	return err
}

// ListAudit returns a page of matching entries, newest first.
func (r *RepoOperation) ListAudit(ctx context.Context, f auditFilter) (*AuditPage, error) {
	var clauses []string
	var args []any
	if f.Subject != "" {
		clauses = append(clauses, `LOWER(subject) LIKE ? ESCAPE '\'`)
		args = append(args, "%"+escapeLike(strings.ToLower(f.Subject))+"%")
	}
	if f.Action != "" {
		clauses = append(clauses, `LOWER(action) LIKE ? ESCAPE '\'`)
		args = append(args, "%"+escapeLike(strings.ToLower(f.Action))+"%")
	}
	if f.Failed {
		clauses = append(clauses, `ok = 0`)
	}
	where := ""
	if len(clauses) > 0 {
		where = " WHERE " + strings.Join(clauses, " AND ")
	}
	page := &AuditPage{Entries: []auditEntry{}}
	if err := r.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM api_audit`+where, args...).Scan(&page.Total); err != nil {
		return nil, err
	}
	if f.Before > 0 {
		clauses = append(clauses, `id < ?`)
		args = append(args, f.Before)
		where = " WHERE " + strings.Join(clauses, " AND ")
	}
	// One entry past the page tells whether another page follows.
	rows, err := r.db.QueryContext(ctx,
		`SELECT id, at, subject, role, action, arguments, status, ok, error_code, duration_ms, client_ip
		 FROM api_audit`+where+` ORDER BY id DESC LIMIT ?`, append(args, f.Limit+1)...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var e auditEntry
		var at, arguments string
		var ok int
		if err := rows.Scan(&e.ID, &at, &e.Subject, &e.Role, &e.Action, &arguments, &e.Status, &ok, &e.ErrorCode, &e.DurationMs, &e.ClientIP); err != nil {
			return nil, err
		}
		e.At, e.OK = parseTime(at), ok == 1
		_ = json.Unmarshal([]byte(arguments), &e.Arguments) // written by InsertAudit
		page.Entries = append(page.Entries, e)
	}
	if len(page.Entries) > f.Limit {
		page.Entries = page.Entries[:f.Limit]
		page.NextBeforeID = page.Entries[f.Limit-1].ID
	}
	return page, rows.Err()
}

// PruneAudit deletes the entries recorded before before.
func (r *RepoOperation) PruneAudit(ctx context.Context, before time.Time) (int64, error) {
	res, err := r.db.ExecContext(ctx, `DELETE FROM api_audit WHERE at < ?`, formatTime(before))
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

func (h *Handler) pruneAudit(ctx context.Context, now time.Time, retention time.Duration) {
	if _, err := h.repoOperation.PruneAudit(ctx, now.Add(-retention)); err != nil {
		slog.Warn("prune audit log", "error", err)
	}
}

// Idle installations must enforce retention even without another request.
// The server owns the timer, including when agent tools are disabled.
func (h *Handler) startAuditRetention() {
	retention := h.setting.API.AuditRetention
	if h.repoOperation == nil || retention <= 0 {
		return
	}
	h.pruneAudit(context.Background(), h.clock(), retention)
	if ctx := h.backgroundCtx; ctx != nil {
		go func() {
			interval := retention
			if interval > time.Hour {
				interval = time.Hour
			}
			ticker := time.NewTicker(interval)
			defer ticker.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
					h.pruneAudit(ctx, h.clock(), retention)
				}
			}
		}()
	}
}
