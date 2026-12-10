package storage

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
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

func TestJSONMovementSamplingUnavailableAndFileFallback(t *testing.T) {
	dir := t.TempDir()
	engine := NewJSONEngine(dir)
	manifest := &Manifest{EndFrame: 10, CaptureDelayMs: 1000}
	owners := map[uint32]string{1: "player"}
	recording := []byte(`{"endFrame":10,"captureDelay":1,"entities":[{"id":1,"type":"unit","positions":[[[10,10],0,1,0,"Pilot",1]]}]}`)
	for _, tc := range []struct {
		name     string
		manifest *Manifest
		owners   map[uint32]string
	}{
		{name: "nil manifest", owners: map[uint32]string{1: "player"}},
		{name: "zero delay", manifest: &Manifest{EndFrame: 10}, owners: map[uint32]string{1: "player"}},
		{name: "no owners", manifest: manifest},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := engine.ReadPlayerPositionSamples(t.Context(), "missing", tc.manifest, tc.owners)
			require.NoError(t, err)
			assert.Empty(t, got)
		})
	}
	got, err := engine.ReadPlayerPositionSamples(t.Context(), "missing", manifest, owners)
	require.NoError(t, err)
	assert.Empty(t, got)

	// An unreadable compressed candidate should not prevent use of the plain file.
	require.NoError(t, os.WriteFile(filepath.Join(dir, "fallback.json.gz"), []byte("not gzip"), 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "fallback.json"), recording, 0o600))
	got, err = engine.ReadPlayerPositionSamples(t.Context(), "fallback", manifest, owners)
	require.NoError(t, err)
	assert.Equal(t, PlayerPositionStatistics{HasPlayerControlStates: true, PlayTimeSeconds: 1}, got["player"])
	require.NoError(t, os.WriteFile(filepath.Join(dir, "broken.json.gz"), []byte("not gzip"), 0o600))
	_, err = engine.ReadPlayerPositionSamples(t.Context(), "broken", manifest, owners)
	require.Error(t, err)

	require.NoError(t, os.WriteFile(filepath.Join(dir, "filtered.json"), []byte(`{"endFrame":10,"captureDelay":1,"entities":[{"id":1,"type":"vehicle"},{"id":1,"type":"unit"},{"id":1,"type":"unit","positions":"invalid"}]}`), 0o600))
	got, err = engine.ReadPlayerPositionSamples(t.Context(), "filtered", manifest, owners)
	require.NoError(t, err)
	assert.Empty(t, got)

	// The compressed candidate fails to open, then the plain recording is read.
	require.NoError(t, os.WriteFile(filepath.Join(dir, "open-fallback.json.gz"), []byte("gzip candidate"), 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "open-fallback.json"), recording, 0o600))
	originalOpen := openStreamFile
	openStreamFile = func(path string) (readSeekCloser, error) {
		if filepath.Ext(path) == ".gz" {
			return nil, os.ErrPermission
		}
		return originalOpen(path)
	}
	t.Cleanup(func() { openStreamFile = originalOpen })
	got, err = engine.ReadPlayerPositionSamples(t.Context(), "open-fallback", manifest, owners)
	require.NoError(t, err)
	assert.Equal(t, PlayerPositionStatistics{HasPlayerControlStates: true, PlayTimeSeconds: 1}, got["player"])
}

func TestJSONMovementSamplingPropagatesCancellation(t *testing.T) {
	dir := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(dir, "walk.json"), []byte(`{"entities":[{"id":1,"type":"unit","positions":[]}]}`), 0o600))
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	_, err := NewJSONEngine(dir).ReadPlayerPositionSamples(ctx, "walk", &Manifest{EndFrame: 10, CaptureDelayMs: 1000}, map[uint32]string{1: "player"})
	require.ErrorIs(t, err, context.Canceled)
}

func TestProtobufMovementSamplingEarlyReturnsAndDecodeError(t *testing.T) {
	dir := t.TempDir()
	engine := NewProtobufEngine(dir)
	manifest := &Manifest{EndFrame: 10, CaptureDelayMs: 1000, Entities: []EntityDef{{ID: 1, Type: "unit", EndFrame: 10}}}
	got, err := engine.ReadPlayerPositionSamples(t.Context(), "recording", manifest, nil)
	require.NoError(t, err)
	assert.Empty(t, got)
	_, err = engine.ReadPlayerPositionSamples(t.Context(), "recording", manifest, map[uint32]string{1: "player"})
	require.ErrorIs(t, err, ErrIncompletePlayerPositionData)

	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	manifest.ChunkCount = 1
	_, err = engine.ReadPlayerPositionSamples(ctx, "recording", manifest, map[uint32]string{1: "player"})
	require.ErrorIs(t, err, context.Canceled)

	chunkPath := filepath.Join(dir, "recording", "chunks", "0000.pb")
	require.NoError(t, os.MkdirAll(filepath.Dir(chunkPath), 0o700))
	require.NoError(t, os.WriteFile(chunkPath, []byte{0xff}, 0o600))
	_, err = engine.ReadPlayerPositionSamples(t.Context(), "recording", manifest, map[uint32]string{1: "player"})
	require.Error(t, err)
	assert.Contains(t, err.Error(), "decode movement chunk")
	manifest.Version = 2
	_, err = engine.ReadPlayerPositionSamples(t.Context(), "recording", manifest, map[uint32]string{1: "player"})
	require.Error(t, err)
	assert.Contains(t, err.Error(), "decode movement chunk")

	manifest.Version = 1
	readErrorPath := filepath.Join(dir, "read-error", "chunks", "0000.pb")
	require.NoError(t, os.MkdirAll(readErrorPath, 0o700))
	_, err = engine.ReadPlayerPositionSamples(t.Context(), "read-error", manifest, map[uint32]string{1: "player"})
	require.Error(t, err)
	assert.Contains(t, err.Error(), "read movement chunk")
}

func TestMovementSamplingCompressedChunkAndReadErrors(t *testing.T) {
	dir := t.TempDir()
	chunk := &pbv1.Chunk{Frames: v1MovementFrames(1)}
	raw, err := proto.Marshal(chunk)
	require.NoError(t, err)
	var compressed bytes.Buffer
	writer := gzip.NewWriter(&compressed)
	_, err = writer.Write(raw)
	require.NoError(t, err)
	require.NoError(t, writer.Close())
	path := filepath.Join(dir, "chunk.pb")
	require.NoError(t, os.WriteFile(path+PrecompressSuffix[EncodingGzip], compressed.Bytes(), 0o600))
	got, err := readMovementChunk(path)
	require.NoError(t, err)
	assert.Equal(t, raw, got)

	require.NoError(t, os.WriteFile(path, []byte("raw takes precedence"), 0o600))
	got, err = readMovementChunk(path)
	require.NoError(t, err)
	assert.Equal(t, []byte("raw takes precedence"), got)

	badPath := filepath.Join(dir, "bad.pb")
	require.NoError(t, os.WriteFile(badPath+PrecompressSuffix[EncodingGzip], []byte("broken gzip"), 0o600))
	_, err = readMovementChunk(badPath)
	require.Error(t, err)
	_, err = readMovementChunk(filepath.Join(dir, "absent.pb"))
	require.True(t, errors.Is(err, os.ErrNotExist))
	readErrorPath := filepath.Join(dir, "directory.pb")
	require.NoError(t, os.Mkdir(readErrorPath, 0o700))
	_, err = readMovementChunk(readErrorPath)
	require.Error(t, err)
	// An absent raw artifact is skipped until a sidecar has a read error.
	sidecarErrorPath := filepath.Join(dir, "sidecar-error.pb")
	require.NoError(t, os.Mkdir(sidecarErrorPath+PrecompressSuffix[EncodingGzip], 0o700))
	_, err = readMovementChunk(sidecarErrorPath)
	require.Error(t, err)
}

func TestMovementTotalsIgnoresUnownedAndInvalidSegments(t *testing.T) {
	manifest := &Manifest{EndFrame: 20, CaptureDelayMs: 1000, Entities: []EntityDef{{ID: 1, Type: "unit"}, {ID: 2, Type: "unit"}}}
	positions := []PlayerPosition{
		{EntityID: 99, Frame: 0}, // no manifest owner
		{EntityID: 1, Frame: 0, X: 0},
		{EntityID: 1, Frame: 5, X: 500}, // implausible jump
		{EntityID: 1, Frame: 10, X: 501},
		{EntityID: 2, Frame: 15, X: 800}, // respawn entity breaks continuity
	}
	got := movementTotals(manifest, map[uint32]string{1: "player", 2: "player"}, positions)
	assert.Equal(t, map[string]float64{"player": 1}, got)
	assert.Equal(t, uint32(1), movementSampleStep(11000))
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
		FrameNum: 15, Entities: []*pbv1.EntityState{{EntityId: 1, IsPlayer: true, PosX: 9}, {EntityId: 99}},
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
		Soldiers: []*pbv2.SoldierDef{
			{Id: 1, Name: "Walker", IsPlayer: true, StartFrame: 0, EndFrame: 10},
			{Id: 2, Name: "Short stint", IsPlayer: true, StartFrame: 0, EndFrame: 0},
			{Id: 3, Name: "AI slot", IsPlayer: true, StartFrame: 0, EndFrame: 10},
		},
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
			Soldiers: []*pbv2.SoldierState{{Id: 1, IsPlayer: true, Position: &pbv2.Position3D{X: float32(frame / 5), Y: 0}}, {Id: 99}},
		})
	}
	frames[0].Soldiers = append(frames[0].Soldiers, &pbv2.SoldierState{Id: 2, IsPlayer: true}, &pbv2.SoldierState{Id: 3})
	data, err = proto.Marshal(&pbv2.Chunk{Index: 0, StartFrame: 0, FrameCount: 11, Frames: frames})
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(recordingDir, "chunks", "0000.pb"), data, 0o600))
	storageManifest, err := NewProtobufEngine(dir).GetManifest(context.Background(), "recording")
	require.NoError(t, err)

	distance, err := NewProtobufEngine(dir).ReadPlayerPositionSamples(context.Background(), "recording", storageManifest, map[uint32]string{
		1: "name:walker", 2: "name:short stint", 3: "name:ai slot",
	})

	require.NoError(t, err)
	assert.Equal(t, 2.0, distance["name:walker"].DistanceTraveledMeters)
	assert.True(t, distance["name:walker"].HasDistance)
	assert.Equal(t, 11.0, distance["name:walker"].PlayTimeSeconds)
	assert.True(t, distance["name:walker"].HasPlayerControlStates)
	assert.Equal(t, PlayerPositionStatistics{HasPlayerControlStates: true, PlayTimeSeconds: 1}, distance["name:short stint"])
	assert.Equal(t, PlayerPositionStatistics{HasPlayerControlStates: true}, distance["name:ai slot"])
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
