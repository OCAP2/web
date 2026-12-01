package server

import (
	"database/sql"
	"errors"
	"path/filepath"
	"strconv"
	"testing"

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

	require.NoError(t, repo.ReplaceOperationPlayers(ctx, first, []OperationPlayer{
		{Name: "nosey", Side: "WEST", Role: "Rifleman", Group: "Alpha 1-1", Kills: 2, Deaths: 1},
		{Name: "Under_Score", Side: "EAST", Kills: 1},
	}))
	require.NoError(t, repo.ReplaceOperationPlayers(ctx, second, []OperationPlayer{
		{Name: "Nosey", Side: "WEST", Kills: 3, VehicleKills: 1, TeamKills: 1, Deaths: 2},
		{Name: "UnderXScore", Side: "EAST"},
	}))
	require.NoError(t, repo.ReplaceOperationPlayers(ctx, third, []OperationPlayer{
		{Name: "NOSEY", Side: "", Role: "Zeus"},
	}))

	t.Run("empty query lists the most active players", func(t *testing.T) {
		players, err := repo.SearchPlayers(ctx, "", 10)
		require.NoError(t, err)
		require.Len(t, players, 3)
		assert.Equal(t, PlayerSummary{Name: "NOSEY", Missions: 3, Kills: 5, Deaths: 3, LastPlayed: "2026-03-01"}, players[0],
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
		require.NoError(t, repo.ReplaceOperationPlayers(ctx, third, nil))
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
	require.NoError(t, repo.ReplaceOperationPlayers(ctx, first, []OperationPlayer{
		{UID: nosey, Name: "Nosey", Side: "WEST", Kills: 1},
		{Name: "Nosey", Side: "EAST", Kills: 5},
		{UID: " " + raven + " ", Name: "Raven", Side: "EAST"},
	}))
	require.NoError(t, repo.ReplaceOperationPlayers(ctx, second, []OperationPlayer{
		{UID: nosey, Name: "Ghost", Side: "WEST", Kills: 2, Deaths: 1},
		{UID: raven, Name: "Raven", Side: "EAST"},
	}))
	require.NoError(t, repo.ReplaceOperationPlayers(ctx, third, []OperationPlayer{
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

func TestPlayerProfileAliases(t *testing.T) {
	p := &PlayerProfile{Aliases: []string{}, Sides: map[string]int{}}
	for _, name := range []string{"N0sey", "Ghost", "nosey", "GHOST", "n0sey", "Nosey"} {
		p.add(PlayerMission{OperationPlayer: OperationPlayer{Name: name}})
	}
	assert.Equal(t, "N0sey", p.Name)
	assert.Equal(t, []string{"Ghost", "nosey"}, p.Aliases, "each other name once, in any case, newest first")
	assert.Equal(t, 6, p.Missions)
}

func TestSelectPlayerIndexBackfill(t *testing.T) {
	repo := newPlayersRepo(t)
	ctx := t.Context()

	indexed := storePlayerOp(t, repo, "indexed", "Indexed", "altis", "2026-01-01")
	unindexed := storePlayerOp(t, repo, "unindexed", "Unindexed", "altis", "2026-01-02")
	stale := storePlayerOp(t, repo, "stale", "Stale", "altis", "2026-01-03")
	converting := &Operation{WorldName: "altis", MissionName: "Converting", Filename: "converting", Date: "2026-01-04", ConversionStatus: ConversionStatusConverting}
	require.NoError(t, repo.Store(ctx, converting))

	require.NoError(t, repo.ReplaceOperationPlayers(ctx, indexed, nil))
	require.NoError(t, repo.ReplaceOperationPlayers(ctx, stale, nil))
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
		assert.ErrorContains(t, repo.ReplaceOperationPlayers(t.Context(), 1, players), "begin failed")
	})

	for name, trigger := range map[string]string{
		"delete": `CREATE TRIGGER fail BEFORE DELETE ON operation_players BEGIN SELECT RAISE(ABORT, 'delete failed'); END`,
		"insert": `CREATE TRIGGER fail BEFORE INSERT ON operation_players BEGIN SELECT RAISE(ABORT, 'insert failed'); END`,
		"update": `CREATE TRIGGER fail BEFORE UPDATE ON operations BEGIN SELECT RAISE(ABORT, 'update failed'); END`,
	} {
		t.Run(name, func(t *testing.T) {
			repo := newPlayersRepo(t)
			id := storePlayerOp(t, repo, "op", "Op", "altis", "2026-01-01")
			// The delete only fires on an existing row.
			mustExec(t, repo.db, `INSERT INTO operation_players (operation_id, player_key, name_key, name) VALUES (1, 'name:old', 'old', 'Old')`)
			mustExec(t, repo.db, trigger)
			assert.ErrorContains(t, repo.ReplaceOperationPlayers(t.Context(), id, players), name+" failed")

			var n int
			require.NoError(t, repo.db.QueryRow(`SELECT COUNT(*) FROM operation_players`).Scan(&n))
			assert.Equal(t, 1, n, "a failed replace leaves the old rows")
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
		_, err = repo.Count(t.Context(), Filter{})
		assert.Error(t, err)
	})

	t.Run("unreadable rows", func(t *testing.T) {
		repo := newPlayersRepo(t)
		id := storePlayerOp(t, repo, "op", "Op", "altis", "2026-01-01")
		mustExec(t, repo.db, `DROP TABLE operation_players`)
		mustExec(t, repo.db, `CREATE TABLE operation_players (
			operation_id INTEGER, player_key TEXT, player_uid TEXT, name_key TEXT, name TEXT, side TEXT, role TEXT,
			group_name TEXT, kills INTEGER, vehicle_kills INTEGER, team_kills INTEGER, deaths INTEGER)`)
		mustExec(t, repo.db, `INSERT INTO operation_players VALUES (`+itoa(id)+`, 'name:ghost', '', 'ghost', NULL, '', '', '', 0, 0, 0, 0)`)

		_, err := repo.SearchPlayers(t.Context(), "ghost", 10)
		assert.ErrorContains(t, err, "converting NULL to string")
		_, err = repo.GetPlayerProfile(t.Context(), "", "ghost")
		assert.ErrorContains(t, err, "converting NULL to string")
	})

	t.Run("delete fails before the recording is removed", func(t *testing.T) {
		repo := newPlayersRepo(t)
		id := storePlayerOp(t, repo, "op", "Op", "altis", "2026-01-01")
		mustExec(t, repo.db, `INSERT INTO operation_players (operation_id, player_key, name_key, name) VALUES (`+itoa(id)+`, 'name:n', 'n', 'N')`)
		mustExec(t, repo.db, `CREATE TRIGGER fail BEFORE DELETE ON operation_players BEGIN SELECT RAISE(ABORT, 'players delete failed'); END`)
		assert.ErrorContains(t, repo.Delete(t.Context(), id), "players delete failed")
		_, err := repo.GetByID(t.Context(), itoa(id))
		assert.NoError(t, err, "the recording stays when its players cannot be removed")

		replacement := &Operation{WorldName: "altis", MissionName: "Op", Filename: "op", Date: "2026-01-02"}
		assert.ErrorContains(t, repo.StoreReplacingByFilename(t.Context(), replacement), "players delete failed")
	})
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

func TestMigrationV17PlayerIndex(t *testing.T) {
	path := filepath.Join(t.TempDir(), "operations.db")
	repo, err := NewRepoOperation(path)
	require.NoError(t, err)
	mustExec(t, repo.db, `DELETE FROM version WHERE db >= 17`)
	mustExec(t, repo.db, `CREATE TRIGGER block_v17 BEFORE INSERT ON version WHEN NEW.db = 17
		BEGIN SELECT RAISE(ABORT, 'blocked migration'); END`)
	require.ErrorContains(t, repo.migration(), "blocked migration")
	mustExec(t, repo.db, `DROP TRIGGER block_v17`)
	require.NoError(t, repo.Close())

	// Rerunning over the existing column and table completes the migration.
	repo, err = NewRepoOperation(path)
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, repo.Close()) })
	var version int
	require.NoError(t, repo.db.QueryRow(`SELECT MAX(db) FROM version`).Scan(&version))
	assert.Equal(t, 17, version)
	assert.True(t, repo.hasColumn("operations", "player_index_revision"))
}

func TestPlaceholders(t *testing.T) {
	assert.Equal(t, "?", placeholders(1))
	assert.Equal(t, "?,?,?", placeholders(3))
}

func itoa(n int64) string {
	return strconv.FormatInt(n, 10)
}
