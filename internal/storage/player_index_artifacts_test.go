package storage

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestPlayerIndexArtifactPrefix(t *testing.T) {
	const path = "chunks/0000.pb"
	old := indexArtifact(path, path, 4, []byte("base"))
	for _, test := range []struct {
		name, data        string
		matches, extended bool
	}{
		{"unchanged", "base", true, false},
		{"extension", "base plus", true, true},
		{"shorter", "bas", false, false},
		{"different prefix", "new bytes", false, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			data := []byte(test.data)
			tracker := TrackPlayerIndexArtifacts([]PlayerIndexArtifact{old})
			current := indexArtifact(path, path, len(data), data)
			tracker.record(current, data)
			artifacts, matches, extended := tracker.Result()
			assert.Equal(t, []PlayerIndexArtifact{current}, artifacts)
			assert.Equal(t, test.matches, matches)
			assert.Equal(t, test.extended, extended)
		})
	}
}

func TestPlayerIndexArtifactsUsePreferredChunkCopy(t *testing.T) {
	root := t.TempDir()
	relative := filepath.Join("chunks", "0000.pb")
	path := filepath.Join(root, relative)
	require.NoError(t, os.Mkdir(filepath.Dir(path), 0o700))
	data := []byte("observations")
	encoded, err := compress(EncodingGzip, data)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(path+".gz", encoded, 0o600))
	var observed PlayerIndexArtifact
	got, err := readMovementChunk(path, func(suffix string, diskLength int, raw []byte) {
		observed = indexArtifact(relative, relative+suffix, diskLength, raw)
	})
	require.NoError(t, err)
	assert.Equal(t, data, got)
	assert.Equal(t, "chunks/0000.pb.gz", observed.DiskPath)
	assert.Equal(t, int64(len(encoded)), observed.DiskLength)
	assert.Equal(t, int64(len(data)), observed.ByteLength)
	assert.False(t, PlayerIndexArtifactsChanged(root, []PlayerIndexArtifact{observed}))

	require.NoError(t, os.WriteFile(path, append(data, '!'), 0o600))
	assert.True(t, PlayerIndexArtifactsChanged(root, []PlayerIndexArtifact{observed}))
}
