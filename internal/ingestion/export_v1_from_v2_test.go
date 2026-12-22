package ingestion

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"testing"

	"github.com/OCAP2/extension/v5/pkg/core"
	pbv2 "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/proto"
)

func TestExportV2AsV1JSONMatchesSessionConversion(t *testing.T) {
	dir := t.TempDir()
	s := NewSession()
	s.mission = &core.Mission{MissionName: "Export test", CaptureDelay: .25, ExtensionVersion: "1", AddonVersion: "2", ExtensionBuild: "build", Author: "author", Tag: "tags"}
	s.world = &core.World{WorldName: "Altis"}
	s.frameCount = 3
	s.focusRanges = []core.FocusRange{{Start: 1, End: 2}}
	s.HandleAddSoldier(core.Soldier{ID: 1, JoinFrame: 0, UnitName: "Player", Side: "WEST", GroupID: "Alpha", RoleDescription: "Rifleman", IsPlayer: true})
	s.HandleSoldierState(core.SoldierState{SoldierID: 1, CaptureFrame: 0, Position: core.Position3D{X: 1, Y: 2, Z: 3}, Bearing: 90, Lifestate: 1, UnitName: "Player", IsPlayer: true, GroupID: "Alpha", Side: "WEST", CurrentRole: "Rifleman"})
	s.HandleSoldierState(core.SoldierState{SoldierID: 1, CaptureFrame: 2, Position: core.Position3D{X: 4, Y: 5, Z: 6}, Bearing: 180, Lifestate: 1, InVehicleObjectID: uint16Ptr(3), UnitName: "Player", IsPlayer: true, GroupID: "Alpha", Side: "WEST", CurrentRole: "Rifleman"})
	s.HandleFiredEvent(core.FiredEvent{SoldierID: 1, CaptureFrame: 2, Weapon: "rifle", EndPos: core.Position3D{X: 10}})
	s.HandleAddVehicle(core.Vehicle{ID: 3, JoinFrame: 0, DisplayName: "Truck", OcapType: "car", ClassName: "Truck_F", DeleteFrame: 2})
	s.HandleVehicleState(core.VehicleState{VehicleID: 3, CaptureFrame: 0, Position: core.Position3D{X: 7, Y: 8, Z: 9}, Bearing: 270, IsAlive: true, Crew: "[1]"})
	s.HandleKillEvent(core.KillEvent{CaptureFrame: 2, VictimSoldierID: uintPtr(1), EventText: "rifle", Distance: 10})
	s.HandleChatEvent(core.ChatEvent{CaptureFrame: 1, SoldierID: uintPtr(1), Channel: "side", FromName: "Player", Message: "hello"})
	s.HandleGeneralEvent(core.GeneralEvent{CaptureFrame: 1, Name: "custom", Message: `{"ok":true}`})
	s.HandleGeneralEvent(core.GeneralEvent{CaptureFrame: 1, Name: "inventorySnapshot", Message: `{"unitId":1,"items":[]}`})
	s.HandleAddMarker(core.Marker{ID: 1, MarkerName: "HQ", CaptureFrame: 0, MarkerType: "mil_dot", Text: "HQ", Position: core.Position3D{X: 10, Y: 20}, Color: "#FF0000", Side: "WEST", Shape: "ICON", Brush: "Solid", Size: "[1,1]", Alpha: 1})
	s.HandleMarkerState(core.MarkerState{MarkerID: 1, CaptureFrame: 2, Position: core.Position3D{X: 11, Y: 21}, Alpha: 1})
	s.HandleMarkerState(core.MarkerState{MarkerID: 1, CaptureFrame: 2, Position: core.Position3D{X: 11, Y: 21}, Alpha: 1, Text: "HQ North", Color: "#00FF00", Size: "[2,3]", MarkerType: "hd_flag", Brush: "Solid", Shape: "ICON"})
	s.HandleTimeState(core.TimeState{CaptureFrame: 1, SystemTimeUTC: "2026-01-02T03:04:05Z", MissionDate: "2035-06-07", TimeMultiplier: 1, MissionTime: 123})
	s.placed[7] = core.PlacedObject{ID: 7, JoinFrame: 1, ClassName: "Mine_APERS", DisplayName: "Mine", Position: core.Position3D{X: 20, Y: 30}, OwnerID: 1, Side: "WEST", MarkerIcon: "mine"}
	s.placedEvents = append(s.placedEvents, core.PlacedObjectEvent{CaptureFrame: 2, PlacedID: 7, EventType: "detonated"})
	s.HandleTelemetry(core.TelemetryEvent{CaptureFrame: 1, FpsAverage: 45, Weather: core.WeatherData{Fog: .2, Overcast: .3}})
	cf, err := NewChunkFlusher(dir, 10)
	require.NoError(t, err)
	s.SetChunkFlusher(cf)
	for frame := uint32(0); frame < 3; frame++ {
		if frame == 0 {
			require.NoError(t, cf.AddSoldierState(frame, SoldierStateToProto(s.soldiers[1].States[0])))
			require.NoError(t, cf.AddVehicleState(frame, VehicleStateToProto(s.vehicles[3].States[0])))
		} else if frame == 2 {
			require.NoError(t, cf.AddSoldierState(frame, SoldierStateToProto(s.soldiers[1].States[1])))
		}
	}
	require.NoError(t, cf.FlushThrough(3))
	s.deriveProjectileData()
	expected := s.ToV1JSON()
	require.NoError(t, WriteV2Manifest(s, dir, cf.ChunkCount()))
	got, err := ExportV2AsV1JSON(context.Background(), dir)
	require.NoError(t, err)
	sortMarkers := func(document map[string]any) {
		markers := document["Markers"].([]any)
		sort.Slice(markers, func(i, j int) bool { return mustJSON(t, markers[i]) < mustJSON(t, markers[j]) })
	}
	sortMarkers(expected)
	sortMarkers(got)
	require.JSONEq(t, mustJSON(t, expected), mustJSON(t, got))

	// Both sides above use markersToV1, so pin the renamed state on its own.
	require.Contains(t, mustJSON(t, got["Markers"]), `[2,[11,21,0],0,1,"HQ North","00FF00",[2,3],"hd_flag","Solid","ICON"]`)
}

type cancelAfterManifestCheck struct {
	context.Context
	checked bool
}

func (c *cancelAfterManifestCheck) Err() error {
	if c.checked {
		return context.Canceled
	}
	c.checked = true
	return nil
}

func TestExportV2AsV1JSONErrorsAndCancellation(t *testing.T) {
	t.Run("missing manifest", func(t *testing.T) {
		_, err := ExportV2AsV1JSON(context.Background(), t.TempDir())
		require.Error(t, err)
	})
	t.Run("invalid manifest", func(t *testing.T) {
		dir := t.TempDir()
		require.NoError(t, os.WriteFile(filepath.Join(dir, "manifest.pb"), []byte("bad"), 0600))
		_, err := ExportV2AsV1JSON(context.Background(), dir)
		require.Error(t, err)
	})
	t.Run("missing chunk", func(t *testing.T) {
		dir := t.TempDir()
		writeManifestFixture(t, dir, &pbv2.Manifest{Version: 2, ChunkCount: 1})
		_, err := ExportV2AsV1JSON(context.Background(), dir)
		require.Error(t, err)
	})
	t.Run("invalid chunk", func(t *testing.T) {
		dir := t.TempDir()
		writeManifestFixture(t, dir, &pbv2.Manifest{Version: 2, ChunkCount: 1})
		chunkDir := filepath.Join(dir, "chunks")
		require.NoError(t, os.MkdirAll(chunkDir, 0700))
		require.NoError(t, os.WriteFile(filepath.Join(chunkDir, "0000.pb"), []byte("bad"), 0600))
		_, err := ExportV2AsV1JSON(context.Background(), dir)
		require.Error(t, err)
	})
	t.Run("cancel before reading manifest", func(t *testing.T) {
		dir := t.TempDir()
		writeManifestFixture(t, dir, &pbv2.Manifest{Version: 2, ChunkCount: 1})
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		_, err := ExportV2AsV1JSON(ctx, dir)
		require.ErrorIs(t, err, context.Canceled)
	})
	t.Run("cancel before reading first chunk", func(t *testing.T) {
		dir := t.TempDir()
		writeManifestFixture(t, dir, &pbv2.Manifest{Version: 2, ChunkCount: 1})
		ctx := &cancelAfterManifestCheck{Context: t.Context()}
		_, err := ExportV2AsV1JSON(ctx, dir)
		require.ErrorIs(t, err, context.Canceled)
	})
	t.Run("decode manifest metadata fallback", func(t *testing.T) {
		dir := t.TempDir()
		writeManifestFixture(t, dir, &pbv2.Manifest{Version: 2, FrameCount: 2, CaptureDelayMs: 125, World: &pbv2.WorldMeta{WorldName: "Altis"}, Mission: &pbv2.MissionMeta{MissionName: "Fallback"}})
		got, err := ExportV2AsV1JSON(t.Context(), dir)
		require.NoError(t, err)
		require.Equal(t, "Altis", got["worldName"])
		require.Equal(t, "Fallback", got["missionName"])
		require.Equal(t, float32(.125), got["captureDelay"])
	})
	t.Run("empty metadata falls back to empty defaults", func(t *testing.T) {
		dir := t.TempDir()
		writeManifestFixture(t, dir, &pbv2.Manifest{Version: 2, FrameCount: 1, MetadataJson: []byte("{}")})
		got, err := ExportV2AsV1JSON(context.Background(), dir)
		require.NoError(t, err)
		require.Equal(t, "", got["missionName"])
		require.Equal(t, "", got["worldName"])
	})
	t.Run("unsupported version and out of range ids", func(t *testing.T) {
		for name, manifest := range map[string]*pbv2.Manifest{
			"version": {Version: 1},
			"soldier": {Version: 2, Soldiers: []*pbv2.SoldierDef{{Id: 65536}}},
			"vehicle": {Version: 2, Vehicles: []*pbv2.VehicleDef{{Id: 65536}}},
		} {
			t.Run(name, func(t *testing.T) {
				dir := t.TempDir()
				writeManifestFixture(t, dir, manifest)
				_, err := ExportV2AsV1JSON(context.Background(), dir)
				require.Error(t, err)
			})
		}
	})
	t.Run("missing optional snapshot", func(t *testing.T) {
		dir := t.TempDir()
		writeManifestFixture(t, dir, &pbv2.Manifest{Version: 2, SnapshotUnitIds: []uint32{1}})
		got, err := ExportV2AsV1JSON(context.Background(), dir)
		require.NoError(t, err)
		require.Empty(t, got["events"])
	})
	t.Run("cancel before snapshot", func(t *testing.T) {
		dir := t.TempDir()
		writeManifestFixture(t, dir, &pbv2.Manifest{Version: 2, SnapshotUnitIds: []uint32{1}})
		ctx := &cancelAfterManifestCheck{Context: t.Context()}
		_, err := ExportV2AsV1JSON(ctx, dir)
		require.ErrorIs(t, err, context.Canceled)
	})
	t.Run("corrupt snapshot", func(t *testing.T) {
		dir := t.TempDir()
		writeManifestFixture(t, dir, &pbv2.Manifest{Version: 2, SnapshotUnitIds: []uint32{1}})
		require.NoError(t, os.MkdirAll(filepath.Join(dir, "snapshots"), 0700))
		require.NoError(t, os.WriteFile(filepath.Join(dir, "snapshots", "1.pb"), []byte("bad"), 0600))
		_, err := ExportV2AsV1JSON(context.Background(), dir)
		require.Error(t, err)
	})
	t.Run("snapshot path is not a file", func(t *testing.T) {
		dir := t.TempDir()
		writeManifestFixture(t, dir, &pbv2.Manifest{Version: 2, SnapshotUnitIds: []uint32{1}})
		require.NoError(t, os.MkdirAll(filepath.Join(dir, "snapshots", "1.pb"), 0700))
		_, err := ExportV2AsV1JSON(context.Background(), dir)
		require.Error(t, err)
	})
}

func TestAppendV2EventTypedVariants(t *testing.T) {
	s := NewSession()
	frame := uint32(4)
	events := []*pbv2.Event{
		{FrameNum: frame, Event: &pbv2.Event_Radio{Radio: &pbv2.RadioEvent{SoldierId: 1, Channel: 2}}},
		{FrameNum: frame, Event: &pbv2.Event_Ace3Death{Ace3Death: &pbv2.Ace3DeathEvent{SoldierId: 1, HasDamageSource: true, LastDamageSourceId: 2}}},
		{FrameNum: frame, Event: &pbv2.Event_Ace3Unconscious{Ace3Unconscious: &pbv2.Ace3UnconsciousEvent{SoldierId: 1}}},
		{FrameNum: frame, Event: &pbv2.Event_EndMission{EndMission: &pbv2.EndMissionEvent{Side: "WEST", Message: "done"}}},
		{FrameNum: frame, Event: &pbv2.Event_Connect{Connect: &pbv2.ConnectEvent{UnitName: "Player", IsConnect: true}}},
		{FrameNum: frame, Event: &pbv2.Event_General{General: &pbv2.GeneralEvent{Name: "disconnected", Message: "123", ExtraDataJson: []byte(`{"playerUid":"synthetic-uid"}`)}}},
		{FrameNum: frame, Event: &pbv2.Event_Projectile{Projectile: &pbv2.ProjectileEvent{FirerId: 1, Trajectory: []*pbv2.TrajectoryPoint{{Position: &pbv2.Position3D{}, FrameNum: frame}}, Hits: []*pbv2.ProjectileHit{{FrameNum: frame, HitSoldier: true, SoldierId: 2}}}}},
		{FrameNum: frame, Event: &pbv2.Event_Telemetry{Telemetry: &pbv2.TelemetryEvent{FpsAverage: 30, Weather: &pbv2.WeatherData{Fog: .1}}}},
		{FrameNum: frame, Event: &pbv2.Event_General{General: &pbv2.GeneralEvent{Name: "raw", ExtraDataJson: []byte(`{"x":1}`)}}},
		{FrameNum: frame, Event: &pbv2.Event_Hit{Hit: &pbv2.HitEvent{VictimIsVehicle: true, ShooterIsVehicle: true}}},
		{FrameNum: frame, Event: &pbv2.Event_Kill{Kill: &pbv2.KillEvent{VictimIsVehicle: true, KillerIsVehicle: true}}},
		{FrameNum: frame, Event: &pbv2.Event_Chat{Chat: &pbv2.ChatEvent{Message: "chat"}}},
	}
	for _, event := range events {
		appendV2Event(s, event)
	}
	require.Len(t, s.events, 7)
	require.Len(t, s.radio, 1)
	require.Len(t, s.aceDeaths, 1)
	require.Len(t, s.aceUnconscious, 1)
	require.Empty(t, s.projectiles, "raw projectiles are not part of legacy events")
	require.Len(t, s.telemetry, 1)
	exported := s.ToV1JSON()["events"]
	require.Contains(t, exported, []any{core.Frame(frame), "connected", "Player"})
	require.Contains(t, exported, []any{core.Frame(frame), "disconnected", "123", "synthetic-uid"})
}

func TestAppendV2ChunkAddsUndeclaredEntitiesAndHandlesNilPositions(t *testing.T) {
	s := NewSession()
	appendV2Chunk(s, &pbv2.Chunk{Frames: []*pbv2.Frame{{FrameNum: 0, Soldiers: []*pbv2.SoldierState{{Id: 4}}, Vehicles: []*pbv2.VehicleState{{Id: 5}}}}})
	require.Contains(t, s.soldiers, uint16(4))
	require.Contains(t, s.vehicles, uint16(5))
	require.Equal(t, uint16(0), s.soldiers[4].States[0].Bearing)
	require.NotNil(t, s.vehicles[5].States[0].Crew)
}

func TestExportV2AsV1JSONKeepsLeadingDisconnectBreakWithoutPosition(t *testing.T) {
	dir := t.TempDir()
	session := NewSession()
	session.frameCount = 21
	session.HandleAddSoldier(core.Soldier{ID: 1, JoinFrame: 0, UnitName: "Player", IsPlayer: true})
	flusher, err := NewChunkFlusher(dir, 100)
	require.NoError(t, err)
	session.SetChunkFlusher(flusher)
	session.deleteSoldier(session.soldiers[1], 1, 5)
	session.HandleSoldierState(core.SoldierState{SoldierID: 1, CaptureFrame: 20, Position: core.Position3D{X: 100, Y: 200}, IsPlayer: true})
	require.NoError(t, flusher.FlushThrough(21))
	require.NoError(t, WriteV2Manifest(session, dir, flusher.ChunkCount()))

	got, err := ExportV2AsV1JSON(context.Background(), dir)
	require.NoError(t, err)
	want := session.ToV1JSON()
	gotEntity := got["entities"].([]any)[1].(map[string]any)
	wantEntity := want["entities"].([]any)[1].(map[string]any)
	gotPositions := gotEntity["positions"]
	wantPositions := wantEntity["positions"]
	require.Equal(t, wantEntity["startFrameNum"], gotEntity["startFrameNum"])
	require.JSONEq(t, mustJSON(t, wantPositions), mustJSON(t, gotPositions))
	require.Len(t, gotPositions, 1, "the leading disconnect marker must not create origin positions")
}

func TestDeleteSoldierAfterLaterStateAddsDisconnectBreak(t *testing.T) {
	session := NewSession()
	session.HandleAddSoldier(core.Soldier{ID: 1, JoinFrame: 0})
	session.HandleSoldierState(core.SoldierState{SoldierID: 1, CaptureFrame: 20})
	session.deleteSoldier(session.soldiers[1], 1, 5)

	require.Equal(t, []core.Frame{6}, session.soldiers[1].breakFrames)
	require.False(t, session.soldiers[1].deleted)
	require.Zero(t, session.soldiers[1].Soldier.DeleteFrame)
}

func TestAppendV2ChunkVehicleOccupancy(t *testing.T) {
	s := NewSession()
	appendV2Chunk(s, &pbv2.Chunk{Frames: []*pbv2.Frame{{FrameNum: 0, Soldiers: []*pbv2.SoldierState{
		{Id: 1, VehicleId: 3},
		{Id: 2, InVehicle: true, VehicleId: 4},
		{Id: 5},
	}}}})
	require.Equal(t, uint16Ptr(3), s.soldiers[1].States[0].InVehicleObjectID, "the extension sets only the vehicle id")
	require.Equal(t, uint16Ptr(4), s.soldiers[2].States[0].InVehicleObjectID)
	require.True(t, s.soldiers[2].States[0].InVehicle)
	require.Nil(t, s.soldiers[5].States[0].InVehicleObjectID)
}

func TestExportV2AsV1JSONPreservesManifestMarkerOrder(t *testing.T) {
	dir := t.TempDir()
	manifest := &pbv2.Manifest{Version: 2, FrameCount: 1}
	var want []any
	for i := range 12 {
		text := fmt.Sprintf("marker %d", i)
		manifest.Markers = append(manifest.Markers, &pbv2.MarkerDef{Text: text, Positions: []*pbv2.MarkerPosition{{Position: &pbv2.Position3D{}}}})
		want = append(want, text)
	}
	writeManifestFixture(t, dir, manifest)
	got, err := ExportV2AsV1JSON(context.Background(), dir)
	require.NoError(t, err)
	var texts []any
	for _, marker := range got["Markers"].([]any) {
		texts = append(texts, marker.([]any)[1])
	}
	require.Equal(t, want, texts)
}

func TestExportV2AsV1JSONChunkIDValidation(t *testing.T) {
	for name, frame := range map[string]*pbv2.Frame{
		"soldier": {Soldiers: []*pbv2.SoldierState{{Id: 65536}}},
		"vehicle": {Vehicles: []*pbv2.VehicleState{{Id: 65536}}},
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			writeManifestFixture(t, dir, &pbv2.Manifest{Version: 2, ChunkCount: 1})
			chunkDir := filepath.Join(dir, "chunks")
			require.NoError(t, os.MkdirAll(chunkDir, 0700))
			data, err := proto.Marshal(&pbv2.Chunk{Frames: []*pbv2.Frame{frame}})
			require.NoError(t, err)
			require.NoError(t, os.WriteFile(filepath.Join(chunkDir, "0000.pb"), data, 0600))
			_, err = ExportV2AsV1JSON(context.Background(), dir)
			require.Error(t, err)
		})
	}
}

func TestExportV2AsV1JSONEntityEndFrames(t *testing.T) {
	dir := t.TempDir()
	writeManifestFixture(t, dir, &pbv2.Manifest{Version: 2, FrameCount: 5, Soldiers: []*pbv2.SoldierDef{
		{Id: 1, Name: "deleted", EndFrame: 2},
		{Id: 2, Name: "active", EndFrame: 4},
		{Id: 3, Name: "deleted on first frame", EndFrame: 0},
	}})
	got, err := ExportV2AsV1JSON(context.Background(), dir)
	require.NoError(t, err)
	entities := got["entities"].([]any)
	require.Equal(t, core.Frame(2), entities[1].(map[string]any)["endFrameNum"])
	_, hasEnd := entities[2].(map[string]any)["endFrameNum"]
	require.False(t, hasEnd)
	require.Equal(t, core.Frame(0), entities[3].(map[string]any)["endFrameNum"])
	session := sessionFromV2Manifest(&pbv2.Manifest{Version: 2, FrameCount: 5, Vehicles: []*pbv2.VehicleDef{{Id: 3, EndFrame: 2}, {Id: 4, EndFrame: 4}}})
	require.Equal(t, core.Frame(2), session.vehicles[3].Vehicle.DeleteFrame)
	require.Zero(t, session.vehicles[4].Vehicle.DeleteFrame)
}

func TestExportV2AsV1JSONRepairsHistoricalReconnectBounds(t *testing.T) {
	dir := t.TempDir()
	manifest := &pbv2.Manifest{
		Version: 2, FrameCount: 30, ChunkSize: 30, ChunkCount: 1,
		Soldiers: []*pbv2.SoldierDef{{Id: 1, Name: "Pat", Side: pbv2.Side_SIDE_WEST, StartFrame: 20, EndFrame: 6, IsPlayer: true}},
	}
	writeManifestFixture(t, dir, manifest)
	chunkDir := filepath.Join(dir, "chunks")
	require.NoError(t, os.MkdirAll(chunkDir, 0700))
	chunk, err := proto.Marshal(&pbv2.Chunk{StartFrame: 0, FrameCount: 30, Frames: []*pbv2.Frame{
		{FrameNum: 0, Soldiers: []*pbv2.SoldierState{{Id: 1, Name: "Pat", Side: "WEST", IsPlayer: true, Lifestate: 1, Position: &pbv2.Position3D{X: 10}}}},
		{FrameNum: 20, Soldiers: []*pbv2.SoldierState{{Id: 1, Name: "Pat", Side: "WEST", IsPlayer: true, Lifestate: 1, Position: &pbv2.Position3D{X: 20}}}},
	}})
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(chunkDir, "0000.pb"), chunk, 0600))

	got, err := ExportV2AsV1JSON(context.Background(), dir)
	require.NoError(t, err)
	entity := got["entities"].([]any)[1].(map[string]any)
	positions := entity["positions"].([][]any)
	require.Equal(t, core.Frame(0), entity["startFrameNum"], "the earlier recorded stint must define the exported start")
	_, hasEnd := entity["endFrameNum"]
	require.False(t, hasEnd, "the stale end frame must not terminate the resumed soldier")
	require.Len(t, positions, 30)
	require.NotEmpty(t, positions[0], "first stint remains visible")
	require.NotEmpty(t, positions[6], "first stint reaches the recorded deletion boundary")
	require.Empty(t, positions[7], "the deletion gap remains absent")
	require.Empty(t, positions[19], "the deletion gap lasts until the resumed sample")
	require.NotEmpty(t, positions[20], "the resumed stint remains visible")
}

func TestMarkerRecordProtoVariantsAndSideNames(t *testing.T) {
	marker := markerRecordFromProto(&pbv2.MarkerDef{StartFrame: 1, DeletedFrame: proto.Uint32(3), Size: []float32{2, 4}, Positions: []*pbv2.MarkerPosition{{LineCoords: []float32{1, 2, 3, 4}}, {FrameNum: 2, Position: &pbv2.Position3D{X: 5}, Text: "changed"}}})
	require.True(t, marker.Marker.IsDeleted)
	require.Len(t, marker.Marker.Polyline, 2)
	require.Len(t, marker.States, 1)
	for side, name := range map[pbv2.Side]string{
		pbv2.Side_SIDE_WEST: "WEST", pbv2.Side_SIDE_EAST: "EAST", pbv2.Side_SIDE_GUER: "GUER", pbv2.Side_SIDE_CIV: "CIV", pbv2.Side_SIDE_GLOBAL: "GLOBAL", pbv2.Side_SIDE_UNKNOWN: "UNKNOWN",
	} {
		require.Equal(t, name, protoSideName(side))
	}
}

func TestPointerIDHelpersPreserveVariants(t *testing.T) {
	id := uint(7)
	require.Equal(t, &id, ptrIfVehicle(id, true))
	require.Nil(t, ptrIfVehicle(id, false))
	require.Equal(t, &id, ptrUnlessVehicle(id, false))
	require.Nil(t, ptrUnlessVehicle(id, true))
}

func writeManifestFixture(t *testing.T, dir string, m *pbv2.Manifest) {
	t.Helper()
	data, err := proto.Marshal(m)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(dir, "manifest.pb"), data, 0600))
}

func uintPtr(v uint) *uint       { return &v }
func uint16Ptr(v uint16) *uint16 { return &v }

func mustJSON(t *testing.T, value any) string {
	t.Helper()
	data, err := json.Marshal(value)
	require.NoError(t, err)
	return string(data)
}
