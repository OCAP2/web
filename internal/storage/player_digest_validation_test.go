package storage

import (
	"crypto/sha256"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestValidateNativeChunkDigestsRejectsInvalidManifestTables(t *testing.T) {
	validDigest := make([]byte, sha256.Size)
	tests := []struct {
		name     string
		manifest *Manifest
		message  string
	}{
		{
			name: "wrong count",
			manifest: &Manifest{
				Version: 2, ChunkCount: 2, ChunkSHA256: [][]byte{validDigest},
			},
			message: "native chunk digest table does not match the manifest",
		},
		{
			name: "legacy version with digests",
			manifest: &Manifest{
				Version: 1, ChunkCount: 1, ChunkSHA256: [][]byte{validDigest},
			},
			message: "native chunk digest table does not match the manifest",
		},
		{
			name: "wrong digest size",
			manifest: &Manifest{
				Version: 2, ChunkCount: 1, ChunkSHA256: [][]byte{{1}},
			},
			message: "native chunk digest has invalid length",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			err := validateNativeChunkDigests(tt.manifest)
			require.ErrorIs(t, err, ErrIncompletePlayerPositionData)
			require.ErrorContains(t, err, tt.message)
		})
	}
}
