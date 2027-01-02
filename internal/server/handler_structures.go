package server

import (
	"bufio"
	"compress/gzip"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/OCAP2/web/internal/sqm"
	"github.com/OCAP2/web/internal/storage"
	pbv1 "github.com/OCAP2/web/pkg/schemas/protobuf/v1"
	pbv2 "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
	"google.golang.org/protobuf/proto"
)

var maxSQMUploadBytes int64 = 32 << 20 // 32 MiB

// structureImportSlots bounds memory usage from whole-document JSON structure
// rewrites to one concurrent import at a time.
var structureImportSlots = make(chan struct{}, 1)

// Replaceable in tests for deterministic I/O failure coverage.
var (
	replaceStructureArtifact = storage.ReplaceArtifact
	renameStructureFile      = os.Rename
	chmodStructureFile       = os.Chmod
	readAllStructure         = io.ReadAll
	createStructureTemp      = func(dir, pattern string) (structureTempFile, error) {
		return os.CreateTemp(dir, pattern)
	}
)

type structureTempFile interface {
	io.Writer
	Close() error
	Name() string
}

// ImportStructuresResponse summarizes a mission.sqm structure import or dry run.
type ImportStructuresResponse struct {
	RecordingID      int64    `json:"recordingId"`
	Filename         string   `json:"filename"`
	Mode             string   `json:"mode"`
	DryRun           bool     `json:"dryRun"`
	ParsedObjects    int      `json:"parsedObjects"`
	StructuresAdded  int      `json:"structuresAdded"`
	HideZonesAdded   int      `json:"hideZonesAdded,omitempty"`
	CatalogMatched   int      `json:"catalogMatched"`
	SkippedObjects   int      `json:"skippedObjects"`
	UnmatchedClasses []string `json:"unmatchedClasses,omitempty"`
	UpdatedArtifacts []string `json:"updatedArtifacts,omitempty"`
	ServerVersion    string   `json:"serverVersion,omitempty"`
	ServerCommit     string   `json:"serverCommit,omitempty"`
}

type structureImportParams struct {
	rawSQM      []byte
	mode        string
	dryRun      bool
	includeAll  bool
	catalogOnly bool
	allowEmpty  bool
	classModels map[string]string
}

type structureReplacePolicy struct {
	replaceStructures bool
	replaceHideZones  bool
}

type stagedJSONFile struct {
	tmpPath    string
	targetPath string
	label      string
}

func parseBoolParam(raw string) bool {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "1", "true", "yes":
		return true
	default:
		return false
	}
}

func readStructureImportRequest(w http.ResponseWriter, r *http.Request) (*structureImportParams, int, string) {
	r.Body = http.MaxBytesReader(w, r.Body, maxSQMUploadBytes)
	q := r.URL.Query()
	params := &structureImportParams{
		mode:        strings.ToLower(strings.TrimSpace(q.Get("mode"))),
		dryRun:      parseBoolParam(q.Get("dryRun")),
		includeAll:  parseBoolParam(q.Get("includeAll")),
		catalogOnly: parseBoolParam(q.Get("catalogOnly")),
		allowEmpty:  parseBoolParam(q.Get("allowEmpty")),
	}

	ct := strings.ToLower(r.Header.Get("Content-Type"))
	if strings.HasPrefix(ct, "multipart/form-data") {
		if err := r.ParseMultipartForm(8 << 20); err != nil {
			var maxErr *http.MaxBytesError
			if errors.As(err, &maxErr) {
				return nil, http.StatusRequestEntityTooLarge, "mission.sqm exceeds maximum allowed size"
			}
			return nil, http.StatusBadRequest, "invalid multipart form: " + err.Error()
		}
		if r.MultipartForm != nil {
			defer r.MultipartForm.RemoveAll()
		}
		if v := strings.ToLower(strings.TrimSpace(r.FormValue("mode"))); v != "" {
			params.mode = v
		}
		if r.FormValue("dryRun") != "" {
			params.dryRun = parseBoolParam(r.FormValue("dryRun"))
		}
		if r.FormValue("includeAll") != "" {
			params.includeAll = parseBoolParam(r.FormValue("includeAll"))
		}
		if r.FormValue("catalogOnly") != "" {
			params.catalogOnly = parseBoolParam(r.FormValue("catalogOnly"))
		}
		if r.FormValue("allowEmpty") != "" {
			params.allowEmpty = parseBoolParam(r.FormValue("allowEmpty"))
		}
		if rawMap := strings.TrimSpace(r.FormValue("classModels")); rawMap != "" {
			if err := json.Unmarshal([]byte(rawMap), &params.classModels); err != nil {
				return nil, http.StatusBadRequest, "invalid classModels JSON: " + err.Error()
			}
		}
		f, _, err := r.FormFile("file")
		if err != nil {
			return nil, http.StatusBadRequest, "missing mission.sqm file field"
		}
		defer f.Close()
		data, err := readAllStructure(f)
		if err != nil {
			return nil, http.StatusBadRequest, "read mission.sqm file: " + err.Error()
		}
		params.rawSQM = data
	} else {
		data, err := readAllStructure(r.Body)
		if err != nil {
			var maxErr *http.MaxBytesError
			if errors.As(err, &maxErr) {
				return nil, http.StatusRequestEntityTooLarge, "mission.sqm exceeds maximum allowed size"
			}
			return nil, http.StatusBadRequest, "read mission.sqm body: " + err.Error()
		}
		params.rawSQM = data
	}

	if len(params.rawSQM) == 0 {
		return nil, http.StatusBadRequest, "empty mission.sqm payload"
	}
	if params.mode == "" {
		params.mode = "replace"
	}
	if params.mode != "replace" && params.mode != "merge" {
		return nil, http.StatusBadRequest, `mode must be "replace" or "merge"`
	}
	return params, 0, ""
}

// ImportOperationStructures parses an uploaded Arma 3 mission.sqm and injects
// its editor-placed static structures and Hide Terrain Objects zones into an
// existing recording's protobuf manifest and/or v1 JSON copy.
func (h *Handler) ImportOperationStructures(w http.ResponseWriter, r *http.Request) {
	idStr := r.PathValue("id")
	if _, err := strconv.ParseInt(idStr, 10, 64); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid recording id")
		return
	}

	params, status, msg := readStructureImportRequest(w, r)
	if status != 0 {
		writeJSONError(w, status, msg)
		return
	}

	ctx := r.Context()
	op, err := h.repoOperation.GetByID(ctx, idStr)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			writeJSONError(w, http.StatusNotFound, "recording not found")
			return
		}
		writeJSONError(w, http.StatusInternalServerError, err.Error())
		return
	}

	if isInvalidStorageName(op.Filename) || inUploadStaging(h.setting.Data, op.Filename) {
		writeJSONError(w, http.StatusBadRequest, "invalid recording storage filename")
		return
	}

	defer h.repoOperation.holdPublication(op.Filename)()
	release := h.holdRecording(op.Filename)
	defer release()

	pending, err := h.repoOperation.uploadSwapPending(ctx, op.Filename)
	if err != nil {
		writeJSONError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if pending {
		writeJSONError(w, http.StatusConflict, "recording upload recovery is pending")
		return
	}

	current, err := h.repoOperation.GetByID(ctx, idStr)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			writeJSONError(w, http.StatusNotFound, "recording not found")
			return
		}
		writeJSONError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if current.Filename != op.Filename {
		writeJSONError(w, http.StatusConflict, "recording changed while structures were being imported")
		return
	}
	if current.ConversionStatus == ConversionStatusStreaming || current.ConversionStatus == ConversionStatusConverting {
		writeJSONError(w, http.StatusConflict, "cannot import structures while recording is streaming or converting")
		return
	}

	manifestPath := filepath.Join(h.setting.Data, current.Filename, "manifest.pb")
	jsonGzPath := filepath.Join(h.setting.Data, current.Filename+".json.gz")
	jsonPlainPath := filepath.Join(h.setting.Data, current.Filename+".json")

	hasPB := isRegularFile(manifestPath)
	hasJSONGz := isRegularFile(jsonGzPath)
	hasJSONPlain := isRegularFile(jsonPlainPath)
	if !hasPB && !hasJSONGz && !hasJSONPlain {
		writeJSONError(w, http.StatusNotFound, "recording data files not found")
		return
	}

	excludeClasses, maxExistingID := h.inspectExistingRecording(manifestPath, jsonGzPath, jsonPlainPath, hasPB, hasJSONGz, hasJSONPlain)
	startID := uint32(1)
	if params.mode == "merge" && maxExistingID > 0 {
		startID = maxExistingID + 1
	}

	parsed, err := sqm.ParseStructures(params.rawSQM, sqm.ParseOptions{
		Catalog:        h.buildingsCatalog,
		ClassModels:    params.classModels,
		ExcludeClasses: excludeClasses,
		StartID:        startID,
		IncludeAll:     params.includeAll,
		CatalogOnly:    params.catalogOnly,
	})
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, err.Error())
		return
	}

	if !params.dryRun && params.mode == "replace" && len(parsed.Structures) == 0 && len(parsed.HideZones) == 0 && !params.allowEmpty {
		writeJSONError(w, http.StatusBadRequest, "no structures or terrain hide zones parsed from mission.sqm; refusing to clear existing data in replace mode (pass allowEmpty=true to clear)")
		return
	}

	resp := ImportStructuresResponse{
		RecordingID:      current.ID,
		Filename:         current.Filename,
		Mode:             params.mode,
		DryRun:           params.dryRun,
		ParsedObjects:    parsed.ParsedObjects,
		StructuresAdded:  len(parsed.Structures),
		HideZonesAdded:   len(parsed.HideZones),
		CatalogMatched:   parsed.CatalogMatched,
		SkippedObjects:   parsed.SkippedObjects,
		UnmatchedClasses: parsed.UnmatchedClasses,
		ServerVersion:    BuildVersion,
		ServerCommit:     BuildCommit,
	}

	if params.dryRun {
		writeJSONResponse(w, http.StatusOK, resp)
		return
	}

	// Replace only the event types actually present in the upload unless
	// allowEmpty=true explicitly requests clearing both.
	policy := structureReplacePolicy{
		replaceStructures: params.mode == "replace" && (len(parsed.Structures) > 0 || params.allowEmpty),
		replaceHideZones:  params.mode == "replace" && (len(parsed.HideZones) > 0 || params.allowEmpty),
	}

	select {
	case structureImportSlots <- struct{}{}:
		defer func() { <-structureImportSlots }()
	case <-ctx.Done():
		writeJSONError(w, http.StatusRequestTimeout, "request cancelled while waiting to import structures")
		return
	}

	// Phase 1: prepare and stage all target artifacts before mutating any live file.
	var pbOut []byte
	var oldPBArtifact *storage.PlayerIndexArtifact
	var newPBArtifact *storage.PlayerIndexArtifact
	var staged []stagedJSONFile
	cleanupStaged := func() {
		for _, s := range staged {
			_ = os.Remove(s.tmpPath)
		}
	}

	if hasPB {
		var oldArt, newArt storage.PlayerIndexArtifact
		pbOut, oldArt, newArt, err = prepareProtobufManifestStructures(manifestPath, parsed.Structures, parsed.HideZones, policy, BuildVersion, BuildCommit)
		if err != nil {
			writeJSONError(w, http.StatusInternalServerError, "patch protobuf manifest: "+err.Error())
			return
		}
		oldPBArtifact = &oldArt
		newPBArtifact = &newArt
	}
	if hasJSONGz {
		tmpPath, err := stageJSONRecordingStructures(jsonGzPath, parsed.Structures, parsed.HideZones, policy, BuildVersion, BuildCommit)
		if err != nil {
			cleanupStaged()
			writeJSONError(w, http.StatusInternalServerError, "patch json.gz recording: "+err.Error())
			return
		}
		staged = append(staged, stagedJSONFile{tmpPath: tmpPath, targetPath: jsonGzPath, label: "json.gz"})
	}
	if hasJSONPlain {
		tmpPath, err := stageJSONRecordingStructures(jsonPlainPath, parsed.Structures, parsed.HideZones, policy, BuildVersion, BuildCommit)
		if err != nil {
			cleanupStaged()
			writeJSONError(w, http.StatusInternalServerError, "patch json recording: "+err.Error())
			return
		}
		staged = append(staged, stagedJSONFile{tmpPath: tmpPath, targetPath: jsonPlainPath, label: "json"})
	}

	// Abort cleanly with zero files modified if the caller disconnected during staging.
	if ctx.Err() != nil {
		cleanupStaged()
		writeJSONError(w, http.StatusRequestTimeout, "request cancelled before committing structure import")
		return
	}

	// Phase 2: atomically commit every prepared artifact. Once replacement starts,
	// metadata and player-index baseline updates must finish even if the HTTP
	// client disconnects.
	commitCtx := context.WithoutCancel(ctx)
	var updated []string
	var metaErr error
	if hasPB {
		if err := replaceStructureArtifact(manifestPath, pbOut); err != nil {
			cleanupStaged()
			writeJSONError(w, http.StatusInternalServerError, "write protobuf manifest: "+err.Error())
			return
		}
		updated = append(updated, "manifest.pb")
		// Immediately align the saved player-index manifest baseline so even a
		// subsequent JSON rename failure cannot leave manifest.pb out of sync with SQLite.
		metaErr = h.repoOperation.RecordStructureImport(commitCtx, current.ID, BuildVersion, BuildCommit, oldPBArtifact, newPBArtifact)
	}
	for i, s := range staged {
		if err := renameStructureFile(s.tmpPath, s.targetPath); err != nil {
			for _, rem := range staged[i:] {
				_ = os.Remove(rem.tmpPath)
			}
			writeJSONError(w, http.StatusInternalServerError, "write "+s.label+" recording: "+err.Error())
			return
		}
		updated = append(updated, s.label)
	}

	if !hasPB {
		metaErr = h.repoOperation.RecordStructureImport(commitCtx, current.ID, BuildVersion, BuildCommit, nil, nil)
	}
	if metaErr != nil {
		writeJSONError(w, http.StatusInternalServerError, "update recording metadata: "+metaErr.Error())
		return
	}

	resp.UpdatedArtifacts = updated
	writeJSONResponse(w, http.StatusOK, resp)
}

func isRegularFile(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular()
}

func writeJSONError(w http.ResponseWriter, status int, detail string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{
		"error":  http.StatusText(status),
		"detail": detail,
	})
}

func writeJSONResponse(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// inspectExistingRecording gathers vehicle class names (to avoid injecting
// empty Eden vehicles as structures) and the highest existing missionStructure ID.
func (h *Handler) inspectExistingRecording(manifestPath, jsonGzPath, jsonPlainPath string, hasPB, hasJSONGz, hasJSONPlain bool) (map[string]struct{}, uint32) {
	vehicles := make(map[string]struct{})
	var maxID uint32

	if hasPB {
		if raw, err := os.ReadFile(manifestPath); err == nil {
			switch storage.ManifestVersion(raw) {
			case 2:
				var m pbv2.Manifest
				if proto.Unmarshal(raw, &m) == nil {
					for _, v := range m.Vehicles {
						if v.ClassName != "" {
							vehicles[strings.ToLower(v.ClassName)] = struct{}{}
						}
					}
					for _, ev := range m.Events {
						if g := ev.GetGeneral(); g != nil && (g.Name == "missionStructure" || g.Name == "missionStructures") {
							if id := maxStructureIDFromJSON([]byte(g.Message)); id > maxID {
								maxID = id
							}
						}
					}
				}
			case 1:
				var m pbv1.Manifest
				if proto.Unmarshal(raw, &m) == nil {
					for _, ev := range m.Events {
						if ev.Type == "missionStructure" || ev.Type == "missionStructures" {
							if id := maxStructureIDFromJSON([]byte(ev.Message)); id > maxID {
								maxID = id
							}
						}
					}
				}
			}
		}
	}

	if hasJSONGz || hasJSONPlain {
		path := jsonGzPath
		if !hasJSONGz {
			path = jsonPlainPath
		}
		if reader, err := storage.OpenStreamingJSONReader(path); err == nil {
			_, _ = reader.Process(storage.StreamingCallbacks{
				OnEntity: func(ent map[string]interface{}) error {
					if t, _ := ent["type"].(string); t == "vehicle" {
						if cls, _ := ent["className"].(string); cls != "" {
							vehicles[strings.ToLower(cls)] = struct{}{}
						}
					}
					return nil
				},
				OnEvent: func(evtArr []interface{}) error {
					if len(evtArr) >= 3 {
						et, _ := evtArr[1].(string)
						if et == "missionStructure" || et == "missionStructures" {
							if raw, err := json.Marshal(evtArr[2]); err == nil {
								if id := maxStructureIDFromJSON(raw); id > maxID {
									maxID = id
								}
							}
						}
					}
					return nil
				},
			})
			_ = reader.Close()
		}
	}

	return vehicles, maxID
}

func maxStructureIDFromJSON(raw []byte) uint32 {
	if len(raw) == 0 {
		return 0
	}
	var single struct {
		ID         uint32 `json:"id"`
		Structures []struct {
			ID uint32 `json:"id"`
		} `json:"structures"`
	}
	if err := json.Unmarshal(raw, &single); err != nil {
		return 0
	}
	maxID := single.ID
	for _, s := range single.Structures {
		if s.ID > maxID {
			maxID = s.ID
		}
	}
	return maxID
}

func shouldStripEvent(name string, policy structureReplacePolicy) bool {
	if policy.replaceStructures && (name == "missionStructure" || name == "missionStructures" || name == "missionStructureRemoved") {
		return true
	}
	if policy.replaceHideZones && name == "terrainHideZone" {
		return true
	}
	return false
}

func prepareProtobufManifestStructures(manifestPath string, structures []sqm.Structure, hideZones []sqm.TerrainHideZone, policy structureReplacePolicy, serverVersion, serverCommit string) ([]byte, storage.PlayerIndexArtifact, storage.PlayerIndexArtifact, error) {
	raw, err := os.ReadFile(manifestPath)
	if err != nil {
		return nil, storage.PlayerIndexArtifact{}, storage.PlayerIndexArtifact{}, err
	}

	var out []byte
	switch storage.ManifestVersion(raw) {
	case 1:
		var m pbv1.Manifest
		if err := proto.Unmarshal(raw, &m); err != nil {
			return nil, storage.PlayerIndexArtifact{}, storage.PlayerIndexArtifact{}, err
		}
		if policy.replaceStructures || policy.replaceHideZones {
			kept := make([]*pbv1.Event, 0, len(m.Events))
			for _, ev := range m.Events {
				if shouldStripEvent(ev.Type, policy) {
					continue
				}
				kept = append(kept, ev)
			}
			m.Events = kept
		}
		for _, s := range structures {
			payload, _ := json.Marshal(s)
			m.Events = append(m.Events, &pbv1.Event{
				FrameNum: 0,
				Type:     "missionStructure",
				Message:  string(payload),
			})
		}
		for _, z := range hideZones {
			payload, _ := json.Marshal(z)
			m.Events = append(m.Events, &pbv1.Event{
				FrameNum: 0,
				Type:     "terrainHideZone",
				Message:  string(payload),
			})
		}
		m.ServerVersion = serverVersion
		m.ServerCommit = serverCommit
		out, _ = proto.Marshal(&m)

	case 2:
		var m pbv2.Manifest
		if err := proto.Unmarshal(raw, &m); err != nil {
			return nil, storage.PlayerIndexArtifact{}, storage.PlayerIndexArtifact{}, err
		}
		if policy.replaceStructures || policy.replaceHideZones {
			kept := make([]*pbv2.Event, 0, len(m.Events))
			for _, ev := range m.Events {
				if g := ev.GetGeneral(); g != nil && shouldStripEvent(g.Name, policy) {
					continue
				}
				kept = append(kept, ev)
			}
			m.Events = kept
		}
		for _, s := range structures {
			payload, _ := json.Marshal(s)
			m.Events = append(m.Events, &pbv2.Event{
				FrameNum: 1,
				Event: &pbv2.Event_General{
					General: &pbv2.GeneralEvent{
						Name:    "missionStructure",
						Message: string(payload),
					},
				},
			})
		}
		for _, z := range hideZones {
			payload, _ := json.Marshal(z)
			m.Events = append(m.Events, &pbv2.Event{
				FrameNum: 1,
				Event: &pbv2.Event_General{
					General: &pbv2.GeneralEvent{
						Name:    "terrainHideZone",
						Message: string(payload),
					},
				},
			})
		}
		if m.Mission == nil {
			m.Mission = &pbv2.MissionMeta{}
		}
		m.Mission.ServerVersion = serverVersion
		m.Mission.ServerCommit = serverCommit
		out, _ = proto.Marshal(&m)

	default:
		return nil, storage.PlayerIndexArtifact{}, storage.PlayerIndexArtifact{}, fmt.Errorf("unsupported protobuf manifest version %d", storage.ManifestVersion(raw))
	}

	oldArtifact, _ := storage.ManifestArtifact(raw)
	newArtifact, _ := storage.ManifestArtifact(out)
	return out, oldArtifact, newArtifact, nil
}

// openStructureJSON opens a v1 recording JSON file and detects gzip compression
// from magic bytes rather than filename extension, because legacy uploads can
// store plain JSON under a .json.gz name.
func openStructureJSON(path string) (io.Reader, bool, func(), error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, false, nil, err
	}
	buffered := bufio.NewReader(f)
	if magic, _ := buffered.Peek(2); len(magic) == 2 && magic[0] == 0x1f && magic[1] == 0x8b {
		gz, err := gzip.NewReader(buffered)
		if err != nil {
			_ = f.Close()
			return nil, false, nil, err
		}
		return gz, true, func() { _ = gz.Close(); _ = f.Close() }, nil
	}
	return buffered, false, func() { _ = f.Close() }, nil
}

func stageJSONRecordingStructures(path string, structures []sqm.Structure, hideZones []sqm.TerrainHideZone, policy structureReplacePolicy, serverVersion, serverCommit string) (string, error) {
	reader, gzipped, closeSrc, err := openStructureJSON(path)
	if err != nil {
		return "", err
	}
	var doc map[string]any
	decodeErr := json.NewDecoder(reader).Decode(&doc)
	closeSrc()
	if decodeErr != nil {
		return "", decodeErr
	}
	if doc == nil {
		return "", errors.New("JSON recording root must be an object")
	}

	var events []any
	if existing, ok := doc["events"].([]any); ok {
		if policy.replaceStructures || policy.replaceHideZones {
			events = make([]any, 0, len(existing)+len(structures)+len(hideZones))
			for _, rawEvt := range existing {
				if arr, ok := rawEvt.([]any); ok && len(arr) >= 2 {
					if et, _ := arr[1].(string); shouldStripEvent(et, policy) {
						continue
					}
				}
				events = append(events, rawEvt)
			}
		} else {
			events = existing
		}
	} else {
		events = make([]any, 0, len(structures)+len(hideZones))
	}

	for _, s := range structures {
		events = append(events, []any{0, "missionStructure", s})
	}
	for _, z := range hideZones {
		events = append(events, []any{0, "terrainHideZone", z})
	}
	doc["events"] = events
	if serverVersion != "" {
		doc["serverVersion"] = serverVersion
	}
	if serverCommit != "" {
		doc["serverCommit"] = serverCommit
	}

	return writeJSONRecordingTemp(path, gzipped, doc)
}

func writeJSONRecordingTemp(path string, gzipped bool, doc map[string]any) (string, error) {
	dir := filepath.Dir(path)
	tmp, err := createStructureTemp(dir, ".structures-patch-*")
	if err != nil {
		return "", err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	var encodeErr error
	if gzipped {
		gw := gzip.NewWriter(tmp)
		encodeErr = json.NewEncoder(gw).Encode(doc)
		if closeErr := gw.Close(); encodeErr == nil {
			encodeErr = closeErr
		}
	} else {
		encodeErr = json.NewEncoder(tmp).Encode(doc)
	}
	if closeErr := tmp.Close(); encodeErr == nil {
		encodeErr = closeErr
	}
	if encodeErr != nil {
		return "", encodeErr
	}
	if err := chmodStructureFile(tmpPath, 0o644); err != nil && !errors.Is(err, fs.ErrPermission) {
		return "", err
	}
	cleanup = false
	return tmpPath, nil
}
