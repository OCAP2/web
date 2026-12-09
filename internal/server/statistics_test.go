package server

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func intPointer(value int) *int { return &value }

func TestArchiveStatisticsAggregatesCompletedRecordings(t *testing.T) {
	repo := newPlayersRepo(t)
	ctx := t.Context()
	first := storePlayerOp(t, repo, "first", "First", "Altis", "2026-02-01 12:00:00")
	second := storePlayerOp(t, repo, "second", "Second", "ALTIS", "2026-01-15")
	pending := storePlayerOp(t, repo, "pending", "Pending", "Stratis", "2026-03-01")
	mustExec(t, repo.db, "UPDATE operations SET conversion_status = 'pending' WHERE id = "+itoa(pending))

	firstStats := IndexedMissionStatistics{
		Weapons: []IndexedWeapon{
			{Name: "MX", Hits: 3, Kills: 2, HitDistanceCount: 2, HitDistanceTotal: 120, KillDistanceCount: 2, KillDistanceTotal: 300},
			{Name: "M4", Hits: 1, HitDistanceCount: 1, HitDistanceTotal: 30},
		},
		Assets: []StatisticsAsset{{Name: "Truck", ClassName: "C_Truck", Count: 2}},
	}
	secondStats := IndexedMissionStatistics{
		Weapons: []IndexedWeapon{
			{Name: "mx", Hits: 2, Kills: 1, HitDistanceCount: 1, HitDistanceTotal: 60, KillDistanceCount: 1, KillDistanceTotal: 100},
		},
		Assets: []StatisticsAsset{{Name: "truck", ClassName: "c_truck", Count: 1}, {Name: "Tank", ClassName: "B_Tank", Count: 1}},
	}
	require.NoError(t, repo.ReplaceOperationPlayers(ctx, first, "Maker", false, firstStats, []OperationPlayer{
		{UID: "76561190000000001", Name: "Alice", Role: "SL", Group: "Alpha", Kills: 2, TeamKills: 1,
			Combat: &PlayerCombat{Shots: intPointer(10), Hits: 3, TeamHits: 1}},
		{Name: "Bob", Role: "Medic", Group: "Bravo", Deaths: 1,
			Combat: &PlayerCombat{Hits: 1}},
	}))
	require.NoError(t, repo.ReplaceOperationPlayers(ctx, second, "Maker", false, secondStats, []OperationPlayer{
		{UID: "76561190000000001", Name: "Alice", Role: "SL", Group: "Alpha", Kills: 1, Deaths: 1,
			Medical: &PlayerMedical{Samples: 4, Incapacitations: 2}, Combat: &PlayerCombat{Shots: intPointer(5), Hits: 2, TeamHits: 2}},
	}))
	require.NoError(t, repo.ReplaceOperationPlayers(ctx, pending, "Ignored", false, IndexedMissionStatistics{}, []OperationPlayer{
		{Name: "Ignored", Role: "Ignored", Kills: 99, Combat: &PlayerCombat{Shots: intPointer(99), Hits: 99}},
	}))

	got, err := repo.ArchiveStatistics(ctx)
	require.NoError(t, err)
	assert.Equal(t, 2, got.Recordings)
	assert.Equal(t, 2, got.IndexedRecordings)
	assert.Equal(t, 2, got.Players)
	assert.Equal(t, 3, got.Appearances)
	assert.Equal(t, 2, got.CombatRecordings)
	assert.Equal(t, 2, got.ShotRecordings)
	assert.Equal(t, 15, got.Shots, "players without an observed shot count are omitted")
	assert.Equal(t, 6, got.Hits)
	assert.Equal(t, 3, got.Kills)
	assert.Equal(t, 2, got.Deaths)
	assert.Equal(t, 3, got.TeamHits)
	assert.Equal(t, 1, got.TeamKills)
	assert.Equal(t, 1, got.MedicalRecordings)
	assert.Equal(t, 2, got.Incapacitations)
	assert.Equal(t, 1200.0, got.DurationSeconds)
	assert.Equal(t, []StatisticsCount{{Name: "altis", Count: 2}}, got.Maps)
	assert.Equal(t, []StatisticsCount{{Name: "Maker", Count: 2}}, got.Authors)
	assert.Equal(t, []StatisticsCount{{Name: "2026-01", Count: 1}, {Name: "2026-02", Count: 1}}, got.Months)
	assert.Equal(t, []StatisticsCount{{Name: "SL", Count: 2}, {Name: "Medic", Count: 1}}, got.Roles)
	assert.Equal(t, []StatisticsCount{{Name: "Alpha", Count: 2}, {Name: "Bravo", Count: 1}}, got.Groups)
	assert.Equal(t, []StatisticsAsset{
		{Name: "Truck", ClassName: "C_Truck", Count: 3}, {Name: "Tank", ClassName: "B_Tank", Count: 1},
	}, got.Assets)
	require.Len(t, got.Weapons, 2)
	assert.Equal(t, StatisticsWeapon{Name: "MX", Hits: 5, Kills: 3, AverageHitDistance: floatPointer(60), AverageKillDistance: floatPointer(400.0 / 3)}, got.Weapons[0])
	assert.Equal(t, StatisticsWeapon{Name: "M4", Hits: 1, AverageHitDistance: floatPointer(30)}, got.Weapons[1])
}

func TestArchiveStatisticsEmptyRepositoryReturnsArrays(t *testing.T) {
	repo := newPlayersRepo(t)
	got, err := repo.ArchiveStatistics(t.Context())
	require.NoError(t, err)
	assert.Equal(t, &ArchiveStatistics{
		Maps: []StatisticsCount{}, Roles: []StatisticsCount{}, Groups: []StatisticsCount{},
		Authors: []StatisticsCount{}, Months: []StatisticsCount{}, Assets: []StatisticsAsset{}, Weapons: []StatisticsWeapon{},
	}, got)
}

func TestMissionStatisticsIncludesPlayersAndIndexedRollups(t *testing.T) {
	repo := newPlayersRepo(t)
	id := storePlayerOp(t, repo, "mission", "Mission", "Altis", "2026-02-01")
	require.NoError(t, repo.ReplaceOperationPlayers(t.Context(), id, "Builder", false, IndexedMissionStatistics{
		Weapons: []IndexedWeapon{{
			Name: "MX", Hits: 2, Kills: 1, TeamHits: 1, HitDistanceCount: 1, HitDistanceTotal: 120,
			Players: []IndexedWeaponPlayer{{Name: "Alice", Hits: 2, Kills: 1, TeamHits: 1}},
		}},
		Assets: []StatisticsAsset{{Name: "Truck", ClassName: "C_Truck", Count: 1}},
	}, []OperationPlayer{{UID: "76561190000000001", Name: "Alice", Side: "WEST", Role: "SL", Group: "Alpha", Kills: 1,
		Combat: &PlayerCombat{Shots: intPointer(3), Hits: 2}, Medical: &PlayerMedical{Samples: 5, Incapacitations: 1}}}))

	got, err := repo.MissionStatistics(t.Context(), id)
	require.NoError(t, err)
	assert.Equal(t, id, got.OperationID)
	assert.Equal(t, "Builder", got.Author)
	assert.Equal(t, "Mission", got.MissionName)
	assert.True(t, got.IndexReady)
	require.Len(t, got.Players, 1)
	assert.Equal(t, "Alice", got.Players[0].Name)
	assert.Equal(t, 3, *got.Players[0].Combat.Shots)
	assert.Equal(t, 5, got.Players[0].Medical.Samples)
	require.Len(t, got.Weapons, 1)
	assert.Equal(t, 120.0, *got.Weapons[0].AverageHitDistance)
	assert.Equal(t, 1, got.Weapons[0].TeamHits)
	assert.Equal(t, []IndexedWeaponPlayer{{Name: "Alice", Hits: 2, Kills: 1, TeamHits: 1}}, got.Weapons[0].Players)
	assert.Equal(t, []StatisticsAsset{{Name: "Truck", ClassName: "C_Truck", Count: 1}}, got.Assets)
}

func TestStatisticsShowsBackfillPending(t *testing.T) {
	repo := newPlayersRepo(t)
	ctx := t.Context()
	id := storePlayerOp(t, repo, "stale", "Stale", "Altis", "2026-02-01")
	mission, err := repo.MissionStatistics(ctx, id)
	require.NoError(t, err)
	assert.False(t, mission.IndexReady)
	archive, err := repo.ArchiveStatistics(ctx)
	require.NoError(t, err)
	assert.Equal(t, 1, archive.Recordings)
	assert.Zero(t, archive.IndexedRecordings)
}

func TestMissionStatisticsMissingOperation(t *testing.T) {
	repo := newPlayersRepo(t)
	got, err := repo.MissionStatistics(t.Context(), 444)
	assert.Nil(t, got)
	assert.ErrorIs(t, err, ErrNotFound)
}

func TestStatisticsRejectMalformedPersistedJSON(t *testing.T) {
	repo := newPlayersRepo(t)
	id := storePlayerOp(t, repo, "bad", "Bad", "Altis", "2026-01-01")
	mustExec(t, repo.db, "UPDATE operations SET statistics_json = '{' WHERE id = "+itoa(id))
	_, err := repo.MissionStatistics(t.Context(), id)
	assert.Error(t, err)
	_, err = repo.ArchiveStatistics(t.Context())
	assert.Error(t, err)

	// Combat JSON is part of the player index and malformed persisted data must
	// not quietly produce incomplete archive totals.
	mustExec(t, repo.db, "UPDATE operations SET statistics_json = '{}' WHERE id = "+itoa(id))
	require.NoError(t, repo.ReplaceOperationPlayers(t.Context(), id, "", false, IndexedMissionStatistics{}, []OperationPlayer{{Name: "Alice"}}))
	mustExec(t, repo.db, "UPDATE operation_players SET combat_json = '{' WHERE operation_id = "+itoa(id))
	_, err = repo.ArchiveStatistics(t.Context())
	assert.Error(t, err)
}

func floatPointer(value float64) *float64 { return &value }

func TestStatisticsDistanceAveragesAreWeightedBySampleCount(t *testing.T) {
	acc := map[string]*weaponAccumulator{}
	require.NoError(t, mergeIndexedStatistics(acc, map[string]*assetAccumulator{}, IndexedMissionStatistics{Weapons: []IndexedWeapon{
		{Name: "MX", HitDistanceCount: 3, HitDistanceTotal: 90},
		{Name: "MX", HitDistanceCount: 1, HitDistanceTotal: 100},
	}}))
	weapons := sortedStatisticsWeapons(acc)
	require.Len(t, weapons, 1)
	require.NotNil(t, weapons[0].AverageHitDistance)
	assert.Equal(t, 47.5, *weapons[0].AverageHitDistance)
}
