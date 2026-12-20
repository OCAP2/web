package server

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	jsonv2 "encoding/json/v2"
	"errors"
	"log/slog"
	"net/http"
	"path/filepath"
	"strings"
	"time"

	"github.com/OCAP2/web/internal/ingestion"
	"github.com/OCAP2/web/internal/storage"
)

// v2DownloadSlots bounds concurrent v2-to-v1 exports. Each export rebuilds the
// whole legacy document in memory, so parallel downloads of a long mission
// could exhaust the process. The slot is released before the response is sent.
var v2DownloadSlots = make(chan struct{}, 1)

// v2DownloadTestHooks.beforeWait runs before a download waits for an export slot.
var v2DownloadTestHooks struct{ beforeWait, beforeExport func() }

func (h *Handler) serveV2AsV1Download(w http.ResponseWriter, r *http.Request, urlPath string) bool {
	filename := strings.TrimSuffix(strings.TrimPrefix(urlPath, "/"), ".json.gz")
	if h.repoOperation == nil || isInvalidStorageName(filename) {
		return false
	}
	op, err := h.repoOperation.GetByFilename(r.Context(), filename)
	if err != nil || op.StorageFormat != "protobuf" || op.SchemaVersion != uint32(storage.SchemaVersionV2) || op.ConversionStatus != ConversionStatusCompleted {
		return false
	}
	if id := requestedRecording(r); id != nil && *id != op.ID {
		dataUnavailable(w, filename, errRetiredRecording)
		return true
	}

	recordingDir := filepath.Join(h.setting.Data, filename)
	manifest := filepath.Join(recordingDir, manifestName)
	source := openFile(manifest)
	source.file.Close()
	if source.err != nil {
		return false
	}
	if r.Method == http.MethodHead {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Content-Encoding", "gzip")
		w.WriteHeader(http.StatusOK)
		return true
	}

	if hook := v2DownloadTestHooks.beforeWait; hook != nil {
		hook()
	}
	select {
	case v2DownloadSlots <- struct{}{}:
	case <-r.Context().Done():
		return true // the client is gone
	}
	// A rollback can restore the same manifest inode after briefly hiding
	// optional snapshots. Keep the directory in place for all file reads.
	release := h.holdRecording(filename)
	if hook := v2DownloadTestHooks.beforeExport; hook != nil {
		hook()
	}
	compressed, err := exportV2AsV1Gzip(r, recordingDir)
	release()
	<-v2DownloadSlots
	// A replacement may have committed while the download waited for its slot.
	if _, stateErr := h.settledPublication(r, filename); stateErr != nil || !stillNames(manifest, source.info) {
		dataUnavailable(w, filename, errors.Join(errReplacedWhileRead, stateErr, err))
		return true
	}
	if err != nil {
		slog.Warn("cannot generate recording download", "recording", filename, "error", err)
		dataFailed(w, "recording download unavailable", http.StatusInternalServerError)
		return true
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Content-Encoding", "gzip")
	w.Header().Set("Etag", etagFor(compressed))
	http.ServeContent(w, r, filename+".json.gz", time.Time{}, bytes.NewReader(compressed))
	return true
}

func exportV2AsV1Gzip(r *http.Request, recordingDir string) ([]byte, error) {
	export, err := ingestion.ExportV2AsV1JSON(r.Context(), recordingDir)
	if err != nil {
		return nil, err
	}
	var compressed bytes.Buffer
	encoder := gzip.NewWriter(&compressed)
	encodeErr := jsonv2.MarshalWrite(encoder, export, json.DefaultOptionsV1())
	err = errors.Join(encodeErr, encoder.Close()) // Close flushes the gzip trailer
	return compressed.Bytes(), err
}
