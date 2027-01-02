package server

import (
	"database/sql"
	"encoding/base64"
	"errors"
	"fmt"
	"math"
	"path/filepath"
	"strconv"
	"testing"

	"github.com/OCAP2/web/internal/storage"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// newPlayersRepo opens an empty repository in a temporary directory.
func newPlayersRepo(t *testing.T) *RepoOperation {
	t.Helper()
	repo, err := NewRepoOperation(filepath.Join(t.TempDir(), "players.db"))
	require.NoError(t, err)
	t.Cleanup(func() { _ = repo.Close() })
	return repo
}

// storePlayerOp stores a completed synthetic recording and returns its id.
func storePlayerOp(t *testing.T, repo *RepoOperation, filename, mission, world, date string) int64 {
	t.Helper()
	op := &Operation{
		WorldName: world, MissionName: mission, MissionDuration: 600, Filename: filename,
		Date: date, Tag: "coop", StorageFormat: "protobuf", ConversionStatus: ConversionStatusCompleted,
	}
	require.NoError(t, repo.Store(t.Context(), op))
	return op.ID
}

// mustExec runs SQL that sets up a test condition.
func mustExec(t *testing.T, db *sql.DB, query string) {
	t.Helper()
	_, err := db.Exec(query)
	require.NoError(t, err)
}

func TestPlayerProfileStats(t *testing.T) {
	repo := newPlayersRepo(t)
	ctx := t.Context()
	const uid = "76561190000000001"
	first := storePlayerOp(t, repo, "first", "First", "altis", "2026-01-01")
	second := storePlayerOp(t, repo, "second", "Second", "altis", "2026-02-01")
	third := storePlayerOp(t, repo, "third", "Third", "stratis", "2026-03-01")
	fourth := storePlayerOp(t, repo, "fourth", "Fourth", "altis", "2026-04-01")
	require.NoError(t, repo.ReplaceOperationPlayers(ctx, first, "A Shared Name", PlayerIndexOptions{}, IndexedMissionStatistics{}, []OperationPlayer{
		{UID: uid, Name: "Viper", OtherNames: []string{"Maker", "A Shared Name"}, Kills: 4, Medical: &PlayerMedical{Samples: 4, Incapacitations: 1}},
	}))
	require.NoError(t, repo.ReplaceOperationPlayers(ctx, second, "maker, other", PlayerIndexOptions{}, IndexedMissionStatistics{}, []OperationPlayer{{UID: uid, Name: "Viper", Deaths: 2}}))
	require.NoError(t, repo.ReplaceOperationPlayers(ctx, third, "  mAkEr ", PlayerIndexOptions{}, IndexedMissionStatistics{}, []OperationPlayer{{Name: "A Shared Name", Kills: 3}}))
	require.NoError(t, repo.ReplaceOperationPlayers(ctx, fourth, "viper", PlayerIndexOptions{}, IndexedMissionStatistics{}, nil))

	summary, err := repo.PlayersSummary(ctx)
	require.NoError(t, err)
	assert.Equal(t, &PlayersSummary{Players: 2, Recordings: 3, Participations: 3, Kills: 7, Deaths: 2}, summary)

	p, err := repo.GetPlayerProfile(ctx, uid, "")
	require.NoError(t, err)
	require.Len(t, p.Recordings, 2)
	assert.Nil(t, p.Recordings[0].Medical, "no snapshots are distinct from zero incapacitations")
	assert.Equal(t, &PlayerMedical{Samples: 4, Incapacitations: 1}, p.Recordings[1].Medical)
	assert.Equal(t, []PlayerAuthoredRecording{
		{OperationID: fourth, MissionName: "Fourth", WorldName: "altis", Date: "2026-04-01", Tag: "coop", Filename: "fourth", MissionDuration: 600},
		{OperationID: third, MissionName: "Third", WorldName: "stratis", Date: "2026-03-01", Tag: "coop", Filename: "third", MissionDuration: 600},
	}, p.AuthoredRecordings, "authors need not have played the mission, and shared or partial names give no credit")

	require.NoError(t, repo.ReplaceOperationPlayers(ctx, fourth, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, nil))
	p, err = repo.GetPlayerProfile(ctx, uid, "")
	require.NoError(t, err)
	require.Len(t, p.AuthoredRecordings, 1, "reindex removes previous credits")
}

func TestPlayerParticipationDoesNotImplyCombatCoverage(t *testing.T) {
	repo := newPlayersRepo(t)
	id := storePlayerOp(t, repo, "participation", "Participation only", "altis", "2026-03-01")
	lifetime := 600.0
	distance := 1250.0
	require.NoError(t, repo.ReplaceOperationPlayers(t.Context(), id, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, []OperationPlayer{{
		Name: "Walker",
		Participation: &PlayerParticipation{
			PlayTimeSeconds: &lifetime, DistanceTraveledMeters: &distance,
		},
	}}))

	profile, err := repo.GetPlayerProfile(t.Context(), "", "Walker")
	require.NoError(t, err)
	require.Len(t, profile.Recordings, 1)
	assert.Nil(t, profile.Recordings[0].Combat)
	assert.Equal(t, &PlayerParticipation{PlayTimeSeconds: &lifetime, DistanceTraveledMeters: &distance}, profile.Recordings[0].Participation)
	players, err := repo.SearchPlayers(t.Context(), "", 10)
	require.NoError(t, err)
	require.Len(t, players, 1)
	assert.Nil(t, players[0].Combat)
}

func TestPlayerKeys(t *testing.T) {
	assert.Equal(t, "nosey", NameKey("  NoSey\t"))
	assert.Equal(t, "", NameKey("   "))

	assert.Equal(t, "uid:76561190000000001", PlayerKey(" 76561190000000001 ", "Nosey"), "the Steam UID wins over the name")
	assert.Equal(t, "name:nosey", PlayerKey(" ", "  NoSey "), "without a UID the name identifies the player")
	assert.Equal(t, "", PlayerKey("", "  "))
	assert.NotEqual(t, PlayerKey("76561190000000001", ""), PlayerKey("", "76561190000000001"),
		"a name that looks like a UID is not that player")
}

func TestPlayerIndexSearchAndProfile(t *testing.T) {
	repo := newPlayersRepo(t)
	ctx := t.Context()

	first := storePlayerOp(t, repo, "first", "Op First", "altis", "2026-01-01")
	second := storePlayerOp(t, repo, "second", "Op Second", "stratis", "2026-02-01")
	third := storePlayerOp(t, repo, "third", "Op Third", "altis", "2026-03-01")

	require.NoError(t, repo.ReplaceOperationPlayers(ctx, first, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, []OperationPlayer{
		{Name: "nosey", Side: "WEST", Role: "Rifleman", Group: "Alpha 1-1", Kills: 2, Deaths: 1},
		{Name: "Under_Score", Side: "EAST", Kills: 1},
	}))
	require.NoError(t, repo.ReplaceOperationPlayers(ctx, second, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, []OperationPlayer{
		{Name: "Nosey", Side: "WEST", Kills: 3, VehicleKills: 1, TeamKills: 1, Deaths: 2},
		{Name: "UnderXScore", Side: "EAST"},
	}))
	require.NoError(t, repo.ReplaceOperationPlayers(ctx, third, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, []OperationPlayer{
		{Name: "NOSEY", Side: "", Role: "Zeus"},
	}))

	t.Run("empty query lists the most active players", func(t *testing.T) {
		players, err := repo.SearchPlayers(ctx, "", 10)
		require.NoError(t, err)
		require.Len(t, players, 3)
		assert.Equal(t, PlayerSummary{Name: "NOSEY", Missions: 3, Kills: 5, Deaths: 3, LastPlayed: "2026-03-01", TeamKills: 1, VehicleKills: 1}, players[0],
			"the name is spelled as in the latest recording")
		assert.Equal(t, "Under_Score", players[1].Name, "equal activity falls back to name order")
		assert.Equal(t, "UnderXScore", players[2].Name)
	})

	t.Run("query matches any case and LIKE wildcards literally", func(t *testing.T) {
		players, err := repo.SearchPlayers(ctx, "r_s", 10)
		require.NoError(t, err)
		require.Len(t, players, 1)
		assert.Equal(t, "Under_Score", players[0].Name)

		players, err = repo.SearchPlayers(ctx, " OSE ", 10)
		require.NoError(t, err)
		require.Len(t, players, 1)
		assert.Equal(t, 3, players[0].Missions)
	})

	t.Run("limit caps the result", func(t *testing.T) {
		players, err := repo.SearchPlayers(ctx, "", 1)
		require.NoError(t, err)
		assert.Len(t, players, 1)
	})

	t.Run("profile aggregates every recording newest first", func(t *testing.T) {
		profile, err := repo.GetPlayerProfile(ctx, "", " nOsEy ")
		require.NoError(t, err)
		assert.Equal(t, "NOSEY", profile.Name)
		assert.Empty(t, profile.UID)
		assert.Equal(t, []string{}, profile.Aliases, "the same name in another case is no alias")
		assert.Equal(t, 3, profile.Missions)
		assert.Equal(t, 5, profile.Kills)
		assert.Equal(t, 1, profile.VehicleKills)
		assert.Equal(t, 1, profile.TeamKills)
		assert.Equal(t, 3, profile.Deaths)
		assert.Equal(t, "2026-01-01", profile.FirstPlayed)
		assert.Equal(t, "2026-03-01", profile.LastPlayed)
		assert.Equal(t, map[string]int{"WEST": 2}, profile.Sides, "a recording without a side is not counted")
		require.Len(t, profile.Recordings, 3)
		assert.Equal(t, third, profile.Recordings[0].OperationID)
		assert.Equal(t, "Op First", profile.Recordings[2].MissionName)
		assert.Equal(t, "altis", profile.Recordings[2].WorldName)
		assert.Equal(t, "first", profile.Recordings[2].Filename)
		assert.Equal(t, "coop", profile.Recordings[2].Tag)
		assert.InDelta(t, 600, profile.Recordings[2].MissionDuration, 0)
		assert.Equal(t, "Rifleman", profile.Recordings[2].Role)
		assert.Equal(t, "Alpha 1-1", profile.Recordings[2].Group)
	})

	t.Run("unknown player is not found", func(t *testing.T) {
		_, err := repo.GetPlayerProfile(ctx, "", "nobody")
		assert.ErrorIs(t, err, ErrNotFound)
	})

	t.Run("replacing drops the old rows", func(t *testing.T) {
		// A newer revision can measure less than an older one.
		mustExec(t, repo.db, `UPDATE operations SET player_index_revision = 1 WHERE id = `+itoa(third))
		require.NoError(t, repo.ReplaceOperationPlayers(ctx, third, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, nil))
		profile, err := repo.GetPlayerProfile(ctx, "", "nosey")
		require.NoError(t, err)
		assert.Equal(t, 2, profile.Missions)
	})

	t.Run("recording filter finds a player's recordings", func(t *testing.T) {
		ops, err := repo.Select(ctx, Filter{Player: "NOSEY"})
		require.NoError(t, err)
		require.Len(t, ops, 2)
		assert.Equal(t, first, ops[0].ID)
		assert.Equal(t, second, ops[1].ID)
	})

	t.Run("deleting a recording drops its players", func(t *testing.T) {
		require.NoError(t, repo.Delete(ctx, first))
		var n int
		require.NoError(t, repo.db.QueryRow(`SELECT COUNT(*) FROM operation_players WHERE operation_id = ?`, first).Scan(&n))
		assert.Zero(t, n)
	})

	t.Run("replacing a recording by filename drops its players", func(t *testing.T) {
		replacement := &Operation{WorldName: "stratis", MissionName: "Op Second again", Filename: "second", Date: "2026-02-02"}
		require.NoError(t, repo.StoreReplacingByFilename(ctx, replacement))
		var n int
		require.NoError(t, repo.db.QueryRow(`SELECT COUNT(*) FROM operation_players WHERE operation_id = ?`, second).Scan(&n))
		assert.Zero(t, n)
	})
}

// A player with a Steam UID is one player under every name they used; a player
// recorded without one is their name, apart from any UID player of that name.
func TestPlayerIndexBySteamUID(t *testing.T) {
	repo := newPlayersRepo(t)
	ctx := t.Context()
	const nosey, raven = "76561190000000001", "76561190000000002"

	first := storePlayerOp(t, repo, "first", "Op First", "altis", "2026-01-01")
	second := storePlayerOp(t, repo, "second", "Op Second", "stratis", "2026-02-01")
	third := storePlayerOp(t, repo, "third", "Op Third", "altis", "2026-03-01")
	require.NoError(t, repo.ReplaceOperationPlayers(ctx, first, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, []OperationPlayer{
		{UID: nosey, Name: "Nosey", Side: "WEST", Kills: 1},
		{Name: "Nosey", Side: "EAST", Kills: 5},
		{UID: " " + raven + " ", Name: "Raven", Side: "EAST"},
	}))
	require.NoError(t, repo.ReplaceOperationPlayers(ctx, second, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, []OperationPlayer{
		{UID: nosey, Name: "Ghost", Side: "WEST", Kills: 2, Deaths: 1},
		{UID: raven, Name: "Raven", Side: "EAST"},
	}))
	require.NoError(t, repo.ReplaceOperationPlayers(ctx, third, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, []OperationPlayer{
		{UID: nosey, Name: "N0sey", Side: "WEST"},
		{UID: raven, Name: "RAVEN", Side: "EAST"},
	}))

	t.Run("search by any name used counts every recording", func(t *testing.T) {
		players, err := repo.SearchPlayers(ctx, "nosey", 10)
		require.NoError(t, err)
		require.Len(t, players, 2)
		assert.Equal(t, PlayerSummary{UID: nosey, Name: "N0sey", Missions: 3, Kills: 3, Deaths: 1, LastPlayed: "2026-03-01"}, players[0],
			"the UID player is listed under their latest name")
		assert.Equal(t, PlayerSummary{Name: "Nosey", Missions: 1, Kills: 5, LastPlayed: "2026-01-01"}, players[1],
			"the player recorded without a UID stays apart")

		players, err = repo.SearchPlayers(ctx, "GHOST", 10)
		require.NoError(t, err)
		require.Len(t, players, 1)
		assert.Equal(t, nosey, players[0].UID)
		assert.Equal(t, 3, players[0].Missions)
	})

	t.Run("search by the exact Steam UID", func(t *testing.T) {
		players, err := repo.SearchPlayers(ctx, " "+raven+" ", 10)
		require.NoError(t, err)
		require.Len(t, players, 1)
		assert.Equal(t, PlayerSummary{UID: raven, Name: "RAVEN", Missions: 3, LastPlayed: "2026-03-01"}, players[0])

		players, err = repo.SearchPlayers(ctx, "7656119", 10)
		require.NoError(t, err)
		assert.Empty(t, players, "part of a UID matches nothing")
	})

	t.Run("profile by Steam UID lists the other names newest first", func(t *testing.T) {
		profile, err := repo.GetPlayerProfile(ctx, nosey, "ignored with a uid")
		require.NoError(t, err)
		assert.Equal(t, nosey, profile.UID)
		assert.Equal(t, "N0sey", profile.Name)
		assert.Equal(t, []string{"Ghost", "Nosey"}, profile.Aliases)
		assert.Equal(t, 3, profile.Missions)
		assert.Equal(t, map[string]int{"WEST": 3}, profile.Sides)
		require.Len(t, profile.Recordings, 3)
		assert.Equal(t, third, profile.Recordings[0].OperationID)
		assert.Equal(t, "Nosey", profile.Recordings[2].Name, "each recording keeps the name used in it")

		profile, err = repo.GetPlayerProfile(ctx, raven, "")
		require.NoError(t, err)
		assert.Equal(t, "RAVEN", profile.Name)
		assert.Equal(t, []string{}, profile.Aliases, "a name in another case is no alias")
	})

	t.Run("profile by name finds only the player without a UID", func(t *testing.T) {
		profile, err := repo.GetPlayerProfile(ctx, "", "NOSEY")
		require.NoError(t, err)
		assert.Empty(t, profile.UID)
		assert.Equal(t, 1, profile.Missions)
		assert.Equal(t, 5, profile.Kills)

		_, err = repo.GetPlayerProfile(ctx, "", "N0sey")
		assert.ErrorIs(t, err, ErrNotFound, "a UID player is not found by name")
	})

	t.Run("recording filters by UID and by name", func(t *testing.T) {
		ids := func(f Filter) []int64 {
			t.Helper()
			ops, err := repo.Select(ctx, f)
			require.NoError(t, err)
			out := []int64{}
			for _, op := range ops {
				out = append(out, op.ID)
			}
			return out
		}
		assert.Equal(t, []int64{first, second, third}, ids(Filter{PlayerUID: nosey}))
		assert.Equal(t, []int64{first}, ids(Filter{Player: "nosey"}), "a name filter matches every player of that name")
		assert.Equal(t, []int64{second}, ids(Filter{Player: "ghost", PlayerUID: nosey}))
		assert.Empty(t, ids(Filter{PlayerUID: "76561190000000009"}))
	})
}

// A player with a Steam UID can use several names in one recording. Each is
// searchable and listed, and the recording still counts once.
func TestPlayerIndexKeepsEveryNameOfARecording(t *testing.T) {
	repo := newPlayersRepo(t)
	ctx := t.Context()
	const uid = "76561190000000001"
	first := storePlayerOp(t, repo, "first", "Op First", "altis", "2026-01-01")
	second := storePlayerOp(t, repo, "second", "Op Second", "altis", "2026-02-01")
	require.NoError(t, repo.ReplaceOperationPlayers(ctx, first, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, []OperationPlayer{
		{UID: uid, Name: "Nosey", OtherNames: []string{"Raven", "GHOST", "raven"}, Kills: 2},
	}))
	require.NoError(t, repo.ReplaceOperationPlayers(ctx, second, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, []OperationPlayer{{UID: uid, Name: "Ghost", Kills: 1}}))

	players, err := repo.SearchPlayers(ctx, "raven", 10)
	require.NoError(t, err)
	require.Len(t, players, 1)
	assert.Equal(t, PlayerSummary{UID: uid, Name: "Ghost", Missions: 2, Kills: 3, LastPlayed: "2026-02-01"}, players[0],
		"a second name finds the player, and no recording counts twice")

	profile, err := repo.GetPlayerProfile(ctx, uid, "")
	require.NoError(t, err)
	assert.Equal(t, "Ghost", profile.Name)
	assert.Equal(t, []string{"Nosey", "Raven"}, profile.Aliases, "each other name once, in any case, newest first")
	assert.Empty(t, profile.Recordings[0].OtherNames)
	assert.Equal(t, []string{"Raven", "GHOST", "raven"}, profile.Recordings[1].OtherNames)

	ops, err := repo.Select(ctx, Filter{Player: "RAVEN"})
	require.NoError(t, err)
	require.Len(t, ops, 1)
	assert.Equal(t, first, ops[0].ID)
}

// Recordings of the same date, as streamed ones with a calendar date are, are
// ordered by id: search and the profile both name the player as in the later.
func TestPlayerSearchAndProfileAgreeOnSameDayRecordings(t *testing.T) {
	// Indexed in either order, so the order rows are stored in cannot decide.
	for name, olderFirst := range map[string]bool{"older indexed first": true, "newer indexed first": false} {
		t.Run(name, func(t *testing.T) {
			repo := newPlayersRepo(t)
			ctx := t.Context()
			const uid = "76561190000000001"
			older := storePlayerOp(t, repo, "older", "Older", "altis", "2026-03-01")
			newer := storePlayerOp(t, repo, "newer", "Newer", "altis", "2026-03-01")
			index := []func(){
				func() {
					require.NoError(t, repo.ReplaceOperationPlayers(ctx, older, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, []OperationPlayer{{UID: uid, Name: "Old"}}))
				},
				func() {
					require.NoError(t, repo.ReplaceOperationPlayers(ctx, newer, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, []OperationPlayer{{UID: uid, Name: "New"}}))
				},
			}
			if !olderFirst {
				index[0], index[1] = index[1], index[0]
			}
			index[0]()
			index[1]()

			found, err := repo.SearchPlayers(ctx, "", 10)
			require.NoError(t, err)
			require.Len(t, found, 1)
			profile, err := repo.GetPlayerProfile(ctx, uid, "")
			require.NoError(t, err)
			assert.Equal(t, "New", found[0].Name)
			assert.Equal(t, profile.Name, found[0].Name)
			assert.Equal(t, profile.LastPlayed, found[0].LastPlayed)
			assert.Equal(t, []string{"Old"}, profile.Aliases)
		})
	}
}

// A job that read a recording before it was deleted or replaced finishes
// after: its players must not become searchable under a recording that is
// gone, and the replacement keeps only its own.
func TestStalePlayerIndexJobWritesNothing(t *testing.T) {
	ctx := t.Context()
	stale := []OperationPlayer{{UID: "76561190000000001", Name: "Nosey", OtherNames: []string{"Raven"}}}

	t.Run("after deletion", func(t *testing.T) {
		repo := newPlayersRepo(t)
		survivor := storePlayerOp(t, repo, "survivor", "Survivor", "altis", "2026-01-01")
		require.NoError(t, repo.ReplaceOperationPlayers(ctx, survivor, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, []OperationPlayer{{UID: "76561190000000001", Name: "Nosey"}}))
		deleted := storePlayerOp(t, repo, "deleted", "Deleted", "altis", "2026-01-02")
		require.NoError(t, repo.Delete(ctx, deleted))

		assert.ErrorIs(t, repo.ReplaceOperationPlayers(ctx, deleted, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, stale), ErrNotFound)
		found, err := repo.SearchPlayers(ctx, "raven", 10)
		require.NoError(t, err)
		assert.Empty(t, found, "a name from the deleted recording finds no one")
		var n int
		require.NoError(t, repo.db.QueryRow(`SELECT COUNT(*) FROM operation_player_names WHERE operation_id = ?`, deleted).Scan(&n))
		assert.Zero(t, n)
	})

	t.Run("after replacement", func(t *testing.T) {
		repo := newPlayersRepo(t)
		old := storePlayerOp(t, repo, "replaced", "Replaced", "altis", "2026-01-01")
		replacement := &Operation{WorldName: "altis", MissionName: "Replacement", Filename: "replaced", Date: "2026-01-02"}
		require.NoError(t, repo.StoreReplacingByFilename(ctx, replacement))
		require.NotEqual(t, old, replacement.ID)
		require.NoError(t, repo.ReplaceOperationPlayers(ctx, replacement.ID, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, []OperationPlayer{{UID: "76561190000000002", Name: "Ghost"}}))

		assert.ErrorIs(t, repo.ReplaceOperationPlayers(ctx, old, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, stale), ErrNotFound)
		found, err := repo.SearchPlayers(ctx, "", 10)
		require.NoError(t, err)
		require.Len(t, found, 1)
		assert.Equal(t, "Ghost", found[0].Name, "only the replacement's players are indexed")
	})
}

// A recording is deleted together with its player index and marker blacklist,
// or not at all.
func TestDeleteRemovesTheRecordingAndItsIndexTogether(t *testing.T) {
	ctx := t.Context()
	nosey := []OperationPlayer{{UID: "76561190000000001", Name: "Nosey", OtherNames: []string{"Raven"}}}
	count := func(t *testing.T, repo *RepoOperation, table string, id int64) int {
		t.Helper()
		var n int
		require.NoError(t, repo.db.QueryRow(`SELECT COUNT(*) FROM `+table+` WHERE operation_id = ?`, id).Scan(&n))
		return n
	}

	t.Run("a recording that cannot be deleted keeps its index", func(t *testing.T) {
		repo := newPlayersRepo(t)
		id := storePlayerOp(t, repo, "kept", "Kept", "altis", "2026-01-01")
		require.NoError(t, repo.ReplaceOperationPlayers(ctx, id, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, nosey))
		mustExec(t, repo.db, `INSERT INTO marker_blacklist (operation_id, player_entity_id) VALUES (`+itoa(id)+`, 7)`)
		mustExec(t, repo.db, `CREATE TRIGGER fail BEFORE DELETE ON operations BEGIN SELECT RAISE(ABORT, 'recording delete failed'); END`)

		assert.ErrorContains(t, repo.Delete(ctx, id), "recording delete failed")
		found, err := repo.SearchPlayers(ctx, "raven", 10)
		require.NoError(t, err)
		require.Len(t, found, 1, "the player is still found by a name from the recording")
		profile, err := repo.GetPlayerProfile(ctx, "76561190000000001", "")
		require.NoError(t, err)
		assert.Equal(t, 1, profile.Missions)
		var revision int
		require.NoError(t, repo.db.QueryRow(`SELECT player_index_revision FROM operations WHERE id = ?`, id).Scan(&revision))
		assert.Equal(t, CurrentPlayerIndexRevision, revision, "and the recording is still marked indexed")
		assert.Equal(t, 1, count(t, repo, "marker_blacklist", id))
	})

	t.Run("an index job cannot write while the recording is deleted", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "players.db")
		repo, err := NewRepoOperation(path)
		require.NoError(t, err)
		t.Cleanup(func() { _ = repo.Close() })
		// The job's own connection gives up at once where the database is
		// held for writing, instead of waiting for the delete to commit.
		job, err := NewRepoOperation(path + "?_busy_timeout=0")
		require.NoError(t, err)
		t.Cleanup(func() { _ = job.Close() })

		survivor := storePlayerOp(t, repo, "survivor", "Survivor", "altis", "2026-01-01")
		require.NoError(t, repo.ReplaceOperationPlayers(ctx, survivor, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, []OperationPlayer{{UID: "76561190000000001", Name: "Nosey"}}))
		deleted := storePlayerOp(t, repo, "deleted", "Deleted", "altis", "2026-01-02")
		require.NoError(t, repo.ReplaceOperationPlayers(ctx, deleted, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, nosey))
		mustExec(t, repo.db, `INSERT INTO marker_blacklist (operation_id, player_entity_id) VALUES (`+itoa(deleted)+`, 7)`)

		// A job that read the recording before it was deleted writes its
		// players once the index is gone, and before the row is.
		var during error
		t.Cleanup(func() { repoTestHooks.afterIndexDeleted = nil })
		repoTestHooks.afterIndexDeleted = func() {
			during = job.ReplaceOperationPlayers(ctx, deleted, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, nosey)
		}
		require.NoError(t, repo.Delete(ctx, deleted))
		assert.ErrorContains(t, during, "database is locked", "the job cannot write while the recording is deleted")
		assert.ErrorIs(t, job.ReplaceOperationPlayers(ctx, deleted, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, nosey), ErrNotFound, "nor after")

		found, err := repo.SearchPlayers(ctx, "raven", 10)
		require.NoError(t, err)
		assert.Empty(t, found, "a name from the deleted recording finds no one")
		for _, table := range []string{"operation_players", "operation_player_names", "marker_blacklist"} {
			assert.Zero(t, count(t, repo, table, deleted), table)
		}
		profile, err := repo.GetPlayerProfile(ctx, "76561190000000001", "")
		require.NoError(t, err)
		assert.Equal(t, 1, profile.Missions, "the player keeps the recording that is left")
	})

	t.Run("a failure to begin removes nothing", func(t *testing.T) {
		repo := newPlayersRepo(t)
		id := storePlayerOp(t, repo, "kept", "Kept", "altis", "2026-01-01")
		orig := dbBegin
		t.Cleanup(func() { dbBegin = orig })
		dbBegin = func(*sql.DB) (*sql.Tx, error) { return nil, errors.New("begin failed") }
		assert.ErrorContains(t, repo.Delete(ctx, id), "begin failed")
		dbBegin = orig
		_, err := repo.GetByID(ctx, itoa(id))
		assert.NoError(t, err)
	})

	t.Run("a blacklist that cannot be cleared keeps the recording", func(t *testing.T) {
		repo := newPlayersRepo(t)
		id := storePlayerOp(t, repo, "kept", "Kept", "altis", "2026-01-01")
		mustExec(t, repo.db, `INSERT INTO marker_blacklist (operation_id, player_entity_id) VALUES (`+itoa(id)+`, 7)`)
		mustExec(t, repo.db, `CREATE TRIGGER fail BEFORE DELETE ON marker_blacklist BEGIN SELECT RAISE(ABORT, 'blacklist delete failed'); END`)
		assert.ErrorContains(t, repo.Delete(ctx, id), "blacklist delete failed")
		_, err := repo.GetByID(ctx, itoa(id))
		assert.NoError(t, err)
	})
}

// The recording search matches in any case in every script, as the list did
// when it filtered in the browser, before counting and paging.
func TestRecordingSearchFoldsEveryScript(t *testing.T) {
	repo := newPlayersRepo(t)
	ctx := t.Context()
	storePlayerOp(t, repo, "evac", "Évacuation de Kavala", "altis", "2026-01-01")
	storePlayerOp(t, repo, "op", "ОПЕРАЦИЯ Гроза", "chernarus", "2026-01-02")
	storePlayerOp(t, repo, "plain", "Plain", "stratis", "2026-01-03")
	for query, want := range map[string]string{
		"évac":       "evac",
		"ÉVACUATION": "evac",
		"операция":   "op",
		"гроза":      "op",
		"CHERNARUS":  "op",
		"100%":       "",
		"_":          "",
	} {
		filter := Filter{Query: query, Limit: 10}
		ops, err := repo.Select(ctx, filter)
		require.NoError(t, err)
		count, err := repo.Count(ctx, filter)
		require.NoError(t, err)
		if want == "" {
			assert.Empty(t, ops, query)
			assert.Zero(t, count, query)
			continue
		}
		require.Len(t, ops, 1, query)
		assert.Equal(t, want, ops[0].Filename, query)
		assert.Equal(t, 1, count, query)
	}
}

// pageThrough reads every page of filter, Limit at a time, by cursor, calling
// between before each page after the first.
func pageThrough(t *testing.T, repo *RepoOperation, filter Filter, between func(page int)) []string {
	t.Helper()
	var names []string
	for page := 0; ; page++ {
		if page > 0 && between != nil {
			between(page)
		}
		ops, err := repo.Select(t.Context(), filter)
		require.NoError(t, err)
		for _, op := range ops {
			names = append(names, op.Filename)
		}
		if filter.After = filter.NextCursor(ops); filter.After == "" {
			return names
		}
		require.Less(t, page, 50, "paging ends")
	}
}

// Pages continue behind the last recording of the one before, by its place in
// the order, not by a count: a recording added or deleted between two pages
// neither repeats one nor skips one.
func TestRecordingPagesSurviveChangesBetweenThem(t *testing.T) {
	ctx := t.Context()
	store := func(t *testing.T, repo *RepoOperation, filename, date string) int64 {
		t.Helper()
		op := &Operation{WorldName: "altis", MissionName: filename, Filename: filename, Date: date}
		require.NoError(t, repo.Store(ctx, op))
		return op.ID
	}
	seed := func(t *testing.T) (*RepoOperation, map[string]int64) {
		repo := newPlayersRepo(t)
		ids := map[string]int64{}
		for i, name := range []string{"r1", "r2", "r3", "r4"} {
			ids[name] = store(t, repo, name, fmt.Sprintf("2026-01-0%d", i+1))
		}
		return repo, ids
	}
	newestFirst := Filter{Sort: "date", Dir: "desc", Limit: 2}

	t.Run("an insertion before the cursor repeats nothing", func(t *testing.T) {
		repo, _ := seed(t)
		got := pageThrough(t, repo, newestFirst, func(page int) {
			store(t, repo, fmt.Sprintf("new%d", page), "2026-01-05")
		})
		assert.Equal(t, []string{"r4", "r3", "r2", "r1"}, got)
	})

	t.Run("a deletion before the cursor skips nothing", func(t *testing.T) {
		repo, ids := seed(t)
		got := pageThrough(t, repo, newestFirst, func(page int) {
			if page == 1 {
				require.NoError(t, repo.Delete(ctx, ids["r4"]))
			}
		})
		assert.Equal(t, []string{"r4", "r3", "r2", "r1"}, got)
	})

	t.Run("the recording the cursor names may be gone", func(t *testing.T) {
		repo, ids := seed(t)
		got := pageThrough(t, repo, newestFirst, func(page int) {
			if page == 1 {
				require.NoError(t, repo.Delete(ctx, ids["r3"]))
			}
		})
		assert.Equal(t, []string{"r4", "r3", "r2", "r1"}, got)
	})
}

// Every order pages through to exactly the unpaged list, ties and all: equal
// names in another case, equal durations, equal dates and a date julianday
// cannot read.
func TestRecordingPagesMatchTheUnpagedListInEveryOrder(t *testing.T) {
	repo := newPlayersRepo(t)
	for i, op := range []*Operation{
		{MissionName: "alpha", MissionDuration: 60, Date: "2026-01-02"},
		{MissionName: "Alpha", MissionDuration: 30, Date: "2026-01-02"},
		{MissionName: "BETA", MissionDuration: 60, Date: "2026-01-01T23:00:00-02:00"},
		{MissionName: "beta", MissionDuration: 90.5, Date: "2026-13-01"},
		{MissionName: "Évac", MissionDuration: 30, Date: "2026-01-03"},
		{MissionName: "gamma", MissionDuration: 0, Date: "2026-99-99"},
	} {
		op.WorldName, op.Filename = "altis", fmt.Sprintf("op%d", i+1)
		require.NoError(t, repo.Store(t.Context(), op))
	}
	for _, sort := range []string{"", "date", "name", "duration"} {
		for _, dir := range []string{"asc", "desc"} {
			filter := Filter{Sort: sort, Dir: dir}
			ops, err := repo.Select(t.Context(), filter)
			require.NoError(t, err)
			var want []string
			for _, op := range ops {
				want = append(want, op.Filename)
			}
			require.Len(t, want, 6)
			for _, limit := range []int{1, 2, 4} {
				filter.Limit = limit
				assert.Equal(t, want, pageThrough(t, repo, filter, nil), "sort %q %s by %d", sort, dir, limit)
			}
		}
	}
}

func TestPageCursors(t *testing.T) {
	ops := []Operation{{ID: 7, Date: "2026-01-01", MissionName: "Op", MissionDuration: 1.5}}
	assert.Empty(t, Filter{}.NextCursor(ops), "an unpaged list has no next page")
	assert.Empty(t, Filter{Limit: 2}.NextCursor(ops), "nor does a page short of its limit")

	for sort, value := range map[string]any{"": nil, "date": "2026-01-01", "name": "Op", "duration": 1.5} {
		cursor, err := decodeCursor(Filter{Sort: sort, Limit: 1}.NextCursor(ops))
		require.NoError(t, err)
		assert.Equal(t, pageCursor{Value: value, ID: 7}, cursor, sort)
	}

	for _, bad := range []string{"%%%", base64.RawURLEncoding.EncodeToString([]byte("not json"))} {
		_, err := decodeCursor(bad)
		assert.ErrorIs(t, err, ErrInvalidCursor)
		_, err = newPlayersRepo(t).Select(t.Context(), Filter{After: bad})
		assert.ErrorIs(t, err, ErrInvalidCursor)
	}
}

func TestOperationPlayerAddName(t *testing.T) {
	p := OperationPlayer{Name: "Nosey"}
	for _, name := range []string{"nosey", " Raven ", "RAVEN", "  ", "Ghost"} {
		p.AddName(name)
	}
	assert.Equal(t, []string{"Raven", "Ghost"}, p.OtherNames)
}

// Recordings sort by the instant their date names. An RFC3339 date sorts by
// its time and offset, not as text, and a plain date counts as midnight UTC.
func TestRecordingsSortByInstant(t *testing.T) {
	repo := newPlayersRepo(t)
	ctx := t.Context()
	for _, op := range []*Operation{
		{WorldName: "altis", MissionName: "Late on the first", Filename: "late", Date: "2026-01-01T23:30:00Z"},
		{WorldName: "altis", MissionName: "Early on the second", Filename: "early", Date: "2026-01-02T00:30:00+02:00"},
		{WorldName: "altis", MissionName: "Second", Filename: "second", Date: "2026-01-02"},
	} {
		require.NoError(t, repo.Store(ctx, op))
	}
	page := func(f Filter) []string {
		t.Helper()
		ops, err := repo.Select(ctx, f)
		require.NoError(t, err)
		var names []string
		for _, op := range ops {
			names = append(names, op.Filename)
		}
		return names
	}
	assert.Equal(t, []string{"second", "late", "early"}, page(Filter{Sort: "date", Dir: "desc"}))
	assert.Equal(t, []string{"late"}, page(Filter{Sort: "date", Dir: "desc", Limit: 1, Offset: 1}),
		"23:30Z on the first is newer than 00:30+02:00 on the second")
	assert.Equal(t, []string{"early", "late", "second"}, page(Filter{Sort: "date", Dir: "asc"}))

	ids := map[string]int64{}
	ops, err := repo.Select(ctx, Filter{})
	require.NoError(t, err)
	for _, op := range ops {
		ids[op.Filename] = op.ID
	}
	for _, filename := range []string{"late", "early"} {
		require.NoError(t, repo.ReplaceOperationPlayers(ctx, ids[filename], "", PlayerIndexOptions{}, IndexedMissionStatistics{}, []OperationPlayer{{UID: "76561190000000001", Name: filename}}))
	}
	profile, err := repo.GetPlayerProfile(ctx, "76561190000000001", "")
	require.NoError(t, err)
	assert.Equal(t, "late", profile.Name, "the profile is named as in the latest recording by time")
	assert.Equal(t, "2026-01-02T00:30:00+02:00", profile.FirstPlayed)
	found, err := repo.SearchPlayers(ctx, "", 10)
	require.NoError(t, err)
	assert.Equal(t, "late", found[0].Name)
	assert.Equal(t, "2026-01-01T23:30:00Z", found[0].LastPlayed)
}

// A world name saved in mixed case is lowercased, so the world the summary
// offers selects its recordings.
func TestWorldNamesAreStoredLowercase(t *testing.T) {
	repo := newPlayersRepo(t)
	ctx := t.Context()
	op := &Operation{WorldName: "altis", MissionName: "Streamed", Filename: "streamed", Date: "2026-01-01"}
	require.NoError(t, repo.Store(ctx, op))
	op.WorldName = "Altis"
	require.NoError(t, repo.Update(ctx, op))

	summary, err := repo.Summary(ctx)
	require.NoError(t, err)
	assert.Equal(t, []string{"altis"}, summary.Worlds)
	ops, err := repo.Select(ctx, Filter{Worlds: []string{"Altis"}})
	require.NoError(t, err)
	assert.Len(t, ops, 1)
}

func TestMigrationV18LowercasesWorldNames(t *testing.T) {
	path := filepath.Join(t.TempDir(), "operations.db")
	repo, err := NewRepoOperation(path)
	require.NoError(t, err)
	mustExec(t, repo.db, `INSERT INTO operations (world_name, mission_name, mission_duration, filename, date, tag)
		VALUES ('Stratis', 'Saved mixed case', 0, 'mixed', '2026-01-01', '')`)
	mustExec(t, repo.db, `DELETE FROM version WHERE db >= 18`)
	require.NoError(t, repo.Close())

	repo, err = NewRepoOperation(path)
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, repo.Close()) })
	ops, err := repo.Select(t.Context(), Filter{Worlds: []string{"stratis"}})
	require.NoError(t, err)
	require.Len(t, ops, 1)
	assert.Equal(t, "stratis", ops[0].WorldName)
}

func TestTagExactMatchesOneTag(t *testing.T) {
	repo := newPlayersRepo(t)
	ctx := t.Context()
	for _, tag := range []string{"COOP", "COOP-training", "coop"} {
		require.NoError(t, repo.Store(ctx, &Operation{WorldName: "altis", MissionName: tag, Filename: tag, Date: "2026-01-01", Tag: tag}))
	}
	tags := func(f Filter) []string {
		t.Helper()
		ops, err := repo.Select(ctx, f)
		require.NoError(t, err)
		var out []string
		for _, op := range ops {
			out = append(out, op.Tag)
		}
		return out
	}
	assert.Equal(t, []string{"COOP"}, tags(Filter{TagExact: "COOP"}))
	assert.Equal(t, []string{"COOP", "COOP-training", "coop"}, tags(Filter{Tag: "COOP"}), "tag keeps its contains semantics")
}

func TestSelectPlayerIndexBackfill(t *testing.T) {
	repo := newPlayersRepo(t)
	ctx := t.Context()

	indexed := storePlayerOp(t, repo, "indexed", "Indexed", "altis", "2026-01-01")
	unindexed := storePlayerOp(t, repo, "unindexed", "Unindexed", "altis", "2026-01-02")
	stale := storePlayerOp(t, repo, "stale", "Stale", "altis", "2026-01-03")
	converting := &Operation{WorldName: "altis", MissionName: "Converting", Filename: "converting", Date: "2026-01-04", ConversionStatus: ConversionStatusConverting}
	require.NoError(t, repo.Store(ctx, converting))

	require.NoError(t, repo.ReplaceOperationPlayers(ctx, indexed, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, nil))
	require.NoError(t, repo.ReplaceOperationPlayers(ctx, stale, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, nil))
	mustExec(t, repo.db, `UPDATE operations SET player_index_revision = 0 WHERE filename = 'stale'`)

	ops, err := repo.SelectPlayerIndexBackfill(ctx)
	require.NoError(t, err)
	require.Len(t, ops, 2)
	assert.Equal(t, unindexed, ops[0].ID)
	assert.Equal(t, stale, ops[1].ID)

	require.NoError(t, repo.Close())
	_, err = repo.SelectPlayerIndexBackfill(ctx)
	assert.Error(t, err)
}

func TestReplaceOperationPlayersErrors(t *testing.T) {
	players := []OperationPlayer{{Name: "Nosey"}}

	t.Run("begin", func(t *testing.T) {
		repo := newPlayersRepo(t)
		orig := dbBegin
		t.Cleanup(func() { dbBegin = orig })
		dbBegin = func(*sql.DB) (*sql.Tx, error) { return nil, errors.New("begin failed") }
		assert.ErrorContains(t, repo.ReplaceOperationPlayers(t.Context(), 1, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, players), "begin failed")
	})

	t.Run("guarded replacement of missing operation", func(t *testing.T) {
		repo := newPlayersRepo(t)
		assert.ErrorIs(t, repo.ReplaceOperationPlayers(t.Context(), 1, "", PlayerIndexOptions{PreserveAttribution: true}, IndexedMissionStatistics{}, players), ErrNotFound)
		assert.ErrorIs(t, repo.MarkPlayerIndexIncomplete(t.Context(), 1), ErrNotFound)
	})

	t.Run("attribution check rolls back revision on error", func(t *testing.T) {
		repo := newPlayersRepo(t)
		ctx := t.Context()
		id := storePlayerOp(t, repo, "op", "Op", "altis", "2026-01-01")
		require.NoError(t, repo.ReplaceOperationPlayers(ctx, id, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, players))
		mustExec(t, repo.db, `ALTER TABLE operation_players RENAME TO unavailable_players`)
		assert.ErrorContains(t, repo.ReplaceOperationPlayers(ctx, id, "", PlayerIndexOptions{PreserveAttribution: true}, IndexedMissionStatistics{}, players), "no such table: operation_players")
		var revision int
		require.NoError(t, repo.db.QueryRowContext(ctx, `SELECT player_index_revision FROM operations WHERE id = ?`, id).Scan(&revision))
		assert.Equal(t, CurrentPlayerIndexRevision, revision)
	})

	t.Run("count check rolls back revision on error", func(t *testing.T) {
		repo := newPlayersRepo(t)
		ctx := t.Context()
		id := storePlayerOp(t, repo, "op", "Op", "altis", "2026-01-01")
		require.NoError(t, repo.ReplaceOperationPlayers(ctx, id, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, players))
		mustExec(t, repo.db, `ALTER TABLE operation_players DROP COLUMN combat_json`)
		assert.ErrorContains(t, repo.ReplaceOperationPlayers(ctx, id, "", PlayerIndexOptions{PreserveAttribution: true}, IndexedMissionStatistics{}, players), "no such column: combat_json")
	})

	t.Run("unreadable verified measure keeps the player rows", func(t *testing.T) {
		repo := newPlayersRepo(t)
		ctx := t.Context()
		id := storePlayerOp(t, repo, "op", "Op", "altis", "2026-01-01")
		require.NoError(t, repo.ReplaceOperationPlayers(ctx, id, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, players))
		mustExec(t, repo.db, `UPDATE operation_players SET kills = 'unreadable'`)
		err := repo.ReplaceOperationPlayers(ctx, id, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, players)
		require.ErrorContains(t, err, "converting driver.Value")
		var kills string
		require.NoError(t, repo.db.QueryRowContext(ctx, `SELECT kills FROM operation_players WHERE operation_id = ?`, id).Scan(&kills))
		assert.Equal(t, "unreadable", kills)

		tx, err := repo.db.BeginTx(ctx, nil)
		require.NoError(t, err)
		require.NoError(t, tx.Rollback())
		_, err = comparePlayerMeasures(ctx, tx, id, players)
		assert.ErrorIs(t, err, sql.ErrTxDone)
	})

	t.Run("medical read failure keeps the verified index", func(t *testing.T) {
		repo := newPlayersRepo(t)
		ctx := t.Context()
		id := storePlayerOp(t, repo, "op", "Op", "altis", "2026-01-01")
		require.NoError(t, repo.ReplaceOperationPlayers(ctx, id, "Maker", PlayerIndexOptions{}, IndexedMissionStatistics{}, players))
		mustExec(t, repo.db, `ALTER TABLE operation_players DROP COLUMN medical_samples`)
		err := repo.ReplaceOperationPlayers(ctx, id, "", PlayerIndexOptions{
			Incomplete: true, PreserveMedicalPlayers: map[string]struct{}{"name:nosey": {}},
		}, IndexedMissionStatistics{}, nil)
		require.ErrorContains(t, err, "no such column: medical_samples")
		var revision int
		var author string
		require.NoError(t, repo.db.QueryRowContext(ctx, `SELECT player_index_revision, mission_author FROM operations WHERE id = ?`, id).Scan(&revision, &author))
		assert.Equal(t, CurrentPlayerIndexRevision, revision)
		assert.Equal(t, "Maker", author)
	})

	for name, trigger := range map[string]string{
		"delete":       `CREATE TRIGGER fail BEFORE DELETE ON operation_players BEGIN SELECT RAISE(ABORT, 'delete failed'); END`,
		"insert":       `CREATE TRIGGER fail BEFORE INSERT ON operation_players BEGIN SELECT RAISE(ABORT, 'insert failed'); END`,
		"names delete": `CREATE TRIGGER fail BEFORE DELETE ON operation_player_names BEGIN SELECT RAISE(ABORT, 'names delete failed'); END`,
		"names insert": `CREATE TRIGGER fail BEFORE INSERT ON operation_player_names BEGIN SELECT RAISE(ABORT, 'names insert failed'); END`,
		"update":       `CREATE TRIGGER fail BEFORE UPDATE ON operations BEGIN SELECT RAISE(ABORT, 'update failed'); END`,
		// Reading the stored index sets only player_index_revision.
		"index update": `CREATE TRIGGER fail BEFORE UPDATE OF statistics_json ON operations BEGIN SELECT RAISE(ABORT, 'index update failed'); END`,
	} {
		t.Run(name, func(t *testing.T) {
			repo := newPlayersRepo(t)
			id := storePlayerOp(t, repo, "op", "Op", "altis", "2026-01-01")
			// The deletes only fire on existing rows.
			mustExec(t, repo.db, `INSERT INTO operation_players (operation_id, player_key, name_key, name) VALUES (1, 'name:old', 'old', 'Old')`)
			mustExec(t, repo.db, `INSERT INTO operation_player_names VALUES (1, 'name:old', 0, 'old', 'Old')`)
			mustExec(t, repo.db, trigger)
			assert.ErrorContains(t, repo.ReplaceOperationPlayers(t.Context(), id, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, players), name+" failed")

			var n int
			require.NoError(t, repo.db.QueryRow(`SELECT COUNT(*) FROM operation_players`).Scan(&n))
			assert.Equal(t, 1, n, "a failed replace leaves the old rows")
		})
	}
}

func TestPlayerIndexArtifactDatabaseErrorsKeepStoredIndex(t *testing.T) {
	repo := newPlayersRepo(t)
	ctx := t.Context()
	id := storePlayerOp(t, repo, "op", "Op", "altis", "2026-01-01")
	players := []OperationPlayer{{Name: "Pat"}}
	options := PlayerIndexOptions{Source: PlayerIndexSourceNative, ArtifactSignatures: []storage.PlayerIndexArtifact{{
		Path: "manifest.pb", DiskPath: "manifest.pb", DiskLength: 4, DiskSHA256: make([]byte, 32), ByteLength: 4, SHA256: make([]byte, 32),
	}}}
	require.NoError(t, repo.ReplaceOperationPlayers(ctx, id, "", options, IndexedMissionStatistics{}, players))
	mustExec(t, repo.db, `CREATE TRIGGER reject_artifact BEFORE INSERT ON player_index_artifacts
		BEGIN SELECT RAISE(ABORT, 'artifact write failed'); END`)
	require.ErrorContains(t, repo.ReplaceOperationPlayers(ctx, id, "", options, IndexedMissionStatistics{}, players), "artifact write failed")
	baseline, err := repo.PlayerIndexArtifacts(ctx, id)
	require.NoError(t, err)
	assert.True(t, baseline.Ready)
	assert.Equal(t, options.Source, baseline.Source)
	assert.Equal(t, options.ArtifactSignatures, baseline.Artifacts)

	mustExec(t, repo.db, `UPDATE player_index_artifacts SET byte_length = 'invalid'`)
	_, err = repo.PlayerIndexArtifacts(ctx, id)
	require.ErrorContains(t, err, "converting driver.Value")
	mustExec(t, repo.db, `DROP TABLE player_index_artifacts`)
	_, err = repo.PlayerIndexArtifacts(ctx, id)
	require.ErrorContains(t, err, "no such table")
}

// TestReplaceOperationPlayersUsesFallbackToProtectUnavailableCopies keeps an
// index while a known fallback may have lower measurements. A plain-only copy
// without a saved-source ranking can still correct counts when operation totals
// confirm that its events were read in full.
func TestReplaceOperationPlayersUsesFallbackToProtectUnavailableCopies(t *testing.T) {
	const uid = "76561190000000001"
	full := func() OperationPlayer {
		return OperationPlayer{
			UID: uid, Name: "Walker", Kills: 1, VehicleKills: 1, TeamKills: 1, Deaths: 1,
			Medical: &PlayerMedical{Samples: 1, Incapacitations: 1},
			Combat:  &PlayerCombat{Shots: new(1), Hits: 1, TeamHits: 1},
		}
	}
	upgraded := func(t *testing.T) (*RepoOperation, int64) {
		t.Helper()
		repo := newPlayersRepo(t)
		id := storePlayerOp(t, repo, "op", "Op", "altis", "2026-01-01")
		require.NoError(t, repo.ReplaceOperationPlayers(t.Context(), id, "", PlayerIndexOptions{Source: PlayerIndexSourceGzipJSON}, IndexedMissionStatistics{}, []OperationPlayer{full()}))
		mustExec(t, repo.db, `UPDATE operations SET player_index_revision = 1, player_index_source = 0`)
		return repo, id
	}
	plain := PlayerIndexOptions{Source: PlayerIndexSourcePlainJSON, PreserveAttribution: true}

	for name, lower := range map[string]func(p []OperationPlayer) []OperationPlayer{
		"players":         func([]OperationPlayer) []OperationPlayer { return nil },
		"kills":           func(p []OperationPlayer) []OperationPlayer { p[0].Kills = 0; return p },
		"vehicle kills":   func(p []OperationPlayer) []OperationPlayer { p[0].VehicleKills = 0; return p },
		"team kills":      func(p []OperationPlayer) []OperationPlayer { p[0].TeamKills = 0; return p },
		"deaths":          func(p []OperationPlayer) []OperationPlayer { p[0].Deaths = 0; return p },
		"medical samples": func(p []OperationPlayer) []OperationPlayer { p[0].Medical.Samples = 0; return p },
		"incapacitations": func(p []OperationPlayer) []OperationPlayer { p[0].Medical.Incapacitations = 0; return p },
		"no medical":      func(p []OperationPlayer) []OperationPlayer { p[0].Medical = nil; return p },
		"shots":           func(p []OperationPlayer) []OperationPlayer { p[0].Combat.Shots = nil; return p },
		"hits":            func(p []OperationPlayer) []OperationPlayer { p[0].Combat.Hits = 0; return p },
		"team hits":       func(p []OperationPlayer) []OperationPlayer { p[0].Combat.TeamHits = 0; return p },
		"no combat":       func(p []OperationPlayer) []OperationPlayer { p[0].Combat = nil; return p },
	} {
		t.Run(name, func(t *testing.T) {
			repo, id := upgraded(t)
			players := lower([]OperationPlayer{full()})
			require.ErrorIs(t, repo.ReplaceOperationPlayers(t.Context(), id, "", plain, IndexedMissionStatistics{}, players), ErrPlayerIndexKept)
			mission, err := repo.MissionStatistics(t.Context(), id)
			require.NoError(t, err)
			assert.False(t, mission.IndexReady, "the recording is indexed again")
			require.Len(t, mission.Players, 1)
			assert.Equal(t, 1, mission.Players[0].Kills)
			assert.Equal(t, 1, mission.Players[0].Deaths)
		})
	}

	t.Run("a copy that lowers nothing replaces it", func(t *testing.T) {
		repo, id := upgraded(t)
		more := full()
		more.Kills = 2
		require.NoError(t, repo.ReplaceOperationPlayers(t.Context(), id, "", PlayerIndexOptions{Source: PlayerIndexSourcePlainJSON, PreserveAttribution: true}, IndexedMissionStatistics{}, []OperationPlayer{more}))
		mission, err := repo.MissionStatistics(t.Context(), id)
		require.NoError(t, err)
		assert.True(t, mission.IndexReady)
		assert.Equal(t, 2, mission.Players[0].Kills)
	})

	t.Run("a better copy replaces it", func(t *testing.T) {
		repo, id := upgraded(t)
		require.NoError(t, repo.ReplaceOperationPlayers(t.Context(), id, "", PlayerIndexOptions{Source: PlayerIndexSourceGzipJSON}, IndexedMissionStatistics{}, []OperationPlayer{{UID: uid, Name: "Walker"}}))
		mission, err := repo.MissionStatistics(t.Context(), id)
		require.NoError(t, err)
		assert.True(t, mission.IndexReady)
		assert.Zero(t, mission.Players[0].Kills)
	})
}

// TestReplaceOperationPlayersKeepsIndexFromBetterSource keeps an index read
// from a better copy of a recording, matching players and author or not, when
// a fallback or a lower-ranked copy is read instead, and indexes the
// recording again once the better copy can be read.
func TestReplaceOperationPlayersKeepsIndexFromBetterSource(t *testing.T) {
	const uid = "76561190000000001"
	verified := []OperationPlayer{{UID: uid, Name: "Walker", Kills: 1}}
	lower := []OperationPlayer{{UID: uid, Name: "Walker"}}
	stored := func(t *testing.T, repo *RepoOperation, id int64) (int, PlayerIndexSource, *MissionStatistics) {
		t.Helper()
		var revision int
		var source PlayerIndexSource
		require.NoError(t, repo.db.QueryRowContext(t.Context(),
			`SELECT player_index_revision, player_index_source FROM operations WHERE id = ?`, id).Scan(&revision, &source))
		mission, err := repo.MissionStatistics(t.Context(), id)
		require.NoError(t, err)
		return revision, source, mission
	}

	for _, tt := range []struct {
		name    string
		options PlayerIndexOptions
	}{
		{"fallback with matching identities", PlayerIndexOptions{Source: PlayerIndexSourceGzipJSON, Fallback: true}},
		{"lower-ranked copy with matching identities", PlayerIndexOptions{Source: PlayerIndexSourcePlainJSON}},
		{"lower-ranked copy without identities", PlayerIndexOptions{Source: PlayerIndexSourceConvertedProtobuf}},
		{"fallback that was incomplete", PlayerIndexOptions{Source: PlayerIndexSourcePlainJSON, Fallback: true, Incomplete: true}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			repo := newPlayersRepo(t)
			ctx := t.Context()
			id := storePlayerOp(t, repo, "op", "Op", "altis", "2026-01-01")
			require.NoError(t, repo.ReplaceOperationPlayers(ctx, id, "Maker", PlayerIndexOptions{Source: PlayerIndexSourceGzipJSON}, IndexedMissionStatistics{}, verified))

			players := lower
			if tt.options.Source == PlayerIndexSourceConvertedProtobuf {
				players = []OperationPlayer{{Name: "Walker"}}
			}
			require.ErrorIs(t, repo.ReplaceOperationPlayers(ctx, id, "Maker", tt.options, IndexedMissionStatistics{}, players), ErrPlayerIndexKept)
			revision, source, mission := stored(t, repo, id)
			assert.Equal(t, CurrentPlayerIndexRevision, revision, "the rules of the stored index")
			assert.Equal(t, PlayerIndexSourceGzipJSON, source)
			assert.False(t, mission.IndexReady, "the recording is indexed again")
			assert.Equal(t, "Maker", mission.Author)
			require.Len(t, mission.Players, 1)
			assert.Equal(t, uid, mission.Players[0].UID)
			assert.Equal(t, 1, mission.Players[0].Kills, "verified totals stay")

			// Once the better copy is read again, it replaces the index.
			require.NoError(t, repo.ReplaceOperationPlayers(ctx, id, "Maker", PlayerIndexOptions{Source: PlayerIndexSourceGzipJSON}, IndexedMissionStatistics{}, verified))
			revision, source, mission = stored(t, repo, id)
			assert.Equal(t, CurrentPlayerIndexRevision, revision)
			assert.Equal(t, PlayerIndexSourceGzipJSON, source)
			assert.True(t, mission.IndexReady)
		})
	}

	t.Run("an equal or better copy replaces the index", func(t *testing.T) {
		repo := newPlayersRepo(t)
		ctx := t.Context()
		id := storePlayerOp(t, repo, "op", "Op", "altis", "2026-01-01")
		require.NoError(t, repo.ReplaceOperationPlayers(ctx, id, "Maker", PlayerIndexOptions{Source: PlayerIndexSourceGzipJSON}, IndexedMissionStatistics{}, verified))
		require.NoError(t, repo.ReplaceOperationPlayers(ctx, id, "Maker", PlayerIndexOptions{Source: PlayerIndexSourceGzipJSON}, IndexedMissionStatistics{}, verified))
		_, _, mission := stored(t, repo, id)
		assert.True(t, mission.IndexReady, "the same copy measuring as much")
		require.NoError(t, repo.ReplaceOperationPlayers(ctx, id, "", PlayerIndexOptions{Source: PlayerIndexSourceNative}, IndexedMissionStatistics{}, lower))
		revision, source, mission := stored(t, repo, id)
		assert.Equal(t, CurrentPlayerIndexRevision, revision)
		assert.Equal(t, PlayerIndexSourceNative, source)
		assert.True(t, mission.IndexReady)
		assert.Zero(t, mission.Players[0].Kills, "a better copy is the measurement")
		assert.Empty(t, mission.Author, "a better copy is not checked against the attribution of a worse one")
	})

	t.Run("a fallback indexes a recording never indexed", func(t *testing.T) {
		repo := newPlayersRepo(t)
		ctx := t.Context()
		id := storePlayerOp(t, repo, "op", "Op", "altis", "2026-01-01")
		require.NoError(t, repo.ReplaceOperationPlayers(ctx, id, "", PlayerIndexOptions{Source: PlayerIndexSourceGzipJSON, Fallback: true}, IndexedMissionStatistics{}, lower))
		revision, source, mission := stored(t, repo, id)
		assert.Equal(t, CurrentPlayerIndexRevision, revision)
		assert.False(t, mission.IndexReady, "it is indexed again from the better copy")
		assert.Equal(t, PlayerIndexSourceGzipJSON, source)
		require.Len(t, mission.Players, 1)

		require.NoError(t, repo.ReplaceOperationPlayers(ctx, id, "", PlayerIndexOptions{Source: PlayerIndexSourceNative}, IndexedMissionStatistics{}, verified))
		revision, source, mission = stored(t, repo, id)
		assert.Equal(t, CurrentPlayerIndexRevision, revision)
		assert.Equal(t, PlayerIndexSourceNative, source)
		assert.Equal(t, 1, mission.Players[0].Kills)
	})

	t.Run("legacy spawn-side counter is corrected", func(t *testing.T) {
		repo := newPlayersRepo(t)
		ctx := t.Context()
		id := storePlayerOp(t, repo, "op", "Op", "altis", "2026-01-01")
		legacy := []OperationPlayer{{UID: uid, Name: "Walker", Kills: 1, TeamKills: 1}}
		require.NoError(t, repo.ReplaceOperationPlayers(ctx, id, "Maker", PlayerIndexOptions{}, IndexedMissionStatistics{}, legacy))
		mustExec(t, repo.db, `UPDATE operations SET player_index_revision = 1, player_index_source = 0`)
		corrected := []OperationPlayer{{UID: uid, Name: "Walker", Kills: 1}}
		require.NoError(t, repo.ReplaceOperationPlayers(ctx, id, "Maker", PlayerIndexOptions{
			Source: PlayerIndexSourcePlainJSON, PreserveAttribution: true, Schema19Kills: func() (int, int, int) { return 1, 0, 1 },
		}, IndexedMissionStatistics{}, corrected))
		revision, source, mission := stored(t, repo, id)
		assert.Equal(t, CurrentPlayerIndexRevision, revision)
		assert.Equal(t, PlayerIndexSourcePlainJSON, source)
		assert.True(t, mission.IndexReady)
		assert.Equal(t, 0, mission.Players[0].TeamKills)
	})

	t.Run("keeping the index fails with marking it", func(t *testing.T) {
		repo := newPlayersRepo(t)
		ctx := t.Context()
		id := storePlayerOp(t, repo, "op", "Op", "altis", "2026-01-01")
		require.NoError(t, repo.ReplaceOperationPlayers(ctx, id, "Maker", PlayerIndexOptions{Source: PlayerIndexSourceNative}, IndexedMissionStatistics{}, verified))
		mustExec(t, repo.db, `CREATE TRIGGER fail BEFORE UPDATE OF player_index_incomplete ON operations
			WHEN NEW.player_index_incomplete != OLD.player_index_incomplete
			BEGIN SELECT RAISE(ABORT, 'mark failed'); END`)
		err := repo.ReplaceOperationPlayers(ctx, id, "Maker", PlayerIndexOptions{Source: PlayerIndexSourceGzipJSON, Fallback: true}, IndexedMissionStatistics{}, lower)
		require.ErrorContains(t, err, "mark failed")
		assert.NotErrorIs(t, err, ErrPlayerIndexKept)
		revision, _, mission := stored(t, repo, id)
		assert.Equal(t, CurrentPlayerIndexRevision, revision)
		assert.Equal(t, 1, mission.Players[0].Kills)
	})
}

// A Protobuf copy cut at a field boundary still decodes. Read with the same
// rules from the same copy, an index that measures less is from such a copy:
// the stored index stays, and the recording is indexed again.
func TestReplaceOperationPlayersKeepsMeasurementsAPartialCopyChanges(t *testing.T) {
	full := func() ([]OperationPlayer, IndexedMissionStatistics) {
		playTime, distance := 6.0, 10.0
		return []OperationPlayer{{
			Name: "Walker", Kills: 1, Medical: &PlayerMedical{Samples: 2, Incapacitations: 1},
			Participation: &PlayerParticipation{PlayTimeSeconds: &playTime, DistanceTraveledMeters: &distance},
		}}, IndexedMissionStatistics{
			Weapons: []IndexedWeapon{{Name: "Rifle", Hits: 2, Kills: 1}},
			Assets:  []StatisticsAsset{{Name: "Car", Count: 1}},
		}
	}
	options := PlayerIndexOptions{Source: PlayerIndexSourceNative}
	index := func(t *testing.T) (*RepoOperation, int64) {
		t.Helper()
		repo := newPlayersRepo(t)
		id := storePlayerOp(t, repo, "op", "Op", "altis", "2026-01-01")
		players, stats := full()
		require.NoError(t, repo.ReplaceOperationPlayers(t.Context(), id, "Maker", options, stats, players))
		return repo, id
	}

	for name, lose := range map[string]func([]OperationPlayer, *IndexedMissionStatistics){
		"a kill":            func(p []OperationPlayer, _ *IndexedMissionStatistics) { p[0].Kills = 0 },
		"a medical sample":  func(p []OperationPlayer, _ *IndexedMissionStatistics) { p[0].Medical = &PlayerMedical{Samples: 1} },
		"play time":         func(p []OperationPlayer, _ *IndexedMissionStatistics) { p[0].Participation.PlayTimeSeconds = nil },
		"distance":          func(p []OperationPlayer, _ *IndexedMissionStatistics) { *p[0].Participation.DistanceTraveledMeters = 0 },
		"a weapon hit":      func(_ []OperationPlayer, s *IndexedMissionStatistics) { s.Weapons[0].Hits = 1 },
		"a weapon kill":     func(_ []OperationPlayer, s *IndexedMissionStatistics) { s.Weapons[0].Kills = 0 },
		"a destroyed asset": func(_ []OperationPlayer, s *IndexedMissionStatistics) { s.Assets = nil },
		// A cut can drop the state that ends a player's control, which the
		// reader then carries forward.
		"an extra kill":  func(p []OperationPlayer, _ *IndexedMissionStatistics) { p[0].Kills = 2 },
		"more play time": func(p []OperationPlayer, _ *IndexedMissionStatistics) { *p[0].Participation.PlayTimeSeconds = 9 },
		"more distance": func(p []OperationPlayer, _ *IndexedMissionStatistics) {
			*p[0].Participation.DistanceTraveledMeters = 13
		},
		"an extra weapon hit": func(_ []OperationPlayer, s *IndexedMissionStatistics) { s.Weapons[0].Hits = 3 },
	} {
		t.Run(name, func(t *testing.T) {
			repo, id := index(t)
			before, err := repo.MissionStatistics(t.Context(), id)
			require.NoError(t, err)
			players, stats := full()
			lose(players, &stats)
			require.ErrorIs(t, repo.ReplaceOperationPlayers(t.Context(), id, "Maker", options, stats, players), ErrPlayerIndexKept)
			after, err := repo.MissionStatistics(t.Context(), id)
			require.NoError(t, err)
			assert.False(t, after.IndexReady)
			after.IndexReady = true
			assert.Equal(t, before, after, "the stored index stays")

			players, stats = full()
			require.NoError(t, repo.ReplaceOperationPlayers(t.Context(), id, "Maker", options, stats, players))
			after, err = repo.MissionStatistics(t.Context(), id)
			require.NoError(t, err)
			assert.Equal(t, before, after, "the whole copy is indexed again")
		})
	}

	t.Run("a newer revision can measure less", func(t *testing.T) {
		repo, id := index(t)
		mustExec(t, repo.db, `UPDATE operations SET player_index_revision = 1 WHERE id = `+itoa(id))
		players, stats := full()
		players[0].Kills = 0
		require.NoError(t, repo.ReplaceOperationPlayers(t.Context(), id, "Maker", options, stats, players))
		mission, err := repo.MissionStatistics(t.Context(), id)
		require.NoError(t, err)
		assert.True(t, mission.IndexReady)
		assert.Zero(t, mission.Players[0].Kills)
	})

	t.Run("a preserved medical figure is not a loss", func(t *testing.T) {
		repo, id := index(t)
		players, stats := full()
		players[0].Medical = nil
		require.NoError(t, repo.ReplaceOperationPlayers(t.Context(), id, "Maker", PlayerIndexOptions{
			Source: PlayerIndexSourceNative, Incomplete: true, PreserveMedicalPlayers: map[string]struct{}{"name:walker": {}},
		}, stats, players))
		mission, err := repo.MissionStatistics(t.Context(), id)
		require.NoError(t, err)
		assert.False(t, mission.IndexReady)
		assert.Equal(t, &PlayerMedical{Samples: 2, Incapacitations: 1}, mission.Players[0].Medical)

		// The figures are still those of the whole copy.
		players, stats = full()
		players[0].Kills = 2
		require.ErrorIs(t, repo.ReplaceOperationPlayers(t.Context(), id, "Maker", options, stats, players), ErrPlayerIndexKept)
	})

	t.Run("a kept index stays until a read matches it", func(t *testing.T) {
		repo, id := index(t)
		require.NoError(t, repo.MarkPlayerIndexIncomplete(t.Context(), id))
		players, stats := full()
		players[0].Kills = 2
		require.ErrorIs(t, repo.ReplaceOperationPlayers(t.Context(), id, "Maker", options, stats, players), ErrPlayerIndexKept)
		players, stats = full()
		require.NoError(t, repo.ReplaceOperationPlayers(t.Context(), id, "Maker", options, stats, players))
		mission, err := repo.MissionStatistics(t.Context(), id)
		require.NoError(t, err)
		assert.True(t, mission.IndexReady)
		assert.Equal(t, 1, mission.Players[0].Kills)
	})

	t.Run("partial figures give way to a read that measures more", func(t *testing.T) {
		repo := newPlayersRepo(t)
		id := storePlayerOp(t, repo, "op", "Op", "altis", "2026-01-01")
		players, stats := full()
		players[0].Kills = 0
		require.NoError(t, repo.ReplaceOperationPlayers(t.Context(), id, "Maker", PlayerIndexOptions{Source: PlayerIndexSourceNative, Incomplete: true}, stats, players))
		require.NoError(t, repo.MarkPlayerIndexIncomplete(t.Context(), id))
		players, stats = full()
		players[0].Medical = nil
		require.ErrorIs(t, repo.ReplaceOperationPlayers(t.Context(), id, "Maker", options, stats, players), ErrPlayerIndexKept)
		players, stats = full()
		require.NoError(t, repo.ReplaceOperationPlayers(t.Context(), id, "Maker", options, stats, players))
		mission, err := repo.MissionStatistics(t.Context(), id)
		require.NoError(t, err)
		assert.True(t, mission.IndexReady)
		assert.Equal(t, 1, mission.Players[0].Kills)
	})

	t.Run("sums that differ in their last bits are not a change", func(t *testing.T) {
		repo, id := index(t)
		for _, toward := range []float64{0, 20} {
			players, stats := full()
			*players[0].Participation.DistanceTraveledMeters = math.Nextafter(10, toward)
			require.NoError(t, repo.ReplaceOperationPlayers(t.Context(), id, "Maker", options, stats, players))
		}
	})

	for name, break_ := range map[string]string{
		"player counts": `ALTER TABLE operation_players DROP COLUMN combat_json`,
		"stored totals": `UPDATE operations SET statistics_json = 'not json'`,
	} {
		t.Run("reading "+name+" fails", func(t *testing.T) {
			repo, id := index(t)
			mustExec(t, repo.db, break_)
			players, stats := full()
			err := repo.ReplaceOperationPlayers(t.Context(), id, "Maker", options, stats, players)
			require.Error(t, err)
			assert.NotErrorIs(t, err, ErrPlayerIndexKept)
		})
	}
}

func TestReplaceOperationPlayersKeepsEqualTotalsWithChangedAttribution(t *testing.T) {
	patTime, samTime := 10.0, 3.0
	patHits, samHits := 1, 1
	fullPlayers := []OperationPlayer{
		{UID: "76561190000000001", Name: "Pat", Combat: &PlayerCombat{Hits: patHits}, Participation: &PlayerParticipation{PlayTimeSeconds: &patTime}},
		{UID: "76561190000000002", Name: "Sam", Kills: 1, Combat: &PlayerCombat{Hits: samHits}, Participation: &PlayerParticipation{PlayTimeSeconds: &samTime}},
	}
	fullWeaponStats := IndexedMissionStatistics{Weapons: []IndexedWeapon{
		{Name: "Pistol", Hits: 1, Players: []IndexedWeaponPlayer{{Name: "Sam", Hits: 1}}},
		{Name: "Rifle", Hits: 1, Kills: 1, Players: []IndexedWeaponPlayer{{Name: "Pat", Hits: 1}, {Name: "Sam", Kills: 1}}},
	}}
	changedIdentity := append([]OperationPlayer(nil), fullPlayers...)
	changedIdentity[0].UID = "76561190000000003"
	playerTotals := func(players []OperationPlayer) [3]float64 {
		var totals [3]float64
		for _, player := range players {
			totals[0] += float64(player.Kills)
			if player.Combat != nil {
				totals[1] += float64(player.Combat.Hits)
			}
			if player.Participation != nil && player.Participation.PlayTimeSeconds != nil {
				totals[2] += *player.Participation.PlayTimeSeconds
			}
		}
		return totals
	}
	weaponTotals := func(statistics IndexedMissionStatistics) [2]int {
		var totals [2]int
		for _, weapon := range statistics.Weapons {
			totals[0] += weapon.Hits
			totals[1] += weapon.Kills
		}
		return totals
	}
	for _, test := range []struct {
		name               string
		replacementPlayers []OperationPlayer
		replacementStats   IndexedMissionStatistics
	}{
		{
			name: "player attribution",
			replacementPlayers: []OperationPlayer{
				{UID: "76561190000000001", Name: "Pat", Kills: 1, Combat: &PlayerCombat{Hits: patHits}, Participation: &PlayerParticipation{PlayTimeSeconds: &patTime}},
				{UID: "76561190000000002", Name: "Sam", Combat: &PlayerCombat{Hits: samHits}, Participation: &PlayerParticipation{PlayTimeSeconds: &samTime}},
			},
			replacementStats: fullWeaponStats,
		},
		{
			name:               "weapon attribution",
			replacementPlayers: fullPlayers,
			replacementStats: IndexedMissionStatistics{Weapons: []IndexedWeapon{
				{Name: "Pistol", Hits: 1, Players: []IndexedWeaponPlayer{{Name: "Pat", Hits: 1}}},
				{Name: "Rifle", Hits: 1, Kills: 1, Players: []IndexedWeaponPlayer{{Name: "Pat", Hits: 1}, {Name: "Sam", Kills: 1}}},
			}},
		},
		{
			name:               "player identity",
			replacementPlayers: changedIdentity,
			replacementStats:   fullWeaponStats,
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			assert.Equal(t, playerTotals(fullPlayers), playerTotals(test.replacementPlayers))
			assert.Equal(t, weaponTotals(fullWeaponStats), weaponTotals(test.replacementStats))
			repo := newPlayersRepo(t)
			id := storePlayerOp(t, repo, "attribution", "Attribution", "altis", "2026-01-01")
			options := PlayerIndexOptions{Source: PlayerIndexSourceNative}
			require.NoError(t, repo.ReplaceOperationPlayers(t.Context(), id, "", options, fullWeaponStats, fullPlayers))
			before, err := repo.MissionStatistics(t.Context(), id)
			require.NoError(t, err)

			require.ErrorIs(t, repo.ReplaceOperationPlayers(t.Context(), id, "", options, test.replacementStats, test.replacementPlayers), ErrPlayerIndexKept)
			after, err := repo.MissionStatistics(t.Context(), id)
			require.NoError(t, err)
			assert.False(t, after.IndexReady)
			after.IndexReady = true
			assert.Equal(t, before, after, "the verified attribution stays searchable while the recording is retried")

			require.NoError(t, repo.ReplaceOperationPlayers(t.Context(), id, "", options, fullWeaponStats, fullPlayers))
			after, err = repo.MissionStatistics(t.Context(), id)
			require.NoError(t, err)
			assert.Equal(t, before, after, "a full reread clears the retry state")
		})
	}
}

func TestReplaceOperationPlayersRejectsNonFiniteMetricsAtomically(t *testing.T) {
	nonFinite := math.Inf(1)
	for _, tt := range []struct {
		name    string
		stats   IndexedMissionStatistics
		players []OperationPlayer
	}{
		{
			name:  "weapon aggregate",
			stats: IndexedMissionStatistics{Weapons: []IndexedWeapon{{Name: "Test weapon", HitDistanceTotal: nonFinite}}},
		},
		{
			name:  "player participation",
			stats: IndexedMissionStatistics{Weapons: []IndexedWeapon{{Name: "Original weapon", Hits: 3}}},
			players: []OperationPlayer{
				{Name: "First replacement"},
				{Name: "Invalid replacement", Participation: &PlayerParticipation{DistanceTraveledMeters: &nonFinite}},
			},
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			repo := newPlayersRepo(t)
			ctx := t.Context()
			id := storePlayerOp(t, repo, "op", "Op", "altis", "2026-01-01")
			stats := IndexedMissionStatistics{Weapons: []IndexedWeapon{{Name: "Original weapon", Hits: 3}}}
			require.NoError(t, repo.ReplaceOperationPlayers(ctx, id, "Original author", PlayerIndexOptions{}, stats, []OperationPlayer{{Name: "Original player"}}))

			// Read from a better copy, so the stored index does not keep it out.
			err := repo.ReplaceOperationPlayers(ctx, id, "Replacement author", PlayerIndexOptions{Incomplete: true, Source: PlayerIndexSourceNative}, tt.stats, tt.players)
			require.ErrorContains(t, err, "unsupported value: +Inf")
			mission, err := repo.MissionStatistics(ctx, id)
			require.NoError(t, err)
			assert.True(t, mission.IndexReady)
			assert.Equal(t, "Original author", mission.Author)
			require.Len(t, mission.Weapons, 1)
			assert.Equal(t, "Original weapon", mission.Weapons[0].Name)
			require.Len(t, mission.Players, 1)
			assert.Equal(t, "Original player", mission.Players[0].Name)
		})
	}
}

func TestPlayerProfileRejectsInvalidPersistedMetrics(t *testing.T) {
	for _, tt := range []struct {
		name, metrics, wantErr string
	}{
		{"combat", `{"hits":"invalid"}`, "PlayerCombat.hits"},
		{"participation", `{"participation":{"playTimeSeconds":"invalid"}}`, "PlayerParticipation.playTimeSeconds"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			repo := newPlayersRepo(t)
			ctx := t.Context()
			id := storePlayerOp(t, repo, "op", "Op", "altis", "2026-01-01")
			require.NoError(t, repo.ReplaceOperationPlayers(ctx, id, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, []OperationPlayer{{Name: "Pilot"}}))
			_, err := repo.db.ExecContext(ctx, `UPDATE operation_players SET combat_json = ? WHERE operation_id = ?`, tt.metrics, id)
			require.NoError(t, err)

			profile, err := repo.GetPlayerProfile(ctx, "", "Pilot")
			require.ErrorContains(t, err, tt.wantErr)
			assert.Nil(t, profile)
		})
	}
}

func TestPlayerQueriesFailures(t *testing.T) {
	t.Run("closed database", func(t *testing.T) {
		repo := newPlayersRepo(t)
		require.NoError(t, repo.Close())
		_, err := repo.SearchPlayers(t.Context(), "", 10)
		assert.Error(t, err)
		_, err = repo.GetPlayerProfile(t.Context(), "", "nosey")
		assert.Error(t, err)
		assert.NotErrorIs(t, err, ErrNotFound)
		_, err = repo.Summary(t.Context())
		assert.Error(t, err)
		_, err = repo.PlayersSummary(t.Context())
		assert.Error(t, err)
		_, err = repo.Count(t.Context(), Filter{})
		assert.Error(t, err)
	})

	t.Run("unreadable rows", func(t *testing.T) {
		repo := newPlayersRepo(t)
		id := storePlayerOp(t, repo, "op", "Op", "altis", "2026-01-01")
		mustExec(t, repo.db, `DROP TABLE operation_players`)
		mustExec(t, repo.db, `CREATE TABLE operation_players (
			operation_id INTEGER, player_key TEXT, player_uid TEXT, name_key TEXT, name TEXT, side TEXT, role TEXT,
			group_name TEXT, kills INTEGER, vehicle_kills INTEGER, team_kills INTEGER, deaths INTEGER,
			medical_samples INTEGER, incapacitations INTEGER, combat_json TEXT)`)
		mustExec(t, repo.db, `INSERT INTO operation_players VALUES (`+itoa(id)+`, 'name:ghost', '', 'ghost', NULL, '', '', '', 0, 0, 0, 0, 0, 0, NULL)`)
		mustExec(t, repo.db, `INSERT INTO operation_player_names VALUES (`+itoa(id)+`, 'name:ghost', 0, 'ghost', 'ghost')`)

		_, err := repo.SearchPlayers(t.Context(), "ghost", 10)
		assert.ErrorContains(t, err, "converting NULL to string")
		_, err = repo.GetPlayerProfile(t.Context(), "", "ghost")
		assert.ErrorContains(t, err, "converting NULL to string")
	})

	t.Run("unreadable names", func(t *testing.T) {
		repo := newPlayersRepo(t)
		id := storePlayerOp(t, repo, "op", "Op", "altis", "2026-01-01")
		require.NoError(t, repo.ReplaceOperationPlayers(t.Context(), id, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, []OperationPlayer{{Name: "Ghost"}}))
		mustExec(t, repo.db, `DROP TABLE operation_player_names`)
		_, err := repo.GetPlayerProfile(t.Context(), "", "ghost")
		assert.ErrorContains(t, err, "operation_player_names")

		mustExec(t, repo.db, `CREATE TABLE operation_player_names (operation_id INTEGER, player_key TEXT, ordinal INTEGER, name_key TEXT, name TEXT)`)
		mustExec(t, repo.db, `INSERT INTO operation_player_names VALUES (`+itoa(id)+`, 'name:ghost', 1, 'ghost', NULL)`)
		_, err = repo.GetPlayerProfile(t.Context(), "", "ghost")
		assert.ErrorContains(t, err, "converting NULL to string")
	})

	for _, tt := range []struct {
		name, mutation, wantErr string
	}{
		{"mission rows unavailable", "DROP TABLE operation_players", "operation_players"},
		{"author credits unavailable",
			"DROP INDEX idx_operations_mission_author; ALTER TABLE operations DROP COLUMN mission_author_key",
			"mission_author_key"},
		{"invalid credited player count", "UPDATE operations SET player_count = 'invalid'", "converting driver.Value"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			repo := newPlayersRepo(t)
			ctx := t.Context()
			id := storePlayerOp(t, repo, "op", "Op", "altis", "2026-01-01")
			require.NoError(t, repo.ReplaceOperationPlayers(ctx, id, "Pilot", PlayerIndexOptions{}, IndexedMissionStatistics{}, []OperationPlayer{{Name: "Pilot"}}))
			mustExec(t, repo.db, tt.mutation)
			profile, err := repo.GetPlayerProfile(ctx, "", "Pilot")
			require.ErrorContains(t, err, tt.wantErr)
			assert.Nil(t, profile)
		})
	}

	for _, table := range []string{"operation_players", "operation_player_names"} {
		t.Run("delete from "+table+" fails before the recording is removed", func(t *testing.T) {
			repo := newPlayersRepo(t)
			id := storePlayerOp(t, repo, "op", "Op", "altis", "2026-01-01")
			require.NoError(t, repo.ReplaceOperationPlayers(t.Context(), id, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, []OperationPlayer{{Name: "N"}}))
			mustExec(t, repo.db, `CREATE TRIGGER fail BEFORE DELETE ON `+table+` BEGIN SELECT RAISE(ABORT, 'players delete failed'); END`)
			assert.ErrorContains(t, repo.Delete(t.Context(), id), "players delete failed")
			_, err := repo.GetByID(t.Context(), itoa(id))
			assert.NoError(t, err, "the recording stays when its players cannot be removed")

			replacement := &Operation{WorldName: "altis", MissionName: "Op", Filename: "op", Date: "2026-01-02"}
			assert.ErrorContains(t, repo.StoreReplacingByFilename(t.Context(), replacement), "players delete failed")
		})
	}
}

func TestOperationsSummary(t *testing.T) {
	t.Run("describes every recording", func(t *testing.T) {
		repo := newPlayersRepo(t)
		ctx := t.Context()
		empty, err := repo.Summary(ctx)
		require.NoError(t, err)
		assert.Equal(t, &OperationsSummary{Worlds: []string{}, Tags: []string{}}, empty)

		for _, op := range []*Operation{
			{WorldName: "Stratis", MissionName: "A", Filename: "a", Date: "2026-01-01", Tag: "TvT"},
			{WorldName: "altis", MissionName: "B", Filename: "b", Date: "2026-01-02", Tag: ""},
			{WorldName: "altis", MissionName: "C", Filename: "c", Date: "2026-01-03", Tag: "Coop"},
		} {
			require.NoError(t, repo.Store(ctx, op))
		}
		require.NoError(t, repo.UpdateOperationStats(ctx, 1, 12, 30, 20, nil))
		require.NoError(t, repo.UpdateOperationStats(ctx, 3, 40, 5, 2, nil))

		summary, err := repo.Summary(ctx)
		require.NoError(t, err)
		assert.Equal(t, &OperationsSummary{
			Total: 3, Worlds: []string{"altis", "stratis"}, Tags: []string{"Coop", "TvT"},
			MaxPlayers: 40, TotalKills: 35,
		}, summary)
	})

	// Each case keeps the columns the earlier queries read, so the failure
	// lands on the next one.
	for name, table := range map[string]string{
		"worlds query": `CREATE TABLE operations (player_count INTEGER, kill_count INTEGER, tag TEXT)`,
		"tags query":   `CREATE TABLE operations (player_count INTEGER, kill_count INTEGER, world_name TEXT)`,
		"null world":   `CREATE TABLE operations (player_count INTEGER, kill_count INTEGER, world_name TEXT, tag TEXT)`,
	} {
		t.Run(name, func(t *testing.T) {
			repo := newPlayersRepo(t)
			mustExec(t, repo.db, `DROP TABLE operations`)
			mustExec(t, repo.db, table)
			if name == "null world" {
				mustExec(t, repo.db, `INSERT INTO operations VALUES (1, 1, NULL, '')`)
			}
			_, err := repo.Summary(t.Context())
			assert.Error(t, err)
		})
	}
}

func TestSelectFiltersSortsAndPages(t *testing.T) {
	repo := newPlayersRepo(t)
	ctx := t.Context()
	for _, op := range []*Operation{
		{WorldName: "altis", MissionName: "bravo 100%", MissionDuration: 300, Filename: "f1", Date: "2026-01-03", Tag: "coop"},
		{WorldName: "stratis", MissionName: "Alpha", MissionDuration: 100, Filename: "f2", Date: "2026-01-01", Tag: "tvt"},
		{WorldName: "chernarus_summer", MissionName: "charlie", MissionDuration: 200, Filename: "f3", Date: "2026-01-02", Tag: "coop"},
		{WorldName: "altis", MissionName: "Delta", MissionDuration: 200, Filename: "f4", Date: "2026-01-02", Tag: "coop"},
	} {
		require.NoError(t, repo.Store(ctx, op))
	}
	names := func(ops []Operation) []string {
		out := make([]string, len(ops))
		for i, op := range ops {
			out[i] = op.Filename
		}
		return out
	}
	selectNames := func(f Filter) []string {
		t.Helper()
		ops, err := repo.Select(ctx, f)
		require.NoError(t, err)
		return names(ops)
	}

	assert.Equal(t, []string{"f1", "f2", "f3", "f4"}, selectNames(Filter{}), "no sort keeps id order")
	assert.Equal(t, []string{"f2", "f1", "f3", "f4"}, selectNames(Filter{Sort: "name"}), "name sort ignores case")
	assert.Equal(t, []string{"f4", "f3", "f1", "f2"}, selectNames(Filter{Sort: "name", Dir: "desc"}))
	assert.Equal(t, []string{"f1", "f4", "f3", "f2"}, selectNames(Filter{Sort: "date", Dir: "desc"}), "ties break on id")
	assert.Equal(t, []string{"f2", "f3", "f4", "f1"}, selectNames(Filter{Sort: "duration", Dir: "asc"}))
	assert.Equal(t, []string{"f4", "f3"}, selectNames(Filter{Sort: "date", Dir: "desc", Limit: 2, Offset: 1}))
	assert.Empty(t, selectNames(Filter{Limit: 2, Offset: 10}))

	assert.Equal(t, []string{"f1", "f4"}, selectNames(Filter{Worlds: []string{"ALTIS"}}))
	assert.Equal(t, []string{"f1", "f2", "f4"}, selectNames(Filter{Worlds: []string{"altis", "stratis"}}))
	assert.Equal(t, []string{"f1"}, selectNames(Filter{Query: "100%"}), "% matches literally")
	assert.Empty(t, selectNames(Filter{Query: "o_1"}), "_ matches literally")
	assert.Equal(t, []string{"f2"}, selectNames(Filter{Query: "STRAT"}), "q matches the world name")
	assert.Equal(t, []string{"f3"}, selectNames(Filter{Query: "Chernarus (Summer)", queryWorlds: []string{"chernarus_summer"}}),
		"q matches a world by its display name")
	assert.Equal(t, []string{"f3"}, selectNames(Filter{Query: "zzz", queryWorlds: []string{"chernarus_summer"}, Older: "2026-01-02", Newer: "2026-01-02"}),
		"display name matches combine with the other filters")
	assert.Empty(t, selectNames(Filter{Query: "zzz", queryWorlds: []string{"chernarus_summer"}, Tag: "tvt"}))

	n, err := repo.Count(ctx, Filter{Worlds: []string{"altis"}, Limit: 1, Offset: 1})
	require.NoError(t, err)
	assert.Equal(t, 2, n, "count ignores the page")
}

func TestMigrationsSinceV17(t *testing.T) {
	for _, version := range []string{"17", "18", "19", "20", "21", "22", "23", "24", "25", "26", "27", "28", "29", "30", "31"} {
		t.Run(version, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "operations.db")
			repo, err := NewRepoOperation(path)
			require.NoError(t, err)
			mustExec(t, repo.db, `DELETE FROM version WHERE db >= `+version)
			mustExec(t, repo.db, `CREATE TRIGGER block BEFORE INSERT ON version WHEN NEW.db = `+version+`
				BEGIN SELECT RAISE(ABORT, 'blocked migration'); END`)
			require.ErrorContains(t, repo.migration(), "blocked migration")
			mustExec(t, repo.db, `DROP TRIGGER block`)
			require.NoError(t, repo.Close())

			// Rerunning over the existing columns and tables completes the migrations.
			repo, err = NewRepoOperation(path)
			require.NoError(t, err)
			t.Cleanup(func() { require.NoError(t, repo.Close()) })
			var latest int
			require.NoError(t, repo.db.QueryRow(`SELECT MAX(db) FROM version`).Scan(&latest))
			assert.Equal(t, 31, latest)
			assert.False(t, repo.hasColumn("server_secrets", "value"), "no signing key is kept in the database")
			assert.True(t, repo.hasColumn("operations", "server_version"))
			assert.True(t, repo.hasColumn("operations", "server_commit"))
			assert.True(t, repo.hasColumn("operations", "player_index_revision"))
			assert.True(t, repo.hasColumn("operations", "player_index_incomplete"))
			assert.True(t, repo.hasColumn("operations", "player_index_source"))
			assert.True(t, repo.hasColumn("operations", "chat_redaction_revision"))
			assert.True(t, repo.hasColumn("operations", "mission_author_key"))
			assert.True(t, repo.hasColumn("operations", "mission_duration_inferred"))
			assert.True(t, repo.hasColumn("operation_players", "medical_samples"))
			assert.True(t, repo.hasColumn("operation_players", "combat_json"))
			assert.True(t, repo.hasColumn("player_index_artifacts", "disk_sha256"))
		})
	}
}

func TestPlaceholders(t *testing.T) {
	assert.Equal(t, "?", placeholders(1))
	assert.Equal(t, "?,?,?", placeholders(3))
}

func itoa(n int64) string {
	return strconv.FormatInt(n, 10)
}
