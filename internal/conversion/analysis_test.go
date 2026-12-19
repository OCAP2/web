package conversion

import (
	"compress/gzip"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"testing"

	"github.com/OCAP2/extension/v5/pkg/core"
	"github.com/OCAP2/web/internal/ingestion"
	"github.com/OCAP2/web/internal/server"
	"github.com/OCAP2/web/internal/storage"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func fps(frame uint32, payload string) storage.Event {
	return storage.Event{FrameNum: frame, Type: "serverFps", Message: payload}
}

func connection(frame uint32, kind, name, uid string) storage.Event {
	return storage.Event{FrameNum: frame, Type: kind, Message: name, PlayerUID: uid}
}

func killed(frame, source, target uint32, weapon string, distance float32) storage.Event {
	return storage.Event{FrameNum: frame, Type: "killed", SourceID: source, TargetID: target, Weapon: weapon, Distance: distance}
}

func TestBuildRecordingAnalysis(t *testing.T) {
	m := &storage.Manifest{
		WorldName: "altis", MissionName: "Synthetic", MissionAuthor: "Maker", AddonVersion: "1.0", ExtensionVersion: "5.0",
		EndFrame: 200, CaptureDelayMs: 2000,
		Entities: []storage.EntityDef{
			{ID: 0, Type: "unit", Name: "Alice", Side: "WEST", Group: "Alpha 1", Role: "Rifleman", IsPlayer: true, PlayerUID: "u1",
				FramesFired: []storage.FiredFrame{{FrameNum: 1}, {FrameNum: 2}, {FrameNum: 3}}},
			{ID: 1, Type: "unit", Name: "Bob", Side: "WEST", Group: "Alpha 1", Role: "Medic", IsPlayer: true, PlayerUID: "u2"},
			{ID: 2, Type: "unit", Side: "EAST"},
			{ID: 3, Type: "vehicle", Name: "Truck", VehicleClass: "B_Truck"},
			{ID: 4, Type: "unit", Name: "Alice", Side: "WEST", IsPlayer: true, PlayerUID: "u1", StartFrame: 50},
			{ID: 1, Type: "unit", Name: "Duplicate", Side: "WEST"},
			{ID: 5, Type: "unit", Name: "Villager", Side: "CIV"},
			{ID: 6, Type: "unit", Name: "Farmer", Side: "CIV", IsPlayer: true, PlayerUID: "u3"},
		},
		Events: []storage.Event{
			killed(10, 0, 2, "MX", 150),
			{FrameNum: 11, Type: "hit", SourceID: 2, TargetID: 1},
			{FrameNum: 12, Type: "hit", SourceID: 0, TargetID: 77},
			killed(20, 2, 1, "AK", 50),
			killed(30, 0, 1, "MX", 300),
			killed(40, 99, 0, "", 0),
			killed(45, 4, 4, "Grenade", 0),
			killed(46, 0, 77, "MX", float32(math.NaN())),
			killed(47, 6, 5, "", 10),
			killed(48, 0, 3, "AT", 0),
			connection(5, "disconnected", "Alice", "u1"),
			connection(6, "connected", "Alice", "u1"),
			connection(7, "disconnected", "Bob", "u2"),
			connection(60, "disconnected", "P1", ""),
			connection(61, "disconnected", "P2", ""),
			connection(62, "disconnected", "P3", ""),
			connection(63, "disconnected", "P4", ""),
			connection(64, "disconnected", "P5", ""),
			connection(150, "disconnected", "Late", ""),
			fps(0, `{"fps":40}`), fps(10, `{"fps":50}`), fps(20, `{"fps":30}`), fps(30, `{"fps":20}`),
			fps(31, `{"fps":"bad"}`), fps(32, `{"fps":-1}`), fps(33, `{bad`), fps(34, `{}`),
			{Type: "zeusEntity", Message: `{"curatorId":1,"name":"Zeus"}`},
			{Type: "zeusEntity", Message: `{"curatorId":1,"name":"Zeus"}`},
			{Type: "zeusEntity", Message: `{bad`},
			{Type: "zeusModule", Message: `{"displayName":"Spawn"}`},
			{Type: "zeusModule", Message: `{"displayName":"Spawn"}`},
			{Type: "zeusModule", Message: `{"displayName":""}`},
			{Type: "zeusModule", Message: `{bad`},
			{Type: "zeusPing"},
			{Type: "zeusRemoteControl"},
			{FrameNum: 180, Type: "endMission", Side: "WEST", Message: "Won"},
			{FrameNum: 500, Type: "generalEvent", Message: "late"},
		},
	}

	a := buildRecordingAnalysis(m, &server.EventResolution{})
	assert.Equal(t, "Synthetic", a.MissionName)
	assert.Equal(t, "Maker", a.MissionAuthor)
	assert.Equal(t, 2.0, a.CaptureDelaySeconds)
	assert.InDelta(t, 402, a.DurationSeconds, 0.001)
	assert.Equal(t, &server.AnalysisEndMission{Side: "WEST", Message: "Won", Frame: 180, TimeSeconds: 360}, a.EndMission)

	r := a.Roster
	assert.Equal(t, 8, r.Entities)
	assert.Equal(t, 1, r.Vehicles)
	assert.Equal(t, 7, r.Units)
	assert.Equal(t, 4, r.PlayerUnits)
	assert.Equal(t, 3, r.DistinctPlayers)
	assert.Equal(t, 3, r.AIUnits)
	assert.Equal(t, []server.AnalysisCount{{Name: "WEST", Count: 4}, {Name: "CIV", Count: 2}, {Name: "EAST", Count: 1}}, r.Sides)
	assert.Equal(t, []server.AnalysisCount{{Name: "(none)", Count: 2}, {Name: "Alpha 1", Count: 2}}, r.PlayerGroups)
	assert.Equal(t, []server.AnalysisCount{{Name: "B_Truck", Count: 1}}, r.VehicleClasses)
	require.Len(t, r.Players, 4)
	assert.Equal(t, []string{"Alice", "Alice", "Bob", "Farmer"}, []string{r.Players[0].Name, r.Players[1].Name, r.Players[2].Name, r.Players[3].Name})
	require.NotNil(t, r.Players[0].StartFrame)
	assert.Equal(t, uint32(0), *r.Players[0].StartFrame, "same names sort by start frame")
	assert.Equal(t, 3, r.Players[0].Shots)

	c := a.Combat
	assert.Equal(t, 8, c.Kills)
	assert.Equal(t, 1, c.VehicleKills)
	assert.Equal(t, 2, c.Hits)
	assert.Equal(t, 3, c.Shots)
	assert.Equal(t, 4, c.PlayerDeaths, "Bob twice, Alice by the environment and Alice's own suicide")
	assert.Equal(t, 2, c.SelfOrEnvironmentKills)
	assert.Equal(t, 2, c.SameSideKills, "WEST on WEST and CIV on CIV count, as in the statistics")
	assert.Equal(t, 3, c.KillsByPlayers, "units only: not the vehicle, not the unknown entity")
	assert.Equal(t, 2, c.TeamKillsByPlayers)
	assert.Equal(t, 1, c.VehicleKillsByPlayers)
	require.NotNil(t, c.FirstKillSeconds)
	assert.Equal(t, 20.0, *c.FirstKillSeconds)
	require.NotNil(t, c.LongestKill)
	assert.Equal(t, 300.0, c.LongestKill.Distance)
	assert.Equal(t, "Bob", c.LongestKill.Victim)
	assert.Equal(t, []server.AnalysisCount{{Name: "Alice", Count: 4}, {Name: "Farmer", Count: 1}}, c.TopKillers)
	assert.Equal(t, []server.AnalysisCount{{Name: "Alice", Count: 2}, {Name: "Bob", Count: 2}}, c.TopVictims)
	assert.Equal(t, server.AnalysisCount{Name: "MX", Count: 3}, c.TopWeapons[0])
	require.Len(t, c.SameSideKillList, 2)
	assert.Equal(t, "Alice", c.SameSideKillList[0].Killer)
	assert.Equal(t, "Farmer", c.SameSideKillList[1].Killer)
	assert.Len(t, c.PlayerDeathTimeline, 4)
	assert.Equal(t, "", c.PlayerDeathTimeline[2].Killer, "an environment kill has no killer")
	assert.Equal(t, "entity 2", c.PlayerDeathTimeline[0].Killer, "an unnamed unit is labeled by id")

	conn := a.Connections
	assert.Equal(t, 1, conn.Connects)
	assert.Equal(t, 8, conn.Disconnects)
	assert.Equal(t, []string{"Alice"}, conn.Reconnected)
	assert.Equal(t, []string{"Bob", "Late", "P1", "P2", "P3", "P4", "P5"}, conn.LeftEarly)
	require.Len(t, conn.MassDisconnects, 1)
	assert.Equal(t, server.AnalysisMassDisconnect{Frame: 60, TimeSeconds: 120, Count: 5}, conn.MassDisconnects[0])

	require.NotNil(t, a.ServerFPS)
	assert.Equal(t, server.AnalysisFPS{Samples: 4, Average: 35, Median: 35, Low5Percent: 20, Min: 20, Max: 50}, *a.ServerFPS)

	z := a.Zeus
	assert.Equal(t, 1, z.Curators)
	assert.Equal(t, 4, z.Modules)
	assert.Equal(t, 1, z.Pings)
	assert.Equal(t, 1, z.RemoteControls)
	assert.Equal(t, []server.AnalysisCount{{Name: "Spawn", Count: 2}}, z.TopModules)

	ig := a.Integrity
	assert.Equal(t, []uint32{1}, ig.DuplicateEntityIDs)
	assert.Equal(t, 1, ig.EventsAfterEnd)
	assert.Equal(t, 2, ig.UnknownEntityReferences)
	assert.Equal(t, []server.AnalysisCount{{Name: "Alice", Count: 2}}, ig.PlayersWithMultipleUnits)
	assert.Len(t, ig.Issues, 3)
	assert.Contains(t, a.EventCounts, server.AnalysisCount{Name: "killed", Count: 8})
}

func TestBuildRecordingAnalysisOfAnEmptyManifest(t *testing.T) {
	a := buildRecordingAnalysis(&storage.Manifest{Events: []storage.Event{fps(0, `{"fps":10}`), fps(1, `{"fps":20}`), fps(2, `{"fps":60}`)}}, &server.EventResolution{})
	assert.Equal(t, 20.0, a.ServerFPS.Median, "an odd sample count takes the middle sample")
	assert.Nil(t, a.EndMission)
	assert.Nil(t, a.Combat.FirstKillSeconds)
	assert.Nil(t, a.Combat.LongestKill)
	assert.Empty(t, a.Integrity.Issues)

	a = buildRecordingAnalysis(&storage.Manifest{}, &server.EventResolution{})
	assert.Nil(t, a.ServerFPS)
	assert.Equal(t, []string{"no server FPS samples were recorded"}, a.Integrity.Issues)
	assert.NotNil(t, a.Roster.Players)
	assert.NotNil(t, a.Connections.MassDisconnects)
}

func TestBuildRecordingAnalysisBoundsItsLists(t *testing.T) {
	m := &storage.Manifest{EndFrame: 10, CaptureDelayMs: 1000}
	for i := range analysisMaxPlayers + 1 {
		name := fmt.Sprintf("Player %03d", i)
		m.Entities = append(m.Entities, storage.EntityDef{ID: uint32(i), Type: "unit", Name: name, Side: "WEST", IsPlayer: true})
	}
	for i := range analysisMaxDuplicateID + 1 {
		m.Entities = append(m.Entities, storage.EntityDef{ID: uint32(i), Type: "unit", Name: "dup", Side: "EAST"})
	}
	for i := range analysisMaxTimeline + 1 {
		m.Events = append(m.Events, killed(1, uint32(i+1), uint32(i), "MX", 1))
	}
	for i := range analysisMaxNames + 1 {
		m.Events = append(m.Events, connection(uint32(i*100), "disconnected", fmt.Sprintf("Leaver %03d", i), ""))
	}
	a := buildRecordingAnalysis(m, &server.EventResolution{})
	assert.Len(t, a.Roster.Players, analysisMaxPlayers)
	assert.Len(t, a.Integrity.DuplicateEntityIDs, analysisMaxDuplicateID)
	assert.Len(t, a.Combat.PlayerDeathTimeline, analysisMaxTimeline)
	assert.Len(t, a.Combat.SameSideKillList, analysisMaxKillList)
	assert.Len(t, a.Combat.TopKillers, analysisTopItems)
	assert.Len(t, a.Connections.LeftEarly, analysisMaxNames)
	assert.Empty(t, a.Connections.MassDisconnects, "disconnects 100 seconds apart are not a burst")
}

func TestRankCounts(t *testing.T) {
	counts := map[string]int{"b": 2, "a": 2, "": 1, "c": 3}
	assert.Equal(t, []server.AnalysisCount{{Name: "c", Count: 3}, {Name: "a", Count: 2}, {Name: "b", Count: 2}, {Name: "(none)", Count: 1}}, rankCounts(counts, 0))
	assert.Equal(t, []server.AnalysisCount{{Name: "c", Count: 3}, {Name: "a", Count: 2}}, rankCounts(counts, 2))
	assert.Empty(t, rankCounts(nil, 3))
}

func TestAnalysisSource(t *testing.T) {
	assert.Equal(t, "native", analysisSource(server.PlayerIndexSourceNative))
	assert.Equal(t, "protobuf", analysisSource(server.PlayerIndexSourceConvertedProtobuf))
	assert.Equal(t, "json", analysisSource(server.PlayerIndexSourceGzipJSON))
	assert.Equal(t, "json", analysisSource(server.PlayerIndexSourcePlainJSON))
}

func TestWorkerAnalyzeRecording(t *testing.T) {
	dir := t.TempDir()
	recording := `{
		"worldName": "altis", "missionName": "Synthetic Analysis", "captureDelay": 1, "endFrame": 10,
		"entities": [
			{"id": 0, "type": "unit", "startFrameNum": 0, "positions": [[[100, 200], 45, 1, 0, "Alice", 1]],
			 "framesFired": [], "name": "Alice", "group": "Alpha", "side": "WEST", "isPlayer": 1},
			{"id": 1, "type": "unit", "startFrameNum": 0, "positions": [[[110, 200], 45, 1, 0, "", 0]],
			 "framesFired": [], "name": "Enemy", "group": "Red", "side": "EAST", "isPlayer": 0}
		],
		"events": [[5, "killed", 1, [0, "MX"], 120], [8, "serverFps", {"fps": 45}], [9, "endMission", ["WEST", "Done"]]],
		"times": []
	}`
	f, err := os.Create(filepath.Join(dir, "synthetic.json.gz"))
	require.NoError(t, err)
	gw := gzip.NewWriter(f)
	_, err = gw.Write([]byte(recording))
	require.NoError(t, err)
	require.NoError(t, gw.Close())
	require.NoError(t, f.Close())

	worker := NewWorker(newMockRepo(), Config{DataDir: dir})
	a, err := worker.AnalyzeRecording(t.Context(), server.Operation{ID: 1, Filename: "synthetic", StorageFormat: "json"})
	require.NoError(t, err)
	assert.Equal(t, "json", a.Source)
	assert.Equal(t, "Synthetic Analysis", a.MissionName)
	assert.Equal(t, 1, a.Combat.KillsByPlayers)
	assert.Equal(t, 120.0, a.Combat.LongestKill.Distance)
	assert.Equal(t, "Done", a.EndMission.Message)
	assert.Equal(t, 45.0, a.ServerFPS.Median)

	_, err = worker.AnalyzeRecording(t.Context(), server.Operation{ID: 2, Filename: "missing"})
	assert.ErrorContains(t, err, "read manifest for analysis")
}

func TestWorkerManifestAndFrameStatesFromJSON(t *testing.T) {
	dir := t.TempDir()
	recording := `{
		"worldName": "altis", "missionName": "Synthetic Positions", "captureDelay": 1, "endFrame": 2,
		"entities": [
			{"id": 0, "type": "unit", "startFrameNum": 0, "positions": [[[100, 200], 45, 1, 0, "Alice", 1], [[105, 200], 50, 1, 0, "Alice", 1]],
			 "framesFired": [], "name": "Alice", "group": "Alpha", "side": "WEST", "isPlayer": 1}
		],
		"events": [], "times": []
	}`
	require.NoError(t, os.WriteFile(filepath.Join(dir, "positions.json"), []byte(recording), 0o644))
	worker := NewWorker(newMockRepo(), Config{DataDir: dir})
	op := server.Operation{ID: 1, Filename: "positions", StorageFormat: "json"}

	m, err := worker.RecordingManifest(t.Context(), op)
	require.NoError(t, err)
	assert.Equal(t, "Synthetic Positions", m.MissionName)
	frame, err := worker.FrameStates(t.Context(), op, func(*storage.Manifest) uint32 { return 1 })
	require.NoError(t, err)
	require.Len(t, frame.States, 1)
	assert.Equal(t, 105.0, frame.States[0].X)
	assert.Equal(t, uint32(50), frame.States[0].Bearing)

	_, err = worker.RecordingManifest(t.Context(), server.Operation{ID: 2, Filename: "missing"})
	assert.ErrorContains(t, err, "read manifest")
	_, err = worker.FrameStates(t.Context(), server.Operation{ID: 2, Filename: "missing"}, func(*storage.Manifest) uint32 { return 1 })
	assert.ErrorContains(t, err, "read manifest")
}

func TestWorkerFrameStatesFromNativeRecording(t *testing.T) {
	dir := t.TempDir()
	output := filepath.Join(dir, "native")
	flusher, err := ingestion.NewChunkFlusher(output, 300)
	require.NoError(t, err)
	session := ingestion.NewSession()
	session.SetMission(&core.Mission{MissionName: "Native positions", CaptureDelay: 1}, &core.World{WorldName: "altis"})
	session.SetChunkFlusher(flusher)
	session.HandleAddSoldier(core.Soldier{ID: 1, UnitName: "Player", IsPlayer: true, Side: "WEST"})
	session.HandleSoldierState(core.SoldierState{SoldierID: 1, UnitName: "Player", IsPlayer: true, Side: "WEST",
		Position: core.Position3D{X: 300, Y: 400}})
	require.NoError(t, session.Finalize(output))

	worker := NewWorker(newMockRepo(), Config{DataDir: dir})
	frame, err := worker.FrameStates(t.Context(), server.Operation{ID: 1, Filename: "native"}, func(*storage.Manifest) uint32 { return 0 })
	require.NoError(t, err)
	require.Len(t, frame.States, 1)
	assert.Equal(t, uint32(1), frame.States[0].EntityID)
	assert.Equal(t, "Player", frame.States[0].Name)
}

// Combat is credited as the statistics credit it: a kill while AI had the
// player's unit is not the player's, and sides are those at the kill. Without
// those samples the figures are estimates from the spawn definitions.
func TestAnalysisCombatFollowsEventResolution(t *testing.T) {
	m := &storage.Manifest{
		EndFrame: 20, CaptureDelayMs: 1000,
		Entities: []storage.EntityDef{
			{ID: 1, Type: "unit", Name: "Takeover", Side: "WEST", IsPlayer: true},
			{ID: 2, Type: "unit", Name: "Victim", Side: "EAST"},
			{ID: 3, Type: "unit", Name: "Ally", Side: "WEST"},
		},
		Events: []storage.Event{
			{Type: "killed", FrameNum: 3, SourceID: 1, TargetID: 2},
			{Type: "killed", FrameNum: 10, SourceID: 1, TargetID: 3},
		},
	}
	res := &server.EventResolution{
		Control: storage.PlayerControl{1: {{Start: 0, End: 5}, {Start: 6, End: 20, Player: true}}},
		Sides:   storage.EventSides{10: {1: "EAST", 3: "WEST"}},
	}
	resolved := buildRecordingAnalysis(m, res).Combat
	assert.Equal(t, server.AttributionEventFrame, resolved.Attribution)
	assert.Equal(t, 1, resolved.KillsByPlayers, "the kill while AI had the unit is not the player's")
	assert.Zero(t, resolved.SameSideKills, "the killer was EAST at the kill")

	estimate := buildRecordingAnalysis(m, nil)
	assert.Equal(t, server.AttributionEstimate, estimate.Combat.Attribution)
	assert.Equal(t, 2, estimate.Combat.KillsByPlayers)
	assert.Equal(t, 1, estimate.Combat.SameSideKills)
	assert.Contains(t, estimate.Integrity.Issues[len(estimate.Integrity.Issues)-1], "estimated from spawn definitions")
}

// FPS is what replay and the v1 export show: the recording's own serverFps
// events, or when it has none its telemetry, never both counted.
func TestAnalysisFPSFallsBackToTelemetry(t *testing.T) {
	sample := func(frame uint32, fps string) storage.Event {
		return storage.Event{FrameNum: frame, Type: "serverFps", Message: `{"fps":` + fps + `}`}
	}
	telemetryOnly := buildRecordingAnalysis(&storage.Manifest{TelemetryFPS: []storage.Event{sample(1, "40"), sample(1, "12"), sample(2, "50")}}, &server.EventResolution{})
	require.NotNil(t, telemetryOnly.ServerFPS)
	assert.Equal(t, 2, telemetryOnly.ServerFPS.Samples)
	assert.Equal(t, 45.0, telemetryOnly.ServerFPS.Average)
	assert.NotContains(t, telemetryOnly.Integrity.Issues, "no server FPS samples were recorded")

	mixed := buildRecordingAnalysis(&storage.Manifest{
		Events:       []storage.Event{sample(1, "20")},
		TelemetryFPS: []storage.Event{sample(1, "40"), sample(2, "50")},
	}, &server.EventResolution{})
	require.NotNil(t, mixed.ServerFPS)
	assert.Equal(t, 1, mixed.ServerFPS.Samples, "the recording's own samples only")
	assert.Equal(t, 20.0, mixed.ServerFPS.Average)
}

func TestAnalysisFPSKeepsFirstValidSampleAtEachFrame(t *testing.T) {
	got := analyzeFPS([]storage.Event{
		fps(0, `{"fps":-1}`),
		fps(0, `{"fps":60}`),
		fps(0, `{"fps":12}`),
		fps(10, `{"fps":60}`),
		fps(10, `{"fps":20}`),
	})
	require.NotNil(t, got)
	assert.Equal(t, server.AnalysisFPS{Samples: 2, Average: 60, Median: 60, Low5Percent: 60, Min: 60, Max: 60}, *got)
}

func TestUnnamedDisconnectDoesNotIdentifyAPlayer(t *testing.T) {
	a := buildRecordingAnalysis(&storage.Manifest{Events: []storage.Event{{Type: "disconnected"}}}, nil)
	assert.Equal(t, 1, a.Connections.Disconnects)
	assert.Empty(t, a.Connections.LeftEarly)
}
