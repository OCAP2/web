package storage

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"

	"google.golang.org/protobuf/proto"

	pbv1 "github.com/OCAP2/web/pkg/schemas/protobuf/v1"
)

// DefaultChunkSize is the default number of frames per chunk (~5 minutes at 1 frame/second)
const DefaultChunkSize = 300

// ErrOutputNotDirectory reports that Convert left something other than a
// directory at its output path untouched, such as a neighboring recording's
// plain ".json" file. Nothing was written, so the JSON source still plays.
var ErrOutputNotDirectory = errors.New("output path exists and is not a directory")

type chunkBucket interface {
	Write(chunkIdx uint32, state *pbv1.EntityState) error
	Flush() error
	Read(chunkIdx uint32) ([]*pbv1.EntityState, error)
	Cleanup() error
}

var (
	scMkdirAll             = os.MkdirAll
	scRemoveAll            = os.RemoveAll
	scNewChunkBucket       = func(dir string) (chunkBucket, error) { return NewChunkBucket(dir) }
	scProtoMarshal         = proto.Marshal
	scWriteArtifact        = WriteArtifact
	scWritePlayerSnapshots = WritePlayerSnapshots
)

// Converter transforms JSON recordings to chunked protobuf format
// using streaming I/O to minimize memory usage.
type Converter struct {
	ChunkSize     uint32
	ServerVersion string
	ServerCommit  string
}

// NewConverter creates a converter with the given chunk size.
func NewConverter(chunkSize uint32) *Converter {
	if chunkSize == 0 {
		chunkSize = DefaultChunkSize
	}
	return &Converter{ChunkSize: chunkSize}
}

// Convert reads a JSON recording and writes chunked protobuf output files.
// It processes the JSON in a single pass, streaming entities directly from
// the decoder and bucketing positions to per-chunk temp files on disk.
func (sc *Converter) Convert(ctx context.Context, jsonPath, outputPath string) error {
	// Open streaming reader
	reader, err := OpenStreamingJSONReader(jsonPath)
	if err != nil {
		return fmt.Errorf("open JSON: %w", err)
	}
	defer reader.Close()

	// Remove any output from a previous conversion before recreating the
	// directory. Otherwise a re-conversion (e.g. a re-uploaded recording that
	// reuses a filename, or a retried failed conversion) merges new chunks into
	// the stale directory, leaving orphaned high-index chunks that corrupt
	// playback. Refuse to touch an existing non-directory at outputPath: a
	// recording keyed "<name>.json" shares that path with a neighboring
	// recording's plain ".json" file.
	if info, err := os.Lstat(outputPath); err == nil {
		if !info.IsDir() {
			return fmt.Errorf("clean output directory: %s: %w", outputPath, ErrOutputNotDirectory)
		}
		if err := scRemoveAll(outputPath); err != nil {
			return fmt.Errorf("clean output directory: %w", err)
		}
	} else if !errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("clean output directory: %w", err)
	}

	// Create output directory
	if err := scMkdirAll(outputPath, 0755); err != nil {
		return fmt.Errorf("create output directory: %w", err)
	}

	// Create temp bucket for chunk data
	bucketDir := filepath.Join(outputPath, ".tmp_chunks")
	bucket, err := scNewChunkBucket(bucketDir)
	if err != nil {
		return fmt.Errorf("create chunk bucket: %w", err)
	}
	defer func() {
		bucket.Cleanup()
		os.RemoveAll(bucketDir)
	}()

	// Accumulators for manifest data (small — entities defs, events, markers, times)
	var entities []*pbv1.EntityDef
	var events []*pbv1.Event
	var markers []*pbv1.MarkerDef
	var times []*pbv1.TimeSample
	parser := &ParserV1{}

	// Single-pass processing: read the entire JSON sequentially,
	// streaming entities one-by-one and bucketing their positions to disk
	meta, err := reader.Process(StreamingCallbacks{
		OnEntity: func(em map[string]interface{}) error {
			select {
			case <-ctx.Done():
				return ctx.Err()
			default:
			}

			entityType := getString(em, "type")
			startFrame := getUint32(em, "startFrameNum")
			endFrame := parser.calculateEndFrame(em, startFrame)

			// Build entity definition for manifest
			def := &pbv1.EntityDef{
				Id:           getUint32(em, "id"),
				Type:         stringToEntityType(entityType),
				Name:         getString(em, "name"),
				Side:         stringToSide(getString(em, "side")),
				GroupName:    getString(em, "group"),
				Role:         getString(em, "role"),
				StartFrame:   startFrame,
				EndFrame:     endFrame,
				IsPlayer:     getFloat64(em, "isPlayer") == 1,
				VehicleClass: getString(em, "class"),

				PlayerControlRecorded: entityType == "unit",
				PlayerUid:             getString(em, "playerUid"),
			}

			// Parse frames fired
			for _, ff := range parser.parseFramesFired(em) {
				def.FramesFired = append(def.FramesFired, &pbv1.FiredFrame{
					FrameNum: ff.FrameNum,
					PosX:     ff.PosX,
					PosY:     ff.PosY,
					PosZ:     ff.PosZ,
				})
			}

			entities = append(entities, def)

			// Collect positions and bucket them to disk
			if positions, ok := em["positions"].([]interface{}); ok {
				if err := parser.visitEntityPositions(positions, startFrame, entityType, func(pos EntityPosition) error {
					chunkIdx := pos.FrameNum / sc.ChunkSize
					state := &pbv1.EntityState{
						EntityId:    def.Id,
						FrameNum:    pos.FrameNum,
						PosX:        pos.PosX,
						PosY:        pos.PosY,
						PosZ:        pos.PosZ,
						Direction:   pos.Direction,
						Alive:       pos.Alive,
						CrewIds:     pos.CrewIDs,
						VehicleId:   pos.VehicleID,
						IsInVehicle: pos.IsInVehicle,
						Name:        pos.Name,
						IsPlayer:    pos.IsPlayer,
						GroupName:   pos.GroupName,
						Side:        pos.Side,

						PlayerFlagMissing: entityType == "unit" && !pos.HasPlayerFlag,
						PositionMissing:   !pos.hasCoordinates,
					}
					if err := bucket.Write(chunkIdx, state); err != nil {
						return fmt.Errorf("bucket write: %w", err)
					}
					return nil
				}); err != nil {
					return err
				}
			}

			return nil
		},

		OnEvent: func(evtArr []interface{}) error {
			evt := parseEventArray(evtArr)
			if evt != nil {
				events = append(events, &pbv1.Event{
					FrameNum:   evt.FrameNum,
					Type:       evt.Type,
					SourceId:   evt.SourceID,
					TargetId:   evt.TargetID,
					Message:    evt.Message,
					Distance:   evt.Distance,
					Weapon:     evt.Weapon,
					PosX:       evt.PosX,
					PosY:       evt.PosY,
					ObjectType: evt.ObjectType,
					UnitName:   evt.UnitName,
					Side:       evt.Side,
				})
			}
			return nil
		},

		OnMarker: func(markerArr []interface{}) error {
			m := parser.parseMarker(markerArr)
			if m != nil {
				pbMarker := &pbv1.MarkerDef{
					Type:       m.Type,
					Text:       m.Text,
					StartFrame: m.StartFrame,
					EndFrame:   m.EndFrame,
					PlayerId:   m.PlayerID,
					Color:      m.Color,
					Side:       stringToSide(m.Side),
					Size:       m.Size,
					Shape:      m.Shape,
					Brush:      m.Brush,
				}
				for _, p := range m.Positions {
					pbMarker.Positions = append(pbMarker.Positions, &pbv1.MarkerPosition{
						FrameNum:   p.FrameNum,
						PosX:       p.PosX,
						PosY:       p.PosY,
						PosZ:       p.PosZ,
						Direction:  p.Direction,
						Alpha:      p.Alpha,
						LineCoords: p.LineCoords,
						Text:       p.Text,
						Color:      p.Color,
						Size:       p.Size,
						Type:       p.Type,
						Brush:      p.Brush,
					})
				}
				markers = append(markers, pbMarker)
			}
			return nil
		},

		OnTime: func(tm map[string]interface{}) error {
			times = append(times, &pbv1.TimeSample{
				FrameNum:       getUint32(tm, "frameNum"),
				SystemTimeUtc:  getString(tm, "systemTimeUTC"),
				Date:           getString(tm, "date"),
				TimeMultiplier: float32(getFloat64(tm, "timeMultiplier")),
				Time:           float32(getFloat64(tm, "time")),
			})
			return nil
		},
	})
	if err != nil {
		return fmt.Errorf("process JSON: %w", err)
	}

	// Validate required fields
	if meta.WorldName == "" || meta.MissionName == "" || meta.EndFrame == 0 {
		return fmt.Errorf("unknown JSON input version: missing required fields")
	}

	// Flush bucket before reading
	if err := bucket.Flush(); err != nil {
		return fmt.Errorf("flush bucket: %w", err)
	}

	// Phase 2: Assemble chunks
	chunksDir := filepath.Join(outputPath, "chunks")
	if err := scMkdirAll(chunksDir, 0755); err != nil {
		return fmt.Errorf("create chunks directory: %w", err)
	}

	totalFrames := meta.EndFrame + 1
	chunkCount := (totalFrames + sc.ChunkSize - 1) / sc.ChunkSize
	if chunkCount == 0 {
		chunkCount = 1
	}

	for chunkIdx := uint32(0); chunkIdx < chunkCount; chunkIdx++ {
		select {
		case <-ctx.Done():
			return ctx.Err()
		default:
		}

		if err := sc.assembleChunk(bucket, chunksDir, chunkIdx, totalFrames); err != nil {
			return fmt.Errorf("assemble chunk %d: %w", chunkIdx, err)
		}
	}

	// Phase 3: Write the per-player snapshot sidecars, then the manifest.
	// The snapshots are the bulk of the event stream and are read one unit at a
	// time, so keeping them in the manifest would mean downloading all of them
	// before the first frame renders.
	manifestEvents, snapshotsByUnit := SplitPlayerSnapshots(events)
	if err := scWritePlayerSnapshots(outputPath, snapshotsByUnit); err != nil {
		return err
	}

	serverVersion := sc.ServerVersion
	if serverVersion == "" {
		serverVersion = meta.ServerVersion
	}
	serverCommit := sc.ServerCommit
	if serverCommit == "" {
		serverCommit = meta.ServerCommit
	}

	manifest := &pbv1.Manifest{
		Version:          uint32(SchemaVersionV1),
		WorldName:        meta.WorldName,
		MissionName:      meta.MissionName,
		EndFrame:         meta.EndFrame,
		ChunkSize:        sc.ChunkSize,
		CaptureDelayMs:   meta.CaptureDelayMs,
		ChunkCount:       chunkCount,
		ExtensionVersion: meta.ExtensionVersion,
		AddonVersion:     meta.AddonVersion,
		ServerVersion:    serverVersion,
		ServerCommit:     serverCommit,
		Entities:         entities,
		Events:           manifestEvents,
		Markers:          markers,
		Times:            times,
		SnapshotUnitIds:  SortedUnitIDs(snapshotsByUnit),
	}

	data, err := scProtoMarshal(manifest)
	if err != nil {
		return fmt.Errorf("marshal manifest: %w", err)
	}
	if err := scWriteArtifact(filepath.Join(outputPath, "manifest.pb"), data); err != nil {
		return fmt.Errorf("write manifest: %w", err)
	}

	return nil
}

// assembleChunk reads entity states from the bucket, groups by frame, and writes the chunk.
func (sc *Converter) assembleChunk(bucket chunkBucket, chunksDir string, chunkIdx uint32, frameCount uint32) error {
	states, err := bucket.Read(chunkIdx)
	if err != nil {
		return fmt.Errorf("read bucket: %w", err)
	}

	startFrame := chunkIdx * sc.ChunkSize
	endFrame := startFrame + sc.ChunkSize
	if endFrame > frameCount {
		endFrame = frameCount
	}

	// Group states by frame number
	frameMap := make(map[uint32][]*pbv1.EntityState)
	for _, s := range states {
		frameMap[s.FrameNum] = append(frameMap[s.FrameNum], s)
	}

	chunk := &pbv1.Chunk{
		Index:      chunkIdx,
		StartFrame: startFrame,
		FrameCount: endFrame - startFrame,
	}

	for frameNum := startFrame; frameNum < endFrame; frameNum++ {
		frame := &pbv1.Frame{
			FrameNum: frameNum,
		}
		if frameStates, ok := frameMap[frameNum]; ok {
			for _, s := range frameStates {
				// Clear frame_num before writing (it's only used in temp files)
				s.FrameNum = 0
				frame.Entities = append(frame.Entities, s)
			}
		}
		chunk.Frames = append(chunk.Frames, frame)
	}

	// Marshal and write
	data, err := scProtoMarshal(chunk)
	if err != nil {
		return fmt.Errorf("marshal chunk: %w", err)
	}

	path := filepath.Join(chunksDir, fmt.Sprintf("%04d.pb", chunkIdx))
	if err := scWriteArtifact(path, data); err != nil {
		return fmt.Errorf("write chunk: %w", err)
	}

	return nil
}

func toFloat64(v interface{}) float64 {
	if f, ok := v.(float64); ok {
		return f
	}
	return 0
}

func toString(v interface{}) string {
	if s, ok := v.(string); ok {
		return s
	}
	return ""
}
