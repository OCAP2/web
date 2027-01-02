package storage

import (
	"context"
	"fmt"
	"os"
	"path/filepath"

	"google.golang.org/protobuf/proto"

	pbv1 "github.com/OCAP2/web/pkg/schemas/protobuf/v1"
)

func init() {
	RegisterWriter(&ProtobufWriterV1{})
}

// ProtobufWriterV1 writes ParseResult to protobuf v1 format
type ProtobufWriterV1 struct{}

// Version returns the schema version
func (w *ProtobufWriterV1) Version() SchemaVersion { return SchemaVersionV1 }

// Format returns the format name
func (w *ProtobufWriterV1) Format() string { return "protobuf" }

// WriteManifest writes the manifest to a protobuf file, and the per-player
// snapshot sidecars alongside it. The two are written together because the
// manifest's snapshot_unit_ids index has to name exactly the files on disk.
func (w *ProtobufWriterV1) WriteManifest(ctx context.Context, outputPath string, result *ParseResult) error {
	// Convert ParseResult to pbv1.Manifest
	manifest := w.toProtoManifest(result)

	// Move per-player snapshots out of the manifest into snapshots/<unitId>.pb
	manifestEvents, byUnit := SplitPlayerSnapshots(manifest.Events)
	manifest.Events = manifestEvents
	manifest.SnapshotUnitIds = SortedUnitIDs(byUnit)
	if err := WritePlayerSnapshots(outputPath, byUnit); err != nil {
		return err
	}

	// Marshal protobuf data
	data, err := proto.Marshal(manifest)
	if err != nil {
		return fmt.Errorf("marshal manifest: %w", err)
	}

	// Write file
	if err := WriteArtifact(filepath.Join(outputPath, "manifest.pb"), data); err != nil {
		return fmt.Errorf("write manifest: %w", err)
	}

	return nil
}

// WriteChunks writes all chunks to protobuf files
func (w *ProtobufWriterV1) WriteChunks(ctx context.Context, outputPath string, result *ParseResult) error {
	// Create chunks directory
	chunksDir := filepath.Join(outputPath, "chunks")
	if err := os.MkdirAll(chunksDir, 0755); err != nil {
		return fmt.Errorf("create chunks directory: %w", err)
	}

	// Calculate chunk count (EndFrame is last frame index, so total frames = EndFrame + 1)
	totalFrames := result.EndFrame + 1
	chunkCount := (totalFrames + result.ChunkSize - 1) / result.ChunkSize
	if chunkCount == 0 {
		chunkCount = 1
	}

	// Write each chunk
	for chunkIdx := uint32(0); chunkIdx < chunkCount; chunkIdx++ {
		select {
		case <-ctx.Done():
			return ctx.Err()
		default:
		}

		chunk := w.buildChunk(result, chunkIdx)
		if err := w.writeChunk(chunksDir, chunkIdx, chunk); err != nil {
			return fmt.Errorf("write chunk %d: %w", chunkIdx, err)
		}
	}

	return nil
}

// toProtoManifest converts ParseResult to pbv1.Manifest
func (w *ProtobufWriterV1) toProtoManifest(result *ParseResult) *pbv1.Manifest {
	// Calculate chunk count (EndFrame is last frame index, so total frames = EndFrame + 1)
	totalFrames := result.EndFrame + 1
	chunkCount := (totalFrames + result.ChunkSize - 1) / result.ChunkSize
	if chunkCount == 0 {
		chunkCount = 1
	}

	manifest := &pbv1.Manifest{
		Version:          uint32(SchemaVersionV1),
		WorldName:        result.WorldName,
		MissionName:      result.MissionName,
		EndFrame:         result.EndFrame,
		ChunkSize:        result.ChunkSize,
		CaptureDelayMs:   result.CaptureDelayMs,
		ChunkCount:       chunkCount,
		ExtensionVersion: result.ExtensionVersion,
		AddonVersion:     result.AddonVersion,
		ServerVersion:    result.ServerVersion,
		ServerCommit:     result.ServerCommit,
	}

	// Convert entities
	for _, e := range result.Entities {
		manifest.Entities = append(manifest.Entities, w.toProtoEntityDef(e))
	}

	// Convert events
	for _, e := range result.Events {
		manifest.Events = append(manifest.Events, w.toProtoEvent(e))
	}

	// Convert markers
	for _, m := range result.Markers {
		manifest.Markers = append(manifest.Markers, w.toProtoMarker(m))
	}

	// Convert times
	for _, t := range result.Times {
		manifest.Times = append(manifest.Times, w.toProtoTimeSample(t))
	}

	return manifest
}

// toProtoEntityDef converts schema-agnostic EntityDef to pbv1.EntityDef
func (w *ProtobufWriterV1) toProtoEntityDef(e EntityDef) *pbv1.EntityDef {
	def := &pbv1.EntityDef{
		Id:           e.ID,
		Type:         stringToEntityType(e.Type),
		Name:         e.Name,
		Side:         stringToSide(e.Side),
		GroupName:    e.Group,
		Role:         e.Role,
		StartFrame:   e.StartFrame,
		EndFrame:     e.EndFrame,
		IsPlayer:     e.IsPlayer,
		VehicleClass: e.VehicleClass,

		PlayerControlRecorded: e.PlayerControlRecorded,
	}

	// Convert frames fired
	for _, ff := range e.FramesFired {
		def.FramesFired = append(def.FramesFired, &pbv1.FiredFrame{
			FrameNum: ff.FrameNum,
			PosX:     ff.PosX,
			PosY:     ff.PosY,
			PosZ:     ff.PosZ,
		})
	}

	return def
}

// toProtoEvent converts schema-agnostic Event to pbv1.Event
func (w *ProtobufWriterV1) toProtoEvent(e Event) *pbv1.Event {
	return &pbv1.Event{
		FrameNum:   e.FrameNum,
		Type:       e.Type,
		SourceId:   e.SourceID,
		TargetId:   e.TargetID,
		Message:    e.Message,
		Distance:   e.Distance,
		Weapon:     e.Weapon,
		PosX:       e.PosX,
		PosY:       e.PosY,
		ObjectType: e.ObjectType,
		UnitName:   e.UnitName,
		Side:       e.Side,
	}
}

// toProtoMarker converts schema-agnostic MarkerDef to pbv1.MarkerDef
func (w *ProtobufWriterV1) toProtoMarker(m MarkerDef) *pbv1.MarkerDef {
	marker := &pbv1.MarkerDef{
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

	// Convert positions
	for _, p := range m.Positions {
		marker.Positions = append(marker.Positions, &pbv1.MarkerPosition{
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

	return marker
}

// toProtoTimeSample converts schema-agnostic TimeSample to pbv1.TimeSample
func (w *ProtobufWriterV1) toProtoTimeSample(t TimeSample) *pbv1.TimeSample {
	return &pbv1.TimeSample{
		FrameNum:       t.FrameNum,
		SystemTimeUtc:  t.SystemTimeUTC,
		Date:           t.Date,
		TimeMultiplier: t.TimeMultiplier,
		Time:           t.Time,
	}
}

// buildChunk builds a protobuf Chunk from EntityPositions for the given chunk index
func (w *ProtobufWriterV1) buildChunk(result *ParseResult, chunkIdx uint32) *pbv1.Chunk {
	startFrame := chunkIdx * result.ChunkSize
	totalFrames := result.EndFrame + 1
	endFrame := startFrame + result.ChunkSize
	if endFrame > totalFrames {
		endFrame = totalFrames
	}

	chunk := &pbv1.Chunk{
		Index:      chunkIdx,
		StartFrame: startFrame,
		FrameCount: endFrame - startFrame,
	}

	// Build frames for this chunk
	for frameNum := startFrame; frameNum < endFrame; frameNum++ {
		frame := &pbv1.Frame{
			FrameNum: frameNum,
		}

		// Collect entity states for this frame
		for _, ep := range result.EntityPositions {
			state := w.getEntityStateAtFrame(ep, frameNum)
			if state != nil {
				frame.Entities = append(frame.Entities, state)
			}
		}

		chunk.Frames = append(chunk.Frames, frame)
	}

	return chunk
}

// getEntityStateAtFrame extracts entity state at a specific frame
func (w *ProtobufWriterV1) getEntityStateAtFrame(ep EntityPositionData, frameNum uint32) *pbv1.EntityState {
	// Find position for this frame
	for _, pos := range ep.Positions {
		if pos.FrameNum == frameNum {
			return &pbv1.EntityState{
				EntityId:    ep.EntityID,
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

				PlayerFlagMissing: ep.Unit && !pos.HasPlayerFlag,
				PositionMissing:   !pos.hasCoordinates,
			}
		}
	}
	return nil
}

// writeChunk writes a single chunk file
func (w *ProtobufWriterV1) writeChunk(chunksDir string, index uint32, chunk *pbv1.Chunk) error {
	path := filepath.Join(chunksDir, fmt.Sprintf("%04d.pb", index))

	data, err := proto.Marshal(chunk)
	if err != nil {
		return fmt.Errorf("marshal chunk: %w", err)
	}

	if err := WriteArtifact(path, data); err != nil {
		return fmt.Errorf("write chunk: %w", err)
	}

	return nil
}
