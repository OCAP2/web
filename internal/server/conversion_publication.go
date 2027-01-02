package server

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/OCAP2/web/internal/storage"
	"github.com/gofrs/flock"
)

const (
	conversionStagePrefix    = "conversion-"
	newConversionStagePrefix = conversionStagePrefix + "new-"
	stagedConversion         = "converted-protobuf"
	previousConversion       = "previous-protobuf"
)

// Startup needs an exclusive view from the journal scan through stage cleanup.
// Writers share this OS lock from before stage creation through rollback or
// commit. A crashed process releases its lock without removing the journal.
// The lock file is next to the resolved database file, not the configured
// name: the server and the CLI may spell the same database differently. No
// other process can open an in-memory database, so it needs no lock.
func (r *RepoOperation) reserveStages(recovering bool) (func(), error) {
	if r.dbFile == "" {
		return func() {}, nil
	}
	lock := flock.New(r.dbFile + ".publication.lock")
	acquire := lock.TryRLock
	if recovering {
		acquire = lock.TryLock
	}
	ok, err := acquire()
	if err != nil {
		return nil, fmt.Errorf("lock recording publication: %w", err)
	}
	if !ok {
		return nil, errors.New("recording publication or recovery is active; retry when it finishes")
	}
	return func() { _ = lock.Unlock() }, nil
}

// PublishConversion stages a replacement while the caller holds the recording
// publication reservation. The existing recording is moved only after write
// finishes, and stays playable until then. The shared path journal makes the
// directory swap recoverable until the corresponding recording metadata
// commits.
func (r *RepoOperation) PublishConversion(ctx context.Context, dataDir string, id int64, filename string, write func(string) error) (err error) {
	if isInvalidStorageName(filename) || inUploadStaging(dataDir, filename) {
		return fmt.Errorf("invalid conversion output for %q", filename)
	}
	op, err := r.GetByID(ctx, strconv.FormatInt(id, 10))
	if err != nil {
		return err
	}
	if nativeConversionOutput(dataDir, *op) {
		return errors.New("native v2 recording cannot be replaced by legacy conversion; its files are kept")
	}
	output := filepath.Join(dataDir, filename)
	info, err := os.Lstat(output)
	hasOutput := err == nil
	if hasOutput && !info.IsDir() {
		return storage.ErrOutputNotDirectory
	}
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	prefix := conversionStagePrefix
	if !hasOutput {
		prefix = newConversionStagePrefix
	}
	release, err := r.reserveStages(false)
	if err != nil {
		return err
	}
	defer release()
	stageDir, err := makeRecordingStage(dataDir, prefix)
	if err != nil {
		return err
	}
	recoverable := false
	defer func() {
		if !recoverable {
			cleanUploadStage(stageDir)
		}
	}()
	converted := filepath.Join(stageDir, stagedConversion)
	if err := write(converted); err != nil {
		return err
	}
	manifest, err := storage.NewProtobufEngine(stageDir).GetManifest(ctx, stagedConversion)
	if err != nil {
		return fmt.Errorf("read staged conversion: %w", err)
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	recoverable, err = r.swapConversion(ctx, dataDir, id, filename, stageDir, hasOutput, manifest)
	return err
}

// swapConversion moves a staged conversion into place and commits it, or puts
// the previous copy back. Only this part holds the recording's artifacts, so
// replays are read while a conversion is being written. It reports whether
// the stage has to be kept, for startup to recover a swap that could not be
// rolled back.
func (r *RepoOperation) swapConversion(ctx context.Context, dataDir string, id int64, filename, stageDir string, hasOutput bool, manifest *storage.Manifest) (recoverable bool, err error) {
	defer r.holdArtifacts(filename)()
	stage := filepath.Base(stageDir)
	journaled := false
	defer func() {
		if journaled {
			if restoreErr := r.restoreConversionSwap(context.WithoutCancel(ctx), dataDir, filename, stage); restoreErr != nil {
				recoverable, err = true, errors.Join(err, restoreErr)
			}
		}
	}()
	if _, err := r.db.ExecContext(ctx, `INSERT INTO upload_swaps (filename, stage) VALUES (?, ?)`, filename, stage); err != nil {
		return false, err
	}
	journaled = true
	output := filepath.Join(dataDir, filename)
	if hasOutput {
		if err := renameUploadArtifact(output, filepath.Join(stageDir, previousConversion)); err != nil {
			return false, fmt.Errorf("stage previous conversion: %w", err)
		}
	}
	if err := renameUploadArtifact(filepath.Join(stageDir, stagedConversion), output); err != nil {
		return false, fmt.Errorf("install converted recording: %w", err)
	}
	if err := r.commitConversion(ctx, id, filename, stage, manifest); err != nil {
		return false, err
	}
	journaled = false
	return false, nil
}

// commitConversion ties the new playback metadata to the removal of its
// recovery journal. Until this transaction commits the backup stays recoverable.
func (r *RepoOperation) commitConversion(ctx context.Context, id int64, filename, stage string, manifest *storage.Manifest) error {
	tx, err := r.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	duration := (float64(manifest.EndFrame) + 1) * float64(manifest.CaptureDelayMs) / 1000
	result, err := tx.ExecContext(ctx, `UPDATE operations
		SET storage_format = 'protobuf', conversion_status = ?, schema_version = ?,
		    mission_duration = ?, mission_duration_inferred = 0, chunk_count = ?, stats_revision = 0,
		    server_version = CASE WHEN ? != '' THEN ? ELSE server_version END,
		    server_commit = CASE WHEN ? != '' THEN ? ELSE server_commit END
		WHERE id = ? AND filename = ?`,
		ConversionStatusCompleted, manifest.Version, duration, manifest.ChunkCount,
		manifest.ServerVersion, manifest.ServerVersion,
		manifest.ServerCommit, manifest.ServerCommit,
		id, filename)
	if err != nil {
		return fmt.Errorf("commit conversion metadata: %w", err)
	}
	if rows, _ := result.RowsAffected(); rows == 0 {
		return ErrNotFound
	}
	if err := invalidateUploadSwapRedaction(ctx, tx, filename); err != nil {
		return err
	}
	if err := clearUploadSwap(ctx, tx, filename, stage); err != nil {
		return err
	}
	return tx.Commit()
}

func nativeConversionOutput(dataDir string, op Operation) bool {
	if op.StorageFormat == "protobuf" && op.SchemaVersion >= uint32(storage.SchemaVersionV2) {
		return true
	}
	data, err := os.ReadFile(filepath.Join(dataDir, op.Filename, "manifest.pb"))
	return err == nil && storage.ManifestVersion(data) >= uint64(storage.SchemaVersionV2)
}

// CheckLegacyConversionRetry verifies that a failed recording can be queued
// for legacy conversion. Call while holding the publication reservation.
func CheckLegacyConversionRetry(dataDir string, op Operation) error {
	if nativeConversionOutput(dataDir, op) {
		return errors.New("native v2 recording cannot be replaced by legacy conversion; its files are kept")
	}
	if !recordingDirPresent(filepath.Join(dataDir, op.Filename)) {
		return nil
	}
	_, err := storage.NewJSONEngine(dataDir).ConversionSource(op.Filename, true)
	if err == nil {
		return nil
	}
	if errors.Is(err, os.ErrNotExist) {
		return errors.New("recording has no JSON copy to convert from; its files are kept")
	}
	return errors.New("recording has no readable JSON copy to convert from; its files are kept")
}

func (r *RepoOperation) restoreConversionSwap(ctx context.Context, dataDir, filename, stage string) error {
	if isInvalidStorageName(filename) || inUploadStaging(dataDir, filename) || !filepath.IsLocal(stage) || isInvalidStorageName(stage) {
		return fmt.Errorf("invalid conversion swap for %q in %q", filename, stage)
	}
	stageDir := filepath.Join(dataDir, uploadStagingDir, stage)
	info, err := os.Lstat(stageDir)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return fmt.Errorf("conversion stage is not a directory: %s", stageDir)
	}
	previous := filepath.Join(stageDir, previousConversion)
	_, err = lstatUploadArtifact(previous)
	hasPrevious := err == nil
	if !hasPrevious && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if !hasPrevious && !strings.HasPrefix(stage, newConversionStagePrefix) {
		// The previous copy was never moved or has already been restored.
		return r.finishUploadSwapRecovery(ctx, filename, stage)
	}
	output := filepath.Join(dataDir, filename)
	converted := filepath.Join(stageDir, stagedConversion)
	if _, err := lstatUploadArtifact(converted); errors.Is(err, fs.ErrNotExist) {
		if err := renameUploadArtifact(output, converted); err != nil {
			return fmt.Errorf("withdraw converted recording: %w", err)
		}
	} else if err != nil {
		return err
	}
	if hasPrevious {
		if err := renameUploadArtifact(previous, output); err != nil {
			return fmt.Errorf("restore previous conversion: %w", err)
		}
	}
	return r.finishUploadSwapRecovery(ctx, filename, stage)
}
