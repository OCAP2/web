package conversion

import (
	"compress/gzip"
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/OCAP2/web/internal/server"
	"github.com/OCAP2/web/internal/storage"
	pbv1 "github.com/OCAP2/web/pkg/schemas/protobuf/v1"
	pbv2 "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
	_ "github.com/mattn/go-sqlite3"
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
	"missionAuthor": "Nosey",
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
		[14, "killed", 2, [2, "grenade"], 0],
		[51, "medicalSnapshot", {"unitId": 4, "vanilla": {"incapacitated": false}}],
		[52, "medicalSnapshot", {"unitId": 4, "vanilla": {"incapacitated": true}}]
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
		{Name: "Nosey", Side: "WEST", Role: "Rifleman", Group: "Alpha", Kills: 2, TeamKills: 1, VehicleKills: 1, Deaths: 1,
			Combat: &server.PlayerCombat{Hits: 1}},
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
	assert.Equal(t, server.PlayerSummary{UID: "76561190000000001", Name: "Raven", Missions: 1, LastPlayed: "2026-01-01",
		Combat: &server.PlayerCombat{Shots: new(int)}}, found[0])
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
	assert.Equal(t, &server.PlayerMedical{Samples: 2, Incapacitations: 1}, profile.Recordings[0].Medical)
	require.Len(t, profile.AuthoredRecordings, 1)
	assert.Equal(t, op.ID, profile.AuthoredRecordings[0].OperationID)

	nomad, err := repo.GetPlayerProfile(t.Context(), "", "Nomad")
	require.NoError(t, err)
	assert.Equal(t, 1, nomad.VehicleKills)
	assert.Equal(t, 2, nomad.Deaths, "killed once and once by their own grenade")
	assert.Equal(t, 1, nomad.Kills)
	assert.Nil(t, nomad.Recordings[0].Medical)
	assert.Empty(t, nomad.AuthoredRecordings)

	pending, err := repo.SelectPlayerIndexBackfill(t.Context())
	require.NoError(t, err)
	assert.Empty(t, pending, "computing the stats indexed the players")
}

func TestIndexPlayersFor(t *testing.T) {
	dir := t.TempDir()
	writeRecording(t, dir, "synthetic", playersRecording)

	repo := newMockRepo()
	w := NewWorker(repo, Config{DataDir: dir})
	op := server.Operation{ID: 7, Filename: "synthetic"}
	require.NoError(t, w.IndexPlayersFor(t.Context(), op))
	assert.Len(t, repo.players[7], 2)

	assert.ErrorContains(t, w.IndexPlayersFor(t.Context(), server.Operation{ID: 8, Filename: "missing"}), "read manifest for players")

	failing := newErrorMockRepo()
	failing.replacePlayersErr = errors.New("index boom")
	w = NewWorker(failing, Config{DataDir: dir})
	assert.ErrorContains(t, w.IndexPlayersFor(t.Context(), op), "index boom")
	assert.ErrorContains(t, w.ComputeStatsFor(t.Context(), op), "index players")
}

func TestStorePlayerIndexHonorsCancellation(t *testing.T) {
	dir := t.TempDir()
	w := NewWorker(newMockRepo(), Config{DataDir: dir})
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	err := w.storePlayerIndex(ctx, server.Operation{ID: 1, Filename: "unused"}, &storage.Manifest{SnapshotUnitIDs: []uint32{7}}, "")
	require.ErrorIs(t, err, context.Canceled, "cancellation while reading declared medical snapshots stops indexing")

	// The movement reader also honors cancellation while streaming a JSON
	// manifest, even when there are no medical snapshot sidecars to read first.
	data := []byte(`{"endFrame":10,"captureDelay":1,"entities":[{"id":1,"type":"unit","name":"Walker","isPlayer":1,"startFrameNum":0,"positions":[]}]}`)
	require.NoError(t, os.WriteFile(filepath.Join(dir, "walk.json"), data, 0o600))
	ctx, cancel = context.WithCancel(t.Context())
	cancel()
	manifest := &storage.Manifest{
		CaptureDelayMs: 1000,
		EndFrame:       10,
		Entities:       []storage.EntityDef{{ID: 1, Type: "unit", Name: "Walker", IsPlayer: true}},
	}
	err = w.storePlayerIndex(ctx, server.Operation{ID: 2, Filename: "walk"}, manifest, filepath.Join(dir, "walk.json"))
	require.ErrorIs(t, err, context.Canceled, "cancellation in movement sampling is propagated")
}

func TestStorePlayerIndexInitializesMovementOnlyParticipation(t *testing.T) {
	dir := t.TempDir()
	data := []byte(`{"endFrame":10,"captureDelay":1,"entities":[{"id":1,"type":"unit","name":"Walker","isPlayer":1,"startFrameNum":2,"positions":[[[0,0,0],0,1,0,"Walker",1],[[0,0,0],0,1,0,"Walker",1],[[0,0,0],0,1,0,"Walker",1],[[0,0,0],0,1,0,"Walker",1],[[0,0,0],0,1,0,"Walker",1],[[3,4,0],0,1,0,"Walker",1]]}]}`)
	require.NoError(t, os.WriteFile(filepath.Join(dir, "walk.json"), data, 0o600))
	repo := newMockRepo()
	w := NewWorker(repo, Config{DataDir: dir})
	manifest := &storage.Manifest{
		CaptureDelayMs: 1000,
		EndFrame:       10,
		Entities:       []storage.EntityDef{{ID: 1, Type: "unit", Name: "Walker", IsPlayer: true, StartFrame: 2, EndFrame: 1}},
	}
	players := computePlayers(manifest)
	require.Nil(t, players[0].Participation, "invalid slot lifetime contributes no participation")
	require.NoError(t, w.storePlayerIndex(t.Context(), server.Operation{ID: 3, Filename: "walk"}, manifest, filepath.Join(dir, "walk.json")))
	require.Len(t, repo.players[3], 1)
	require.NotNil(t, repo.players[3][0].Participation)
	require.NotNil(t, repo.players[3][0].Participation.DistanceTraveledMeters)
	assert.Equal(t, 5.0, *repo.players[3][0].Participation.DistanceTraveledMeters)
	require.NotNil(t, repo.players[3][0].Participation.PlayTimeSeconds)
	assert.Equal(t, 6.0, *repo.players[3][0].Participation.PlayTimeSeconds)

	// With only one sampled frame in range, control-state playtime is still
	// useful even though there is not enough position data to measure distance.
	manifest.EndFrame = 6
	require.NoError(t, w.storePlayerIndex(t.Context(), server.Operation{ID: 4, Filename: "walk"}, manifest, filepath.Join(dir, "walk.json")))
	require.NotNil(t, repo.players[4][0].Participation)
	assert.Nil(t, repo.players[4][0].Participation.DistanceTraveledMeters)
	require.NotNil(t, repo.players[4][0].Participation.PlayTimeSeconds)
}

func TestConvertOperationIndexesPlayers(t *testing.T) {
	dir := t.TempDir()
	writeRecording(t, dir, "synthetic", uidRecording)

	repo := newMockRepo()
	w := NewWorker(repo, Config{DataDir: dir})
	require.NoError(t, w.convertOperation(t.Context(), server.Operation{ID: 1, Filename: "synthetic"}))
	distance := 50.0
	playTime := 1.0
	assert.Equal(t, []server.OperationPlayer{
		{UID: "76561190000000001", Name: "Nosey", Side: "WEST", Kills: 1, Combat: &server.PlayerCombat{Shots: new(int), LongestKillDistance: &distance}, Participation: &server.PlayerParticipation{PlayTimeSeconds: &playTime}},
		{UID: "76561190000000002", Name: "Nomad", Side: "EAST", Deaths: 1, Combat: &server.PlayerCombat{Shots: new(int)}, Participation: &server.PlayerParticipation{PlayTimeSeconds: &playTime}},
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
	repo := newMockRepo()
	w := NewWorker(repo, Config{DataDir: dir})
	uidsOf := func(m *storage.Manifest) []string {
		var uids []string
		for _, ent := range m.Entities {
			uids = append(uids, ent.PlayerUID)
		}
		return uids
	}

	writeRecording(t, dir, "converted", uidRecording)
	require.NoError(t, w.engine.Convert(t.Context(), filepath.Join(dir, "converted.json.gz"), filepath.Join(dir, "converted")))
	m, jsonPath, err := w.readManifest(t.Context(), "converted")
	require.NoError(t, err)
	assert.Equal(t, filepath.Join(dir, "converted.json.gz"), jsonPath)
	assert.Equal(t, []string{"76561190000000001", ""}, uidsOf(m), "the JSON source wins over the converted protobuf")
	assert.Equal(t, "connected", m.Events[0].Type)
	assert.Equal(t, "76561190000000002", m.Events[0].PlayerUID)

	require.NoError(t, os.Remove(filepath.Join(dir, "converted.json.gz")))
	m, jsonPath, err = w.readManifest(t.Context(), "converted")
	require.NoError(t, err)
	assert.Empty(t, jsonPath)
	assert.Equal(t, "Synthetic UIDs", m.MissionName)
	assert.Equal(t, []string{"", ""}, uidsOf(m), "without its JSON the converted protobuf has no UIDs")

	writeRecording(t, dir, "snapshots", playersRecording)
	legacyJSON := filepath.Join(dir, "snapshots.json.gz")
	require.NoError(t, w.engine.Convert(t.Context(), legacyJSON, filepath.Join(dir, "snapshots")))
	require.NoError(t, os.Remove(legacyJSON))
	m, jsonPath, err = w.readManifest(t.Context(), "snapshots")
	require.NoError(t, err)
	assert.Empty(t, jsonPath)
	assert.Empty(t, m.MissionAuthor, "v1 Protobuf does not contain author credits")
	require.Contains(t, m.SnapshotUnitIDs, uint32(4))
	require.NoError(t, w.IndexPlayersFor(t.Context(), server.Operation{ID: 5, Filename: "snapshots"}))
	assert.Equal(t, &server.PlayerMedical{Samples: 2, Incapacitations: 1}, repo.players[5][0].Medical)

	writeRecording(t, dir, "unconverted", uidRecording)
	m, jsonPath, err = w.readManifest(t.Context(), "unconverted")
	require.NoError(t, err)
	assert.Equal(t, filepath.Join(dir, "unconverted.json.gz"), jsonPath)
	assert.Equal(t, []string{"76561190000000001", ""}, uidsOf(m))

	require.NoError(t, os.MkdirAll(filepath.Join(dir, "native"), 0o755))
	data, err := proto.Marshal(&pbv2.Manifest{
		Version: 2, FrameCount: 5, Mission: &pbv2.MissionMeta{Author: "Viper"},
		Soldiers: []*pbv2.SoldierDef{{Id: 1, Name: "Viper", IsPlayer: true, PlayerUid: "76561190000000005"}},
	})
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(dir, "native", "manifest.pb"), data, 0o644))
	// A stray JSON next to a native recording is not read.
	writeRecording(t, dir, "native", uidRecording)
	m, jsonPath, err = w.readManifest(t.Context(), "native")
	require.NoError(t, err)
	assert.Empty(t, jsonPath)
	assert.Equal(t, uint32(2), m.Version)
	assert.Equal(t, []string{"76561190000000005"}, uidsOf(m))
	assert.Equal(t, "Viper", m.MissionAuthor)

	_, _, err = w.readManifest(t.Context(), "missing")
	assert.EqualError(t, err, "recording not found: missing")
}

func TestPlayerIndexRetriesMissingSidecar(t *testing.T) {
	ctx := t.Context()
	dir := t.TempDir()
	repo, err := server.NewRepoOperation(filepath.Join(dir, "operations.db"))
	require.NoError(t, err)
	t.Cleanup(func() { _ = repo.Close() })
	op := &server.Operation{
		WorldName: "altis", MissionName: "Synthetic snapshots", Filename: "native",
		Date: "2026-01-01", ConversionStatus: server.ConversionStatusCompleted,
	}
	require.NoError(t, repo.Store(ctx, op))
	native := filepath.Join(dir, op.Filename)
	require.NoError(t, os.MkdirAll(native, 0o755))
	data, err := proto.Marshal(&pbv2.Manifest{
		Version: 2, FrameCount: 5, Mission: &pbv2.MissionMeta{Author: "Viper"}, SnapshotUnitIds: []uint32{1},
		Soldiers: []*pbv2.SoldierDef{{Id: 1, Name: "Viper", IsPlayer: true}},
	})
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(native, "manifest.pb"), data, 0o644))

	w := NewWorker(repo, Config{DataDir: dir})
	require.NoError(t, w.IndexPlayersFor(ctx, *op))
	profile, err := repo.GetPlayerProfile(ctx, "", "Viper")
	require.NoError(t, err)
	require.Len(t, profile.AuthoredRecordings, 1)
	assert.Nil(t, profile.Recordings[0].Medical)
	pending, err := repo.SelectPlayerIndexBackfill(ctx)
	require.NoError(t, err)
	require.Len(t, pending, 1)

	require.NoError(t, storage.WritePlayerSnapshots(native, map[uint32][]*pbv1.Event{
		1: {{Type: "medicalSnapshot", FrameNum: 2, Message: `{"unitId":1,"ace":{"unconscious":false}}`}, {Type: "inventorySnapshot"}},
	}))
	w.backfillPlayerIndex(ctx)
	pending, err = repo.SelectPlayerIndexBackfill(ctx)
	require.NoError(t, err)
	assert.Empty(t, pending)
	profile, err = repo.GetPlayerProfile(ctx, "", "Viper")
	require.NoError(t, err)
	assert.Equal(t, &server.PlayerMedical{Samples: 1}, profile.Recordings[0].Medical)
}

func TestPlayerIndexRetriesTruncatedUnitZeroSidecar(t *testing.T) {
	ctx := t.Context()
	dir := t.TempDir()
	const filename = "snapshot-zero"
	writeRecording(t, dir, filename, `{
		"worldName":"altis","missionName":"Synthetic snapshots","captureDelay":1,"endFrame":1,
		"entities":[{"id":0,"type":"unit","name":"Zero","isPlayer":1,"positions":[[[0,0],0,1,0,"Zero",1]]}],
		"events":[[0,"medicalSnapshot",{"unitId":0,"ace":{"unconscious":false}}]]
	}`)
	jsonPath := filepath.Join(dir, filename+".json.gz")
	output := filepath.Join(dir, filename)
	require.NoError(t, storage.NewProtobufEngine(dir).Convert(ctx, jsonPath, output))
	require.NoError(t, os.Remove(jsonPath))
	sidecar := filepath.Join(output, storage.SnapshotsDirName, "0.pb")
	data, err := os.ReadFile(sidecar)
	require.NoError(t, err)
	require.NoError(t, os.Truncate(sidecar, 0))

	repo, err := server.NewRepoOperation(filepath.Join(dir, "operations.db"))
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, repo.Close()) })
	op := &server.Operation{Filename: filename, WorldName: "altis", MissionName: "Synthetic snapshots",
		StorageFormat: "protobuf", ConversionStatus: server.ConversionStatusCompleted}
	require.NoError(t, repo.Store(ctx, op))
	worker := NewWorker(repo, Config{DataDir: dir})
	worker.BackfillStats(ctx)
	report, err := repo.MissionStatistics(ctx, op.ID)
	require.NoError(t, err)
	assert.False(t, report.IndexReady)
	require.Len(t, report.Players, 1)
	assert.Nil(t, report.Players[0].Medical)

	require.NoError(t, os.WriteFile(sidecar, data, 0o600))
	worker.BackfillStats(ctx)
	report, err = repo.MissionStatistics(ctx, op.ID)
	require.NoError(t, err)
	assert.True(t, report.IndexReady)
	require.Len(t, report.Players, 1)
	assert.Equal(t, &server.PlayerMedical{Samples: 1}, report.Players[0].Medical)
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
	report, err := repo.MissionStatistics(t.Context(), op.ID)
	require.NoError(t, err)
	assert.True(t, report.IndexReady)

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

func TestBackfillKeepsAttributionWhenPlainJSONIsLessComplete(t *testing.T) {
	ctx := t.Context()
	const filename = "copies"
	const uid = "76561190000000001"
	const author = "Synthetic author"
	const source = `{"missionName":"Copies","captureDelay":1,"endFrame":0,
		"missionAuthor":"` + author + `","entities":[{"id":1,"type":"unit","name":"Walker","isPlayer":1,
		"playerUid":"` + uid + `","positions":[[[0,0],0,1,0,"Walker",1]]}]}`
	for name, removed := range map[string]string{
		"missing UID":    `"playerUid":"` + uid + `",`,
		"missing author": `"missionAuthor":"` + author + `",`,
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			writeRecording(t, dir, filename, source)
			require.NoError(t, os.WriteFile(filepath.Join(dir, filename+".json"), []byte(strings.Replace(source, removed, "", 1)), 0o600))
			gzipPath := filepath.Join(dir, filename+".json.gz")
			original, err := os.ReadFile(gzipPath)
			require.NoError(t, err)
			repo, err := server.NewRepoOperation(filepath.Join(dir, "operations.db"))
			require.NoError(t, err)
			t.Cleanup(func() { assert.NoError(t, repo.Close()) })
			op := server.Operation{Filename: filename, WorldName: "altis", MissionName: "Copies", StorageFormat: "json", ConversionStatus: server.ConversionStatusCompleted}
			require.NoError(t, repo.Store(ctx, &op))
			worker := NewWorker(repo, Config{DataDir: dir})
			assertIndex := func(ready bool) {
				t.Helper()
				report, err := repo.MissionStatistics(ctx, op.ID)
				require.NoError(t, err)
				assert.Equal(t, ready, report.IndexReady)
				assert.Equal(t, author, report.Author)
				require.Len(t, report.Players, 1)
				assert.Equal(t, uid, report.Players[0].UID)
			}
			worker.BackfillStats(ctx)
			assertIndex(true)

			require.NoError(t, os.WriteFile(gzipPath, original[:len(original)/2], 0o600))
			require.NoError(t, worker.IndexPlayersFor(ctx, op))
			worker.BackfillStats(ctx)
			assertIndex(false)

			require.NoError(t, os.WriteFile(gzipPath, original, 0o600))
			worker.BackfillStats(ctx)
			assertIndex(true)
		})
	}
}

func TestPlayerIndexReadsPositionsFromProtobufOnlyAndRetriesBrokenJSON(t *testing.T) {
	t.Run("intentional protobuf-only recording indexes from protobuf", func(t *testing.T) {
		dir := t.TempDir()
		recording := `{
			"worldName":"altis", "missionName":"Fallback", "captureDelay":5, "endFrame":2,
			"entities":[{"id":1, "type":"unit", "name":"Walker", "side":"WEST", "isPlayer":1,
				"positions":[[[10,10],0,1],[[12,10],0,1],[[14,10],0,1]]}]
		}`
		writeRecording(t, dir, "pbonly", recording)
		repo, err := server.NewRepoOperation(filepath.Join(dir, "operations.db"))
		require.NoError(t, err)
		t.Cleanup(func() { assert.NoError(t, repo.Close()) })
		ctx := t.Context()
		worker := NewWorker(repo, Config{DataDir: dir})
		jsonPath := filepath.Join(dir, "pbonly.json.gz")
		require.NoError(t, worker.engine.Convert(ctx, jsonPath, filepath.Join(dir, "pbonly")))
		require.NoError(t, os.Remove(jsonPath))

		op := &server.Operation{
			Filename: "pbonly", WorldName: "altis", MissionName: "Fallback",
			StorageFormat: "protobuf", ConversionStatus: server.ConversionStatusCompleted,
		}
		require.NoError(t, repo.Store(ctx, op))
		require.NoError(t, worker.IndexPlayersFor(ctx, *op))
		report, err := repo.MissionStatistics(ctx, op.ID)
		require.NoError(t, err)
		assert.True(t, report.IndexReady)
		require.Len(t, report.Players, 1)
		participation := report.Players[0].Participation
		require.NotNil(t, participation)
		require.NotNil(t, participation.DistanceTraveledMeters)
		assert.Equal(t, 4.0, *participation.DistanceTraveledMeters)
		require.NotNil(t, participation.PlayTimeSeconds)
		assert.Equal(t, 15.0, *participation.PlayTimeSeconds)
	})

	t.Run("temporarily broken v1 JSON preserves existing attribution and retries on restore", func(t *testing.T) {
		dir := t.TempDir()
		recording := `{
			"worldName":"altis", "missionName":"Rich", "missionAuthor":"Mission Maker",
			"captureDelay":1, "endFrame":2,
			"entities":[{"id":1, "type":"unit", "name":"Nosey", "side":"WEST", "isPlayer":1,
				"playerUid":"76561190000000001", "positions":[[[10,10],0,1,0,"Nosey",1]]}]
		}`
		writeRecording(t, dir, "rich", recording)
		repo, err := server.NewRepoOperation(filepath.Join(dir, "operations.db"))
		require.NoError(t, err)
		t.Cleanup(func() { assert.NoError(t, repo.Close()) })
		ctx := t.Context()
		worker := NewWorker(repo, Config{DataDir: dir})
		jsonPath := filepath.Join(dir, "rich.json.gz")
		require.NoError(t, worker.engine.Convert(ctx, jsonPath, filepath.Join(dir, "rich")))
		goodJSON, err := os.ReadFile(jsonPath)
		require.NoError(t, err)

		op := &server.Operation{
			Filename: "rich", WorldName: "altis", MissionName: "Rich",
			StorageFormat: "protobuf", ConversionStatus: server.ConversionStatusCompleted,
		}
		require.NoError(t, repo.Store(ctx, op))

		// First index while JSON is broken: fails instead of publishing degraded empty-author/name-only data.
		require.NoError(t, os.WriteFile(jsonPath, []byte(`{"entities":[`), 0o600))
		worker.backfillPlayerIndex(ctx)
		pending, err := repo.SelectPlayerIndexBackfill(ctx)
		require.NoError(t, err)
		require.Len(t, pending, 1, "broken JSON source must stay eligible for retry")

		// Restore JSON and backfill: full author and Steam UID are indexed.
		require.NoError(t, os.WriteFile(jsonPath, goodJSON, 0o600))
		worker.backfillPlayerIndex(ctx)
		report, err := repo.MissionStatistics(ctx, op.ID)
		require.NoError(t, err)
		assert.True(t, report.IndexReady)
		assert.Equal(t, "Mission Maker", report.Author)
		require.Len(t, report.Players, 1)
		assert.Equal(t, "76561190000000001", report.Players[0].UID)

		// If JSON breaks during a later re-index, existing richer attribution is preserved.
		require.NoError(t, os.WriteFile(jsonPath, []byte(`{"entities":[`), 0o600))
		assert.Error(t, worker.IndexPlayersFor(ctx, *op))
		report, err = repo.MissionStatistics(ctx, op.ID)
		require.NoError(t, err)
		assert.Equal(t, "Mission Maker", report.Author)
		require.Len(t, report.Players, 1)
		assert.Equal(t, "76561190000000001", report.Players[0].UID)
	})
}

func TestPlayerIndexEventFrameFactionSwitchInJSON(t *testing.T) {
	dir := t.TempDir()
	recording := `{
		"worldName":"altis", "missionName":"SideSwitch", "captureDelay":1, "endFrame":2,
		"entities":[
			{"id":1, "type":"unit", "name":"Switcher", "side":"WEST", "isPlayer":1, "playerUid":"76561190000000011",
				"positions":[
					[[0,0],0,1,0,"Switcher",1,0,"Alpha","WEST"],
					[[1,0],0,1,0,"Switcher",1,0,"Alpha","EAST"],
					[[2,0],0,1,0,"Switcher",1,0,"Alpha","EAST"]
				]},
			{"id":2, "type":"unit", "name":"WestTarget", "side":"WEST", "isPlayer":1, "playerUid":"76561190000000012",
				"positions":[
					[[10,0],0,1,0,"WestTarget",1,0,"Bravo","WEST"],
					[[10,0],0,1,0,"WestTarget",1,0,"Bravo","WEST"],
					[[10,0],0,1,0,"WestTarget",1,0,"Bravo","WEST"]
				]},
			{"id":3, "type":"unit", "name":"EastTarget", "side":"EAST", "isPlayer":1, "playerUid":"76561190000000013",
				"positions":[
					[[20,0],0,1,0,"EastTarget",1,0,"Charlie","EAST"],
					[[20,0],0,1,0,"EastTarget",1,0,"Charlie","EAST"],
					[[20,0],0,1,0,"EastTarget",1,0,"Charlie","EAST"]
				]}
		],
		"events":[
			[2, "hit", 2, [1, "MX"], 10],
			[2, "killed", 2, [1, "MX"], 10],
			[2, "hit", 3, [1, "MX"], 20],
			[2, "killed", 3, [1, "MX"], 20]
		]
	}`
	writeRecording(t, dir, "switch", recording)
	repo, err := server.NewRepoOperation(filepath.Join(dir, "operations.db"))
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, repo.Close()) })
	op := &server.Operation{
		Filename: "switch", WorldName: "altis", MissionName: "SideSwitch",
		StorageFormat: "json", ConversionStatus: server.ConversionStatusCompleted,
	}
	require.NoError(t, repo.Store(t.Context(), op))
	worker := NewWorker(repo, Config{DataDir: dir})
	require.NoError(t, worker.IndexPlayersFor(t.Context(), *op))

	report, err := repo.MissionStatistics(t.Context(), op.ID)
	require.NoError(t, err)
	var switcher *server.PlayerMission
	for i := range report.Players {
		if report.Players[i].Name == "Switcher" {
			switcher = &report.Players[i]
		}
	}
	require.NotNil(t, switcher)
	// After switching WEST -> EAST, hitting/killing WestTarget is enemy combat (0 FF),
	// while hitting/killing EastTarget is friendly fire (1 team hit, 1 team kill).
	assert.Equal(t, 2, switcher.Kills)
	assert.Equal(t, 1, switcher.TeamKills)
	require.NotNil(t, switcher.Combat)
	assert.Equal(t, 2, switcher.Combat.Hits)
	assert.Equal(t, 1, switcher.Combat.TeamHits)

	require.Len(t, report.Weapons, 1)
	assert.Equal(t, 1, report.Weapons[0].TeamHits)
	assert.Equal(t, 1, report.Weapons[0].TeamKills)
}

func TestBackfillRepairsMovementAfterTruncatedChunkIsRestored(t *testing.T) {
	dir := t.TempDir()
	recording := `{
		"worldName":"altis", "missionName":"TruncChunk", "captureDelay":1, "endFrame":10,
		"entities":[{"id":1, "type":"unit", "name":"Walker", "side":"WEST", "isPlayer":1,
			"positions":[
				[[0,0],0,1,0,"Walker",1],[[0,0],0,1,0,"Walker",1],[[0,0],0,1,0,"Walker",1],
				[[0,0],0,1,0,"Walker",1],[[0,0],0,1,0,"Walker",1],[[1,0],0,1,0,"Walker",1],
				[[1,0],0,1,0,"Walker",1],[[1,0],0,1,0,"Walker",1],[[1,0],0,1,0,"Walker",1],
				[[1,0],0,1,0,"Walker",1],[[2,0],0,1,0,"Walker",1]
			]}]
	}`
	writeRecording(t, dir, "trunc", recording)
	repo, err := server.NewRepoOperation(filepath.Join(dir, "operations.db"))
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, repo.Close()) })
	ctx := t.Context()
	worker := NewWorker(repo, Config{DataDir: dir})
	jsonPath := filepath.Join(dir, "trunc.json.gz")
	require.NoError(t, worker.engine.Convert(ctx, jsonPath, filepath.Join(dir, "trunc")))
	require.NoError(t, os.Remove(jsonPath))

	chunkPath := filepath.Join(dir, "trunc", "chunks", "0000.pb")
	goodChunk, err := os.ReadFile(chunkPath)
	require.NoError(t, err)
	// Truncate the declared 11-frame chunk to zero bytes.
	require.NoError(t, os.WriteFile(chunkPath, []byte{}, 0o600))

	op := &server.Operation{
		Filename: "trunc", WorldName: "altis", MissionName: "TruncChunk",
		StorageFormat: "protobuf", ConversionStatus: server.ConversionStatusCompleted,
	}
	require.NoError(t, repo.Store(ctx, op))
	failing := newErrorMockRepo()
	failing.markPlayerIndexIncompleteErr = errors.New("could not mark the index for retry")
	require.ErrorIs(t, NewWorker(failing, Config{DataDir: dir}).IndexPlayersFor(ctx, *op), failing.markPlayerIndexIncompleteErr)
	worker.backfillPlayerIndex(ctx)

	report, err := repo.MissionStatistics(ctx, op.ID)
	require.NoError(t, err)
	assert.False(t, report.IndexReady, "zero-byte chunk must keep index incomplete")
	pending, err := repo.SelectPlayerIndexBackfill(ctx)
	require.NoError(t, err)
	require.Len(t, pending, 1, "incomplete movement index must remain eligible for backfill retry")

	// Restore the chunk and run backfill again: movement is now 2 m and indexReady is true.
	require.NoError(t, os.WriteFile(chunkPath, goodChunk, 0o600))
	worker.backfillPlayerIndex(ctx)
	report, err = repo.MissionStatistics(ctx, op.ID)
	require.NoError(t, err)
	assert.True(t, report.IndexReady)
	require.Len(t, report.Players, 1)
	require.NotNil(t, report.Players[0].Participation)
	require.NotNil(t, report.Players[0].Participation.DistanceTraveledMeters)
	assert.Equal(t, 2.0, *report.Players[0].Participation.DistanceTraveledMeters)
}

func TestPlayerIndexDistinguishesAIOnlyFromUnrecordedControl(t *testing.T) {
	for _, tc := range []struct {
		name, position string
		kills          int
		seconds        float64
	}{
		{name: "observed AI", position: `[[0,0],0,1,0,"Walker",0]`, kills: 0, seconds: 0},
		{name: "legacy without flags", position: `[[0,0],0,1]`, kills: 1, seconds: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			const filename = "control"
			writeRecording(t, dir, filename, `{
				"worldName":"altis","missionName":"Slot control","captureDelay":1,"endFrame":0,
				"entities":[{"id":1,"type":"unit","name":"Walker","side":"WEST","isPlayer":1,
					"positions":[`+tc.position+`]}, {"id":2,"type":"unit","name":"Target","side":"EAST"}],
				"events":[[0,"killed",2,[1,"rifle"],50]]
			}`)
			repo := newMockRepo()
			worker := NewWorker(repo, Config{DataDir: dir})
			require.NoError(t, worker.IndexPlayersFor(t.Context(), server.Operation{ID: 1, Filename: filename}))
			require.Len(t, repo.players[1], 1)
			player := repo.players[1][0]
			assert.Equal(t, tc.kills, player.Kills)
			require.NotNil(t, player.Participation)
			require.NotNil(t, player.Participation.PlayTimeSeconds)
			assert.Equal(t, tc.seconds, *player.Participation.PlayTimeSeconds)
		})
	}
}

func TestPlayerIndexUsesLegacyEntityBoundsForSlotTime(t *testing.T) {
	dir := t.TempDir()
	writeRecording(t, dir, "legacy", `{
		"worldName":"altis", "missionName":"Legacy", "captureDelay":1, "endFrame":100,
		"entities":[{"id":1, "type":"unit", "name":"Walker", "side":"WEST", "isPlayer":1,
			"startFrameNum":6, "positions":[[[10,10],0,1],[[11,10],0,1],[[12,10],0,1]]}]
	}`)
	repo := newMockRepo()
	worker := NewWorker(repo, Config{DataDir: dir})
	require.NoError(t, worker.IndexPlayersFor(t.Context(), server.Operation{ID: 1, Filename: "legacy"}))
	require.Len(t, repo.players[1], 1)
	participation := repo.players[1][0].Participation
	require.NotNil(t, participation)
	require.NotNil(t, participation.PlayTimeSeconds)
	assert.Equal(t, 3.0, *participation.PlayTimeSeconds)
}

type retryPlayerIndexRepo struct {
	*playerBackfillRepo
	attempts int
	indexed  chan struct{}
}

func (r *retryPlayerIndexRepo) ReplaceOperationPlayers(ctx context.Context, id int64, author string, options server.PlayerIndexOptions, stats server.IndexedMissionStatistics, players []server.OperationPlayer) error {
	r.attempts++
	if r.attempts == 1 {
		return errors.New("temporary write failure")
	}
	if err := r.mockRepo.ReplaceOperationPlayers(ctx, id, author, options, stats, players); err != nil {
		return err
	}
	r.ops = nil
	close(r.indexed)
	return nil
}

func TestStatsBackfillRetriesPlayerIndexWithoutRestart(t *testing.T) {
	dir := t.TempDir()
	writeRecording(t, dir, "synthetic", playersRecording)
	synctest.Test(t, func(t *testing.T) {
		repo := &retryPlayerIndexRepo{
			playerBackfillRepo: &playerBackfillRepo{
				mockRepo: newMockRepo(),
				ops:      []server.Operation{{ID: 1, Filename: "synthetic"}},
			},
			indexed: make(chan struct{}),
		}
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		worker := NewWorker(repo, Config{DataDir: dir, Interval: -time.Second})
		go worker.StartStatsBackfill(ctx)
		select {
		case <-repo.indexed:
			cancel()
		case <-time.After(6 * time.Minute):
			t.Fatal("player index was not retried")
		}
		synctest.Wait()
		assert.Len(t, repo.players[1], 2)
		assert.Equal(t, 2, repo.attempts)
	})
}

func TestPlayerIndexPreservesRicherAttributionWhenV1JSONTemporarilyAbsent(t *testing.T) {
	ctx := t.Context()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "operations.db")
	repo, err := server.NewRepoOperation(dbPath)
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, repo.Close()) })

	// Create a converted v1 recording whose JSON carries author + Steam UID.
	const uid = "76561190000000077"
	jsonPath := filepath.Join(dir, "richer_v1.json.gz")
	writeRecording(t, dir, "richer_v1", `{
		"worldName":"altis", "missionName":"Richer V1", "missionAuthor":"MissionMaker",
		"captureDelay":1, "endFrame":10,
		"entities":[{"id":1, "type":"unit", "name":"Viper", "side":"WEST", "isPlayer":1, "startFrameNum":0,
			"positions":[[[0,0],0,1,0,"Viper",1],[[5,0],0,1,0,"Viper",1]], "framesFired":[]}],
		"events":[[0, "connected", "Viper", "`+uid+`"]]
	}`)
	require.NoError(t, storage.NewProtobufEngine(dir).Convert(ctx, jsonPath, filepath.Join(dir, "richer_v1")))

	// Seed a revision-1 index row with the Steam UID and mission author, then move
	// the JSON file aside before running the upgrade sweep.
	op := &server.Operation{
		WorldName: "altis", MissionName: "Richer V1", Filename: "richer_v1", Date: "2026-02-01",
		MissionDuration: 11, StorageFormat: "protobuf", ConversionStatus: server.ConversionStatusCompleted,
	}
	require.NoError(t, repo.Store(ctx, op))
	require.NoError(t, repo.ReplaceOperationPlayers(ctx, op.ID, "MissionMaker", server.PlayerIndexOptions{}, server.IndexedMissionStatistics{}, []server.OperationPlayer{
		{UID: uid, Name: "Viper", Side: "WEST"},
	}))
	db, err := sql.Open("sqlite3", dbPath)
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, db.Close()) })
	_, err = db.ExecContext(ctx, `UPDATE operations SET player_index_revision = 1 WHERE id = ?`, op.ID)
	require.NoError(t, err)

	asidePath := filepath.Join(dir, "richer_v1.aside")
	require.NoError(t, os.Rename(jsonPath, asidePath))

	// Also add a genuinely protobuf-only v1 recording (no prior UID/author) to
	// verify it still completes cleanly.
	pbOnlyJSON := filepath.Join(dir, "pbonly_v1.json.gz")
	writeRecording(t, dir, "pbonly_v1", `{
		"worldName":"altis", "missionName":"PB Only", "captureDelay":1, "endFrame":5,
		"entities":[{"id":1, "type":"unit", "name":"Solo", "side":"WEST", "isPlayer":1, "startFrameNum":0,
			"positions":[[[0,0],0,1,0,"Solo",1]], "framesFired":[]}],
		"events":[]
	}`)
	require.NoError(t, storage.NewProtobufEngine(dir).Convert(ctx, pbOnlyJSON, filepath.Join(dir, "pbonly_v1")))
	require.NoError(t, os.Remove(pbOnlyJSON))
	pbOnlyOp := &server.Operation{
		WorldName: "altis", MissionName: "PB Only", Filename: "pbonly_v1", Date: "2026-02-02",
		MissionDuration: 6, StorageFormat: "protobuf", ConversionStatus: server.ConversionStatusCompleted,
	}
	require.NoError(t, repo.Store(ctx, pbOnlyOp))

	worker := NewWorker(repo, Config{DataDir: dir})
	worker.backfillPlayerIndex(ctx)

	// The richer v1 recording kept its author & UID and remained retryable.
	report, err := repo.MissionStatistics(ctx, op.ID)
	require.NoError(t, err)
	assert.False(t, report.IndexReady, "absent JSON must not finalize degraded v1 protobuf over richer index")
	assert.Equal(t, "MissionMaker", report.Author)
	require.Len(t, report.Players, 1)
	assert.Equal(t, uid, report.Players[0].UID)
	pending, err := repo.SelectPlayerIndexBackfill(ctx)
	require.NoError(t, err)
	require.Len(t, pending, 1)
	assert.Equal(t, op.ID, pending[0].ID)

	// The genuinely protobuf-only recording finished cleanly.
	pbOnlyReport, err := repo.MissionStatistics(ctx, pbOnlyOp.ID)
	require.NoError(t, err)
	assert.True(t, pbOnlyReport.IndexReady)

	// Restore the JSON copy and run backfill again: the upgrade now finishes with full attribution.
	require.NoError(t, os.Rename(asidePath, jsonPath))
	worker.backfillPlayerIndex(ctx)

	report, err = repo.MissionStatistics(ctx, op.ID)
	require.NoError(t, err)
	assert.True(t, report.IndexReady)
	assert.Equal(t, "MissionMaker", report.Author)
	require.Len(t, report.Players, 1)
	assert.Equal(t, uid, report.Players[0].UID)
	pending, err = repo.SelectPlayerIndexBackfill(ctx)
	require.NoError(t, err)
	assert.Empty(t, pending)
}
