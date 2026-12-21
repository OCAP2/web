package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strconv"

	"github.com/go-fuego/fuego"
)

// parseFocusField parses a nullable int64 from a json.RawMessage that is known to be present.
// Returns nil for JSON null, or the parsed int64 value.
func parseFocusField(raw json.RawMessage) (*int64, bool) {
	if string(raw) == "null" {
		return nil, true // explicitly null — clear the value
	}
	var v int64
	if err := json.Unmarshal(raw, &v); err != nil {
		return nil, false
	}
	return &v, true
}

// decodeEditRequest decodes the JSON body of an edit. A field that is absent
// stays as it is. So does an empty missionName or date, which every recording
// has; an empty or null tag clears it.
func decodeEditRequest(r *http.Request) (operationEdit, error) {
	var edit operationEdit
	var fields map[string]json.RawMessage
	decoder := json.NewDecoder(r.Body)
	if err := decoder.Decode(&fields); err != nil {
		return edit, err
	}
	if err := decoder.Decode(new(json.RawMessage)); err != io.EOF {
		return edit, errors.New("send exactly one JSON object")
	}
	for _, field := range []struct {
		name      string
		target    **string
		clearable bool
	}{{"missionName", &edit.MissionName, false}, {"tag", &edit.Tag, true}, {"date", &edit.Date, false}} {
		raw, ok := fields[field.name]
		if !ok {
			continue
		}
		var value string
		if err := json.Unmarshal(raw, &value); err != nil {
			return edit, fmt.Errorf("invalid %s: %w", field.name, err)
		}
		if value != "" || field.clearable {
			*field.target = &value
		}
	}
	for _, field := range []struct {
		name   string
		target *focusEdit
	}{{"focusStart", &edit.FocusStart}, {"focusEnd", &edit.FocusEnd}} {
		raw, ok := fields[field.name]
		if !ok {
			continue
		}
		if field.target.Frame, ok = parseFocusField(raw); !ok {
			return edit, fmt.Errorf("invalid %s", field.name)
		}
		field.target.Set = true
	}
	return edit, nil
}

// EditOperation updates the editable metadata of an operation.
func (h *Handler) EditOperation(c ContextNoBody) (*Operation, error) {
	id, err := strconv.ParseInt(c.PathParam("id"), 10, 64)
	if err != nil {
		return nil, fuego.BadRequestError{Err: err, Detail: err.Error()}
	}
	edit, err := decodeEditRequest(c.Request())
	if err != nil {
		return nil, fuego.BadRequestError{Err: err, Detail: err.Error()}
	}
	op, err := h.repoOperation.EditOperation(c.Context(), id, edit)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, fuego.NotFoundError{Err: err, Detail: "recording not found"}
	}
	if errors.Is(err, errFocusRange) {
		return nil, fuego.BadRequestError{Err: err, Detail: err.Error()}
	}
	return op, err
}

// RetryResponse is the response for a retry conversion request.
type RetryResponse struct {
	Status string `json:"status"`
}

// RetryConversion resets a failed operation to pending.
func (h *Handler) RetryConversion(c ContextNoBody) (RetryResponse, error) {
	id, err := strconv.ParseInt(c.PathParam("id"), 10, 64)
	if err != nil {
		return RetryResponse{}, fuego.BadRequestError{Err: err, Detail: err.Error()}
	}

	filename, err := h.resetFailedConversion(c.Context(), id, false)
	if err != nil {
		return RetryResponse{}, err
	}

	// Trigger immediate conversion if available
	if h.conversionTrigger != nil {
		h.conversionTrigger.TriggerConversion(id, filename)
	}

	return RetryResponse{Status: ConversionStatusPending}, nil
}

// resetFailedConversion resets a failed operation to pending and returns its
// filename. The agent API's convert tools share it with RetryConversion. A dry
// run refuses what a reset would refuse and changes nothing.
func (h *Handler) resetFailedConversion(ctx context.Context, id int64, dryRun bool) (string, error) {
	idText := strconv.FormatInt(id, 10)
	op, err := h.repoOperation.GetByID(ctx, idText)
	if err != nil {
		return "", fuego.NotFoundError{Err: err, Detail: "recording not found"}
	}

	// Hold the same locks as DELETE across ownership, journal, source checks,
	// and status reset, so the retry is queued for the row we examined.
	var filename string
	retryErr := func() error {
		defer h.repoOperation.holdPublication(op.Filename)()
		release := h.holdRecording(op.Filename)
		defer release()

		pending, err := h.repoOperation.uploadSwapPending(ctx, op.Filename)
		if err != nil {
			return err
		}
		if pending {
			return fuego.ConflictError{Err: errors.New("recording upload recovery is pending"), Detail: "recording upload recovery is pending"}
		}
		current, err := h.repoOperation.GetByID(ctx, idText)
		if err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return fuego.NotFoundError{Err: err, Detail: "recording not found"}
			}
			return err
		}
		if current.Filename != op.Filename {
			return fuego.ConflictError{Detail: "recording changed while retry was being prepared"}
		}
		if current.ConversionStatus != ConversionStatusFailed {
			return fuego.ConflictError{Detail: "operation is not in failed state"}
		}
		if err := CheckLegacyConversionRetry(h.setting.Data, *current); err != nil {
			return fuego.ConflictError{Detail: err.Error()}
		}
		filename = current.Filename
		if dryRun {
			return nil
		}
		return h.repoOperation.TransitionConversionStatus(ctx, id, ConversionStatusFailed, ConversionStatusPending)
	}()
	return filename, retryErr
}

// DeleteOperation removes an operation from DB and cleans up data files.
func (h *Handler) DeleteOperation(c ContextNoBody) (any, error) {
	id, err := strconv.ParseInt(c.PathParam("id"), 10, 64)
	if err != nil {
		return nil, fuego.BadRequestError{Err: err, Detail: err.Error()}
	}

	ctx := c.Context()
	op, err := h.repoOperation.GetByID(ctx, c.PathParam("id"))
	if err != nil {
		return nil, fuego.NotFoundError{Err: err, Detail: "recording not found"}
	}
	if err := h.deleteRecording(ctx, id, op.Filename); err != nil {
		return nil, err
	}

	c.SetStatus(http.StatusNoContent)
	return nil, nil
}

// deleteRecording removes the operation id, stored as filename, and its data
// files. The agent API's delete tool shares it with DeleteOperation.
func (h *Handler) deleteRecording(ctx context.Context, id int64, filename string) error {
	// Serialize with uploads before taking the recording lock, matching the
	// publication lock order. A failed upload rollback keeps a journal that
	// startup needs in order to restore the prior recording.
	defer h.repoOperation.holdPublication(filename)()
	release := h.holdRecording(filename)
	defer release()
	pending, err := h.repoOperation.uploadSwapPending(ctx, filename)
	if err != nil {
		return err
	}
	if pending {
		return fuego.ConflictError{Err: errors.New("recording upload recovery is pending"), Detail: "recording upload recovery is pending"}
	}
	// Delete DB record first, then clean up files (best-effort, don't fail
	// the request). The locks prevent publication or a check rewriting its
	// files after the removal.
	if err := h.repoOperation.Delete(ctx, id); err != nil {
		return err
	}
	removeRecordingArtifacts(ctx, h.repoOperation, h.setting.Data, filename)
	return nil
}

// removeRecordingArtifacts removes a recording's on-disk data: the
// `<filename>.json.gz` source file, a plain `<filename>.json` and the
// `<filename>/` protobuf directory. Missing paths are not errors; failures are
// logged and ignored (best-effort).
//
// The caller has removed the recording's row: each path is first checked for
// surviving owners, including aliases on case-insensitive disks and legacy
// rows named after a JSON file.
func removeRecordingArtifacts(ctx context.Context, repo *RepoOperation, dataDir, filename string) {
	if isInvalidStorageName(filename) || inUploadStaging(dataDir, filename) {
		slog.Warn("refusing to remove recording artifacts for invalid filename", "filename", filename)
		return
	}
	for _, kind := range []string{"json.gz", "json", "protobuf"} {
		name := filename + orphanSuffix[kind]
		path := filepath.Join(dataDir, name)
		if repo != nil {
			owned, err := repo.artifactOwned(ctx, dataDir, orphanFile{Name: name, Kind: kind, key: filename, path: path})
			if err != nil {
				slog.Warn("failed to check recording artifact ownership", "filename", name, "error", err)
				continue
			}
			if owned {
				continue
			}
		}
		remove := removeRecordingFile
		if kind == "protobuf" {
			remove = removeRecordingDir
		}
		if err := remove(path); err != nil {
			slog.Warn("failed to remove recording artifact", "path", path, "error", err)
		}
	}
}

// removeRecordingFile removes path only when it resolves to a regular file, so
// cleaning up a recording's JSON file cannot delete a separate recording's
// protobuf directory keyed "<filename>.json" or "<filename>.json.gz".
func removeRecordingFile(path string) error {
	info, err := os.Stat(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		return err
	}
	if !info.Mode().IsRegular() {
		return nil
	}
	return os.Remove(path)
}

// recordingDirPresent reports whether removeRecordingDir would remove
// something at path. A stat that fails for another reason than absence
// counts as present, so nothing is removed on a guess.
func recordingDirPresent(path string) bool {
	info, err := os.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return false
	}
	return err != nil || info.IsDir()
}

// removeRecordingDir removes path only when it is a directory, so cleaning up
// a recording keyed "<name>.json" or "<name>.json.gz" cannot delete a
// neighboring recording's JSON file at that path.
func removeRecordingDir(path string) error {
	info, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		return err
	}
	if !info.IsDir() {
		return nil
	}
	return os.RemoveAll(path)
}
