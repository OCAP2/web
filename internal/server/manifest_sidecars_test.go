package server

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/OCAP2/web/internal/storage"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// manifestBytes is a manifest big enough to carry sidecars.
var manifestBytes = bytes.Repeat([]byte("synthetic manifest "), 200)

// writeManifest stores a manifest with its sidecars and returns its path.
func writeManifest(t *testing.T, data []byte) string {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "rec")
	require.NoError(t, os.MkdirAll(dir, 0o755))
	path := filepath.Join(dir, "manifest.pb")
	require.NoError(t, storage.WriteArtifact(path, data))
	return path
}

// getManifest asks the handler for a manifest file, by name when coding is
// set, and returns the response.
func getManifest(h *Handler, path, coding, accept string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodGet, "/data/rec/manifest.pb", nil)
	if accept != "" {
		req.Header.Set("Accept-Encoding", accept)
	}
	rec := httptest.NewRecorder()
	h.serveManifest(rec, req, path+storage.PrecompressSuffix[coding], coding)
	return rec
}

func TestServeManifest(t *testing.T) {
	t.Run("a sidecar that decodes to the manifest is served, however old", func(t *testing.T) {
		h := &Handler{}
		path := writeManifest(t, manifestBytes)
		old := time.Now().Add(-time.Hour)
		for _, coding := range storage.PrecompressEncodings {
			require.NoError(t, os.Chtimes(path+storage.PrecompressSuffix[coding], old, old))
		}
		for _, coding := range storage.PrecompressEncodings {
			rec := getManifest(h, path, "", coding)
			require.Equal(t, http.StatusOK, rec.Code)
			assert.Equal(t, coding, rec.Header().Get("Content-Encoding"))
			assert.Equal(t, "application/x-protobuf", rec.Header().Get("Content-Type"))
			assert.Equal(t, "Accept-Encoding", rec.Header().Get("Vary"))
			assert.Equal(t, manifestBytes, responseBody(t, rec))
		}
	})

	t.Run("the manifest itself when no sidecar is taken", func(t *testing.T) {
		h := &Handler{}
		path := writeManifest(t, manifestBytes)
		for _, accept := range []string{"", "br", "zstd;q=0, gzip;q=0"} {
			rec := getManifest(h, path, "", accept)
			require.Equal(t, http.StatusOK, rec.Code, accept)
			assert.Empty(t, rec.Header().Get("Content-Encoding"), accept)
			assert.Equal(t, manifestBytes, rec.Body.Bytes(), accept)
		}
	})

	t.Run("a sidecar that does not decode to the manifest is not served", func(t *testing.T) {
		h := &Handler{}
		path := writeManifest(t, manifestBytes)
		require.NoError(t, os.WriteFile(path+".zst", []byte("not zstd"), 0o644))
		require.NoError(t, storage.WriteSidecars(path+".other", append([]byte("other "), manifestBytes...)))
		require.NoError(t, os.Rename(path+".other.gz", path+".gz"))

		for range 2 { // and is not decoded again while neither file changes
			rec := getManifest(h, path, "", "gzip, zstd")
			require.Equal(t, http.StatusOK, rec.Code)
			assert.Empty(t, rec.Header().Get("Content-Encoding"))
			assert.Equal(t, manifestBytes, rec.Body.Bytes())
			for _, coding := range storage.PrecompressEncodings {
				assert.Equal(t, http.StatusNotFound, getManifest(h, path, coding, "").Code, coding)
			}
		}
		h.manifestSidecars.mu.Lock()
		assert.Len(t, h.manifestSidecars.compared, 2)
		h.manifestSidecars.mu.Unlock()
	})

	t.Run("a sidecar is compared again once the manifest changes", func(t *testing.T) {
		h := &Handler{}
		path := writeManifest(t, manifestBytes)
		rec := getManifest(h, path, "", "zstd")
		require.Equal(t, "zstd", rec.Header().Get("Content-Encoding"))

		// Replaced, as a rewrite replaces it, but not its sidecars.
		changed := append([]byte("changed "), manifestBytes...)
		require.NoError(t, os.WriteFile(path+".new", changed, 0o644))
		require.NoError(t, os.Rename(path+".new", path))
		rec = getManifest(h, path, "", "zstd")
		require.Equal(t, http.StatusOK, rec.Code)
		assert.Empty(t, rec.Header().Get("Content-Encoding"))
		assert.Equal(t, changed, rec.Body.Bytes())
	})

	t.Run("a sidecar asked for by name", func(t *testing.T) {
		h := &Handler{}
		path := writeManifest(t, manifestBytes)
		rec := getManifest(h, path, storage.EncodingGzip, "gzip")
		require.Equal(t, http.StatusOK, rec.Code)
		assert.Empty(t, rec.Header().Get("Content-Encoding"), "is the file itself")
		assert.Equal(t, manifestBytes, decodeGzip(t, rec.Body.Bytes()))
	})

	t.Run("what is missing or not a file is not found", func(t *testing.T) {
		h := &Handler{}
		path := writeManifest(t, manifestBytes)
		require.NoError(t, os.Remove(path+".gz"))
		assert.Equal(t, http.StatusNotFound, getManifest(h, path, storage.EncodingGzip, "").Code, "a sidecar that is not there")

		require.NoError(t, os.Remove(path+".zst"))
		require.NoError(t, os.Mkdir(path+".zst", 0o755))
		assert.Equal(t, http.StatusNotFound, getManifest(h, path, storage.EncodingZstd, "").Code, "a sidecar that is a directory")
		rec := getManifest(h, path, "", "zstd")
		require.Equal(t, http.StatusOK, rec.Code)
		assert.Empty(t, rec.Header().Get("Content-Encoding"), "the manifest stands in for it")

		require.NoError(t, os.Remove(path))
		for _, coding := range []string{"", storage.EncodingGzip} {
			assert.Equal(t, http.StatusNotFound, getManifest(h, path, coding, "").Code, "no manifest, asked for as %q", coding)
		}
		require.NoError(t, os.Mkdir(path, 0o755))
		assert.Equal(t, http.StatusNotFound, getManifest(h, path, "", "").Code, "a manifest that is a directory")
	})
}

func TestUnchangedFile(t *testing.T) {
	dir := t.TempDir()
	stat := func(name string) os.FileInfo {
		t.Helper()
		info, err := os.Stat(filepath.Join(dir, name))
		require.NoError(t, err)
		return info
	}
	require.NoError(t, os.WriteFile(filepath.Join(dir, "a"), []byte("one"), 0o644))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "b"), []byte("one"), 0o644))
	before := stat("a")
	assert.True(t, unchangedFile(before, stat("a")))
	assert.False(t, unchangedFile(before, stat("b")), "another file")

	require.NoError(t, os.WriteFile(filepath.Join(dir, "a"), []byte("three"), 0o644))
	assert.False(t, unchangedFile(before, stat("a")), "a file grown")
	later := before.ModTime().Add(time.Minute)
	require.NoError(t, os.WriteFile(filepath.Join(dir, "a"), []byte("two"), 0o644))
	require.NoError(t, os.Chtimes(filepath.Join(dir, "a"), later, later))
	assert.False(t, unchangedFile(before, stat("a")), "a file written again at the same size")
}
