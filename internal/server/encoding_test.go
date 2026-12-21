package server

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/OCAP2/web/internal/storage"
)

func TestAcceptedEncodings(t *testing.T) {
	tests := []struct {
		name   string
		header string
		want   map[string]float64
	}{
		{"empty", "", nil},
		{"single", "gzip", map[string]float64{"gzip": 1}},
		{"list", "gzip, zstd", map[string]float64{"gzip": 1, "zstd": 1}},
		{"qvalues", "gzip;q=0.5, zstd;q=1.0", map[string]float64{"gzip": 0.5, "zstd": 1}},
		{"refusal", "gzip;q=0, zstd", map[string]float64{"gzip": 0, "zstd": 1}},
		{"wildcard", "*", map[string]float64{"*": 1}},
		{"messy spacing", "  gzip ;  q=0.8 ,zstd ", map[string]float64{"gzip": 0.8, "zstd": 1}},
		{"case folded", "GZIP, Zstd", map[string]float64{"gzip": 1, "zstd": 1}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			assert.Equal(t, tt.want, acceptedEncodings(tt.header))
		})
	}
}

func TestAcceptsEncoding(t *testing.T) {
	assert.True(t, acceptsEncoding(acceptedEncodings("zstd"), "zstd"))
	assert.False(t, acceptsEncoding(acceptedEncodings("zstd"), "gzip"))
	assert.True(t, acceptsEncoding(acceptedEncodings("*"), "gzip"), "wildcard allows any coding")
	assert.False(t, acceptsEncoding(acceptedEncodings("gzip;q=0"), "gzip"), "q=0 is a refusal")
	assert.False(t, acceptsEncoding(acceptedEncodings("*;q=0"), "gzip"))
}

func TestDataContentType(t *testing.T) {
	assert.Equal(t, "application/x-protobuf", dataContentType("chunks/0000.pb"))
	assert.Equal(t, "application/x-protobuf", dataContentType("MANIFEST.PB"))
	assert.Equal(t, "", dataContentType("recording.json"))
}

// writeArtifactWithSidecars lays out a file the way the converter does.
func writeArtifactWithSidecars(t *testing.T, dir, name string, payload []byte) string {
	t.Helper()
	path := filepath.Join(dir, name)
	require.NoError(t, storage.WriteArtifact(path, payload))
	return path
}

func protoPayload() []byte {
	return bytes.Repeat([]byte("entity frame state "), 4096)
}

// getData asks the handler for a file under /data, without a server around it.
func getData(h *Handler, urlPath, accept string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodGet, "/data/"+urlPath, nil)
	req.SetPathValue("path", urlPath)
	if accept != "" {
		req.Header.Set("Accept-Encoding", accept)
	}
	rec := httptest.NewRecorder()
	h.GetData(rec, req)
	return rec
}

func TestServePrecompressed_PrefersZstd(t *testing.T) {
	dir := t.TempDir()
	writeArtifactWithSidecars(t, dir, "chunk.pb", protoPayload())

	rec := getData(&Handler{setting: Setting{Data: dir}}, "chunk.pb", "gzip, zstd")
	require.Equal(t, http.StatusOK, rec.Code)
	assert.Equal(t, "zstd", rec.Header().Get("Content-Encoding"))
	assert.Equal(t, "application/x-protobuf", rec.Header().Get("Content-Type"))
	assert.Less(t, rec.Body.Len(), len(protoPayload()), "compressed body is served")
	assert.Equal(t, protoPayload(), responseBody(t, rec))
}

func TestServePrecompressed_FallsBackToGzip(t *testing.T) {
	dir := t.TempDir()
	writeArtifactWithSidecars(t, dir, "chunk.pb", protoPayload())

	rec := getData(&Handler{setting: Setting{Data: dir}}, "chunk.pb", "gzip")
	assert.Equal(t, "gzip", rec.Header().Get("Content-Encoding"))
	assert.Equal(t, protoPayload(), responseBody(t, rec))
}

func TestServePrecompressed_ServesRawWithoutAnAcceptedCoding(t *testing.T) {
	dir := t.TempDir()
	writeArtifactWithSidecars(t, dir, "chunk.pb", protoPayload())

	for _, accept := range []string{"", "br", "zstd;q=0, gzip;q=0"} {
		rec := getData(&Handler{setting: Setting{Data: dir}}, "chunk.pb", accept)
		require.Equal(t, http.StatusOK, rec.Code, accept)
		assert.Empty(t, rec.Header().Get("Content-Encoding"), accept)
		assert.Equal(t, "Accept-Encoding", rec.Header().Get("Vary"), accept)
		assert.Equal(t, protoPayload(), rec.Body.Bytes(), accept)
	}
}

func TestServePrecompressed_ServesRawWhenNoSidecarExists(t *testing.T) {
	dir := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(dir, "legacy.pb"), protoPayload(), 0644))

	rec := getData(&Handler{setting: Setting{Data: dir}}, "legacy.pb", "gzip, zstd")
	require.Equal(t, http.StatusOK, rec.Code)
	assert.Empty(t, rec.Header().Get("Content-Encoding"), "a recording converted before sidecars existed still serves raw")
	assert.Equal(t, protoPayload(), rec.Body.Bytes())
}

// A sidecar left over from an earlier conversion must never be served in place
// of an artifact that has since been rewritten, whichever of them looks newer.
func TestServePrecompressed_IgnoresStaleSidecar(t *testing.T) {
	for name, age := range map[string]time.Duration{"older": -time.Hour, "newer": time.Hour} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			path := writeArtifactWithSidecars(t, dir, "chunk.pb", protoPayload())
			rewritten := append([]byte("rewritten "), protoPayload()...)
			require.NoError(t, os.WriteFile(path, rewritten, 0o644))
			stamp := time.Now().Add(age)
			for _, coding := range storage.PrecompressEncodings {
				require.NoError(t, os.Chtimes(path+storage.PrecompressSuffix[coding], stamp, stamp))
			}

			rec := getData(&Handler{setting: Setting{Data: dir}}, "chunk.pb", "gzip, zstd")
			require.Equal(t, http.StatusOK, rec.Code)
			assert.Empty(t, rec.Header().Get("Content-Encoding"))
			assert.Equal(t, rewritten, rec.Body.Bytes())
			for _, coding := range storage.PrecompressEncodings {
				assert.Equal(t, http.StatusNotFound, getData(&Handler{setting: Setting{Data: dir}}, "chunk.pb"+storage.PrecompressSuffix[coding], "").Code,
					"nor by its own name")
			}
		})
	}
}

func TestNegotiatedPlaybackAfterOrdinarySidecarRepair(t *testing.T) {
	a := newAgentHarness(t, "public")
	a.store(Operation{Filename: "repaired", ConversionStatus: ConversionStatusCompleted})
	chunk := filepath.Join(a.data, "repaired", "chunks", "0000.pb")
	require.NoError(t, os.MkdirAll(filepath.Dir(chunk), 0o755))
	stamp := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	oldBytes := bytes.Repeat([]byte("OLD!"), 512)
	newBytes := bytes.Repeat([]byte("NEW!"), 512)

	require.NoError(t, os.WriteFile(chunk, oldBytes, 0o644))
	require.NoError(t, os.Chtimes(chunk, stamp, stamp))
	// The ordinary conversion writer dates the sidecars when it writes them.
	require.NoError(t, storage.WriteSidecars(chunk, oldBytes))
	for _, coding := range storage.PrecompressEncodings {
		info, err := os.Stat(chunk + storage.PrecompressSuffix[coding])
		require.NoError(t, err)
		require.True(t, info.ModTime().After(stamp))
	}

	request := func(encoding string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "/ocap/data/repaired/chunks/0000.pb", nil)
		req.Header.Set("Accept-Encoding", encoding)
		rec := httptest.NewRecorder()
		a.srv.Mux.ServeHTTP(rec, req)
		require.Equal(t, http.StatusOK, rec.Code)
		return rec
	}
	before := request("gzip")
	require.Equal(t, "gzip", before.Header().Get("Content-Encoding"))
	assert.Equal(t, oldBytes, decodeGzip(t, before.Body.Bytes()))

	require.NoError(t, os.WriteFile(chunk, newBytes, 0o644))
	require.NoError(t, os.Chtimes(chunk, stamp, stamp))
	for _, encoding := range []string{"", "gzip", "zstd", "gzip, zstd"} {
		after := request(encoding)
		assert.Empty(t, after.Header().Get("Content-Encoding"), encoding)
		assert.Equal(t, newBytes, after.Body.Bytes(), encoding)
	}

	// Fresh sidecars for the repaired chunk are usable again.
	require.NoError(t, storage.WriteSidecars(chunk, newBytes))
	after := request("gzip")
	require.Equal(t, "gzip", after.Header().Get("Content-Encoding"))
	assert.Equal(t, newBytes, decodeGzip(t, after.Body.Bytes()))
}
