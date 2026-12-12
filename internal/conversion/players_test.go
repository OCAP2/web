package conversion

import (
	"bytes"
	"compress/gzip"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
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
	kills, vehicles, friendly := schema19KillCounts(manifest, buildPlayerRoster(manifest))
	assert.Equal(t, 3, kills)
	assert.Equal(t, 1, vehicles)
	assert.Equal(t, 1, friendly)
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
	err := w.storePlayerIndex(ctx, server.Operation{ID: 1, Filename: "unused"}, recordingCopy{manifest: &storage.Manifest{SnapshotUnitIDs: []uint32{7}}})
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
	err = w.storePlayerIndex(ctx, server.Operation{ID: 2, Filename: "walk"}, recordingCopy{manifest: manifest, jsonPath: filepath.Join(dir, "walk.json")})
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
	require.NoError(t, w.storePlayerIndex(t.Context(), server.Operation{ID: 3, Filename: "walk"}, recordingCopy{manifest: manifest, jsonPath: filepath.Join(dir, "walk.json")}))
	require.Len(t, repo.players[3], 1)
	require.NotNil(t, repo.players[3][0].Participation)
	require.NotNil(t, repo.players[3][0].Participation.DistanceTraveledMeters)
	assert.Equal(t, 5.0, *repo.players[3][0].Participation.DistanceTraveledMeters)
	require.NotNil(t, repo.players[3][0].Participation.PlayTimeSeconds)
	assert.Equal(t, 6.0, *repo.players[3][0].Participation.PlayTimeSeconds)

	// With only one sampled frame in range, control-state playtime is still
	// useful even though there is not enough position data to measure distance.
	manifest.EndFrame = 6
	require.NoError(t, w.storePlayerIndex(t.Context(), server.Operation{ID: 4, Filename: "walk"}, recordingCopy{manifest: manifest, jsonPath: filepath.Join(dir, "walk.json")}))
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
// without it, and records which copy was read.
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
	converted := server.Operation{Filename: "converted", StorageFormat: "protobuf", SchemaVersion: 1}

	writeRecording(t, dir, "converted", uidRecording)
	require.NoError(t, w.engine.Convert(t.Context(), filepath.Join(dir, "converted.json.gz"), filepath.Join(dir, "converted")))
	src, err := w.readManifest(t.Context(), converted)
	require.NoError(t, err)
	assert.Equal(t, filepath.Join(dir, "converted.json.gz"), src.jsonPath)
	assert.Equal(t, server.PlayerIndexSourceGzipJSON, src.source)
	assert.False(t, src.fallback)
	assert.Equal(t, []string{"76561190000000001", ""}, uidsOf(src.manifest), "the JSON source wins over the converted protobuf")
	assert.Equal(t, "connected", src.manifest.Events[0].Type)
	assert.Equal(t, "76561190000000002", src.manifest.Events[0].PlayerUID)

	require.NoError(t, os.Remove(filepath.Join(dir, "converted.json.gz")))
	src, err = w.readManifest(t.Context(), converted)
	require.NoError(t, err)
	assert.Empty(t, src.jsonPath)
	assert.Equal(t, server.PlayerIndexSourceConvertedProtobuf, src.source)
	assert.False(t, src.fallback)
	assert.Equal(t, "Synthetic UIDs", src.manifest.MissionName)
	assert.Equal(t, []string{"", ""}, uidsOf(src.manifest), "without its JSON the converted protobuf has no UIDs")

	writeRecording(t, dir, "snapshots", playersRecording)
	legacyJSON := filepath.Join(dir, "snapshots.json.gz")
	require.NoError(t, w.engine.Convert(t.Context(), legacyJSON, filepath.Join(dir, "snapshots")))
	require.NoError(t, os.Remove(legacyJSON))
	src, err = w.readManifest(t.Context(), server.Operation{Filename: "snapshots"})
	require.NoError(t, err)
	assert.Empty(t, src.jsonPath)
	assert.Empty(t, src.manifest.MissionAuthor, "v1 Protobuf does not contain author credits")
	require.Contains(t, src.manifest.SnapshotUnitIDs, uint32(4))
	require.NoError(t, w.IndexPlayersFor(t.Context(), server.Operation{ID: 5, Filename: "snapshots"}))
	assert.Equal(t, &server.PlayerMedical{Samples: 2, Incapacitations: 1}, repo.players[5][0].Medical)

	writeRecording(t, dir, "unconverted", uidRecording)
	unconverted := server.Operation{Filename: "unconverted", StorageFormat: "json", SchemaVersion: 1}
	src, err = w.readManifest(t.Context(), unconverted)
	require.NoError(t, err)
	assert.Equal(t, filepath.Join(dir, "unconverted.json.gz"), src.jsonPath)
	assert.Equal(t, server.PlayerIndexSourceGzipJSON, src.source)
	assert.False(t, src.fallback)
	assert.Equal(t, []string{"76561190000000001", ""}, uidsOf(src.manifest))

	// A plain .json is read in place of a .json.gz that cannot be read, and
	// is then a fallback. Without a .json.gz it is the recording itself.
	plain, err := os.ReadFile(filepath.Join(dir, "unconverted.json.gz"))
	require.NoError(t, err)
	gz, err := gzip.NewReader(bytes.NewReader(plain))
	require.NoError(t, err)
	plain, err = io.ReadAll(gz)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(dir, "unconverted.json"), plain, 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "unconverted.json.gz"), []byte("not gzip"), 0o600))
	src, err = w.readManifest(t.Context(), unconverted)
	require.NoError(t, err)
	assert.Equal(t, filepath.Join(dir, "unconverted.json"), src.jsonPath)
	assert.Equal(t, server.PlayerIndexSourcePlainJSON, src.source)
	assert.True(t, src.fallback, "the .json.gz beside it could not be read")
	require.NoError(t, os.Remove(filepath.Join(dir, "unconverted.json.gz")))
	src, err = w.readManifest(t.Context(), unconverted)
	require.NoError(t, err)
	assert.Equal(t, server.PlayerIndexSourcePlainJSON, src.source)
	assert.False(t, src.fallback, "a plain-only recording is not a fallback")

	require.NoError(t, os.MkdirAll(filepath.Join(dir, "native"), 0o755))
	data, err := proto.Marshal(&pbv2.Manifest{
		Version: 2, FrameCount: 5, Mission: &pbv2.MissionMeta{Author: "Viper"},
		Soldiers: []*pbv2.SoldierDef{{Id: 1, Name: "Viper", IsPlayer: true, PlayerUid: "76561190000000005"}},
	})
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(dir, "native", "manifest.pb"), data, 0o644))
	// A stray JSON next to a native recording is not read.
	writeRecording(t, dir, "native", uidRecording)
	native := server.Operation{Filename: "native", StorageFormat: "protobuf", SchemaVersion: 2}
	src, err = w.readManifest(t.Context(), native)
	require.NoError(t, err)
	assert.Empty(t, src.jsonPath)
	assert.Equal(t, server.PlayerIndexSourceNative, src.source)
	assert.False(t, src.fallback)
	assert.Equal(t, uint32(2), src.manifest.Version)
	assert.Equal(t, []string{"76561190000000005"}, uidsOf(src.manifest))
	assert.Equal(t, "Viper", src.manifest.MissionAuthor)

	// Without its manifest, the v1 copy of a native recording is a fallback.
	require.NoError(t, os.Remove(filepath.Join(dir, "native", "manifest.pb")))
	src, err = w.readManifest(t.Context(), native)
	require.NoError(t, err)
	assert.Equal(t, filepath.Join(dir, "native.json.gz"), src.jsonPath)
	assert.Equal(t, server.PlayerIndexSourceGzipJSON, src.source)
	assert.True(t, src.fallback)
	require.NoError(t, os.WriteFile(filepath.Join(dir, "native.json"), plain, 0o600))
	require.NoError(t, os.Remove(filepath.Join(dir, "native.json.gz")))
	src, err = w.readManifest(t.Context(), native)
	require.NoError(t, err)
	assert.Equal(t, server.PlayerIndexSourcePlainJSON, src.source)
	assert.True(t, src.fallback)

	_, err = w.readManifest(t.Context(), server.Operation{Filename: "missing"})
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
		Version: 2, FrameCount: 5, World: &pbv2.WorldMeta{WorldName: "altis"},
		Mission: &pbv2.MissionMeta{MissionName: "Synthetic snapshots", Author: "Viper"}, SnapshotUnitIds: []uint32{1},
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

func TestPlayerIndexKeepsMedicalFiguresDuringSidecarOutage(t *testing.T) {
	ctx := t.Context()
	dir := t.TempDir()
	const filename = "medical-retry"
	native := filepath.Join(dir, filename)
	require.NoError(t, os.MkdirAll(native, 0o755))
	data, err := proto.Marshal(&pbv2.Manifest{
		Version: 2, FrameCount: 2, World: &pbv2.WorldMeta{WorldName: "altis"},
		Mission: &pbv2.MissionMeta{MissionName: "Medical retry"}, SnapshotUnitIds: []uint32{1, 2},
		Soldiers: []*pbv2.SoldierDef{
			{Id: 1, Name: "Medic", Side: pbv2.Side_SIDE_WEST, IsPlayer: true},
			{Id: 2, Name: "New medic", Side: pbv2.Side_SIDE_WEST, IsPlayer: true},
		},
	})
	require.NoError(t, err)
	manifestPath := filepath.Join(native, "manifest.pb")
	require.NoError(t, os.WriteFile(manifestPath, data, 0o600))
	repo, err := server.NewRepoOperation(filepath.Join(dir, "operations.db"))
	require.NoError(t, err)
	defer func() { assert.NoError(t, repo.Close()) }()
	op := &server.Operation{Filename: filename, WorldName: "altis", MissionName: "Medical retry",
		StorageFormat: "protobuf", SchemaVersion: 2, ConversionStatus: server.ConversionStatusCompleted}
	require.NoError(t, repo.Store(ctx, op))
	sidecar := filepath.Join(native, storage.SnapshotsDirName, "1.pb")
	require.NoError(t, storage.WritePlayerSnapshots(native, map[uint32][]*pbv1.Event{1: {
		{Type: "medicalSnapshot", FrameNum: 0, Message: `{"unitId":1,"vanilla":{"incapacitated":false}}`},
		{Type: "medicalSnapshot", FrameNum: 1, Message: `{"unitId":1,"vanilla":{"incapacitated":true}}`},
	}, 2: {{Type: "inventorySnapshot"}}}))
	worker := NewWorker(repo, Config{DataDir: dir})
	require.NoError(t, worker.IndexPlayersFor(ctx, *op))
	assertMedical := func(ready bool) {
		report, err := repo.MissionStatistics(ctx, op.ID)
		require.NoError(t, err)
		assert.Equal(t, ready, report.IndexReady)
		require.Len(t, report.Players, 2)
		assert.Equal(t, &server.PlayerMedical{Samples: 2, Incapacitations: 1}, report.Players[0].Medical)
		assert.Nil(t, report.Players[1].Medical)
	}
	assertMedical(true)

	require.NoError(t, os.Remove(sidecar))
	require.NoError(t, storage.WritePlayerSnapshots(native, map[uint32][]*pbv1.Event{2: {
		{Type: "medicalSnapshot", FrameNum: 0, Message: `{"unitId":2,"vanilla":{"incapacitated":false}}`},
		{Type: "medicalSnapshot", FrameNum: 1, Message: `{"unitId":2,"vanilla":{"incapacitated":true}}`},
	}}))
	require.NoError(t, worker.IndexPlayersFor(ctx, *op))
	report, err := repo.MissionStatistics(ctx, op.ID)
	require.NoError(t, err)
	assert.False(t, report.IndexReady)
	require.Len(t, report.Players, 2)
	assert.Equal(t, &server.PlayerMedical{Samples: 2, Incapacitations: 1}, report.Players[0].Medical)
	assert.Equal(t, &server.PlayerMedical{Samples: 2, Incapacitations: 1}, report.Players[1].Medical,
		"a readable sidecar contributes even while another player's sidecar is missing")

	require.NoError(t, storage.WritePlayerSnapshots(native, map[uint32][]*pbv1.Event{1: {
		{Type: "medicalSnapshot", FrameNum: 0, Message: `{"unitId":1,"vanilla":{"incapacitated":false}}`},
		{Type: "medicalSnapshot", FrameNum: 1, Message: `{"unitId":1,"vanilla":{"incapacitated":true}}`},
	}, 2: {
		{Type: "medicalSnapshot", FrameNum: 0, Message: `{"unitId":2,"vanilla":{"incapacitated":false}}`},
		{Type: "medicalSnapshot", FrameNum: 1, Message: `{"unitId":2,"vanilla":{"incapacitated":true}}`},
	}}))
	worker.BackfillStats(ctx)
	report, err = repo.MissionStatistics(ctx, op.ID)
	require.NoError(t, err)
	assert.True(t, report.IndexReady)
	assert.Equal(t, &server.PlayerMedical{Samples: 2, Incapacitations: 1}, report.Players[0].Medical)
	assert.Equal(t, &server.PlayerMedical{Samples: 2, Incapacitations: 1}, report.Players[1].Medical)
}

func TestPlayerIndexRejectsNativeManifestWithTruncatedMetadata(t *testing.T) {
	assert.False(t, validManifest(server.Operation{}, &storage.Manifest{Version: 2}))
	world := &pbv2.WorldMeta{WorldName: "altis"}
	mission := &pbv2.MissionMeta{MissionName: "Native recording", Author: "Maker"}
	header := &pbv2.Manifest{Version: 2, World: world, Mission: mission, FrameCount: 1, ChunkSize: 300, CaptureDelayMs: 1000, ChunkCount: 1}
	manifest := proto.CloneOf(header)
	manifest.Soldiers = []*pbv2.SoldierDef{{Id: 1, Name: "Viper", PlayerUid: "76561190000000001", IsPlayer: true}}
	withoutSnapshots := proto.CloneOf(manifest)
	manifest.SnapshotUnitIds = []uint32{1}
	complete, err := proto.Marshal(manifest)
	require.NoError(t, err)
	chunk, err := proto.Marshal(&pbv2.Chunk{FrameCount: 1, Frames: []*pbv2.Frame{{Soldiers: []*pbv2.SoldierState{
		{Id: 1, Position: &pbv2.Position3D{}, IsPlayer: true},
	}}}})
	require.NoError(t, err)

	for _, test := range []struct {
		name       string
		prefix     *pbv2.Manifest
		nativeOnly bool
	}{
		{"zero bytes", &pbv2.Manifest{}, false},
		{"version only", &pbv2.Manifest{Version: 2}, false},
		{"world only", &pbv2.Manifest{Version: 2, World: world}, false},
		{"chunk header without roster", header, false},
		{"native only", &pbv2.Manifest{Version: 2}, true},
		// snapshot_unit_ids is the last field: losing it leaves a manifest that
		// decodes and matches the saved operation.
		{"snapshot declarations", withoutSnapshots, false},
		{"snapshot declarations native only", withoutSnapshots, true},
	} {
		t.Run(test.name, func(t *testing.T) {
			ctx := t.Context()
			dir := t.TempDir()
			const filename = "native-truncated"
			native := filepath.Join(dir, filename)
			require.NoError(t, os.MkdirAll(filepath.Join(native, "chunks"), 0o755))
			require.NoError(t, os.WriteFile(filepath.Join(native, "chunks", "0000.pb"), chunk, 0o600))
			manifestPath := filepath.Join(native, "manifest.pb")
			require.NoError(t, os.WriteFile(manifestPath, complete, 0o600))
			require.NoError(t, storage.WritePlayerSnapshots(native, map[uint32][]*pbv1.Event{1: {
				{Type: "medicalSnapshot", FrameNum: 0, Message: `{"unitId":1,"vanilla":{"incapacitated":false}}`},
				{Type: "medicalSnapshot", FrameNum: 1, Message: `{"unitId":1,"vanilla":{"incapacitated":true}}`},
			}}))
			if !test.nativeOnly {
				writeRecording(t, dir, filename, `{"worldName":"altis","missionName":"Native recording","captureDelay":1,"endFrame":0,"entities":[],"events":[]}`)
			}
			repo, err := server.NewRepoOperation(filepath.Join(dir, "operations.db"))
			require.NoError(t, err)
			t.Cleanup(func() { assert.NoError(t, repo.Close()) })
			op := &server.Operation{Filename: filename, WorldName: "altis", MissionName: "Renamed recording", ChunkCount: 1,
				StorageFormat: "protobuf", SchemaVersion: 2, ConversionStatus: server.ConversionStatusCompleted}
			require.NoError(t, repo.Store(ctx, op))
			worker := NewWorker(repo, Config{DataDir: dir})
			require.NoError(t, worker.ComputeStatsFor(ctx, *op))
			op, err = repo.GetByID(ctx, strconv.FormatInt(op.ID, 10))
			require.NoError(t, err)
			before, err := repo.MissionStatistics(ctx, op.ID)
			require.NoError(t, err)
			require.True(t, before.IndexReady)
			require.Equal(t, "Maker", before.Author)
			require.Len(t, before.Players, 1)
			require.Equal(t, "Viper", before.Players[0].Name)
			require.Equal(t, &server.PlayerMedical{Samples: 2, Incapacitations: 1}, before.Players[0].Medical)

			prefix, err := proto.Marshal(test.prefix)
			require.NoError(t, err)
			require.True(t, bytes.HasPrefix(complete, prefix))
			require.NoError(t, os.Truncate(manifestPath, int64(len(prefix))))
			require.Error(t, worker.IndexPlayersFor(ctx, *op))
			report, err := repo.MissionStatistics(ctx, op.ID)
			require.NoError(t, err)
			assert.False(t, report.IndexReady)
			assert.Equal(t, before.Author, report.Author)
			assert.Equal(t, before.Players, report.Players)

			require.NoError(t, os.WriteFile(manifestPath, complete, 0o600))
			worker.BackfillStats(ctx)
			report, err = repo.MissionStatistics(ctx, op.ID)
			require.NoError(t, err)
			assert.Equal(t, before, report)
		})
	}
}

func TestPlayerIndexKeepsMedicalWhenConvertedManifestLosesSnapshotDeclarations(t *testing.T) {
	ctx := t.Context()
	dir := t.TempDir()
	const filename = "converted-snapshots"
	writeRecording(t, dir, filename, `{
		"worldName":"altis","missionName":"Synthetic snapshots","captureDelay":1,"endFrame":1,
		"entities":[{"id":1,"type":"unit","name":"Medic","isPlayer":1,"positions":[[[0,0],0,1,0,"Medic",1],[[0,0],0,1,0,"Medic",1]]}],
		"events":[[0,"medicalSnapshot",{"unitId":1,"vanilla":{"incapacitated":false}}],[1,"medicalSnapshot",{"unitId":1,"vanilla":{"incapacitated":true}}]]
	}`)
	jsonPath := filepath.Join(dir, filename+".json.gz")
	output := filepath.Join(dir, filename)
	require.NoError(t, storage.NewProtobufEngine(dir).Convert(ctx, jsonPath, output))
	require.NoError(t, os.Remove(jsonPath))
	manifestPath := filepath.Join(output, "manifest.pb")
	complete, err := os.ReadFile(manifestPath)
	require.NoError(t, err)
	var manifest pbv1.Manifest
	require.NoError(t, proto.Unmarshal(complete, &manifest))
	require.Equal(t, []uint32{1}, manifest.SnapshotUnitIds)
	manifest.SnapshotUnitIds = nil
	partial, err := proto.Marshal(&manifest)
	require.NoError(t, err)
	require.True(t, bytes.HasPrefix(complete, partial), "the declarations are the manifest's last field")

	repo, err := server.NewRepoOperation(filepath.Join(dir, "operations.db"))
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, repo.Close()) })
	op := &server.Operation{Filename: filename, WorldName: "altis", MissionName: "Synthetic snapshots",
		StorageFormat: "protobuf", SchemaVersion: 1, ConversionStatus: server.ConversionStatusCompleted}
	require.NoError(t, repo.Store(ctx, op))
	worker := NewWorker(repo, Config{DataDir: dir})
	worker.BackfillStats(ctx)
	before, err := repo.MissionStatistics(ctx, op.ID)
	require.NoError(t, err)
	require.True(t, before.IndexReady)
	require.Len(t, before.Players, 1)
	require.Equal(t, &server.PlayerMedical{Samples: 2, Incapacitations: 1}, before.Players[0].Medical)

	require.NoError(t, os.Truncate(manifestPath, int64(len(partial))))
	op, err = repo.GetByID(ctx, strconv.FormatInt(op.ID, 10))
	require.NoError(t, err)
	assert.EqualError(t, worker.IndexPlayersFor(ctx, *op),
		"read manifest for players: protobuf manifest is incomplete or does not match saved operation")
	report, err := repo.MissionStatistics(ctx, op.ID)
	require.NoError(t, err)
	assert.False(t, report.IndexReady)
	assert.Equal(t, before.Players, report.Players)

	require.NoError(t, os.WriteFile(manifestPath, complete, 0o600))
	worker.BackfillStats(ctx)
	report, err = repo.MissionStatistics(ctx, op.ID)
	require.NoError(t, err)
	assert.Equal(t, before, report)
}

func TestUndeclaredSnapshotsIgnoresOtherFiles(t *testing.T) {
	dir := t.TempDir()
	worker := NewWorker(nil, Config{DataDir: dir})
	empty := &storage.Manifest{Version: 2}
	assert.False(t, worker.undeclaredSnapshots("missing", empty), "no snapshots directory")

	snapshots := filepath.Join(dir, "rec", storage.SnapshotsDirName)
	require.NoError(t, os.MkdirAll(filepath.Join(snapshots, "2.pb"), 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(snapshots, "notes.txt"), nil, 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(snapshots, "unit.pb"), nil, 0o600))
	assert.False(t, worker.undeclaredSnapshots("rec", empty), "only regular <unitId>.pb files are sidecars")

	require.NoError(t, os.WriteFile(filepath.Join(snapshots, "3.pb"), nil, 0o600))
	assert.True(t, worker.undeclaredSnapshots("rec", empty))
	assert.False(t, worker.undeclaredSnapshots("rec", &storage.Manifest{Version: 2, SnapshotUnitIDs: []uint32{3}}),
		"declared sidecars are read and checked one by one")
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
// The plain .json stands in for the .json.gz, so the recording is indexed
// again until the .json.gz is readable or gone.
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
	assert.False(t, report.IndexReady)
	stats, err := repo.SelectStatsBackfill(t.Context())
	require.NoError(t, err)
	require.Len(t, stats, 1, "operation stats wait for the .json.gz")

	// Without the broken .json.gz, the plain .json is the recording.
	require.NoError(t, os.Remove(gzPath))
	w.BackfillStats(t.Context())
	report, err = repo.MissionStatistics(t.Context(), op.ID)
	require.NoError(t, err)
	assert.True(t, report.IndexReady)
	stats, err = repo.SelectStatsBackfill(t.Context())
	require.NoError(t, err)
	assert.Empty(t, stats)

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

// TestBackfillKeepsGzipIndexWhilePlainJSONIsRead keeps the index and totals
// read from a .json.gz while only a less complete plain .json beside it can be
// read, whether that copy lacks the identities or matches them, and indexes
// the recording again once the .json.gz is back. A recording with only a plain
// .json finishes indexing from it.
func TestBackfillKeepsGzipIndexWhilePlainJSONIsRead(t *testing.T) {
	const filename = "copies"
	const uid = "76561190000000001"
	const author = "Synthetic author"
	const kill = `[0,"killed",2,[1,"Rifle"],10]`
	const source = `{"worldName":"altis","missionName":"Copies","captureDelay":1,"endFrame":0,
		"missionAuthor":"` + author + `","entities":[
		{"id":1,"type":"unit","name":"Walker","side":"WEST","isPlayer":1,"playerUid":"` + uid + `","positions":[[[0,0],0,1,0,"Walker",1]]},
		{"id":2,"type":"unit","name":"Target","side":"EAST","isPlayer":0,"positions":[[[0,0],0,1,0,"Target",0]]}],
		"events":[` + kill + `]}`
	setup := func(t *testing.T) (*server.RepoOperation, *sql.DB, *Worker, server.Operation, string) {
		t.Helper()
		dir := t.TempDir()
		dbPath := filepath.Join(dir, "operations.db")
		repo, err := server.NewRepoOperation(dbPath)
		require.NoError(t, err)
		t.Cleanup(func() { assert.NoError(t, repo.Close()) })
		db, err := sql.Open("sqlite3", dbPath)
		require.NoError(t, err)
		t.Cleanup(func() { assert.NoError(t, db.Close()) })
		op := server.Operation{Filename: filename, WorldName: "altis", MissionName: "Copies", StorageFormat: "json", ConversionStatus: server.ConversionStatusCompleted}
		require.NoError(t, repo.Store(t.Context(), &op))
		return repo, db, NewWorker(repo, Config{DataDir: dir}), op, dir
	}
	assertIndexed := func(t *testing.T, repo *server.RepoOperation, op server.Operation, ready bool, kills int) {
		t.Helper()
		report, err := repo.MissionStatistics(t.Context(), op.ID)
		require.NoError(t, err)
		assert.Equal(t, ready, report.IndexReady)
		assert.Equal(t, author, report.Author)
		require.Len(t, report.Players, 1)
		assert.Equal(t, uid, report.Players[0].UID)
		assert.Equal(t, kills, report.Players[0].Kills)
		stored, err := repo.GetByID(t.Context(), strconv.FormatInt(op.ID, 10))
		require.NoError(t, err)
		assert.Equal(t, kills, stored.KillCount, "operation totals")
		assert.Equal(t, kills, stored.PlayerKillCount, "operation totals")
		pending, err := repo.SelectStatsBackfill(t.Context())
		require.NoError(t, err)
		assert.Equal(t, !ready, len(pending) == 1, "stats are computed again from the better copy")
	}
	// A revision bump sweeps the archive.
	bump := func(t *testing.T, db *sql.DB, op server.Operation) {
		t.Helper()
		_, err := db.ExecContext(t.Context(), `UPDATE operations SET player_index_revision = ?, stats_revision = 0 WHERE id = ?`,
			server.CurrentPlayerIndexRevision-1, op.ID)
		require.NoError(t, err)
	}

	for _, plain := range []struct{ name, removed string }{
		{"missing UID", `"playerUid":"` + uid + `",`},
		{"missing author", `"missionAuthor":"` + author + `",`},
		{"matching identities", kill},
	} {
		for _, outage := range []string{"unreadable", "removed"} {
			t.Run(plain.name+"/"+outage, func(t *testing.T) {
				ctx := t.Context()
				repo, db, worker, op, dir := setup(t)
				writeRecording(t, dir, filename, source)
				require.NoError(t, os.WriteFile(filepath.Join(dir, filename+".json"), []byte(strings.Replace(source, plain.removed, "", 1)), 0o600))
				gzipPath := filepath.Join(dir, filename+".json.gz")
				original, err := os.ReadFile(gzipPath)
				require.NoError(t, err)
				worker.BackfillStats(ctx)
				stored, err := repo.GetByID(ctx, strconv.FormatInt(op.ID, 10))
				require.NoError(t, err)
				op = *stored
				assertIndexed(t, repo, op, true, 1)

				bump(t, db, op)
				if outage == "unreadable" {
					require.NoError(t, os.WriteFile(gzipPath, original[:len(original)/2], 0o600))
				} else {
					require.NoError(t, os.Remove(gzipPath))
				}
				require.ErrorIs(t, worker.ComputeStatsFor(ctx, op), server.ErrPlayerIndexKept)
				require.ErrorIs(t, worker.IndexPlayersFor(ctx, op), server.ErrPlayerIndexKept)
				worker.BackfillStats(ctx)
				assertIndexed(t, repo, op, false, 1)

				require.NoError(t, os.WriteFile(gzipPath, original, 0o600))
				worker.BackfillStats(ctx)
				assertIndexed(t, repo, op, true, 1)
			})
		}
	}

	t.Run("plain-only recording", func(t *testing.T) {
		ctx := t.Context()
		repo, db, worker, op, dir := setup(t)
		require.NoError(t, os.WriteFile(filepath.Join(dir, filename+".json"), []byte(source), 0o600))
		worker.BackfillStats(ctx)
		stored, err := repo.GetByID(ctx, strconv.FormatInt(op.ID, 10))
		require.NoError(t, err)
		op = *stored
		assertIndexed(t, repo, op, true, 1)

		// Stored totals identify this as an incomplete copy, even though its
		// .json.gz sibling is absent and the database has no source label.
		bump(t, db, op)
		_, err = db.ExecContext(ctx, `UPDATE operations SET player_index_source = 0 WHERE id = ?`, op.ID)
		require.NoError(t, err)
		require.NoError(t, os.WriteFile(filepath.Join(dir, filename+".json"), []byte(strings.Replace(source, kill, "", 1)), 0o600))
		worker.BackfillStats(ctx)
		assertIndexed(t, repo, op, false, 1)
		require.NoError(t, os.WriteFile(filepath.Join(dir, filename+".json"), []byte(source), 0o600))
		worker.BackfillStats(ctx)
		assertIndexed(t, repo, op, true, 1)
	})
}

func restoreSchema19(t *testing.T, db *sql.DB) {
	t.Helper()
	for _, stmt := range []string{
		`DROP INDEX idx_operations_mission_author`,
		`ALTER TABLE operations DROP COLUMN mission_author_key`,
		`ALTER TABLE operations DROP COLUMN mission_author`,
		`ALTER TABLE operations DROP COLUMN statistics_json`,
		`ALTER TABLE operations DROP COLUMN player_index_source`,
		`ALTER TABLE operation_players DROP COLUMN medical_samples`,
		`ALTER TABLE operation_players DROP COLUMN incapacitations`,
		`ALTER TABLE operation_players DROP COLUMN combat_json`,
		`DELETE FROM version WHERE db > 19`,
		`UPDATE operations SET player_index_revision = 1`,
	} {
		_, err := db.ExecContext(t.Context(), stmt)
		require.NoError(t, err, stmt)
	}
}

// TestBackfillAfterUpgradeKeepsCountsWhileGzipIsMissing upgrades a database
// indexed by the base release, at schema 19 and index revision 1 with no
// author, statistics or source. While the first sweep after the upgrade can
// read only a plain .json that lowers the counts read from the .json.gz, the
// index and totals stay and the recording is indexed again once the .json.gz
// is back. A recording with only a plain .json finishes in that sweep.
func TestBackfillAfterUpgradeKeepsCountsWhileGzipIsMissing(t *testing.T) {
	const filename = "upgraded"
	const uid = "76561190000000001"
	const author = "Synthetic author"
	const kill = `[0,"killed",2,[1,"Rifle"],10]`
	const source = `{"worldName":"altis","missionName":"Upgraded","captureDelay":1,"endFrame":0,
		"missionAuthor":"` + author + `","entities":[
		{"id":1,"type":"unit","name":"Walker","side":"WEST","isPlayer":1,"playerUid":"` + uid + `","positions":[[[0,0],0,1,0,"Walker",1]]},
		{"id":2,"type":"unit","name":"Target","side":"EAST","isPlayer":0,"positions":[[[0,0],0,1,0,"Target",0]]}],
		"events":[` + kill + `]}`
	// Indexes the recording, then reverts the database to the base release.
	indexAtBase := func(t *testing.T, dir string) server.Operation {
		t.Helper()
		dbPath := filepath.Join(dir, "operations.db")
		repo, err := server.NewRepoOperation(dbPath)
		require.NoError(t, err)
		op := server.Operation{Filename: filename, WorldName: "altis", MissionName: "Upgraded", StorageFormat: "json", ConversionStatus: server.ConversionStatusCompleted}
		require.NoError(t, repo.Store(t.Context(), &op))
		NewWorker(repo, Config{DataDir: dir}).BackfillStats(t.Context())
		stored, err := repo.GetByID(t.Context(), strconv.FormatInt(op.ID, 10))
		require.NoError(t, err)
		op = *stored
		require.NoError(t, repo.Close())

		db, err := sql.Open("sqlite3", dbPath)
		require.NoError(t, err)
		defer func() { require.NoError(t, db.Close()) }()
		restoreSchema19(t, db)
		return op
	}
	upgrade := func(t *testing.T, dir string) (*server.RepoOperation, *Worker) {
		t.Helper()
		repo, err := server.NewRepoOperation(filepath.Join(dir, "operations.db"))
		require.NoError(t, err)
		t.Cleanup(func() { assert.NoError(t, repo.Close()) })
		return repo, NewWorker(repo, Config{DataDir: dir})
	}
	assertIndexed := func(t *testing.T, repo *server.RepoOperation, op server.Operation, ready bool, author string) {
		t.Helper()
		report, err := repo.MissionStatistics(t.Context(), op.ID)
		require.NoError(t, err)
		assert.Equal(t, ready, report.IndexReady)
		assert.Equal(t, author, report.Author)
		require.Len(t, report.Players, 1)
		assert.Equal(t, uid, report.Players[0].UID)
		assert.Equal(t, 1, report.Players[0].Kills, "the verified kill stays")
		stored, err := repo.GetByID(t.Context(), strconv.FormatInt(op.ID, 10))
		require.NoError(t, err)
		assert.Equal(t, 1, stored.KillCount, "operation totals")
	}

	t.Run("gzip missing during the first sweep", func(t *testing.T) {
		dir := t.TempDir()
		writeRecording(t, dir, filename, source)
		require.NoError(t, os.WriteFile(filepath.Join(dir, filename+".json"), []byte(strings.Replace(source, kill, "", 1)), 0o600))
		op := indexAtBase(t, dir)
		gzipPath := filepath.Join(dir, filename+".json.gz")
		original, err := os.ReadFile(gzipPath)
		require.NoError(t, err)
		require.NoError(t, os.Remove(gzipPath))

		repo, worker := upgrade(t, dir)
		require.ErrorIs(t, worker.IndexPlayersFor(t.Context(), op), server.ErrPlayerIndexKept)
		worker.BackfillStats(t.Context())
		assertIndexed(t, repo, op, false, "")

		require.NoError(t, os.WriteFile(gzipPath, original, 0o600))
		worker.BackfillStats(t.Context())
		assertIndexed(t, repo, op, true, author)
	})

	t.Run("plain-only recording", func(t *testing.T) {
		dir := t.TempDir()
		require.NoError(t, os.WriteFile(filepath.Join(dir, filename+".json"), []byte(source), 0o600))
		op := indexAtBase(t, dir)
		repo, worker := upgrade(t, dir)
		worker.BackfillStats(t.Context())
		assertIndexed(t, repo, op, true, author)
	})
}

func TestBackfillAfterUpgradeCorrectsPlainOnlyTeamKills(t *testing.T) {
	const filename = "plain-teamkill"
	const uid = "76561190000000001"
	const recording = `{"worldName":"altis","missionName":"Switcher","missionAuthor":"Maker","captureDelay":1,"endFrame":0,
		"entities":[
		{"id":1,"type":"unit","name":"Switcher","side":"WEST","isPlayer":1,"playerUid":"` + uid + `","positions":[[[0,0],0,1,0,"Switcher",1,"", "", "EAST"]]},
		{"id":2,"type":"unit","name":"Target","side":"WEST","isPlayer":0,"positions":[[[1,0],0,1,0,"Target",0,"", "", "WEST"]]}],
		"events":[[0,"killed",2,[1,"Rifle"],10]]}`
	dir := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(dir, filename+".json"), []byte(recording), 0o600))
	dbPath := filepath.Join(dir, "operations.db")
	repo, err := server.NewRepoOperation(dbPath)
	require.NoError(t, err)
	op := server.Operation{Filename: filename, WorldName: "altis", MissionName: "Switcher", StorageFormat: "json", ConversionStatus: server.ConversionStatusCompleted}
	require.NoError(t, repo.Store(t.Context(), &op))
	worker := NewWorker(repo, Config{DataDir: dir})
	require.NoError(t, worker.IndexPlayersFor(t.Context(), op))
	require.NoError(t, repo.Close())

	// Restore the schema 19 index state and the team-kill count produced by the
	// base implementation, which compared the units' spawn sides.
	db, err := sql.Open("sqlite3", dbPath)
	require.NoError(t, err)
	restoreSchema19(t, db)
	_, err = db.ExecContext(t.Context(), `UPDATE operation_players SET team_kills = 1 WHERE operation_id = ?`, op.ID)
	require.NoError(t, err)
	require.NoError(t, db.Close())

	repo, err = server.NewRepoOperation(dbPath)
	require.NoError(t, err)
	defer func() { assert.NoError(t, repo.Close()) }()
	worker = NewWorker(repo, Config{DataDir: dir})
	worker.BackfillStats(t.Context())
	report, err := repo.MissionStatistics(t.Context(), op.ID)
	require.NoError(t, err)
	assert.True(t, report.IndexReady)
	require.Len(t, report.Players, 1)
	assert.Equal(t, uid, report.Players[0].UID)
	assert.Equal(t, 0, report.Players[0].TeamKills, "event-time faction replaces the obsolete spawn-side counter")
	assert.Equal(t, "Maker", report.Author)
}

func TestBackfillKeepsUnexplainedMetricLossWhileGzipIsMissing(t *testing.T) {
	const filename = "plain-teamkill-loss"
	const uid = "76561190000000001"
	const originalKill = `[0,"killed",2,[1,"Rifle"],10]`
	const candidateKill = `[0,"killed",3,[1,"Rifle"],10]`
	const source = `{"worldName":"altis","missionName":"Switcher","missionAuthor":"Maker","captureDelay":1,"endFrame":0,
		"entities":[
		{"id":1,"type":"unit","name":"Switcher","side":"WEST","isPlayer":1,"playerUid":"` + uid + `","positions":[[[0,0],0,1,0,"Switcher",1,"", "", "EAST"]]},
		{"id":2,"type":"unit","name":"Original target","side":"WEST","isPlayer":0,"positions":[[[1,0],0,1,0,"Original target",0,"", "", "WEST"]]},
		{"id":3,"type":"unit","name":"Replacement target","side":"EAST","isPlayer":0,"positions":[[[1,0],0,1,0,"Replacement target",0,"", "", "WEST"]]}],
		"events":[` + originalKill + `]}`
	dir := t.TempDir()
	writeRecording(t, dir, filename, source)
	candidate := strings.Replace(source, originalKill, candidateKill, 1)
	require.NoError(t, os.WriteFile(filepath.Join(dir, filename+".json"), []byte(candidate), 0o600))
	dbPath := filepath.Join(dir, "operations.db")
	repo, err := server.NewRepoOperation(dbPath)
	require.NoError(t, err)
	op := &server.Operation{Filename: filename, WorldName: "altis", MissionName: "Switcher", StorageFormat: "json", ConversionStatus: server.ConversionStatusCompleted}
	require.NoError(t, repo.Store(t.Context(), op))
	worker := NewWorker(repo, Config{DataDir: dir})
	worker.BackfillStats(t.Context())
	stored, err := repo.GetByID(t.Context(), strconv.FormatInt(op.ID, 10))
	require.NoError(t, err)
	op = stored
	require.NoError(t, repo.Close())

	// This is the schema-19 base result. Its player-kill and total-kill values
	// match the readable plain file, while its team-kill value does not.
	db, err := sql.Open("sqlite3", dbPath)
	require.NoError(t, err)
	restoreSchema19(t, db)
	_, err = db.ExecContext(t.Context(), `UPDATE operation_players SET team_kills = 1 WHERE operation_id = ?`, op.ID)
	require.NoError(t, err)
	require.NoError(t, os.Remove(filepath.Join(dir, filename+".json.gz")))
	require.NoError(t, db.Close())

	repo, err = server.NewRepoOperation(dbPath)
	require.NoError(t, err)
	defer func() { assert.NoError(t, repo.Close()) }()
	worker = NewWorker(repo, Config{DataDir: dir})
	worker.BackfillStats(t.Context())
	report, err := repo.MissionStatistics(t.Context(), op.ID)
	require.NoError(t, err)
	assert.False(t, report.IndexReady)
	require.Len(t, report.Players, 1)
	assert.Equal(t, 1, report.Players[0].Kills)
	assert.Equal(t, 1, report.Players[0].TeamKills, "same global kill totals do not explain this lost team kill")

	writeRecording(t, dir, filename, source)
	worker.BackfillStats(t.Context())
	report, err = repo.MissionStatistics(t.Context(), op.ID)
	require.NoError(t, err)
	assert.True(t, report.IndexReady)
	require.Len(t, report.Players, 1)
	assert.Equal(t, 1, report.Players[0].Kills)
	assert.Zero(t, report.Players[0].TeamKills, "the restored recording can apply event-time sides")
}

// TestBackfillKeepsDurationFromRejectedPlainCopy fills a missing duration only
// from a copy the index accepts: a plain .json read while the .json.gz is
// missing, which loses the stored Steam UID, must not set the duration that the
// restored .json.gz could no longer correct.
func TestBackfillKeepsDurationFromRejectedPlainCopy(t *testing.T) {
	const filename = "plain-duration"
	const uid = "76561190000000001"
	recording := func(endFrame int, uid string) string {
		return `{"worldName":"altis","missionName":"Duration","captureDelay":1,"endFrame":` + strconv.Itoa(endFrame) + `,
			"entities":[{"id":1,"type":"unit","name":"Viper","side":"WEST","isPlayer":1,"playerUid":"` + uid + `",
			"positions":[[[0,0],0,1,0,"Viper",1]]}],"events":[]}`
	}
	dir := t.TempDir()
	writeRecording(t, dir, filename, recording(1799, uid))
	dbPath := filepath.Join(dir, "operations.db")
	repo, err := server.NewRepoOperation(dbPath)
	require.NoError(t, err)
	op := &server.Operation{Filename: filename, WorldName: "altis", MissionName: "Duration", StorageFormat: "json", ConversionStatus: server.ConversionStatusCompleted}
	require.NoError(t, repo.Store(t.Context(), op))
	NewWorker(repo, Config{DataDir: dir}).BackfillStats(t.Context())
	require.NoError(t, repo.Close())

	// An index stored before its source was recorded, without a duration.
	db, err := sql.Open("sqlite3", dbPath)
	require.NoError(t, err)
	restoreSchema19(t, db)
	_, err = db.ExecContext(t.Context(), `UPDATE operations SET mission_duration = 0 WHERE id = ?`, op.ID)
	require.NoError(t, err)
	require.NoError(t, db.Close())
	require.NoError(t, os.Remove(filepath.Join(dir, filename+".json.gz")))
	require.NoError(t, os.WriteFile(filepath.Join(dir, filename+".json"), []byte(recording(119, "")), 0o600))

	repo, err = server.NewRepoOperation(dbPath)
	require.NoError(t, err)
	defer func() { assert.NoError(t, repo.Close()) }()
	worker := NewWorker(repo, Config{DataDir: dir})
	assertIndexed := func(ready bool, duration float64) {
		t.Helper()
		report, err := repo.MissionStatistics(t.Context(), op.ID)
		require.NoError(t, err)
		assert.Equal(t, ready, report.IndexReady)
		require.Len(t, report.Players, 1)
		assert.Equal(t, uid, report.Players[0].UID)
		assert.Equal(t, duration, report.MissionDuration)
	}
	worker.BackfillStats(t.Context())
	assertIndexed(false, 0)

	writeRecording(t, dir, filename, recording(1799, uid))
	worker.BackfillStats(t.Context())
	assertIndexed(true, 1800)
}

// TestPlayerIndexKeepsConvertedIndexWhileManifestIsEmpty keeps the index of
// a recording that has only its converted protobuf while the manifest is
// empty or cut at a field boundary, as a truncated write leaves it, and
// indexes the recording again once the manifest is restored.
func TestPlayerIndexKeepsConvertedIndexWhileManifestIsEmpty(t *testing.T) {
	dir := t.TempDir()
	ctx := t.Context()
	writeRecording(t, dir, "converted", `{"worldName":"altis","missionName":"Converted","captureDelay":1,"endFrame":2,
		"entities":[
		{"id":1,"type":"unit","name":"Walker","side":"WEST","isPlayer":1,"positions":[[[0,0],0,1,0,"Walker",1],[[0,0],0,1,0,"Walker",1]]},
		{"id":2,"type":"unit","name":"Target","side":"EAST","isPlayer":0,"positions":[[[0,0],0,1,0,"Target",0]]}],
		"events":[[1,"killed",2,[1,"Rifle"],10]]}`)
	dbPath := filepath.Join(dir, "operations.db")
	repo, err := server.NewRepoOperation(dbPath)
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, repo.Close()) })
	db, err := sql.Open("sqlite3", dbPath)
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, db.Close()) })
	worker := NewWorker(repo, Config{DataDir: dir})
	jsonPath := filepath.Join(dir, "converted.json.gz")
	require.NoError(t, worker.engine.Convert(ctx, jsonPath, filepath.Join(dir, "converted")))
	require.NoError(t, os.Remove(jsonPath))
	// The upload form's map was left blank, so the row's world is not the
	// recording's.
	op := server.Operation{Filename: "converted", WorldName: "unknown", MissionName: "Converted",
		StorageFormat: "protobuf", ConversionStatus: server.ConversionStatusCompleted}
	require.NoError(t, repo.Store(ctx, &op))

	assertIndexed := func(t *testing.T, ready bool) {
		t.Helper()
		report, err := repo.MissionStatistics(ctx, op.ID)
		require.NoError(t, err)
		assert.Equal(t, ready, report.IndexReady)
		require.Len(t, report.Players, 1)
		assert.Equal(t, "Walker", report.Players[0].Name)
		assert.Equal(t, 1, report.Players[0].Kills)
		require.Len(t, report.Weapons, 1)
		assert.Equal(t, "Rifle", report.Weapons[0].Name)
	}
	worker.BackfillStats(ctx)
	assertIndexed(t, true)

	// A revision bump sweeps the archive while the manifest is empty.
	_, err = db.ExecContext(ctx, `UPDATE operations SET player_index_revision = ? WHERE id = ?`, server.CurrentPlayerIndexRevision-1, op.ID)
	require.NoError(t, err)
	manifestPath := filepath.Join(dir, "converted", "manifest.pb")
	manifest, err := os.ReadFile(manifestPath)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(manifestPath, nil, 0o600))
	require.ErrorIs(t, worker.IndexPlayersFor(ctx, op), storage.ErrManifestUnversioned)
	worker.BackfillStats(ctx)
	assertIndexed(t, false)

	require.NoError(t, os.WriteFile(manifestPath, manifest, 0o600))
	worker.BackfillStats(ctx)
	assertIndexed(t, true)

	// Prefixes that decode but lack the world, the roster, or the events.
	stored, err := repo.GetByID(ctx, strconv.FormatInt(op.ID, 10))
	require.NoError(t, err)
	var complete pbv1.Manifest
	require.NoError(t, proto.Unmarshal(manifest, &complete))
	header := &pbv1.Manifest{Version: complete.Version, WorldName: complete.WorldName, MissionName: complete.MissionName,
		EndFrame: complete.EndFrame, ChunkSize: complete.ChunkSize, CaptureDelayMs: complete.CaptureDelayMs, ChunkCount: complete.ChunkCount}
	roster := proto.CloneOf(header)
	roster.Entities = complete.Entities
	for name, prefix := range map[string]*pbv1.Manifest{
		"version only":      {Version: complete.Version},
		"world only":        {Version: complete.Version, WorldName: complete.WorldName},
		"header only":       header,
		"roster, no events": roster,
	} {
		t.Run(name, func(t *testing.T) {
			data, err := proto.Marshal(prefix)
			require.NoError(t, err)
			require.True(t, bytes.HasPrefix(manifest, data))
			require.NoError(t, os.WriteFile(manifestPath, data, 0o600))
			require.EqualError(t, worker.IndexPlayersFor(ctx, *stored),
				"read manifest for players: protobuf manifest is incomplete or does not match saved operation")
			worker.BackfillStats(ctx)
			assertIndexed(t, false)

			require.NoError(t, os.WriteFile(manifestPath, manifest, 0o600))
			worker.BackfillStats(ctx)
			assertIndexed(t, true)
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
	var chunk pbv1.Chunk
	require.NoError(t, proto.Unmarshal(goodChunk, &chunk))
	require.Len(t, chunk.Frames, 11)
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
	assertMovement := func(t *testing.T, ready bool) {
		t.Helper()
		report, err := repo.MissionStatistics(ctx, op.ID)
		require.NoError(t, err)
		assert.Equal(t, ready, report.IndexReady)
		require.Len(t, report.Players, 1)
		require.NotNil(t, report.Players[0].Participation)
		require.NotNil(t, report.Players[0].Participation.DistanceTraveledMeters)
		assert.Equal(t, 2.0, *report.Players[0].Participation.DistanceTraveledMeters)
		require.NotNil(t, report.Players[0].Participation.PlayTimeSeconds)
		assert.Equal(t, 11.0, *report.Players[0].Participation.PlayTimeSeconds)
	}
	require.NoError(t, os.WriteFile(chunkPath, goodChunk, 0o600))
	worker.backfillPlayerIndex(ctx)
	assertMovement(t, true)

	// A chunk cut between frame records still declares all 11 frames.
	for _, frames := range []int{0, 1, 10} {
		t.Run(fmt.Sprintf("%d frames", frames), func(t *testing.T) {
			partial := proto.CloneOf(&chunk)
			partial.Frames = partial.Frames[:frames]
			data, err := proto.Marshal(partial)
			require.NoError(t, err)
			require.True(t, bytes.HasPrefix(goodChunk, data))
			require.NoError(t, os.WriteFile(chunkPath, data, 0o600))
			require.NoError(t, worker.IndexPlayersFor(ctx, *op))
			assertMovement(t, false)

			require.NoError(t, os.WriteFile(chunkPath, goodChunk, 0o600))
			worker.backfillPlayerIndex(ctx)
			assertMovement(t, true)
		})
	}
}

// TestPlayerIndexDistinguishesAIOnlyFromUnrecordedControl credits a slot that
// only AI controlled with nothing, and a legacy slot without control flags
// with its lifetime and kills, from the JSON and from a conversion of it
// alone. A conversion made before conversions kept the flag reads as legacy.
func TestPlayerIndexDistinguishesAIOnlyFromUnrecordedControl(t *testing.T) {
	for _, tc := range []struct {
		name, position string
		kills          int
		seconds        float64
		// What a conversion that did not record control reads.
		olderSeconds float64
	}{
		{name: "observed AI", position: `[[0,0],0,1,0,"Walker",0]`, kills: 0, seconds: 0, olderSeconds: 1},
		{name: "legacy without flags", position: `[[0,0],0,1]`, kills: 1, seconds: 1, olderSeconds: 1},
		// The explicit AI row stays AI beside a row without the flag.
		{name: "AI row beside a legacy row", position: `[[0,0],0,1,0,"Walker",0],[[0,0],0,1]`, kills: 0, seconds: 0, olderSeconds: 2},
		// A row without the flag keeps the fallback credit beside an AI row.
		{name: "legacy row beside an AI row", position: `[[0,0],0,1],[[0,0],0,1,0,"Walker",0]`, kills: 1, seconds: 0, olderSeconds: 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			const filename = "control"
			writeRecording(t, dir, filename, `{
				"worldName":"altis","missionName":"Slot control","captureDelay":1,"endFrame":1,
				"entities":[{"id":1,"type":"unit","name":"Walker","side":"WEST","isPlayer":1,
					"positions":[`+tc.position+`]}, {"id":2,"type":"unit","name":"Target","side":"EAST"}],
				"events":[[0,"killed",2,[1,"rifle"],50]]
			}`)
			assertSlot := func(t *testing.T, kills int, seconds float64) {
				t.Helper()
				repo := newMockRepo()
				worker := NewWorker(repo, Config{DataDir: dir})
				require.NoError(t, worker.IndexPlayersFor(t.Context(), server.Operation{ID: 1, Filename: filename}))
				require.Len(t, repo.players[1], 1)
				player := repo.players[1][0]
				assert.Equal(t, kills, player.Kills)
				require.NotNil(t, player.Participation)
				require.NotNil(t, player.Participation.PlayTimeSeconds)
				assert.Equal(t, seconds, *player.Participation.PlayTimeSeconds)
			}
			assertSlot(t, tc.kills, tc.seconds)

			jsonPath := filepath.Join(dir, filename+".json.gz")
			require.NoError(t, storage.NewProtobufEngine(dir).Convert(t.Context(), jsonPath, filepath.Join(dir, filename)))
			require.NoError(t, os.Remove(jsonPath))
			t.Run("converted only", func(t *testing.T) { assertSlot(t, tc.kills, tc.seconds) })

			manifestPath := filepath.Join(dir, filename, "manifest.pb")
			data, err := os.ReadFile(manifestPath)
			require.NoError(t, err)
			var manifest pbv1.Manifest
			require.NoError(t, proto.Unmarshal(data, &manifest))
			for _, entity := range manifest.Entities {
				entity.PlayerControlRecorded = false
			}
			data, err = proto.Marshal(&manifest)
			require.NoError(t, err)
			require.NoError(t, os.WriteFile(manifestPath, data, 0o644))
			t.Run("older conversion", func(t *testing.T) { assertSlot(t, 1, tc.olderSeconds) })
		})
	}
}

// TestPlayerIndexReadsControlWithoutCaptureInterval keeps an AI-controlled
// kill from the player when the recording has no capture interval for
// movement, in the JSON and in a conversion of it alone.
func TestPlayerIndexReadsControlWithoutCaptureInterval(t *testing.T) {
	dir := t.TempDir()
	const filename = "no-interval"
	writeRecording(t, dir, filename, `{
		"worldName":"altis","missionName":"Slot control","endFrame":1,
		"entities":[{"id":1,"type":"unit","name":"Walker","side":"WEST","isPlayer":1,
			"positions":[[[0,0],0,1,0,"Walker",0],[[0,0],0,1,0,"Walker",1]]}, {"id":2,"type":"unit","name":"Target","side":"EAST"}],
		"events":[[0,"killed",2,[1,"rifle"],50]]
	}`)
	assertKills := func(t *testing.T) {
		t.Helper()
		repo := newMockRepo()
		require.NoError(t, NewWorker(repo, Config{DataDir: dir}).IndexPlayersFor(t.Context(), server.Operation{ID: 1, Filename: filename}))
		require.Len(t, repo.players[1], 1)
		assert.Zero(t, repo.players[1][0].Kills)
	}
	assertKills(t)

	jsonPath := filepath.Join(dir, filename+".json.gz")
	require.NoError(t, storage.NewProtobufEngine(dir).Convert(t.Context(), jsonPath, filepath.Join(dir, filename)))
	require.NoError(t, os.Remove(jsonPath))
	manifest, err := storage.NewProtobufEngine(dir).GetManifest(t.Context(), filename)
	require.NoError(t, err)
	require.Zero(t, manifest.CaptureDelayMs)
	t.Run("converted only", assertKills)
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
