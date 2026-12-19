package precompresscli

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/OCAP2/web/internal/storage"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestBackfill_SkipsNonArtifactsAndProtectedFiles(t *testing.T) {
	root := t.TempDir()
	recDir := filepath.Join(root, "rec")
	require.NoError(t, os.MkdirAll(filepath.Join(recDir, "chunks"), 0o755))
	require.NoError(t, os.MkdirAll(filepath.Join(recDir, "sub"), 0o755))

	chunk := filepath.Join(recDir, "chunks", "0000.pb")
	extra := filepath.Join(recDir, "extra.pb")
	nested := filepath.Join(recDir, "sub", "other.pb")
	payload := bytes.Repeat([]byte("synthetic protobuf chunk bytes "), 100)
	for _, p := range []string{chunk, extra, nested} {
		require.NoError(t, os.WriteFile(p, payload, 0o644))
	}

	var stdout, stderr bytes.Buffer
	d := testDeps(&stdout, &stderr)
	d.protectedFile = func(string) bool { return false }
	result, err := backfill(t.Context(), recDir, false, false, d)
	require.NoError(t, err)
	assert.Equal(t, 1, result.Stats.Written)
	assert.FileExists(t, chunk+".gz")
	assert.NoFileExists(t, extra+".gz")
	assert.NoFileExists(t, nested+".gz")

	// A protected DB file aliased at a recording artifact path must fail and
	// never produce a sidecar.
	manifest := filepath.Join(recDir, "manifest.pb")
	require.NoError(t, os.WriteFile(manifest, payload, 0o644))
	d.protectedFile = func(p string) bool { return p == manifest }
	result, err = backfill(t.Context(), recDir, false, true, d)
	require.Error(t, err)
	assert.Equal(t, 1, result.Stats.Failed)
	assert.NoFileExists(t, manifest+".gz")
}

func TestBackfill_RewritesEqualMtimeStaleSidecar(t *testing.T) {
	root := t.TempDir()
	chunk := filepath.Join(root, "chunks", "0000.pb")
	require.NoError(t, os.MkdirAll(filepath.Dir(chunk), 0o755))
	stamp := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)

	oldBytes := bytes.Repeat([]byte("AAAA"), 512)
	newBytes := bytes.Repeat([]byte("BBBB"), 512)
	require.Equal(t, len(oldBytes), len(newBytes))

	require.NoError(t, os.WriteFile(chunk, oldBytes, 0o644))
	require.NoError(t, os.Chtimes(chunk, stamp, stamp))
	require.NoError(t, storage.WriteSidecarsAsOf(chunk, oldBytes, stamp))

	// Replace with same size and exact same mtime.
	require.NoError(t, os.WriteFile(chunk, newBytes, 0o644))
	require.NoError(t, os.Chtimes(chunk, stamp, stamp))

	var stdout, stderr bytes.Buffer
	d := testDeps(&stdout, &stderr)
	d.protectedFile = func(string) bool { return false }
	result, err := backfill(t.Context(), root, false, false, d)
	require.NoError(t, err)
	assert.Equal(t, 1, result.Stats.Written)

	match := sidecarMatchesArtifact(storage.EncodingGzip, chunk+".gz", chunk)
	assert.True(t, match)
	assert.False(t, sidecarMatchesArtifact(storage.EncodingGzip, chunk+".missing", chunk))
	assert.False(t, sidecarMatchesArtifact(storage.EncodingGzip, chunk+".gz", chunk+".missing"))
}
