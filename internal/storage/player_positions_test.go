package storage

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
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

func TestConvertedMissingCoordinatesDoNotCreateMovement(t *testing.T) {
	dir := t.TempDir()
	positions := make([]any, 0, 11)
	for frame := uint32(0); frame <= 10; frame++ {
		coordinates := []any{100.0, 200.0}
		if frame == 5 {
			coordinates = []any{nil, nil}
		}
		positions = append(positions, []any{coordinates, 0, 1, 0, "Walker", 1})
	}
	recording := map[string]any{
		"worldName": "altis", "missionName": "Stationary", "endFrame": 10, "captureDelay": 1,
		"entities": []any{map[string]any{
			"id": 1, "type": "unit", "name": "Walker", "side": "WEST", "isPlayer": 1,
			"startFrameNum": 0, "positions": positions,
		}},
	}
	data, err := json.Marshal(recording)
	require.NoError(t, err)
	jsonPath := filepath.Join(dir, "stationary.json")
	require.NoError(t, os.WriteFile(jsonPath, data, 0o600))
	jsonEngine := NewJSONEngine(dir)
	jsonManifest, err := jsonEngine.StreamManifest(t.Context(), "stationary")
	require.NoError(t, err)
	owners := map[uint32]string{1: "name:walker"}
	jsonStats, err := jsonEngine.ReadPlayerPositionSamples(t.Context(), "stationary", jsonManifest, owners)
	require.NoError(t, err)

	convertedPath := filepath.Join(dir, "stationary-v1")
	require.NoError(t, NewConverter(100).Convert(t.Context(), jsonPath, convertedPath))
	protobufEngine := NewProtobufEngine(dir)
	protobufManifest, err := protobufEngine.GetManifest(t.Context(), "stationary-v1")
	require.NoError(t, err)
	protobufStats, err := protobufEngine.ReadPlayerPositionSamples(t.Context(), "stationary-v1", protobufManifest, owners)
	require.NoError(t, err)

	assert.Equal(t, jsonStats["name:walker"], protobufStats["name:walker"])
	assert.Equal(t, PlayerPositionStatistics{HasPlayerControlStates: true, PlayTimeSeconds: 11}, protobufStats["name:walker"])
	chunkData, err := os.ReadFile(filepath.Join(convertedPath, "chunks", "0000.pb"))
	require.NoError(t, err)
	var chunk pbv1.Chunk
	require.NoError(t, proto.Unmarshal(chunkData, &chunk))
	require.True(t, chunk.Frames[5].Entities[0].PositionMissing)
}

func TestReadJSONPlayerTelemetryPropagatesCancellationDuringPositionScan(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "walk.json")
	require.NoError(t, os.WriteFile(path, []byte(`{"endFrame":1,"captureDelay":1,"entities":[{"id":1,"type":"unit","positions":[[[0,0],0,1,0,"Pilot",1]]}]}`), 0o600))
	ctx := &cancelAfterErrChecks{Context: t.Context(), remaining: 1}
	manifest := &Manifest{EndFrame: 1, CaptureDelayMs: 1000, Entities: []EntityDef{{ID: 1, Type: "unit", StartFrame: 0, EndFrame: 1}}}
	_, err := ReadJSONPlayerTelemetry(ctx, path, manifest, map[uint32]string{1: "player"})
	require.ErrorIs(t, err, context.Canceled)
}

type cancelAfterErrChecks struct {
	context.Context
	remaining int
}

func (c *cancelAfterErrChecks) Err() error {
	if c.remaining == 0 {
		return context.Canceled
	}
	c.remaining--
	return nil
}

func TestUnflaggedMovementStartsNewStintAfterEmptyRow(t *testing.T) {
	dir := t.TempDir()
	positions := make([]any, 0, 20)
	for frame := uint32(0); frame <= 19; frame++ {
		if frame == 6 {
			positions = append(positions, []any{})
			continue
		}
		x := 0.0
		if frame >= 7 && frame < 12 {
			x = 100
		} else if frame == 12 {
			x = 400
		} else if frame == 13 {
			x = 10000
		} else if frame >= 14 && frame < 19 {
			x = 500
		} else if frame == 19 {
			x = 800
		}
		row := []any{[]any{x, 0.0}, 0, 1}
		if frame <= 4 || frame == 13 {
			row = []any{[]any{x, 0.0}, 0, 1, 0, "Walker", 0}
		}
		positions = append(positions, row)
	}
	recording := map[string]any{
		"worldName": "altis", "missionName": "Reconnect", "endFrame": 19, "captureDelay": 1,
		"entities": []any{map[string]any{
			"id": 1, "type": "unit", "name": "Walker", "side": "WEST", "isPlayer": 1,
			"startFrameNum": 0, "positions": positions,
		}},
	}
	data, err := json.Marshal(recording)
	require.NoError(t, err)
	jsonPath := filepath.Join(dir, "reconnect.json")
	require.NoError(t, os.WriteFile(jsonPath, data, 0o600))
	jsonEngine := NewJSONEngine(dir)
	jsonManifest, err := jsonEngine.StreamManifest(t.Context(), "reconnect")
	require.NoError(t, err)
	owners := map[uint32]string{1: "name:walker"}
	jsonStats, err := jsonEngine.ReadPlayerPositionSamples(t.Context(), "reconnect", jsonManifest, owners)
	require.NoError(t, err)

	convertedPath := filepath.Join(dir, "reconnect-v1")
	require.NoError(t, NewConverter(100).Convert(t.Context(), jsonPath, convertedPath))
	protobufEngine := NewProtobufEngine(dir)
	protobufManifest, err := protobufEngine.GetManifest(t.Context(), "reconnect-v1")
	require.NoError(t, err)
	protobufStats, err := protobufEngine.ReadPlayerPositionSamples(t.Context(), "reconnect-v1", protobufManifest, owners)
	require.NoError(t, err)

	assert.Equal(t, PlayerPositionStatistics{HasDistance: true, DistanceTraveledMeters: 600, HasPlayerControlStates: true}, jsonStats["name:walker"])
	assert.Equal(t, jsonStats["name:walker"], protobufStats["name:walker"])
}

func TestReadPlayerTelemetryMarksExplicitAIControlAsKnown(t *testing.T) {
	dir := t.TempDir()
	data := []byte(`{"endFrame":10,"captureDelay":1,"entities":[{"id":1,"type":"unit","isPlayer":1,"positions":[[[0,0],0,1,0,"AI",0],[[1,0],0,1,0,"AI",0]]}]}`)
	require.NoError(t, os.WriteFile(filepath.Join(dir, "ai.json"), data, 0o600))
	engine := NewJSONEngine(dir)
	manifest, err := engine.StreamManifest(t.Context(), "ai")
	require.NoError(t, err)
	telemetry, err := engine.ReadPlayerTelemetry(t.Context(), "ai", manifest, map[uint32]string{1: "player"})
	require.NoError(t, err)
	assert.Equal(t, PlayerPositionStatistics{HasPlayerControlStates: true, PlayTimeSeconds: 0}, telemetry.Movement["player"])
	controlled, known := telemetry.Control.At(1, 1)
	assert.False(t, controlled)
	assert.True(t, known, "an explicit AI flag distinguishes observed AI from missing flags")
}

// TestReadPlayerTelemetryFromConvertedV1Control reads a converted unit that
// recorded its player-control flag as the JSON it came from: a state with the
// flag and without player control was AI, and a state whose row had no flag
// says nothing of control. A conversion without the flag, as made before it
// existed, keeps reading such a state as unrecorded control.
func TestReadPlayerTelemetryFromConvertedV1Control(t *testing.T) {
	for _, tc := range []struct {
		name     string
		recorded bool
		missing  bool
		want     PlayerPositionStatistics
		known    bool
	}{
		{name: "control recorded", recorded: true, want: PlayerPositionStatistics{HasPlayerControlStates: true}, known: true},
		// Nothing is known, and the index falls back to the slot's lifetime.
		{name: "rows without the flag", recorded: true, missing: true},
		{name: "older conversion"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			writeMovementProtobuf(t, filepath.Join(dir, "ai"), &pbv1.Manifest{
				Version: 1, EndFrame: 1, ChunkSize: 2, ChunkCount: 1, CaptureDelayMs: 1000,
				Entities: []*pbv1.EntityDef{{Id: 1, Type: pbv1.EntityType_ENTITY_TYPE_UNIT, Name: "AI", IsPlayer: true,
					EndFrame: 1, PlayerControlRecorded: tc.recorded}},
			}, &pbv1.Chunk{Index: 0, StartFrame: 0, FrameCount: 2, Frames: []*pbv1.Frame{
				{FrameNum: 0, Entities: []*pbv1.EntityState{{EntityId: 1, Alive: 1, PlayerFlagMissing: tc.missing}}},
				{FrameNum: 1, Entities: []*pbv1.EntityState{{EntityId: 1, Alive: 1, PosX: 1, PlayerFlagMissing: tc.missing}}},
			}})
			engine := NewProtobufEngine(dir)
			manifest, err := engine.GetManifest(t.Context(), "ai")
			require.NoError(t, err)
			telemetry, err := engine.ReadPlayerTelemetry(t.Context(), "ai", manifest, map[uint32]string{1: "player"})
			require.NoError(t, err)
			assert.Equal(t, tc.want, telemetry.Movement["player"])
			controlled, known := telemetry.Control.At(1, 1)
			assert.False(t, controlled)
			assert.Equal(t, tc.known, known)
		})
	}
}

func TestReadPlayerTelemetryRejectsV1ChunkWithoutEveryFrame(t *testing.T) {
	manifest := &pbv1.Manifest{
		Version: 1, EndFrame: 2, ChunkSize: 3, ChunkCount: 1, CaptureDelayMs: 1000,
		Entities: []*pbv1.EntityDef{{Id: 1, Type: pbv1.EntityType_ENTITY_TYPE_UNIT, Name: "Walker", IsPlayer: true, EndFrame: 2}},
	}
	state := []*pbv1.EntityState{{EntityId: 1, IsPlayer: true}}
	for name, frames := range map[string][]*pbv1.Frame{
		"missing frame":  {{FrameNum: 0, Entities: state}, {FrameNum: 1, Entities: state}},
		"repeated frame": {{FrameNum: 0, Entities: state}, {FrameNum: 1, Entities: state}, {FrameNum: 1, Entities: state}},
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			writeMovementProtobuf(t, filepath.Join(dir, "partial"), manifest, &pbv1.Chunk{Index: 0, StartFrame: 0, FrameCount: 3, Frames: frames})
			engine := NewProtobufEngine(dir)
			storageManifest, err := engine.GetManifest(t.Context(), "partial")
			require.NoError(t, err)
			_, err = engine.ReadPlayerTelemetry(t.Context(), "partial", storageManifest, map[uint32]string{1: "player"})
			assert.ErrorIs(t, err, ErrIncompletePlayerPositionData)
		})
	}
}

func TestReadPlayerTelemetryAcceptsHistoricalV1ExclusiveEndFrame(t *testing.T) {
	dir := t.TempDir()
	manifest := &pbv1.Manifest{
		Version: 1, EndFrame: 10, ChunkSize: 300, ChunkCount: 1, CaptureDelayMs: 1000,
		Entities: []*pbv1.EntityDef{{Id: 1, Type: pbv1.EntityType_ENTITY_TYPE_UNIT, Name: "Walker", IsPlayer: true, StartFrame: 0, EndFrame: 9}},
	}
	frames := make([]*pbv1.Frame, 0, 10)
	for frame := uint32(0); frame < 10; frame++ {
		frames = append(frames, &pbv1.Frame{FrameNum: frame, Entities: []*pbv1.EntityState{{EntityId: 1, PosX: float32(frame), IsPlayer: true}}})
	}
	writeMovementProtobuf(t, filepath.Join(dir, "historical"), manifest, &pbv1.Chunk{
		Index: 0, StartFrame: 0, FrameCount: 10, Frames: frames,
	})

	engine := NewProtobufEngine(dir)
	storageManifest, err := engine.GetManifest(t.Context(), "historical")
	require.NoError(t, err)
	telemetry, err := engine.ReadPlayerTelemetry(t.Context(), "historical", storageManifest, map[uint32]string{1: "player"})
	require.NoError(t, err)
	assert.Greater(t, telemetry.Movement["player"].DistanceTraveledMeters, 0.0)

	// The chunk header's count is its completeness claim. A cut with a shorter
	// header remains invalid even when it resembles a legacy end bound.
	partialDir := t.TempDir()
	writeMovementProtobuf(t, filepath.Join(partialDir, "historical"), manifest, &pbv1.Chunk{
		Index: 0, StartFrame: 0, FrameCount: 9, Frames: frames[:9],
	})
	partialEngine := NewProtobufEngine(partialDir)
	partialManifest, err := partialEngine.GetManifest(t.Context(), "historical")
	require.NoError(t, err)
	_, err = partialEngine.ReadPlayerTelemetry(t.Context(), "historical", partialManifest, map[uint32]string{1: "player"})
	assert.ErrorIs(t, err, ErrIncompletePlayerPositionData)
}

func TestReadPlayerPositionSamplesFromSparseProtobufV1BreaksMovementStints(t *testing.T) {
	dir := t.TempDir()
	manifest := &pbv1.Manifest{
		Version: 1, EndFrame: 12, ChunkSize: 13, ChunkCount: 1, CaptureDelayMs: 1000,
		Entities: []*pbv1.EntityDef{{Id: 1, Type: pbv1.EntityType_ENTITY_TYPE_UNIT, Name: "Walker", IsPlayer: true, StartFrame: 0, EndFrame: 12}},
	}
	var frames []*pbv1.Frame
	for frame := uint32(0); frame <= 12; frame++ {
		if frame == 6 {
			// The unit has no state in this frame.
			frames = append(frames, &pbv1.Frame{FrameNum: frame})
			continue
		}
		x := float32(frame)
		if frame >= 7 {
			x += 100
		}
		frames = append(frames, &pbv1.Frame{
			FrameNum: frame, Entities: []*pbv1.EntityState{{EntityId: 1, IsPlayer: true, PosX: x}},
		})
	}
	writeMovementProtobuf(t, filepath.Join(dir, "sparse"), manifest, &pbv1.Chunk{Index: 0, StartFrame: 0, FrameCount: 13, Frames: frames})
	storageManifest, err := NewProtobufEngine(dir).GetManifest(t.Context(), "sparse")
	require.NoError(t, err)
	stats, err := NewProtobufEngine(dir).ReadPlayerPositionSamples(t.Context(), "sparse", storageManifest, map[uint32]string{1: "player"})
	require.NoError(t, err)
	assert.Equal(t, PlayerPositionStatistics{HasDistance: true, DistanceTraveledMeters: 10, HasPlayerControlStates: true, PlayTimeSeconds: 12}, stats["player"])
}

func TestReadPlayerPositionSamplesStartsV1StintAfterAIControl(t *testing.T) {
	dir := t.TempDir()
	manifest := &pbv1.Manifest{
		Version: 1, EndFrame: 7, ChunkSize: 8, ChunkCount: 1, CaptureDelayMs: 1000,
		Entities: []*pbv1.EntityDef{{Id: 1, Type: pbv1.EntityType_ENTITY_TYPE_UNIT, Name: "Pilot", IsPlayer: true, StartFrame: 0, EndFrame: 7}},
	}
	var frames []*pbv1.Frame
	for frame := uint32(0); frame <= 7; frame++ {
		x := float32(frame * 100)
		if frame >= 2 {
			x = 100 + float32(frame-2)*10
		}
		frames = append(frames, &pbv1.Frame{
			FrameNum: frame, Entities: []*pbv1.EntityState{{EntityId: 1, IsPlayer: frame >= 2, PosX: x}},
		})
	}
	writeMovementProtobuf(t, filepath.Join(dir, "ai-transition"), manifest, &pbv1.Chunk{Index: 0, StartFrame: 0, FrameCount: 8, Frames: frames})
	storageManifest, err := NewProtobufEngine(dir).GetManifest(t.Context(), "ai-transition")
	require.NoError(t, err)
	stats, err := NewProtobufEngine(dir).ReadPlayerPositionSamples(t.Context(), "ai-transition", storageManifest, map[uint32]string{1: "player"})
	require.NoError(t, err)
	assert.Equal(t, PlayerPositionStatistics{HasDistance: true, DistanceTraveledMeters: 50, HasPlayerControlStates: true, PlayTimeSeconds: 6}, stats["player"])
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
				[[36, 40], 0, 1, 0, "Runner", true],
				[[136, 40], 0, 1, 0, "Runner", false]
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
		HasPlayerControlStates: true, PlayTimeSeconds: 10, HasDistance: true, DistanceTraveledMeters: 1,
	}, stats["runner"])
	telemetry, err := engine.ReadPlayerTelemetry(t.Context(), "walk", manifest, map[uint32]string{1: "walker", 2: "runner"})
	require.NoError(t, err)
	_, known := telemetry.Control.At(1, 0)
	assert.False(t, known, "null and unrecognized flags remain unknown")
}

func TestReadPlayerPositionSamplesFromProtobufV1(t *testing.T) {
	dir := t.TempDir()
	manifest := &pbv1.Manifest{
		Version: 1, EndFrame: 10, ChunkSize: 11, ChunkCount: 1, CaptureDelayMs: 1000,
		Entities: []*pbv1.EntityDef{{Id: 1, Type: pbv1.EntityType_ENTITY_TYPE_UNIT, Name: "Walker", IsPlayer: true, StartFrame: 0, EndFrame: 10}},
	}
	frames := v1MovementFrames(1)
	frames[10].Entities = append(frames[10].Entities, &pbv1.EntityState{EntityId: 99})
	writeMovementProtobuf(t, filepath.Join(dir, "recording"), manifest, &pbv1.Chunk{Index: 0, StartFrame: 0, FrameCount: 11, Frames: frames})
	storageManifest, err := NewProtobufEngine(dir).GetManifest(context.Background(), "recording")
	require.NoError(t, err)

	distance, err := NewProtobufEngine(dir).ReadPlayerPositionSamples(context.Background(), "recording", storageManifest, map[uint32]string{1: "name:walker"})

	require.NoError(t, err)
	assert.Equal(t, 2.0, distance["name:walker"].DistanceTraveledMeters)
	assert.True(t, distance["name:walker"].HasDistance)
	assert.Equal(t, 11.0, distance["name:walker"].PlayTimeSeconds)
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
			{Id: 4, Name: "Observed AI", IsPlayer: true, StartFrame: 0, EndFrame: 10},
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
	frames[0].Soldiers = append(frames[0].Soldiers, &pbv2.SoldierState{Id: 2, IsPlayer: true}, &pbv2.SoldierState{Id: 3}, &pbv2.SoldierState{Id: 4, Lifestate: 1, Position: &pbv2.Position3D{X: 1}})
	data, err = proto.Marshal(&pbv2.Chunk{Index: 0, StartFrame: 0, FrameCount: 11, Frames: frames})
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(recordingDir, "chunks", "0000.pb"), data, 0o600))
	storageManifest, err := NewProtobufEngine(dir).GetManifest(context.Background(), "recording")
	require.NoError(t, err)

	distance, err := NewProtobufEngine(dir).ReadPlayerPositionSamples(context.Background(), "recording", storageManifest, map[uint32]string{
		1: "name:walker", 2: "name:short stint", 3: "name:ai slot", 4: "name:observed ai",
	})

	require.NoError(t, err)
	assert.Equal(t, 2.0, distance["name:walker"].DistanceTraveledMeters)
	assert.True(t, distance["name:walker"].HasDistance)
	assert.Equal(t, 11.0, distance["name:walker"].PlayTimeSeconds)
	assert.True(t, distance["name:walker"].HasPlayerControlStates)
	assert.Equal(t, PlayerPositionStatistics{HasPlayerControlStates: true, PlayTimeSeconds: 1}, distance["name:short stint"])
	assert.Equal(t, PlayerPositionStatistics{HasPlayerControlStates: true}, distance["name:ai slot"])
	assert.Equal(t, PlayerPositionStatistics{HasPlayerControlStates: true}, distance["name:observed ai"])
	telemetry, err := NewProtobufEngine(dir).ReadPlayerTelemetry(context.Background(), "recording", storageManifest, map[uint32]string{
		1: "name:walker", 2: "name:short stint", 3: "name:ai slot", 4: "name:observed ai",
	})
	require.NoError(t, err)
	controlled, known := telemetry.Control.At(4, 0)
	assert.False(t, controlled)
	assert.True(t, known, "a real v2 AI state carries authoritative false control")
	_, known = telemetry.Control.At(3, 0)
	assert.False(t, known, "an ID-only disconnect break carries no control evidence")
}

// TestReadPlayerTelemetryReadsV2ControlWithoutCaptureInterval reads a native
// recording without a capture interval: movement cannot be timed, but the
// control its states record still decides event attribution.
func TestReadPlayerTelemetryReadsV2ControlWithoutCaptureInterval(t *testing.T) {
	dir := t.TempDir()
	recordingDir := filepath.Join(dir, "recording")
	require.NoError(t, os.MkdirAll(filepath.Join(recordingDir, "chunks"), 0o700))
	chunkData, err := proto.Marshal(&pbv2.Chunk{Index: 0, StartFrame: 0, FrameCount: 2, Frames: []*pbv2.Frame{
		{FrameNum: 0, Soldiers: []*pbv2.SoldierState{{Id: 1, IsPlayer: true, Position: &pbv2.Position3D{}}}},
		{FrameNum: 1, Soldiers: []*pbv2.SoldierState{{Id: 1, Position: &pbv2.Position3D{X: 1}}}},
	}})
	require.NoError(t, err)
	digest := sha256.Sum256(chunkData)
	data, err := proto.Marshal(&pbv2.Manifest{
		Version: 2, FrameCount: 2, ChunkSize: 2, ChunkCount: 1, ChunkSha256: [][]byte{digest[:]},
		Soldiers: []*pbv2.SoldierDef{{Id: 1, Name: "Walker", IsPlayer: true, StartFrame: 0, EndFrame: 1}},
	})
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(recordingDir, "manifest.pb"), data, 0o600))
	var compressed bytes.Buffer
	writer := gzip.NewWriter(&compressed)
	_, err = writer.Write(chunkData)
	require.NoError(t, err)
	require.NoError(t, writer.Close())
	chunkPath := filepath.Join(recordingDir, "chunks", "0000.pb")
	require.NoError(t, os.WriteFile(chunkPath+PrecompressSuffix[EncodingGzip], compressed.Bytes(), 0o600))
	engine := NewProtobufEngine(dir)
	manifest, err := engine.GetManifest(t.Context(), "recording")
	require.NoError(t, err)

	telemetry, err := engine.ReadPlayerTelemetry(t.Context(), "recording", manifest, map[uint32]string{1: "player"})

	require.NoError(t, err)
	assert.Empty(t, telemetry.Movement, "movement needs a capture interval")
	controlled, known := telemetry.Control.At(1, 0)
	assert.True(t, controlled)
	assert.True(t, known)
	controlled, known = telemetry.Control.At(1, 1)
	assert.False(t, controlled)
	assert.True(t, known, "an AI state is known control even without timing")

	manifest.ChunkSHA256[0] = make([]byte, sha256.Size)
	_, err = engine.ReadPlayerTelemetry(t.Context(), "recording", manifest, map[uint32]string{1: "player"})
	require.ErrorIs(t, err, ErrIncompletePlayerPositionData)
	assert.Contains(t, err.Error(), "digest mismatch")
	manifest.ChunkSHA256[0] = []byte{1}
	_, err = engine.ReadPlayerTelemetry(t.Context(), "recording", manifest, map[uint32]string{1: "player"})
	require.ErrorIs(t, err, ErrIncompletePlayerPositionData)
	assert.Contains(t, err.Error(), "invalid length")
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
	// Test through the real JSON reader: slot 1 starts at frame 0 (sampled at
	// 0, 5, 10) and replacement slot 2 starts at frame 3 (sampled at 3, 8,
	// moving 5 m). Interleaving samples must not erase slot 2's 5 m segment.
	dir := t.TempDir()
	slot1 := make([]any, 11)
	for f := 0; f <= 10; f++ {
		slot1[f] = []any{[]any{float64(f * 20), 0.0, 0.0}, 0, 1, 0, "Walker", 1}
	}
	slot2 := make([]any, 8)
	for f := 0; f < 8; f++ {
		slot2[f] = []any{[]any{float64(f), 0.0, 0.0}, 0, 1, 0, "Walker", 1}
	}
	recording := map[string]any{
		"worldName": "altis", "missionName": "Respawn Overlap", "endFrame": 10, "captureDelay": 1,
		"entities": []any{
			map[string]any{"id": 1, "type": "unit", "name": "Walker", "side": "WEST", "isPlayer": 1, "startFrameNum": 0, "positions": slot1},
			map[string]any{"id": 2, "type": "unit", "name": "Walker", "side": "WEST", "isPlayer": 1, "startFrameNum": 3, "positions": slot2},
		},
	}
	data, err := json.Marshal(recording)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(dir, "overlap.json"), data, 0o600))
	engine := NewJSONEngine(dir)
	manifest, err := engine.StreamManifest(t.Context(), "overlap")
	require.NoError(t, err)

	stats, err := engine.ReadPlayerPositionSamples(t.Context(), "overlap", manifest, map[uint32]string{1: "uid:1", 2: "uid:1"})
	require.NoError(t, err)
	assert.True(t, stats["uid:1"].HasDistance)
	assert.Equal(t, 5.0, stats["uid:1"].DistanceTraveledMeters)

	// Earlier non-overlapping movement before respawn is preserved, and equal-start
	// slots tie-break deterministically by lower entity ID.
	m2 := &Manifest{EndFrame: 15, CaptureDelayMs: 1000, Entities: []EntityDef{
		{ID: 1, Type: "unit", StartFrame: 0},
		{ID: 2, Type: "unit", StartFrame: 0},
		{ID: 3, Type: "unit", StartFrame: 8},
	}}
	positions := []PlayerPosition{
		{EntityID: 1, Frame: 0, StartFrame: 0, X: 0},
		{EntityID: 1, Frame: 5, StartFrame: 0, X: 10},
		{EntityID: 1, Frame: 10, StartFrame: 0, X: 110},
		{EntityID: 2, Frame: 0, StartFrame: 0, X: 0},
		{EntityID: 2, Frame: 5, StartFrame: 0, X: 30}, // loses to entity 1 (same start, higher ID)
		{EntityID: 3, Frame: 8, StartFrame: 8, X: 0},
		{EntityID: 3, Frame: 13, StartFrame: 8, X: 5},
	}
	assert.Equal(t, map[string]float64{"uid:1": 15}, movementTotals(m2, map[uint32]string{1: "uid:1", 2: "uid:1", 3: "uid:1"}, positions))
}

func TestReadPlayerPositionSamplesRejectsTruncatedAndMismatchedChunks(t *testing.T) {
	for _, version := range []uint32{1, 2} {
		t.Run("v"+string(rune('0'+version)), func(t *testing.T) {
			manifest := &Manifest{
				Version: version, EndFrame: 10, ChunkSize: 11, ChunkCount: 1, CaptureDelayMs: 1000,
				Entities: []EntityDef{{ID: 1, Type: "unit", IsPlayer: true, StartFrame: 0, EndFrame: 10}},
			}
			cases := []struct {
				name  string
				bytes []byte
			}{
				{name: "zero-byte chunk", bytes: []byte{}},
				{name: "wrong index", bytes: mustMarshalChunk(t, version, 1, 0, 11)},
				{name: "wrong start frame", bytes: mustMarshalChunk(t, version, 0, 5, 11)},
				{name: "truncated frame count", bytes: mustMarshalChunk(t, version, 0, 0, 5)},
				{name: "oversized frame count", bytes: mustMarshalChunk(t, version, 0, 0, 20)},
			}
			for _, tc := range cases {
				t.Run(tc.name, func(t *testing.T) {
					dir := t.TempDir()
					chunkPath := filepath.Join(dir, "rec", "chunks", "0000.pb")
					require.NoError(t, os.MkdirAll(filepath.Dir(chunkPath), 0o700))
					require.NoError(t, os.WriteFile(chunkPath, tc.bytes, 0o600))
					_, err := NewProtobufEngine(dir).ReadPlayerPositionSamples(t.Context(), "rec", manifest, map[uint32]string{1: "uid:1"})
					require.ErrorIs(t, err, ErrIncompletePlayerPositionData)
				})
			}
		})
	}
}

func TestReadPlayerTelemetryCollectsEventFrameSidesAcrossFormats(t *testing.T) {
	t.Run("JSON without player movement still collects combat event sides", func(t *testing.T) {
		dir := t.TempDir()
		data := []byte(`{
			"worldName":"altis", "missionName":"SideSwitch", "endFrame":5, "captureDelay":1,
			"entities":[
				{"id":1,"type":"unit","name":"Switcher","side":"WEST","isPlayer":0,"startFrameNum":0,"positions":[
					[[0,0],0,1,0,"Switcher",0,0,"Alpha","WEST"],
					[[1,0],0,1,0,"Switcher",0,0,"Alpha","EAST"],
					[[2,0],0,1,0,"Switcher",0,0,"Alpha","EAST"]
				]},
				{"id":2,"type":"unit","name":"Target","side":"WEST","isPlayer":0,"startFrameNum":0,"positions":[
					[[5,0],0,1,0,"Target",0,0,"Bravo","WEST"],
					[[5,0],0,1,0,"Target",0,0,"Bravo","WEST"],
					[[5,0],0,1,0,"Target",0,0,"Bravo","WEST"]
				]},
				{"id":99,"type":"unit","name":"Bystander","side":"CIV","isPlayer":0,"startFrameNum":0,"positions":[]}
			],
			"events":[[0,"connected","Switcher"],[2,"hit",2,[1,"MX"],5],[2,"killed",2,[1,"MX"],5]]
		}`)
		require.NoError(t, os.WriteFile(filepath.Join(dir, "switch.json"), data, 0o600))
		engine := NewJSONEngine(dir)
		emptyJSON, err := engine.ReadPlayerTelemetry(t.Context(), "switch", nil, nil)
		require.NoError(t, err)
		assert.Empty(t, emptyJSON.Movement)
		manifest, err := engine.StreamManifest(t.Context(), "switch")
		require.NoError(t, err)
		telemetry, err := engine.ReadPlayerTelemetry(t.Context(), "switch", manifest, nil)
		require.NoError(t, err)
		assert.Equal(t, "EAST", telemetry.EventSides[2][1])
		assert.Equal(t, "WEST", telemetry.EventSides[2][2])
	})

	t.Run("Protobuf v1 and v2 collect combat event sides without player movement", func(t *testing.T) {
		dir := t.TempDir()
		v1Manifest := &pbv1.Manifest{
			Version: 1, EndFrame: 2, ChunkSize: 3, ChunkCount: 1, CaptureDelayMs: 1000,
			Entities: []*pbv1.EntityDef{
				{Id: 1, Type: pbv1.EntityType_ENTITY_TYPE_UNIT, Name: "Switcher", Side: pbv1.Side_SIDE_WEST, StartFrame: 0, EndFrame: 2},
				{Id: 2, Type: pbv1.EntityType_ENTITY_TYPE_UNIT, Name: "Target", Side: pbv1.Side_SIDE_WEST, StartFrame: 0, EndFrame: 2},
			},
			Events: []*pbv1.Event{{FrameNum: 2, Type: "killed", SourceId: 1, TargetId: 2, Weapon: "MX"}},
		}
		v1Chunk := &pbv1.Chunk{Index: 0, StartFrame: 0, FrameCount: 3, Frames: []*pbv1.Frame{
			{FrameNum: 0}, {FrameNum: 1},
			{FrameNum: 2, Entities: []*pbv1.EntityState{{EntityId: 1, Side: "EAST"}, {EntityId: 2, Side: "WEST"}}},
		}}
		writeMovementProtobuf(t, filepath.Join(dir, "v1"), v1Manifest, v1Chunk)
		engine := NewProtobufEngine(dir)
		m1, err := engine.GetManifest(t.Context(), "v1")
		require.NoError(t, err)
		t1, err := engine.ReadPlayerTelemetry(t.Context(), "v1", m1, nil)
		require.NoError(t, err)
		assert.Equal(t, "EAST", t1.EventSides[2][1])
		assert.Equal(t, "WEST", t1.EventSides[2][2])

		v2Dir := filepath.Join(dir, "v2")
		require.NoError(t, os.MkdirAll(filepath.Join(v2Dir, "chunks"), 0o700))
		v2Manifest, err := proto.Marshal(&pbv2.Manifest{
			Version: 2, FrameCount: 3, ChunkSize: 10, ChunkCount: 1, CaptureDelayMs: 1000,
			Soldiers: []*pbv2.SoldierDef{
				{Id: 1, Name: "Switcher", Side: pbv2.Side_SIDE_WEST, StartFrame: 0, EndFrame: 2},
				{Id: 2, Name: "Target", Side: pbv2.Side_SIDE_WEST, StartFrame: 0, EndFrame: 2},
			},
			Events: []*pbv2.Event{
				{FrameNum: 2, Event: &pbv2.Event_Kill{Kill: &pbv2.KillEvent{KillerSoldierId: 1, VictimSoldierId: 2, WeaponName: "MX"}}},
				{FrameNum: 9, Event: &pbv2.Event_Hit{Hit: &pbv2.HitEvent{ShooterSoldierId: 1, VictimSoldierId: 2}}}, // out of bounds frame ignored
			},
		})
		require.NoError(t, err)
		require.NoError(t, os.WriteFile(filepath.Join(v2Dir, "manifest.pb"), v2Manifest, 0o600))
		v2Chunk, err := proto.Marshal(&pbv2.Chunk{Index: 0, StartFrame: 0, FrameCount: 10, Frames: []*pbv2.Frame{
			{FrameNum: 1, Soldiers: []*pbv2.SoldierState{{Id: 1, Side: "EAST"}, {Id: 2, Side: "WEST"}}},
		}})
		require.NoError(t, err)
		require.NoError(t, os.WriteFile(filepath.Join(v2Dir, "chunks", "0000.pb"), v2Chunk, 0o600))
		m2, err := engine.GetManifest(t.Context(), "v2")
		require.NoError(t, err)
		t2, err := engine.ReadPlayerTelemetry(t.Context(), "v2", m2, nil)
		require.NoError(t, err)
		assert.Equal(t, "EAST", t2.EventSides[2][1], "sparse v2 side switch at frame 1 carries forward to frame 2")
		assert.Equal(t, "WEST", t2.EventSides[2][2])

		// Empty telemetry shortcut when neither movement nor combat events exist.
		emptyTelemetry, err := engine.ReadPlayerTelemetry(t.Context(), "v2", &Manifest{EndFrame: 2}, nil)
		require.NoError(t, err)
		assert.Empty(t, emptyTelemetry.Movement)
		assert.Empty(t, emptyTelemetry.EventSides)
	})
}

func mustMarshalChunk(t *testing.T, version, index, start, frameCount uint32) []byte {
	t.Helper()
	var (
		data []byte
		err  error
	)
	if version >= 2 {
		data, err = proto.Marshal(&pbv2.Chunk{Index: index, StartFrame: start, FrameCount: frameCount})
	} else {
		data, err = proto.Marshal(&pbv1.Chunk{Index: index, StartFrame: start, FrameCount: frameCount})
	}
	require.NoError(t, err)
	return data
}

func jsonPositions(start, end uint32) []any {
	positions := make([]any, 0, end-start+1)
	for frame := start; frame <= end; frame++ {
		positions = append(positions, []any{[]any{float64(frame / 5), 0.0, 0.0}, 0, 1, 0, "Walker", 1})
	}
	return positions
}

func v1MovementFrames(id uint32) []*pbv1.Frame {
	frames := make([]*pbv1.Frame, 0, 11)
	for frame := uint32(0); frame <= 10; frame++ {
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

func TestReadPlayerPositionSamplesExcludesAIMovementAndSplitsControlStints(t *testing.T) {
	t.Run("json breaks segments across AI takeover and release", func(t *testing.T) {
		dir := t.TempDir()
		// AI moves 0 -> 100 m (frames 0..2), player takes over and moves 100 -> 110 m
		// (frames 3..4), releases to AI (frame 5 at 200 m), resumes at 300 -> 305 m (frames 6..7).
		data := []byte(`{
			"endFrame": 7, "captureDelay": 5,
			"entities": [{
				"id": 1, "type": "unit", "name": "Driver", "isPlayer": 1,
				"positions": [
					[[0, 0], 0, 1, 0, "AI", 0],
					[[50, 0], 0, 1, 0, "AI", 0],
					[[100, 0], 0, 1, 0, "AI", 0],
					[[100, 0], 0, 1, 0, "Driver", 1],
					[[110, 0], 0, 1, 0, "Driver", 1],
					[[200, 0], 0, 1, 0, "AI", 0],
					[[300, 0], 0, 1, 0, "Driver", 1],
					[[305, 0], 0, 1, 0, "Driver", 1]
				]
			}]
		}`)
		require.NoError(t, os.WriteFile(filepath.Join(dir, "ai_takeover.json"), data, 0o600))
		engine := NewJSONEngine(dir)
		manifest, err := engine.StreamManifest(t.Context(), "ai_takeover")
		require.NoError(t, err)
		stats, err := engine.ReadPlayerPositionSamples(t.Context(), "ai_takeover", manifest, map[uint32]string{1: "name:driver"})
		require.NoError(t, err)
		assert.Equal(t, PlayerPositionStatistics{
			HasPlayerControlStates: true,
			PlayTimeSeconds:        20,
			HasDistance:            true,
			DistanceTraveledMeters: 15, // 10 m + 5 m; AI legs (100 m, 90 m, 100 m) excluded
		}, stats["name:driver"])
	})

	t.Run("v1 protobuf excludes AI movement when control flags are present and keeps legacy fallback", func(t *testing.T) {
		dir := t.TempDir()
		manifest := &pbv1.Manifest{
			Version: 1, EndFrame: 3, ChunkSize: 4, ChunkCount: 1, CaptureDelayMs: 5000,
			Entities: []*pbv1.EntityDef{
				{Id: 1, Type: pbv1.EntityType_ENTITY_TYPE_UNIT, Name: "Taken", IsPlayer: true, StartFrame: 0, EndFrame: 3},
				{Id: 2, Type: pbv1.EntityType_ENTITY_TYPE_UNIT, Name: "Legacy", IsPlayer: true, StartFrame: 0, EndFrame: 3},
			},
		}
		frames := []*pbv1.Frame{
			{FrameNum: 0, Entities: []*pbv1.EntityState{
				{EntityId: 1, IsPlayer: false, PosX: 0},
				{EntityId: 2, IsPlayer: false, PosX: 0},
			}},
			{FrameNum: 1, Entities: []*pbv1.EntityState{
				{EntityId: 1, IsPlayer: false, PosX: 100},
				{EntityId: 2, IsPlayer: false, PosX: 2},
			}},
			{FrameNum: 2, Entities: []*pbv1.EntityState{
				{EntityId: 1, IsPlayer: true, PosX: 100},
				{EntityId: 2, IsPlayer: false, PosX: 4},
			}},
			{FrameNum: 3, Entities: []*pbv1.EntityState{
				{EntityId: 1, IsPlayer: true, PosX: 110},
				{EntityId: 2, IsPlayer: false, PosX: 6},
			}},
		}
		writeMovementProtobuf(t, filepath.Join(dir, "v1_ai"), manifest, &pbv1.Chunk{Index: 0, StartFrame: 0, FrameCount: 4, Frames: frames})
		engine := NewProtobufEngine(dir)
		storageManifest, err := engine.GetManifest(t.Context(), "v1_ai")
		require.NoError(t, err)
		stats, err := engine.ReadPlayerPositionSamples(t.Context(), "v1_ai", storageManifest, map[uint32]string{
			1: "name:taken", 2: "name:legacy",
		})
		require.NoError(t, err)
		assert.Equal(t, PlayerPositionStatistics{
			HasPlayerControlStates: true, PlayTimeSeconds: 10, HasDistance: true, DistanceTraveledMeters: 10,
		}, stats["name:taken"])
		assert.Equal(t, PlayerPositionStatistics{
			HasPlayerControlStates: false, PlayTimeSeconds: 0, HasDistance: true, DistanceTraveledMeters: 6,
		}, stats["name:legacy"])
	})

	t.Run("v2 protobuf breaks carry-forward at stored EndFrame and includes resumed states", func(t *testing.T) {
		dir := t.TempDir()
		// Simulate an already-stored v2 file where EndFrame remained at the
		// earlier disconnect frame 5 while states resumed on frames 20..30.
		manifest := &pbv2.Manifest{
			Version: 2, FrameCount: 31, ChunkSize: 31, ChunkCount: 1, CaptureDelayMs: 1000,
			Soldiers: []*pbv2.SoldierDef{
				{Id: 1, Name: "Reconnector", IsPlayer: true, StartFrame: 20, EndFrame: 5},
				{Id: 2, Name: "AITarget", IsPlayer: false, StartFrame: 0, EndFrame: 3},
			},
			Events: []*pbv2.Event{
				{FrameNum: 2, Event: &pbv2.Event_Hit{Hit: &pbv2.HitEvent{ShooterSoldierId: 1, VictimSoldierId: 2}}},
			},
		}
		recordingDir := filepath.Join(dir, "stored_reconnect")
		require.NoError(t, os.MkdirAll(filepath.Join(recordingDir, "chunks"), 0o700))
		mData, err := proto.Marshal(manifest)
		require.NoError(t, err)
		require.NoError(t, os.WriteFile(filepath.Join(recordingDir, "manifest.pb"), mData, 0o600))
		var frames []*pbv2.Frame
		for f := uint32(0); f <= 5; f++ {
			soldiers := []*pbv2.SoldierState{{Id: 1, IsPlayer: true, Lifestate: 1, Side: "EAST", Position: &pbv2.Position3D{X: float32(f * 10)}}}
			if f == 0 {
				soldiers = append(soldiers, &pbv2.SoldierState{Id: 2, IsPlayer: false, Lifestate: 1, Side: "WEST", Position: &pbv2.Position3D{X: 10}})
			}
			frames = append(frames, &pbv2.Frame{FrameNum: f, Soldiers: soldiers})
		}
		for f := uint32(20); f <= 30; f++ {
			frames = append(frames, &pbv2.Frame{
				FrameNum: f,
				Soldiers: []*pbv2.SoldierState{{Id: 1, IsPlayer: true, Lifestate: 1, Side: "EAST", Position: &pbv2.Position3D{X: float32(50 + (f-20)*10)}}},
			})
		}
		cData, err := proto.Marshal(&pbv2.Chunk{Index: 0, StartFrame: 0, FrameCount: 31, Frames: frames})
		require.NoError(t, err)
		require.NoError(t, os.WriteFile(filepath.Join(recordingDir, "chunks", "0000.pb"), cData, 0o600))

		engine := NewProtobufEngine(dir)
		storageManifest, err := engine.GetManifest(t.Context(), "stored_reconnect")
		require.NoError(t, err)
		telemetry, err := engine.ReadPlayerTelemetry(t.Context(), "stored_reconnect", storageManifest, map[uint32]string{
			1: "name:reconnector",
		})
		require.NoError(t, err)
		assert.Equal(t, PlayerPositionStatistics{
			HasPlayerControlStates: true, PlayTimeSeconds: 17, HasDistance: true, DistanceTraveledMeters: 150,
		}, telemetry.Movement["name:reconnector"])
		assert.Equal(t, "EAST", telemetry.EventSides[2][1], "first-stint hit before stale StartFrame uses recorded side")
		assert.Equal(t, "WEST", telemetry.EventSides[2][2])
	})
}

// An empty v1 row is a disconnected frame, as a native break state is: control
// after it is a new stint, so no movement leg spans the gap even when it is
// exactly one sample step long.
func TestJSONTelemetryStartsANewStintAfterADisconnectedRow(t *testing.T) {
	dir := t.TempDir()
	// A 2.5 s capture delay samples every second frame.
	data := []byte(`{
		"endFrame": 4, "captureDelay": 2.5,
		"entities": [{
			"id": 1, "type": "unit", "name": "Reconnector", "isPlayer": 1,
			"positions": [
				[[0, 0], 0, 1, 0, "Reconnector", 1],
				[],
				[[100, 0], 0, 1, 0, "Reconnector", 1],
				[[101, 0], 0, 1, 0, "Reconnector", 1],
				[[102, 0], 0, 1, 0, "Reconnector", 1]
			]
		}]
	}`)
	require.NoError(t, os.WriteFile(filepath.Join(dir, "gap.json"), data, 0o600))
	engine := NewJSONEngine(dir)
	manifest, err := engine.StreamManifest(t.Context(), "gap")
	require.NoError(t, err)
	telemetry, err := engine.ReadPlayerTelemetry(t.Context(), "gap", manifest, map[uint32]string{1: "name:reconnector"})
	require.NoError(t, err)
	assert.Equal(t, PlayerPositionStatistics{
		HasPlayerControlStates: true, PlayTimeSeconds: 10, HasDistance: true, DistanceTraveledMeters: 2,
	}, telemetry.Movement["name:reconnector"])
	assert.Equal(t, PlayerControl{1: {{Start: 0, End: 0, Player: true}, {Start: 2, End: 4, Player: true}}}, telemetry.Control)
}

func TestPlayerControlRanges(t *testing.T) {
	control := make(PlayerControl)
	for _, frame := range []uint32{3, 4, 4, 5, 9, 10} {
		control.add(7, frame, true)
	}
	control.add(7, 11, false)
	control.add(7, 12, false)
	assert.Equal(t, PlayerControl{7: {{Start: 3, End: 5, Player: true}, {Start: 9, End: 10, Player: true}, {Start: 11, End: 12}}}, control)
	for frame, want := range map[uint32]bool{3: true, 5: true, 9: true, 10: true, 11: false, 12: false} {
		controlled, known := control.At(7, frame)
		assert.True(t, known, "frame %d", frame)
		assert.Equal(t, want, controlled, "frame %d", frame)
	}
	for _, frame := range []uint32{2, 6, 13} {
		controlled, known := control.At(7, frame)
		assert.False(t, controlled)
		assert.False(t, known, "frame %d carried no control flag", frame)
	}
	controlled, known := control.At(8, 3)
	assert.False(t, controlled)
	assert.False(t, known, "a unit without control state is unknown")
}
