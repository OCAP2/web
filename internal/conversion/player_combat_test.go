package conversion

import (
	"math"
	"testing"

	"github.com/OCAP2/web/internal/server"
	"github.com/OCAP2/web/internal/storage"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestAddPlayerCombatUsesOnlyAttributableEvidence(t *testing.T) {
	one, two := &server.OperationPlayer{Name: "one"}, &server.OperationPlayer{Name: "two"}
	owners := map[uint32]*server.OperationPlayer{1: one, 2: two}
	manifest := &storage.Manifest{
		Entities: []storage.EntityDef{
			{ID: 1, Type: "unit", IsPlayer: true, HasFramesFired: true}, // Explicit zero shots.
			{ID: 2, Type: "unit", IsPlayer: true},
		},
		Events: []storage.Event{
			{Type: "projectile", SourceID: 2},
			{Type: "projectile", SourceID: 2},
			{Type: "projectile", SourceID: math.MaxUint32},
			{Type: "hit", SourceID: 1, TargetID: 2},
			{Type: "hit", SourceID: 1, TargetID: 3}, // Target side unknown.
			{Type: "hit", SourceID: 1, TargetID: 1}, // Self-hit.
			{Type: "hit", SourceID: 9, TargetID: 2}, // Not a player.
			{Type: "killed", SourceID: 1, TargetID: 2, Distance: 50},
			{Type: "killed", SourceID: 1, TargetID: 2, Distance: 100},
			{Type: "killed", SourceID: 1, TargetID: 2, Distance: -1},
			{Type: "killed", SourceID: 2, TargetID: 1, Distance: float32(math.NaN())},
		},
	}

	addPlayerCombat(manifest, owners, map[uint32]string{1: "west", 2: "WEST"}, storage.PlayerTelemetry{})

	require.NotNil(t, one.Combat)
	require.NotNil(t, one.Combat.Shots)
	assert.Equal(t, 0, *one.Combat.Shots)
	assert.Equal(t, 2, one.Combat.Hits)
	assert.Equal(t, 1, one.Combat.TeamHits)
	require.NotNil(t, one.Combat.LongestKillDistance)
	assert.Equal(t, float64(100), *one.Combat.LongestKillDistance)
	require.NotNil(t, two.Combat)
	require.NotNil(t, two.Combat.Shots)
	assert.Equal(t, 2, *two.Combat.Shots)
	assert.Zero(t, two.Combat.Hits)
	assert.Nil(t, two.Combat.LongestKillDistance)
}

func TestAddPlayerCombatCombinesShotsAcrossRespawns(t *testing.T) {
	player := &server.OperationPlayer{}
	manifest := &storage.Manifest{
		Entities: []storage.EntityDef{
			{ID: 0, Type: "unit", HasFramesFired: true, FramesFired: []storage.FiredFrame{{FrameNum: 2}}},
			{ID: 3, Type: "unit", HasFramesFired: true, FramesFired: []storage.FiredFrame{{FrameNum: 4}, {FrameNum: 5}}},
		},
		Events: []storage.Event{
			{Type: "projectile", SourceID: 0, FrameNum: 2, ProjectileHasFireLine: true},
			{Type: "projectile", SourceID: 4, FrameNum: 4},
			{Type: "hit", SourceID: 0, TargetID: 9},
			{Type: "killed", SourceID: 0, TargetID: 9},
			{Type: "connected"},
		},
	}
	addPlayerCombat(manifest, map[uint32]*server.OperationPlayer{0: player, 3: player, 4: player}, nil, storage.PlayerTelemetry{})
	require.NotNil(t, player.Combat)
	require.NotNil(t, player.Combat.Shots)
	assert.Equal(t, 4, *player.Combat.Shots)
	assert.Equal(t, 1, player.Combat.Hits)
	assert.Nil(t, player.Combat.LongestKillDistance, "an omitted distance is not a measurement")
}

func TestAddPlayerCombatDeduplicatesOverlappingShotObservations(t *testing.T) {
	player := &server.OperationPlayer{Name: "Nosey"}
	manifest := &storage.Manifest{
		Entities: []storage.EntityDef{{ID: 1, Type: "unit", HasFramesFired: true, FramesFired: []storage.FiredFrame{
			{FrameNum: 10}, {FrameNum: 20},
		}}},
		Events: []storage.Event{
			{Type: "projectile", SourceID: 1, FrameNum: 10, ProjectileHasFireLine: true},
			{Type: "projectile", SourceID: 1, FrameNum: 10}, // Raw-only shot on the same frame.
		},
	}

	addPlayerCombat(manifest, map[uint32]*server.OperationPlayer{1: player}, nil, storage.PlayerTelemetry{})

	require.NotNil(t, player.Combat)
	require.NotNil(t, player.Combat.Shots)
	assert.Equal(t, 3, *player.Combat.Shots, "two fire lines and one raw-only projectile count once each")
}

func TestAddPlayerCombatKeepsShotsUnknownWithoutEvidence(t *testing.T) {
	player := &server.OperationPlayer{Name: "Nosey"}
	addPlayerCombat(&storage.Manifest{Entities: []storage.EntityDef{{ID: 7, Type: "unit", IsPlayer: true}}}, map[uint32]*server.OperationPlayer{7: player}, nil, storage.PlayerTelemetry{})
	assert.Nil(t, player.Combat, "absence of shots, hits and kills is unknown, not measured zero")
}

func TestAddPlayerCombatIgnoresNilManifest(t *testing.T) {
	player := &server.OperationPlayer{}
	addPlayerCombat(nil, map[uint32]*server.OperationPlayer{1: player}, nil, storage.PlayerTelemetry{})
	assert.Nil(t, player.Combat)
}

func TestBuildIndexedMissionStatisticsWeightsDistancesAndCountsVehicles(t *testing.T) {
	manifest := &storage.Manifest{
		Entities: []storage.EntityDef{
			{Type: "vehicle", Name: "Hunter", VehicleClass: "car"},
			{Type: "vehicle", Name: "Hunter", VehicleClass: "car"},
			{Type: "tank", Name: "Hunter", VehicleClass: "tank"},
			{Type: "vehicle", Name: "unknown"},
			{Type: "unit", Name: "Rifleman"},
		},
		Events: []storage.Event{
			{Type: "hit", Weapon: "MX", Distance: 10},
			{Type: "hit", Weapon: "MX", Distance: 20},
			{Type: "hit", Weapon: "MX", Distance: float32(math.NaN())},
			{Type: "killed", Weapon: "MX", Distance: 100},
			{Type: "killed", Weapon: "MX", Distance: -1},
			{Type: "killed", Distance: 80}, // No weapon name.
		},
	}

	stats := buildIndexedMissionStatistics(manifest)

	require.Len(t, stats.Weapons, 1)
	assert.Equal(t, server.IndexedWeapon{
		Name: "MX", Hits: 3, Kills: 2,
		HitDistanceCount: 2, KillDistanceCount: 1,
		HitDistanceTotal: 30, KillDistanceTotal: 100,
	}, stats.Weapons[0])
	assert.Equal(t, []server.StatisticsAsset{
		{Name: "Hunter", ClassName: "car", Count: 2},
		{Name: "Hunter", ClassName: "tank", Count: 1},
	}, stats.Assets)
}

func TestBuildIndexedMissionStatisticsEmptyManifest(t *testing.T) {
	stats := buildIndexedMissionStatistics(nil)
	assert.NotNil(t, stats.Weapons)
	assert.NotNil(t, stats.Assets)
	assert.Empty(t, stats.Weapons)
	assert.Empty(t, stats.Assets)
}

func TestBuildIndexedMissionStatisticsTracksPlayerWeaponEvents(t *testing.T) {
	player := &server.OperationPlayer{Name: "Nosey"}
	other := &server.OperationPlayer{Name: "Other"}
	manifest := &storage.Manifest{
		Entities: []storage.EntityDef{
			{ID: 1, Type: "unit", Side: "WEST"},
			{ID: 2, Type: "unit", Side: "WEST"},
			{ID: 3, Type: "unit", Side: "EAST"},
		},
		Events: []storage.Event{
			{Type: "hit", SourceID: 1, TargetID: 2, Weapon: "MX", Distance: 20},
			{Type: "hit", SourceID: 1, TargetID: 3, Weapon: "MX", Distance: 30},
			{Type: "killed", SourceID: 1, TargetID: 2, Weapon: "MX", Distance: 100},
			{Type: "killed", SourceID: 3, TargetID: 1, Weapon: "MX", Distance: 40},
		},
	}

	stats := buildIndexedMissionStatistics(manifest, map[uint32]*server.OperationPlayer{1: player, 3: other})

	require.Len(t, stats.Weapons, 1)
	assert.Equal(t, 2, stats.Weapons[0].Hits)
	assert.Equal(t, 2, stats.Weapons[0].Kills)
	assert.Equal(t, 1, stats.Weapons[0].TeamHits)
	assert.Equal(t, 1, stats.Weapons[0].TeamKills)
	assert.Equal(t, []server.IndexedWeaponPlayer{
		{Name: "Nosey", Hits: 2, Kills: 1, TeamHits: 1, TeamKills: 1, PlayerKey: server.PlayerKey("", "Nosey")},
		{Name: "Other", Kills: 1, PlayerKey: server.PlayerKey("", "Other")},
	}, stats.Weapons[0].Players)
}

func TestMountedHitAttributesToKnownPlayer(t *testing.T) {
	player := &server.OperationPlayer{Name: "Nosey", UID: "76561198000000000"}
	manifest := &storage.Manifest{
		Entities: []storage.EntityDef{{ID: 3, Type: "unit", Side: "WEST"}},
		Events: []storage.Event{{
			Type: "hit", SourceID: 3, SourceVehicleID: 11, TargetID: 4, Weapon: "Mounted MG",
		}},
	}
	owners := map[uint32]*server.OperationPlayer{3: player}
	addPlayerCombat(manifest, owners, map[uint32]string{3: "WEST", 4: "EAST"}, storage.PlayerTelemetry{})
	stats := buildIndexedMissionStatistics(manifest, owners)

	require.NotNil(t, player.Combat)
	assert.Equal(t, 1, player.Combat.Hits)
	require.Len(t, stats.Weapons, 1)
	assert.Equal(t, []server.IndexedWeaponPlayer{{
		Name: "Nosey", PlayerKey: server.PlayerKey(player.UID, player.Name), Hits: 1,
	}}, stats.Weapons[0].Players)
}

func TestBuildIndexedMissionStatisticsUsesStableNamesAndTieBreakers(t *testing.T) {
	first := &server.OperationPlayer{UID: "uid-a", Name: "Same"}
	second := &server.OperationPlayer{UID: "uid-b", Name: "Same"}
	manifest := &storage.Manifest{
		Entities: []storage.EntityDef{
			{Type: "vehicle", Name: "Zulu", VehicleClass: "car"},
			{Type: "vehicle", Name: "Alpha", VehicleClass: "truck"},
			{Type: "vehicle", Name: "Alpha", VehicleClass: "car"},
		},
		Events: []storage.Event{
			{Type: "hit", Weapon: "zulu", SourceID: 1, TargetID: 9},
			{Type: "hit", Weapon: "Alpha", SourceID: 2, TargetID: 9},
			{Type: "hit", Weapon: "ALPHA", SourceID: 1, TargetID: 9},
		},
	}
	stats := buildIndexedMissionStatistics(manifest, map[uint32]*server.OperationPlayer{1: first, 2: second})
	require.Len(t, stats.Weapons, 2)
	assert.Equal(t, "ALPHA", stats.Weapons[0].Name, "case-insensitive name collisions retain the lexically smallest spelling")
	assert.Equal(t, []server.IndexedWeaponPlayer{
		{Name: "Same", PlayerKey: server.PlayerKey("uid-a", "Same"), Hits: 1},
		{Name: "Same", PlayerKey: server.PlayerKey("uid-b", "Same"), Hits: 1},
	}, stats.Weapons[0].Players, "same display names sort by stable player key")
	assert.Equal(t, "zulu", stats.Weapons[1].Name)
	assert.Equal(t, []server.StatisticsAsset{
		{Name: "Alpha", ClassName: "car", Count: 1},
		{Name: "Alpha", ClassName: "truck", Count: 1},
		{Name: "Zulu", ClassName: "car", Count: 1},
	}, stats.Assets, "assets sort by name and then class")
}

func TestComputePlayersIncludesSlotLifetimeAndNamedCommanderRole(t *testing.T) {
	manifest := &storage.Manifest{
		CaptureDelayMs: 1000,
		EndFrame:       10,
		Entities: []storage.EntityDef{
			{ID: 1, Type: "unit", Name: "Nosey", IsPlayer: true, StartFrame: 0, EndFrame: 5},
			{ID: 2, Type: "unit", Name: "Nosey", IsPlayer: true, StartFrame: 3, EndFrame: 10},
			{ID: 3, Type: "unit", Name: "Leader", IsPlayer: true, Role: "Velitel družstva@Alpha", StartFrame: 2, EndFrame: 4},
			{ID: 4, Type: "unit", Name: "Vehicle Crew", IsPlayer: true, Role: "commander@Tank 1", StartFrame: 2, EndFrame: 4},
		},
	}

	players := computePlayers(manifest)
	byName := make(map[string]server.OperationPlayer, len(players))
	for _, player := range players {
		byName[player.Name] = player
	}

	require.NotNil(t, byName["Nosey"].Participation)
	require.NotNil(t, byName["Nosey"].Participation.PlayTimeSeconds)
	assert.Equal(t, 11.0, *byName["Nosey"].Participation.PlayTimeSeconds, "overlapping respawn slots count once")
	require.NotNil(t, byName["Leader"].Participation)
	assert.True(t, byName["Leader"].Participation.Commander)
	require.NotNil(t, byName["Vehicle Crew"].Participation)
	assert.False(t, byName["Vehicle Crew"].Participation.Commander, "generic vehicle commander roles do not indicate mission leadership")
	assert.Empty(t, computePlayers(&storage.Manifest{CaptureDelayMs: 0}))
}

func TestAddPlayerParticipationClampsAndSortsIntervals(t *testing.T) {
	player := &server.OperationPlayer{}
	manifest := &storage.Manifest{
		CaptureDelayMs: 1000,
		EndFrame:       5,
		Entities: []storage.EntityDef{
			{ID: 1, Type: "unit", StartFrame: 0, EndFrame: 8},
			{ID: 2, Type: "unit", StartFrame: 0, EndFrame: 3},
		},
	}
	addPlayerParticipation(manifest, map[uint32]*server.OperationPlayer{1: player, 2: player})
	require.NotNil(t, player.Participation)
	require.NotNil(t, player.Participation.PlayTimeSeconds)
	assert.Equal(t, 6.0, *player.Participation.PlayTimeSeconds, "overlapping intervals include both endpoints only once")
}
