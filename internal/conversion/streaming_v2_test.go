package conversion

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/OCAP2/extension/v5/pkg/core"
	"github.com/OCAP2/extension/v5/pkg/streaming"
	"github.com/OCAP2/web/internal/ingestion"
	"github.com/OCAP2/web/internal/server"
	"github.com/OCAP2/web/internal/storage"
	pb "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/proto"
)

func TestNativeV2SurvivesLegacyConversionAndStatsBackfill(t *testing.T) {
	dir := t.TempDir()
	output := filepath.Join(dir, "native")
	require.NoError(t, os.MkdirAll(output, 0755))
	data, err := proto.Marshal(&pb.Manifest{Version: 2, FrameCount: 10, CaptureDelayMs: 1000, Soldiers: []*pb.SoldierDef{{Id: 1, Name: "Player", IsPlayer: true, Side: pb.Side_SIDE_WEST}}, Events: []*pb.Event{{FrameNum: 5, Event: &pb.Event_Kill{Kill: &pb.KillEvent{KillerSoldierId: 1, VictimSoldierId: 1}}}}})
	require.NoError(t, err)
	manifestPath := filepath.Join(output, "manifest.pb")
	require.NoError(t, os.WriteFile(manifestPath, data, 0600))
	repo := newMockRepo()
	w := NewWorker(repo, Config{DataDir: dir})
	require.NoError(t, w.ConvertOne(context.Background(), 1, "native"))
	require.Equal(t, "completed", repo.status[1])
	require.Empty(t, repo.format)
	require.NoError(t, w.ComputeStatsFor(context.Background(), server.Operation{ID: 1, Filename: "native"}))
	require.Equal(t, "1", repo.stats[1][0])
	require.Equal(t, "1", repo.stats[1][1])
	require.Error(t, storage.NewProtobufEngine(dir).Convert(context.Background(), "unused.json.gz", output))
	after, err := os.ReadFile(manifestPath)
	require.NoError(t, err)
	require.Equal(t, data, after)
}

func TestNativePlayerIndexRepairsTemporaryJSONFallback(t *testing.T) {
	ctx := t.Context()
	dir := t.TempDir()
	const filename = "native-fallback"
	const uid = "76561190000000001"
	output := filepath.Join(dir, filename)
	flusher, err := ingestion.NewChunkFlusher(output, 10)
	require.NoError(t, err)
	session := ingestion.NewSession()
	session.SetMission(&core.Mission{MissionName: "Native stats", CaptureDelay: 1}, &core.World{WorldName: "altis"})
	session.SetChunkFlusher(flusher)
	session.HandleAddSoldier(core.Soldier{ID: 1, UnitName: "Yethe", Side: "WEST", IsPlayer: true, PlayerUID: uid})
	session.HandleSoldierState(core.SoldierState{
		SoldierID: 1, UnitName: "Yethe", Side: "WEST", IsPlayer: true, CaptureFrame: 0,
	})
	require.NoError(t, session.WriteJSONGzNamed(dir, filename))
	require.NoError(t, session.Finalize(output))
	manifest := filepath.Join(output, "manifest.pb")
	missing := filepath.Join(output, "manifest-unavailable.pb")
	require.NoError(t, os.Rename(manifest, missing))

	repo, err := server.NewRepoOperation(filepath.Join(dir, "operations.db"))
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, repo.Close()) })
	op := server.Operation{
		WorldName: "altis", MissionName: "Native stats", Filename: filename, Date: "2026-01-01",
		MissionDuration: 1, StorageFormat: "protobuf", SchemaVersion: uint32(storage.SchemaVersionV2),
		ConversionStatus: server.ConversionStatusCompleted,
	}
	require.NoError(t, repo.Store(ctx, &op))

	worker := NewWorker(repo, Config{DataDir: dir})
	worker.BackfillStats(ctx)
	mission, err := repo.MissionStatistics(ctx, op.ID)
	require.NoError(t, err)
	require.False(t, mission.IndexReady)
	require.Len(t, mission.Players, 1)
	require.Empty(t, mission.Players[0].UID)
	pending, err := repo.SelectPlayerIndexBackfill(ctx)
	require.NoError(t, err)
	require.Len(t, pending, 1)
	require.Equal(t, op.ID, pending[0].ID)

	require.NoError(t, os.Rename(missing, manifest))
	worker.BackfillStats(ctx)
	mission, err = repo.MissionStatistics(ctx, op.ID)
	require.NoError(t, err)
	require.True(t, mission.IndexReady)
	require.Len(t, mission.Players, 1)
	require.Equal(t, uid, mission.Players[0].UID)
	_, err = repo.GetPlayerProfile(ctx, "", "Yethe")
	require.ErrorIs(t, err, server.ErrNotFound)
	pending, err = repo.SelectPlayerIndexBackfill(ctx)
	require.NoError(t, err)
	require.Empty(t, pending)
}

func TestNativeCombatCountsRawAndDerivedShotsAndAttributesMountedHits(t *testing.T) {
	dir := t.TempDir()
	const filename = "mounted-combat"
	output := filepath.Join(dir, filename)
	flusher, err := ingestion.NewChunkFlusher(output, 10)
	require.NoError(t, err)
	session := ingestion.NewSession()
	session.SetMission(&core.Mission{MissionName: "Native combat", CaptureDelay: 1}, &core.World{WorldName: "altis"})
	session.SetChunkFlusher(flusher)
	session.HandleAddSoldier(core.Soldier{ID: 1, UnitName: "Yethe", Side: "WEST", IsPlayer: true})
	session.HandleAddSoldier(core.Soldier{ID: 2, UnitName: "Target", Side: "EAST"})
	session.HandleAddVehicle(core.Vehicle{ID: 3, ClassName: "Mounted weapon", OcapType: "vehicle"})
	session.HandleProjectileEvent(core.ProjectileEvent{
		FirerObjectID: 1, VehicleObjectID: new(uint16(3)), CaptureFrame: 1,
		WeaponDisplay: "Mounted MG", MagazineDisplay: "Belt", SimulationType: "shotBullet",
		Trajectory: []core.TrajectoryPoint{{FrameNum: 1}, {FrameNum: 3, Position: core.Position3D{X: 100}}},
		Hits: []core.ProjectileHit{{
			CaptureFrame: 2, Position: core.Position3D{X: 75}, SoldierID: new(uint16(2)),
		}},
	})
	session.HandleProjectileEvent(core.ProjectileEvent{
		FirerObjectID: 1, CaptureFrame: 1, SimulationType: "shotGrenade",
	})
	session.HandleProjectileEvent(core.ProjectileEvent{
		FirerObjectID: 1, CaptureFrame: 1, SimulationType: "shotBullet",
		Trajectory: []core.TrajectoryPoint{{FrameNum: 1}},
	})
	require.NoError(t, session.Finalize(output))

	manifest, err := storage.NewProtobufEngine(dir).GetManifest(t.Context(), filename)
	require.NoError(t, err)
	players, owners := computePlayersWithOwners(manifest)
	require.Len(t, players, 1)
	require.NotNil(t, players[0].Combat)
	require.NotNil(t, players[0].Combat.Shots)
	require.Equal(t, 3, *players[0].Combat.Shots)
	require.Equal(t, 1, players[0].Combat.Hits)
	stats := buildIndexedMissionStatistics(manifest, owners)
	require.Len(t, stats.Weapons, 1)
	require.Len(t, stats.Weapons[0].Players, 1)
	require.Equal(t, "Yethe", stats.Weapons[0].Players[0].Name)
	require.Equal(t, 1, stats.Weapons[0].Players[0].Hits)
}

func TestNativeCombatCreditsMountedSoldierZeroAndUsesEventFrameSides(t *testing.T) {
	dir := t.TempDir()
	const filename = "mounted-zero-and-switch"
	output := filepath.Join(dir, filename)
	flusher, err := ingestion.NewChunkFlusher(output, 10)
	require.NoError(t, err)
	session := ingestion.NewSession()
	session.SetMission(&core.Mission{MissionName: "Native Zero", CaptureDelay: 1}, &core.World{WorldName: "altis"})
	session.SetChunkFlusher(flusher)
	// Soldier 0 spawns WEST, then switches to EAST at frame 2 before shooting a WEST target.
	session.HandleAddSoldier(core.Soldier{ID: 0, UnitName: "GunnerZero", Side: "WEST", IsPlayer: true, PlayerUID: "76561190000000099"})
	session.HandleAddSoldier(core.Soldier{ID: 2, UnitName: "TargetWest", Side: "WEST", IsPlayer: true, PlayerUID: "76561190000000098"})
	session.HandleAddVehicle(core.Vehicle{ID: 3, ClassName: "Mounted weapon", OcapType: "vehicle"})
	session.HandleSoldierState(core.SoldierState{CaptureFrame: 0, SoldierID: 0, UnitName: "GunnerZero", Side: "WEST", IsPlayer: true, Position: core.Position3D{X: 0}})
	session.HandleSoldierState(core.SoldierState{CaptureFrame: 0, SoldierID: 2, UnitName: "TargetWest", Side: "WEST", IsPlayer: true, Position: core.Position3D{X: 50}})
	session.HandleSoldierState(core.SoldierState{CaptureFrame: 2, SoldierID: 0, UnitName: "GunnerZero", Side: "EAST", IsPlayer: true, Position: core.Position3D{X: 1}})
	session.HandleProjectileEvent(core.ProjectileEvent{
		FirerObjectID: 0, VehicleObjectID: new(uint16(3)), CaptureFrame: 2,
		WeaponDisplay: "Mounted MG", MagazineDisplay: "Belt", SimulationType: "shotBullet",
		Trajectory: []core.TrajectoryPoint{{FrameNum: 2}, {FrameNum: 4, Position: core.Position3D{X: 50}}},
		Hits: []core.ProjectileHit{{
			CaptureFrame: 3, Position: core.Position3D{X: 50}, SoldierID: new(uint16(2)),
		}},
	})
	killer0, victim2 := uint(0), uint(2)
	session.HandleKillEvent(core.KillEvent{
		CaptureFrame: 3, KillerSoldierID: &killer0, VictimSoldierID: &victim2,
		WeaponName: "Mounted MG", Distance: 49,
	})
	session.HandleSoldierState(core.SoldierState{CaptureFrame: 5, SoldierID: 0, UnitName: "GunnerZero", Side: "EAST", IsPlayer: true, Position: core.Position3D{X: 2}})
	require.NoError(t, session.Finalize(output))

	repo, err := server.NewRepoOperation(filepath.Join(dir, "operations.db"))
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, repo.Close()) })
	op := &server.Operation{
		WorldName: "altis", MissionName: "Native Zero", Filename: filename, Date: "2026-02-02",
		StorageFormat: "protobuf", SchemaVersion: uint32(storage.SchemaVersionV2), ConversionStatus: server.ConversionStatusCompleted,
	}
	require.NoError(t, repo.Store(t.Context(), op))
	worker := NewWorker(repo, Config{DataDir: dir})
	require.NoError(t, worker.IndexPlayersFor(t.Context(), *op))

	report, err := repo.MissionStatistics(t.Context(), op.ID)
	require.NoError(t, err)
	require.True(t, report.IndexReady)
	var gunner *server.PlayerMission
	for i := range report.Players {
		if report.Players[i].Name == "GunnerZero" {
			gunner = &report.Players[i]
		}
	}
	require.NotNil(t, gunner)
	require.NotNil(t, gunner.Combat)
	require.NotNil(t, gunner.Combat.Shots)
	assert.Equal(t, 1, *gunner.Combat.Shots)
	assert.Equal(t, 1, gunner.Combat.Hits, "mounted soldier 0 must be credited with derived hit")
	assert.Equal(t, 0, gunner.Combat.TeamHits, "WEST->EAST switch before hit is not friendly fire")
	assert.Equal(t, 1, gunner.Kills)
	assert.Equal(t, 0, gunner.TeamKills, "WEST->EAST switch before kill is not friendly fire")

	require.Len(t, report.Weapons, 1)
	assert.Equal(t, 1, report.Weapons[0].Hits)
	assert.Equal(t, 1, report.Weapons[0].Kills)
	assert.Equal(t, 0, report.Weapons[0].TeamHits)
	assert.Equal(t, 0, report.Weapons[0].TeamKills)
	require.Len(t, report.Weapons[0].Players, 1)
	assert.Equal(t, "GunnerZero", report.Weapons[0].Players[0].Name)
	assert.Equal(t, 1, report.Weapons[0].Players[0].Hits)
	assert.Equal(t, 1, report.Weapons[0].Players[0].Kills)
	assert.Equal(t, 0, report.Weapons[0].Players[0].TeamHits)
	assert.Equal(t, 0, report.Weapons[0].Players[0].TeamKills)
}

func TestNativeTelemetryExcludesAIMovementBeforeTakeoverAndIncludesReconnectAfterDisconnect(t *testing.T) {
	ctx := t.Context()
	dir := t.TempDir()
	const filename = "ai-and-reconnect"
	output := filepath.Join(dir, filename)
	// Chunk size 10 puts chunk boundaries inside the disconnected gap (frame 10)
	// and right at resume/post-resume (frames 20, 30).
	flusher, err := ingestion.NewChunkFlusher(output, 10)
	require.NoError(t, err)
	session := ingestion.NewSession()
	session.SetMission(&core.Mission{MissionName: "AI And Reconnect", CaptureDelay: 1}, &core.World{WorldName: "altis"})
	session.SetChunkFlusher(flusher)

	// Soldier 1: AI moves 0 -> 100 m on frames 0..5, player takes over on frames 6..11 moving 100 -> 110 m,
	// then disconnects at frame 11 (1-based frame 12).
	session.HandleAddSoldier(core.Soldier{ID: 1, UnitName: "Takeover", Side: "WEST", IsPlayer: false, PlayerUID: "76561190000000101"})
	for f := core.Frame(0); f <= 5; f++ {
		session.HandleSoldierState(core.SoldierState{
			CaptureFrame: f, SoldierID: 1, UnitName: "AI", Side: "WEST", IsPlayer: false,
			Lifestate: 1, Position: core.Position3D{X: float64(f * 20)},
		})
	}
	for f := core.Frame(6); f <= 11; f++ {
		session.HandleSoldierState(core.SoldierState{
			CaptureFrame: f, SoldierID: 1, UnitName: "Takeover", Side: "WEST", IsPlayer: true,
			Lifestate: 1, Position: core.Position3D{X: float64(100 + (f-6)*2)},
		})
	}
	takeoverDel, err := json.Marshal(map[string]any{"ID": 1, "Frame": 12})
	require.NoError(t, err)
	require.NoError(t, session.HandleMessage(streaming.Envelope{Type: streaming.TypeDeleteSoldier, Payload: takeoverDel}))

	// Soldier 2: plays frames 0..5 (0 -> 50 m), disconnects via TypeDeleteSoldier at
	// frame 5 (1-based frame 6), then resumes state updates on frames 20..30 (50 -> 150 m)
	// without a new add_soldier message.
	session.HandleAddSoldier(core.Soldier{ID: 2, UnitName: "Reconnector", Side: "WEST", IsPlayer: true, PlayerUID: "76561190000000102"})
	for f := core.Frame(0); f <= 5; f++ {
		session.HandleSoldierState(core.SoldierState{
			CaptureFrame: f, SoldierID: 2, UnitName: "Reconnector", Side: "WEST", IsPlayer: true,
			Lifestate: 1, Position: core.Position3D{X: float64(f * 10)},
		})
	}
	deletePayload, err := json.Marshal(map[string]any{"ID": 2, "Frame": 6})
	require.NoError(t, err)
	require.NoError(t, session.HandleMessage(streaming.Envelope{Type: streaming.TypeDeleteSoldier, Payload: deletePayload}))
	for f := core.Frame(20); f <= 30; f++ {
		session.HandleSoldierState(core.SoldierState{
			CaptureFrame: f, SoldierID: 2, UnitName: "Reconnector", Side: "WEST", IsPlayer: true,
			Lifestate: 1, Position: core.Position3D{X: float64(50 + (f-20)*10)},
		})
	}
	require.NoError(t, session.WriteJSONGzNamed(dir, filename))
	require.NoError(t, session.Finalize(output))

	repo, err := server.NewRepoOperation(filepath.Join(dir, "operations.db"))
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, repo.Close()) })
	op := &server.Operation{
		WorldName: "altis", MissionName: "AI And Reconnect", Filename: filename, Date: "2026-02-03",
		StorageFormat: "protobuf", SchemaVersion: uint32(storage.SchemaVersionV2), ConversionStatus: server.ConversionStatusCompleted,
	}
	require.NoError(t, repo.Store(ctx, op))
	worker := NewWorker(repo, Config{DataDir: dir})
	require.NoError(t, worker.IndexPlayersFor(ctx, *op))

	report, err := repo.MissionStatistics(ctx, op.ID)
	require.NoError(t, err)
	byName := make(map[string]server.PlayerMission)
	for _, p := range report.Players {
		byName[p.Name] = p
	}

	takeover := byName["Takeover"]
	require.NotNil(t, takeover.Participation)
	require.NotNil(t, takeover.Participation.PlayTimeSeconds)
	require.NotNil(t, takeover.Participation.DistanceTraveledMeters)
	assert.Equal(t, 6.0, *takeover.Participation.PlayTimeSeconds)
	assert.Equal(t, 10.0, *takeover.Participation.DistanceTraveledMeters, "AI movement before takeover must not be credited to player")

	reconnector := byName["Reconnector"]
	require.NotNil(t, reconnector.Participation)
	require.NotNil(t, reconnector.Participation.PlayTimeSeconds)
	require.NotNil(t, reconnector.Participation.DistanceTraveledMeters)
	assert.Equal(t, 17.0, *reconnector.Participation.PlayTimeSeconds, "both active intervals (6 s + 11 s) must count without the disconnected gap")
	assert.Equal(t, 150.0, *reconnector.Participation.DistanceTraveledMeters, "both active intervals (50 m + 100 m) must count")

	// Verify both the written v1 JSON copy and on-demand ExportV2AsV1JSON agree.
	exported, err := ingestion.ExportV2AsV1JSON(ctx, output)
	require.NoError(t, err)
	exportDir := t.TempDir()
	exportBytes, err := json.Marshal(exported)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(exportDir, "exported.json"), exportBytes, 0o600))
	for _, tc := range []struct {
		name string
		dir  string
		file string
	}{
		{"v1 copy", dir, filename},
		{"exported v2", exportDir, "exported"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			jEngine := storage.NewJSONEngine(tc.dir)
			jManifest, err := jEngine.StreamManifest(ctx, tc.file)
			require.NoError(t, err)
			tel, err := jEngine.ReadPlayerTelemetry(ctx, tc.file, jManifest, map[uint32]string{
				1: "uid:101", 2: "uid:102",
			})
			require.NoError(t, err)
			assert.Equal(t, 6.0, tel.Movement["uid:101"].PlayTimeSeconds)
			assert.Equal(t, 10.0, tel.Movement["uid:101"].DistanceTraveledMeters)
			assert.Equal(t, 17.0, tel.Movement["uid:102"].PlayTimeSeconds)
			assert.Equal(t, 150.0, tel.Movement["uid:102"].DistanceTraveledMeters)
		})
	}
}
