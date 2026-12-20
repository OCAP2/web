package server

import (
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/go-fuego/fuego"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func leaderboardContext(params map[string]string, tags ...string) *fuego.MockContext[any, PlayerLeaderboardParams] {
	ctx := fuego.NewMockContext[any](nil, PlayerLeaderboardParams{})
	for name, value := range params {
		ctx.SetQueryParam(name, value)
	}
	for i, tag := range tags {
		if i == 0 {
			ctx.SetQueryParam("tag", tag)
		} else {
			ctx.UrlValues.Add("tag", tag)
		}
	}
	return ctx
}

func storeLeaderboardPlayer(t *testing.T, repo *RepoOperation, filename, mission, date, tag string, players []OperationPlayer) int64 {
	t.Helper()
	id := storePlayerOp(t, repo, filename, mission, "altis", date)
	require.NoError(t, editMetadata(t.Context(), repo, id, mission, tag, date))
	require.NoError(t, repo.ReplaceOperationPlayers(t.Context(), id, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, players))
	return id
}

func TestPlayerLeaderboardFiltersAndRatios(t *testing.T) {
	repo := newPlayersRepo(t)
	alice := PlayerKey("76561190000000001", "Alice")
	firstCombat := &PlayerCombat{Shots: intPointer(20), Hits: 10, TeamHits: 2}
	secondCombat := &PlayerCombat{Hits: 4, TeamHits: 1}
	storeLeaderboardPlayer(t, repo, "first", "First", "2026-01-01", "MOD", []OperationPlayer{
		{UID: "76561190000000001", Name: "Alice", OtherNames: []string{"Yethe"}, Kills: 4, Deaths: 2, TeamKills: 1, VehicleKills: 1, Combat: firstCombat},
		{Name: "Zero", Combat: &PlayerCombat{Shots: intPointer(0)}},
		{Name: "No combat"},
	})
	storeLeaderboardPlayer(t, repo, "second", "Second", "2026-02-01", "WW2", []OperationPlayer{
		{UID: "76561190000000001", Name: "ALICE", Kills: 2, Deaths: 1, TeamKills: 1, Combat: secondCombat},
		{Name: "Bravo", Kills: 6, Deaths: 2, Combat: &PlayerCombat{Shots: intPointer(10), Hits: 5}},
	})
	pending := storeLeaderboardPlayer(t, repo, "pending", "Pending", "2026-03-01", "MOD", []OperationPlayer{
		{UID: "76561190000000001", Name: "Alice", Kills: 90},
	})
	mustExec(t, repo.db, `UPDATE operations SET conversion_status = 'pending' WHERE id = `+itoa(pending))
	handler := &Handler{repoOperation: repo}

	t.Run("all tags aggregate alias matches across selected tags", func(t *testing.T) {
		page, err := handler.GetPlayerLeaderboard(leaderboardContext(map[string]string{"q": "Yeth", "sort": "kills", "dir": "desc"}, "mod", "WW2", "MOD"))
		require.NoError(t, err)
		require.Equal(t, 1, page.Total)
		require.Len(t, page.Players, 1)
		player := page.Players[0]
		assert.Equal(t, alice, PlayerKey(player.UID, player.Name))
		assert.Equal(t, "ALICE", player.Name)
		assert.Equal(t, 2, player.Missions)
		assert.Equal(t, 6, player.Kills)
		assert.Equal(t, 3, player.Deaths)
		assert.Equal(t, 2, player.TeamKills)
		assert.Equal(t, 1, player.VehicleKills)
		require.NotNil(t, player.Combat)
		require.NotNil(t, player.Combat.Shots)
		assert.Equal(t, 20, *player.Combat.Shots)
		assert.Equal(t, 14, player.Combat.Hits)
		assert.Equal(t, 3, player.Combat.TeamHits)
		assert.InDelta(t, 10.0/20*100, *player.Accuracy, 0.0001)
		assert.InDelta(t, 4.0/20*100, *player.KillRate, 0.0001)
		assert.Equal(t, 2.0, *player.KD)
		assert.Equal(t, 3.0, *player.KillsPerMission)
		assert.Equal(t, "2026-02-01", player.LastPlayed)
	})

	t.Run("default page includes all identities without exposing identity key", func(t *testing.T) {
		page, err := handler.GetPlayerLeaderboard(leaderboardContext(nil))
		require.NoError(t, err)
		assert.Equal(t, 4, page.Total)
		assert.Len(t, page.Players, 4)
		assert.NotContains(t, mustJSON(t, page), `"player_key"`)
	})

	t.Run("tag and query only match players from those exact tagged recordings", func(t *testing.T) {
		page, err := handler.GetPlayerLeaderboard(leaderboardContext(map[string]string{"q": "lice"}, "WW2"))
		require.NoError(t, err)
		require.Equal(t, 1, page.Total)
		assert.Equal(t, 1, page.Players[0].Missions)
		assert.Equal(t, 2, page.Players[0].Kills)
		assert.Nil(t, page.Players[0].Accuracy, "a mission without shot data must not contribute ratios")
		require.NotNil(t, page.Players[0].Combat)
		assert.Equal(t, 4, page.Players[0].Combat.Hits, "total observed hits remain available")
	})

	t.Run("a retired tag does not hide the selected available tags", func(t *testing.T) {
		page, err := handler.GetPlayerLeaderboard(leaderboardContext(nil, "MOD", "UNKNOWN"))
		require.NoError(t, err)
		assert.Equal(t, 3, page.Total)
		assert.Equal(t, 1, page.Recordings)
		assert.Equal(t, 1, page.IndexedRecordings)
	})

	t.Run("only ratios with denominators are returned", func(t *testing.T) {
		page, err := handler.GetPlayerLeaderboard(leaderboardContext(nil))
		require.NoError(t, err)
		var zero, noCombat *PlayerLeaderboardEntry
		for i := range page.Players {
			switch page.Players[i].Name {
			case "Zero":
				zero = &page.Players[i]
			case "No combat":
				noCombat = &page.Players[i]
			}
		}
		require.NotNil(t, zero)
		assert.Nil(t, zero.Accuracy)
		assert.Nil(t, zero.KillRate)
		require.NotNil(t, zero.Combat.Shots)
		assert.Zero(t, *zero.Combat.Shots)
		require.NotNil(t, zero.KillsPerMission)
		require.NotNil(t, noCombat)
		assert.Nil(t, noCombat.Accuracy)
		assert.Nil(t, noCombat.KillRate)
		assert.Nil(t, noCombat.Combat)
	})

	t.Run("stable pagination returns total and an empty page beyond it", func(t *testing.T) {
		first, err := handler.GetPlayerLeaderboard(leaderboardContext(map[string]string{"sort": "name", "dir": "asc", "limit": "2"}))
		require.NoError(t, err)
		require.Len(t, first.Players, 2)
		assert.Equal(t, "ALICE", first.Players[0].Name)
		assert.Equal(t, 4, first.Total)
		second, err := handler.GetPlayerLeaderboard(leaderboardContext(map[string]string{"sort": "name", "dir": "asc", "limit": "2", "offset": "2"}))
		require.NoError(t, err)
		require.Len(t, second.Players, 2)
		assert.NotEqual(t, first.Players[0].Name, second.Players[0].Name)
		last, err := handler.GetPlayerLeaderboard(leaderboardContext(map[string]string{"offset": "99"}))
		require.NoError(t, err)
		assert.Empty(t, last.Players)
		assert.Equal(t, 4, last.Total)
	})

	t.Run("ratio sorts leave missing values after known values", func(t *testing.T) {
		page, err := handler.GetPlayerLeaderboard(leaderboardContext(map[string]string{"sort": "accuracy", "dir": "asc"}))
		require.NoError(t, err)
		require.NotNil(t, page.Players[0].Accuracy)
		assert.InDelta(t, 50.0, *page.Players[0].Accuracy, 0.001)
		assert.Nil(t, page.Players[len(page.Players)-1].Accuracy)
	})

	t.Run("tag with whitespace is ignored", func(t *testing.T) {
		page, err := handler.GetPlayerLeaderboard(leaderboardContext(nil, "  "))
		require.NoError(t, err)
		assert.Equal(t, 4, page.Total)
	})

	t.Run("database errors are returned", func(t *testing.T) {
		broken := newPlayersRepo(t)
		require.NoError(t, broken.Close())
		_, err := (&Handler{repoOperation: broken}).GetPlayerLeaderboard(leaderboardContext(nil))
		require.Error(t, err)
		var bad fuego.BadRequestError
		assert.False(t, errors.As(err, &bad))
	})

	t.Run("ratio rounding and invalid denominator", func(t *testing.T) {
		assert.Nil(t, ratio(1, 0, 100))
		require.NotNil(t, ratio(1, 3, 100))
		assert.True(t, math.Abs(*ratio(1, 3, 100)-33.333) < 0.01)
	})

}

func TestPlayerLeaderboardReportsStaleCoverage(t *testing.T) {
	repo := newPlayersRepo(t)
	storeLeaderboardPlayer(t, repo, "current", "Current", "2026-01-01", "MOD", []OperationPlayer{{Name: "Yethe"}})
	storePlayerOp(t, repo, "awaiting", "Awaiting index", "altis", "2026-01-02")
	handler := &Handler{repoOperation: repo}
	page, err := handler.GetPlayerLeaderboard(leaderboardContext(nil))
	require.NoError(t, err)
	assert.Equal(t, 2, page.Recordings)
	assert.Equal(t, 1, page.IndexedRecordings)
	assert.Equal(t, 1, page.Total)
}

func TestPlayerLeaderboardMatchesExactTagsWithUnicodeCaseFolding(t *testing.T) {
	repo := newPlayersRepo(t)
	storeLeaderboardPlayer(t, repo, "first", "First", "2026-01-01", "  Évac ", []OperationPlayer{{Name: "Pilot"}})
	storeLeaderboardPlayer(t, repo, "second", "Second", "2026-01-02", "évac", []OperationPlayer{{Name: "Pilot"}})
	storeLeaderboardPlayer(t, repo, "third", "Third", "2026-01-03", "Évacuation", []OperationPlayer{{Name: "Medic"}})
	handler := &Handler{repoOperation: repo}

	page, err := handler.GetPlayerLeaderboard(leaderboardContext(nil, " ÉVAC", "évac", "retired"))
	require.NoError(t, err)
	assert.Equal(t, 2, page.Recordings)
	assert.Equal(t, 2, page.IndexedRecordings)
	assert.Equal(t, 1, page.Total)
	require.Len(t, page.Players, 1)
	assert.Equal(t, "Pilot", page.Players[0].Name)
	assert.Equal(t, 2, page.Players[0].Missions)
}

func TestPlayerLeaderboardRejectsIncompleteQueryResults(t *testing.T) {
	for _, tt := range []struct {
		name, mutation, wantErr string
	}{
		{"recording counts unavailable", "DROP TABLE operations", "no such table: operations"},
		{"player query unavailable", "DROP TABLE operation_players", "no such table: operation_players"},
		{"malformed combat JSON", `UPDATE operation_players SET combat_json = '{' WHERE name = 'Second'`, "malformed JSON"},
		{"invalid persisted hit count", `UPDATE operation_players SET combat_json = '{"hits":1.5}' WHERE name = 'Second'`, "converting driver.Value"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			repo := newPlayersRepo(t)
			storeLeaderboardPlayer(t, repo, "first", "First", "2026-01-01", "COOP", []OperationPlayer{{Name: "First"}})
			storeLeaderboardPlayer(t, repo, "second", "Second", "2026-01-02", "COOP", []OperationPlayer{{Name: "Second"}})
			mustExec(t, repo.db, tt.mutation)
			handler := &Handler{repoOperation: repo}
			page, err := handler.GetPlayerLeaderboard(leaderboardContext(nil, "coop"))
			require.ErrorContains(t, err, tt.wantErr)
			assert.Nil(t, page)
		})
	}
}

func TestPlayerLeaderboardRejectsInvalidQuery(t *testing.T) {
	repo := newPlayersRepo(t)
	storeLeaderboardPlayer(t, repo, "one", "One", "2026-01-01", "MOD", []OperationPlayer{{Name: "Alice"}})
	handler := &Handler{repoOperation: repo}

	for name, params := range map[string]map[string]string{
		"sort":            {"sort": "unknown"},
		"direction":       {"dir": "sideways"},
		"limit":           {"limit": "101"},
		"bad limit":       {"limit": "many"},
		"negative offset": {"offset": "-1"},
		"bad offset":      {"offset": "later"},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := handler.GetPlayerLeaderboard(leaderboardContext(params))
			var bad fuego.BadRequestError
			require.ErrorAs(t, err, &bad)
		})
	}
	t.Run("unknown tag", func(t *testing.T) {
		page, err := handler.GetPlayerLeaderboard(leaderboardContext(nil, "UNKNOWN"))
		require.NoError(t, err)
		assert.Equal(t, &PlayerLeaderboardPage{Players: []PlayerLeaderboardEntry{}}, page)
	})
}

func TestPlayerLeaderboardSorts(t *testing.T) {
	withCombat := PlayerLeaderboardEntry{PlayerSummary: PlayerSummary{
		Name: "Bravo", Missions: 2, Kills: 4, Deaths: 2, TeamKills: 1, VehicleKills: 2,
		Combat: &PlayerCombat{Shots: intPointer(10), Hits: 5, TeamHits: 3},
	}}
	withCombat.Accuracy = ratio(5, 10, 100)
	withCombat.KillRate = ratio(4, 10, 100)
	withCombat.KD = ratio(4, 2, 1)
	withCombat.KillsPerMission = ratio(4, 2, 1)
	noCombat := PlayerLeaderboardEntry{PlayerSummary: PlayerSummary{Name: "Alpha", Missions: 1, Kills: 1}}
	for _, field := range []string{
		"missions", "shots", "hits", "kills", "deaths", "teamHits", "teamKills",
		"vehicleKills", "accuracy", "killRate", "kd", "killsPerMission",
	} {
		t.Run(field, func(t *testing.T) {
			items := []PlayerLeaderboardEntry{noCombat, withCombat}
			sortLeaderboard(items, field, "desc")
			assert.Equal(t, "Bravo", items[0].Name)
			if field == "accuracy" || field == "killRate" || field == "shots" || field == "hits" || field == "teamHits" {
				_, present := leaderboardValue(items[0], field)
				assert.True(t, present)
			}
		})
	}
	t.Run("ascending name and identity tie breakers", func(t *testing.T) {
		items := []PlayerLeaderboardEntry{{PlayerSummary: PlayerSummary{Name: "ALPHA", UID: "two"}}, {PlayerSummary: PlayerSummary{Name: "Alpha", UID: "one"}}}
		sortLeaderboard(items, "name", "asc")
		assert.Equal(t, "one", items[0].UID)
		assert.True(t, compareString("Alpha", "Bravo", "asc"))
		assert.False(t, compareString("Bravo", "Alpha", "asc"))
		assert.True(t, compareString("Bravo", "Alpha", "desc"))
	})
	t.Run("ascending numeric sort", func(t *testing.T) {
		items := []PlayerLeaderboardEntry{withCombat, noCombat}
		sortLeaderboard(items, "kills", "asc")
		assert.Equal(t, "Alpha", items[0].Name)
	})
	t.Run("case and recency break ties within an identity", func(t *testing.T) {
		upper := PlayerLeaderboardEntry{PlayerSummary: PlayerSummary{Name: "ALPHA", UID: "one", LastPlayed: "2026-01-01"}}
		lower := PlayerLeaderboardEntry{PlayerSummary: PlayerSummary{Name: "Alpha", UID: "one", LastPlayed: "2026-01-01"}}
		newer := lower
		newer.LastPlayed = "2026-01-02"
		items := []PlayerLeaderboardEntry{lower, upper, newer}
		sortLeaderboard(items, "name", "asc")
		assert.Equal(t, []PlayerLeaderboardEntry{upper, newer, lower}, items)
	})
	t.Run("all-missing ratios sort consistently", func(t *testing.T) {
		left := PlayerLeaderboardEntry{PlayerSummary: PlayerSummary{Name: "Bravo"}}
		right := PlayerLeaderboardEntry{PlayerSummary: PlayerSummary{Name: "Alpha"}}
		assert.True(t, leaderboardTie(rankOf(right, "name"), rankOf(left, "name")))
		assert.False(t, leaderboardTie(rankOf(left, "name"), rankOf(right, "name")))
		assert.False(t, leaderboardTie(rankOf(left, "name"), rankOf(left, "name")))
	})
	t.Run("all leaderboard fields expose values or absent ratios", func(t *testing.T) {
		for _, field := range []string{"missions", "shots", "hits", "kills", "deaths", "teamHits", "teamKills", "vehicleKills", "accuracy", "killRate", "kd", "killsPerMission", "bogus"} {
			_, present := leaderboardValue(withCombat, field)
			assert.Equal(t, field != "bogus", present, field)
		}
		_, present := leaderboardValue(noCombat, "accuracy")
		assert.False(t, present)
	})
}

func TestPlayerLeaderboardRouteAccessAndPrefix(t *testing.T) {
	dir := t.TempDir()
	repo, err := NewRepoOperation(filepath.Join(dir, "operations.db"))
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, repo.Close()) })
	storeLeaderboardPlayer(t, repo, "leaderboard", "Synthetic", "2026-01-01", "MOD", []OperationPlayer{
		{Name: "Alice", Kills: 2, Combat: &PlayerCombat{Shots: intPointer(4), Hits: 3}},
	})
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "markers"), 0o755))
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "ammo"), 0o755))
	markers, err := NewRepoMarker(filepath.Join(dir, "markers"))
	require.NoError(t, err)
	ammo, err := NewRepoAmmo(filepath.Join(dir, "ammo"))
	require.NoError(t, err)
	setting := Setting{
		PrefixURL: "/ocap", Secret: "synthetic-leaderboard-secret", Data: dir,
		Auth: Auth{Mode: "password", SessionTTL: time.Hour, SessionSecret: testSessionSecret},
	}
	server := fuego.NewServer(fuego.WithoutStartupMessages(), fuego.WithoutAutoGroupTags(), fuego.WithSecurity(OpenAPISecuritySchemes))
	NewHandler(server, repo, markers, ammo, setting)
	viewer, err := NewJWTManager(setting.Auth.SessionSecret, setting.Auth.SessionTTL).Create("synthetic-viewer", WithRole("viewer"))
	require.NoError(t, err)

	get := func(token string) *httptest.ResponseRecorder {
		request := httptest.NewRequest(http.MethodGet, "/ocap/api/v1/players/leaderboard?tag=mod&sort=accuracy&dir=desc", nil)
		if token != "" {
			request.Header.Set("Authorization", "Bearer "+token)
		}
		response := httptest.NewRecorder()
		server.Mux.ServeHTTP(response, request)
		return response
	}

	assert.Equal(t, http.StatusUnauthorized, get("").Code)
	response := get(viewer)
	require.Equal(t, http.StatusOK, response.Code, response.Body.String())
	var page PlayerLeaderboardPage
	require.NoError(t, json.Unmarshal(response.Body.Bytes(), &page))
	require.Equal(t, 1, page.Total)
	require.Len(t, page.Players, 1)
	assert.Equal(t, "Alice", page.Players[0].Name)
	assert.InDelta(t, 75.0, *page.Players[0].Accuracy, 0.0001)
}

func mustJSON(t *testing.T, value any) string {
	t.Helper()
	encoded, err := json.Marshal(value)
	require.NoError(t, err)
	return string(encoded)
}

// Uploads, deletions and reindexing go on while a client pages.
func TestPlayerLeaderboardPagesFollowTheLastPlayer(t *testing.T) {
	repo := newTestRepo(t)
	handler := &Handler{repoOperation: repo}
	player := func(name string, kills int) OperationPlayer {
		return OperationPlayer{Name: name, Kills: kills}
	}
	storeLeaderboardPlayer(t, repo, "one", "One", "2026-01-01", "COOP", []OperationPlayer{
		player("Alpha", 9), player("Bravo", 8), player("Charlie", 7), player("Delta", 6), player("Echo", 5), player("Foxtrot", 5),
	})
	leader := storeLeaderboardPlayer(t, repo, "two", "Two", "2026-01-02", "COOP", []OperationPlayer{player("Golf", 20)})
	read := func(after string) *PlayerLeaderboardPage {
		page, err := handler.GetPlayerLeaderboard(leaderboardContext(map[string]string{"limit": "2", "after": after}))
		require.NoError(t, err)
		return page
	}
	names := func(page *PlayerLeaderboardPage) (names []string) {
		for _, p := range page.Players {
			names = append(names, p.Name)
		}
		return names
	}
	first := read("")
	assert.Equal(t, []string{"Golf", "Alpha"}, names(first))
	assert.Equal(t, 7, first.Total)

	// Echo would rank first now, and the last player read is followed by one
	// fewer.
	storeLeaderboardPlayer(t, repo, "three", "Three", "2026-01-03", "COOP", []OperationPlayer{player("Echo", 90), player("Hotel", 80)})
	require.NoError(t, repo.Delete(t.Context(), leader))
	second := read(first.NextCursor)
	assert.Equal(t, []string{"Bravo", "Charlie"}, names(second))
	assert.Equal(t, 6, second.Total)
	third := read(second.NextCursor)
	assert.Equal(t, []string{"Delta", "Echo"}, names(third))
	last := read(third.NextCursor)
	assert.Equal(t, []string{"Foxtrot"}, names(last))
	assert.Empty(t, last.NextCursor)
	assert.Equal(t, []string{"Echo", "Hotel"}, names(read("")), "a new read ranks every recording")

	for _, after := range []string{"!", "bm90IGpzb24", first.NextCursor} {
		_, err := handler.GetPlayerLeaderboard(leaderboardContext(map[string]string{"sort": "deaths", "after": after}))
		var refused fuego.BadRequestError
		require.ErrorAs(t, err, &refused, after)
	}

	for _, view := range []string{`CREATE TEMP VIEW operations AS SELECT 1 AS unrelated`, `DROP VIEW temp.operations; CREATE TEMP VIEW operations AS SELECT 1 AS id`} {
		breakQueries(t, repo, view)
		_, err := handler.GetPlayerLeaderboard(leaderboardContext(nil))
		require.ErrorContains(t, err, "no such column")
	}
}
