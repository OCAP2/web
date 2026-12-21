package server

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"strconv"
	"time"

	"github.com/OCAP2/web/internal/ingestion"
)

// errNoDataFile reports a recording file that cannot be opened, which is
// answered as not found whatever the cause.
var errNoDataFile = errors.New("recording file cannot be opened")

// errReplacedWhileRead reports a read of a recording's files that may hold
// parts of two copies.
var errReplacedWhileRead = errors.New("recording files were replaced while they were read")

// errRetiredRecording reports a request bound to a recording that is not, or
// no longer, the one stored under the requested name.
var errRetiredRecording = errors.New("no recording with this id is stored under this name")

// recordingIDQuery binds a /data request to one recording. A same-name upload
// replaces the files a URL leads to, so a URL handed out for a recording names
// its id, and ids are not reused.
const recordingIDQuery = "id"

// requestedRecording is the id a /data request is bound to, or nil. A value
// that is no id is bound to no recording.
func requestedRecording(r *http.Request) *int64 {
	query := r.URL.Query()
	if !query.Has(recordingIDQuery) {
		return nil
	}
	id, _ := strconv.ParseInt(query.Get(recordingIDQuery), 10, 64)
	return &id
}

// publication is what the database says about the files stored under a
// recording's name.
type publication struct {
	// id is the recording's, or 0 when none is stored under the name.
	id int64
	// pending reports that the files are being replaced, or that a failed
	// replacement waits to be rolled back: what is on disk is not what the
	// recording's row describes.
	pending bool
	// clean reports whether the files are marked as holding no #login
	// password.
	clean bool
}

// publication reads the state of a recording's files in one statement, so
// its parts belong together.
func (r *RepoOperation) publication(ctx context.Context, filename string) (publication, error) {
	var state publication
	paths := publicationPaths(filename)
	err := r.db.QueryRowContext(ctx, `SELECT `+overlappingUploadSwap+`,
		COALESCE((SELECT id FROM operations WHERE filename = ?4), 0),
		EXISTS (SELECT 1 FROM operations WHERE filename = ?4 AND chat_redaction_revision >= ?5)`,
		paths[0], paths[1], paths[2], filename, CurrentChatRedactionRevision).Scan(&state.pending, &state.id, &state.clean)
	return state, err
}

// settledPublication is the state of a recording's files,
// errPendingUploadSwap while they are being replaced, or errRetiredRecording
// when the request is bound to another recording.
func (h *Handler) settledPublication(r *http.Request, recording string) (publication, error) {
	var state publication
	if h.repoOperation != nil {
		var err error
		if state, err = h.repoOperation.publication(r.Context(), recording); err != nil {
			return state, err
		}
	}
	if state.pending {
		return state, errPendingUploadSwap
	}
	if id := requestedRecording(r); id != nil && (state.id == 0 || *id != state.id) {
		return state, errRetiredRecording
	}
	return state, nil
}

// openedFile is the outcome of opening a file: the file with its stat, or why
// there is none.
type openedFile struct {
	file *os.File
	info fs.FileInfo
	err  error
}

func openFile(path string) openedFile {
	var o openedFile
	if o.file, o.err = os.Open(path); o.err == nil {
		o.info, o.err = o.file.Stat()
	}
	return o
}

// isAt reports whether path still names the file that was opened through it,
// or still names none.
func (o openedFile) isAt(path string) bool {
	if errors.Is(o.err, fs.ErrNotExist) {
		_, err := os.Stat(path)
		return err != nil
	}
	return o.err != nil || stillNames(path, o.info)
}

// stillNames reports whether path names the file info was read from. info has
// to come from the open file: Windows looks one read by name up again when it
// is compared, and would find whatever has the name by then.
func stillNames(path string, info fs.FileInfo) bool {
	current, err := os.Stat(path)
	return err == nil && os.SameFile(info, current)
}

// publishedOpenAttempts bounds how often a file is opened again because its
// recording was replaced while it was opened.
const publishedOpenAttempts = 4

// publicationTestHooks.afterOpen runs once a recording's file was opened,
// before the open is confirmed.
var publicationTestHooks struct{ afterOpen func() }

// openPublished opens the file at path, which belongs to the recording, for
// delivery.
//
// A recording's files are replaced in two steps: the new ones are moved into
// place, then the row that describes them commits, and until then they can be
// withdrawn. So a file is returned only if no replacement was pending once it
// was open and the path still named it after that. All that is served from
// the handle is then of the copy the row describes, however long it takes and
// whatever happens to the path meanwhile. While a replacement is pending the
// answer is errPendingUploadSwap at once, without waiting for it: a failed
// one stays pending until the server restarts.
//
// A request bound to a recording is answered from that recording's files or
// with errRetiredRecording: the two checks around the open cover its id too.
//
// part is set for a file that can hold chat. It is opened only once the check
// of that part found no #login password, and ErrNotFound is the answer for a
// name no recording has. A file that cannot be opened is errNoDataFile.
func (h *Handler) openPublished(r *http.Request, recording, path string, part *ingestion.ChatPart) (*os.File, fs.FileInfo, error) {
	checked := part != nil && h.chatRedactor != nil
	for range publishedOpenAttempts {
		before, err := h.settledPublication(r, recording)
		if err != nil {
			return nil, nil, err
		}
		// A recording marked as clean is opened without its lock, so playing
		// one waits for nothing. Any other is opened by the check, while
		// nothing can replace what it read.
		var opened openedFile
		if !checked || before.clean {
			opened = openFile(path)
		} else if err := h.chatRedactor.Ensure(r.Context(), recording, *part, func() { opened = openFile(path) }); err != nil {
			return nil, nil, err
		}
		if hook := publicationTestHooks.afterOpen; hook != nil {
			hook()
		}

		// The state is read before the path: a file moved into place later
		// is not the one that was opened.
		after, err := h.settledPublication(r, recording)
		trusted := !checked || !before.clean || after.clean
		if err == nil && trusted && opened.isAt(path) {
			if opened.err != nil {
				opened.file.Close()
				return nil, nil, fmt.Errorf("%w: %w", errNoDataFile, opened.err)
			}
			return opened.file, opened.info, nil
		}
		opened.file.Close()
		if err != nil {
			return nil, nil, err
		}
	}
	return nil, nil, errReplacedWhileRead
}

// dataNotFound answers a request for a recording file that is not there. No
// cache may keep the answer: the file can appear with the next conversion or repair.
func dataNotFound(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	http.NotFound(w, r)
}

// dataFailed answers a request for a recording file that cannot be served.
func dataFailed(w http.ResponseWriter, message string, status int) {
	w.Header().Set("Cache-Control", "private, no-store")
	http.Error(w, message, status)
}

// dataUnavailable answers a request for a recording whose files cannot be
// served right now, or no longer.
func dataUnavailable(w http.ResponseWriter, recording string, err error) {
	if errors.Is(err, errRetiredRecording) {
		dataFailed(w, errRetiredRecording.Error()+"; it was replaced or deleted", http.StatusNotFound)
		return
	}
	slog.Error("not serving a recording file", "filename", recording, "error", err)
	w.Header().Set("Retry-After", "1")
	dataFailed(w, "recording temporarily unavailable", http.StatusServiceUnavailable)
}

// maxValidatedBytes bounds the files that get an ETag. Computing one reads
// the whole file, which a request for a few bytes of a huge one should not
// cause.
const maxValidatedBytes = 64 << 20

// contentETag returns a strong ETag for the first size bytes of f, or "" when
// they are too many or cannot be read.
func contentETag(f io.ReaderAt, size int64) string {
	if size > maxValidatedBytes {
		return ""
	}
	sum := sha256.New()
	if n, err := io.Copy(sum, io.NewSectionReader(f, 0, size)); err != nil || n != size {
		return ""
	}
	return quoteETag(sum.Sum(nil))
}

// serveDataContent serves an open recording file. Its bytes are its only
// validator: a repair or a restored backup can keep a file's size and
// modification time, so a cache that asks by date, in If-Modified-Since or
// If-Range, is sent the file.
func serveDataContent(w http.ResponseWriter, r *http.Request, name string, f *os.File, info fs.FileInfo) {
	if tag := contentETag(f, info.Size()); tag != "" {
		w.Header().Set("Etag", tag)
	}
	http.ServeContent(w, r, name, time.Time{}, f)
}

// withoutDates returns r without the conditions that compare modification
// times, for the answers the file server gives by itself.
func withoutDates(r *http.Request) *http.Request {
	r = r.Clone(r.Context())
	for _, header := range []string{"If-Modified-Since", "If-Unmodified-Since", "If-Range"} {
		r.Header.Del(header)
	}
	return r
}
