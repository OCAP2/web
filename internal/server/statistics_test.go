package server

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"

	"github.com/mattn/go-sqlite3"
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
	require.NoError(t, repo.ReplaceOperationPlayers(ctx, first, "Maker", PlayerIndexOptions{}, firstStats, []OperationPlayer{
		{UID: "76561190000000001", Name: "Alice", Role: "SL", Group: "Alpha", Kills: 2, TeamKills: 1,
			Combat: &PlayerCombat{Shots: intPointer(10), Hits: 3, TeamHits: 1}},
		{Name: "Bob", Role: "Medic", Group: "Bravo", Deaths: 1,
			Combat: &PlayerCombat{Hits: 1}},
	}))
	require.NoError(t, repo.ReplaceOperationPlayers(ctx, second, "Maker", PlayerIndexOptions{}, secondStats, []OperationPlayer{
		{UID: "76561190000000001", Name: "Alice", Role: "SL", Group: "Alpha", Kills: 1, Deaths: 1,
			Medical: &PlayerMedical{Samples: 4, Incapacitations: 2}, Combat: &PlayerCombat{Shots: intPointer(5), Hits: 2, TeamHits: 2}},
	}))
	require.NoError(t, repo.ReplaceOperationPlayers(ctx, pending, "Ignored", PlayerIndexOptions{}, IndexedMissionStatistics{}, []OperationPlayer{
		{Name: "Ignored", Role: "Ignored", Kills: 99, Combat: &PlayerCombat{Shots: intPointer(99), Hits: 99}},
	}))

	got, err := repo.ArchiveStatistics(ctx)
	require.NoError(t, err)
	assert.Equal(t, 2, got.Recordings)
	assert.Equal(t, 2, got.IndexedRecordings)
	assert.Equal(t, 2, got.PlayerRecordings)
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
	require.NoError(t, repo.ReplaceOperationPlayers(t.Context(), id, "Builder", PlayerIndexOptions{}, IndexedMissionStatistics{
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
	assert.True(t, mission.PlaybackReady)
	archive, err := repo.ArchiveStatistics(ctx)
	require.NoError(t, err)
	assert.Equal(t, 1, archive.Recordings)
	assert.Zero(t, archive.IndexedRecordings)
	assert.Zero(t, archive.PlayerRecordings)

	// A pending refresh can retain player rows that still contribute to the totals.
	other := storePlayerOp(t, repo, "partial", "Partial", "Altis", "2026-02-02")
	require.NoError(t, repo.ReplaceOperationPlayers(ctx, other, "", PlayerIndexOptions{Incomplete: true}, IndexedMissionStatistics{}, []OperationPlayer{
		{Name: "Alpha", Kills: 10}, {Name: "Bravo"},
	}))
	archive, err = repo.ArchiveStatistics(ctx)
	require.NoError(t, err)
	assert.Equal(t, 2, archive.Recordings)
	assert.Zero(t, archive.IndexedRecordings)
	assert.Equal(t, 1, archive.PlayerRecordings)
	assert.Equal(t, 2, archive.Appearances)
	assert.Equal(t, 10, archive.Kills)
}

func TestMissionStatisticsMarksLiveRecordingUnavailableForPlayback(t *testing.T) {
	repo := newPlayersRepo(t)
	id := storePlayerOp(t, repo, "live", "Live", "Altis", "2026-02-01")
	mustExec(t, repo.db, "UPDATE operations SET conversion_status = 'streaming' WHERE id = "+itoa(id))

	mission, err := repo.MissionStatistics(t.Context(), id)
	require.NoError(t, err)
	assert.False(t, mission.IndexReady)
	assert.False(t, mission.PlaybackReady)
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
	require.NoError(t, repo.ReplaceOperationPlayers(t.Context(), id, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, []OperationPlayer{{Name: "Alice"}}))
	mustExec(t, repo.db, "UPDATE operation_players SET combat_json = '{' WHERE operation_id = "+itoa(id))
	_, err = repo.ArchiveStatistics(t.Context())
	assert.Error(t, err)
}

func floatPointer(value float64) *float64 { return &value }

func TestStatisticsDistanceAveragesAreWeightedBySampleCount(t *testing.T) {
	acc := map[string]*weaponAccumulator{}
	mergeIndexedStatistics(acc, map[string]*assetAccumulator{}, IndexedMissionStatistics{Weapons: []IndexedWeapon{
		{Name: "MX", HitDistanceCount: 3, HitDistanceTotal: 90},
		{Name: "MX", HitDistanceCount: 1, HitDistanceTotal: 100},
	}})
	weapons := sortedStatisticsWeapons(acc)
	require.Len(t, weapons, 1)
	require.NotNil(t, weapons[0].AverageHitDistance)
	assert.Equal(t, 47.5, *weapons[0].AverageHitDistance)
}

func TestStatisticsOrderingTieBreakersAndEmptyLabels(t *testing.T) {
	weapons := map[string]*weaponAccumulator{
		"z": {name: "Zulu", hits: 2},
		"a": {name: "Alpha", hits: 2},
		"b": {name: "Bravo", kills: 1},
		"c": {name: "Charlie", hits: 3},
	}
	assert.Equal(t, []string{"Bravo", "Charlie", "Alpha", "Zulu"}, weaponNames(sortedStatisticsWeapons(weapons)))

	assets := map[string]*assetAccumulator{
		"z": {name: "Zulu", className: "B", count: 1},
		"a": {name: "Alpha", className: "Z", count: 1},
		"b": {name: "Alpha", className: "A", count: 1},
	}
	assert.Equal(t, []StatisticsAsset{
		{Name: "Alpha", ClassName: "A", Count: 1},
		{Name: "Alpha", ClassName: "Z", Count: 1},
		{Name: "Zulu", ClassName: "B", Count: 1},
	}, sortedStatisticsAssets(assets))

	counts := map[string]*countAccumulator{
		"z": {name: "Zulu", count: 1}, "a": {name: "Alpha", count: 1},
	}
	assert.Equal(t, []StatisticsCount{{Name: "Alpha", Count: 1}, {Name: "Zulu", Count: 1}}, sortedStatisticsCounts(counts, true))

	mergedWeapons := map[string]*weaponAccumulator{}
	mergedAssets := map[string]*assetAccumulator{}
	mergeIndexedStatistics(mergedWeapons, mergedAssets, IndexedMissionStatistics{
		Weapons: []IndexedWeapon{{Name: "  "}, {Name: "MX", HitDistanceCount: 0, KillDistanceCount: 0}},
		Assets:  []StatisticsAsset{{}, {Name: "Truck"}},
	})
	require.Len(t, mergedWeapons, 1)
	require.Len(t, mergedAssets, 1)
	assert.Nil(t, sortedStatisticsWeapons(mergedWeapons)[0].AverageHitDistance)
	assert.Nil(t, sortedStatisticsWeapons(mergedWeapons)[0].AverageKillDistance)
}

func weaponNames(weapons []StatisticsWeapon) []string {
	names := make([]string, len(weapons))
	for i, weapon := range weapons {
		names[i] = weapon.Name
	}
	return names
}

func TestStatisticsMonthRejectsUnsupportedDates(t *testing.T) {
	assert.Equal(t, "", statisticsMonth(""))
	assert.Equal(t, "", statisticsMonth("not-a-date"))
}

func TestStatisticsDatabaseFailuresAreReturned(t *testing.T) {
	db, err := sql.Open("sqlite3", ":memory:")
	require.NoError(t, err)
	repo := &RepoOperation{db: db}
	_, err = repo.ArchiveStatistics(t.Context())
	assert.Error(t, err, "archive query should report a missing schema")
	_, err = repo.MissionStatistics(t.Context(), 1)
	assert.Error(t, err, "mission query should report a missing schema")
	require.NoError(t, db.Close())
	_, err = repo.ArchiveStatistics(t.Context())
	assert.Error(t, err, "archive should report a failed read transaction")
	_, err = repo.MissionStatistics(t.Context(), 1)
	assert.Error(t, err, "mission should report a failed read transaction")
}

func TestStatisticsReturnsPlayerQueryFailure(t *testing.T) {
	repo := newPlayersRepo(t)
	id := storePlayerOp(t, repo, "missing-index-table", "Mission", "Altis", "2026-02-01")
	mustExec(t, repo.db, "DROP TABLE operation_players")
	archive, err := repo.ArchiveStatistics(t.Context())
	require.ErrorContains(t, err, "no such table: operation_players")
	assert.Nil(t, archive)
	mission, err := repo.MissionStatistics(t.Context(), id)
	require.ErrorContains(t, err, "no such table: operation_players")
	assert.Nil(t, mission)
}

// Keep the temporary view and its read function on the same connection as
// the repository's queries to exercise row errors through SQLite.
func installStatisticsReadFailure(t *testing.T, repo *RepoOperation, read func(int64) (any, error), view string) {
	t.Helper()
	repo.db.SetMaxOpenConns(1)
	conn, err := repo.db.Conn(t.Context())
	require.NoError(t, err)
	defer conn.Close()
	require.NoError(t, conn.Raw(func(driverConn any) error {
		return driverConn.(*sqlite3.SQLiteConn).RegisterFunc("stats_read", read, false)
	}))
	_, err = conn.ExecContext(t.Context(), view)
	require.NoError(t, err)
}

func TestArchiveStatisticsReturnsScanAndIterationErrors(t *testing.T) {
	for _, test := range []struct {
		name, wantErr string
		read          func(int64) (any, error)
	}{
		{name: "scan", wantErr: "converting driver.Value type float64", read: func(int64) (any, error) { return 1.5, nil }},
		{name: "iteration", wantErr: "synthetic archive read failure", read: func(id int64) (any, error) {
			if id == 2 {
				return nil, errors.New("synthetic archive read failure")
			}
			return id, nil
		}},
	} {
		t.Run(test.name, func(t *testing.T) {
			repo := newPlayersRepo(t)
			storePlayerOp(t, repo, "first", "First", "Altis", "2026-02-01")
			storePlayerOp(t, repo, "second", "Second", "Altis", "2026-02-02")
			installStatisticsReadFailure(t, repo, test.read, `CREATE TEMP VIEW operations AS
				SELECT id, world_name, date, mission_duration, mission_author,
					statistics_json, stats_read(id) AS player_index_revision, 0 AS player_index_incomplete, conversion_status
				FROM main.operations`)
			archive, err := repo.ArchiveStatistics(t.Context())
			require.ErrorContains(t, err, test.wantErr)
			assert.Nil(t, archive)
		})
	}
}

func TestStatisticsReturnsPlayerRowErrors(t *testing.T) {
	for _, test := range []struct {
		name, wantErr string
		read          func(int64) (any, error)
	}{
		{name: "scan", wantErr: "converting driver.Value type float64", read: func(int64) (any, error) { return 1.5, nil }},
		{name: "iteration", wantErr: "synthetic player read failure", read: func(kills int64) (any, error) {
			if kills == 2 {
				return nil, errors.New("synthetic player read failure")
			}
			return kills, nil
		}},
	} {
		t.Run(test.name, func(t *testing.T) {
			repo := newPlayersRepo(t)
			id := storePlayerOp(t, repo, "mission", "Mission", "Altis", "2026-02-01")
			require.NoError(t, repo.ReplaceOperationPlayers(t.Context(), id, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, []OperationPlayer{
				{Name: "Alpha", Kills: 1}, {Name: "Bravo", Kills: 2},
			}))
			// Give both queries their read order without a sort which would
			// evaluate the failing row during the initial SQLite step.
			mustExec(t, repo.db, `CREATE INDEX stats_by_name ON operation_players(operation_id, name_key, player_key);
				CREATE INDEX stats_by_role ON operation_players(operation_id, role, group_name, player_key)`)
			installStatisticsReadFailure(t, repo, test.read, `CREATE TEMP VIEW operation_players AS
				SELECT operation_id, player_key, name_key, player_uid, name, side, role, group_name,
					stats_read(kills) AS kills, vehicle_kills, team_kills, deaths, medical_samples, incapacitations, combat_json
				FROM main.operation_players`)
			archive, err := repo.ArchiveStatistics(t.Context())
			require.ErrorContains(t, err, test.wantErr)
			assert.Nil(t, archive)
			mission, err := repo.MissionStatistics(t.Context(), id)
			require.ErrorContains(t, err, test.wantErr)
			assert.Nil(t, mission)
		})
	}
}

func TestUploadRejectsNonFiniteDurationAndStatisticsToleratesBadRows(t *testing.T) {
	s := newRedactionServer(t)

	for _, raw := range []string{"+Inf", "-Inf", "NaN", "-10"} {
		t.Run("reject "+raw, func(t *testing.T) {
			var body bytes.Buffer
			form := multipart.NewWriter(&body)
			for k, v := range map[string]string{
				"secret": redactionSecret, "filename": "bad_dur.json", "worldName": "altis",
				"missionName": "Bad Duration", "missionDuration": raw,
			} {
				require.NoError(t, form.WriteField(k, v))
			}
			part, err := form.CreateFormFile("file", "bad_dur.json")
			require.NoError(t, err)
			_, err = part.Write([]byte(`{"worldName":"altis","missionName":"Bad Duration","events":[]}`))
			require.NoError(t, err)
			require.NoError(t, form.Close())

			req := httptest.NewRequest(http.MethodPost, "/ocap/api/v1/operations/add", &body)
			req.Header.Set("Content-Type", form.FormDataContentType())
			rec := s.serve(req)
			assert.Equal(t, http.StatusBadRequest, rec.Code, "duration %q must be rejected", raw)
		})
	}

	// Simulate pre-existing rows with valid and non-finite (+Inf / negative) durations.
	goodID := storePlayerOp(t, s.repo, "good_dur", "Good Duration", "altis", "2026-02-01")
	require.NoError(t, s.repo.UpdateMissionDuration(t.Context(), goodID, 120))
	require.NoError(t, s.repo.ReplaceOperationPlayers(t.Context(), goodID, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, []OperationPlayer{
		{Name: "Pat", Kills: 1},
	}))
	badID := storePlayerOp(t, s.repo, "inf_dur", "Inf Duration", "altis", "2026-02-02")
	mustExec(t, s.repo.db, "UPDATE operations SET mission_duration = 9e999 WHERE id = "+strconv.FormatInt(badID, 10))
	require.NoError(t, s.repo.ReplaceOperationPlayers(t.Context(), badID, "Pat", PlayerIndexOptions{}, IndexedMissionStatistics{}, []OperationPlayer{
		{Name: "Viper", Kills: 1},
	}))

	archiveRec := s.get("/ocap/api/v1/statistics", "")
	require.Equal(t, http.StatusOK, archiveRec.Code)
	var archive ArchiveStatistics
	require.NoError(t, json.Unmarshal(archiveRec.Body.Bytes(), &archive))
	assert.Equal(t, 120.0, archive.DurationSeconds)

	missionRec := s.get("/ocap/api/v1/operations/"+strconv.FormatInt(badID, 10)+"/statistics", "")
	require.Equal(t, http.StatusOK, missionRec.Code)
	var mission MissionStatistics
	require.NoError(t, json.Unmarshal(missionRec.Body.Bytes(), &mission))
	assert.Equal(t, 0.0, mission.MissionDuration)
	require.Len(t, mission.Players, 1)
	assert.Equal(t, 0.0, mission.Players[0].MissionDuration)

	profileRec := s.get("/ocap/api/v1/players/profile?name=Pat", "")
	require.Equal(t, http.StatusOK, profileRec.Code)
	var profile PlayerProfile
	require.NoError(t, json.Unmarshal(profileRec.Body.Bytes(), &profile))
	require.Len(t, profile.AuthoredRecordings, 1)
	assert.Equal(t, badID, profile.AuthoredRecordings[0].OperationID)
	assert.Equal(t, 0.0, profile.AuthoredRecordings[0].MissionDuration)

	opsRec := s.get("/ocap/api/v1/operations", "")
	require.Equal(t, http.StatusOK, opsRec.Code)
	var ops []Operation
	require.NoError(t, json.Unmarshal(opsRec.Body.Bytes(), &ops))
	require.Len(t, ops, 2)

	// The duration sort and its page cursor read the bad row as the zero it
	// reports, so the second page continues with it in either direction.
	for dir, want := range map[string][]int64{"desc": {goodID, badID}, "asc": {badID, goodID}} {
		t.Run("duration pages "+dir, func(t *testing.T) {
			path := "/ocap/api/v1/operations?sort=duration&dir=" + dir + "&limit=1"
			first := s.get(path, "")
			require.Equal(t, http.StatusOK, first.Code)
			assert.Equal(t, "2", first.Header().Get(totalCountHeader))
			var page []Operation
			require.NoError(t, json.Unmarshal(first.Body.Bytes(), &page))
			require.Len(t, page, 1)
			cursor := first.Header().Get(nextCursorHeader)
			require.NotEmpty(t, cursor)

			second := s.get(path+"&after="+cursor, "")
			require.Equal(t, http.StatusOK, second.Code)
			var next []Operation
			require.NoError(t, json.Unmarshal(second.Body.Bytes(), &next))
			require.Len(t, next, 1)
			assert.Equal(t, want, []int64{page[0].ID, next[0].ID})
		})
	}

	// A duration inferred from an accepted copy repairs the bad row as it would
	// a missing one, and does not replace a duration already stored.
	duration := func(id int64) float64 {
		op, err := s.repo.GetByID(t.Context(), strconv.FormatInt(id, 10))
		require.NoError(t, err)
		return op.MissionDuration
	}
	players := []OperationPlayer{{Name: "Viper", Kills: 1}}
	require.NoError(t, s.repo.ReplaceOperationPlayers(t.Context(), badID, "Pat", PlayerIndexOptions{MissionDuration: 30}, IndexedMissionStatistics{}, players))
	assert.Equal(t, 30.0, duration(badID))
	require.NoError(t, s.repo.ReplaceOperationPlayers(t.Context(), badID, "Pat", PlayerIndexOptions{MissionDuration: 45}, IndexedMissionStatistics{}, players))
	assert.Equal(t, 30.0, duration(badID))

	// A fallback copy indexes a recording never indexed before, but its
	// duration waits for the better copy.
	fallbackID := storePlayerOp(t, s.repo, "fallback_dur", "Fallback Duration", "altis", "2026-02-03")
	mustExec(t, s.repo.db, "UPDATE operations SET mission_duration = 0 WHERE id = "+strconv.FormatInt(fallbackID, 10))
	require.NoError(t, s.repo.ReplaceOperationPlayers(t.Context(), fallbackID, "Pat", PlayerIndexOptions{Fallback: true, MissionDuration: 120}, IndexedMissionStatistics{}, players))
	assert.Zero(t, duration(fallbackID))
	require.NoError(t, s.repo.ReplaceOperationPlayers(t.Context(), fallbackID, "Pat", PlayerIndexOptions{MissionDuration: 1800}, IndexedMissionStatistics{}, players))
	assert.Equal(t, 1800.0, duration(fallbackID))
}

func TestOperationsFilenameQueryIsUnambiguousForNumericFilenames(t *testing.T) {
	s := newRedactionServer(t)

	// Insert ID 73 with a different filename and ID 80 whose stored filename is "73".
	mustExec(t, s.repo.db, `
		INSERT INTO operations (id, world_name, mission_name, mission_duration, filename, date, tag, storage_format, conversion_status)
		VALUES (73, 'altis', 'Operation 73', 600, 'other_op', '2026-02-01', 'TvT', 'json', 'completed'),
		       (80, 'stratis', 'Numeric Filename', 900, '73', '2026-02-02', 'Coop', 'json', 'completed')`)
	require.NoError(t, s.repo.ReplaceOperationPlayers(t.Context(), 80, "Author 80", PlayerIndexOptions{}, IndexedMissionStatistics{}, []OperationPlayer{
		{Name: "Alpha", Kills: 2},
	}))

	rec := s.get("/ocap/api/v1/operations?filename=73", "")
	require.Equal(t, http.StatusOK, rec.Code)
	var ops []Operation
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &ops))
	require.Len(t, ops, 1)
	assert.Equal(t, int64(80), ops[0].ID)
	assert.Equal(t, "73", ops[0].Filename)

	statsRec := s.get("/ocap/api/v1/operations/"+strconv.FormatInt(ops[0].ID, 10)+"/statistics", "")
	require.Equal(t, http.StatusOK, statsRec.Code)
	var stats MissionStatistics
	require.NoError(t, json.Unmarshal(statsRec.Body.Bytes(), &stats))
	assert.Equal(t, int64(80), stats.OperationID)
	assert.Equal(t, "Author 80", stats.Author)
	assert.True(t, stats.IndexReady)
}
