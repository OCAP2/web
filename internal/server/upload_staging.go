package server

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
)

var (
	renameUploadArtifact = os.Rename
	statUploadArtifact   = os.Stat
	removeUploadStage    = os.RemoveAll
)

// uploadStagingDir is where an upload waits until it is checked, under the
// data directory so publishing it is a rename. It may hold a #login password
// until then, so nothing in it is ever served, and no recording may take its
// name.
const uploadStagingDir = ".upload-staging"

// makeUploadStage creates a directory of its own for one upload in the
// staging area, named at random so no other request can find or share it.
func makeUploadStage(dataDir string) (string, error) {
	dir := filepath.Join(dataDir, uploadStagingDir, "upload-"+rand.Text())
	return dir, os.MkdirAll(dir, 0o700)
}

// publishUpload moves the old artifacts out of the worker's lookup paths before
// committing the replacement row. The recording lock also keeps a chat check
// from rewriting the files while they are being moved or restored.
func (h *Handler) publishUpload(ctx context.Context, staged string, op *Operation) (err error) {
	defer h.repoOperation.holdPublication(op.Filename)()
	defer h.holdRecording(op.Filename)()
	stageDir := filepath.Dir(staged)
	base := filepath.Join(h.setting.Data, op.Filename)
	gzipPath := base + ".json.gz"
	type artifact struct {
		path, backup string
		stat         func(string) (fs.FileInfo, error)
		matches      func(fs.FileInfo) bool
	}
	// The native path may hold a neighbor's JSON file, and the JSON paths
	// may hold a neighbor's native directory. The gzip rename must also
	// preserve an existing link, even when its target is absent.
	artifacts := []artifact{
		{base, filepath.Join(stageDir, "previous-protobuf"), statUploadArtifact, fs.FileInfo.IsDir},
		{base + ".json", filepath.Join(stageDir, "previous.json"), statUploadArtifact, func(info fs.FileInfo) bool { return info.Mode().IsRegular() }},
		{gzipPath, filepath.Join(stageDir, "previous.json.gz"), os.Lstat, func(info fs.FileInfo) bool { return !info.IsDir() }},
	}
	var saved []artifact
	var installed bool
	defer func() {
		if err == nil {
			if cleanupErr := removeUploadStage(stageDir); cleanupErr != nil {
				slog.Warn("failed to remove superseded upload artifacts", "path", stageDir, "error", cleanupErr)
			}
			return
		}
		if installed {
			err = errors.Join(err, renameUploadArtifact(gzipPath, staged))
		}
		for i := len(saved) - 1; i >= 0; i-- {
			file := saved[i]
			err = errors.Join(err, renameUploadArtifact(file.backup, file.path))
		}
		// The caller removes the staging directory only if it is empty, so a
		// failed restore leaves the original artifact available for recovery.
	}()

	for _, file := range artifacts {
		info, err := file.stat(file.path)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		if file.matches(info) {
			if err := renameUploadArtifact(file.path, file.backup); err != nil {
				return fmt.Errorf("stage previous recording: %w", err)
			}
			saved = append(saved, file)
		}
	}
	if err := renameUploadFile(staged, gzipPath); err != nil {
		return err
	}
	installed = true
	return h.repoOperation.StoreReplacingByFilename(ctx, op)
}

// inUploadStaging reports whether urlPath, under the data directory, lies in
// the upload staging area. The filesystem decides rather than the name: a
// disk that ignores case also finds the area by another case, and Windows by
// a name with dots or spaces after it, or by its 8.3 short name.
func inUploadStaging(dataDir, urlPath string) bool {
	first, _, _ := strings.Cut(strings.TrimPrefix(urlPath, "/"), "/")
	if first == "" {
		return false
	}
	staging, err := os.Stat(filepath.Join(dataDir, uploadStagingDir))
	if err != nil {
		return false // nothing is staged
	}
	entry, err := os.Stat(filepath.Join(dataDir, first))
	return err == nil && os.SameFile(staging, entry)
}
