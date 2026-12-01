package server

import (
	"context"
	"database/sql"
	"errors"
	"log/slog"
	"path"
	"strings"
	"sync"

	"github.com/OCAP2/web/internal/ingestion"
)

// CurrentChatRedactionRevision is stored on a recording once its files are
// known to hold no #login password. Bump it to check every recording again.
const CurrentChatRedactionRevision = 1

// ChatRedactor masks #login passwords in recordings stored before ingestion
// masked them. Ensure runs before a file that can hold chat is served, so no
// request ever receives one, and Backfill sweeps the rest once in the
// background. A recording is marked when done and not read again.
type ChatRedactor struct {
	repo    *RepoOperation
	dataDir string
	redact  func(dataDir, filename string) (bool, error)

	mu    sync.Mutex
	locks map[string]*sync.Mutex
}

// NewChatRedactor returns a redactor for the recordings in dataDir.
func NewChatRedactor(repo *RepoOperation, dataDir string) *ChatRedactor {
	return &ChatRedactor{repo: repo, dataDir: dataDir, redact: ingestion.RedactStoredChat, locks: map[string]*sync.Mutex{}}
}

// WithChatRedactor sets the redactor GetData runs before serving a recording.
// Without it, the handler makes its own.
func WithChatRedactor(redactor *ChatRedactor) HandlerOption {
	return func(h *Handler) {
		h.chatRedactor = redactor
	}
}

// lock returns the lock of one recording, so concurrent requests mask its
// files once and none is served while that happens.
func (c *ChatRedactor) lock(filename string) *sync.Mutex {
	c.mu.Lock()
	defer c.mu.Unlock()
	l := c.locks[filename]
	if l == nil {
		l = &sync.Mutex{}
		c.locks[filename] = l
	}
	return l
}

// Ensure masks the #login passwords in a recording's files unless it is
// marked as done. A file without a database row is masked each time; there is
// nowhere to mark it.
func (c *ChatRedactor) Ensure(ctx context.Context, filename string) error {
	l := c.lock(filename)
	l.Lock()
	defer l.Unlock()

	revision, found, err := c.repo.ChatRedactionRevision(ctx, filename)
	if err != nil {
		return err
	}
	if revision >= CurrentChatRedactionRevision {
		return nil
	}
	changed, err := c.redact(c.dataDir, filename)
	if err != nil {
		return err
	}
	if changed {
		slog.Info("masked #login passwords in a stored recording", "filename", filename)
	}
	if !found {
		return nil
	}
	return c.repo.MarkChatRedacted(ctx, filename, CurrentChatRedactionRevision)
}

// Backfill ensures every recording not yet marked, oldest first. A failure is
// logged and retried at the next start, or when the recording is requested.
func (c *ChatRedactor) Backfill(ctx context.Context) {
	ops, err := c.repo.SelectChatRedactionBackfill(ctx)
	if err != nil {
		slog.Error("failed to select recordings to check for #login passwords", "error", err)
		return
	}
	for _, op := range ops {
		if ctx.Err() != nil {
			return
		}
		if err := c.Ensure(ctx, op.Filename); err != nil {
			slog.Warn("failed to mask #login passwords in a stored recording", "filename", op.Filename, "error", err)
		}
	}
}

// chatRecording returns the recording a data path belongs to when the file
// can hold chat: a v1 JSON at the top level, or the manifest of a recording's
// directory, with its precompressed sidecars. Chunks hold no chat.
func chatRecording(urlPath string) (string, bool) {
	dir, base := path.Split(strings.TrimPrefix(urlPath, "/"))
	if dir == "" {
		for _, ext := range []string{".json.gz", ".json"} {
			if name, ok := strings.CutSuffix(base, ext); ok && name != "" {
				return name, true
			}
		}
		return "", false
	}
	dir = strings.TrimSuffix(dir, "/")
	if !strings.Contains(dir, "/") && strings.HasPrefix(base, "manifest.") {
		return dir, true
	}
	return "", false
}

// ChatRedactionRevision returns the chat redaction revision of the recording
// stored under filename, and whether there is one.
func (r *RepoOperation) ChatRedactionRevision(ctx context.Context, filename string) (int, bool, error) {
	var revision int
	err := r.db.QueryRowContext(ctx,
		`SELECT chat_redaction_revision FROM operations WHERE filename = ? ORDER BY id DESC LIMIT 1`, filename,
	).Scan(&revision)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, false, nil
	}
	if err != nil {
		return 0, false, err
	}
	return revision, true, nil
}

// MarkChatRedacted records that a recording's files hold no #login password.
func (r *RepoOperation) MarkChatRedacted(ctx context.Context, filename string, revision int) error {
	_, err := r.db.ExecContext(ctx, `UPDATE operations SET chat_redaction_revision = ? WHERE filename = ?`, revision, filename)
	return err
}

// SelectChatRedactionBackfill returns the recordings not yet checked for
// #login passwords at the current revision, oldest first.
func (r *RepoOperation) SelectChatRedactionBackfill(ctx context.Context) ([]Operation, error) {
	rows, err := r.db.QueryContext(ctx,
		`SELECT `+operationColumns+` FROM operations WHERE chat_redaction_revision < ? ORDER BY id ASC`,
		CurrentChatRedactionRevision)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	return r.scan(ctx, rows)
}
