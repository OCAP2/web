package ingestion

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestWriteV2ManifestRejectsInvalidChunkDigests(t *testing.T) {
	t.Run("digest count mismatch", func(t *testing.T) {
		flusher, err := NewChunkFlusher(t.TempDir(), 1)
		require.NoError(t, err)
		session := NewSession()
		session.SetChunkFlusher(flusher)

		err = WriteV2Manifest(session, t.TempDir(), 1)
		require.ErrorContains(t, err, "chunk digest count 0 does not match chunk count 1")
	})

	t.Run("missing digest", func(t *testing.T) {
		flusher, err := NewChunkFlusher(t.TempDir(), 1)
		require.NoError(t, err)
		// Model a chunk marked flushed whose digest was not retained.
		flusher.flushedChunks = 1
		session := NewSession()
		session.SetChunkFlusher(flusher)

		err = WriteV2Manifest(session, t.TempDir(), 1)
		require.ErrorContains(t, err, "chunk 0 has no SHA-256 digest")
	})
}
