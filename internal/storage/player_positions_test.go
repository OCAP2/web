package storage

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	pbv1 "github.com/OCAP2/web/pkg/schemas/protobuf/v1"
	pbv2 "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/proto"
)

func TestReadPlayerPositionSamplesFromJSON(t *testing.T) {
	dir := t.TempDir()
	recording := map[string]any{
		"worldName": "altis", "missionName": "Walk", "endFrame": 10, "captureDelay": 1,
		"entities": []any{map[string]any{
			"id": 1, "type": "unit", "name": "Walker", "side": "WEST", "isPlayer": 1,
			"startFrameNum": 0, "positions": jsonPositions(0, 11),
		}},
	}
	data, err := json.Marshal(recording)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(dir, "walk.json"), data, 0o600))
	manifest, err := NewJSONEngine(dir).StreamManifest(context.Background(), "walk")
	require.NoError(t, err)

	distance, err := NewJSONEngine(dir).ReadPlayerPositionSamples(context.Background(), "walk", manifest, map[uint32]string{1: "name:walker"})

	require.NoError(t, err)
	assert.Equal(t, PlayerPositionStatistics{
		DistanceTraveledMeters: 2, HasDistance: true, PlayTimeSeconds: 11,
		HasPlayerControlStates: true,
	}, distance["name:walker"])
}

func TestReadPlayerPositionSamplesUsesSlotTimeWhenLegacyJSONHasNoControlFlags(t *testing.T) {
	dir := t.TempDir()
	recording := map[string]any{
		"worldName": "altis", "missionName": "Legacy", "endFrame": 8, "captureDelay": 1,
		"entities": []any{map[string]any{
			"id": 1, "type": "unit", "name": "Walker", "side": "WEST", "isPlayer": 1,
			"startFrameNum": 6,
			"positions": []any{
				[]any{[]any{0.0, 0.0, 0.0}, 0, 1},
				[]any{[]any{1.0, 0.0, 0.0}, 0, 1},
				[]any{[]any{2.0, 0.0, 0.0}, 0, 1},
			},
		}},
	}
	data, err := json.Marshal(recording)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(dir, "legacy.json"), data, 0o600))
	manifest, err := NewJSONEngine(dir).StreamManifest(context.Background(), "legacy")
	require.NoError(t, err)
	require.Len(t, manifest.Entities, 1)
	assert.Equal(t, uint32(6), manifest.Entities[0].StartFrame)
	assert.Equal(t, uint32(8), manifest.Entities[0].EndFrame)

	stats, err := NewJSONEngine(dir).ReadPlayerPositionSamples(context.Background(), "legacy", manifest, map[uint32]string{1: "name:walker"})
	require.NoError(t, err)
	assert.False(t, stats["name:walker"].HasPlayerControlStates)
	assert.Zero(t, stats["name:walker"].PlayTimeSeconds)
}

func TestReadPlayerPositionSamplesSkipsMissingCoordinatesAndUnknownControl(t *testing.T) {
	dir := t.TempDir()
	data := []byte(`{
		"endFrame": 10, "captureDelay": 5,
		"entities": [
			{"id": 1, "type": "unit", "isPlayer": 1, "positions": [
				[[35, 40], 0, 1, 0, "Walker", null],
				[null, 0, 1, 0, "Walker", null],
				[[60, 40], 0, 1, 0, "Walker", "unknown"]
			]},
			{"id": 2, "type": "unit", "isPlayer": 1, "positions": [
				[[35, 40], 0, 1, 0, "Runner", true],
				[[36, 40], 0, 1, 0, "Runner", false]
			]}
		]
	}`)
	require.NoError(t, os.WriteFile(filepath.Join(dir, "walk.json"), data, 0o600))
	engine := NewJSONEngine(dir)
	manifest, err := engine.StreamManifest(t.Context(), "walk")
	require.NoError(t, err)
	stats, err := engine.ReadPlayerPositionSamples(t.Context(), "walk", manifest, map[uint32]string{1: "walker", 2: "runner"})
	require.NoError(t, err)
	assert.NotContains(t, stats, "walker")
	assert.Equal(t, PlayerPositionStatistics{
		HasPlayerControlStates: true, PlayTimeSeconds: 5, HasDistance: true, DistanceTraveledMeters: 1,
	}, stats["runner"])
}

func TestReadPlayerPositionSamplesFromProtobufV1(t *testing.T) {
	dir := t.TempDir()
	manifest := &pbv1.Manifest{
		Version: 1, EndFrame: 10, ChunkSize: 11, ChunkCount: 1, CaptureDelayMs: 1000,
		Entities: []*pbv1.EntityDef{{Id: 1, Type: pbv1.EntityType_ENTITY_TYPE_UNIT, Name: "Walker", IsPlayer: true, StartFrame: 0, EndFrame: 10}},
	}
	frames := append(v1MovementFrames(1), &pbv1.Frame{
		FrameNum: 15, Entities: []*pbv1.EntityState{{EntityId: 1, IsPlayer: true, PosX: 9}},
	})
	writeMovementProtobuf(t, filepath.Join(dir, "recording"), manifest, &pbv1.Chunk{Frames: frames})
	storageManifest, err := NewProtobufEngine(dir).GetManifest(context.Background(), "recording")
	require.NoError(t, err)

	distance, err := NewProtobufEngine(dir).ReadPlayerPositionSamples(context.Background(), "recording", storageManifest, map[uint32]string{1: "name:walker"})

	require.NoError(t, err)
	assert.Equal(t, 2.0, distance["name:walker"].DistanceTraveledMeters)
	assert.True(t, distance["name:walker"].HasDistance)
	assert.Equal(t, 3.0, distance["name:walker"].PlayTimeSeconds)
	assert.True(t, distance["name:walker"].HasPlayerControlStates)
}

func TestReadPlayerPositionSamplesFromProtobufV2(t *testing.T) {
	dir := t.TempDir()
	manifest := &pbv2.Manifest{
		Version: 2, FrameCount: 11, ChunkSize: 11, ChunkCount: 1, CaptureDelayMs: 1000,
		Soldiers: []*pbv2.SoldierDef{{Id: 1, Name: "Walker", IsPlayer: true, StartFrame: 0, EndFrame: 10}},
	}
	data, err := proto.Marshal(manifest)
	require.NoError(t, err)
	recordingDir := filepath.Join(dir, "recording")
	require.NoError(t, os.MkdirAll(filepath.Join(recordingDir, "chunks"), 0o700))
	require.NoError(t, os.WriteFile(filepath.Join(recordingDir, "manifest.pb"), data, 0o600))
	frames := make([]*pbv2.Frame, 0, 3)
	for _, frame := range []uint32{0, 5, 10} {
		frames = append(frames, &pbv2.Frame{
			FrameNum: frame,
			Soldiers: []*pbv2.SoldierState{{Id: 1, IsPlayer: true, Position: &pbv2.Position3D{X: float32(frame / 5), Y: 0}}},
		})
	}
	data, err = proto.Marshal(&pbv2.Chunk{Index: 0, StartFrame: 0, FrameCount: 11, Frames: frames})
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(recordingDir, "chunks", "0000.pb"), data, 0o600))
	storageManifest, err := NewProtobufEngine(dir).GetManifest(context.Background(), "recording")
	require.NoError(t, err)

	distance, err := NewProtobufEngine(dir).ReadPlayerPositionSamples(context.Background(), "recording", storageManifest, map[uint32]string{1: "name:walker"})

	require.NoError(t, err)
	assert.Equal(t, 2.0, distance["name:walker"].DistanceTraveledMeters)
	assert.True(t, distance["name:walker"].HasDistance)
	assert.Equal(t, 3.0, distance["name:walker"].PlayTimeSeconds)
	assert.True(t, distance["name:walker"].HasPlayerControlStates)
}

func TestReadPlayerPositionSamplesOmitsIncompleteChunkData(t *testing.T) {
	manifest := &Manifest{Version: 1, EndFrame: 10, ChunkSize: 5, ChunkCount: 2, CaptureDelayMs: 1000,
		Entities: []EntityDef{{ID: 1, Type: "unit", IsPlayer: true, EndFrame: 10}}}
	dir := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "recording", "chunks"), 0o700))
	distance, err := NewProtobufEngine(dir).ReadPlayerPositionSamples(context.Background(), "recording", manifest, map[uint32]string{1: "name:walker"})
	require.ErrorIs(t, err, ErrIncompletePlayerPositionData)
	assert.Empty(t, distance, "a partial archive must not invent a traveled distance")
}

func TestMovementTotalsCountsOverlappingRespawnSlotsOnce(t *testing.T) {
	manifest := &Manifest{EndFrame: 10, CaptureDelayMs: 1000,
		Entities: []EntityDef{
			{ID: 1, Type: "unit", StartFrame: 0},
			{ID: 2, Type: "unit", StartFrame: 3},
		}}
	positions := []PlayerPosition{
		{EntityID: 1, Frame: 0, StartFrame: 0, X: 0},
		{EntityID: 1, Frame: 5, StartFrame: 0, X: 100},
		{EntityID: 2, Frame: 5, StartFrame: 3, X: 5},
		{EntityID: 1, Frame: 10, StartFrame: 0, X: 200},
		{EntityID: 2, Frame: 10, StartFrame: 3, X: 10},
	}

	distance := movementTotals(manifest, map[uint32]string{1: "uid:1", 2: "uid:1"}, positions)

	assert.Equal(t, map[string]float64{"uid:1": 5}, distance)
}

func jsonPositions(start, end uint32) []any {
	positions := make([]any, 0, end-start+1)
	for frame := start; frame <= end; frame++ {
		positions = append(positions, []any{[]any{float64(frame / 5), 0.0, 0.0}, 0, 1, 0, "Walker", 1})
	}
	return positions
}

func v1MovementFrames(id uint32) []*pbv1.Frame {
	frames := make([]*pbv1.Frame, 0, 3)
	for _, frame := range []uint32{0, 5, 10} {
		frames = append(frames, &pbv1.Frame{
			FrameNum: frame,
			Entities: []*pbv1.EntityState{{EntityId: id, PosX: float32(frame / 5), IsPlayer: true}},
		})
	}
	return frames
}

func writeMovementProtobuf(t *testing.T, dir string, manifest *pbv1.Manifest, chunk *pbv1.Chunk) {
	t.Helper()
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "chunks"), 0o700))
	data, err := proto.Marshal(manifest)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(dir, "manifest.pb"), data, 0o600))
	data, err = proto.Marshal(chunk)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(dir, "chunks", "0000.pb"), data, 0o600))
}
