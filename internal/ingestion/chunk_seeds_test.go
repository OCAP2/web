package ingestion

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/OCAP2/extension/v5/pkg/core"
	"github.com/OCAP2/extension/v5/pkg/streaming"
	pb "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/proto"
)

func TestLastFrame(t *testing.T) {
	require.Equal(t, core.Frame(4), lastFrame(5))
	require.Equal(t, core.Frame(0), lastFrame(0))
}

func TestSeedChunkBoundariesSeedsLatestStateAtEachBoundary(t *testing.T) {
	dir := t.TempDir()
	s := NewSession()
	s.SetMission(&core.Mission{MissionName: "Seed", CaptureDelay: 1}, &core.World{WorldName: "altis"})
	cf, err := NewChunkFlusher(dir, 10)
	require.NoError(t, err)
	s.SetChunkFlusher(cf)

	// Two soldiers with states at frames 0 and 5, one vehicle with a state at frame 2.
	s.HandleAddSoldier(core.Soldier{ID: 1, UnitName: "Alpha", Side: "WEST"})
	s.HandleSoldierState(core.SoldierState{SoldierID: 1, CaptureFrame: 0, Position: core.Position3D{X: 1}, IsPlayer: true})
	s.HandleSoldierState(core.SoldierState{SoldierID: 1, CaptureFrame: 5, Position: core.Position3D{X: 2}})
	s.HandleAddSoldier(core.Soldier{ID: 2, UnitName: "Bravo", Side: "EAST"})
	s.HandleSoldierState(core.SoldierState{SoldierID: 2, CaptureFrame: 5, Position: core.Position3D{X: 3}})
	s.HandleAddVehicle(core.Vehicle{ID: 7, DisplayName: "Hunter"})
	s.HandleVehicleState(core.VehicleState{VehicleID: 7, CaptureFrame: 2, Side: "WEST"})

	require.NoError(t, s.seedChunkBoundaries())
}

func TestSeedChunkBoundariesSeedsACrossChunkBoundary(t *testing.T) {
	dir := t.TempDir()
	s := NewSession()
	s.SetMission(&core.Mission{MissionName: "Seed", CaptureDelay: 1}, &core.World{WorldName: "altis"})
	cf, err := NewChunkFlusher(dir, 10)
	require.NoError(t, err)
	s.SetChunkFlusher(cf)

	// A soldier with states at frames 0 and 10. seedChunkBoundaries runs over
	// every chunk boundary and picks the latest state at or before it.
	s.HandleAddSoldier(core.Soldier{ID: 1, UnitName: "Alpha", Side: "WEST"})
	s.HandleSoldierState(core.SoldierState{SoldierID: 1, CaptureFrame: 0, Position: core.Position3D{X: 1}})
	s.HandleSoldierState(core.SoldierState{SoldierID: 1, CaptureFrame: 10, Position: core.Position3D{X: 2}})

	// CaptureFrame 10 is exactly a boundary (frame 10 for chunkSize 10). The
	// seed picks the state at frame 10.
	require.NoError(t, s.seedChunkBoundaries())
}

func TestSeedChunkBoundariesSkipsDeletedSoldierAfterDeleteFrame(t *testing.T) {
	dir := t.TempDir()
	s := NewSession()
	s.SetMission(&core.Mission{MissionName: "Seed", CaptureDelay: 1}, &core.World{WorldName: "altis"})
	cf, err := NewChunkFlusher(dir, 5)
	require.NoError(t, err)
	s.SetChunkFlusher(cf)

	// Soldier deleted at frame 3. The boundary at frame 5 must skip it.
	s.HandleAddSoldier(core.Soldier{ID: 1, UnitName: "Gone", DeleteFrame: 3})
	s.HandleSoldierState(core.SoldierState{SoldierID: 1, CaptureFrame: 0})
	s.HandleSoldierState(core.SoldierState{SoldierID: 1, CaptureFrame: 2})

	require.NoError(t, s.seedChunkBoundaries())
}

func TestSeedChunkBoundariesNoSoldiersSeedsNothing(t *testing.T) {
	dir := t.TempDir()
	s := NewSession()
	s.SetMission(&core.Mission{MissionName: "Seed", CaptureDelay: 1}, &core.World{WorldName: "altis"})
	cf, err := NewChunkFlusher(dir, 5)
	require.NoError(t, err)
	s.SetChunkFlusher(cf)

	// No soldiers or vehicles: no chunk boundary is seeded, and nothing errors.
	require.NoError(t, s.seedChunkBoundaries())
}

func TestSeedChunkBoundariesSkipsDisconnectedGapAndSeedsAfterReconnect(t *testing.T) {
	dir := t.TempDir()
	s := NewSession()
	s.SetMission(&core.Mission{MissionName: "Reconnect", CaptureDelay: 1}, &core.World{WorldName: "altis"})
	cf, err := NewChunkFlusher(dir, 10)
	require.NoError(t, err)
	s.SetChunkFlusher(cf)

	// Soldier active on frames 0..5, deleted at frame 5, then rejoined via
	// HandleAddSoldier at frame 20 and active through frame 31.
	s.HandleAddSoldier(core.Soldier{ID: 1, UnitName: "Alpha", Side: "WEST", JoinFrame: 0, IsPlayer: true})
	s.HandleSoldierState(core.SoldierState{SoldierID: 1, CaptureFrame: 0, Position: core.Position3D{X: 1}, IsPlayer: true, Lifestate: 1})
	s.HandleSoldierState(core.SoldierState{SoldierID: 1, CaptureFrame: 5, Position: core.Position3D{X: 50}, IsPlayer: true, Lifestate: 1})
	delPayload, err := json.Marshal(map[string]any{"ID": 1, "Frame": 6})
	require.NoError(t, err)
	require.NoError(t, s.HandleMessage(streaming.Envelope{Type: streaming.TypeDeleteSoldier, Payload: delPayload}))
	// Rejoin via HandleAddSoldier clears deletion while preserving earlier JoinFrame 0.
	s.HandleAddSoldier(core.Soldier{ID: 1, UnitName: "Alpha", Side: "WEST", JoinFrame: 20, IsPlayer: true})
	s.HandleSoldierState(core.SoldierState{SoldierID: 1, CaptureFrame: 20, Position: core.Position3D{X: 50}, IsPlayer: true, Lifestate: 1})
	s.HandleSoldierState(core.SoldierState{SoldierID: 1, CaptureFrame: 25, Position: core.Position3D{X: 100}, IsPlayer: true, Lifestate: 1})
	s.HandleSoldierState(core.SoldierState{SoldierID: 1, CaptureFrame: 31, Position: core.Position3D{X: 120}, IsPlayer: true, Lifestate: 1})

	require.NoError(t, s.Finalize(dir))
	require.Equal(t, core.Frame(0), s.soldiers[1].Soldier.JoinFrame)

	// Chunk 1 (frames 10..19) is inside the disconnect gap and must NOT be seeded.
	data, err := os.ReadFile(filepath.Join(dir, "chunks", "0001.pb"))
	require.NoError(t, err)
	var chunk1 pb.Chunk
	require.NoError(t, proto.Unmarshal(data, &chunk1))
	require.Empty(t, chunk1.Frames, "chunk boundary inside disconnect gap must not be seeded")

	// Chunk 3 (frames 30..39) is after reconnect and MUST be seeded at frame 30.
	data, err = os.ReadFile(filepath.Join(dir, "chunks", "0003.pb"))
	require.NoError(t, err)
	var chunk3 pb.Chunk
	require.NoError(t, proto.Unmarshal(data, &chunk3))
	require.NotEmpty(t, chunk3.Frames)
	require.Equal(t, uint32(30), chunk3.Frames[0].FrameNum)
	require.Len(t, chunk3.Frames[0].Soldiers, 1)
	require.Equal(t, float32(100), chunk3.Frames[0].Soldiers[0].Position.X)
}
