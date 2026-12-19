package server

import (
	"context"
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
	lstatUploadArtifact  = os.Lstat
	removeUploadStage    = os.RemoveAll
)

// uploadStagingDir is where an upload waits until it is checked, under the
// data directory so publishing it is a rename. It may hold a #login password
// until then, so nothing in it is ever served, and no recording may take its
// name.
const (
	uploadStagingDir = ".upload-staging"
	uploadStagedGzip = "recording.json.gz"
)

func makeUploadStage(dataDir string) (string, error) {
	return makeRecordingStage(dataDir, "upload-")
}

// makeRecordingStage creates a directory of its own in the staging area,
// named at random so no other request can find or share it.
func makeRecordingStage(dataDir, prefix string) (string, error) {
	staging := filepath.Join(dataDir, uploadStagingDir)
	if err := os.MkdirAll(staging, 0o700); err != nil {
		return "", err
	}
	return os.MkdirTemp(staging, prefix)
}

// Match Windows aliases as well as exact names. On a case-sensitive filesystem
// this only serializes some otherwise independent operations.
func publicationPaths(filename string) [3]string {
	name := foldText(filename)
	return [3]string{strings.TrimRight(name, ". "), name + ".json", name + ".json.gz"}
}

// The three parameters are the normalized publication paths. Keep one path
// intersection predicate for both upload reservations and recovery invalidation.
const overlappingRecordingPaths = `ocap_fold(rtrim(filename, '. ')) IN (?1, ?2, ?3)
	OR ocap_fold(filename || '.json') IN (?1, ?2, ?3)
	OR ocap_fold(filename || '.json.gz') IN (?1, ?2, ?3)`

// A journal entry left by a failed rollback continues to reserve its paths.
const overlappingUploadSwap = `EXISTS (SELECT 1 FROM upload_swaps WHERE ` + overlappingRecordingPaths + `)`

// publishUpload moves the old artifacts out of the worker's lookup paths before
// committing the replacement row. The recording lock also keeps a chat check
// from rewriting the files while they are being moved or restored.
func (h *Handler) publishUpload(ctx context.Context, stageDir string, op *Operation) (err error) {
	defer h.repoOperation.holdPublication(op.Filename)()
	defer h.holdRecording(op.Filename)()
	stage := filepath.Base(stageDir)
	pending := false
	defer func() {
		if pending {
			if restoreErr := h.repoOperation.restoreUploadSwap(context.WithoutCancel(ctx), h.setting.Data, op.Filename, stage); restoreErr != nil {
				err = errors.Join(err, restoreErr)
				return // retain the stage and journal entry for startup recovery
			}
		}
		cleanUploadStage(stageDir)
	}()

	// This entry survives an interrupted request, including a process exit.
	// The replacement row and the removal of the entry commit together.
	paths := publicationPaths(op.Filename)
	result, err := h.repoOperation.db.ExecContext(ctx, `INSERT INTO upload_swaps (filename, stage)
		SELECT ?4, ?5 WHERE NOT `+overlappingUploadSwap, paths[0], paths[1], paths[2], op.Filename, stage)
	if err != nil {
		return err
	}
	if inserted, _ := result.RowsAffected(); inserted == 0 {
		return errors.New("recording paths are reserved for an interrupted upload")
	}
	pending = true
	for _, file := range uploadArtifacts(h.setting.Data, stageDir, op.Filename) {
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
		}
	}
	if err := renameUploadFile(filepath.Join(stageDir, uploadStagedGzip), filepath.Join(h.setting.Data, op.Filename+".json.gz")); err != nil {
		return err
	}
	if err := h.repoOperation.storeReplacingByFilename(ctx, op, stage); err != nil {
		return err
	}
	pending = false
	return nil
}

type uploadArtifact struct {
	path, backup string
	stat         func(string) (fs.FileInfo, error)
	matches      func(fs.FileInfo) bool
}

func uploadArtifacts(dataDir, stageDir, filename string) []uploadArtifact {
	base := filepath.Join(dataDir, filename)
	// The native path may hold a neighbor's JSON file, and the JSON paths
	// may hold a neighbor's native directory. Preserve a gzip symlink even
	// when its target is absent, since the incoming rename replaces it.
	return []uploadArtifact{
		{base, filepath.Join(stageDir, "previous-protobuf"), statUploadArtifact, fs.FileInfo.IsDir},
		{base + ".json", filepath.Join(stageDir, "previous.json"), statUploadArtifact, func(info fs.FileInfo) bool { return info.Mode().IsRegular() }},
		{base + ".json.gz", filepath.Join(stageDir, "previous.json.gz"), os.Lstat, func(info fs.FileInfo) bool { return !info.IsDir() }},
	}
}

func clearUploadSwap(ctx context.Context, ex execer, filename, stage string) error {
	result, err := ex.ExecContext(ctx, `DELETE FROM upload_swaps WHERE filename = ? AND stage = ?`, filename, stage)
	if err != nil {
		return err
	}
	if rows, err := result.RowsAffected(); err != nil || rows != 1 {
		return fmt.Errorf("swap journal entry was not cleared for %q", filename)
	}
	return nil
}

func (r *RepoOperation) uploadSwapPending(ctx context.Context, filename string) (bool, error) {
	paths := publicationPaths(filename)
	var pending bool
	err := r.db.QueryRowContext(ctx, `SELECT `+overlappingUploadSwap, paths[0], paths[1], paths[2]).Scan(&pending)
	return pending, err
}

// finishUploadSwapRecovery invalidates redaction marks for every row whose
// files overlap the restored paths, then releases the journal reservation in
// the same transaction. The restored files will be checked before serving.
func (r *RepoOperation) finishUploadSwapRecovery(ctx context.Context, filename, stage string) error {
	tx, err := r.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := invalidateUploadSwapRedaction(ctx, tx, filename); err != nil {
		return err
	}
	if err := clearUploadSwap(ctx, tx, filename, stage); err != nil {
		return err
	}
	return tx.Commit()
}

func invalidateUploadSwapRedaction(ctx context.Context, ex execer, filename string) error {
	paths := publicationPaths(filename)
	_, err := ex.ExecContext(ctx, `UPDATE operations SET chat_redaction_revision = 0
		WHERE `+overlappingRecordingPaths, paths[0], paths[1], paths[2])
	return err
}

// restoreUploadSwap is repeatable after an interruption during recovery. The
// incoming gzip stays in the stage until publication installs it. Put it back
// before restoring any old path, so each remaining backup can be moved home
// without obscuring whether the incoming gzip is still installed.
func (r *RepoOperation) restoreUploadSwap(ctx context.Context, dataDir, filename, stage string) error {
	if isInvalidStorageName(filename) || inUploadStaging(dataDir, filename) || !filepath.IsLocal(stage) ||
		isInvalidStorageName(stage) || !strings.HasPrefix(stage, "upload-") {
		return fmt.Errorf("invalid upload swap for %q in %q", filename, stage)
	}
	stageDir := filepath.Join(dataDir, uploadStagingDir, stage)
	info, err := os.Lstat(stageDir)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return fmt.Errorf("upload stage is not a directory: %s", stageDir)
	}
	staged := filepath.Join(stageDir, uploadStagedGzip)
	if _, err := lstatUploadArtifact(staged); errors.Is(err, fs.ErrNotExist) {
		if err := renameUploadArtifact(filepath.Join(dataDir, filename+".json.gz"), staged); err != nil {
			return fmt.Errorf("withdraw incoming upload: %w", err)
		}
	} else if err != nil {
		return err
	}
	var restoreErr error
	for _, file := range uploadArtifacts(dataDir, stageDir, filename) {
		if _, err := lstatUploadArtifact(file.backup); errors.Is(err, fs.ErrNotExist) {
			continue
		} else if err != nil {
			restoreErr = errors.Join(restoreErr, err)
			continue
		}
		if err := renameUploadArtifact(file.backup, file.path); err != nil {
			restoreErr = errors.Join(restoreErr, fmt.Errorf("restore previous recording: %w", err))
		}
	}
	if restoreErr != nil {
		return restoreErr
	}
	return r.finishUploadSwapRecovery(ctx, filename, stage)
}

func (r *RepoOperation) recoverUploadSwaps(ctx context.Context) error {
	release, err := r.reserveStages(true)
	if err != nil {
		return err
	}
	defer release()
	rows, err := r.db.QueryContext(ctx, `SELECT filename, stage FROM upload_swaps`)
	if err != nil {
		return err
	}
	defer rows.Close()
	type uploadSwap struct{ filename, stage string }
	var pending []uploadSwap
	for rows.Next() {
		var swap uploadSwap
		if err := rows.Scan(&swap.filename, &swap.stage); err != nil {
			return err
		}
		pending = append(pending, swap)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	journaled := make(map[string]bool, len(pending))
	for _, swap := range pending {
		journaled[swap.stage] = true
		restore := r.restoreUploadSwap
		if strings.HasPrefix(swap.stage, conversionStagePrefix) {
			restore = r.restoreConversionSwap
		}
		if err := restore(ctx, r.dataDir, swap.filename, swap.stage); err != nil {
			return fmt.Errorf("%q: %w", swap.filename, err)
		}
		cleanUploadStage(filepath.Join(r.dataDir, uploadStagingDir, swap.stage))
	}
	cleanAbandonedConversionStages(r.dataDir, journaled)
	return nil
}

// cleanAbandonedConversionStages removes conversion stage directories left
// behind before PublishConversion inserted a swap journal row (for example,
// after an abrupt exit mid-conversion). Startup calls this after journaled
// swaps are recovered and before new conversions are admitted.
func cleanAbandonedConversionStages(dataDir string, journaled map[string]bool) {
	stagingDir := filepath.Join(dataDir, uploadStagingDir)
	entries, err := os.ReadDir(stagingDir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		name := entry.Name()
		if !strings.HasPrefix(name, conversionStagePrefix) || journaled[name] {
			continue
		}
		cleanUploadStage(filepath.Join(stagingDir, name))
	}
}

func cleanUploadStage(stageDir string) {
	if err := removeUploadStage(stageDir); err != nil {
		slog.Warn("failed to clean up upload stage", "path", stageDir, "error", err)
	}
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
