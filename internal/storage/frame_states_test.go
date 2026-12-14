package storage

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	pbv1 "github.com/OCAP2/web/pkg/schemas/protobuf/v1"
	pbv2 "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/proto"
)

func TestReadJSONFrameStates(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mission.json")
	require.NoError(t, os.WriteFile(path, []byte(`{
		"missionName": "Synthetic", "worldName": "altis", "endFrame": 5, "captureDelay": 1,
		"entities": [
			{"id": 2, "type": "unit", "startFrameNum": 1, "positions": [
				[[10, 20, 1], 90, 1, 0, "Alice", 1, 0, "Alpha", "WEST"],
				[[11, 21, 1], 95, 2, 7, "Alice", 1, 0, "Alpha", "WEST"]
			]},
			{"id": 7, "type": "vehicle", "startFrameNum": 0, "positions": [
				[[30, 40, 0], 180, 1, [2], [0, 4]]
			]},
			{"id": 1, "type": "unit", "startFrameNum": 3, "positions": [[[1, 1], 0, 1, 0, "Late", 0]]}
		]
	}`), 0o644))

	states, err := ReadJSONFrameStates(t.Context(), path, 2)
	require.NoError(t, err)
	require.Len(t, states, 2, "an entity without a state at the frame is left out")
	assert.Equal(t, FrameState{EntityID: 2, X: 11, Y: 21, Z: 1, Bearing: 95, Alive: true, Unconscious: true, InVehicle: true,
		VehicleID: 7, Name: "Alice", IsPlayer: true, Group: "Alpha", Side: "WEST"}, states[0])
	assert.Equal(t, FrameState{EntityID: 7, Vehicle: true, X: 30, Y: 40, Bearing: 180, Alive: true, CrewIDs: []uint32{2}}, states[1])

	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	_, err = ReadJSONFrameStates(ctx, path, 2)
	require.ErrorIs(t, err, context.Canceled)
	_, err = ReadJSONFrameStates(t.Context(), filepath.Join(t.TempDir(), "missing.json"), 2)
	require.Error(t, err)
}

func writeChunk(t *testing.T, dir string, index uint32, m proto.Message) {
	t.Helper()
	data, err := proto.Marshal(m)
	require.NoError(t, err)
	chunks := filepath.Join(dir, "chunks")
	require.NoError(t, os.MkdirAll(chunks, 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(chunks, fmt.Sprintf("%04d.pb", index)), data, 0o644))
}

func TestReadProtobufFrameStatesV1(t *testing.T) {
	data := t.TempDir()
	dir := filepath.Join(data, "op")
	writeChunk(t, dir, 0, &pbv1.Chunk{Frames: []*pbv1.Frame{{FrameNum: 1, Entities: []*pbv1.EntityState{{EntityId: 9}}}}})
	writeChunk(t, dir, 1, &pbv1.Chunk{Frames: []*pbv1.Frame{
		{FrameNum: 10, Entities: []*pbv1.EntityState{
			{EntityId: 4, PosX: 5, PosY: 6, Direction: 10, Alive: 1, CrewIds: []uint32{3}},
			{EntityId: 3, PosX: 5, PosY: 6, PosZ: 2, Alive: 1, IsInVehicle: true, VehicleId: 4, Name: "Bob", IsPlayer: true, GroupName: "Red", Side: "EAST"},
		}},
		{FrameNum: 11, Entities: []*pbv1.EntityState{{EntityId: 3}}},
	}})
	m := &Manifest{Version: 1, ChunkSize: 10, ChunkCount: 2, Entities: []EntityDef{{ID: 4, Type: "vehicle"}, {ID: 3, Type: "unit"}}}

	states, err := ReadProtobufFrameStates(t.Context(), data, "op", m, 10)
	require.NoError(t, err)
	assert.Equal(t, []FrameState{
		{EntityID: 3, X: 5, Y: 6, Z: 2, Alive: true, InVehicle: true, VehicleID: 4, Name: "Bob", IsPlayer: true, Group: "Red", Side: "EAST"},
		{EntityID: 4, Vehicle: true, X: 5, Y: 6, Bearing: 10, Alive: true, CrewIDs: []uint32{3}},
	}, states)

	states, err = ReadProtobufFrameStates(t.Context(), data, "op", m, 500)
	require.NoError(t, err)
	assert.Empty(t, states, "a frame past the last chunk reads the last chunk")

	m.ChunkSize = 0
	states, err = ReadProtobufFrameStates(t.Context(), data, "op", m, 1)
	require.NoError(t, err)
	assert.Len(t, states, 1, "without a chunk size the first chunk is read")

	m.ChunkSize = 10
	_, err = ReadProtobufFrameStates(t.Context(), filepath.Join(data, "missing"), "op", m, 10)
	require.ErrorContains(t, err, "read chunk 1")
	require.NoError(t, os.WriteFile(filepath.Join(dir, "chunks", "0001.pb"), []byte{0xff, 0xff}, 0o644))
	_, err = ReadProtobufFrameStates(t.Context(), data, "op", m, 10)
	require.ErrorContains(t, err, "decode chunk 1")
	_, err = ReadProtobufFrameStates(t.Context(), data, "op", &Manifest{}, 1)
	require.ErrorContains(t, err, "no position chunks")
}

func TestReadProtobufFrameStatesV2(t *testing.T) {
	data := t.TempDir()
	dir := filepath.Join(data, "native")
	pos := func(x float32) *pbv2.Position3D { return &pbv2.Position3D{X: x, Y: x + 1, Z: 0} }
	writeChunk(t, dir, 0, &pbv2.Chunk{StartFrame: 0, Frames: []*pbv2.Frame{
		{FrameNum: 0,
			Soldiers: []*pbv2.SoldierState{
				{Id: 1, Position: pos(100), Lifestate: 1, Name: "Alice", IsPlayer: true, Side: "WEST", GroupName: "Alpha", Role: "Medic"},
				{Id: 2, Position: pos(200), Lifestate: 1, Name: "Bob", IsPlayer: true, Side: "EAST"},
				{Id: 5, Position: pos(500), Lifestate: 1, Side: "WEST"},
				{Id: 6, Lifestate: 1, Side: "CIV"},
			},
			Vehicles: []*pbv2.VehicleState{{Id: 9, Position: pos(900), Alive: true, Side: "WEST", CrewIds: []uint32{1}}, {Id: 10, Alive: true}, {Id: 11, Alive: true}, {Id: 12, Alive: true}},
		},
		{FrameNum: 5, Soldiers: []*pbv2.SoldierState{{Id: 1, Position: pos(150), Lifestate: 2, Name: "Alice", IsPlayer: true, Side: "WEST"}}},
	}})
	writeChunk(t, dir, 1, &pbv2.Chunk{StartFrame: 10, Frames: []*pbv2.Frame{
		{FrameNum: 10, Soldiers: []*pbv2.SoldierState{{Id: 2}}}, // Bob disconnects
		{FrameNum: 12, Soldiers: []*pbv2.SoldierState{{Id: 1, Position: pos(170), Lifestate: 0, Name: "Alice", Side: "WEST"}}},
	}})
	writeChunk(t, dir, 2, &pbv2.Chunk{StartFrame: 20})
	m := &Manifest{Version: 2, ChunkSize: 10, ChunkCount: 3, Entities: []EntityDef{
		{ID: 1, EndFrame: 30}, {ID: 2, EndFrame: 30}, {ID: 5, EndFrame: 8}, {ID: 6, EndFrame: 30}, {ID: 9, EndFrame: 30}, {ID: 11, EndFrame: 8},
		{ID: 12, Type: "vehicle", EndFrame: 0}, // deleted at frame 0
	}}

	states, err := ReadProtobufFrameStates(t.Context(), data, "native", m, 11)
	require.NoError(t, err)
	var ids []uint32
	for _, s := range states {
		ids = append(ids, s.EntityID)
	}
	assert.Equal(t, []uint32{1, 6, 9, 10}, ids, "Bob disconnected, and entity 5 and vehicle 11 ended")
	assert.Equal(t, FrameState{EntityID: 1, X: 150, Y: 151, Alive: true, Unconscious: true, Name: "Alice", IsPlayer: true, Side: "WEST"}, states[0])
	assert.Equal(t, FrameState{EntityID: 6, Alive: true, Side: "CIV"}, states[1], "a state without a position stays at the origin")
	assert.Equal(t, FrameState{EntityID: 9, Vehicle: true, X: 900, Y: 901, Alive: true, Side: "WEST", CrewIDs: []uint32{1}}, states[2])
	assert.Equal(t, FrameState{EntityID: 10, Vehicle: true, Alive: true}, states[3])

	states, err = ReadProtobufFrameStates(t.Context(), data, "native", m, 3)
	require.NoError(t, err)
	assert.Len(t, states, 7, "the second chunk is not read, and vehicle 12 ended at frame 0")
	assert.Equal(t, "Medic", states[0].Role)
	states, err = ReadProtobufFrameStates(t.Context(), data, "native", m, 0)
	require.NoError(t, err)
	assert.Equal(t, uint32(12), states[len(states)-1].EntityID, "at frame 0 vehicle 12 is still there")

	// A later chunk that cannot be read does not keep an earlier frame from
	// being read, as playback draws it without that chunk too.
	later := filepath.Join(dir, "chunks", "0002.pb")
	require.NoError(t, os.Rename(later, later+".gone"))
	states, err = ReadProtobufFrameStates(t.Context(), data, "native", m, 11)
	require.NoError(t, err)
	assert.Len(t, states, 4)
	require.NoError(t, os.Rename(later+".gone", later))

	// Without a chunk size, chunks are read until one starts after frame.
	m.ChunkSize = 0
	states, err = ReadProtobufFrameStates(t.Context(), data, "native", m, 3)
	require.NoError(t, err)
	assert.Len(t, states, 7)
	m.ChunkSize = 10

	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	_, err = ReadProtobufFrameStates(ctx, data, "native", m, 11)
	require.ErrorIs(t, err, context.Canceled)
	require.NoError(t, os.Remove(filepath.Join(dir, "chunks", "0001.pb")))
	_, err = ReadProtobufFrameStates(t.Context(), data, "native", m, 11)
	require.ErrorContains(t, err, "read chunk 1")
	require.NoError(t, os.WriteFile(filepath.Join(dir, "chunks", "0001.pb"), []byte{0xff, 0xff}, 0o644))
	_, err = ReadProtobufFrameStates(t.Context(), data, "native", m, 11)
	require.ErrorContains(t, err, "decode chunk 1")
}

// A unit that left and came back has two stints. A manifest bound left over
// from the first one ends what was carried into the gap, not the second.
func TestReadProtobufFrameStatesRejoinedUnit(t *testing.T) {
	data := t.TempDir()
	dir := filepath.Join(data, "native")
	sample := func(frame uint32, x float32) *pbv2.Frame {
		return &pbv2.Frame{FrameNum: frame, Soldiers: []*pbv2.SoldierState{
			{Id: 1, Position: &pbv2.Position3D{X: x}, Lifestate: 1, Name: "Alice", IsPlayer: true}}}
	}
	writeChunk(t, dir, 0, &pbv2.Chunk{Frames: []*pbv2.Frame{sample(0, 10), sample(4, 40)}})
	writeChunk(t, dir, 1, &pbv2.Chunk{StartFrame: 10, Frames: []*pbv2.Frame{sample(12, 120)}})
	m := &Manifest{Version: 2, ChunkSize: 10, ChunkCount: 2, Entities: []EntityDef{{ID: 1, EndFrame: 6}}}
	for frame, x := range map[uint32]float64{2: 10, 6: 40, 12: 120, 19: 120} {
		states, err := ReadProtobufFrameStates(t.Context(), data, "native", m, frame)
		require.NoError(t, err)
		require.Len(t, states, 1, "frame %d", frame)
		assert.Equal(t, x, states[0].X, "frame %d", frame)
	}
	for _, frame := range []uint32{7, 9, 11} {
		states, err := ReadProtobufFrameStates(t.Context(), data, "native", m, frame)
		require.NoError(t, err)
		assert.Empty(t, states, "frame %d is in the gap", frame)
	}
}

// A row without coordinates is not at the map's corner; a row at (0, 0) is.
func TestFrameStatesKeepCoordinatePresence(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mission.json")
	require.NoError(t, os.WriteFile(path, []byte(`{"missionName": "Synthetic", "worldName": "altis", "endFrame": 0, "captureDelay": 1,
		"entities": [
			{"id": 1, "type": "unit", "startFrameNum": 0, "positions": [[[0, 0, 0], 0, 1, 0, "Corner", 1]]},
			{"id": 2, "type": "unit", "startFrameNum": 0, "positions": [[[], 0, 1, 0, "Nowhere", 1]]},
			{"id": 3, "type": "unit", "startFrameNum": 0, "positions": [[[null, null], 0, 1, 0, "Null", 1]]},
			{"id": 4, "type": "vehicle", "startFrameNum": 0, "positions": [[null, 0, 1, []]]}
		]}`), 0o644))
	states, err := ReadJSONFrameStates(t.Context(), path, 0)
	require.NoError(t, err)
	require.Len(t, states, 1)
	assert.Equal(t, "Corner", states[0].Name)

	data := t.TempDir()
	writeChunk(t, filepath.Join(data, "op"), 0, &pbv1.Chunk{Frames: []*pbv1.Frame{{FrameNum: 0, Entities: []*pbv1.EntityState{
		{EntityId: 1, Name: "Corner"}, {EntityId: 2, Name: "Nowhere", PositionMissing: true},
	}}}})
	states, err = ReadProtobufFrameStates(t.Context(), data, "op", &Manifest{Version: 1, ChunkSize: 10, ChunkCount: 1}, 0)
	require.NoError(t, err)
	require.Len(t, states, 1)
	assert.Equal(t, "Corner", states[0].Name)
}

// Native chat stays out of Events, which the player index reads, and joins
// them only in the view for readers of the whole log.
func TestV2ManifestWithChat(t *testing.T) {
	data, err := proto.Marshal(&pbv2.Manifest{Version: 2, FrameCount: 30, Events: []*pbv2.Event{
		{FrameNum: 5, Event: &pbv2.Event_Chat{Chat: &pbv2.ChatEvent{Channel: "Global", FromName: "Alice", Message: "#login hunter2"}}},
		{FrameNum: 3, Event: &pbv2.Event_General{General: &pbv2.GeneralEvent{Name: "generalEvent", Message: "start"}}},
		{FrameNum: 9, Event: &pbv2.Event_General{General: &pbv2.GeneralEvent{Name: "generalEvent", Message: "end"}}},
	}})
	require.NoError(t, err)
	m, err := readV2Manifest(data)
	require.NoError(t, err)
	require.Len(t, m.Events, 2)
	view := m.WithChat()
	require.Len(t, view.Events, 3)
	assert.Equal(t, []string{"generalEvent", "chat", "generalEvent"}, []string{view.Events[0].Type, view.Events[1].Type, view.Events[2].Type})
	assert.NotContains(t, view.Events[1].Message, "hunter2")
	assert.Contains(t, view.Events[1].Message, "Alice")
	assert.Contains(t, view.Events[1].Message, "#login ")
	assert.Len(t, m.Events, 2, "the manifest is unchanged")
	plain := &Manifest{}
	assert.Same(t, plain, plain.WithChat(), "without chat there is nothing to add")
}
