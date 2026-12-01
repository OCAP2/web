package server

import (
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/OCAP2/web/internal/storage"
	pbv2 "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
	"github.com/go-fuego/fuego"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/proto"
)

const leakedPassword = "synthetic-password"

func TestChatRecording(t *testing.T) {
	for urlPath, want := range map[string]string{
		"/rec.json.gz":             "rec",
		"/rec.json":                "rec",
		"/rec/manifest.pb":         "rec",
		"/rec/manifest.pb.zst":     "rec",
		"/rec/manifest.json":       "rec",
		"/rec/chunks/0000.pb":      "",
		"/rec/players/1.pb":        "",
		"/a/b/manifest.pb":         "",
		"/.json":                   "",
		"/rec.pb":                  "",
		"/rec/snapshot_manifest.x": "",
	} {
		name, ok := chatRecording(urlPath)
		assert.Equal(t, want, name, urlPath)
		assert.Equal(t, want != "", ok, urlPath)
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

// recordingRedactor counts the recordings it is asked to mask.
func recordingRedactor(t *testing.T, repo *RepoOperation, changed bool, err error) (*ChatRedactor, *[]string) {
	t.Helper()
	var calls []string
	c := NewChatRedactor(repo, t.TempDir())
	c.redact = func(_ string, filename string) (bool, error) {
		calls = append(calls, filename)
		return changed, err
	}
	return c, &calls
}

func TestChatRedactorEnsure(t *testing.T) {
	ctx := t.Context()

	t.Run("masks once, then trusts the mark", func(t *testing.T) {
		repo := newPlayersRepo(t)
		storePlayerOp(t, repo, "rec", "Rec", "altis", "2026-01-01")
		c, calls := recordingRedactor(t, repo, true, nil)
		require.NoError(t, c.Ensure(ctx, "rec"))
		require.NoError(t, c.Ensure(ctx, "rec"))
		assert.Equal(t, []string{"rec"}, *calls)
	})

	t.Run("a file without a row is masked every time", func(t *testing.T) {
		c, calls := recordingRedactor(t, newPlayersRepo(t), false, nil)
		require.NoError(t, c.Ensure(ctx, "orphan"))
		require.NoError(t, c.Ensure(ctx, "orphan"))
		assert.Equal(t, []string{"orphan", "orphan"}, *calls)
	})

	t.Run("a failed mask is not marked", func(t *testing.T) {
		repo := newPlayersRepo(t)
		storePlayerOp(t, repo, "rec", "Rec", "altis", "2026-01-01")
		c, _ := recordingRedactor(t, repo, false, errors.New("disk failed"))
		assert.ErrorContains(t, c.Ensure(ctx, "rec"), "disk failed")
		revision, _, err := repo.ChatRedactionRevision(ctx, "rec")
		require.NoError(t, err)
		assert.Zero(t, revision)
	})

	t.Run("the database cannot be read", func(t *testing.T) {
		repo := newPlayersRepo(t)
		c, calls := recordingRedactor(t, repo, false, nil)
		require.NoError(t, repo.Close())
		assert.Error(t, c.Ensure(ctx, "rec"))
		assert.Empty(t, *calls, "nothing is masked or served on a guess")
	})
}

func TestChatRedactorBackfill(t *testing.T) {
	t.Run("checks every unmarked recording and goes on after a failure", func(t *testing.T) {
		repo := newPlayersRepo(t)
		storePlayerOp(t, repo, "first", "First", "altis", "2026-01-01")
		storePlayerOp(t, repo, "second", "Second", "altis", "2026-01-02")
		c, calls := recordingRedactor(t, repo, false, nil)
		c.redact = func(_ string, filename string) (bool, error) {
			*calls = append(*calls, filename)
			if filename == "first" {
				return false, errors.New("unreadable")
			}
			return false, nil
		}
		c.Backfill(t.Context())
		assert.Equal(t, []string{"first", "second"}, *calls)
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
		c.redact = func(_ string, filename string) (bool, error) {
			*calls = append(*calls, filename)
			cancel()
			return false, nil
		}
		c.Backfill(ctx)
		assert.Equal(t, []string{"first"}, *calls)
	})

	t.Run("select failure", func(t *testing.T) {
		repo := newPlayersRepo(t)
		c, calls := recordingRedactor(t, repo, false, nil)
		require.NoError(t, repo.Close())
		c.Backfill(t.Context())
		assert.Empty(t, *calls)
	})
}

// storeLeakyRecording lays out a native v2 recording saved before ingestion
// masked chat: a manifest with precompressed sidecars and its v1 copy, both
// holding a #login password.
func storeLeakyRecording(t *testing.T, dataDir, filename string) {
	t.Helper()
	manifest := &pbv2.Manifest{Version: 2, FrameCount: 10, Events: []*pbv2.Event{
		{FrameNum: 2, Event: &pbv2.Event_Chat{Chat: &pbv2.ChatEvent{Message: "#login " + leakedPassword, FromName: "Nosey", Channel: "Global"}}},
	}}
	for i := range 200 {
		manifest.Soldiers = append(manifest.Soldiers, &pbv2.SoldierDef{Id: uint32(i), Name: "Rifleman"})
	}
	data, err := proto.Marshal(manifest)
	require.NoError(t, err)
	require.NoError(t, os.MkdirAll(filepath.Join(dataDir, filename), 0o755))
	require.NoError(t, storage.WriteArtifact(filepath.Join(dataDir, filename, "manifest.pb"), data))

	var copyJSON bytes.Buffer
	gz := gzip.NewWriter(&copyJSON)
	_, err = gz.Write([]byte(`{"worldName":"altis","events":[[2,"chat","#login ` + leakedPassword + `","Nosey","Global"]]}`))
	require.NoError(t, err)
	require.NoError(t, gz.Close())
	require.NoError(t, os.WriteFile(filepath.Join(dataDir, filename+".json.gz"), copyJSON.Bytes(), 0o644))
}

// A recording stored before masking never reaches a client with its password,
// in any of the files and encodings that carry its chat.
func TestStoredPasswordsNeverLeaveTheServer(t *testing.T) {
	dir := t.TempDir()
	dataDir := filepath.Join(dir, "data")
	storeLeakyRecording(t, dataDir, "leaky")
	require.NoError(t, os.MkdirAll(filepath.Join(dataDir, "broken"), 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(dataDir, "broken", "manifest.pb"), []byte{0x08, 0x02, 0xff}, 0o644))

	repo, err := NewRepoOperation(filepath.Join(dir, "operations.db"))
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, repo.Close()) })
	storePlayerOp(t, repo, "leaky", "Leaky", "altis", "2026-01-01")

	for _, sub := range []string{"markers", "ammo"} {
		require.NoError(t, os.MkdirAll(filepath.Join(dir, sub), 0o755))
	}
	repoMarker, err := NewRepoMarker(filepath.Join(dir, "markers"))
	require.NoError(t, err)
	repoAmmo, err := NewRepoAmmo(filepath.Join(dir, "ammo"))
	require.NoError(t, err)
	setting := Setting{
		PrefixURL: "/ocap", Secret: "synthetic-test-secret", Data: dataDir,
		Auth: Auth{Mode: "password", SessionTTL: time.Hour},
	}
	srv := fuego.NewServer(fuego.WithoutStartupMessages(), fuego.WithoutAutoGroupTags(), fuego.WithSecurity(OpenAPISecuritySchemes))
	NewHandler(srv, repo, repoMarker, repoAmmo, setting, WithChatRedactor(NewChatRedactor(repo, dataDir)))
	viewer, err := NewJWTManager(setting.Secret, setting.Auth.SessionTTL).Create("synthetic-viewer", WithRole("viewer"))
	require.NoError(t, err)

	get := func(path, encoding string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.Header.Set("Authorization", "Bearer "+viewer)
		if encoding != "" {
			req.Header.Set("Accept-Encoding", encoding)
		}
		rec := httptest.NewRecorder()
		srv.Mux.ServeHTTP(rec, req)
		return rec
	}
	manifestChat := func(t *testing.T, data []byte) string {
		t.Helper()
		var m pbv2.Manifest
		require.NoError(t, proto.Unmarshal(data, &m))
		return m.Events[0].GetChat().Message
	}

	rec := get("/ocap/data/leaky.json.gz", "")
	require.Equal(t, http.StatusOK, rec.Code)
	copyJSON := string(decodeGzip(t, rec.Body.Bytes()))
	assert.NotContains(t, copyJSON, leakedPassword, "the stored v1 copy is served masked")
	assert.Contains(t, copyJSON, `"#login ********"`)

	for _, encoding := range []string{"", "gzip", "zstd"} {
		rec = get("/ocap/data/leaky/manifest.pb", encoding)
		require.Equal(t, http.StatusOK, rec.Code, encoding)
		body := rec.Body.Bytes()
		switch rec.Header().Get("Content-Encoding") {
		case "gzip":
			body = decodeGzip(t, body)
		case "zstd":
			body = decodeZstd(t, body)
		}
		assert.Equal(t, "#login ********", manifestChat(t, body), "manifest with Accept-Encoding %q", encoding)
	}
	rec = get("/ocap/data/leaky/manifest.pb.zst", "")
	require.Equal(t, http.StatusOK, rec.Code)
	assert.Equal(t, "#login ********", manifestChat(t, decodeZstd(t, rec.Body.Bytes())), "a sidecar asked for by name")

	revision, _, err := repo.ChatRedactionRevision(t.Context(), "leaky")
	require.NoError(t, err)
	assert.Equal(t, CurrentChatRedactionRevision, revision)

	assert.Equal(t, http.StatusServiceUnavailable, get("/ocap/data/broken/manifest.pb", "").Code,
		"a recording that cannot be checked is not served")
}
