package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strconv"

	"github.com/go-fuego/fuego"
)

type editOperationRequest struct {
	MissionName string `json:"missionName"`
	Tag         string `json:"tag"`
	Date        string `json:"date"`

	// Focus range fields use json.RawMessage to distinguish
	// "field absent" (don't change) from "field is null" (clear value).
	// Populated manually from raw JSON; not decoded by struct tags.
	FocusStart json.RawMessage `json:"-"`
	FocusEnd   json.RawMessage `json:"-"`

	hasFocusStart bool
	hasFocusEnd   bool
}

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

// decodeEditRequest decodes the JSON body into an editOperationRequest,
// tracking whether focusStart/focusEnd keys were present.
func decodeEditRequest(r *http.Request) (editOperationRequest, error) {
	var req editOperationRequest

	// Decode into a raw map to detect key presence
	var rawMap map[string]json.RawMessage
	if err := json.NewDecoder(r.Body).Decode(&rawMap); err != nil {
		return req, err
	}

	// Decode standard string fields from the raw map
	if v, ok := rawMap["missionName"]; ok {
		if err := json.Unmarshal(v, &req.MissionName); err != nil {
			return req, fmt.Errorf("invalid missionName: %w", err)
		}
	}
	if v, ok := rawMap["tag"]; ok {
		if err := json.Unmarshal(v, &req.Tag); err != nil {
			return req, fmt.Errorf("invalid tag: %w", err)
		}
	}
	if v, ok := rawMap["date"]; ok {
		if err := json.Unmarshal(v, &req.Date); err != nil {
			return req, fmt.Errorf("invalid date: %w", err)
		}
	}

	// Track focus field presence (key exists in JSON, even if value is null)
	if v, ok := rawMap["focusStart"]; ok {
		req.FocusStart = v
		req.hasFocusStart = true
	}
	if v, ok := rawMap["focusEnd"]; ok {
		req.FocusEnd = v
		req.hasFocusEnd = true
	}

	return req, nil
}

// EditOperation updates the editable metadata of an operation.
func (h *Handler) EditOperation(c ContextNoBody) (*Operation, error) {
	id, err := strconv.ParseInt(c.PathParam("id"), 10, 64)
	if err != nil {
		return nil, fuego.BadRequestError{Err: err, Detail: err.Error()}
	}

	req, err := decodeEditRequest(c.Request())
	if err != nil {
		return nil, fuego.BadRequestError{Err: err, Detail: err.Error()}
	}

	// Fetch current to fill in any fields not provided
	current, err := h.repoOperation.GetByID(c.Context(), c.PathParam("id"))
	if err != nil {
		return nil, fuego.NotFoundError{Err: err, Detail: "recording not found"}
	}

	name := req.MissionName
	if name == "" {
		name = current.MissionName
	}
	tag := req.Tag
	date := req.Date
	if date == "" {
		date = current.Date
	}

	// Focus range: only update if the field was present in the JSON body
	focusStart := current.FocusStart
	focusEnd := current.FocusEnd
	if req.hasFocusStart {
		val, ok := parseFocusField(req.FocusStart)
		if !ok {
			return nil, fuego.BadRequestError{Detail: "invalid focusStart"}
		}
		focusStart = val
	}
	if req.hasFocusEnd {
		val, ok := parseFocusField(req.FocusEnd)
		if !ok {
			return nil, fuego.BadRequestError{Detail: "invalid focusEnd"}
		}
		focusEnd = val
	}

	// Validate focus range: both must be present or both absent, and start < end
	if (focusStart == nil) != (focusEnd == nil) {
		return nil, fuego.BadRequestError{Detail: "focusStart and focusEnd must both be present or both absent"}
	}
	if focusStart != nil && focusEnd != nil && *focusStart >= *focusEnd {
		return nil, fuego.BadRequestError{Detail: "focusStart must be less than focusEnd"}
	}

	if err := h.repoOperation.UpdateOperation(c.Context(), id, name, tag, date, focusStart, focusEnd); err != nil {
		return nil, err
	}

	current.MissionName = name
	current.Tag = tag
	current.Date = date
	current.FocusStart = focusStart
	current.FocusEnd = focusEnd

	return current, nil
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

	filename, err := h.resetFailedConversion(c.Context(), id)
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
// filename. The agent API's convert tools share it with RetryConversion.
func (h *Handler) resetFailedConversion(ctx context.Context, id int64) (string, error) {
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

		if err := h.repoOperation.TransitionConversionStatus(ctx, id, ConversionStatusFailed, ConversionStatusPending); err != nil {
			return err
		}
		filename = current.Filename
		return nil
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
	removeRecordingArtifactsExcept(ctx, h.repoOperation, h.setting.Data, filename)
	return nil
}

// removeRecordingArtifactsExcept removes a recording's artifacts while
// preserving any side path that matches another stored recording's exact
// filename (for example, deleting "debrief" while "debrief.json" exists).
func removeRecordingArtifactsExcept(ctx context.Context, repo *RepoOperation, dataDir, filename string) {
	if isInvalidStorageName(filename) || inUploadStaging(dataDir, filename) {
		slog.Warn("refusing to remove recording artifacts for invalid filename", "filename", filename)
		return
	}
	for _, name := range []string{filename + ".json.gz", filename + ".json"} {
		if repo != nil {
			var owned bool
			if err := repo.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM operations WHERE filename = ?)`, name).Scan(&owned); err != nil {
				slog.Warn("failed to check recording artifact ownership", "filename", name, "error", err)
				continue
			}
			if owned {
				continue
			}
		}
		path := filepath.Join(dataDir, name)
		if err := removeRecordingFile(path); err != nil {
			slog.Warn("failed to remove file", "path", path, "error", err)
		}
	}
	path := filepath.Join(dataDir, filename)
	if err := removeRecordingDir(path); err != nil {
		slog.Warn("failed to remove directory", "path", path, "error", err)
	}
}

// removeRecordingArtifacts removes a recording's on-disk data: the
// `<filename>.json.gz` source file, a plain `<filename>.json` and the
// `<filename>/` protobuf directory. Missing paths are not errors; failures are
// logged and ignored (best-effort).
func removeRecordingArtifacts(dataDir, filename string) {
	removeRecordingArtifactsExcept(context.Background(), nil, dataDir, filename)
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

// isRegularFile reports whether path is a regular file.
func isRegularFile(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular()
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
