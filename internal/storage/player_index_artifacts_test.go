package storage

import (
	"crypto/sha256"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestPlayerIndexArtifactPrefix(t *testing.T) {
	const path = "chunks/0000.pb"
	old := indexArtifact(path, path, []byte("base"), []byte("base"))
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
			current := indexArtifact(path, path, data, data)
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
	oldManifest := indexArtifact(manifestArtifact, manifestArtifact, []byte("base"), []byte("base"))
	oldChunk := indexArtifact(chunk, chunk, []byte("unit"), []byte("unit"))
	newSidecar := indexArtifact(snapshot, snapshot, []byte("medical"), []byte("medical"))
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
			manifestBytes := []byte(test.manifest)
			manifestSum := sha256.Sum256(manifestBytes)
			tracker.RecordManifest(&Manifest{indexManifestBytes: manifestBytes, manifestDiskLength: len(manifestBytes), manifestDiskSHA256: manifestSum[:]})
			if test.chunk != "" {
				tracker.record(indexArtifact(chunk, chunk, []byte(test.chunk), []byte(test.chunk)), []byte(test.chunk))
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
	restored.record(indexArtifact(sidecar, sidecar, data, data), data)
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
	got, err := readMovementChunk(path, func(suffix string, diskBytes, raw []byte) {
		observed = indexArtifact(relative, relative+suffix, diskBytes, raw)
	})
	require.NoError(t, err)
	assert.Equal(t, data, got)
	assert.Equal(t, "chunks/0000.pb.gz", observed.DiskPath)
	assert.Equal(t, int64(len(encoded)), observed.DiskLength)
	assert.Equal(t, int64(len(data)), observed.ByteLength)
	assert.False(t, PlayerIndexArtifactsChanged(root, []PlayerIndexArtifact{observed}))

	// Missing DiskSHA256 (e.g., upgraded row from schema 25) forces a recheck.
	withoutDiskDigest := observed
	withoutDiskDigest.DiskSHA256 = nil
	assert.True(t, PlayerIndexArtifactsChanged(root, []PlayerIndexArtifact{withoutDiskDigest}))

	// Read error while hashing on-disk artifact reports changed.
	origRead := readArtifactDisk
	readArtifactDisk = func(string) ([]byte, error) { return nil, errors.New("read failed") }
	assert.True(t, PlayerIndexArtifactsChanged(root, []PlayerIndexArtifact{observed}))
	readArtifactDisk = origRead

	// Same-length different on-disk bytes must be detected as changed.
	mutated := append([]byte(nil), encoded...)
	mutated[len(mutated)-1] ^= 0xff
	require.NoError(t, os.WriteFile(path+".gz", mutated, 0o600))
	assert.True(t, PlayerIndexArtifactsChanged(root, []PlayerIndexArtifact{observed}))

	// Restoring original bytes matches again; adding higher-priority raw file changes it.
	require.NoError(t, os.WriteFile(path+".gz", encoded, 0o600))
	assert.False(t, PlayerIndexArtifactsChanged(root, []PlayerIndexArtifact{observed}))
	require.NoError(t, os.WriteFile(path, append(data, '!'), 0o600))
	assert.True(t, PlayerIndexArtifactsChanged(root, []PlayerIndexArtifact{observed}))
}

func TestManifestArtifact(t *testing.T) {
	_, err := ManifestArtifact(nil)
	assert.ErrorIs(t, err, ErrManifestUnversioned)

	_, err = ManifestArtifact([]byte{0x08, 0x02, 0x12, 0x7f})
	assert.Error(t, err)

	// Valid v1 manifest bytes match RecordManifest output.
	v1Raw := []byte{0x08, 0x01} // version = 1
	art, err := ManifestArtifact(v1Raw)
	require.NoError(t, err)
	assert.Equal(t, manifestArtifact, art.Path)
	assert.Equal(t, int64(len(v1Raw)), art.DiskLength)
	assert.NotEmpty(t, art.DiskSHA256)
	assert.NotEmpty(t, art.SHA256)

	// Empty Manifest has no artifact signature.
	_, ok := (&Manifest{}).manifestArtifact()
	assert.False(t, ok)
}
