package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/OCAP2/web/internal/maptool"
	"github.com/go-fuego/fuego"
)

type mtTempFile interface {
	io.ReadWriteCloser
	Name() string
}

var (
	mtCreateTemp   = func(dir, pat string) (mtTempFile, error) { return os.CreateTemp(dir, pat) }
	mtMkdirTemp    = os.MkdirTemp
	mtCopy         = io.Copy
	mtSSEHeartbeat = 15 * time.Second
)

// maptoolConfig holds the maptool-specific configuration for the handler.
type maptoolConfig struct {
	tools   maptool.ToolSet
	mapsDir string
}

// MapToolHealthCheck represents a single health check result.
type MapToolHealthCheck struct {
	ID    string `json:"id"`
	Label string `json:"label"`
	OK    bool   `json:"ok"`
	Error string `json:"error,omitempty"`
}

// getMapToolHealth returns a health check for the maptool environment.
func (h *Handler) getMapToolHealth(c ContextNoBody) ([]MapToolHealthCheck, error) {
	checks := []MapToolHealthCheck{}

	// Check maps directory writability
	writable := true
	var writeErr string
	f, err := os.CreateTemp(h.maptoolCfg.mapsDir, ".health-check-*")
	if err != nil {
		writable = false
		writeErr = err.Error()
	} else {
		name := f.Name()
		f.Close()
		os.Remove(name)
	}
	check := MapToolHealthCheck{
		ID:    "maps_writable",
		Label: "Maps directory writable",
		OK:    writable,
	}
	if !writable {
		check.Error = writeErr
	}
	checks = append(checks, check)

	return checks, nil
}

// getMapToolTools returns detected tool availability.
func (h *Handler) getMapToolTools(c ContextNoBody) (maptool.ToolSet, error) {
	return h.maptoolCfg.tools, nil
}

// getMapToolMaps returns the list of installed maps.
func (h *Handler) getMapToolMaps(c ContextNoBody) ([]maptool.MapInfo, error) {
	maps, err := maptool.ScanMaps(h.maptoolCfg.mapsDir)
	if err != nil {
		return nil, fuego.InternalServerError{Err: err, Detail: "failed to scan maps"}
	}
	return maps, nil
}

// removeMapDir deletes the map directory name inside root, which keeps the
// deletion inside the maps directory; tests replace it to simulate failure.
var removeMapDir = func(root *os.Root, name string) error { return root.RemoveAll(name) }

// deleteMapToolMap removes a map directory.
func (h *Handler) deleteMapToolMap(c ContextNoBody) (any, error) {
	if err := h.deleteMap(c.PathParam("name")); err != nil {
		return nil, err
	}
	c.SetStatus(http.StatusNoContent)
	return nil, nil
}

// deleteMap removes an installed map: a directory directly inside the maps
// directory, as the map list shows it. A nested path, a link or any other
// file is refused, and the removal runs inside the maps directory, so it
// cannot reach past it through a link.
func (h *Handler) deleteMap(name string) error {
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, `/\:`) {
		return fuego.BadRequestError{Detail: "invalid map name"}
	}
	root, err := os.OpenRoot(h.maptoolCfg.mapsDir)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return fuego.NotFoundError{Err: err, Detail: "map not found"}
		}
		return fuego.InternalServerError{Err: err, Detail: "failed to open maps directory"}
	}
	defer root.Close()
	info, err := root.Lstat(name)
	if err != nil || !info.IsDir() {
		return fuego.NotFoundError{Err: err, Detail: "map not found"}
	}
	if err := removeMapDir(root, name); err != nil {
		return fuego.InternalServerError{Err: err, Detail: "failed to delete map"}
	}
	return nil
}

// importMapToolZip handles ZIP upload, extraction, and pipeline submission.
func (h *Handler) importMapToolZip(c ContextNoBody) (maptool.JobInfo, error) {
	r := c.Request()

	err := r.ParseMultipartForm(1024 << 20) // 1 GB
	if err != nil {
		slog.Warn("failed to parse multipart form", "error", err)
		return maptool.JobInfo{}, fuego.BadRequestError{Err: err, Detail: "failed to parse multipart form"}
	}

	file, header, err := r.FormFile("file")
	if err != nil {
		return maptool.JobInfo{}, fuego.BadRequestError{Err: err, Detail: "file field is required"}
	}
	defer file.Close()

	if !strings.HasSuffix(strings.ToLower(header.Filename), ".zip") {
		return maptool.JobInfo{}, fuego.BadRequestError{Detail: "only .zip files are accepted"}
	}

	tmpFile, err := mtCreateTemp("", "ocap-maptool-upload-*.zip")
	if err != nil {
		return maptool.JobInfo{}, fuego.InternalServerError{Err: err, Detail: "failed to create temp file"}
	}
	tmpPath := tmpFile.Name()
	defer os.Remove(tmpPath)

	if _, err := mtCopy(tmpFile, file); err != nil {
		tmpFile.Close()
		return maptool.JobInfo{}, fuego.InternalServerError{Err: err, Detail: "failed to save upload"}
	}
	if err := tmpFile.Close(); err != nil {
		return maptool.JobInfo{}, fuego.InternalServerError{Err: err, Detail: "failed to save upload"}
	}

	snap, err := h.importMapZip(tmpPath)
	if err != nil {
		return maptool.JobInfo{}, err
	}
	c.SetStatus(http.StatusAccepted)
	return snap, nil
}

// importMapZip extracts a grad_meh export ZIP and submits its import job.
func (h *Handler) importMapZip(zipPath string) (maptool.JobInfo, error) {
	extractDir, err := mtMkdirTemp("", "ocap-maptool-uploads-")
	if err != nil {
		return maptool.JobInfo{}, fuego.InternalServerError{Err: err, Detail: "failed to create extraction dir"}
	}

	if err := maptool.ExtractZip(zipPath, extractDir); err != nil {
		os.RemoveAll(extractDir)
		return maptool.JobInfo{}, fuego.BadRequestError{Detail: fmt.Sprintf("failed to extract zip: %v", err)}
	}
	snap, err := h.importMapDir(extractDir, extractDir)
	if err != nil {
		os.RemoveAll(extractDir)
	}
	return snap, err
}

// importMapDir submits the import job of the grad_meh export under dir.
// cleanupDir, when set, is removed once the job ends.
func (h *Handler) importMapDir(dir, cleanupDir string) (maptool.JobInfo, error) {
	gradMehDir, err := maptool.FindGradMehDir(dir)
	if err != nil {
		return maptool.JobInfo{}, fuego.BadRequestError{Detail: fmt.Sprintf("not a valid grad_meh export: %v", err)}
	}

	meta, err := maptool.ReadGradMehMeta(gradMehDir)
	if err != nil {
		return maptool.JobInfo{}, fuego.BadRequestError{Detail: fmt.Sprintf("invalid grad_meh meta.json: %v", err)}
	}
	if cleanupDir == "" {
		return maptoolSubmitError(h.maptoolMgr.Submit(gradMehDir, meta.WorldName))
	}
	return maptoolSubmitError(h.maptoolMgr.SubmitWithCleanup(gradMehDir, meta.WorldName, cleanupDir))
}

func maptoolSubmitError(snap maptool.JobInfo, err error) (maptool.JobInfo, error) {
	if errors.Is(err, maptool.ErrShuttingDown) {
		return maptool.JobInfo{}, fuego.HTTPError{Status: http.StatusServiceUnavailable, Err: err, Detail: err.Error()}
	}
	return snap, err
}

// restyleMapToolAll restyles all existing maps.
func (h *Handler) restyleMapToolAll(c ContextNoBody) (maptool.JobInfo, error) {
	snap, err := h.startRestyleAll()
	if err != nil {
		return maptool.JobInfo{}, err
	}
	c.SetStatus(http.StatusAccepted)
	return snap, nil
}

// startRestyleAll submits a job that restyles every installed map.
func (h *Handler) startRestyleAll() (maptool.JobInfo, error) {
	maps, err := maptool.ScanMaps(h.maptoolCfg.mapsDir)
	if err != nil {
		return maptool.JobInfo{}, fuego.InternalServerError{Err: err, Detail: "failed to scan maps"}
	}
	if len(maps) == 0 {
		return maptool.JobInfo{}, fuego.BadRequestError{Detail: "no maps found"}
	}

	return maptoolSubmitError(h.maptoolMgr.SubmitFunc(h.maptoolMgr.NewID("restyle"), "restyle-all", func(ctx context.Context, job *maptool.Job) error {
		var errs []error
		for i, m := range maps {
			if err := ctx.Err(); err != nil {
				return err
			}
			job.SetProgress(m.Name, i+1, len(maps))
			if err := maptool.RestyleWorld(h.maptoolCfg.mapsDir, m.Name); err != nil {
				log.Printf("restyle %s: %v", m.Name, err)
				errs = append(errs, fmt.Errorf("%s: %w", m.Name, err))
				continue
			}
			log.Printf("restyled: %s", m.Name)
		}
		if len(errs) > 0 {
			return fmt.Errorf("failed to restyle %d map(s)", len(errs))
		}
		return nil
	}))
}

// getMapToolJobs returns all job snapshots.
func (h *Handler) getMapToolJobs(c ContextNoBody) ([]maptool.JobInfo, error) {
	return h.maptoolMgr.ListJobs(), nil
}

// cancelMapToolJob cancels a running job.
func (h *Handler) cancelMapToolJob(c ContextNoBody) (any, error) {
	id := c.PathParam("id")
	if err := h.maptoolMgr.CancelJob(id); err != nil {
		return nil, fuego.BadRequestError{Err: err, Detail: err.Error()}
	}
	c.SetStatus(http.StatusNoContent)
	return nil, nil
}

// mapToolEventStream is an SSE endpoint that streams all job events.
func (h *Handler) mapToolEventStream(w http.ResponseWriter, r *http.Request) {
	// Auth: EventSource cannot set headers, so accept token via query param
	token := bearerToken(r)
	if token == "" {
		token = r.URL.Query().Get("token")
	}
	claims := h.jwt.Claims(token)
	if token == "" || claims == nil {
		http.Error(w, "Unauthorized", http.StatusUnauthorized)
		return
	}
	if claims.Role != roleAdmin {
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no") // disable nginx buffering

	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming not supported", http.StatusInternalServerError)
		return
	}

	// Send initial snapshot of all jobs
	jobs := h.maptoolMgr.ListJobs()
	snapData, _ := json.Marshal(jobs)
	fmt.Fprintf(w, "event: snapshot\ndata: %s\n\n", snapData)
	flusher.Flush()

	// Subscribe to live events
	subID, events := h.maptoolMgr.Subscribe()
	defer h.maptoolMgr.Unsubscribe(subID)

	// Heartbeat keeps the connection alive through proxies that buffer responses
	heartbeat := time.NewTicker(mtSSEHeartbeat)
	defer heartbeat.Stop()

	ctx := r.Context()
	for {
		select {
		case <-ctx.Done():
			return
		case <-heartbeat.C:
			// SSE comment line — ignored by EventSource, flushes proxy buffers
			fmt.Fprintf(w, ": keepalive\n\n")
			flusher.Flush()
		case evt, ok := <-events:
			if !ok {
				return
			}
			data, _ := json.Marshal(evt)
			fmt.Fprintf(w, "event: %s\ndata: %s\n\n", evt.Type, data)
			flusher.Flush()
		}
	}
}
