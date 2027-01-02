package storage

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

var readArtifactDisk = os.ReadFile

const manifestArtifact = "manifest.pb"

// unavailableArtifactLength marks a declared input that produced no usable bytes.
const unavailableArtifactLength = -1

// PlayerIndexArtifact describes the bytes used for one indexed artifact and
// the on-disk copy to check for changes. SHA256 hashes the decoded bytes while
// DiskSHA256 hashes the raw on-disk file so same-size compressed restores are
// detected without decompressing.
type PlayerIndexArtifact struct {
	Path       string
	DiskPath   string
	DiskLength int64
	DiskSHA256 []byte
	ByteLength int64
	SHA256     []byte
}

// PlayerIndexArtifacts observes the exact bytes read during one index pass.
type PlayerIndexArtifacts struct {
	previous         map[string]PlayerIndexArtifact
	current          []PlayerIndexArtifact
	matches          int
	grew             bool
	manifestExtended bool
}

func TrackPlayerIndexArtifacts(previous []PlayerIndexArtifact) *PlayerIndexArtifacts {
	tracker := &PlayerIndexArtifacts{previous: make(map[string]PlayerIndexArtifact, len(previous))}
	for _, artifact := range previous {
		tracker.previous[artifact.Path] = artifact
	}
	return tracker
}

func indexArtifact(path, diskPath string, diskBytes, data []byte) PlayerIndexArtifact {
	diskDigest := sha256.Sum256(diskBytes)
	digest := sha256.Sum256(data)
	return PlayerIndexArtifact{
		Path:       filepath.ToSlash(path),
		DiskPath:   filepath.ToSlash(diskPath),
		DiskLength: int64(len(diskBytes)),
		DiskSHA256: diskDigest[:],
		ByteLength: int64(len(data)),
		SHA256:     digest[:],
	}
}

func (m *Manifest) manifestArtifact() (PlayerIndexArtifact, bool) {
	if len(m.indexManifestBytes) == 0 {
		return PlayerIndexArtifact{}, false
	}
	digest := sha256.Sum256(m.indexManifestBytes)
	return PlayerIndexArtifact{
		Path:       manifestArtifact,
		DiskPath:   manifestArtifact,
		DiskLength: int64(m.manifestDiskLength),
		DiskSHA256: m.manifestDiskSHA256,
		ByteLength: int64(len(m.indexManifestBytes)),
		SHA256:     digest[:],
	}, true
}

// ManifestArtifact computes the player-index artifact signature for a
// serialized v1 or v2 protobuf manifest, matching what RecordManifest records.
func ManifestArtifact(data []byte) (PlayerIndexArtifact, error) {
	manifest, err := parseManifestBytes(data)
	if err != nil {
		return PlayerIndexArtifact{}, err
	}
	artifact, _ := manifest.manifestArtifact()
	return artifact, nil
}

func (t *PlayerIndexArtifacts) RecordManifest(manifest *Manifest) {
	if artifact, ok := manifest.manifestArtifact(); ok {
		t.record(artifact, manifest.indexManifestBytes)
	}
}

func (t *PlayerIndexArtifacts) recordUnavailable(path string) {
	path = filepath.ToSlash(path)
	if old, exists := t.previous[path]; exists {
		// Keep any evidence from an earlier usable read. A temporary outage
		// must not make it possible to replace those bytes with a different file.
		t.record(old, nil)
		return
	}
	t.record(PlayerIndexArtifact{Path: path, DiskPath: path, DiskLength: unavailableArtifactLength,
		DiskSHA256: []byte{}, ByteLength: unavailableArtifactLength, SHA256: []byte{}}, nil)
}

func (t *PlayerIndexArtifacts) record(artifact PlayerIndexArtifact, data []byte) {
	t.current = append(t.current, artifact)
	old, exists := t.previous[artifact.Path]
	if !exists {
		return
	}
	if artifact.ByteLength == old.ByteLength && bytes.Equal(artifact.SHA256, old.SHA256) {
		delete(t.previous, artifact.Path)
		t.matches++
		return
	}
	if old.ByteLength == unavailableArtifactLength {
		delete(t.previous, artifact.Path)
		t.matches++
		t.grew = true
		return
	}
	if old.ByteLength < 0 || old.ByteLength >= int64(len(data)) {
		return
	}
	prefix := sha256.Sum256(data[:old.ByteLength])
	if bytes.Equal(prefix[:], old.SHA256) {
		delete(t.previous, artifact.Path)
		t.matches++
		t.grew = true
		t.manifestExtended = t.manifestExtended || artifact.Path == manifestArtifact
	}
}

// Result checks that every previously indexed file matches or extends its
// baseline. A previously unavailable file can now contribute observations.
// Only a proven manifest extension can introduce undeclared inputs.
func (t *PlayerIndexArtifacts) Result() (artifacts []PlayerIndexArtifact, matches, extended bool) {
	matches = len(t.previous) == 0 && (t.matches == len(t.current) || t.manifestExtended)
	return t.current, matches, matches && t.grew
}

// PlayerIndexArtifactsChanged avoids decoding an unchanged ready recording.
// It uses the same raw/zstd/gzip preference as the chunk reader and compares
// the raw on-disk digest so a same-size compressed restore is detected.
func PlayerIndexArtifactsChanged(root string, artifacts []PlayerIndexArtifact) bool {
	for _, artifact := range artifacts {
		path := filepath.Join(root, filepath.FromSlash(artifact.Path))
		info, err := os.Stat(path)
		if strings.HasPrefix(artifact.Path, "chunks/") && errors.Is(err, fs.ErrNotExist) {
			for _, encoding := range PrecompressEncodings {
				path = filepath.Join(root, filepath.FromSlash(artifact.Path)+PrecompressSuffix[encoding])
				info, err = os.Stat(path)
				if !errors.Is(err, fs.ErrNotExist) {
					break
				}
			}
		}
		if err != nil || !info.Mode().IsRegular() || info.Size() != artifact.DiskLength ||
			path != filepath.Join(root, filepath.FromSlash(artifact.DiskPath)) || len(artifact.DiskSHA256) == 0 {
			return true
		}
		raw, err := readArtifactDisk(path)
		if err != nil {
			return true
		}
		digest := sha256.Sum256(raw)
		if !bytes.Equal(digest[:], artifact.DiskSHA256) {
			return true
		}
	}
	return false
}
