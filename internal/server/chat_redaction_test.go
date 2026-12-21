package server

import (
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/OCAP2/extension/v5/pkg/core"
	"github.com/OCAP2/web/internal/ingestion"
	"github.com/OCAP2/web/internal/storage"
	pbv2 "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
	"github.com/go-fuego/fuego"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/proto"
)

const leakedPassword = "synthetic-password"

func TestChatFileAt(t *testing.T) {
	manifest := chatFile{recording: "rec", part: ingestion.ChatManifest, checked: true}
	unchecked := chatFile{recording: "rec", part: ingestion.ChatManifest}
	jsonGzip := chatFile{recording: "rec", part: ingestion.ChatJSONGzip, checked: true}
	json := chatFile{recording: "rec", part: ingestion.ChatJSON, checked: true}
	// Another spelling of a checked name is recognised, but not checked: on a
	// disk that tells names apart it is another file.
	uncheckedJSONGzip := chatFile{recording: "rec", part: ingestion.ChatJSONGzip}
	uncheckedJSON := chatFile{recording: "rec", part: ingestion.ChatJSON}
	for urlPath, want := range map[string]chatFile{
		"/rec.json.gz":             jsonGzip,
		"/rec.json":                json,
		"/rec/manifest.pb":         manifest,
		"/rec/manifest.pb.zst":     {recording: "rec", part: ingestion.ChatManifest, checked: true, encoding: storage.EncodingZstd},
		"/rec/manifest.pb.gz":      {recording: "rec", part: ingestion.ChatManifest, checked: true, encoding: storage.EncodingGzip},
		"/rec/manifest.json":       unchecked,
		"/rec/manifest.pb.bak":     unchecked,
		"/rec/manifest.pb.gz.zst":  unchecked,
		"/rec/chunks/0000.pb":      {},
		"/rec/players/1.pb":        {},
		"/a/b/manifest.pb":         {},
		"/.json":                   {},
		"/rec.pb":                  {},
		"/rec/snapshot_manifest.x": {},
		"/rec/.manifest.pb.tmp1":   {},
		"/rec.JSON.GZ":             uncheckedJSONGzip,
		"/rec.json.GZ":             uncheckedJSONGzip,
		"/Rec.Json":                {recording: "Rec", part: ingestion.ChatJSON},
		"/rec/MANIFEST.PB.ZST":     unchecked,
		"/rec/Manifest.pb":         unchecked,
		"/rec/manifes":             {},
		"/x":                       {},
		"/rec.json.gz.":            uncheckedJSONGzip,
		"/rec.json . ":             uncheckedJSON,
		"/rec./manifest.pb":        {recording: "rec.", part: ingestion.ChatManifest, checked: true},
		"/rec..json":               {recording: "rec.", part: ingestion.ChatJSON, checked: true},
		"/rec/manifest.pb. ":       unchecked,
		"/rec/manifest.pb.zst.":    unchecked,
		"/rec/manifest. ":          {},
		"/.json.":                  {},
	} {
		file, ok := chatFileAt(urlPath)
		assert.Equal(t, want, file, urlPath)
		assert.Equal(t, want != chatFile{}, ok, urlPath)
	}
}

// The names the server writes a file under before renaming it into place are
// never served, and no name a stored file has is taken for one.
func TestIsTemporaryFile(t *testing.T) {
	dir := t.TempDir()
	for _, pattern := range []string{".stream-*", ".stream-json-*", ".rec.json.gz.tmp*", ".manifest.pb.zst.tmp*", ".0001.pb.tmp*"} {
		f, err := os.CreateTemp(dir, pattern)
		require.NoError(t, err)
		require.NoError(t, f.Close())
		assert.True(t, isTemporaryFile(filepath.Base(f.Name())), "%s from %s", filepath.Base(f.Name()), pattern)
	}
	for name, want := range map[string]bool{
		"rec.json.gz.tmp":      true,
		"REC.JSON.GZ.TMP":      true,
		".STREAM-123":          true,
		".stream-123. ":        true,
		".rec.json.gz.tmp42.":  true,
		"rec.json.gz":          false,
		"rec.json":             false,
		"manifest.pb":          false,
		"manifest.pb.zst":      false,
		"0001.pb":              false,
		".stream-":             false,
		".stream-json-":        false,
		".stream-abc":          false,
		".stream-12_20260101":  false,
		".tmp123":              false,
		"rec.tmp123":           false,
		".rec.json.gz.tmp":     true,
		".manifest.pb.tmp":     false,
		".rec.json.gz.tmp1x":   false,
		".hidden.json.gz":      false,
		"rec.tmp":              false,
		"rec.json.gz.tmp.json": false,
		"":                     false,
		"/":                    false,
	} {
		assert.Equal(t, want, isTemporaryFile(name), name)
	}
}

func TestChatRedactionRepo(t *testing.T) {
	repo := newPlayersRepo(t)
	ctx := t.Context()
	first := storePlayerOp(t, repo, "first", "First", "altis", "2026-01-01")
	storePlayerOp(t, repo, "second", "Second", "altis", "2026-01-02")

	revision, found, err := repo.ChatRedactionRevision(ctx, "first")
	require.NoError(t, err)
	assert.True(t, found)
	assert.Zero(t, revision, "a stored recording starts unchecked")

	require.NoError(t, repo.MarkChatRedacted(ctx, "first", CurrentChatRedactionRevision))
	revision, _, err = repo.ChatRedactionRevision(ctx, "first")
	require.NoError(t, err)
	assert.Equal(t, CurrentChatRedactionRevision, revision)

	_, found, err = repo.ChatRedactionRevision(ctx, "orphan")
	require.NoError(t, err)
	assert.False(t, found)

	ops, err := repo.SelectChatRedactionBackfill(ctx)
	require.NoError(t, err)
	require.Len(t, ops, 1)
	assert.Equal(t, "second", ops[0].Filename)
	assert.NotEqual(t, first, ops[0].ID)

	require.NoError(t, repo.Close())
	_, _, err = repo.ChatRedactionRevision(ctx, "first")
	assert.Error(t, err)
	_, err = repo.SelectChatRedactionBackfill(ctx)
	assert.Error(t, err)
}

// recordingRedactor counts the parts of recordings it is asked to mask.
func recordingRedactor(t *testing.T, repo *RepoOperation, changed bool, err error) (*ChatRedactor, *[]string) {
	t.Helper()
	var calls []string
	c := NewChatRedactor(repo, t.TempDir())
	c.redact = func(_ string, filename string, part ingestion.ChatPart) (bool, error) {
		calls = append(calls, fmt.Sprintf("%s:%d", filename, part))
		return changed, err
	}
	return c, &calls
}

// everyPart lists the calls a check of one recording makes.
func everyPart(filename string) []string {
	var calls []string
	for part := range ingestion.NumChatParts {
		calls = append(calls, fmt.Sprintf("%s:%d", filename, part))
	}
	return calls
}

// ensure checks a part of a recording. A part is opened exactly when it may
// be served, under the lock that keeps the recording's files as checked.
func ensure(t *testing.T, c *ChatRedactor, filename string, part ingestion.ChatPart) error {
	t.Helper()
	opened := false
	err := c.Ensure(t.Context(), filename, part, func() {
		opened = true
		assert.True(t, artifactsHeld(c.repo, filename))
	})
	assert.Equal(t, err == nil, opened)
	assert.False(t, artifactsHeld(c.repo, filename))
	return err
}

// artifactsHeld reports whether somebody holds a recording's files.
func artifactsHeld(repo *RepoOperation, filename string) bool {
	l := &repo.artifactLocks[repo.artifactLocks.stripe(publicationPaths(filename)[0])]
	if l.TryLock() {
		l.Unlock()
		return false
	}
	return true
}

func TestChatRedactorEnsure(t *testing.T) {
	ctx := t.Context()

	t.Run("masks once, then trusts the mark", func(t *testing.T) {
		repo := newPlayersRepo(t)
		storePlayerOp(t, repo, "rec", "Rec", "altis", "2026-01-01")
		c, calls := recordingRedactor(t, repo, true, nil)
		require.NoError(t, ensure(t, c, "rec", ingestion.ChatManifest))
		require.NoError(t, ensure(t, c, "rec", ingestion.ChatJSONGzip))
		assert.Equal(t, everyPart("rec"), *calls, "every part is checked once")
	})

	t.Run("a part that cannot be checked keeps only itself from being served", func(t *testing.T) {
		repo := newPlayersRepo(t)
		storePlayerOp(t, repo, "rec", "Rec", "altis", "2026-01-01")
		c, calls := recordingRedactor(t, repo, false, nil)
		c.redact = func(_ string, filename string, part ingestion.ChatPart) (bool, error) {
			*calls = append(*calls, fmt.Sprintf("%s:%d", filename, part))
			if part == ingestion.ChatJSONGzip {
				return false, errors.New("truncated copy")
			}
			return part == ingestion.ChatManifest, nil
		}
		assert.NoError(t, ensure(t, c, "rec", ingestion.ChatManifest))
		assert.NoError(t, ensure(t, c, "rec", ingestion.ChatJSON))
		assert.ErrorContains(t, ensure(t, c, "rec", ingestion.ChatJSONGzip), "truncated copy")
		assert.Len(t, *calls, 3*int(ingestion.NumChatParts), "a recording not marked is checked again")
		revision, _, err := repo.ChatRedactionRevision(ctx, "rec")
		require.NoError(t, err)
		assert.Zero(t, revision, "it is not marked while a part is not clean")
	})

	t.Run("a name no recording has is neither read nor written", func(t *testing.T) {
		repo := newPlayersRepo(t)
		storePlayerOp(t, repo, "rec", "Rec", "altis", "2026-01-01")
		c, calls := recordingRedactor(t, repo, false, nil)
		assert.ErrorIs(t, ensure(t, c, "orphan", ingestion.ChatManifest), ErrNotFound)
		assert.ErrorIs(t, ensure(t, c, "REC", ingestion.ChatJSON), ErrNotFound, "another spelling of a recording is none")
		assert.Empty(t, *calls)
	})

	t.Run("recordings share a fixed set of locks", func(t *testing.T) {
		var locks pathLocks
		assert.Equal(t, locks.stripe("rec"), locks.stripe("rec"))
		seen := map[int]bool{}
		for i := range 1000 {
			seen[locks.stripe(fmt.Sprintf("name-%d", i))] = true
		}
		assert.LessOrEqual(t, len(seen), len(locks))
	})

	t.Run("a failed mask is not marked", func(t *testing.T) {
		repo := newPlayersRepo(t)
		storePlayerOp(t, repo, "rec", "Rec", "altis", "2026-01-01")
		c, _ := recordingRedactor(t, repo, false, errors.New("disk failed"))
		assert.ErrorContains(t, ensure(t, c, "rec", ingestion.ChatManifest), "disk failed")
		revision, _, err := repo.ChatRedactionRevision(ctx, "rec")
		require.NoError(t, err)
		assert.Zero(t, revision)
	})

	t.Run("the database cannot be read", func(t *testing.T) {
		repo := newPlayersRepo(t)
		c, calls := recordingRedactor(t, repo, false, nil)
		require.NoError(t, repo.Close())
		assert.Error(t, ensure(t, c, "rec", ingestion.ChatManifest))
		assert.Empty(t, *calls, "nothing is masked or served on a guess")
	})
}

func TestChatRedactorBackfill(t *testing.T) {
	t.Run("checks every unmarked recording and goes on after a failure", func(t *testing.T) {
		repo := newPlayersRepo(t)
		storePlayerOp(t, repo, "first", "First", "altis", "2026-01-01")
		storePlayerOp(t, repo, "second", "Second", "altis", "2026-01-02")
		c, calls := recordingRedactor(t, repo, false, nil)
		c.redact = func(_ string, filename string, part ingestion.ChatPart) (bool, error) {
			*calls = append(*calls, fmt.Sprintf("%s:%d", filename, part))
			if filename == "first" && part == ingestion.ChatJSON {
				return false, errors.New("unreadable")
			}
			return false, nil
		}
		c.Backfill(t.Context())
		assert.Equal(t, append(everyPart("first"), everyPart("second")...), *calls)
		ops, err := repo.SelectChatRedactionBackfill(t.Context())
		require.NoError(t, err)
		require.Len(t, ops, 1, "the failed one is left for the next start")
		assert.Equal(t, "first", ops[0].Filename)
	})

	t.Run("cancelled stops before the next recording", func(t *testing.T) {
		repo := newPlayersRepo(t)
		storePlayerOp(t, repo, "first", "First", "altis", "2026-01-01")
		storePlayerOp(t, repo, "second", "Second", "altis", "2026-01-02")
		ctx, cancel := context.WithCancel(t.Context())
		c, calls := recordingRedactor(t, repo, false, nil)
		c.redact = func(_ string, filename string, part ingestion.ChatPart) (bool, error) {
			*calls = append(*calls, fmt.Sprintf("%s:%d", filename, part))
			cancel()
			return false, nil
		}
		c.Backfill(ctx)
		assert.Equal(t, everyPart("first"), *calls)
	})

	t.Run("select failure", func(t *testing.T) {
		repo := newPlayersRepo(t)
		c, calls := recordingRedactor(t, repo, false, nil)
		require.NoError(t, repo.Close())
		c.Backfill(t.Context())
		assert.Empty(t, *calls)
	})
}

func TestChatRedactorDoesNotCertifyWhenRevisionLookupFails(t *testing.T) {
	s := newRedactionServer(t)
	_, err := s.repo.db.ExecContext(t.Context(), `ALTER TABLE operations RENAME TO operations_unavailable`)
	require.NoError(t, err)
	_, err = s.redactor.check(t.Context(), "missing")
	assert.ErrorContains(t, err, "no such table: operations")
}

// leakyManifest is a native v2 manifest saved before ingestion masked chat,
// big enough to carry precompressed sidecars.
func leakyManifest() *pbv2.Manifest {
	manifest := &pbv2.Manifest{Version: 2, FrameCount: 10, Events: []*pbv2.Event{
		{FrameNum: 2, Event: &pbv2.Event_Chat{Chat: &pbv2.ChatEvent{Message: "#login " + leakedPassword, FromName: "Nosey", Channel: "Global"}}},
	}}
	for i := range 200 {
		manifest.Soldiers = append(manifest.Soldiers, &pbv2.SoldierDef{Id: uint32(i), Name: "Rifleman"})
	}
	return manifest
}

// leakyJSON is a v1 recording whose chat holds a #login password.
const leakyJSON = `{"worldName":"altis","events":[[2,"chat","#login ` + leakedPassword + `","Nosey","Global"]]}`

func gzipBytes(t *testing.T, content string) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	_, err := gz.Write([]byte(content))
	require.NoError(t, err)
	require.NoError(t, gz.Close())
	return buf.Bytes()
}

// storeLeakyRecording lays out a native v2 recording saved before ingestion
// masked chat: a manifest with precompressed sidecars and its v1 copy, both
// holding a #login password.
func storeLeakyRecording(t *testing.T, dataDir, filename string) {
	t.Helper()
	data, err := proto.Marshal(leakyManifest())
	require.NoError(t, err)
	require.NoError(t, os.MkdirAll(filepath.Join(dataDir, filename), 0o755))
	require.NoError(t, storage.WriteArtifact(filepath.Join(dataDir, filename, "manifest.pb"), data))
	require.NoError(t, os.WriteFile(filepath.Join(dataDir, filename+".json.gz"), gzipBytes(t, leakyJSON), 0o644))
}

// redactionServer is the registered mux under a non-root prefix, with the
// chat redactor GetData runs and a viewer's token.
type redactionServer struct {
	dataDir  string
	repo     *RepoOperation
	redactor *ChatRedactor
	srv      *fuego.Server
	viewer   string
}

const redactionSecret = "synthetic-test-secret"

func newRedactionServer(t *testing.T) *redactionServer {
	t.Helper()
	return newRedactionServerAt(t, t.TempDir())
}

func newRedactionServerAt(t *testing.T, dir string) *redactionServer {
	t.Helper()
	return newRecordingServer(t, dir, "password")
}

func newRecordingServer(t *testing.T, dir, authMode string) *redactionServer {
	t.Helper()
	dataDir := filepath.Join(dir, "data")
	require.NoError(t, os.MkdirAll(dataDir, 0o755))
	repo, err := NewRepoOperationWithDataDir(filepath.Join(dir, "operations.db"), dataDir)
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, repo.Close()) })

	for _, sub := range []string{"markers", "ammo"} {
		require.NoError(t, os.MkdirAll(filepath.Join(dir, sub), 0o755))
	}
	repoMarker, err := NewRepoMarker(filepath.Join(dir, "markers"))
	require.NoError(t, err)
	repoAmmo, err := NewRepoAmmo(filepath.Join(dir, "ammo"))
	require.NoError(t, err)
	setting := Setting{
		PrefixURL: "/ocap", Secret: redactionSecret, Data: dataDir,
		Auth: Auth{Mode: authMode, SessionTTL: time.Hour, SessionSecret: testSessionSecret},
	}
	redactor := NewChatRedactor(repo, dataDir)
	srv := fuego.NewServer(fuego.WithoutStartupMessages(), fuego.WithoutAutoGroupTags(), fuego.WithSecurity(OpenAPISecuritySchemes))
	NewHandler(srv, repo, repoMarker, repoAmmo, setting, WithChatRedactor(redactor))
	viewer, err := NewJWTManager(setting.Auth.SessionSecret, setting.Auth.SessionTTL).Create("synthetic-viewer", WithRole("viewer"))
	require.NoError(t, err)
	return &redactionServer{dataDir: dataDir, repo: repo, redactor: redactor, srv: srv, viewer: viewer}
}

func (s *redactionServer) get(path, encoding string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodGet, path, nil)
	req.Header.Set("Authorization", "Bearer "+s.viewer)
	if encoding != "" {
		req.Header.Set("Accept-Encoding", encoding)
	}
	rec := httptest.NewRecorder()
	s.srv.Mux.ServeHTTP(rec, req)
	return rec
}

// upload posts a recording the way the addon does.
func (s *redactionServer) upload(t *testing.T, filename string, content []byte) *httptest.ResponseRecorder {
	t.Helper()
	return s.serve(s.uploadRequest(t, filename, content))
}

// uploadRequest is the request the addon uploads a recording with.
func (s *redactionServer) uploadRequest(t *testing.T, filename string, content []byte) *http.Request {
	t.Helper()
	body := new(bytes.Buffer)
	form := multipart.NewWriter(body)
	for field, value := range map[string]string{
		"secret": redactionSecret, "filename": filename + ".json", "worldName": "altis",
		"missionName": "Synthetic upload", "missionDuration": "60",
	} {
		require.NoError(t, form.WriteField(field, value))
	}
	part, err := form.CreateFormFile("file", filename+".json")
	require.NoError(t, err)
	_, err = part.Write(content)
	require.NoError(t, err)
	require.NoError(t, form.Close())
	req := httptest.NewRequest(http.MethodPost, "/ocap/api/v1/operations/add", body)
	req.Header.Set("Content-Type", form.FormDataContentType())
	return req
}

func (s *redactionServer) serve(req *http.Request) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	s.srv.Mux.ServeHTTP(rec, req)
	return rec
}

// leaks reports whether a response carries the password, however its body is
// compressed.
func leaks(t *testing.T, rec *httptest.ResponseRecorder) bool {
	t.Helper()
	body := responseBody(t, rec)
	switch {
	case bytes.HasPrefix(body, []byte{0x1f, 0x8b}):
		body = decodeGzip(t, body)
	case bytes.HasPrefix(body, []byte{0x28, 0xb5, 0x2f, 0xfd}):
		body = decodeZstd(t, body)
	}
	return bytes.Contains(body, []byte(leakedPassword))
}

// body returns a response's payload, decoded from its content coding.
func responseBody(t *testing.T, rec *httptest.ResponseRecorder) []byte {
	t.Helper()
	switch rec.Header().Get("Content-Encoding") {
	case "gzip":
		return decodeGzip(t, rec.Body.Bytes())
	case "zstd":
		return decodeZstd(t, rec.Body.Bytes())
	}
	return rec.Body.Bytes()
}

func manifestChat(t *testing.T, data []byte) string {
	t.Helper()
	var m pbv2.Manifest
	require.NoError(t, proto.Unmarshal(data, &m))
	return m.Events[0].GetChat().Message
}

// A recording stored before masking never reaches a client with its password,
// in any of the files and encodings that carry its chat.
func TestStoredPasswordsNeverLeaveTheServer(t *testing.T) {
	s := newRedactionServer(t)
	storeLeakyRecording(t, s.dataDir, "leaky")
	require.NoError(t, os.MkdirAll(filepath.Join(s.dataDir, "broken"), 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(s.dataDir, "broken", "manifest.pb"), []byte{0x08, 0x02, 0xff}, 0o644))
	storePlayerOp(t, s.repo, "leaky", "Leaky", "altis", "2026-01-01")

	rec := s.get("/ocap/data/leaky.json.gz", "")
	require.Equal(t, http.StatusOK, rec.Code)
	copyJSON := string(responseBody(t, rec))
	assert.NotContains(t, copyJSON, leakedPassword, "the stored v1 copy is served masked")
	assert.Contains(t, copyJSON, `"#login ********"`)

	for _, encoding := range []string{"", "gzip", "zstd"} {
		rec = s.get("/ocap/data/leaky/manifest.pb", encoding)
		require.Equal(t, http.StatusOK, rec.Code, encoding)
		assert.Equal(t, "#login ********", manifestChat(t, responseBody(t, rec)), "manifest with Accept-Encoding %q", encoding)
	}
	rec = s.get("/ocap/data/leaky/manifest.pb.zst", "")
	require.Equal(t, http.StatusOK, rec.Code)
	assert.Equal(t, "#login ********", manifestChat(t, decodeZstd(t, rec.Body.Bytes())), "a sidecar asked for by name")

	revision, _, err := s.repo.ChatRedactionRevision(t.Context(), "leaky")
	require.NoError(t, err)
	assert.Equal(t, CurrentChatRedactionRevision, revision)

	storePlayerOp(t, s.repo, "broken", "Broken", "altis", "2026-01-01")
	assert.Equal(t, http.StatusServiceUnavailable, s.get("/ocap/data/broken/manifest.pb", "").Code,
		"a recording that cannot be checked is not served")

	t.Run("files of no recording", func(t *testing.T) {
		storeLeakyRecording(t, s.dataDir, "orphan")
		before, err := os.ReadFile(filepath.Join(s.dataDir, "orphan.json.gz"))
		require.NoError(t, err)
		for _, name := range []string{"orphan.json.gz", "orphan/manifest.pb", "orphan/manifest.pb.zst"} {
			rec := s.get("/ocap/data/"+name, "")
			assert.Equal(t, http.StatusNotFound, rec.Code, name)
			assert.False(t, leaks(t, rec), name)
		}
		after, err := os.ReadFile(filepath.Join(s.dataDir, "orphan.json.gz"))
		require.NoError(t, err)
		assert.Equal(t, before, after, "a request never writes by a name no recording has")
	})

	t.Run("a command spelled with JSON escapes", func(t *testing.T) {
		escaped := `{"events":[[2,"chat","#\u006c\u006f\u0067\u0069\u006e ` + leakedPassword + `","Nosey","Global"]]}`
		require.NoError(t, os.WriteFile(filepath.Join(s.dataDir, "escaped.json.gz"), gzipBytes(t, escaped), 0o644))
		storePlayerOp(t, s.repo, "escaped", "Escaped", "altis", "2026-01-02")
		rec := s.get("/ocap/data/escaped.json.gz", "")
		require.Equal(t, http.StatusOK, rec.Code)
		body := string(responseBody(t, rec))
		assert.NotContains(t, body, leakedPassword)
		assert.Contains(t, body, `"#login ********"`)
	})

	t.Run("both names of a v1 JSON", func(t *testing.T) {
		require.NoError(t, os.WriteFile(filepath.Join(s.dataDir, "both.json.gz"), gzipBytes(t, leakyJSON), 0o644))
		require.NoError(t, os.WriteFile(filepath.Join(s.dataDir, "both.json"), []byte(leakyJSON), 0o644))
		storePlayerOp(t, s.repo, "both", "Both", "altis", "2026-01-03")
		for _, name := range []string{"both.json.gz", "both.json"} {
			rec := s.get("/ocap/data/"+name, "")
			require.Equal(t, http.StatusOK, rec.Code, name)
			assert.NotContains(t, string(responseBody(t, rec)), leakedPassword, name)
		}
	})
}

// A check that failed after masking the manifest but before its sidecars
// leaves the recording unmarked; the next request finds the stale sidecar and
// writes it again, and no request ever receives it.
func TestStaleSidecarAfterAFailedMaskIsNotServed(t *testing.T) {
	s := newRedactionServer(t)
	storeLeakyRecording(t, s.dataDir, "half")
	storePlayerOp(t, s.repo, "half", "Half", "altis", "2026-01-01")

	failed := false
	s.redactor.redact = func(dataDir, filename string, part ingestion.ChatPart) (bool, error) {
		if failed || part != ingestion.ChatManifest {
			return ingestion.RedactStoredChat(dataDir, filename, part)
		}
		failed = true
		masked := leakyManifest()
		masked.Events[0].GetChat().Message = "#login ********"
		data, err := proto.Marshal(masked)
		require.NoError(t, err)
		require.NoError(t, os.WriteFile(filepath.Join(dataDir, filename, "manifest.pb"), data, 0o644))
		return false, errors.New("disk full before the sidecars")
	}

	assert.Equal(t, http.StatusServiceUnavailable, s.get("/ocap/data/half/manifest.pb.zst", "").Code)
	leftover, err := os.ReadFile(filepath.Join(s.dataDir, "half", "manifest.pb.zst"))
	require.NoError(t, err)
	require.Contains(t, string(decodeZstd(t, leftover)), leakedPassword, "the failure left a stale sidecar")

	for _, path := range []string{"/ocap/data/half/manifest.pb.zst", "/ocap/data/half/manifest.pb.gz"} {
		rec := s.get(path, "")
		require.Equal(t, http.StatusOK, rec.Code, path)
		data := rec.Body.Bytes()
		if path[len(path)-3:] == "zst" {
			data = decodeZstd(t, data)
		} else {
			data = decodeGzip(t, data)
		}
		assert.Equal(t, "#login ********", manifestChat(t, data), path)
	}
}

// truncatedLeakyGzip is a v1 copy cut off part way, as an interrupted copy or
// a full disk leaves one: its password can still be read from it, but it
// cannot be read through, so it cannot be checked.
func truncatedLeakyGzip(t *testing.T) []byte {
	t.Helper()
	full := gzipBytes(t, `{"worldName":"altis","events":[[2,"chat","#login `+leakedPassword+`","Nosey","Global"]`+
		strings.Repeat(`,[3,"chat","moving up","Nosey","Side"]`, 5000)+`]}`)
	cut := full[:len(full)/2]
	zr, err := gzip.NewReader(bytes.NewReader(cut))
	require.NoError(t, err)
	prefix, err := io.ReadAll(zr)
	require.Error(t, err, "the copy cannot be read through")
	require.Contains(t, string(prefix), leakedPassword, "but its password can be read")
	return cut
}

// damagedLeakyManifest is a native manifest whose last field was cut off part
// way: its password can still be read from it, but it does not decode.
func damagedLeakyManifest(t *testing.T) []byte {
	t.Helper()
	data, err := proto.Marshal(leakyManifest())
	require.NoError(t, err)
	damaged := append(data, 0x7a, 0x64, 0x00, 0x00) // field 15: 100 bytes, of which 2 are there
	require.Contains(t, string(damaged), leakedPassword)
	require.Error(t, proto.Unmarshal(damaged, &pbv2.Manifest{}))
	return damaged
}

// requireUnmarked checks a recording is still to be checked again.
func requireUnmarked(t *testing.T, s *redactionServer, filename string) {
	t.Helper()
	revision, found, err := s.repo.ChatRedactionRevision(t.Context(), filename)
	require.NoError(t, err)
	require.True(t, found)
	assert.Zero(t, revision, "a recording with a part that is not clean is not marked")
}

var everyEncoding = []string{"", "gzip", "zstd", "gzip, zstd"}

// A part of a recording that cannot be checked is not served, and does not
// keep the others from being served: a damaged legacy copy leaves the native
// recording playable, a damaged native manifest leaves the legacy copy
// playable, and the .json and .json.gz names of a v1 JSON stand apart.
func TestADamagedPartKeepsOnlyItselfFromBeingServed(t *testing.T) {
	t.Run("a damaged legacy copy beside a native recording", func(t *testing.T) {
		s := newRedactionServer(t)
		storeLeakyRecording(t, s.dataDir, "native")
		require.NoError(t, os.WriteFile(filepath.Join(s.dataDir, "native.json.gz"), truncatedLeakyGzip(t), 0o644))
		storePlayerOp(t, s.repo, "native", "Native", "altis", "2026-01-01")

		for _, encoding := range everyEncoding {
			rec := s.get("/ocap/data/native.json.gz", encoding)
			assert.Equal(t, http.StatusServiceUnavailable, rec.Code, encoding)
			assert.NotContains(t, rec.Body.String(), leakedPassword, encoding)

			rec = s.get("/ocap/data/native/manifest.pb", encoding)
			require.Equal(t, http.StatusOK, rec.Code, encoding)
			assert.Equal(t, "#login ********", manifestChat(t, responseBody(t, rec)), encoding)
		}
		rec := s.get("/ocap/data/native/manifest.pb.zst", "")
		require.Equal(t, http.StatusOK, rec.Code)
		assert.Equal(t, "#login ********", manifestChat(t, decodeZstd(t, rec.Body.Bytes())), "a sidecar asked for by name")
		requireUnmarked(t, s, "native")
	})

	t.Run("a damaged native manifest beside a legacy copy", func(t *testing.T) {
		s := newRedactionServer(t)
		storeLeakyRecording(t, s.dataDir, "legacy")
		require.NoError(t, os.WriteFile(filepath.Join(s.dataDir, "legacy", "manifest.pb"), damagedLeakyManifest(t), 0o644))
		storePlayerOp(t, s.repo, "legacy", "Legacy", "altis", "2026-01-01")

		for _, encoding := range everyEncoding {
			for _, name := range []string{"legacy/manifest.pb", "legacy/manifest.pb.gz", "legacy/manifest.pb.zst"} {
				rec := s.get("/ocap/data/"+name, encoding)
				assert.Equal(t, http.StatusServiceUnavailable, rec.Code, "%s with Accept-Encoding %q", name, encoding)
				assert.NotContains(t, rec.Body.String(), leakedPassword, name)
			}

			rec := s.get("/ocap/data/legacy.json.gz", encoding)
			require.Equal(t, http.StatusOK, rec.Code, encoding)
			body := string(responseBody(t, rec))
			assert.NotContains(t, body, leakedPassword, encoding)
			assert.Contains(t, body, `"#login ********"`, encoding)
		}
		requireUnmarked(t, s, "legacy")
	})

	t.Run("the two names of a v1 JSON", func(t *testing.T) {
		s := newRedactionServer(t)
		require.NoError(t, os.WriteFile(filepath.Join(s.dataDir, "both.json"), []byte(leakyJSON), 0o644))
		gzipped := filepath.Join(s.dataDir, "both.json.gz")
		require.NoError(t, os.WriteFile(gzipped, truncatedLeakyGzip(t), 0o644))
		// Newer than the .json, even once that is rewritten, as a sidecar of it
		// would have to be.
		later := time.Now().Add(time.Hour)
		require.NoError(t, os.Chtimes(gzipped, later, later))
		storePlayerOp(t, s.repo, "both", "Both", "altis", "2026-01-01")

		for _, encoding := range everyEncoding {
			rec := s.get("/ocap/data/both.json.gz", encoding)
			assert.Equal(t, http.StatusServiceUnavailable, rec.Code, encoding)
			assert.NotContains(t, rec.Body.String(), leakedPassword, encoding)

			rec = s.get("/ocap/data/both.json", encoding)
			require.Equal(t, http.StatusOK, rec.Code, encoding)
			assert.Empty(t, rec.Header().Get("Content-Encoding"), "the .json.gz is not served in place of the .json")
			assert.NotContains(t, rec.Body.String(), leakedPassword, encoding)
			assert.Contains(t, rec.Body.String(), `"#login ********"`, encoding)
		}
		requireUnmarked(t, s, "both")
	})

	// What the player falls back to when neither of the others loads.
	t.Run("a plain .json beside a damaged manifest and .json.gz", func(t *testing.T) {
		s := newRedactionServer(t)
		storeLeakyRecording(t, s.dataDir, "plain")
		require.NoError(t, os.WriteFile(filepath.Join(s.dataDir, "plain", "manifest.pb"), damagedLeakyManifest(t), 0o644))
		gzipped := filepath.Join(s.dataDir, "plain.json.gz")
		require.NoError(t, os.WriteFile(gzipped, truncatedLeakyGzip(t), 0o644))
		later := time.Now().Add(time.Hour)
		require.NoError(t, os.Chtimes(gzipped, later, later))
		require.NoError(t, os.WriteFile(filepath.Join(s.dataDir, "plain.json"), []byte(leakyJSON), 0o644))
		storePlayerOp(t, s.repo, "plain", "Plain", "altis", "2026-01-01")

		for _, encoding := range everyEncoding {
			for _, name := range []string{"plain/manifest.pb", "plain.json.gz"} {
				rec := s.get("/ocap/data/"+name, encoding)
				assert.Equal(t, http.StatusServiceUnavailable, rec.Code, "%s with Accept-Encoding %q", name, encoding)
				assert.NotContains(t, rec.Body.String(), leakedPassword, name)
			}

			rec := s.get("/ocap/data/plain.json", encoding)
			require.Equal(t, http.StatusOK, rec.Code, encoding)
			assert.Empty(t, rec.Header().Get("Content-Encoding"), encoding)
			assert.NotContains(t, rec.Body.String(), leakedPassword, encoding)
			assert.Contains(t, rec.Body.String(), `"#login ********"`, encoding)
		}
		anonymous := s.serve(httptest.NewRequest(http.MethodGet, "/ocap/data/plain.json", nil))
		assert.Equal(t, http.StatusUnauthorized, anonymous.Code, "the plain .json is a viewer route too")
		requireUnmarked(t, s, "plain")
	})
}

// A precompressed manifest left without its manifest, as a partial restore
// can leave one, holds chat nothing can check it against: it is served neither
// by name nor as a coding of the manifest, and is left on disk, while the
// recording's legacy copy is still served.
func TestSidecarWithoutItsManifestIsNotServed(t *testing.T) {
	for _, encoding := range storage.PrecompressEncodings {
		t.Run(encoding, func(t *testing.T) {
			s := newRedactionServer(t)
			storeLeakyRecording(t, s.dataDir, "restored")
			manifest := filepath.Join(s.dataDir, "restored", "manifest.pb")
			sidecar := manifest + storage.PrecompressSuffix[encoding]
			for _, other := range storage.PrecompressEncodings {
				if other != encoding {
					require.NoError(t, os.Remove(manifest+storage.PrecompressSuffix[other]))
				}
			}
			require.NoError(t, os.Remove(manifest))
			storePlayerOp(t, s.repo, "restored", "Restored", "altis", "2026-01-01")

			for _, accept := range []string{"", encoding} {
				for _, name := range []string{"restored/manifest.pb" + storage.PrecompressSuffix[encoding], "restored/manifest.pb"} {
					rec := s.get("/ocap/data/"+name, accept)
					assert.Equal(t, http.StatusServiceUnavailable, rec.Code, "%s with Accept-Encoding %q", name, accept)
					assert.False(t, leaks(t, rec), name)
				}
			}
			rec := s.get("/ocap/data/restored.json.gz", "")
			require.Equal(t, http.StatusOK, rec.Code, "the legacy copy is checked on its own")
			assert.False(t, leaks(t, rec))
			assert.FileExists(t, sidecar, "nothing is deleted on a guess")
			requireUnmarked(t, s, "restored")
		})
	}
}

// Copies of a recording's chat that no check reads are not served: a
// manifest.* file other than the manifest and its sidecars, and a file under
// the temporary name it was written under, which a crash from before chat was
// masked may have left with a password in it.
func TestCopiesNoCheckReadsAreNotServed(t *testing.T) {
	s := newRedactionServer(t)
	storeLeakyRecording(t, s.dataDir, "leaky")
	storePlayerOp(t, s.repo, "leaky", "Leaky", "altis", "2026-01-01")
	recDir := filepath.Join(s.dataDir, "leaky")
	manifestData, err := proto.Marshal(leakyManifest())
	require.NoError(t, err)
	zstdManifest, err := os.ReadFile(filepath.Join(recDir, "manifest.pb.zst"))
	require.NoError(t, err)
	jsonGzip := gzipBytes(t, leakyJSON)

	// Newer than anything the check writes, as a sidecar would have to be.
	later := time.Now().Add(time.Hour)
	var names []string
	plant := func(path string, data []byte) {
		require.NoError(t, os.WriteFile(path, data, 0o644))
		require.NoError(t, os.Chtimes(path, later, later))
		rel, err := filepath.Rel(s.dataDir, path)
		require.NoError(t, err)
		names = append(names, filepath.ToSlash(rel))
	}
	// Each under the name its writer gives it.
	for _, temp := range []struct {
		dir, pattern string
		data         []byte
	}{
		{s.dataDir, ".stream-json-*", jsonGzip},         // ingestion's v1 copy
		{recDir, ".stream-*", manifestData},             // ingestion's manifest
		{s.dataDir, ".leaky.json.gz.tmp*", jsonGzip},    // a masked JSON
		{recDir, ".manifest.pb.zst.tmp*", zstdManifest}, // a sidecar
	} {
		f, err := os.CreateTemp(temp.dir, temp.pattern)
		require.NoError(t, err)
		require.NoError(t, f.Close())
		plant(f.Name(), temp.data)
	}
	plant(filepath.Join(s.dataDir, "leaky.json.gz.tmp"), jsonGzip) // an upload before uploads were staged apart
	plant(filepath.Join(recDir, "manifest.json"), []byte(leakyJSON))
	plant(filepath.Join(recDir, "manifest.pb.bak"), manifestData)
	plant(filepath.Join(recDir, "manifest.pb.gz.zst"), zstdManifest)

	for _, name := range names {
		for _, encoding := range []string{"", "gzip, zstd"} {
			rec := s.get("/ocap/data/"+name, encoding)
			assert.Equal(t, http.StatusNotFound, rec.Code, name)
			assert.False(t, leaks(t, rec), name)
		}
	}

	rec := s.get("/ocap/data/leaky/manifest.pb.gz", "zstd")
	require.Equal(t, http.StatusOK, rec.Code)
	assert.Empty(t, rec.Header().Get("Content-Encoding"), "a sidecar asked for by name has none of its own")
	assert.False(t, leaks(t, rec))
	for _, name := range []string{"leaky.json.gz", "leaky/manifest.pb", "leaky/manifest.pb.zst"} {
		rec := s.get("/ocap/data/"+name, "")
		require.Equal(t, http.StatusOK, rec.Code, name)
		assert.False(t, leaks(t, rec), name)
	}
}

// An upload is masked before its bytes can be opened at the recording's path,
// even while the old row and its chat check mark are still visible.
func TestReplacingUploadIsMaskedBeforeItIsPublished(t *testing.T) {
	t.Run("the metadata write fails", func(t *testing.T) {
		s := newRedactionServer(t)
		require.NoError(t, os.WriteFile(filepath.Join(s.dataDir, "replaced.json.gz"), gzipBytes(t, `{"events":[]}`), 0o644))
		storePlayerOp(t, s.repo, "replaced", "Replaced", "altis", "2026-01-01")
		require.NoError(t, s.repo.MarkChatRedacted(t.Context(), "replaced", CurrentChatRedactionRevision))
		_, err := s.repo.db.Exec(`CREATE TRIGGER fail_insert BEFORE INSERT ON operations BEGIN SELECT RAISE(FAIL, 'metadata write failed'); END`)
		require.NoError(t, err)
		rename := renameUploadFile
		t.Cleanup(func() { renameUploadFile = rename })
		renameUploadFile = func(from, to string) error {
			staged, err := os.ReadFile(from)
			require.NoError(t, err)
			body := string(decodeGzip(t, staged))
			assert.NotContains(t, body, leakedPassword)
			assert.Contains(t, body, `"#login ********"`)
			return rename(from, to)
		}

		rec := s.upload(t, "replaced", []byte(leakyJSON))
		require.Equal(t, http.StatusInternalServerError, rec.Code)
		revision, _, err := s.repo.ChatRedactionRevision(t.Context(), "replaced")
		require.NoError(t, err)
		require.Less(t, revision, CurrentChatRedactionRevision, "restoring the old artifacts makes them subject to a fresh check")

		rec = s.get("/ocap/data/replaced.json.gz", "")
		require.Equal(t, http.StatusOK, rec.Code)
		assert.Equal(t, `{"events":[]}`, string(responseBody(t, rec)), "the old upload is restored")
	})

	t.Run("the replacement succeeds", func(t *testing.T) {
		s := newRedactionServer(t)
		rec := s.upload(t, "fresh", gzipBytes(t, leakyJSON))
		require.Equal(t, http.StatusOK, rec.Code)
		stored, err := os.ReadFile(filepath.Join(s.dataDir, "fresh.json.gz"))
		require.NoError(t, err)
		assert.NotContains(t, string(decodeGzip(t, stored)), leakedPassword, "the file on disk was never unmasked")
	})

	// An upload is read to its end before it is published: a gzip stream
	// whose trailer is missing or wrong is refused like one cut inside the
	// recording, and so is anything after the recording.
	t.Run("an upload that is not one whole JSON recording is refused", func(t *testing.T) {
		whole := gzipBytes(t, leakyJSON+"\n")
		wrongChecksum := bytes.Clone(whole)
		wrongChecksum[len(wrongChecksum)-8] ^= 0xff
		for name, upload := range map[string][]byte{
			"not JSON":                            []byte("#login " + leakedPassword),
			"a gzip stream without its trailer":   whole[:len(whole)-8],
			"a gzip stream with a wrong checksum": wrongChecksum,
			"bytes after the gzip stream":         append(bytes.Clone(whole), "#login "+leakedPassword...),
			"JSON after the recording":            []byte(`{"events":[]}` + "\n" + leakyJSON),
		} {
			t.Run(name, func(t *testing.T) {
				s := newRedactionServer(t)
				kept := gzipBytes(t, `{"events":[]}`)
				require.NoError(t, os.WriteFile(filepath.Join(s.dataDir, "kept.json.gz"), kept, 0o644))
				storePlayerOp(t, s.repo, "kept", "Kept", "altis", "2026-01-01")

				rec := s.upload(t, "kept", upload)
				assert.Equal(t, http.StatusBadRequest, rec.Code)
				assert.NotContains(t, rec.Body.String(), leakedPassword)
				stored, err := os.ReadFile(filepath.Join(s.dataDir, "kept.json.gz"))
				require.NoError(t, err)
				assert.Equal(t, kept, stored, "the recording it would replace is kept")
				op, err := s.repo.GetByFilename(t.Context(), "kept")
				require.NoError(t, err)
				assert.Equal(t, "Kept", op.MissionName, "and so is its row")
				leftovers, err := filepath.Glob(filepath.Join(s.dataDir, "*.tmp*"))
				require.NoError(t, err)
				assert.Empty(t, leftovers)
				staged, err := os.ReadDir(filepath.Join(s.dataDir, uploadStagingDir))
				require.NoError(t, err)
				assert.Empty(t, staged, "the refused upload is not left staged")
			})
		}
	})

	t.Run("whitespace after the recording is accepted", func(t *testing.T) {
		for name, upload := range map[string][]byte{
			"gzipped": gzipBytes(t, leakyJSON+"\r\n"),
			"plain":   []byte(leakyJSON + "\n\n"),
		} {
			t.Run(name, func(t *testing.T) {
				s := newRedactionServer(t)
				require.Equal(t, http.StatusOK, s.upload(t, "spaced", upload).Code)
				stored, err := os.ReadFile(filepath.Join(s.dataDir, "spaced.json.gz"))
				require.NoError(t, err)
				published := string(decodeGzip(t, stored))
				assert.NotContains(t, published, leakedPassword)
				assert.Contains(t, published, `"#login ********"`)
			})
		}
	})

	t.Run("masking fails", func(t *testing.T) {
		s := newRedactionServer(t)
		orig := redactUpload
		t.Cleanup(func() { redactUpload = orig })
		redactUpload = func(string) (bool, error) { return false, errors.New("disk full") }
		assert.Equal(t, http.StatusInternalServerError, s.upload(t, "failed", []byte(leakyJSON)).Code)
		assert.NoFileExists(t, filepath.Join(s.dataDir, "failed.json.gz"))
	})

	t.Run("the staging file cannot be created", func(t *testing.T) {
		s := newRedactionServer(t)
		orig := createUploadFile
		t.Cleanup(func() { createUploadFile = orig })
		createUploadFile = func(string) (uploadTempFile, error) { return nil, errors.New("no space for the upload") }
		assert.Equal(t, http.StatusInternalServerError, s.upload(t, "uncreated", []byte(leakyJSON)).Code)
		staged, err := os.ReadDir(filepath.Join(s.dataDir, uploadStagingDir))
		require.NoError(t, err)
		assert.Empty(t, staged, "the upload's staging directory is removed")
	})
}

// An upload waits in a staging directory of its own until it is masked. While
// it waits, no viewer can fetch it, by its path or by any other name the disk
// resolves to it, and another upload of the same recording waits apart.
func TestStagedUploadIsNeverServed(t *testing.T) {
	s := newRedactionServer(t)
	staged := make(chan string, 2)
	release := make(chan struct{})
	orig := redactUpload
	t.Cleanup(func() { redactUpload = orig })
	redactUpload = func(file string) (bool, error) {
		staged <- file
		<-release
		return orig(file)
	}

	codes := make(chan int, 2)
	for range 2 {
		req := s.uploadRequest(t, "pending", []byte(leakyJSON))
		go func() { codes <- s.serve(req).Code }()
	}
	waiting := []string{<-staged, <-staged}
	assert.NotEqual(t, filepath.Dir(waiting[0]), filepath.Dir(waiting[1]), "each upload is staged apart")

	for _, file := range waiting {
		data, err := os.ReadFile(file)
		require.NoError(t, err)
		require.Contains(t, string(decodeGzip(t, data)), leakedPassword, "the staged upload is not masked yet")

		rel, err := filepath.Rel(s.dataDir, file)
		require.NoError(t, err)
		rel = filepath.ToSlash(rel)
		inside := strings.TrimPrefix(rel, uploadStagingDir)
		for _, target := range []string{
			rel,
			path.Dir(rel),
			uploadStagingDir,
			path.Dir(rel) + "/RECORDING.JSON.GZ",
			strings.ToUpper(uploadStagingDir) + inside,
			uploadStagingDir + "." + inside,
			uploadStagingDir + "%20" + inside,
			uploadStagingDir + "::$INDEX_ALLOCATION" + inside,
			strings.ReplaceAll(rel, "/", "%5C"),
			uploadStagingDir + "%2F" + strings.TrimPrefix(inside, "/"),
		} {
			for _, encoding := range []string{"", "gzip"} {
				rec := s.get("/ocap/data/"+target, encoding)
				assert.Equal(t, http.StatusNotFound, rec.Code, target)
				assert.False(t, leaks(t, rec), target)
			}
		}
		listing := s.get("/ocap/data/", "")
		assert.NotContains(t, listing.Body.String(), path.Base(path.Dir(rel)), "no listing names an upload")
	}

	close(release)
	assert.Equal(t, http.StatusOK, <-codes)
	assert.Equal(t, http.StatusOK, <-codes)
	left, err := os.ReadDir(filepath.Join(s.dataDir, uploadStagingDir))
	require.NoError(t, err)
	assert.Empty(t, left, "published uploads leave nothing staged")
	rec := s.get("/ocap/data/pending.json.gz", "")
	require.Equal(t, http.StatusOK, rec.Code)
	assert.False(t, leaks(t, rec), "only the masked upload is published")
}

// A stored recording is served only by the names it is stored under, or by a
// name the chat check recognises as its own. Any other name the disk resolves
// to it (another case, dots or spaces after it, a stream after a colon, a
// backslash) is refused before its chat could leave unmasked. Each name is
// asked for first, while the files still hold the password.
func TestStoredRecordingIsNotServedByAnotherName(t *testing.T) {
	for _, alias := range []string{
		"leaky.JSON.GZ", "LEAKY.json.gz", "Leaky.Json", "leaky.json.gz.", "leaky.json.gz%20", "leaky.json.gz::$DATA",
		"leaky/MANIFEST.PB", "leaky/manifest.pb.", "leaky/manifest.pb%20", "leaky/manifest.pb::$DATA", "LEAKY/manifest.pb",
		"leaky./manifest.pb", "leaky/MANIFEST.PB.ZST", "leaky/manifest.pb.zst.", "leaky/manifest.pb.zst%20",
		"leaky%5Cmanifest.pb",
	} {
		for _, encoding := range []string{"", "gzip, zstd"} {
			s := newRedactionServer(t)
			storeLeakyRecording(t, s.dataDir, "leaky")
			storePlayerOp(t, s.repo, "leaky", "Leaky", "altis", "2026-01-01")
			rec := s.get("/ocap/data/"+alias, encoding)
			assert.False(t, leaks(t, rec), "%s with Accept-Encoding %q answered %d", alias, encoding, rec.Code)

			for _, name := range []string{"leaky.json.gz", "leaky/manifest.pb", "leaky/manifest.pb.zst"} {
				rec := s.get("/ocap/data/"+name, "")
				require.Equal(t, http.StatusOK, rec.Code, "%s after %s", name, alias)
				assert.False(t, leaks(t, rec), name)
			}
		}
	}

	t.Run("a recording whose name ends in a dot", func(t *testing.T) {
		// Windows stores its directory without the dot; it is still served,
		// masked, by the name it was given.
		s := newRedactionServer(t)
		storeLeakyRecording(t, s.dataDir, "Trail.")
		storePlayerOp(t, s.repo, "Trail.", "Trail", "altis", "2026-01-01")
		for _, name := range []string{"Trail./manifest.pb", "Trail..json.gz"} {
			rec := s.get("/ocap/data/"+name, "")
			require.Equal(t, http.StatusOK, rec.Code, name)
			assert.False(t, leaks(t, rec), name)
		}
	})
}

// A restored recording whose files are stored under other spellings of their
// names, which a disk that tells names apart keeps as other files, is not
// served by those names: the check opens a recording's files by their own
// names only, and would find nothing there to check.
func TestFilesStoredUnderAnotherSpellingAreNotServed(t *testing.T) {
	s := newRedactionServer(t)
	manifest, err := proto.Marshal(leakyManifest())
	require.NoError(t, err)
	stored := map[string][]byte{
		"restored.JSON.GZ":        gzipBytes(t, leakyJSON),
		"restored.Json":           []byte(leakyJSON),
		"restored/MANIFEST.PB":    manifest,
		"restored/Manifest.pb.gz": gzipBytes(t, string(manifest)),
	}
	if runtime.GOOS != "windows" {
		// Windows drops these from the end of a name; elsewhere they make
		// other files.
		stored["restored.json.gz."] = gzipBytes(t, leakyJSON)
		stored["restored.json "] = []byte(leakyJSON)
		stored["restored/manifest.pb. "] = manifest
	}
	require.NoError(t, os.MkdirAll(filepath.Join(s.dataDir, "restored"), 0o755))
	for name, data := range stored {
		require.NoError(t, os.WriteFile(filepath.Join(s.dataDir, filepath.FromSlash(name)), data, 0o644))
	}
	storePlayerOp(t, s.repo, "restored", "Restored", "altis", "2026-01-01")

	for name := range stored {
		for _, encoding := range []string{"", "gzip, zstd"} {
			rec := s.get("/ocap/data/"+strings.ReplaceAll(name, " ", "%20"), encoding)
			assert.Equal(t, http.StatusNotFound, rec.Code, "%q with Accept-Encoding %q", name, encoding)
			assert.False(t, leaks(t, rec), name)
		}
	}
	for name, data := range stored {
		kept, err := os.ReadFile(filepath.Join(s.dataDir, filepath.FromSlash(name)))
		require.NoError(t, err)
		assert.Equal(t, data, kept, "nothing is checked or written by %q", name)
	}
	requireUnmarked(t, s, "restored")
}

// A precompress run against a live server reads a manifest and writes its
// sidecars in separate steps. One that read the manifest before the check
// masked it writes sidecars of the old bytes after the check has marked the
// recording, and newer than the manifest. They are never served: a sidecar is
// served only while it decodes to the manifest beside it.
func TestSidecarWrittenAfterTheCheckIsServedOnlyIfItMatches(t *testing.T) {
	s := newRedactionServer(t)
	storeLeakyRecording(t, s.dataDir, "late")
	storePlayerOp(t, s.repo, "late", "Late", "altis", "2026-01-01")
	manifest := filepath.Join(s.dataDir, "late", "manifest.pb")
	read, err := os.ReadFile(manifest) // what the run read, before the check
	require.NoError(t, err)

	rec := s.get("/ocap/data/late/manifest.pb", "zstd")
	require.Equal(t, http.StatusOK, rec.Code)
	require.Equal(t, "zstd", rec.Header().Get("Content-Encoding"), "the check wrote the sidecars again")
	require.Equal(t, "#login ********", manifestChat(t, responseBody(t, rec)))
	revision, _, err := s.repo.ChatRedactionRevision(t.Context(), "late")
	require.NoError(t, err)
	require.Equal(t, CurrentChatRedactionRevision, revision, "and marked the recording")

	// The run finishes after the check: sidecars of the bytes it read.
	require.NoError(t, storage.WriteSidecars(manifest, read))
	later := time.Now().Add(time.Hour)
	for _, encoding := range storage.PrecompressEncodings {
		require.NoError(t, os.Chtimes(manifest+storage.PrecompressSuffix[encoding], later, later))
	}

	for _, accept := range []string{"zstd", "gzip", "gzip, zstd", ""} {
		rec := s.get("/ocap/data/late/manifest.pb", accept)
		require.Equal(t, http.StatusOK, rec.Code, accept)
		assert.Empty(t, rec.Header().Get("Content-Encoding"), "the manifest itself is served for %q", accept)
		assert.Equal(t, "#login ********", manifestChat(t, rec.Body.Bytes()), accept)
	}
	for _, encoding := range storage.PrecompressEncodings {
		name := "late/manifest.pb" + storage.PrecompressSuffix[encoding]
		for _, accept := range []string{"", encoding} {
			rec := s.get("/ocap/data/"+name, accept)
			assert.Equal(t, http.StatusNotFound, rec.Code, name)
			assert.False(t, leaks(t, rec), name)
		}
	}

	// Sidecars written again from the manifest are served again.
	masked, err := os.ReadFile(manifest)
	require.NoError(t, err)
	require.NoError(t, storage.WriteSidecars(manifest, masked))
	for range 2 {
		rec = s.get("/ocap/data/late/manifest.pb", "zstd")
		require.Equal(t, http.StatusOK, rec.Code)
		assert.Equal(t, "zstd", rec.Header().Get("Content-Encoding"))
		assert.Equal(t, "#login ********", manifestChat(t, responseBody(t, rec)))
	}
	rec = s.get("/ocap/data/late/manifest.pb.gz", "")
	require.Equal(t, http.StatusOK, rec.Code)
	assert.Empty(t, rec.Header().Get("Content-Encoding"), "a sidecar asked for by name has none of its own")
	assert.Equal(t, "#login ********", manifestChat(t, decodeGzip(t, rec.Body.Bytes())))
}

// A check may be rewriting a file of the recording an upload replaces when
// the upload arrives: it has read the old file and written a masked copy that
// it is about to rename into place. The upload is published only once that
// rename is done, so the copy lands under the upload rather than over it.
func TestUploadIsPublishedAfterACheckRewritingTheRecordingItReplaces(t *testing.T) {
	s := newRedactionServer(t)
	target := filepath.Join(s.dataDir, "swap.json.gz")
	require.NoError(t, os.WriteFile(target, gzipBytes(t, leakyJSON), 0o644))
	storePlayerOp(t, s.repo, "swap", "Old", "altis", "2026-01-01")

	maskedOld := gzipBytes(t, strings.Replace(leakyJSON, leakedPassword, "********", 1))
	copied, release := make(chan struct{}), make(chan struct{})
	s.redactor.redact = func(dataDir, filename string, part ingestion.ChatPart) (bool, error) {
		if part != ingestion.ChatJSONGzip {
			return ingestion.RedactStoredChat(dataDir, filename, part)
		}
		// As RedactJSONFile rewrites the file: a masked copy beside it,
		// renamed over it.
		copyPath := filepath.Join(dataDir, ".swap.json.gz.tmp1")
		if err := os.WriteFile(copyPath, maskedOld, 0o644); err != nil {
			return false, err
		}
		close(copied)
		<-release
		return true, os.Rename(copyPath, filepath.Join(dataDir, filename+".json.gz"))
	}
	checked := make(chan struct{})
	go func() {
		s.redactor.Backfill(context.Background())
		close(checked)
	}()
	<-copied

	published := make(chan struct{})
	orig := renameUploadFile
	t.Cleanup(func() { renameUploadFile = orig })
	renameUploadFile = func(from, to string) error {
		close(published)
		return orig(from, to)
	}
	req := s.uploadRequest(t, "swap", []byte(`{"worldName":"altis","events":[[3,"chat","fresh orders","Nosey","Side"]]}`))
	uploaded := make(chan int)
	go func() { uploaded <- s.serve(req).Code }()
	select {
	case <-published:
		t.Error("the upload was published while a check was rewriting the file it replaces")
	case <-time.After(200 * time.Millisecond):
	}

	close(release)
	assert.Equal(t, http.StatusOK, <-uploaded)
	<-checked
	stored, err := os.ReadFile(target)
	require.NoError(t, err)
	assert.Contains(t, string(decodeGzip(t, stored)), "fresh orders", "the upload is the recording stored")
	op, err := s.repo.GetByFilename(t.Context(), "swap")
	require.NoError(t, err)
	assert.Equal(t, "Synthetic upload", op.MissionName, "and its row the one written")
}

// Whatever replaces or removes a recording's files holds the lock a check of
// the recording holds while it rewrites them.
func TestRecordingFilesChangeOnlyUnderTheCheckLock(t *testing.T) {
	s := newRedactionServer(t)
	held := func(filename string) bool { return artifactsHeld(s.repo, filename) }
	removal := func(t *testing.T, filename string) *bool {
		t.Helper()
		locked := new(bool)
		t.Cleanup(func() { repoTestHooks.afterIndexDeleted = nil })
		repoTestHooks.afterIndexDeleted = func() { *locked = held(filename) }
		return locked
	}

	t.Run("publishing an upload", func(t *testing.T) {
		orig := renameUploadFile
		t.Cleanup(func() { renameUploadFile = orig })
		locked := false
		renameUploadFile = func(from, to string) error {
			locked = held("pinned")
			return orig(from, to)
		}
		require.Equal(t, http.StatusOK, s.upload(t, "pinned", []byte(leakyJSON)).Code)
		assert.True(t, locked)
		assert.False(t, held("pinned"), "and lets it go")
	})

	t.Run("publishing a conversion", func(t *testing.T) {
		op, err := s.repo.GetByFilename(t.Context(), "pinned")
		require.NoError(t, err)
		orig := renameUploadArtifact
		t.Cleanup(func() { renameUploadArtifact = orig })
		locked := false
		renameUploadArtifact = func(from, to string) error {
			locked = held("pinned")
			return orig(from, to)
		}
		require.NoError(t, s.repo.PublishConversion(t.Context(), s.dataDir, op.ID, op.Filename, func(output string) error {
			assert.False(t, held("pinned"), "the recording is read while its replacement is written")
			writeConvertedPublicationFixture(t, t.TempDir(), output, "Converted", 2)
			return nil
		}))
		assert.True(t, locked)
		assert.False(t, held("pinned"), "and lets it go")
	})

	t.Run("deleting a recording", func(t *testing.T) {
		op, err := s.repo.GetByFilename(t.Context(), "pinned")
		require.NoError(t, err)
		admin, err := NewJWTManager(testSessionSecret, time.Hour).Create("synthetic-admin", WithRole("admin"))
		require.NoError(t, err)
		locked := removal(t, "pinned")
		req := httptest.NewRequest(http.MethodDelete, "/ocap/api/v1/operations/"+strconv.FormatInt(op.ID, 10), nil)
		req.Header.Set("Authorization", "Bearer "+admin)
		require.Equal(t, http.StatusNoContent, s.serve(req).Code)
		assert.True(t, *locked)
		assert.False(t, held("pinned"), "and lets it go")
		assert.NoFileExists(t, filepath.Join(s.dataDir, "pinned.json.gz"))
	})

	t.Run("removing a stream segment", func(t *testing.T) {
		id := storePlayerOp(t, s.repo, "segment", "Segment", "altis", "2026-01-01")
		require.NoError(t, os.WriteFile(filepath.Join(s.dataDir, "segment.json.gz"), gzipBytes(t, `{"events":[]}`), 0o644))
		h := &Handler{repoOperation: s.repo, chatRedactor: s.redactor, setting: Setting{Data: s.dataDir}}
		locked := removal(t, "segment")
		require.NoError(t, h.removeStreamOperation(t.Context(), id, "segment"))
		assert.True(t, *locked)
		assert.False(t, held("segment"), "and lets it go")
		assert.NoFileExists(t, filepath.Join(s.dataDir, "segment.json.gz"))
	})
}

func TestFailedUploadKeepsReplacedRecording(t *testing.T) {
	for _, failure := range []string{"journal", "insert", "commit", "inspect", "quarantine", "publish"} {
		t.Run(failure, func(t *testing.T) {
			s := newRedactionServer(t)
			const filename = "debrief"
			native := filepath.Join(s.dataDir, filename)
			flusher, err := ingestion.NewChunkFlusher(native, 10)
			require.NoError(t, err)
			session := ingestion.NewSession()
			session.SetMission(&core.Mission{MissionName: "Earlier mission", CaptureDelay: 1}, &core.World{WorldName: "altis"})
			session.SetChunkFlusher(flusher)
			session.HandleAddSoldier(core.Soldier{ID: 1, UnitName: "Earlier player", Side: "WEST", IsPlayer: true})
			session.HandleSoldierState(core.SoldierState{SoldierID: 1, UnitName: "Earlier player", Side: "WEST", IsPlayer: true})
			require.NoError(t, session.Finalize(native))
			op := Operation{Filename: filename, MissionName: "Earlier mission", WorldName: "altis", Date: "2026-01-01",
				StorageFormat: "protobuf", SchemaVersion: uint32(storage.SchemaVersionV2), ConversionStatus: ConversionStatusCompleted}
			require.NoError(t, s.repo.Store(t.Context(), &op))
			gzipPath := filepath.Join(s.dataDir, filename+".json.gz")
			plainPath := filepath.Join(s.dataDir, filename+".json")
			if failure != "insert" {
				// Also cover partial quarantine and rollback with both legacy copies present.
				require.NoError(t, os.WriteFile(gzipPath, gzipBytes(t, `{"missionName":"Earlier gzip","events":[]}`), 0o644))
				require.NoError(t, os.WriteFile(plainPath, []byte(`{"missionName":"Earlier plain","events":[]}`), 0o644))
			}

			const manifestURL = "/ocap/data/debrief/manifest.pb"
			const downloadURL = "/ocap/data/debrief.json.gz"
			manifest := s.get(manifestURL, "")
			require.Equal(t, http.StatusOK, manifest.Code)
			download := s.get(downloadURL, "")
			require.Equal(t, http.StatusOK, download.Code)
			beforeDownload := responseBody(t, download)
			if failure == "insert" {
				require.Contains(t, string(beforeDownload), "Earlier player")
				require.NoFileExists(t, gzipPath)
			}

			switch failure {
			case "journal":
				_, err := s.repo.db.Exec(`CREATE TRIGGER reject_upload BEFORE INSERT ON upload_swaps BEGIN SELECT RAISE(ABORT, 'rejected journal'); END`)
				require.NoError(t, err)
			case "insert":
				_, err := s.repo.db.Exec(`CREATE TRIGGER reject_upload BEFORE INSERT ON operations BEGIN SELECT RAISE(ABORT, 'rejected upload'); END`)
				require.NoError(t, err)
			case "commit":
				_, err := s.repo.db.Exec(`CREATE TRIGGER reject_upload BEFORE DELETE ON upload_swaps
					WHEN EXISTS (SELECT 1 FROM operations WHERE mission_name = 'Synthetic upload')
					BEGIN SELECT RAISE(ABORT, 'rejected journal removal'); END`)
				require.NoError(t, err)
			case "inspect":
				stat := statUploadArtifact
				t.Cleanup(func() { statUploadArtifact = stat })
				statUploadArtifact = func(path string) (os.FileInfo, error) {
					if path == plainPath {
						return nil, os.ErrPermission
					}
					return stat(path)
				}
			case "quarantine":
				rename := renameUploadArtifact
				t.Cleanup(func() { renameUploadArtifact = rename })
				renameUploadArtifact = func(from, to string) error {
					if from == plainPath {
						require.NoDirExists(t, native)
						return os.ErrPermission
					}
					return rename(from, to)
				}
			case "publish":
				rename := renameUploadFile
				t.Cleanup(func() { renameUploadFile = rename })
				renameUploadFile = func(from, to string) error {
					require.NoDirExists(t, native)
					require.NoFileExists(t, plainPath)
					require.NoFileExists(t, gzipPath)
					return os.ErrPermission
				}
			}
			resp := s.upload(t, filename, []byte(`{"missionName":"Replacement","events":[]}`))
			require.Equal(t, http.StatusInternalServerError, resp.Code, resp.Body.String())
			kept, err := s.repo.GetByFilename(t.Context(), filename)
			require.NoError(t, err)
			assert.Equal(t, op.ID, kept.ID)
			assert.Equal(t, op.MissionName, kept.MissionName)
			gotManifest := s.get(manifestURL, "")
			require.Equal(t, http.StatusOK, gotManifest.Code)
			assert.Equal(t, manifest.Body.Bytes(), gotManifest.Body.Bytes())
			gotDownload := s.get(downloadURL, "")
			require.Equal(t, http.StatusOK, gotDownload.Code)
			assert.Equal(t, beforeDownload, responseBody(t, gotDownload))
			if failure != "insert" {
				gotPlain := s.get("/ocap/data/debrief.json", "")
				require.Equal(t, http.StatusOK, gotPlain.Code)
				assert.Contains(t, gotPlain.Body.String(), "Earlier plain")
			}
			stages, err := os.ReadDir(filepath.Join(s.dataDir, uploadStagingDir))
			require.NoError(t, err)
			assert.Empty(t, stages)
		})
	}
}

func TestInterruptedUploadRecovery(t *testing.T) {
	const filename = "interrupted"
	const replacement = `{"missionName":"Replacement","events":[]}`
	const childStage = "OCAP_TEST_UPLOAD_INTERRUPT"
	const childDir = "OCAP_TEST_UPLOAD_DIRECTORY"
	const interrupted = 42
	if phase := os.Getenv(childStage); phase != "" {
		if phase == "recovering" {
			renameUploadArtifact = func(from, to string) error {
				if err := os.Rename(from, to); err != nil {
					return err
				}
				if filepath.Base(from) == "previous-protobuf" {
					os.Exit(interrupted)
				}
				return nil
			}
		}
		s := newRedactionServerAt(t, os.Getenv(childDir))
		renameUploadFile = func(from, to string) error {
			if phase == "quarantined" {
				os.Exit(interrupted)
			}
			if err := os.Rename(from, to); err != nil {
				return err
			}
			if phase == "installed" {
				os.Exit(interrupted)
			}
			return nil
		}
		removeUploadStage = func(string) error { os.Exit(interrupted); return nil }
		require.Equal(t, http.StatusOK, s.upload(t, filename, []byte(replacement)).Code)
		t.Fatal("missed the interruption point")
	}

	stopAt := func(t *testing.T, dir, phase string) {
		t.Helper()
		binary, err := os.Executable()
		require.NoError(t, err)
		cmd := exec.CommandContext(t.Context(), binary, "-test.run=^TestInterruptedUploadRecovery$")
		cmd.Env = append(os.Environ(), childStage+"="+phase, childDir+"="+dir)
		output, err := cmd.CombinedOutput()
		var exited *exec.ExitError
		require.ErrorAs(t, err, &exited, "%s", output)
		require.Equal(t, interrupted, exited.ExitCode(), "%s", output)
	}
	for _, phase := range []string{"quarantined", "installed", "recovering", "committed"} {
		t.Run(phase, func(t *testing.T) {
			dir := t.TempDir()
			s := newRedactionServerAt(t, dir)
			storeLeakyRecording(t, s.dataDir, filename)
			plain := []byte(`{"missionName":"Earlier plain","events":[]}`)
			require.NoError(t, os.WriteFile(filepath.Join(s.dataDir, filename+".json"), plain, 0o644))
			originalID := storePlayerOp(t, s.repo, filename, "Earlier", "altis", "2026-01-01")
			const downloadURL = "/ocap/data/" + filename + ".json.gz"
			const manifestURL = "/ocap/data/" + filename + "/manifest.pb"
			before := s.get(downloadURL, "")
			require.Equal(t, http.StatusOK, before.Code)
			manifest := s.get(manifestURL, "")
			require.Equal(t, http.StatusOK, manifest.Code)
			require.NoError(t, s.repo.Close())

			if phase == "recovering" {
				stopAt(t, dir, "installed")
			}
			stopAt(t, dir, phase)
			s = newRedactionServerAt(t, dir)
			op, err := s.repo.GetByFilename(t.Context(), filename)
			require.NoError(t, err)
			download := s.get(downloadURL, "")
			require.Equal(t, http.StatusOK, download.Code)
			gotManifest := s.get(manifestURL, "")
			if phase == "committed" {
				assert.NotEqual(t, originalID, op.ID)
				assert.Equal(t, replacement, string(responseBody(t, download)))
				assert.Equal(t, http.StatusNotFound, gotManifest.Code)
			} else {
				assert.Equal(t, originalID, op.ID)
				assert.Equal(t, before.Body.Bytes(), download.Body.Bytes())
				require.Equal(t, http.StatusOK, gotManifest.Code)
				assert.Equal(t, manifest.Body.Bytes(), gotManifest.Body.Bytes())
				assert.Equal(t, plain, s.get("/ocap/data/"+filename+".json", "").Body.Bytes())
				stages, err := os.ReadDir(filepath.Join(s.dataDir, uploadStagingDir))
				require.NoError(t, err)
				assert.Empty(t, stages)
			}
			var pending int
			require.NoError(t, s.repo.db.QueryRow(`SELECT COUNT(*) FROM upload_swaps`).Scan(&pending))
			assert.Zero(t, pending)
		})
	}
}

func TestUploadRecoveryWaitsForArtifactsToBeRestorable(t *testing.T) {
	dir := t.TempDir()
	s := newRedactionServerAt(t, dir)
	const filename = "blocked-recovery"
	storeLeakyRecording(t, s.dataDir, filename)
	id := storePlayerOp(t, s.repo, filename, "Earlier", "altis", "2026-01-01")
	_, err := s.repo.db.Exec(`CREATE TRIGGER reject_upload BEFORE INSERT ON operations
		WHEN NEW.mission_name = 'Synthetic upload' BEGIN SELECT RAISE(ABORT, 'rejected upload'); END`)
	require.NoError(t, err)
	rename := renameUploadArtifact
	t.Cleanup(func() { renameUploadArtifact = rename })
	renameUploadArtifact = func(from, to string) error {
		if filepath.Base(from) == "previous-protobuf" {
			return os.ErrPermission
		}
		return rename(from, to)
	}
	require.Equal(t, http.StatusInternalServerError, s.upload(t, filename, []byte(`{"events":[]}`)).Code)
	// The failed rollback left the original manifest staged but released the
	// in-process locks. A sweep must not call the absent manifest clean or mark
	// the row while the journal still reserves its files.
	s.redactor.Backfill(t.Context())
	revision, found, err := s.repo.ChatRedactionRevision(t.Context(), filename)
	require.NoError(t, err)
	assert.True(t, found)
	assert.Less(t, revision, CurrentChatRedactionRevision)
	blocked := s.get("/ocap/data/"+filename+".json.gz", "")
	assert.Equal(t, http.StatusServiceUnavailable, blocked.Code)
	assert.False(t, leaks(t, blocked))
	require.NoError(t, s.repo.WithCurrentRecording(t.Context(), id, filename, func() error {
		t.Fatal("indexing started during an unresolved swap")
		return nil
	}))
	neighbor := Operation{Filename: filename + ".json"}
	require.NoError(t, s.repo.Store(t.Context(), &neighbor))
	require.NoError(t, s.repo.WithCurrentRecording(t.Context(), neighbor.ID, neighbor.Filename, func() error {
		t.Fatal("conversion started on a path still reserved for recovery")
		return nil
	}))
	rejected := s.upload(t, neighbor.Filename, []byte(`{"events":[]}`))
	require.Equal(t, http.StatusInternalServerError, rejected.Code)
	assert.Contains(t, rejected.Body.String(), "reserved for an interrupted upload")
	require.NoError(t, s.repo.Close())
	reopened, err := NewRepoOperationWithDataDir(filepath.Join(dir, "operations.db"), s.dataDir)
	require.ErrorIs(t, err, os.ErrPermission)
	require.Nil(t, reopened)

	renameUploadArtifact = rename
	s = newRedactionServerAt(t, dir)
	kept, err := s.repo.GetByFilename(t.Context(), filename)
	require.NoError(t, err)
	assert.Equal(t, id, kept.ID)
	manifest := s.get("/ocap/data/"+filename+"/manifest.pb", "")
	assert.Equal(t, http.StatusOK, manifest.Code)
	assert.False(t, leaks(t, manifest), "recovery invalidates the old mark and viewer access masks the restored manifest")
	legacy := s.get("/ocap/data/"+filename+".json.gz", "")
	assert.Equal(t, http.StatusOK, legacy.Code)
	assert.False(t, leaks(t, legacy))
}

func TestDeleteRejectsRecordingWithPendingUploadRecovery(t *testing.T) {
	dir := t.TempDir()
	s := newRedactionServerAt(t, dir)
	const filename = "delete-pending"
	const oldReplay = `{"missionName":"Earlier","events":[]}`
	id := storePlayerOp(t, s.repo, filename, "Earlier", "altis", "2026-01-01")
	gzipPath := filepath.Join(s.dataDir, filename+".json.gz")
	require.NoError(t, os.WriteFile(gzipPath, gzipBytes(t, oldReplay), 0o600))
	_, err := s.repo.db.Exec(`CREATE TRIGGER reject_upload BEFORE INSERT ON operations
		WHEN NEW.mission_name = 'Synthetic upload' BEGIN SELECT RAISE(ABORT, 'rejected upload'); END`)
	require.NoError(t, err)
	originalRename := renameUploadArtifact
	t.Cleanup(func() { renameUploadArtifact = originalRename })
	withdrawFailed := false
	renameUploadArtifact = func(from, to string) error {
		if !withdrawFailed && filepath.Base(from) == filename+".json.gz" && filepath.Base(to) == uploadStagedGzip {
			withdrawFailed = true
			return os.ErrPermission
		}
		return originalRename(from, to)
	}
	require.Equal(t, http.StatusInternalServerError, s.upload(t, filename, []byte(`{"missionName":"Replacement","events":[]}`)).Code)
	assert.True(t, withdrawFailed)
	assert.FileExists(t, gzipPath, "the failed withdrawal leaves the incoming gzip in place")
	h := &Handler{repoOperation: s.repo, chatRedactor: s.redactor, setting: Setting{Data: s.dataDir}}
	require.ErrorContains(t, h.removeStreamOperation(t.Context(), id, filename), "upload recovery is pending")
	assert.FileExists(t, gzipPath, "stream cleanup also preserves the journal's incoming artifact")
	sess := ingestion.NewSession()
	sess.SetMission(&core.Mission{MissionName: "Earlier", CaptureDelay: 1}, &core.World{WorldName: "altis"})
	require.ErrorContains(t, h.finalizeSession(sess, "", filepath.Join(s.dataDir, filename), id), "upload recovery is pending")

	admin, err := NewJWTManager(testSessionSecret, time.Hour).Create("synthetic-admin", WithRole("admin"))
	require.NoError(t, err)
	req := httptest.NewRequest(http.MethodDelete, "/ocap/api/v1/operations/"+strconv.FormatInt(id, 10), nil)
	req.Header.Set("Authorization", "Bearer "+admin)
	deleted := s.serve(req)
	require.Equal(t, http.StatusConflict, deleted.Code)
	kept, err := s.repo.GetByFilename(t.Context(), filename)
	require.NoError(t, err)
	assert.Equal(t, id, kept.ID)
	var pending int
	require.NoError(t, s.repo.db.QueryRow(`SELECT COUNT(*) FROM upload_swaps`).Scan(&pending))
	assert.Equal(t, 1, pending)

	// Recovery is now able to withdraw the replacement and restore the old
	// files. The row remains addressable and serves its original replay.
	renameUploadArtifact = originalRename
	require.NoError(t, s.repo.Close())
	reopened := newRedactionServerAt(t, dir)
	kept, err = reopened.repo.GetByFilename(t.Context(), filename)
	require.NoError(t, err)
	assert.Equal(t, id, kept.ID)
	replay := reopened.get("/ocap/data/"+filename+".json.gz", "")
	require.Equal(t, http.StatusOK, replay.Code)
	assert.Equal(t, oldReplay, string(responseBody(t, replay)))
}

func TestDeleteKeepsRecordingWhenUploadJournalCannotBeRead(t *testing.T) {
	s := newRedactionServer(t)
	const filename = "unreadable-journal"
	id := storePlayerOp(t, s.repo, filename, "Earlier", "altis", "2026-01-01")
	gzipPath := filepath.Join(s.dataDir, filename+".json.gz")
	require.NoError(t, os.WriteFile(gzipPath, gzipBytes(t, `{"events":[]}`), 0o600))
	_, err := s.repo.db.Exec(`DROP TABLE upload_swaps`)
	require.NoError(t, err)

	h := &Handler{repoOperation: s.repo, chatRedactor: s.redactor, setting: Setting{Data: s.dataDir}}
	require.ErrorContains(t, h.removeStreamOperation(t.Context(), id, filename), "no such table: upload_swaps")
	sess := ingestion.NewSession()
	sess.SetMission(&core.Mission{MissionName: "Earlier", CaptureDelay: 1}, &core.World{WorldName: "altis"})
	require.ErrorContains(t, h.finalizeSession(sess, "", filepath.Join(s.dataDir, filename), id), "no such table: upload_swaps")
	admin, err := NewJWTManager(testSessionSecret, time.Hour).Create("synthetic-admin", WithRole("admin"))
	require.NoError(t, err)
	retryReq := httptest.NewRequest(http.MethodPost, "/ocap/api/v1/operations/"+strconv.FormatInt(id, 10)+"/retry", nil)
	retryReq.Header.Set("Authorization", "Bearer "+admin)
	require.Equal(t, http.StatusInternalServerError, s.serve(retryReq).Code)
	req := httptest.NewRequest(http.MethodDelete, "/ocap/api/v1/operations/"+strconv.FormatInt(id, 10), nil)
	req.Header.Set("Authorization", "Bearer "+admin)
	require.Equal(t, http.StatusInternalServerError, s.serve(req).Code)
	kept, err := s.repo.GetByFilename(t.Context(), filename)
	require.NoError(t, err)
	assert.Equal(t, id, kept.ID)
	assert.FileExists(t, gzipPath)
}

func TestRetryConversionRespectsUploadRollbackForNativeOnlyRecording(t *testing.T) {
	admin, err := NewJWTManager(testSessionSecret, time.Hour).Create("synthetic-admin", WithRole("admin"))
	require.NoError(t, err)

	postRetry := func(s *redactionServer, id int64) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/ocap/api/v1/operations/"+strconv.FormatInt(id, 10)+"/retry", nil)
		req.Header.Set("Authorization", "Bearer "+admin)
		return s.serve(req)
	}

	writeNativeOnly := func(t *testing.T, s *redactionServer, filename string) (int64, string, []byte) {
		t.Helper()
		op := &Operation{
			WorldName: "altis", MissionName: "NativeOnly", Filename: filename, Date: "2026-01-01",
			StorageFormat: "protobuf", SchemaVersion: 2, ConversionStatus: ConversionStatusStreaming,
		}
		require.NoError(t, s.repo.Store(t.Context(), op))
		// Startup marks interrupted streaming rows failed even when manifest.pb is already on disk.
		_, err := FailInterruptedStreams(t.Context(), s.repo)
		require.NoError(t, err)
		manifestDir := filepath.Join(s.dataDir, filename)
		require.NoError(t, os.MkdirAll(manifestDir, 0o755))
		manifestPath := filepath.Join(manifestDir, "manifest.pb")
		manifestBytes := []byte{0x08, 0x02}
		require.NoError(t, os.WriteFile(manifestPath, manifestBytes, 0o600))
		return op.ID, manifestPath, manifestBytes
	}

	t.Run("waits for upload rollback and preserves restored native directory", func(t *testing.T) {
		s := newRedactionServer(t)
		const filename = "native-only-rollback"
		id, manifestPath, manifestBytes := writeNativeOnly(t, s, filename)

		_, err := s.repo.db.Exec(`CREATE TRIGGER reject_native_upload BEFORE INSERT ON operations
			WHEN NEW.mission_name = 'Synthetic upload' BEGIN SELECT RAISE(ABORT, 'rejected upload'); END`)
		require.NoError(t, err)

		staged := make(chan struct{})
		release := make(chan struct{})
		var releaseOnce sync.Once
		unblock := func() { releaseOnce.Do(func() { close(release) }) }
		originalRename := renameUploadArtifact
		t.Cleanup(func() { unblock(); renameUploadArtifact = originalRename })
		renameUploadArtifact = func(from, to string) error {
			err := originalRename(from, to)
			if err == nil && filepath.Base(to) == "previous-protobuf" {
				close(staged)
				<-release
			}
			return err
		}

		uploadDone := make(chan int, 1)
		go func() { uploadDone <- s.upload(t, filename, []byte(`{"missionName":"Replacement","events":[]}`)).Code }()
		<-staged
		assert.NoFileExists(t, manifestPath, "native directory is temporarily in staging")

		// RetryConversion starts while manifest.pb is hidden in staging and must block until rollback finishes.
		retryDone := make(chan *httptest.ResponseRecorder, 1)
		go func() { retryDone <- postRetry(s, id) }()
		select {
		case rec := <-retryDone:
			t.Fatalf("RetryConversion did not wait on publication reservation (status %d)", rec.Code)
		case <-time.After(30 * time.Millisecond):
		}

		unblock()
		require.Equal(t, http.StatusInternalServerError, <-uploadDone)
		retryRec := <-retryDone
		require.Equal(t, http.StatusConflict, retryRec.Code)
		assert.Contains(t, retryRec.Body.String(), "native v2")

		gotBytes, err := os.ReadFile(manifestPath)
		require.NoError(t, err)
		assert.Equal(t, manifestBytes, gotBytes, "restored native manifest must survive retry")
		row, err := s.repo.GetByID(t.Context(), strconv.FormatInt(id, 10))
		require.NoError(t, err)
		assert.Equal(t, ConversionStatusFailed, row.ConversionStatus)
	})

	t.Run("rejects retry when upload recovery journal remains pending", func(t *testing.T) {
		s := newRedactionServer(t)
		const filename = "native-only-pending"
		id, manifestPath, _ := writeNativeOnly(t, s, filename)

		_, err := s.repo.db.Exec(`CREATE TRIGGER reject_native_upload BEFORE INSERT ON operations
			WHEN NEW.mission_name = 'Synthetic upload' BEGIN SELECT RAISE(ABORT, 'rejected upload'); END`)
		require.NoError(t, err)
		originalRename := renameUploadArtifact
		t.Cleanup(func() { renameUploadArtifact = originalRename })
		renameUploadArtifact = func(from, to string) error {
			if filepath.Base(from) == filename+".json.gz" && filepath.Base(to) == uploadStagedGzip {
				return os.ErrPermission
			}
			return originalRename(from, to)
		}
		require.Equal(t, http.StatusInternalServerError, s.upload(t, filename, []byte(`{"events":[]}`)).Code)
		assert.NoFileExists(t, manifestPath)

		retryRec := postRetry(s, id)
		require.Equal(t, http.StatusConflict, retryRec.Code)
		assert.Contains(t, retryRec.Body.String(), "upload recovery is pending")
	})

	t.Run("returns 404 without deleting files when replacement upload wins while retry waits", func(t *testing.T) {
		s := newRedactionServer(t)
		const filename = "native-only-replaced"
		id, _, _ := writeNativeOnly(t, s, filename)

		staged := make(chan struct{})
		release := make(chan struct{})
		var releaseOnce sync.Once
		unblock := func() { releaseOnce.Do(func() { close(release) }) }
		originalRename := renameUploadArtifact
		t.Cleanup(func() { unblock(); renameUploadArtifact = originalRename })
		renameUploadArtifact = func(from, to string) error {
			err := originalRename(from, to)
			if err == nil && filepath.Base(to) == "previous-protobuf" {
				close(staged)
				<-release
			}
			return err
		}

		uploadDone := make(chan int, 1)
		go func() { uploadDone <- s.upload(t, filename, []byte(`{"missionName":"Replacement","events":[]}`)).Code }()
		<-staged

		retryDone := make(chan *httptest.ResponseRecorder, 1)
		go func() { retryDone <- postRetry(s, id) }()
		select {
		case rec := <-retryDone:
			t.Fatalf("RetryConversion did not wait on publication reservation (status %d)", rec.Code)
		case <-time.After(30 * time.Millisecond):
		}

		unblock()
		require.Equal(t, http.StatusOK, <-uploadDone)
		retryRec := <-retryDone
		require.Equal(t, http.StatusNotFound, retryRec.Code)
	})

	t.Run("returns 500 when re-reading row under lock hits DB error", func(t *testing.T) {
		s := newRedactionServer(t)
		const filename = "retry-reread-err"
		id, _, _ := writeNativeOnly(t, s, filename)

		releasePub := s.repo.holdPublication(filename)
		retryDone := make(chan *httptest.ResponseRecorder, 1)
		go func() { retryDone <- postRetry(s, id) }()
		time.Sleep(30 * time.Millisecond)
		// Break the second GetByID read while retry is waiting for the publication lock.
		_, err := s.repo.db.Exec(`ALTER TABLE operations RENAME COLUMN mission_author TO inaccessible_author`)
		require.NoError(t, err)
		releasePub()
		retryRec := <-retryDone
		require.Equal(t, http.StatusInternalServerError, retryRec.Code)
	})
}

func TestUploadRollbackReservesNeighborConversionOutput(t *testing.T) {
	for _, suffix := range []string{".json", ".json.gz"} {
		t.Run(suffix, func(t *testing.T) {
			dir := t.TempDir()
			s := newRedactionServerAt(t, dir)
			const filename = "debrief"
			const oldReplay = `{"missionName":"Earlier","events":[]}`
			oldID := storePlayerOp(t, s.repo, filename, "Earlier", "altis", "2026-01-01")
			require.NoError(t, os.WriteFile(filepath.Join(s.dataDir, filename+".json"), []byte(oldReplay), 0o600))
			require.NoError(t, os.WriteFile(filepath.Join(s.dataDir, filename+".json.gz"), gzipBytes(t, oldReplay), 0o600))

			neighbor := Operation{Filename: filename + suffix, MissionName: "Neighbor", ConversionStatus: ConversionStatusPending}
			require.NoError(t, s.repo.Store(t.Context(), &neighbor))
			output := filepath.Join(s.dataDir, neighbor.Filename)
			source := output + ".json.gz"
			require.NoError(t, os.WriteFile(source, gzipBytes(t, `{"worldName":"altis","missionName":"Neighbor","endFrame":1,"captureDelay":1,"entities":[],"events":[]}`), 0o600))
			pathStripe := s.repo.publicationLocks.stripe(publicationPaths(neighbor.Filename)[0])
			require.NotEqual(t, s.repo.publicationLocks.stripe(publicationPaths(filename)[0]), pathStripe,
				"the distinct filenames cannot rely on a filename-lock collision")

			originalRename := renameUploadFile
			t.Cleanup(func() { renameUploadFile = originalRename })
			converted := make(chan error, 1)
			renameUploadFile = func(_, _ string) error {
				_, err := os.Lstat(output)
				require.ErrorIs(t, err, os.ErrNotExist, "the upload has quarantined the shared path")
				lock := &s.repo.publicationLocks[pathStripe]
				free := lock.TryLock()
				if free {
					lock.Unlock()
				}
				started := make(chan struct{})
				go func() {
					close(started)
					converted <- s.repo.WithCurrentRecording(t.Context(), neighbor.ID, neighbor.Filename, func() error {
						return storage.NewProtobufEngine(s.dataDir).Convert(t.Context(), source, output)
					})
				}()
				<-started
				if free {
					// With filename-only locks the real converter could finish
					// before the upload attempted to restore the shared path.
					err := <-converted
					converted <- err
				}
				assert.False(t, free, "the shared path stays reserved until rollback completes")
				return os.ErrPermission
			}

			response := s.upload(t, filename, []byte(`{"missionName":"Replacement","events":[]}`))
			require.Equal(t, http.StatusInternalServerError, response.Code)
			assert.ErrorIs(t, <-converted, storage.ErrOutputNotDirectory)
			require.NoError(t, s.repo.Close())

			reopened := newRedactionServerAt(t, dir)
			kept, err := reopened.repo.GetByFilename(t.Context(), filename)
			require.NoError(t, err)
			assert.Equal(t, oldID, kept.ID)
			replay := reopened.get("/ocap/data/"+neighbor.Filename, "")
			require.Equal(t, http.StatusOK, replay.Code)
			assert.Equal(t, oldReplay, string(responseBody(t, replay)))
		})
	}
}

// Uploading a recording removes a stale plain .json file and protobuf directory
// belonging to that recording, but leaves a neighboring recording's protobuf
// directory (e.g. a separate recording keyed "debrief.json") or plain .json
// file intact.
func TestUploadCleanupPreservesNeighboringRecordings(t *testing.T) {
	t.Run("removes stale plain json and protobuf directory of replaced recording", func(t *testing.T) {
		s := newRedactionServer(t)
		storeLeakyRecording(t, s.dataDir, "debrief")
		stalePlain := filepath.Join(s.dataDir, "debrief.json")
		require.NoError(t, os.WriteFile(stalePlain, []byte(`{"missionName":"Old plain","events":[]}`), 0o644))
		storePlayerOp(t, s.repo, "debrief", "Old", "altis", "2026-01-01")

		rec := s.get("/ocap/data/debrief.json", "")
		require.Equal(t, http.StatusOK, rec.Code)
		assert.Contains(t, rec.Body.String(), "Old plain")
		rec = s.get("/ocap/data/debrief/manifest.pb", "")
		require.Equal(t, http.StatusOK, rec.Code)

		upload := s.upload(t, "debrief", []byte(`{"missionName":"Fresh upload","events":[]}`))
		require.Equal(t, http.StatusOK, upload.Code)

		assert.NoFileExists(t, stalePlain)
		assert.NoDirExists(t, filepath.Join(s.dataDir, "debrief"))
		assert.Equal(t, http.StatusNotFound, s.get("/ocap/data/debrief.json", "").Code)
		assert.Equal(t, http.StatusNotFound, s.get("/ocap/data/debrief/manifest.pb", "").Code)
		got := s.get("/ocap/data/debrief.json.gz", "")
		require.Equal(t, http.StatusOK, got.Code)
		assert.Contains(t, string(responseBody(t, got)), "Fresh upload")
	})

	// The conversion worker finishes a pending row from a native manifest it
	// finds and indexes it from that manifest, so the replaced recording's
	// files go before the new row can be selected.
	t.Run("removes the replaced recording before writing its row", func(t *testing.T) {
		s := newRedactionServer(t)
		native := filepath.Join(s.dataDir, "debrief")
		require.NoError(t, os.MkdirAll(native, 0o755))
		manifest, err := proto.Marshal(&pbv2.Manifest{Version: uint32(storage.SchemaVersionV2), FrameCount: 1,
			Soldiers: []*pbv2.SoldierDef{{Id: 1, Name: "Earlier player", IsPlayer: true}}})
		require.NoError(t, err)
		require.NoError(t, os.WriteFile(filepath.Join(native, "manifest.pb"), manifest, 0o644))
		replaced := storePlayerOp(t, s.repo, "debrief", "Earlier", "altis", "2026-01-01")

		originalRename := renameUploadFile
		t.Cleanup(func() { renameUploadFile = originalRename })
		originalCleanup := removeUploadStage
		t.Cleanup(func() { removeUploadStage = originalCleanup })
		var quarantinedManifest string
		removeUploadStage = func(stage string) error {
			quarantinedManifest = filepath.Join(stage, "previous-protobuf", "manifest.pb")
			require.FileExists(t, quarantinedManifest)
			return os.ErrPermission
		}
		var rowBeforePublish int64
		renameUploadFile = func(from, to string) error {
			require.NoDirExists(t, native)
			op, err := s.repo.GetByFilename(t.Context(), "debrief")
			require.NoError(t, err)
			rowBeforePublish = op.ID
			return originalRename(from, to)
		}

		require.Equal(t, http.StatusOK, s.upload(t, "debrief", []byte(`{"missionName":"Replacement","events":[]}`)).Code)

		assert.Equal(t, replaced, rowBeforePublish, "the replacement's row is written after the removal")
		assert.NoDirExists(t, native)
		require.FileExists(t, quarantinedManifest, "cleanup failure leaves only the private copy")
		assert.Equal(t, http.StatusNotFound, s.get("/ocap/data/debrief/manifest.pb", "").Code)
		op, err := s.repo.GetByFilename(t.Context(), "debrief")
		require.NoError(t, err)
		assert.NotEqual(t, replaced, op.ID)
	})

	t.Run("preserves neighboring recording directory keyed with .json suffix", func(t *testing.T) {
		s := newRedactionServer(t)
		// Upload filename "debrief.json.json" normalizes to key "debrief.json".
		require.Equal(t, http.StatusOK, s.upload(t, "debrief.json", []byte(`{"missionName":"Neighbor","events":[]}`)).Code)
		neighborDir := filepath.Join(s.dataDir, "debrief.json")
		require.NoError(t, os.MkdirAll(filepath.Join(neighborDir, "chunks"), 0o755))
		manifestBytes, err := proto.Marshal(&pbv2.Manifest{
			Version:    uint32(storage.SchemaVersionV2),
			FrameCount: 10,
			Soldiers:   []*pbv2.SoldierDef{{Id: 1, Name: "Neighbor Soldier"}},
		})
		require.NoError(t, err)
		require.NoError(t, os.WriteFile(filepath.Join(neighborDir, "manifest.pb"), manifestBytes, 0o644))
		chunkBytes := []byte("synthetic-chunk")
		require.NoError(t, os.WriteFile(filepath.Join(neighborDir, "chunks", "0000.pb"), chunkBytes, 0o644))

		// Neighbor manifest and chunk are served before uploading "debrief".
		beforeManifest := s.get("/ocap/data/debrief.json/manifest.pb", "")
		require.Equal(t, http.StatusOK, beforeManifest.Code)
		assert.Equal(t, manifestBytes, beforeManifest.Body.Bytes())
		beforeChunk := s.get("/ocap/data/debrief.json/chunks/0000.pb", "")
		require.Equal(t, http.StatusOK, beforeChunk.Code)
		assert.Equal(t, chunkBytes, beforeChunk.Body.Bytes())

		// Upload "debrief"; its stale plain .json path collides with the
		// neighbor's protobuf directory and must leave that directory untouched.
		require.Equal(t, http.StatusOK, s.upload(t, "debrief", []byte(`{"missionName":"Uploaded Debrief","events":[]}`)).Code)

		afterManifest := s.get("/ocap/data/debrief.json/manifest.pb", "")
		require.Equal(t, http.StatusOK, afterManifest.Code, "neighboring recording manifest must survive upload")
		assert.Equal(t, manifestBytes, afterManifest.Body.Bytes())
		afterChunk := s.get("/ocap/data/debrief.json/chunks/0000.pb", "")
		require.Equal(t, http.StatusOK, afterChunk.Code, "neighboring recording chunk must survive upload")
		assert.Equal(t, chunkBytes, afterChunk.Body.Bytes())

		gotDebrief := s.get("/ocap/data/debrief.json.gz", "")
		require.Equal(t, http.StatusOK, gotDebrief.Code)
		assert.Contains(t, string(responseBody(t, gotDebrief)), "Uploaded Debrief")

		_, err = s.repo.GetByFilename(t.Context(), "debrief.json")
		assert.NoError(t, err)
		_, err = s.repo.GetByFilename(t.Context(), "debrief")
		assert.NoError(t, err)
	})

	t.Run("preserves neighboring plain json file when uploading recording keyed with .json suffix", func(t *testing.T) {
		s := newRedactionServer(t)
		neighborPlain := filepath.Join(s.dataDir, "debrief.json")
		require.NoError(t, os.WriteFile(neighborPlain, []byte(`{"missionName":"Neighbor Plain","events":[]}`), 0o644))
		storePlayerOp(t, s.repo, "debrief", "Neighbor Plain", "altis", "2026-01-01")

		before := s.get("/ocap/data/debrief.json", "")
		require.Equal(t, http.StatusOK, before.Code)
		assert.Contains(t, before.Body.String(), "Neighbor Plain")

		// Uploading "debrief.json" must not treat the neighbor's plain .json
		// file as its own stale protobuf directory, and converting the upload
		// must also refuse to replace that file.
		require.Equal(t, http.StatusOK, s.upload(t, "debrief.json", []byte(`{"missionName":"DotJSON Upload","events":[]}`)).Code)

		err := storage.NewProtobufEngine(s.dataDir).Convert(
			t.Context(),
			filepath.Join(s.dataDir, "debrief.json.json.gz"),
			filepath.Join(s.dataDir, "debrief.json"),
		)
		assert.ErrorContains(t, err, "not a directory")

		after := s.get("/ocap/data/debrief.json", "")
		require.Equal(t, http.StatusOK, after.Code, "neighboring plain .json must survive upload and conversion")
		assert.Contains(t, after.Body.String(), "Neighbor Plain")
		got := s.get("/ocap/data/debrief.json.json.gz", "")
		require.Equal(t, http.StatusOK, got.Code)
		assert.Contains(t, string(responseBody(t, got)), "DotJSON Upload")
	})
}
