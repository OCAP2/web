package conversion

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"testing"

	"github.com/OCAP2/extension/v5/pkg/core"
	"github.com/OCAP2/extension/v5/pkg/streaming"
	"github.com/OCAP2/web/internal/ingestion"
	"github.com/OCAP2/web/internal/server"
	"github.com/OCAP2/web/internal/storage"
	pbv1 "github.com/OCAP2/web/pkg/schemas/protobuf/v1"
	pb "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/proto"
)

func TestNativeV2SurvivesLegacyConversionAndStatsBackfill(t *testing.T) {
	dir := t.TempDir()
	output := filepath.Join(dir, "native")
	flusher, err := ingestion.NewChunkFlusher(output, 300)
	require.NoError(t, err)
	session := ingestion.NewSession()
	session.SetMission(&core.Mission{MissionName: "Native conversion guard", CaptureDelay: 1}, &core.World{WorldName: "altis"})
	session.SetChunkFlusher(flusher)
	session.HandleAddSoldier(core.Soldier{ID: 1, UnitName: "Player", IsPlayer: true, Side: "WEST"})
	session.HandleSoldierState(core.SoldierState{SoldierID: 1, UnitName: "Player", IsPlayer: true})
	session.HandleKillEvent(core.KillEvent{CaptureFrame: 5, KillerSoldierID: new(uint(1)), VictimSoldierID: new(uint(1))})
	require.NoError(t, session.Finalize(output))
	manifestPath := filepath.Join(output, "manifest.pb")
	data, err := os.ReadFile(manifestPath)
	require.NoError(t, err)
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

func writeUnannotatedNativeManifest(t *testing.T, path string) {
	t.Helper()
	data, err := os.ReadFile(path)
	require.NoError(t, err)
	var manifest pb.Manifest
	require.NoError(t, proto.Unmarshal(data, &manifest))
	manifest.ChunkSha256 = nil
	data, err = proto.Marshal(&manifest)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(path, data, 0o600))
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
	// Soldier 1 fires and hits as AI at frame 2 and kills as AI at frame 3,
	// before the player takes it over, then hits once more under player control.
	// A carbine round the AI fires at frame 4 lands at frame 8, after the
	// takeover, and a launcher round the player fires at frame 11 lands at
	// frame 13, after the disconnect: a hit is credited to whoever controlled
	// the unit when it fired.
	session.HandleAddSoldier(core.Soldier{ID: 3, UnitName: "Target", Side: "EAST"})
	session.HandleAddSoldier(core.Soldier{ID: 4, UnitName: "Victim", Side: "EAST"})
	shoot := func(weapon string, fired, impact core.Frame) {
		session.HandleProjectileEvent(core.ProjectileEvent{
			FirerObjectID: 1, CaptureFrame: fired, WeaponDisplay: weapon, SimulationType: "shotBullet",
			Trajectory: []core.TrajectoryPoint{{FrameNum: fired, Position: core.Position3D{X: 40}}, {FrameNum: impact, Position: core.Position3D{X: 90}}},
			Hits:       []core.ProjectileHit{{CaptureFrame: impact, Position: core.Position3D{X: 90}, SoldierID: new(uint16(3))}},
		})
	}
	shoot("Rifle", 2, 2)
	aiKiller, aiVictim := uint(1), uint(4)
	session.HandleKillEvent(core.KillEvent{CaptureFrame: 3, KillerSoldierID: &aiKiller, VictimSoldierID: &aiVictim, WeaponName: "Rifle", Distance: 50})
	shoot("Carbine", 4, 8)
	shoot("Rifle", 8, 8)
	shoot("Launcher", 11, 13)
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
	require.NotNil(t, takeover.Combat)
	require.NotNil(t, takeover.Combat.Shots)
	assert.Equal(t, 2, *takeover.Combat.Shots, "the AI shots before the takeover are not the player's")
	assert.Equal(t, 2, takeover.Combat.Hits, "the player's rifle and launcher hits")
	assert.Equal(t, 0, takeover.Kills, "the AI kill before the takeover is not the player's")
	weapons := make(map[string]server.StatisticsWeapon)
	for _, weapon := range report.Weapons {
		weapons[weapon.Name] = weapon
	}
	require.Len(t, weapons, 3)
	rifle := weapons["Rifle"]
	assert.Equal(t, 2, rifle.Hits, "weapon totals keep every hit")
	assert.Equal(t, 1, rifle.Kills, "weapon totals keep every kill")
	require.Len(t, rifle.Players, 1)
	assert.Equal(t, "Takeover", rifle.Players[0].Name)
	assert.Equal(t, 1, rifle.Players[0].Hits)
	assert.Equal(t, 0, rifle.Players[0].Kills)
	carbine := weapons["Carbine"]
	assert.Equal(t, 1, carbine.Hits, "weapon totals keep the AI hit landing after the takeover")
	assert.Empty(t, carbine.Players, "the AI fired the carbine round that landed after the takeover")
	launcher := weapons["Launcher"]
	assert.Equal(t, 1, launcher.Hits)
	require.Len(t, launcher.Players, 1, "the player fired the launcher round that landed after the disconnect")
	assert.Equal(t, "Takeover", launcher.Players[0].Name)
	assert.Equal(t, 1, launcher.Players[0].Hits)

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

// nativePresence reads a soldier from a native recording as the playback
// decoder does: a state carries forward within its chunk until a break state,
// inside the soldier's manifest lifespan.
func nativePresence(t *testing.T, output string, id uint32) map[uint32]bool {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(output, "manifest.pb"))
	require.NoError(t, err)
	var manifest pb.Manifest
	require.NoError(t, proto.Unmarshal(data, &manifest))
	var def *pb.SoldierDef
	for _, soldier := range manifest.Soldiers {
		if soldier.Id == id {
			def = soldier
		}
	}
	require.NotNil(t, def)
	present := make(map[uint32]bool)
	for index := uint32(0); index < manifest.ChunkCount; index++ {
		data, err := os.ReadFile(filepath.Join(output, "chunks", fmt.Sprintf("%04d.pb", index)))
		require.NoError(t, err)
		var chunk pb.Chunk
		require.NoError(t, proto.Unmarshal(data, &chunk))
		updates := make(map[uint32]*pb.SoldierState)
		for _, frame := range chunk.Frames {
			for _, state := range frame.Soldiers {
				if state.Id == id {
					updates[frame.FrameNum] = state
				}
			}
		}
		shown := false
		for frame := chunk.StartFrame; frame < chunk.StartFrame+chunk.FrameCount; frame++ {
			if state, ok := updates[frame]; ok {
				shown = state.Position != nil
			}
			if shown && frame >= def.StartFrame && frame <= def.EndFrame {
				present[frame] = true
			}
		}
	}
	return present
}

// v1Presence reads a unit from a v1 JSON recording as the JSON decoder does: a
// row without coordinates is a frame the unit is absent.
func v1Presence(t *testing.T, recording map[string]any, id uint32) map[uint32]bool {
	t.Helper()
	present := make(map[uint32]bool)
	for _, raw := range recording["entities"].([]any) {
		entity, _ := raw.(map[string]any)
		if entity["type"] != "unit" || entity["id"] != float64(id) {
			continue
		}
		require.NotContains(t, entity, "endFrameNum", "a returned unit is not ended at its disconnect")
		start := uint32(entity["startFrameNum"].(float64))
		for i, row := range entity["positions"].([]any) {
			if cells, _ := row.([]any); len(cells) > 0 {
				if _, ok := cells[0].([]any); ok {
					present[start+uint32(i)] = true
				}
			}
		}
	}
	return present
}

func v1PresenceAllowEnd(t *testing.T, recording map[string]any, id uint32) map[uint32]bool {
	t.Helper()
	present := make(map[uint32]bool)
	for _, raw := range recording["entities"].([]any) {
		entity, _ := raw.(map[string]any)
		if entity["type"] != "unit" || entity["id"] != float64(id) {
			continue
		}
		start := uint32(entity["startFrameNum"].(float64))
		for i, row := range entity["positions"].([]any) {
			if cells, _ := row.([]any); len(cells) > 0 {
				if _, ok := cells[0].([]any); ok {
					present[start+uint32(i)] = true
				}
			}
		}
	}
	return present
}

func readV1Copy(t *testing.T, path string) map[string]any {
	t.Helper()
	file, err := os.Open(path)
	require.NoError(t, err)
	defer file.Close()
	reader, err := gzip.NewReader(file)
	require.NoError(t, err)
	var recording map[string]any
	require.NoError(t, json.NewDecoder(reader).Decode(&recording))
	return recording
}

func convertedV1Presence(t *testing.T, output string, id uint32) map[uint32]bool {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(output, "manifest.pb"))
	require.NoError(t, err)
	var manifest pbv1.Manifest
	require.NoError(t, proto.Unmarshal(data, &manifest))
	present := make(map[uint32]bool)
	for index := uint32(0); index < manifest.ChunkCount; index++ {
		data, err := os.ReadFile(filepath.Join(output, "chunks", fmt.Sprintf("%04d.pb", index)))
		require.NoError(t, err)
		var chunk pbv1.Chunk
		require.NoError(t, proto.Unmarshal(data, &chunk))
		for _, frame := range chunk.Frames {
			for _, state := range frame.Entities {
				if state.EntityId == id && state.IsPlayer {
					present[frame.FrameNum] = true
				}
			}
		}
	}
	return present
}

// The extension buffers states and deletions separately, so a disconnect can
// arrive before or after the states of the player's return. Either way native
// playback, the v1 copy, the v1 download and statistics agree: absent during
// the gap, present after the return.
func TestNativeReconnectGapAgreesAcrossPlaybackV1AndStatistics(t *testing.T) {
	want := make(map[uint32]bool)
	for frame := uint32(0); frame <= 30; frame++ {
		if frame <= 5 || frame >= 20 {
			want[frame] = true
		}
	}
	cases := map[string]struct {
		lateDelete     bool
		bufferedStints bool
	}{
		"delete before return":          {lateDelete: false},
		"delete after return":           {lateDelete: true},
		"re-add before buffered stints": {bufferedStints: true},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			ctx := t.Context()
			dir := t.TempDir()
			const filename = "reconnect-gap"
			const uid = "76561190000000103"
			output := filepath.Join(dir, filename)
			// Chunk size 10 flushes the disconnect's chunk before a late delete.
			flusher, err := ingestion.NewChunkFlusher(output, 10)
			require.NoError(t, err)
			session := ingestion.NewSession()
			session.SetMission(&core.Mission{MissionName: "Reconnect gap", CaptureDelay: 1}, &core.World{WorldName: "altis"})
			session.SetChunkFlusher(flusher)
			session.HandleAddSoldier(core.Soldier{ID: 1, UnitName: "Reconnector", Side: "WEST", IsPlayer: true, PlayerUID: uid})
			state := func(frame core.Frame) {
				session.HandleSoldierState(core.SoldierState{
					CaptureFrame: frame, SoldierID: 1, UnitName: "Reconnector", Side: "WEST", IsPlayer: true,
					Lifestate: 1, Position: core.Position3D{X: float64(frame)},
				})
			}
			disconnect := func() {
				// One-based frame 6 is playback frame 5.
				payload, err := json.Marshal(map[string]any{"ID": 1, "Frame": 6})
				require.NoError(t, err)
				require.NoError(t, session.HandleMessage(streaming.Envelope{Type: streaming.TypeDeleteSoldier, Payload: payload}))
			}
			if !tc.bufferedStints {
				state(0)
				state(5)
			}
			if !tc.lateDelete {
				disconnect()
				// An add at delete+1 must preserve the break. An add for the
				// second stint can also arrive before either batch of states.
				join := core.Frame(6)
				if tc.bufferedStints {
					join = 20
				}
				session.HandleAddSoldier(core.Soldier{ID: 1, JoinFrame: join, UnitName: "Reconnector", Side: "WEST", IsPlayer: true, PlayerUID: uid})
			}
			if tc.bufferedStints {
				state(0)
				state(5)
			}
			state(20)
			state(25)
			state(30)
			if tc.lateDelete {
				disconnect()
			}
			require.NoError(t, session.WriteJSONGzNamed(dir, filename))
			require.NoError(t, session.Finalize(output))

			assert.Equal(t, want, nativePresence(t, output, 1), "native playback")
			assert.Equal(t, want, v1Presence(t, readV1Copy(t, filepath.Join(dir, filename+".json.gz")), 1), "v1 copy")
			exported, err := ingestion.ExportV2AsV1JSON(ctx, output)
			require.NoError(t, err)
			exportedJSON, err := json.Marshal(exported)
			require.NoError(t, err)
			var download map[string]any
			require.NoError(t, json.Unmarshal(exportedJSON, &download))
			assert.Equal(t, want, v1Presence(t, download, 1), "v1 download")

			repo, err := server.NewRepoOperation(filepath.Join(dir, "operations.db"))
			require.NoError(t, err)
			t.Cleanup(func() { assert.NoError(t, repo.Close()) })
			op := &server.Operation{
				WorldName: "altis", MissionName: "Reconnect gap", Filename: filename, Date: "2026-02-04",
				StorageFormat: "protobuf", SchemaVersion: uint32(storage.SchemaVersionV2), ConversionStatus: server.ConversionStatusCompleted,
			}
			require.NoError(t, repo.Store(ctx, op))
			require.NoError(t, NewWorker(repo, Config{DataDir: dir}).IndexPlayersFor(ctx, *op))
			report, err := repo.MissionStatistics(ctx, op.ID)
			require.NoError(t, err)
			require.Len(t, report.Players, 1)
			participation := report.Players[0].Participation
			require.NotNil(t, participation)
			require.NotNil(t, participation.PlayTimeSeconds)
			require.NotNil(t, participation.DistanceTraveledMeters)
			// 6 frames before the gap and 11 after it, at one second each;
			// 5 m and then 10 m, with no leg across the gap.
			assert.Equal(t, 17.0, *participation.PlayTimeSeconds, "native statistics")
			assert.Equal(t, 15.0, *participation.DistanceTraveledMeters, "native statistics")

			exportDir := t.TempDir()
			require.NoError(t, os.WriteFile(filepath.Join(exportDir, "download.json"), exportedJSON, 0o600))
			for source, location := range map[string][2]string{"v1 copy": {dir, filename}, "v1 download": {exportDir, "download"}} {
				engine := storage.NewJSONEngine(location[0])
				manifest, err := engine.StreamManifest(ctx, location[1])
				require.NoError(t, err)
				telemetry, err := engine.ReadPlayerTelemetry(ctx, location[1], manifest, map[uint32]string{1: "uid:" + uid})
				require.NoError(t, err)
				assert.Equal(t, 17.0, telemetry.Movement["uid:"+uid].PlayTimeSeconds, source)
				assert.Equal(t, 15.0, telemetry.Movement["uid:"+uid].DistanceTraveledMeters, source)
			}
		})
	}

	t.Run("multiple buffered deletes and converted schema v1", func(t *testing.T) {
		ctx := t.Context()
		dir := t.TempDir()
		const filename = "reconnect-gap-v1"
		const uid = "76561190000000104"
		output := filepath.Join(dir, filename)
		flusher, err := ingestion.NewChunkFlusher(output, 10)
		require.NoError(t, err)
		session := ingestion.NewSession()
		session.SetMission(&core.Mission{MissionName: "Reconnect gap", CaptureDelay: 1}, &core.World{WorldName: "altis"})
		session.SetChunkFlusher(flusher)
		session.HandleAddSoldier(core.Soldier{ID: 1, UnitName: "Reconnector", Side: "WEST", IsPlayer: true, PlayerUID: uid})
		for _, frame := range []core.Frame{0, 5} {
			session.HandleSoldierState(core.SoldierState{
				CaptureFrame: frame, SoldierID: 1, UnitName: "Reconnector", Side: "WEST", IsPlayer: true,
				Lifestate: 1, Position: core.Position3D{X: float64(frame)},
			})
		}
		for _, frame := range []uint32{6, 26} {
			payload, err := json.Marshal(map[string]any{"ID": 1, "Frame": frame})
			require.NoError(t, err)
			require.NoError(t, session.HandleMessage(streaming.Envelope{Type: streaming.TypeDeleteSoldier, Payload: payload}))
		}
		session.HandleSoldierState(core.SoldierState{
			CaptureFrame: 20, SoldierID: 1, UnitName: "Reconnector", Side: "WEST", IsPlayer: true,
			Lifestate: 1, Position: core.Position3D{X: 20},
		})
		require.NoError(t, session.WriteJSONGzNamed(dir, filename))
		require.NoError(t, session.Finalize(output))

		want := make(map[uint32]bool)
		for frame := uint32(0); frame <= 25; frame++ {
			if frame <= 5 || frame >= 20 {
				want[frame] = true
			}
		}
		assert.Equal(t, want, nativePresence(t, output, 1), "native playback")
		assert.Equal(t, want, v1PresenceAllowEnd(t, readV1Copy(t, filepath.Join(dir, filename+".json.gz")), 1), "v1 copy")

		convertedDataDir := t.TempDir()
		convertedOutput := filepath.Join(convertedDataDir, filename)
		jsonPath := filepath.Join(dir, filename+".json.gz")
		require.NoError(t, storage.NewProtobufEngine(convertedDataDir).Convert(ctx, jsonPath, convertedOutput))
		require.NoError(t, os.Remove(jsonPath))
		_, err = os.Stat(jsonPath)
		require.ErrorIs(t, err, os.ErrNotExist)
		manifest, err := storage.NewProtobufEngine(convertedDataDir).GetManifest(ctx, filename)
		require.NoError(t, err)
		require.Equal(t, uint32(storage.SchemaVersionV1), manifest.Version)
		assert.Equal(t, want, convertedV1Presence(t, convertedOutput, 1), "converted schema-v1 replay")

		repo, err := server.NewRepoOperation(filepath.Join(convertedDataDir, "operations.db"))
		require.NoError(t, err)
		t.Cleanup(func() { assert.NoError(t, repo.Close()) })
		op := &server.Operation{
			WorldName: "altis", MissionName: "Reconnect gap", Filename: filename, Date: "2026-02-04",
			StorageFormat: "protobuf", SchemaVersion: uint32(storage.SchemaVersionV1), ConversionStatus: server.ConversionStatusCompleted,
		}
		require.NoError(t, repo.Store(ctx, op))
		require.NoError(t, NewWorker(repo, Config{DataDir: convertedDataDir}).IndexPlayersFor(ctx, *op))
		report, err := repo.MissionStatistics(ctx, op.ID)
		require.NoError(t, err)
		require.Len(t, report.Players, 1)
		participation := report.Players[0].Participation
		require.NotNil(t, participation)
		require.NotNil(t, participation.PlayTimeSeconds)
		require.NotNil(t, participation.DistanceTraveledMeters)
		assert.Equal(t, 12.0, *participation.PlayTimeSeconds, "converted schema-v1 statistics")
		assert.Equal(t, 5.0, *participation.DistanceTraveledMeters, "converted schema-v1 statistics")
	})

	// A rapid reconnect and disconnect between samples: the same ID is added
	// again but sends no state before it is deleted again. The first deletion
	// still ends the unit.
	t.Run("repeated delete without a returning state", func(t *testing.T) {
		ctx := t.Context()
		dir := t.TempDir()
		const filename = "reconnect-no-state"
		const uid = "76561190000000105"
		output := filepath.Join(dir, filename)
		flusher, err := ingestion.NewChunkFlusher(output, 10)
		require.NoError(t, err)
		session := ingestion.NewSession()
		session.SetMission(&core.Mission{MissionName: "Reconnect gap", CaptureDelay: 1}, &core.World{WorldName: "altis"})
		session.SetChunkFlusher(flusher)
		session.HandleAddSoldier(core.Soldier{ID: 1, UnitName: "Reconnector", Side: "WEST", IsPlayer: true, PlayerUID: uid})
		for _, frame := range []core.Frame{0, 5} {
			session.HandleSoldierState(core.SoldierState{
				CaptureFrame: frame, SoldierID: 1, UnitName: "Reconnector", Side: "WEST", IsPlayer: true,
				Lifestate: 1, Position: core.Position3D{X: float64(frame)},
			})
		}
		disconnect := func(frame uint32) {
			payload, err := json.Marshal(map[string]any{"ID": 1, "Frame": frame + 1})
			require.NoError(t, err)
			require.NoError(t, session.HandleMessage(streaming.Envelope{Type: streaming.TypeDeleteSoldier, Payload: payload}))
		}
		disconnect(5)
		session.HandleAddSoldier(core.Soldier{ID: 1, JoinFrame: 20, UnitName: "Reconnector", Side: "WEST", IsPlayer: true, PlayerUID: uid})
		disconnect(25)
		require.NoError(t, session.WriteJSONGzNamed(dir, filename))
		require.NoError(t, session.Finalize(output))

		want := map[uint32]bool{0: true, 1: true, 2: true, 3: true, 4: true, 5: true}
		assert.Equal(t, want, nativePresence(t, output, 1), "native playback")
		assert.Equal(t, want, v1PresenceAllowEnd(t, readV1Copy(t, filepath.Join(dir, filename+".json.gz")), 1), "v1 copy")
		exported, err := ingestion.ExportV2AsV1JSON(ctx, output)
		require.NoError(t, err)
		exportedJSON, err := json.Marshal(exported)
		require.NoError(t, err)
		var download map[string]any
		require.NoError(t, json.Unmarshal(exportedJSON, &download))
		assert.Equal(t, want, v1PresenceAllowEnd(t, download, 1), "v1 download")

		repo, err := server.NewRepoOperation(filepath.Join(dir, "operations.db"))
		require.NoError(t, err)
		t.Cleanup(func() { assert.NoError(t, repo.Close()) })
		op := &server.Operation{
			WorldName: "altis", MissionName: "Reconnect gap", Filename: filename, Date: "2026-02-04",
			StorageFormat: "protobuf", SchemaVersion: uint32(storage.SchemaVersionV2), ConversionStatus: server.ConversionStatusCompleted,
		}
		require.NoError(t, repo.Store(ctx, op))
		require.NoError(t, NewWorker(repo, Config{DataDir: dir}).IndexPlayersFor(ctx, *op))
		report, err := repo.MissionStatistics(ctx, op.ID)
		require.NoError(t, err)
		require.Len(t, report.Players, 1)
		participation := report.Players[0].Participation
		require.NotNil(t, participation)
		require.NotNil(t, participation.PlayTimeSeconds)
		assert.Equal(t, 6.0, *participation.PlayTimeSeconds, "native statistics")
	})
}

// An archived native recording indexed with Steam UIDs keeps that index while
// its manifest is unreadable: the upgrade sweep must not replace it with the
// v1 copy, which carries no soldier UIDs, and finishes once the manifest is back.
func TestNativePlayerIndexKeepsUIDIndexWhileManifestIsUnavailable(t *testing.T) {
	ctx := t.Context()
	dir := t.TempDir()
	const filename = "native-outage"
	const uid = "76561190000000004"
	output := filepath.Join(dir, filename)
	flusher, err := ingestion.NewChunkFlusher(output, 10)
	require.NoError(t, err)
	session := ingestion.NewSession()
	session.SetMission(&core.Mission{MissionName: "Native outage", CaptureDelay: 1}, &core.World{WorldName: "altis"})
	session.SetChunkFlusher(flusher)
	session.HandleAddSoldier(core.Soldier{ID: 1, UnitName: "Yethe", Side: "WEST", IsPlayer: true, PlayerUID: uid})
	session.HandleSoldierState(core.SoldierState{SoldierID: 1, UnitName: "Yethe", Side: "WEST", IsPlayer: true, CaptureFrame: 0})
	require.NoError(t, session.WriteJSONGzNamed(dir, filename))
	require.NoError(t, session.Finalize(output))

	dbPath := filepath.Join(dir, "operations.db")
	repo, err := server.NewRepoOperation(dbPath)
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, repo.Close()) })
	op := server.Operation{
		WorldName: "altis", MissionName: "Native outage", Filename: filename, Date: "2026-01-01",
		MissionDuration: 1, StorageFormat: "protobuf", SchemaVersion: uint32(storage.SchemaVersionV2),
		ConversionStatus: server.ConversionStatusCompleted,
	}
	require.NoError(t, repo.Store(ctx, &op))
	worker := NewWorker(repo, Config{DataDir: dir})
	require.NoError(t, worker.ComputeStatsFor(ctx, op))
	assertUIDIndex := func(ready bool) {
		t.Helper()
		profile, err := repo.GetPlayerProfile(ctx, uid, "")
		require.NoError(t, err)
		assert.Equal(t, uid, profile.UID)
		mission, err := repo.MissionStatistics(ctx, op.ID)
		require.NoError(t, err)
		assert.Equal(t, ready, mission.IndexReady)
		require.Len(t, mission.Players, 1)
		assert.Equal(t, uid, mission.Players[0].UID, "the roster keeps the Steam UID, not a name-only player")
		_, err = repo.GetPlayerProfile(ctx, "", "Yethe")
		require.ErrorIs(t, err, server.ErrNotFound)
		pending, err := repo.SelectPlayerIndexBackfill(ctx)
		require.NoError(t, err)
		assert.Equal(t, !ready, len(pending) == 1, "an outage leaves the recording to retry")
	}
	assertUIDIndex(true)

	// An index revision bump sweeps the archive while the manifest is unreadable.
	db, err := sql.Open("sqlite3", dbPath)
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, db.Close()) })
	_, err = db.ExecContext(ctx, `UPDATE operations SET player_index_revision = 1, stats_revision = 0 WHERE id = ?`, op.ID)
	require.NoError(t, err)
	manifest := filepath.Join(output, "manifest.pb")
	aside := filepath.Join(output, "manifest-unavailable.pb")
	require.NoError(t, os.Rename(manifest, aside))
	worker.BackfillStats(ctx)
	assertUIDIndex(false)

	require.NoError(t, os.Rename(aside, manifest))
	worker.BackfillStats(ctx)
	assertUIDIndex(true)
}

// A native recording without Steam UIDs or an author has nothing the
// attribution check could miss, but its v1 copy still lacks the raw-only shot
// of a projectile without a fire line: the index read from the native manifest
// stays while the manifest is unreadable, and finishes once it is back.
func TestNativePlayerIndexKeepsRawShotsWhileManifestIsUnavailable(t *testing.T) {
	ctx := t.Context()
	dir := t.TempDir()
	const filename = "native-raw-shots"
	output := filepath.Join(dir, filename)
	flusher, err := ingestion.NewChunkFlusher(output, 10)
	require.NoError(t, err)
	session := ingestion.NewSession()
	session.SetMission(&core.Mission{MissionName: "Native raw shots", CaptureDelay: 1}, &core.World{WorldName: "altis"})
	session.SetChunkFlusher(flusher)
	session.HandleAddSoldier(core.Soldier{ID: 1, UnitName: "Yethe", Side: "WEST", IsPlayer: true})
	for frame := core.Frame(0); frame <= 3; frame++ {
		session.HandleSoldierState(core.SoldierState{SoldierID: 1, UnitName: "Yethe", Side: "WEST", IsPlayer: true, CaptureFrame: frame, Lifestate: 1})
	}
	session.HandleProjectileEvent(core.ProjectileEvent{
		FirerObjectID: 1, CaptureFrame: 1, WeaponDisplay: "Rifle", SimulationType: "shotBullet",
		Trajectory: []core.TrajectoryPoint{{FrameNum: 1}, {FrameNum: 2, Position: core.Position3D{X: 50}}},
	})
	session.HandleProjectileEvent(core.ProjectileEvent{FirerObjectID: 1, CaptureFrame: 2, WeaponDisplay: "Grenade", SimulationType: "shotGrenade"})
	require.NoError(t, session.WriteJSONGzNamed(dir, filename))
	require.NoError(t, session.Finalize(output))

	dbPath := filepath.Join(dir, "operations.db")
	repo, err := server.NewRepoOperation(dbPath)
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, repo.Close()) })
	op := server.Operation{
		WorldName: "altis", MissionName: "Native raw shots", Filename: filename, Date: "2026-01-01",
		MissionDuration: 4, StorageFormat: "protobuf", SchemaVersion: uint32(storage.SchemaVersionV2),
		ConversionStatus: server.ConversionStatusCompleted,
	}
	require.NoError(t, repo.Store(ctx, &op))
	worker := NewWorker(repo, Config{DataDir: dir})
	require.NoError(t, worker.ComputeStatsFor(ctx, op))
	assertShots := func(ready bool) {
		t.Helper()
		mission, err := repo.MissionStatistics(ctx, op.ID)
		require.NoError(t, err)
		assert.Equal(t, ready, mission.IndexReady)
		assert.Empty(t, mission.Author)
		require.Len(t, mission.Players, 1)
		assert.Empty(t, mission.Players[0].UID)
		require.NotNil(t, mission.Players[0].Combat)
		require.NotNil(t, mission.Players[0].Combat.Shots)
		assert.Equal(t, 2, *mission.Players[0].Combat.Shots, "the raw-only shot stays")
	}
	assertShots(true)

	// An index revision bump sweeps the archive while the manifest is unreadable.
	db, err := sql.Open("sqlite3", dbPath)
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, db.Close()) })
	_, err = db.ExecContext(ctx, `UPDATE operations SET player_index_revision = 1, stats_revision = 0 WHERE id = ?`, op.ID)
	require.NoError(t, err)
	manifest := filepath.Join(output, "manifest.pb")
	aside := filepath.Join(output, "manifest-unavailable.pb")
	require.NoError(t, os.Rename(manifest, aside))
	copyOnly := newMockRepo()
	require.NoError(t, NewWorker(copyOnly, Config{DataDir: dir}).IndexPlayersFor(ctx, server.Operation{ID: 1, Filename: filename}))
	require.Len(t, copyOnly.players[1], 1)
	assert.Equal(t, 1, *copyOnly.players[1][0].Combat.Shots, "the v1 copy has no raw-only shot")
	worker.BackfillStats(ctx)
	assertShots(false)

	require.NoError(t, os.Rename(aside, manifest))
	worker.BackfillStats(ctx)
	assertShots(true)
}

func TestNativePlayerIndexKeepsTotalsWhileChunkIsUnavailable(t *testing.T) {
	t.Run("more credited kills", func(t *testing.T) { testNativePlayerIndexChunkRestore(t, false) })
	t.Run("same totals with changed attribution", func(t *testing.T) { testNativePlayerIndexChunkRestore(t, true) })
}

func testNativePlayerIndexChunkRestore(t *testing.T, swapControl bool) {
	t.Helper()
	ctx := t.Context()
	dir := t.TempDir()
	const filename = "chunk-outage"
	const uid = "76561190000000001"
	output := filepath.Join(dir, filename)
	flusher, err := ingestion.NewChunkFlusher(output, 10)
	require.NoError(t, err)
	session := ingestion.NewSession()
	session.SetMission(&core.Mission{MissionName: "Chunk outage", CaptureDelay: 1}, &core.World{WorldName: "altis"})
	session.SetChunkFlusher(flusher)
	session.HandleAddSoldier(core.Soldier{ID: 1, UnitName: "Pat", Side: "WEST", IsPlayer: true, PlayerUID: uid})
	session.HandleAddSoldier(core.Soldier{ID: 2, UnitName: "Target", Side: "EAST"})
	if swapControl {
		session.HandleAddSoldier(core.Soldier{ID: 3, UnitName: "Sam", Side: "WEST", IsPlayer: true, PlayerUID: "76561190000000002"})
		session.HandleAddSoldier(core.Soldier{ID: 4, UnitName: "Other target", Side: "EAST"})
	}
	for _, frame := range []core.Frame{0, 5, 10} {
		session.HandleSoldierState(core.SoldierState{SoldierID: 1, CaptureFrame: frame,
			Position: core.Position3D{X: float64(frame)}, IsPlayer: frame < 10, Lifestate: 1})
		if swapControl {
			session.HandleSoldierState(core.SoldierState{SoldierID: 3, CaptureFrame: frame,
				IsPlayer: frame >= 10, Lifestate: 1})
		}
	}
	session.HandleKillEvent(core.KillEvent{CaptureFrame: 12, KillerSoldierID: new(uint(1)), VictimSoldierID: new(uint(2)), WeaponName: "Rifle"})
	if swapControl {
		session.HandleKillEvent(core.KillEvent{CaptureFrame: 12, KillerSoldierID: new(uint(3)), VictimSoldierID: new(uint(4)), WeaponName: "Rifle"})
	}
	require.NoError(t, session.Finalize(output))
	// This regression exercises the behavior of historical sparse v2 files
	// without chunk digests. The first-backfill test covers annotated files.
	writeUnannotatedNativeManifest(t, filepath.Join(output, "manifest.pb"))

	repo, err := server.NewRepoOperation(filepath.Join(dir, "operations.db"))
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, repo.Close()) })
	op := server.Operation{Filename: filename, WorldName: "altis", MissionName: "Chunk outage",
		StorageFormat: "protobuf", SchemaVersion: uint32(storage.SchemaVersionV2), ConversionStatus: server.ConversionStatusCompleted}
	require.NoError(t, repo.Store(ctx, &op))
	worker := NewWorker(repo, Config{DataDir: dir})
	worker.BackfillStats(ctx)
	verified, err := repo.MissionStatistics(ctx, op.ID)
	require.NoError(t, err)
	require.True(t, verified.IndexReady)
	if swapControl {
		require.Len(t, verified.Players, 2)
		assert.Equal(t, "Sam", verified.Players[1].Name)
		assert.Equal(t, 1, verified.Players[1].Kills)
	} else {
		require.Len(t, verified.Players, 1)
	}
	assert.Equal(t, "Pat", verified.Players[0].Name)
	assert.Zero(t, verified.Players[0].Kills)
	require.NotNil(t, verified.Players[0].Participation)
	require.NotNil(t, verified.Players[0].Participation.DistanceTraveledMeters)
	assert.Equal(t, 5.0, *verified.Players[0].Participation.DistanceTraveledMeters)

	chunk := filepath.Join(output, "chunks", "0001.pb")
	aside := chunk + ".aside"
	require.NoError(t, os.Rename(chunk, aside))
	require.ErrorIs(t, worker.IndexPlayersFor(ctx, op), server.ErrPlayerIndexIncomplete)
	worker.BackfillStats(ctx)
	duringOutage, err := repo.MissionStatistics(ctx, op.ID)
	require.NoError(t, err)
	assert.False(t, duringOutage.IndexReady)
	assert.Equal(t, verified.Players, duringOutage.Players)
	assert.Equal(t, verified.Weapons, duringOutage.Weapons)

	// Restored only up to the switch to AI, the chunk still decodes, and the
	// reader carries the player's control on to the kill.
	complete, err := os.ReadFile(aside)
	require.NoError(t, err)
	var sparse pb.Chunk
	require.NoError(t, proto.Unmarshal(complete, &sparse))
	require.NotEmpty(t, sparse.Frames)
	sparse.Frames = slices.DeleteFunc(sparse.Frames, func(frame *pb.Frame) bool { return frame.FrameNum >= 10 })
	partial, err := proto.Marshal(&sparse)
	require.NoError(t, err)
	require.True(t, bytes.HasPrefix(complete, partial), "a cut at a field boundary")
	require.Less(t, len(partial), len(complete))
	require.NoError(t, os.WriteFile(chunk, partial, 0o600))
	if swapControl {
		// Observe the candidate before SQLite's guard applies. Both reads
		// credit one kill and 13 seconds, but to different players.
		probe := newMockRepo()
		require.NoError(t, NewWorker(probe, Config{DataDir: dir}).IndexPlayersFor(ctx, op))
		players := probe.players[op.ID]
		require.Len(t, players, 2)
		assert.Equal(t, "Pat", players[0].Name)
		assert.Equal(t, 1, players[0].Kills)
		assert.Equal(t, "Sam", players[1].Name)
		assert.Zero(t, players[1].Kills)
		playTime := func(participation *server.PlayerParticipation) float64 {
			t.Helper()
			require.NotNil(t, participation)
			require.NotNil(t, participation.PlayTimeSeconds)
			return *participation.PlayTimeSeconds
		}
		assert.Equal(t, 10.0, playTime(verified.Players[0].Participation))
		assert.Equal(t, 3.0, playTime(verified.Players[1].Participation))
		assert.Equal(t, 13.0, playTime(players[0].Participation))
		assert.Equal(t, 0.0, playTime(players[1].Participation))
	}
	require.ErrorIs(t, worker.IndexPlayersFor(ctx, op), server.ErrPlayerIndexKept)
	worker.BackfillStats(ctx)
	duringPartialRestore, err := repo.MissionStatistics(ctx, op.ID)
	require.NoError(t, err)
	assert.False(t, duringPartialRestore.IndexReady)
	assert.Equal(t, verified.Players, duringPartialRestore.Players)
	assert.Equal(t, verified.Weapons, duringPartialRestore.Weapons)

	require.NoError(t, os.Remove(chunk))
	require.NoError(t, os.Rename(aside, chunk))
	worker.BackfillStats(ctx)
	restored, err := repo.MissionStatistics(ctx, op.ID)
	require.NoError(t, err)
	assert.Equal(t, verified, restored)
}

func TestNativeFirstBackfillRejectsTruncatedSparseChunkThenRestores(t *testing.T) {
	ctx := t.Context()
	dir := t.TempDir()
	const filename = "first-backfill-truncated"
	const uid = "76561190000000001"
	output := filepath.Join(dir, filename)
	flusher, err := ingestion.NewChunkFlusher(output, 10)
	require.NoError(t, err)
	session := ingestion.NewSession()
	session.SetMission(&core.Mission{MissionName: "First backfill", CaptureDelay: 1}, &core.World{WorldName: "altis"})
	session.SetChunkFlusher(flusher)
	session.HandleAddSoldier(core.Soldier{ID: 1, UnitName: "Pat", Side: "WEST", IsPlayer: true, PlayerUID: uid})
	session.HandleAddSoldier(core.Soldier{ID: 2, UnitName: "Target", Side: "EAST"})
	for _, frame := range []core.Frame{0, 5, 10} {
		session.HandleSoldierState(core.SoldierState{SoldierID: 1, CaptureFrame: frame,
			Position: core.Position3D{X: float64(frame)}, IsPlayer: true, Lifestate: 1})
	}
	require.NoError(t, session.Finalize(output))

	manifestData, err := os.ReadFile(filepath.Join(output, "manifest.pb"))
	require.NoError(t, err)
	var manifest pb.Manifest
	require.NoError(t, proto.Unmarshal(manifestData, &manifest))
	require.Len(t, manifest.ChunkSha256, int(manifest.ChunkCount))
	for index, expected := range manifest.ChunkSha256 {
		data, err := os.ReadFile(filepath.Join(output, "chunks", fmt.Sprintf("%04d.pb", index)))
		require.NoError(t, err)
		digest := sha256.Sum256(data)
		assert.Equal(t, digest[:], expected)
	}

	chunkPath := filepath.Join(output, "chunks", "0001.pb")
	complete, err := os.ReadFile(chunkPath)
	require.NoError(t, err)
	var sparse pb.Chunk
	require.NoError(t, proto.Unmarshal(complete, &sparse))
	require.NotEmpty(t, sparse.Frames)
	sparse.Frames = slices.DeleteFunc(sparse.Frames, func(frame *pb.Frame) bool { return frame.FrameNum >= 10 })
	partial, err := proto.Marshal(&sparse)
	require.NoError(t, err)
	require.True(t, bytes.HasPrefix(complete, partial), "truncating at the frame field leaves valid sparse protobuf")
	require.Less(t, len(partial), len(complete))
	require.NoError(t, os.WriteFile(chunkPath, partial, 0o600))

	repo, err := server.NewRepoOperation(filepath.Join(dir, "operations.db"))
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, repo.Close()) })
	op := server.Operation{Filename: filename, WorldName: "altis", MissionName: "First backfill",
		StorageFormat: "protobuf", SchemaVersion: uint32(storage.SchemaVersionV2), ConversionStatus: server.ConversionStatusCompleted}
	require.NoError(t, repo.Store(ctx, &op))
	worker := NewWorker(repo, Config{DataDir: dir})
	worker.BackfillStats(ctx)
	partialReport, err := repo.MissionStatistics(ctx, op.ID)
	require.NoError(t, err)
	assert.False(t, partialReport.IndexReady)
	assert.Empty(t, partialReport.Players, "a first backfill cannot publish statistics from a truncated chunk")
	backfill, err := repo.SelectPlayerIndexBackfill(ctx)
	require.NoError(t, err)
	assert.Len(t, backfill, 1, "the incomplete recording remains scheduled for backfill")

	require.NoError(t, os.WriteFile(chunkPath, complete, 0o600))
	worker.BackfillStats(ctx)
	restored, err := repo.MissionStatistics(ctx, op.ID)
	require.NoError(t, err)
	require.True(t, restored.IndexReady)
	require.Len(t, restored.Players, 1)
	assert.Equal(t, "Pat", restored.Players[0].Name)
	require.NotNil(t, restored.Players[0].Participation)
	require.NotNil(t, restored.Players[0].Participation.DistanceTraveledMeters)
	assert.Equal(t, 10.0, *restored.Players[0].Participation.DistanceTraveledMeters,
		"the final sparse movement sample is included only after the whole chunk is restored")
}

// A Protobuf file cut at a field boundary still decodes, and a native file
// has nothing to check it against. A refresh of a recording indexed with the
// current rules keeps the stored measurements while a file is partial, and
// leaves the recording to be indexed again once it is whole.
func TestPlayerIndexKeepsMeasurementsWhileAFileIsPartial(t *testing.T) {
	indexed := func(t *testing.T, dir string, op *server.Operation) (*server.RepoOperation, *Worker) {
		t.Helper()
		repo, err := server.NewRepoOperation(filepath.Join(dir, "operations.db"))
		require.NoError(t, err)
		t.Cleanup(func() { assert.NoError(t, repo.Close()) })
		require.NoError(t, repo.Store(t.Context(), op))
		worker := NewWorker(repo, Config{DataDir: dir})
		worker.BackfillStats(t.Context())
		stored, err := repo.GetByID(t.Context(), strconv.FormatInt(op.ID, 10))
		require.NoError(t, err)
		*op = *stored
		return repo, worker
	}
	keptWhilePartial := func(t *testing.T, repo *server.RepoOperation, worker *Worker, op server.Operation, path string, partial []byte) *server.MissionStatistics {
		t.Helper()
		ctx := t.Context()
		before, err := repo.MissionStatistics(ctx, op.ID)
		require.NoError(t, err)
		require.True(t, before.IndexReady)
		complete, err := os.ReadFile(path)
		require.NoError(t, err)
		require.True(t, bytes.HasPrefix(complete, partial), "a cut at a field boundary")
		require.Less(t, len(partial), len(complete))

		require.NoError(t, os.WriteFile(path, partial, 0o600))
		require.ErrorIs(t, worker.IndexPlayersFor(ctx, op), server.ErrPlayerIndexKept)
		after, err := repo.MissionStatistics(ctx, op.ID)
		require.NoError(t, err)
		assert.False(t, after.IndexReady, "indexed again once the file is whole")
		after.IndexReady = true
		assert.Equal(t, before, after, "the stored measurements stay")

		require.NoError(t, os.WriteFile(path, complete, 0o600))
		worker.BackfillStats(ctx)
		after, err = repo.MissionStatistics(ctx, op.ID)
		require.NoError(t, err)
		assert.Equal(t, before, after)
		return before
	}

	t.Run("converted manifest without its last event", func(t *testing.T) {
		dir := t.TempDir()
		const filename = "converted-hit"
		writeRecording(t, dir, filename, `{"worldName":"altis","missionName":"Hit","captureDelay":1,"endFrame":1,
			"entities":[
			{"id":1,"type":"unit","name":"Walker","side":"WEST","isPlayer":1,"positions":[[[0,0],0,1,0,"Walker",1],[[0,0],0,1,0,"Walker",1]]},
			{"id":2,"type":"unit","name":"Target","side":"EAST","isPlayer":0,"positions":[[[9,0],0,1,0,"Target",0],[[9,0],0,1,0,"Target",0]]}],
			"events":[[1,"hit",2,[1,"Rifle"],9]]}`)
		jsonPath := filepath.Join(dir, filename+".json.gz")
		require.NoError(t, storage.NewProtobufEngine(dir).Convert(t.Context(), jsonPath, filepath.Join(dir, filename)))
		require.NoError(t, os.Remove(jsonPath))
		op := &server.Operation{Filename: filename, WorldName: "altis", MissionName: "Hit",
			StorageFormat: "protobuf", SchemaVersion: 1, ConversionStatus: server.ConversionStatusCompleted}
		repo, worker := indexed(t, dir, op)

		manifestPath := filepath.Join(dir, filename, "manifest.pb")
		data, err := os.ReadFile(manifestPath)
		require.NoError(t, err)
		var manifest pbv1.Manifest
		require.NoError(t, proto.Unmarshal(data, &manifest))
		require.Len(t, manifest.Events, 1)
		require.Empty(t, manifest.Markers)
		manifest.Events, manifest.ExtensionVersion, manifest.AddonVersion = nil, "", ""
		partial, err := proto.Marshal(&manifest)
		require.NoError(t, err)
		before := keptWhilePartial(t, repo, worker, *op, manifestPath, partial)
		require.Len(t, before.Weapons, 1)
		assert.Equal(t, 1, before.Weapons[0].Hits)
	})

	t.Run("sparse native chunk without its later frames", func(t *testing.T) {
		dir := t.TempDir()
		const filename = "native-walk"
		output := filepath.Join(dir, filename)
		flusher, err := ingestion.NewChunkFlusher(output, 300)
		require.NoError(t, err)
		session := ingestion.NewSession()
		session.SetMission(&core.Mission{MissionName: "Walk", CaptureDelay: 1}, &core.World{WorldName: "altis"})
		session.SetChunkFlusher(flusher)
		session.HandleAddSoldier(core.Soldier{ID: 1, UnitName: "Walker", Side: "WEST", IsPlayer: true, PlayerUID: "76561190000000106"})
		for _, frame := range []core.Frame{0, 5, 10} {
			session.HandleSoldierState(core.SoldierState{
				CaptureFrame: frame, SoldierID: 1, UnitName: "Walker", Side: "WEST", IsPlayer: true,
				Lifestate: 1, Position: core.Position3D{X: float64(frame)},
			})
		}
		require.NoError(t, session.Finalize(output))
		// Keep the verified partial-copy regression on an unannotated historical
		// file. New writer output is protected by the first-backfill digest test.
		writeUnannotatedNativeManifest(t, filepath.Join(output, "manifest.pb"))
		op := &server.Operation{Filename: filename, WorldName: "altis", MissionName: "Walk",
			StorageFormat: "protobuf", SchemaVersion: uint32(storage.SchemaVersionV2), ConversionStatus: server.ConversionStatusCompleted}
		repo, worker := indexed(t, dir, op)

		chunkPath := filepath.Join(output, "chunks", "0000.pb")
		data, err := os.ReadFile(chunkPath)
		require.NoError(t, err)
		var chunk pb.Chunk
		require.NoError(t, proto.Unmarshal(data, &chunk))
		require.Greater(t, len(chunk.Frames), 1, "the chunk records changes only")
		chunk.Frames = chunk.Frames[:1]
		partial, err := proto.Marshal(&chunk)
		require.NoError(t, err)
		before := keptWhilePartial(t, repo, worker, *op, chunkPath, partial)
		require.Len(t, before.Players, 1)
		require.NotNil(t, before.Players[0].Participation)
		assert.Equal(t, 10.0, *before.Players[0].Participation.DistanceTraveledMeters)
	})

	t.Run("snapshot sidecar without its last sample", func(t *testing.T) {
		dir := t.TempDir()
		const filename = "native-medical"
		native := filepath.Join(dir, filename)
		require.NoError(t, os.MkdirAll(native, 0o755))
		data, err := proto.Marshal(&pb.Manifest{
			Version: 2, FrameCount: 2, World: &pb.WorldMeta{WorldName: "altis"},
			Mission: &pb.MissionMeta{MissionName: "Medical"}, SnapshotUnitIds: []uint32{1},
			Soldiers: []*pb.SoldierDef{{Id: 1, Name: "Medic", Side: pb.Side_SIDE_WEST, IsPlayer: true}},
		})
		require.NoError(t, err)
		require.NoError(t, os.WriteFile(filepath.Join(native, "manifest.pb"), data, 0o600))
		require.NoError(t, storage.WritePlayerSnapshots(native, map[uint32][]*pbv1.Event{1: {
			{Type: "medicalSnapshot", FrameNum: 0, Message: `{"unitId":1,"vanilla":{"incapacitated":false}}`},
			{Type: "medicalSnapshot", FrameNum: 1, Message: `{"unitId":1,"vanilla":{"incapacitated":true}}`},
		}}))
		op := &server.Operation{Filename: filename, WorldName: "altis", MissionName: "Medical",
			StorageFormat: "protobuf", SchemaVersion: uint32(storage.SchemaVersionV2), ConversionStatus: server.ConversionStatusCompleted}
		repo, worker := indexed(t, dir, op)

		sidecar := filepath.Join(native, storage.SnapshotsDirName, "1.pb")
		data, err = os.ReadFile(sidecar)
		require.NoError(t, err)
		var series pbv1.PlayerSnapshotSeries
		require.NoError(t, proto.Unmarshal(data, &series))
		series.Events = series.Events[:1]
		partial, err := proto.Marshal(&series)
		require.NoError(t, err)
		before := keptWhilePartial(t, repo, worker, *op, sidecar, partial)
		require.Len(t, before.Players, 1)
		assert.Equal(t, &server.PlayerMedical{Samples: 2, Incapacitations: 1}, before.Players[0].Medical)
	})
}
