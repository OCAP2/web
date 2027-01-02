// server/storage/json.go
package storage

import (
	"compress/gzip"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// JSONEngine reads legacy gzipped JSON recordings
type JSONEngine struct {
	dataDir string
}

// NewJSONEngine creates a JSON engine for the given data directory
func NewJSONEngine(dataDir string) *JSONEngine {
	return &JSONEngine{dataDir: dataDir}
}

func (e *JSONEngine) GetManifest(ctx context.Context, filename string) (*Manifest, error) {
	data, err := e.loadJSON(filename)
	if err != nil {
		return nil, err
	}

	manifest := &Manifest{
		Version:          1,
		WorldName:        getString(data, "worldName"),
		MissionName:      ResolveMissionName(getString(data, "missionName"), getString(data, "briefingName"), getString(data, "onLoadName")),
		MissionAuthor:    getString(data, "missionAuthor"),
		EndFrame:         getUint32(data, "endFrame"),
		ChunkSize:        300,
		CaptureDelayMs:   CaptureDelayMillis(getFloat64(data, "captureDelay")),
		ChunkCount:       1, // JSON is single "chunk"
		ExtensionVersion: getString(data, "extensionVersion"),
		AddonVersion:     getString(data, "addonVersion"),
		ServerVersion:    getString(data, "serverVersion"),
		ServerCommit:     getString(data, "serverCommit"),
	}

	// Parse entities
	if entities, ok := data["entities"].([]interface{}); ok {
		for _, ent := range entities {
			if em, ok := ent.(map[string]interface{}); ok {
				manifest.Entities = append(manifest.Entities, entityDefFromJSON(em))
			}
		}
	}

	// Parse events — array format: [frameNum, "type", ...]
	if events, ok := data["events"].([]interface{}); ok {
		for _, evt := range events {
			evtArr, ok := evt.([]interface{})
			if !ok || len(evtArr) < 2 {
				continue
			}
			event := parseEventArray(evtArr)
			if event != nil {
				manifest.Events = append(manifest.Events, *event)
			}
		}
	}

	return manifest, nil
}

// StreamManifest reads the manifest GetManifest does in one streaming pass,
// holding a single entity or event in memory rather than the whole recording.
// The player index reads v1 recordings this way, converted ones included:
// their JSON has the Steam UIDs that the v1 protobuf manifest lacks.
// It tries <filename>.json.gz first and falls back to <filename>.json when
// the gzipped copy is missing or unreadable, matching playback order.
func (e *JSONEngine) StreamManifest(ctx context.Context, filename string) (*Manifest, error) {
	manifest, _, err := e.StreamManifestWithPath(ctx, filename)
	return manifest, err
}

// StreamManifestWithPath also returns the selected copy so telemetry can be
// read from the same file if both legacy copies exist.
func (e *JSONEngine) StreamManifestWithPath(ctx context.Context, filename string) (*Manifest, string, error) {
	paths := e.jsonPaths(filename)
	if len(paths) == 0 {
		return nil, "", fmt.Errorf("recording not found: %s", filename)
	}
	var firstErr error
	for _, path := range paths {
		manifest, err := streamManifestFile(path)
		if err == nil {
			return manifest, path, nil
		}
		if firstErr == nil {
			firstErr = err
		}
	}
	return nil, "", firstErr
}

func streamManifestFile(path string) (*Manifest, error) {
	// The reader detects gzip from the content.
	reader, err := OpenStreamingJSONReader(path)
	if err != nil {
		return nil, err
	}
	defer reader.Close()

	manifest := &Manifest{Version: 1, ChunkSize: 300, ChunkCount: 1}
	meta, err := reader.Process(StreamingCallbacks{
		OnEntity: func(em map[string]interface{}) error {
			manifest.Entities = append(manifest.Entities, entityDefFromJSON(em))
			return nil
		},
		OnEvent: func(evtArr []interface{}) error {
			if event := parseEventArray(evtArr); event != nil {
				manifest.Events = append(manifest.Events, *event)
			}
			return nil
		},
	})
	if err != nil {
		return nil, err
	}
	manifest.WorldName = meta.WorldName
	manifest.MissionName = meta.MissionName
	manifest.MissionAuthor = meta.MissionAuthor
	manifest.EndFrame = meta.EndFrame
	manifest.CaptureDelayMs = meta.CaptureDelayMs
	manifest.ExtensionVersion = meta.ExtensionVersion
	manifest.AddonVersion = meta.AddonVersion
	manifest.ServerVersion = meta.ServerVersion
	manifest.ServerCommit = meta.ServerCommit
	return manifest, nil
}

// entityDefFromJSON reads one v1 JSON entity.
func entityDefFromJSON(em map[string]interface{}) EntityDef {
	def := EntityDef{
		ID:         getUint32(em, "id"),
		Type:       getString(em, "type"),
		Name:       getString(em, "name"),
		Side:       getString(em, "side"),
		Group:      getString(em, "group"),
		Role:       getString(em, "role"),
		StartFrame: getUint32(em, "startFrameNum"),
		IsPlayer:   getFloat64(em, "isPlayer") == 1,
		PlayerUID:  getString(em, "playerUid"),
	}
	def.EndFrame = (&ParserV1{}).calculateEndFrame(em, def.StartFrame)
	if framesFired, ok := em["framesFired"].([]interface{}); ok {
		def.HasFramesFired = true
		def.FramesFired = parseFramesFired(framesFired)
	}
	if em["class"] != nil {
		def.VehicleClass = getString(em, "class")
	}
	return def
}

// HasJSONSource reports whether a regular-file JSON copy (.json.gz or .json)
// exists for filename.
func (e *JSONEngine) HasJSONSource(filename string) bool {
	return len(e.jsonPaths(filename)) > 0
}

// jsonPaths returns existing regular-file JSON candidates for filename,
// gzipped first and plain second. Directories (such as a separate recording
// keyed "<filename>.json") are ignored.
func (e *JSONEngine) jsonPaths(filename string) []string {
	var paths []string
	for _, ext := range []string{".json.gz", ".json"} {
		path := filepath.Join(e.dataDir, filename+ext)
		if info, err := os.Stat(path); err == nil && info.Mode().IsRegular() {
			paths = append(paths, path)
		}
	}
	return paths
}

func (e *JSONEngine) loadJSON(filename string) (map[string]interface{}, error) {
	paths := e.jsonPaths(filename)
	if len(paths) == 0 {
		return nil, fmt.Errorf("recording not found: %s", filename)
	}
	var firstErr error
	for _, path := range paths {
		var (
			data map[string]interface{}
			err  error
		)
		if strings.HasSuffix(path, ".json.gz") {
			data, err = e.loadGzipJSON(path)
		} else {
			data, err = e.loadPlainJSON(path)
		}
		if err == nil {
			return data, nil
		}
		if firstErr == nil {
			firstErr = err
		}
	}
	return nil, firstErr
}

func (e *JSONEngine) loadGzipJSON(path string) (map[string]interface{}, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	gr, err := gzip.NewReader(f)
	if err != nil {
		return nil, err
	}
	defer gr.Close()

	var data map[string]interface{}
	if err := json.NewDecoder(gr).Decode(&data); err != nil {
		return nil, err
	}
	return data, nil
}

func (e *JSONEngine) loadPlainJSON(path string) (map[string]interface{}, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	var data map[string]interface{}
	if err := json.NewDecoder(f).Decode(&data); err != nil {
		return nil, err
	}
	return data, nil
}

// Helper functions for parsing JSON values
func getString(m map[string]interface{}, key string) string {
	if v, ok := m[key].(string); ok {
		return v
	}
	return ""
}

func getFloat64(m map[string]interface{}, key string) float64 {
	if v, ok := m[key].(float64); ok {
		return v
	}
	return 0
}

func getUint32(m map[string]interface{}, key string) uint32 {
	return uint32(getFloat64(m, key))
}

// ConversionSource uses the archive's gzip-first order. Validate before
// replacing existing output or choosing between two copies. Otherwise the
// converter can validate the only source on its first pass.
func (e *JSONEngine) ConversionSource(filename string, validate bool) (string, error) {
	paths := e.jsonPaths(filename)
	if len(paths) == 0 {
		return "", os.ErrNotExist
	}
	if len(paths) == 1 && !validate {
		return paths[0], nil
	}
	for _, path := range paths {
		reader, err := OpenStreamingJSONReader(path)
		if err != nil {
			continue
		}
		meta, err := reader.Process(StreamingCallbacks{})
		reader.Close()
		if err == nil && meta.WorldName != "" && meta.MissionName != "" && meta.EndFrame != 0 {
			return path, nil
		}
	}
	return "", fmt.Errorf("no readable JSON copy for %s", filename)
}
