package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/OCAP2/extension/v5/pkg/core"
	"github.com/OCAP2/web/internal/ingestion"
	"github.com/go-fuego/fuego"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// recordingIndexer records the recordings it is asked to index.
type recordingIndexer struct {
	calls []string
	err   error
}

func (r *recordingIndexer) IndexPlayersFor(_ context.Context, op Operation) error {
	r.calls = append(r.calls, op.Filename)
	return r.err
}

// listContext builds a recording list request with these query parameters.
func listContext(params map[string]string) *fuego.MockContext[any, Filter] {
	c := fuego.NewMockContext[any](nil, Filter{})
	for k, v := range params {
		c.SetQueryParam(k, v)
	}
	return c
}

func TestGetOperationsPaging(t *testing.T) {
	repo := newPlayersRepo(t)
	for _, op := range []*Operation{
		{WorldName: "altis", MissionName: "One", Filename: "one", Date: "2026-01-01"},
		{WorldName: "stratis", MissionName: "Two", Filename: "two", Date: "2026-01-02"},
		{WorldName: "chernarus_summer", MissionName: "Three", Filename: "three", Date: "2026-01-03"},
	} {
		require.NoError(t, repo.Store(t.Context(), op))
	}
	mapsDir := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(mapsDir, "chernarus_summer"), 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(mapsDir, "chernarus_summer", "meta.json"), []byte(`{"displayName":"Chernarus (Summer)"}`), 0o644))
	h := &Handler{repoOperation: repo, setting: Setting{Maps: mapsDir}}

	t.Run("without limit every match is returned and counted", func(t *testing.T) {
		c := listContext(nil)
		ops, err := h.GetOperations(c)
		require.NoError(t, err)
		assert.Len(t, ops, 3)
		assert.Equal(t, "3", c.Header("X-Total-Count"))
	})

	t.Run("a page carries the total of all pages", func(t *testing.T) {
		c := listContext(map[string]string{"sort": "date", "dir": "desc", "limit": "2", "offset": "1"})
		ops, err := h.GetOperations(c)
		require.NoError(t, err)
		require.Len(t, ops, 2)
		assert.Equal(t, "two", ops[0].Filename)
		assert.Equal(t, "one", ops[1].Filename)
		assert.Equal(t, "3", c.Header("X-Total-Count"))
	})

	t.Run("a full page carries the cursor of the next", func(t *testing.T) {
		c := listContext(map[string]string{"sort": "date", "dir": "desc", "limit": "2"})
		ops, err := h.GetOperations(c)
		require.NoError(t, err)
		require.Len(t, ops, 2)
		next := c.Header("X-Next-Cursor")
		require.NotEmpty(t, next)

		c = listContext(map[string]string{"sort": "date", "dir": "desc", "limit": "2", "after": next})
		ops, err = h.GetOperations(c)
		require.NoError(t, err)
		require.Len(t, ops, 1)
		assert.Equal(t, "one", ops[0].Filename)
		assert.Equal(t, "3", c.Header("X-Total-Count"), "the total counts every page")
		assert.Empty(t, c.Header("X-Next-Cursor"), "the last page has none")
	})

	t.Run("an after that is no cursor is a bad request", func(t *testing.T) {
		_, err := h.GetOperations(listContext(map[string]string{"limit": "2", "after": "not a cursor"}))
		var bad fuego.BadRequestError
		require.ErrorAs(t, err, &bad)
	})

	t.Run("worlds may repeat and be comma-separated", func(t *testing.T) {
		c := listContext(map[string]string{"world": "altis, ,"})
		c.UrlValues.Add("world", "STRATIS")
		ops, err := h.GetOperations(c)
		require.NoError(t, err)
		assert.Len(t, ops, 2)
	})

	t.Run("q matches installed world display names", func(t *testing.T) {
		c := listContext(map[string]string{"q": " summer) "})
		ops, err := h.GetOperations(c)
		require.NoError(t, err)
		require.Len(t, ops, 1)
		assert.Equal(t, "three", ops[0].Filename)
	})

	t.Run("player limits the list to their recordings", func(t *testing.T) {
		require.NoError(t, repo.ReplaceOperationPlayers(t.Context(), 2, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, []OperationPlayer{{Name: "Nosey"}}))
		c := listContext(map[string]string{"player": "nosey"})
		ops, err := h.GetOperations(c)
		require.NoError(t, err)
		require.Len(t, ops, 1)
		assert.Equal(t, "two", ops[0].Filename)
	})

	t.Run("tagExact selects one tag exactly", func(t *testing.T) {
		require.NoError(t, repo.UpdateOperation(t.Context(), 1, "One", "COOP", "2026-01-01", nil, nil))
		require.NoError(t, repo.UpdateOperation(t.Context(), 2, "Two", "COOP-training", "2026-01-02", nil, nil))
		ops, err := h.GetOperations(listContext(map[string]string{"tagExact": "COOP"}))
		require.NoError(t, err)
		require.Len(t, ops, 1)
		assert.Equal(t, "one", ops[0].Filename)
	})

	t.Run("playerUid limits the list to that player's recordings", func(t *testing.T) {
		require.NoError(t, repo.ReplaceOperationPlayers(t.Context(), 3, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, []OperationPlayer{{UID: "76561190000000001", Name: "Viper"}}))
		c := listContext(map[string]string{"playerUid": " 76561190000000001 "})
		ops, err := h.GetOperations(c)
		require.NoError(t, err)
		require.Len(t, ops, 1)
		assert.Equal(t, "three", ops[0].Filename)
	})

	t.Run("sinceId keeps recordings added after that id", func(t *testing.T) {
		ops, err := h.GetOperations(listContext(map[string]string{"sinceId": "1"}))
		require.NoError(t, err)
		require.Len(t, ops, 2)
		assert.Equal(t, "two", ops[0].Filename)
		assert.Equal(t, "three", ops[1].Filename)
	})

	for name, params := range map[string]map[string]string{
		"bad sinceId":    {"sinceId": "-1"},
		"unknown sort":   {"sort": "players"},
		"unknown dir":    {"dir": "up"},
		"limit not int":  {"limit": "ten"},
		"negative limit": {"limit": "-1"},
		"limit too big":  {"limit": "501"},
		"bad offset":     {"offset": "-5"},
	} {
		t.Run("rejects "+name, func(t *testing.T) {
			_, err := h.GetOperations(listContext(params))
			var bad fuego.BadRequestError
			assert.ErrorAs(t, err, &bad)
		})
	}
}

func TestGetOperationsPagingFailures(t *testing.T) {
	t.Run("count", func(t *testing.T) {
		repo := newPlayersRepo(t)
		h := &Handler{repoOperation: repo}
		require.NoError(t, repo.Close())
		_, err := h.GetOperations(listContext(map[string]string{"limit": "10"}))
		assert.Error(t, err)
	})

	t.Run("select after count", func(t *testing.T) {
		repo := newPlayersRepo(t)
		storePlayerOp(t, repo, "op", "Op", "altis", "2026-01-01")
		// Counting reads no column; selecting cannot read a player count of "many".
		mustExec(t, repo.db, `UPDATE operations SET player_count = 'many'`)
		h := &Handler{repoOperation: repo}
		_, err := h.GetOperations(listContext(map[string]string{"limit": "10"}))
		assert.Error(t, err)
	})
}

func TestGetOperationsSummaryHandler(t *testing.T) {
	repo := newPlayersRepo(t)
	storePlayerOp(t, repo, "op", "Op", "altis", "2026-01-01")
	h := &Handler{repoOperation: repo}
	summary, err := h.GetOperationsSummary(fuego.NewMockContextNoBody())
	require.NoError(t, err)
	assert.Equal(t, 1, summary.Total)
	assert.Equal(t, []string{"altis"}, summary.Worlds)
}

func TestPlayerHandlers(t *testing.T) {
	repo := newPlayersRepo(t)
	id := storePlayerOp(t, repo, "op", "Op", "altis", "2026-01-01")
	var players []OperationPlayer
	for _, name := range []string{"Nosey", "Nomad"} {
		players = append(players, OperationPlayer{Name: name, Side: "WEST"})
	}
	for i := range 25 {
		players = append(players, OperationPlayer{Name: "Rifleman " + itoa(int64(i))})
	}
	players = append(players, OperationPlayer{UID: "76561190000000001", Name: "Viper", Side: "EAST"})
	require.NoError(t, repo.ReplaceOperationPlayers(t.Context(), id, "", PlayerIndexOptions{}, IndexedMissionStatistics{}, players))
	h := &Handler{repoOperation: repo}

	search := func(params map[string]string) ([]PlayerSummary, error) {
		c := fuego.NewMockContext[any](nil, PlayerSearchParams{})
		for k, v := range params {
			c.SetQueryParam(k, v)
		}
		return h.SearchPlayers(c)
	}
	profile := func(params map[string]string) (*PlayerProfile, error) {
		c := fuego.NewMockContext[any](nil, PlayerProfileParams{})
		for k, v := range params {
			c.SetQueryParam(k, v)
		}
		return h.GetPlayerProfile(c)
	}

	t.Run("search defaults to 20 results", func(t *testing.T) {
		found, err := search(nil)
		require.NoError(t, err)
		assert.Len(t, found, defaultPlayerResults)
	})

	t.Run("search by name", func(t *testing.T) {
		found, err := search(map[string]string{"q": "no", "limit": "100"})
		require.NoError(t, err)
		require.Len(t, found, 2)
		assert.Equal(t, "Nomad", found[0].Name)
	})

	t.Run("search by Steam UID", func(t *testing.T) {
		found, err := search(map[string]string{"q": "76561190000000001"})
		require.NoError(t, err)
		require.Len(t, found, 1)
		assert.Equal(t, PlayerSummary{UID: "76561190000000001", Name: "Viper", Missions: 1, LastPlayed: "2026-01-01"}, found[0])
	})

	t.Run("search rejects a bad limit", func(t *testing.T) {
		_, err := search(map[string]string{"limit": "101"})
		var bad fuego.BadRequestError
		assert.ErrorAs(t, err, &bad)
	})

	t.Run("profile by name", func(t *testing.T) {
		p, err := profile(map[string]string{"name": "NOSEY"})
		require.NoError(t, err)
		assert.Equal(t, "Nosey", p.Name)
		assert.Empty(t, p.UID)
		assert.Equal(t, 1, p.Missions)
	})

	t.Run("profile by Steam UID", func(t *testing.T) {
		p, err := profile(map[string]string{"uid": "76561190000000001", "name": "Nosey"})
		require.NoError(t, err)
		assert.Equal(t, "76561190000000001", p.UID)
		assert.Equal(t, "Viper", p.Name, "uid takes precedence over name")
	})

	t.Run("profile needs a uid or a name", func(t *testing.T) {
		_, err := profile(map[string]string{"uid": " ", "name": "  "})
		var bad fuego.BadRequestError
		require.ErrorAs(t, err, &bad)
		assert.Equal(t, "uid or name is required", bad.Detail)
	})

	t.Run("profile of an unknown player", func(t *testing.T) {
		_, err := profile(map[string]string{"name": "nobody"})
		var notFound fuego.NotFoundError
		assert.ErrorAs(t, err, &notFound)

		_, err = profile(map[string]string{"name": "Viper"})
		assert.ErrorAs(t, err, &notFound, "a player with a Steam UID is not found by name")
	})

	t.Run("profile database failure", func(t *testing.T) {
		require.NoError(t, repo.Close())
		_, err := profile(map[string]string{"name": "nosey"})
		require.Error(t, err)
		var notFound fuego.NotFoundError
		assert.False(t, errors.As(err, &notFound))
	})
}

func TestIndexPlayers(t *testing.T) {
	(&Handler{}).indexPlayers(t.Context(), Operation{ID: 1, Filename: "no indexer"})

	indexer := &recordingIndexer{err: errors.New("manifest unreadable")}
	h := &Handler{}
	WithPlayerIndexer(indexer)(h)
	h.indexPlayers(t.Context(), Operation{ID: 1, Filename: "failing"})
	assert.Equal(t, []string{"failing"}, indexer.calls, "a failure is logged, not returned")
}

func TestFinalizeSessionIndexesPlayers(t *testing.T) {
	newSession := func(name string) *ingestion.Session {
		s := ingestion.NewSession()
		s.SetMission(&core.Mission{MissionName: name, CaptureDelay: 1}, &core.World{WorldName: "altis"})
		s.HandleAddSoldier(core.Soldier{ID: 1, UnitName: "Nosey", IsPlayer: true})
		return s
	}

	t.Run("native v2 recording", func(t *testing.T) {
		dataDir := t.TempDir()
		indexer := &recordingIndexer{}
		h := &Handler{setting: Setting{Data: dataDir}, repoOperation: newPlayersRepo(t), playerIndexer: indexer, conversionTrigger: &mockConvTrigger{}}
		outputDir := filepath.Join(dataDir, "native_v2")
		flusher, err := ingestion.NewChunkFlusher(outputDir, 300)
		require.NoError(t, err)
		s := newSession("Native")
		s.SetChunkFlusher(flusher)
		require.NoError(t, h.finalizeSession(s, "", outputDir, 0))
		assert.Equal(t, []string{"native_v2"}, indexer.calls)
	})

	t.Run("v1 recording without conversion", func(t *testing.T) {
		indexer := &recordingIndexer{}
		h := &Handler{setting: Setting{Data: t.TempDir()}, repoOperation: newPlayersRepo(t), playerIndexer: indexer}
		require.NoError(t, h.finalizeSession(newSession("Plain"), "", "", 0))
		require.Len(t, indexer.calls, 1)
	})

	t.Run("v1 recording left to conversion", func(t *testing.T) {
		indexer := &recordingIndexer{}
		h := &Handler{setting: Setting{Data: t.TempDir()}, repoOperation: newPlayersRepo(t), playerIndexer: indexer, conversionTrigger: &mockConvTrigger{}}
		require.NoError(t, h.finalizeSession(newSession("Converted"), "", "", 0))
		assert.Empty(t, indexer.calls)
	})
}

// mustField returns one top-level field of a JSON object, nil when absent.
func mustField(t *testing.T, body []byte, name string) json.RawMessage {
	t.Helper()
	var fields map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(body, &fields))
	return fields[name]
}

func TestPlayerAndSummaryRouteAccess(t *testing.T) {
	dir := t.TempDir()
	repo, err := NewRepoOperation(filepath.Join(dir, "operations.db"))
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, repo.Close()) })
	id := storePlayerOp(t, repo, "summary", "Synthetic", "altis", "2026-01-01")
	require.NoError(t, repo.ReplaceOperationPlayers(t.Context(), id, "Synthetic maker", PlayerIndexOptions{}, IndexedMissionStatistics{}, []OperationPlayer{
		{Name: "Nosey", Kills: 4}, {UID: "76561190000000001", Name: "Viper"},
	}))

	require.NoError(t, os.MkdirAll(filepath.Join(dir, "markers"), 0o755))
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "ammo"), 0o755))
	repoMarker, err := NewRepoMarker(filepath.Join(dir, "markers"))
	require.NoError(t, err)
	repoAmmo, err := NewRepoAmmo(filepath.Join(dir, "ammo"))
	require.NoError(t, err)
	setting := Setting{
		PrefixURL: "/ocap", Secret: "synthetic-test-secret", Data: dir,
		Auth: Auth{Mode: "password", SessionTTL: time.Hour, SessionSecret: testSessionSecret},
	}
	srv := fuego.NewServer(fuego.WithoutStartupMessages(), fuego.WithoutAutoGroupTags(), fuego.WithSecurity(OpenAPISecuritySchemes))
	NewHandler(srv, repo, repoMarker, repoAmmo, setting)
	viewer, err := NewJWTManager(setting.Auth.SessionSecret, setting.Auth.SessionTTL).Create("synthetic-viewer", WithRole("viewer"))
	require.NoError(t, err)

	get := func(path, token string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		rec := httptest.NewRecorder()
		srv.Mux.ServeHTTP(rec, req)
		return rec
	}

	for _, path := range []string{
		"/ocap/api/v1/operations/summary",
		"/ocap/api/v1/statistics",
		"/ocap/api/v1/operations/" + itoa(id) + "/statistics",
		"/ocap/api/v1/players?q=nos",
		"/ocap/api/v1/players/leaderboard",
		"/ocap/api/v1/players/summary",
		"/ocap/api/v1/players/profile?name=nosey",
		"/ocap/api/v1/players/profile?uid=76561190000000001",
		"/ocap/api/v1/operations?limit=1",
	} {
		assert.Equal(t, http.StatusUnauthorized, get(path, "").Code, "anonymous %s", path)
	}

	rec := get("/ocap/api/v1/operations/summary", viewer)
	require.Equal(t, http.StatusOK, rec.Code)
	var summary OperationsSummary
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &summary), "summary must not be read as a recording id")
	assert.Equal(t, 1, summary.Total)

	rec = get("/ocap/api/v1/operations?limit=1&sort=date&dir=desc", viewer)
	require.Equal(t, http.StatusOK, rec.Code)
	assert.Equal(t, "1", rec.Header().Get("X-Total-Count"))

	rec = get("/ocap/api/v1/operations?q=synthetic%20maker", viewer)
	require.Equal(t, http.StatusOK, rec.Code)
	var authored []Operation
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &authored))
	require.Len(t, authored, 1)
	assert.Equal(t, "Synthetic maker", authored[0].MissionAuthor)

	rec = get("/ocap/api/v1/statistics", viewer)
	require.Equal(t, http.StatusOK, rec.Code)
	var archive ArchiveStatistics
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &archive))
	assert.Equal(t, 1, archive.Recordings)
	assert.Equal(t, 2, archive.Players)

	rec = get("/ocap/api/v1/operations/"+itoa(id)+"/statistics", viewer)
	require.Equal(t, http.StatusOK, rec.Code)
	var report MissionStatistics
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &report))
	assert.Equal(t, id, report.OperationID)
	assert.True(t, report.IndexReady)
	assert.True(t, report.PlaybackReady)
	require.Len(t, report.Players, 2)

	rec = get("/ocap/api/v1/players/leaderboard?q=nos&limit=1&sort=kills", viewer)
	require.Equal(t, http.StatusOK, rec.Code)
	var leaderboard PlayerLeaderboardPage
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &leaderboard))
	require.Len(t, leaderboard.Players, 1)
	assert.Equal(t, 1, leaderboard.Total)
	assert.Equal(t, "Nosey", leaderboard.Players[0].Name)
	// Measured zero counts are reported, and four kills without a death are
	// a K/D of 4, as the profile shows it.
	var page struct{ Players []json.RawMessage }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &page))
	require.Len(t, page.Players, 1)
	for field, want := range map[string]string{"kills": "4", "deaths": "0", "teamKills": "0", "vehicleKills": "0", "kd": "4"} {
		assert.JSONEq(t, want, string(mustField(t, page.Players[0], field)), field)
	}

	for path, location := range map[string]string{
		"/ocap/assorted-data":               "/ocap/statistics",
		"/ocap/op/" + itoa(id):              "/ocap/statistics?mission=" + itoa(id),
		"/ocap/op/" + itoa(id) + "/weapons": "/ocap/statistics?mission=" + itoa(id) + "&view=weapons",
		"/ocap/op/" + itoa(id) + "/events":  "/ocap/statistics?mission=" + itoa(id) + "&view=events",
	} {
		rec := get(path, "")
		assert.Equal(t, http.StatusTemporaryRedirect, rec.Code, path)
		assert.Equal(t, location, rec.Header().Get("Location"))
	}
	assert.Equal(t, http.StatusNotFound, get("/ocap/op/zero", "").Code)
	assert.Equal(t, http.StatusNotFound, get("/ocap/op/"+itoa(id)+"/unsupported", "").Code)

	rec = get("/ocap/api/v1/players?q=nos", viewer)
	require.Equal(t, http.StatusOK, rec.Code)
	var found []PlayerSummary
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &found))
	require.Len(t, found, 1)

	rec = get("/ocap/api/v1/players/summary", viewer)
	require.Equal(t, http.StatusOK, rec.Code)
	assert.JSONEq(t, `{"players":2,"recordings":1,"participations":2,"kills":4,"deaths":0}`, rec.Body.String())

	rec = get("/ocap/api/v1/players/profile?name=Nosey", viewer)
	require.Equal(t, http.StatusOK, rec.Code)
	assert.JSONEq(t, `[]`, string(mustField(t, rec.Body.Bytes(), "aliases")), "aliases is a list, never null")
	assert.JSONEq(t, `[]`, string(mustField(t, rec.Body.Bytes(), "authoredRecordings")))
	assert.Nil(t, mustField(t, rec.Body.Bytes(), "uid"), "a player without a Steam UID has no uid field")

	rec = get("/ocap/api/v1/players/profile?uid=76561190000000001", viewer)
	require.Equal(t, http.StatusOK, rec.Code)
	assert.JSONEq(t, `"76561190000000001"`, string(mustField(t, rec.Body.Bytes(), "uid")))

	rec = get("/ocap/api/v1/players?q=76561190000000001", viewer)
	require.Equal(t, http.StatusOK, rec.Code)
	assert.JSONEq(t, `[{"uid":"76561190000000001","name":"Viper","missions":1,"kills":0,"deaths":0,"lastPlayed":"2026-01-01","teamKills":0,"vehicleKills":0}]`, rec.Body.String())

	assert.Equal(t, http.StatusNotFound, get("/ocap/api/v1/players/profile?name=nobody", viewer).Code)
	assert.Equal(t, http.StatusBadRequest, get("/ocap/api/v1/players/profile", viewer).Code)
	assert.Equal(t, http.StatusBadRequest, get("/ocap/api/v1/operations?sort=players", viewer).Code)
	assert.Equal(t, http.StatusBadRequest, get("/ocap/api/v1/operations/invalid/statistics", viewer).Code)
	assert.Equal(t, http.StatusNotFound, get("/ocap/api/v1/operations/"+itoa(id+1)+"/statistics", viewer).Code)

	live := &Operation{Filename: "live", MissionName: "Synthetic live stream", WorldName: "altis", ConversionStatus: ConversionStatusStreaming}
	require.NoError(t, repo.Store(t.Context(), live))
	path := "/ocap/api/v1/operations/" + itoa(live.ID) + "/statistics"
	assert.Equal(t, http.StatusUnauthorized, get(path, "").Code)
	rec = get(path, viewer)
	require.Equal(t, http.StatusOK, rec.Code)
	assert.JSONEq(t, `false`, string(mustField(t, rec.Body.Bytes(), "playbackReady")))
	assert.JSONEq(t, `false`, string(mustField(t, rec.Body.Bytes(), "indexReady")))
}

// A script on another origin reads only the response headers CORS exposes to
// it: without the paging headers it would take the recording list's first page
// for the whole list.
func TestRecordingListPagingHeadersAreExposedCrossOrigin(t *testing.T) {
	const origin = "https://replay.example.com"
	for _, tc := range []struct {
		name    string
		allowed []string
		want    string
	}{
		{"an allowed origin", []string{origin}, origin},
		{"any origin", nil, "*"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			repo, err := NewRepoOperation(filepath.Join(dir, "operations.db"))
			require.NoError(t, err)
			t.Cleanup(func() { assert.NoError(t, repo.Close()) })
			storePlayerOp(t, repo, "first", "First", "altis", "2026-01-01")
			storePlayerOp(t, repo, "second", "Second", "altis", "2026-01-02")

			require.NoError(t, os.MkdirAll(filepath.Join(dir, "markers"), 0o755))
			require.NoError(t, os.MkdirAll(filepath.Join(dir, "ammo"), 0o755))
			repoMarker, err := NewRepoMarker(filepath.Join(dir, "markers"))
			require.NoError(t, err)
			repoAmmo, err := NewRepoAmmo(filepath.Join(dir, "ammo"))
			require.NoError(t, err)
			setting := Setting{
				PrefixURL: "/ocap", Secret: "synthetic-test-secret", Data: dir,
				Auth: Auth{Mode: "password", SessionTTL: time.Hour, SessionSecret: testSessionSecret},
				CORS: CORSConfig{AllowedOrigins: tc.allowed},
			}
			srv := fuego.NewServer(fuego.WithoutStartupMessages(), fuego.WithoutAutoGroupTags(), fuego.WithSecurity(OpenAPISecuritySchemes))
			// The server always serves the SPA, whose catch-all route answers
			// the preflight of a method no API route takes.
			NewHandler(srv, repo, repoMarker, repoAmmo, setting,
				WithStaticFS(fstest.MapFS{"index.html": {Data: []byte("<!doctype html>")}}))
			viewer, err := NewJWTManager(setting.Auth.SessionSecret, setting.Auth.SessionTTL).Create("synthetic-viewer", WithRole("viewer"))
			require.NoError(t, err)

			// The browser first asks whether it may send the viewer's token.
			req := httptest.NewRequest(http.MethodOptions, "/ocap/api/v1/operations?limit=1", nil)
			req.Header.Set("Origin", origin)
			req.Header.Set("Access-Control-Request-Method", http.MethodGet)
			req.Header.Set("Access-Control-Request-Headers", "authorization")
			rec := httptest.NewRecorder()
			srv.Mux.ServeHTTP(rec, req)
			require.Equal(t, http.StatusNoContent, rec.Code)
			assert.Equal(t, tc.want, rec.Header().Get("Access-Control-Allow-Origin"))
			assert.Contains(t, headerList(rec.Header(), "Access-Control-Allow-Headers"), "Authorization")

			req = httptest.NewRequest(http.MethodGet, "/ocap/api/v1/operations?limit=1", nil)
			req.Header.Set("Origin", origin)
			req.Header.Set("Authorization", "Bearer "+viewer)
			rec = httptest.NewRecorder()
			srv.Mux.ServeHTTP(rec, req)
			require.Equal(t, http.StatusOK, rec.Code)
			assert.Equal(t, tc.want, rec.Header().Get("Access-Control-Allow-Origin"))
			assert.Equal(t, "2", rec.Header().Get("X-Total-Count"))
			assert.NotEmpty(t, rec.Header().Get("X-Next-Cursor"))
			assert.Subset(t, headerList(rec.Header(), "Access-Control-Expose-Headers"), []string{"X-Total-Count", "X-Next-Cursor"})
		})
	}
}

// headerList returns the names a list header carries, in canonical form.
func headerList(h http.Header, name string) []string {
	var names []string
	for _, value := range h.Values(name) {
		for item := range strings.SplitSeq(value, ",") {
			if item = strings.TrimSpace(item); item != "" {
				names = append(names, http.CanonicalHeaderKey(item))
			}
		}
	}
	return names
}
