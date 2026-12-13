package server

import (
	"context"
	"database/sql"
	"errors"
	"hash/fnv"
	"log/slog"
	"path"
	"strings"
	"sync"

	"github.com/OCAP2/web/internal/ingestion"
	"github.com/OCAP2/web/internal/storage"
)

var errPendingUploadSwap = errors.New("recording files are pending upload recovery")

// CurrentChatRedactionRevision is stored on a recording once its files are
// known to hold no #login password. Bump it to check every recording again.
const CurrentChatRedactionRevision = 1

// ChatRedactor masks #login passwords in recordings stored before ingestion
// masked them. Ensure runs before a file that can hold chat is served, so no
// request ever receives one, and Backfill sweeps the rest once in the
// background. A recording is marked when every part of it is done, and not
// read again.
type ChatRedactor struct {
	repo    *RepoOperation
	dataDir string
	redact  func(dataDir, filename string, part ingestion.ChatPart) (bool, error)

	locks [64]sync.Mutex
}

// NewChatRedactor returns a redactor for the recordings in dataDir.
func NewChatRedactor(repo *RepoOperation, dataDir string) *ChatRedactor {
	return &ChatRedactor{repo: repo, dataDir: dataDir, redact: ingestion.RedactStoredChat}
}

// WithChatRedactor sets the redactor GetData runs before serving a recording.
// Without it, the handler makes its own.
func WithChatRedactor(redactor *ChatRedactor) HandlerOption {
	return func(h *Handler) {
		h.chatRedactor = redactor
	}
}

// lock returns the lock of one recording, so concurrent requests mask its
// files once and none is served while that happens. Recordings share a fixed
// set of locks, so the names requests ask for cannot grow it.
func (c *ChatRedactor) lock(filename string) *sync.Mutex {
	hash := fnv.New32a()
	hash.Write([]byte(filename))
	return &c.locks[hash.Sum32()%uint32(len(c.locks))]
}

// hold takes the lock of one recording and returns its release. A check
// holds it from reading a file to renaming its masked copy into place, so
// whatever replaces or removes the recording's files holds it too: otherwise
// that copy of the old file could land on top of the new one.
func (c *ChatRedactor) hold(filename string) func() {
	l := c.lock(filename)
	l.Lock()
	return l.Unlock
}

// holdRecording takes the lock the chat check holds on a recording's files,
// and returns its release; see ChatRedactor.hold.
func (h *Handler) holdRecording(filename string) func() {
	if h.chatRedactor == nil {
		return func() {}
	}
	return h.chatRedactor.hold(filename)
}

// Ensure masks the #login passwords in a recording's files unless it is
// marked as done, and returns nil when the given part of it is clean and can
// be served. Every part is checked, and the recording marked once all are
// clean; a part that cannot be checked keeps only itself from being served.
// A name no recording has is ErrNotFound, and nothing is read or written by
// it: on a disk that ignores case it may be another spelling of a stored
// recording, which a rewrite by that name would rename.
func (c *ChatRedactor) Ensure(ctx context.Context, filename string, part ingestion.ChatPart) error {
	failed, err := c.check(ctx, filename)
	if err != nil {
		return err
	}
	return failed[part]
}

// check masks the passwords in every part of a recording not marked as done,
// and marks it once all are clean. It returns the error of each part that is
// not.
func (c *ChatRedactor) check(ctx context.Context, filename string) ([ingestion.NumChatParts]error, error) {
	var failed [ingestion.NumChatParts]error
	// Use the same path reservation as upload publication. A failed rollback
	// keeps its journal after releasing the in-process locks, so also check the
	// journal while holding the reservation before trusting or writing a mark.
	defer c.repo.holdPublication(filename)()
	defer c.hold(filename)()
	pending, err := c.repo.uploadSwapPending(ctx, filename)
	if err != nil {
		return failed, err
	}
	if pending {
		return failed, errPendingUploadSwap
	}

	revision, found, err := c.repo.ChatRedactionRevision(ctx, filename)
	if err != nil {
		return failed, err
	}
	if !found {
		return failed, ErrNotFound
	}
	if revision >= CurrentChatRedactionRevision {
		return failed, nil
	}
	clean := true
	for part := range ingestion.NumChatParts {
		changed, err := c.redact(c.dataDir, filename, part)
		if changed {
			slog.Info("masked #login passwords in a stored recording", "filename", filename)
		}
		failed[part] = err
		clean = clean && err == nil
	}
	if !clean {
		return failed, nil
	}
	return failed, c.repo.MarkChatRedacted(ctx, filename, CurrentChatRedactionRevision)
}

// Backfill checks every recording not yet marked, oldest first. A failure is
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
		failed, err := c.check(ctx, op.Filename)
		if err = errors.Join(err, errors.Join(failed[:]...)); err != nil {
			slog.Warn("failed to mask #login passwords in a stored recording", "filename", op.Filename, "error", err)
		}
	}
}

// A chatFile is a data file that can hold chat.
type chatFile struct {
	recording string             // the recording it belongs to
	part      ingestion.ChatPart // the part of the recording it is
	checked   bool               // whether it is a file the check of its part reads, by the name it reads it by
	encoding  string             // the coding of a precompressed sidecar of the manifest
}

// chatFileAt returns what a data path is when the file can hold chat: a v1
// JSON at the top level, or a manifest.* file in a recording's directory.
// Chunks hold no chat. Of the manifest files, the check reads the manifest and
// its precompressed sidecars, and no other; and only the manifest's own
// sidecars are checked with it, as the .json.gz beside a .json is another
// part. Names are recognised as a disk may open them: in any case, and, at the
// end of a file name, with the dots and spaces Windows drops. But a file is
// checked only by the very name the check opens: where a disk tells names
// apart, another spelling is another file, which no check reads.
func chatFileAt(urlPath string) (chatFile, bool) {
	dir, base := path.Split(strings.TrimPrefix(urlPath, "/"))
	trimmed := strings.TrimRight(base, ". ")
	if dir == "" {
		for _, v1 := range []struct {
			ext  string
			part ingestion.ChatPart
		}{{".json.gz", ingestion.ChatJSONGzip}, {".json", ingestion.ChatJSON}} {
			if name, found := cutSuffixFold(trimmed, v1.ext); found && name != "" {
				return chatFile{recording: name, part: v1.part, checked: base == name+v1.ext}, true
			}
		}
		return chatFile{}, false
	}
	dir = strings.TrimSuffix(dir, "/")
	if strings.Contains(dir, "/") || len(trimmed) < len("manifest.") || !strings.EqualFold(trimmed[:len("manifest.")], "manifest.") {
		return chatFile{}, false
	}
	encoding, checked := manifestFiles[base]
	return chatFile{recording: dir, part: ingestion.ChatManifest, checked: checked, encoding: encoding}, true
}

// manifestFiles are the files of a recording's directory the check of its
// manifest reads, by the coding each holds the manifest in.
var manifestFiles = func() map[string]string {
	files := map[string]string{manifestName: ""}
	for _, encoding := range storage.PrecompressEncodings {
		files[manifestName+storage.PrecompressSuffix[encoding]] = encoding
	}
	return files
}()

// manifestName is the name of a recording's manifest in its directory.
const manifestName = "manifest.pb"

// isTemporaryFile reports whether a data file's name is one the server writes
// a file under before renaming it into place. One a crash left behind may be
// a copy of a recording from before chat was masked, which no check reads, so
// none is served.
func isTemporaryFile(name string) bool {
	name = strings.ToLower(strings.TrimRight(name, ". "))
	if rest, ok := strings.CutPrefix(name, ".stream-"); ok && isDigits(strings.TrimPrefix(rest, "json-")) {
		return true // a recording being ingested
	}
	if i := strings.LastIndex(name, ".tmp"); i > 0 && name[0] == '.' && isDigits(name[i+len(".tmp"):]) {
		return true // a file being replaced, written beside it
	}
	return strings.HasSuffix(name, ".json.gz.tmp") // an upload, before uploads were staged apart
}

// isDigits reports whether s is a run of decimal digits, as os.CreateTemp
// puts in a name.
func isDigits(s string) bool {
	return s != "" && strings.Trim(s, "0123456789") == ""
}

// cutSuffixFold is strings.CutSuffix ignoring the case of an ASCII suffix.
func cutSuffixFold(s, suffix string) (string, bool) {
	if len(s) < len(suffix) || !strings.EqualFold(s[len(s)-len(suffix):], suffix) {
		return s, false
	}
	return s[:len(s)-len(suffix)], true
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
