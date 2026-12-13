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

func TestManifestExtensionRequiresEveryPreviouslyIndexedArtifact(t *testing.T) {
	const chunk = "chunks/0000.pb"
	const snapshot = "snapshots/1.pb"
	oldManifest := indexArtifact(manifestArtifact, manifestArtifact, 4, []byte("base"))
	oldChunk := indexArtifact(chunk, chunk, 4, []byte("unit"))
	newSidecar := indexArtifact(snapshot, snapshot, 7, []byte("medical"))
	for _, test := range []struct {
		name, manifest, chunk string
		wantExtension         bool
	}{
		{"restored inputs", "base more events", "unit more frames", true},
		{"old chunk absent", "base more events", "", false},
		{"old chunk replaced", "base more events", "different contents", false},
		{"old manifest replaced", "different events", "unit", false},
		{"undeclared extra input", "base", "unit", false},
	} {
		t.Run(test.name, func(t *testing.T) {
			tracker := TrackPlayerIndexArtifacts([]PlayerIndexArtifact{oldManifest, oldChunk})
			tracker.RecordManifest(&Manifest{indexManifestBytes: []byte(test.manifest), manifestDiskLength: len(test.manifest)})
			if test.chunk != "" {
				tracker.record(indexArtifact(chunk, chunk, len(test.chunk), []byte(test.chunk)), []byte(test.chunk))
			}
			tracker.record(newSidecar, []byte("medical"))
			_, matches, extended := tracker.Result()
			assert.Equal(t, test.wantExtension, matches)
			assert.Equal(t, test.wantExtension, extended)
		})
	}
}

func TestPlayerIndexArtifactTracksUnavailableSnapshot(t *testing.T) {
	const sidecar = "snapshots/1.pb"
	first := TrackPlayerIndexArtifacts(nil)
	first.recordUnavailable(sidecar)
	baseline, _, _ := first.Result()
	require.Len(t, baseline, 1)
	assert.Equal(t, int64(unavailableArtifactLength), baseline[0].ByteLength)
	assert.Equal(t, sidecar, baseline[0].Path)

	restored := TrackPlayerIndexArtifacts(baseline)
	data := []byte("medical snapshots")
	restored.record(indexArtifact(sidecar, sidecar, len(data), data), data)
	complete, matches, extended := restored.Result()
	assert.True(t, matches)
	assert.True(t, extended)

	missingAgain := TrackPlayerIndexArtifacts(complete)
	missingAgain.recordUnavailable(sidecar)
	kept, matches, extended := missingAgain.Result()
	assert.True(t, matches)
	assert.False(t, extended)
	assert.Equal(t, complete, kept)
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
