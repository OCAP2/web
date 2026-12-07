package conversion

import (
	"compress/gzip"
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/OCAP2/web/internal/server"
	"github.com/OCAP2/web/internal/storage"
	pbv2 "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/proto"
)

// playersRecording is a synthetic v1 JSON recording: two players on opposing
// sides (one respawned under another case of their name), an AI rifleman, a
// vehicle and a Zeus operator.
const playersRecording = `{
	"worldName": "altis",
	"missionName": "Synthetic players",
	"captureDelay": 1,
	"endFrame": 100,
	"entities": [
		{"id": 1, "type": "unit", "name": "Nosey", "side": "WEST", "group": "Alpha 1-1", "role": "Rifleman", "isPlayer": 1, "startFrameNum": 0, "positions": [], "framesFired": []},
		{"id": 2, "type": "unit", "name": "Nomad", "side": "EAST", "group": "Bravo", "role": "Medic", "isPlayer": 1, "startFrameNum": 0, "positions": [], "framesFired": []},
		{"id": 3, "type": "unit", "name": "Rifleman", "side": "WEST", "isPlayer": 0, "startFrameNum": 0, "positions": [], "framesFired": []},
		{"id": 4, "type": "unit", "name": "NOSEY", "side": "WEST", "group": "Charlie", "role": "Pilot", "isPlayer": 1, "startFrameNum": 50, "positions": [], "framesFired": []},
		{"id": 5, "type": "car", "name": "Offroad", "class": "car", "startFrameNum": 0, "positions": [], "framesFired": []}
	],
	"events": [
		[10, "killed", 2, [1, "rifle"], 50],
		[11, "killed", 3, [1, "rifle"], 20],
		[12, "killed", 5, [2, "launcher"], 80],
		[13, "killed", 1, [2, "rifle"], 30],
		[14, "killed", 2, [2, "grenade"], 0]
	],
	"times": []
}`

// uidRecording is a synthetic v1 JSON recording from an addon that sends Steam
// UIDs: on player units and on connection events. Nomad's unit carries none,
// but their connection does.
const uidRecording = `{
	"worldName": "altis",
	"missionName": "Synthetic UIDs",
	"captureDelay": 1,
	"endFrame": 100,
	"entities": [
		{"id": 1, "type": "unit", "name": "Nosey", "side": "WEST", "isPlayer": 1, "playerUid": "76561190000000001", "startFrameNum": 0, "positions": [], "framesFired": []},
		{"id": 2, "type": "unit", "name": "Nomad", "side": "EAST", "isPlayer": 1, "startFrameNum": 0, "positions": [], "framesFired": []}
	],
	"events": [
		[0, "connected", "Nomad", "76561190000000002"],
		[10, "killed", 2, [1, "rifle"], 50]
	],
	"times": []
}`

// writeRecording writes a gzipped JSON recording into dir as name.json.gz.
func writeRecording(t *testing.T, dir, name, content string) {
	t.Helper()
	f, err := os.Create(filepath.Join(dir, name+".json.gz"))
	require.NoError(t, err)
	gw := gzip.NewWriter(f)
	_, err = gw.Write([]byte(content))
	require.NoError(t, err)
	require.NoError(t, gw.Close())
	require.NoError(t, f.Close())
}

func TestComputePlayers(t *testing.T) {
	manifest := &storage.Manifest{
		Entities: []storage.EntityDef{
			{ID: 1, Type: "unit", Name: "Nosey", Side: "WEST", Role: "Rifleman", Group: "Alpha", IsPlayer: true},
			{ID: 2, Type: "unit", Name: "Nomad", Side: "EAST", IsPlayer: true},
			{ID: 3, Type: "unit", Name: "Rifleman", Side: "WEST"},
			{ID: 4, Type: "unit", Name: " nosey ", Side: "EAST", Role: "Pilot", IsPlayer: true},
			{ID: 5, Type: "vehicle", Name: "Offroad"},
			{ID: 6, Type: "unit", Name: "  ", IsPlayer: true},
			{ID: 7, Type: "unit", Name: "Sideless", IsPlayer: true},
			{ID: 8, Type: "unit", Name: "Also sideless"},
		},
		Events: []storage.Event{
			{Type: "killed", SourceID: 1, TargetID: 2},  // kill
			{Type: "killed", SourceID: 1, TargetID: 3},  // team kill, also a kill
			{Type: "killed", SourceID: 4, TargetID: 5},  // vehicle kill by the respawned Nosey
			{Type: "killed", SourceID: 2, TargetID: 2},  // suicide: a death, no kill
			{Type: "killed", SourceID: 3, TargetID: 1},  // death to AI
			{Type: "killed", SourceID: 1, TargetID: 99}, // unknown victim
			{Type: "killed", SourceID: 7, TargetID: 8},  // no sides: no team kill
			{Type: "hit", SourceID: 1, TargetID: 2},
			{Type: "zeusEntity", Message: `{"curatorId": 1, "name": "Game Master"}`},
			{Type: "zeusEntity", Message: `{"curatorId": 2, "name": "NOMAD"}`},
			{Type: "zeusEntity", Message: `{"curatorId": 3, "name": ""}`},
			{Type: "zeusEntity", Message: `not json`},
		},
	}

	assert.Equal(t, []server.OperationPlayer{
		{Name: "Nosey", Side: "WEST", Role: "Rifleman", Group: "Alpha", Kills: 2, TeamKills: 1, VehicleKills: 1, Deaths: 1},
		{Name: "Nomad", Side: "EAST", Deaths: 2},
		{Name: "Sideless", Kills: 1},
		{Name: "Game Master", Side: "VIRTUAL", Role: "Zeus"},
	}, computePlayers(manifest))

	assert.Empty(t, computePlayers(&storage.Manifest{}))
}

// A Steam UID identifies a player under any name. A unit, connection or Zeus
// slot without one takes the UID its name was seen with in the recording,
// unless two UIDs share that name.
func TestComputePlayersBySteamUID(t *testing.T) {
	const nosey, raven, twinA, twinB, viper, zeus = "76561190000000001", "76561190000000002", "76561190000000003", "76561190000000004", "76561190000000005", "76561190000000006"
	manifest := &storage.Manifest{
		Entities: []storage.EntityDef{
			{ID: 1, Type: "unit", Name: "Nosey", Side: "WEST", IsPlayer: true, PlayerUID: " " + nosey + " "},
			{ID: 2, Type: "unit", Name: "nosey", Side: "WEST", Role: "Pilot", IsPlayer: true}, // respawn without a UID
			{ID: 3, Type: "unit", Name: "Raven", Side: "EAST", IsPlayer: true},                // UID from the connection
			{ID: 4, Type: "unit", Name: "Twin", IsPlayer: true, PlayerUID: twinA},
			{ID: 5, Type: "unit", Name: "Twin", IsPlayer: true, PlayerUID: twinB},
			{ID: 6, Type: "unit", Name: "Twin", IsPlayer: true}, // two UIDs share the name
			{ID: 7, Type: "unit", Name: "Nomad", IsPlayer: true},
			{ID: 8, Type: "unit", Name: "Viper", Side: "EAST", IsPlayer: true, PlayerUID: viper},
			{ID: 9, Type: "unit", Name: "Rifleman", Side: "EAST", PlayerUID: "ignored for AI"},
		},
		Events: []storage.Event{
			{Type: "connected", Message: "Raven", PlayerUID: raven},
			{Type: "disconnected", Message: "Raven"},
			{Type: "connected", Message: "", PlayerUID: "no name"},
			{Type: "connected", Message: "", PlayerUID: nosey}, // a connection without a name adds none
			{Type: "connected", Message: "Nosey on the server", PlayerUID: nosey},
			{Type: "connected", Message: "Watcher", PlayerUID: "76561190000000007"}, // connected, never took part
			{Type: "killed", SourceID: 2, TargetID: 3},
			{Type: "zeusEntity", Message: `{"name": "Game Master", "playerUid": "` + zeus + `"}`},
			{Type: "zeusEntity", Message: `{"name": "Viper"}`},                                   // the Viper unit's UID
			{Type: "zeusEntity", Message: `{"name": "Nosey alt", "playerUid": "` + nosey + `"}`}, // Nosey under another name
		},
	}

	assert.Equal(t, []server.OperationPlayer{
		{UID: nosey, Name: "Nosey", OtherNames: []string{"Nosey alt", "Nosey on the server"}, Side: "WEST", Kills: 1},
		{UID: raven, Name: "Raven", Side: "EAST", Deaths: 1},
		{UID: twinA, Name: "Twin"},
		{UID: twinB, Name: "Twin"},
		{Name: "Twin"},
		{Name: "Nomad"},
		{UID: viper, Name: "Viper", Side: "EAST"},
		{UID: zeus, Name: "Game Master", Side: "VIRTUAL", Role: "Zeus"},
	}, computePlayers(manifest))
}

// Two units of one recording that share a Steam UID are one player under both
// names: searchable by either, with the other listed, and counted once.
func TestPlayerIndexKeepsBothNamesOfAUID(t *testing.T) {
	dir := t.TempDir()
	writeRecording(t, dir, "renamed", `{
		"worldName": "altis", "missionName": "Renamed", "captureDelay": 1, "endFrame": 10,
		"entities": [
			{"id": 1, "type": "unit", "name": "Nosey", "side": "WEST", "isPlayer": 1, "playerUid": "76561190000000001", "startFrameNum": 0, "positions": [], "framesFired": []},
			{"id": 2, "type": "unit", "name": "Raven", "side": "WEST", "isPlayer": 1, "playerUid": "76561190000000001", "startFrameNum": 5, "positions": [], "framesFired": []}
		],
		"events": [], "times": []
	}`)
	repo, err := server.NewRepoOperation(filepath.Join(dir, "operations.db"))
	require.NoError(t, err)
	t.Cleanup(func() { _ = repo.Close() })
	op := &server.Operation{WorldName: "altis", MissionName: "Renamed", Filename: "renamed", Date: "2026-01-01", ConversionStatus: server.ConversionStatusCompleted}
	require.NoError(t, repo.Store(t.Context(), op))
	NewWorker(repo, Config{DataDir: dir}).BackfillStats(t.Context())

	found, err := repo.SearchPlayers(t.Context(), "raven", 10)
	require.NoError(t, err)
	require.Len(t, found, 1)
	assert.Equal(t, 1, found[0].Missions)
	profile, err := repo.GetPlayerProfile(t.Context(), "76561190000000001", "")
	require.NoError(t, err)
	assert.Equal(t, "Nosey", profile.Name)
	assert.Equal(t, []string{"Raven"}, profile.Aliases)
}

// A player's connection can carry another name than their unit. That name
// finds them and is listed as an alias, without another participation; a
// connection alone indexes no one.
func TestPlayerIndexKeepsConnectionNames(t *testing.T) {
	dir := t.TempDir()
	writeRecording(t, dir, "joined", `{
		"worldName": "altis", "missionName": "Joined", "captureDelay": 1, "endFrame": 10,
		"entities": [
			{"id": 1, "type": "unit", "name": "Raven", "side": "WEST", "isPlayer": 1, "playerUid": "76561190000000001", "startFrameNum": 0, "positions": [], "framesFired": []}
		],
		"events": [
			[0, "connected", "Nosey", "76561190000000001"],
			[0, "connected", "Watcher", "76561190000000009"],
			[9, "disconnected", "Nosey", "76561190000000001"]
		],
		"times": []
	}`)
	repo, err := server.NewRepoOperation(filepath.Join(dir, "operations.db"))
	require.NoError(t, err)
	t.Cleanup(func() { _ = repo.Close() })
	op := &server.Operation{WorldName: "altis", MissionName: "Joined", Filename: "joined", Date: "2026-01-01", ConversionStatus: server.ConversionStatusCompleted}
	require.NoError(t, repo.Store(t.Context(), op))
	NewWorker(repo, Config{DataDir: dir}).BackfillStats(t.Context())

	found, err := repo.SearchPlayers(t.Context(), "nosey", 10)
	require.NoError(t, err)
	require.Len(t, found, 1)
	assert.Equal(t, server.PlayerSummary{UID: "76561190000000001", Name: "Raven", Missions: 1, LastPlayed: "2026-01-01"}, found[0])
	profile, err := repo.GetPlayerProfile(t.Context(), "76561190000000001", "")
	require.NoError(t, err)
	assert.Equal(t, []string{"Nosey"}, profile.Aliases)
	assert.Equal(t, []string{"Nosey"}, profile.Recordings[0].OtherNames)

	found, err = repo.SearchPlayers(t.Context(), "watcher", 10)
	require.NoError(t, err)
	assert.Empty(t, found, "a connection alone takes no part")
	ops, err := repo.Select(t.Context(), server.Filter{Player: "Nosey"})
	require.NoError(t, err)
	assert.Len(t, ops, 1)
}

// TestPlayerIndexEndToEnd indexes a JSON recording into a real repository and
// finds it through player search.
func TestPlayerIndexEndToEnd(t *testing.T) {
	dir := t.TempDir()
	writeRecording(t, dir, "synthetic", playersRecording)
	repo, err := server.NewRepoOperation(filepath.Join(dir, "operations.db"))
	require.NoError(t, err)
	t.Cleanup(func() { _ = repo.Close() })
	op := &server.Operation{WorldName: "altis", MissionName: "Synthetic players", Filename: "synthetic", Date: "2026-01-01", ConversionStatus: server.ConversionStatusCompleted}
	require.NoError(t, repo.Store(t.Context(), op))

	w := NewWorker(repo, Config{DataDir: dir})
	w.BackfillStats(t.Context())

	profile, err := repo.GetPlayerProfile(t.Context(), "", "nosey")
	require.NoError(t, err)
	assert.Equal(t, 1, profile.Missions)
	assert.Equal(t, 2, profile.Kills)
	assert.Equal(t, 1, profile.TeamKills)
	assert.Equal(t, 1, profile.Deaths)
	assert.Equal(t, "Rifleman", profile.Recordings[0].Role)

	nomad, err := repo.GetPlayerProfile(t.Context(), "", "Nomad")
	require.NoError(t, err)
	assert.Equal(t, 1, nomad.VehicleKills)
	assert.Equal(t, 2, nomad.Deaths, "killed once and once by their own grenade")
	assert.Equal(t, 1, nomad.Kills)

	pending, err := repo.SelectPlayerIndexBackfill(t.Context())
	require.NoError(t, err)
	assert.Empty(t, pending, "computing the stats indexed the players")
}

func TestIndexPlayersFor(t *testing.T) {
	dir := t.TempDir()
	writeRecording(t, dir, "synthetic", playersRecording)

	repo := newMockRepo()
	w := NewWorker(repo, Config{DataDir: dir})
	require.NoError(t, w.IndexPlayersFor(t.Context(), 7, "synthetic"))
	assert.Len(t, repo.players[7], 2)

	assert.ErrorContains(t, w.IndexPlayersFor(t.Context(), 8, "missing"), "read manifest for players")

	failing := newErrorMockRepo()
	failing.replacePlayersErr = errors.New("index boom")
	w = NewWorker(failing, Config{DataDir: dir})
	assert.ErrorContains(t, w.IndexPlayersFor(t.Context(), 7, "synthetic"), "index boom")
	assert.ErrorContains(t, w.ComputeStatsFor(t.Context(), 7, "synthetic"), "index players")
}

func TestConvertOperationIndexesPlayers(t *testing.T) {
	dir := t.TempDir()
	writeRecording(t, dir, "synthetic", uidRecording)

	repo := newMockRepo()
	w := NewWorker(repo, Config{DataDir: dir})
	require.NoError(t, w.convertOperation(t.Context(), server.Operation{ID: 1, Filename: "synthetic"}))
	assert.Equal(t, []server.OperationPlayer{
		{UID: "76561190000000001", Name: "Nosey", Side: "WEST", Kills: 1},
		{UID: "76561190000000002", Name: "Nomad", Side: "EAST", Deaths: 1},
	}, repo.players[1], "the Steam UIDs come from the JSON source, which the v1 protobuf lacks")

	// A failed index does not fail the conversion.
	dir2 := t.TempDir()
	writeRecording(t, dir2, "synthetic", playersRecording)
	failing := newErrorMockRepo()
	failing.replacePlayersErr = errors.New("index boom")
	w = NewWorker(failing, Config{DataDir: dir2})
	require.NoError(t, w.convertOperation(t.Context(), server.Operation{ID: 2, Filename: "synthetic"}))
	assert.Equal(t, server.ConversionStatusCompleted, failing.status[2])
}

// TestReadManifestSources reads a native v2 manifest as it is, a v1 recording
// from its JSON whenever that is there, and the converted v1 protobuf only
// without it.
func TestReadManifestSources(t *testing.T) {
	dir := t.TempDir()
	w := NewWorker(newMockRepo(), Config{DataDir: dir})
	uidsOf := func(m *storage.Manifest) []string {
		var uids []string
		for _, ent := range m.Entities {
			uids = append(uids, ent.PlayerUID)
		}
		return uids
	}

	writeRecording(t, dir, "converted", uidRecording)
	require.NoError(t, w.engine.Convert(t.Context(), filepath.Join(dir, "converted.json.gz"), filepath.Join(dir, "converted")))
	m, err := w.readManifest(t.Context(), "converted")
	require.NoError(t, err)
	assert.Equal(t, []string{"76561190000000001", ""}, uidsOf(m), "the JSON source wins over the converted protobuf")
	assert.Equal(t, "connected", m.Events[0].Type)
	assert.Equal(t, "76561190000000002", m.Events[0].PlayerUID)

	require.NoError(t, os.Remove(filepath.Join(dir, "converted.json.gz")))
	m, err = w.readManifest(t.Context(), "converted")
	require.NoError(t, err)
	assert.Equal(t, "Synthetic UIDs", m.MissionName)
	assert.Equal(t, []string{"", ""}, uidsOf(m), "without its JSON the converted protobuf has no UIDs")

	writeRecording(t, dir, "unconverted", uidRecording)
	m, err = w.readManifest(t.Context(), "unconverted")
	require.NoError(t, err)
	assert.Equal(t, []string{"76561190000000001", ""}, uidsOf(m))

	require.NoError(t, os.MkdirAll(filepath.Join(dir, "native"), 0o755))
	data, err := proto.Marshal(&pbv2.Manifest{Version: 2, FrameCount: 5, Soldiers: []*pbv2.SoldierDef{
		{Id: 1, Name: "Viper", IsPlayer: true, PlayerUid: "76561190000000005"},
	}})
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(dir, "native", "manifest.pb"), data, 0o644))
	// A stray JSON next to a native recording is not read.
	writeRecording(t, dir, "native", uidRecording)
	m, err = w.readManifest(t.Context(), "native")
	require.NoError(t, err)
	assert.Equal(t, uint32(2), m.Version)
	assert.Equal(t, []string{"76561190000000005"}, uidsOf(m))

	_, err = w.readManifest(t.Context(), "missing")
	assert.EqualError(t, err, "recording not found: missing")
}

// playerBackfillRepo serves a player index backfill.
type playerBackfillRepo struct {
	*mockRepo
	ops []server.Operation
	err error
}

func (r *playerBackfillRepo) SelectPlayerIndexBackfill(context.Context) ([]server.Operation, error) {
	return r.ops, r.err
}

func TestBackfillPlayerIndex(t *testing.T) {
	dir := t.TempDir()
	writeRecording(t, dir, "synthetic", playersRecording)

	t.Run("indexes readable recordings and skips the rest", func(t *testing.T) {
		repo := &playerBackfillRepo{mockRepo: newMockRepo(), ops: []server.Operation{
			{ID: 1, Filename: "synthetic"},
			{ID: 2, Filename: "missing"},
		}}
		NewWorker(repo, Config{DataDir: dir}).backfillPlayerIndex(t.Context())
		assert.Len(t, repo.players[1], 2)
		assert.NotContains(t, repo.players, int64(2))
	})

	t.Run("nothing readable", func(t *testing.T) {
		repo := &playerBackfillRepo{mockRepo: newMockRepo(), ops: []server.Operation{{ID: 2, Filename: "missing"}}}
		NewWorker(repo, Config{DataDir: dir}).backfillPlayerIndex(t.Context())
		assert.Empty(t, repo.players)
	})

	t.Run("select failure", func(t *testing.T) {
		repo := &playerBackfillRepo{mockRepo: newMockRepo(), err: errors.New("select boom")}
		NewWorker(repo, Config{DataDir: dir}).backfillPlayerIndex(t.Context())
		assert.Empty(t, repo.players)
	})

	t.Run("cancelled", func(t *testing.T) {
		repo := &playerBackfillRepo{mockRepo: newMockRepo(), ops: []server.Operation{{ID: 1, Filename: "synthetic"}}}
		ctx, cancel := context.WithCancel(t.Context())
		cancel()
		NewWorker(repo, Config{DataDir: dir}).backfillPlayerIndex(ctx)
		assert.Empty(t, repo.players)
	})
}

// When a converted v1 recording has a broken .json.gz alongside an intact
// plain .json, player backfill must read the plain .json (which carries Steam
// UIDs) before falling back to the converted v1 protobuf (which lacks them).
func TestBackfillPlayerIndexFallsBackToPlainJSONForSteamUIDs(t *testing.T) {
	dir := t.TempDir()
	dataDir := filepath.Join(dir, "data")
	require.NoError(t, os.MkdirAll(dataDir, 0o755))

	repo, err := server.NewRepoOperation(filepath.Join(dir, "operations.db"))
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, repo.Close()) })

	// Create a valid converted v1 protobuf manifest (no Steam UIDs), then
	// truncate the .json.gz and place an intact plain .json beside it.
	writeRecording(t, dataDir, "split", uidRecording)
	w := NewWorker(repo, Config{DataDir: dataDir})
	gzPath := filepath.Join(dataDir, "split.json.gz")
	require.NoError(t, w.engine.Convert(t.Context(), gzPath, filepath.Join(dataDir, "split")))
	rawGz, err := os.ReadFile(gzPath)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(gzPath, rawGz[:len(rawGz)/2], 0o644))
	require.NoError(t, os.WriteFile(filepath.Join(dataDir, "split.json"), []byte(uidRecording), 0o644))

	op := &server.Operation{
		WorldName: "altis", MissionName: "Split fallback", Filename: "split",
		Date: "2026-01-01", StorageFormat: "protobuf", ConversionStatus: server.ConversionStatusCompleted,
	}
	require.NoError(t, repo.Store(t.Context(), op))

	w.BackfillStats(t.Context())

	profile, err := repo.GetPlayerProfile(t.Context(), "76561190000000001", "")
	require.NoError(t, err)
	assert.Equal(t, "76561190000000001", profile.UID)
	assert.Equal(t, "Nosey", profile.Name)
	assert.Equal(t, 1, profile.Missions)
	assert.Equal(t, 1, profile.Kills)

	nomad, err := repo.GetPlayerProfile(t.Context(), "76561190000000002", "")
	require.NoError(t, err)
	assert.Equal(t, "76561190000000002", nomad.UID)
	assert.Equal(t, "Nomad", nomad.Name)
	assert.Equal(t, 1, nomad.Missions)
	assert.Equal(t, 1, nomad.Deaths)

	// No name-only split profile should exist for Nosey.
	_, err = repo.GetPlayerProfile(t.Context(), "", "Nosey")
	assert.ErrorIs(t, err, server.ErrNotFound)
}
