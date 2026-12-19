package conversion

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"testing"

	"github.com/OCAP2/web/internal/server"
	"github.com/OCAP2/web/internal/storage"
	pbv1 "github.com/OCAP2/web/pkg/schemas/protobuf/v1"
	pbv2 "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/proto"
)

func TestAgentFPSMatchesReplayAcrossFormats(t *testing.T) {
	a := newAgentServer(t)
	const mission = "Synthetic FPS replay"
	// Match serverFpsStats.test.ts, including both recorder conventions for
	// the initial frame. Keep the first sample, 26, and the later sample 80.
	expected := server.AnalysisFPS{Samples: 2, Average: 53, Median: 53, Low5Percent: 26, Min: 26, Max: 80}
	check := func(filename, format string, schema uint32, source string) {
		t.Helper()
		op := a.store(server.Operation{Filename: filename, WorldName: "altis", MissionName: mission, Date: "2026-01-01",
			StorageFormat: format, SchemaVersion: schema, ConversionStatus: server.ConversionStatusCompleted})
		status, answer := a.call("analyze_recording", map[string]any{"id": op.ID, "sections": []string{"summary", "fps"}})
		require.Equal(t, http.StatusOK, status, answer.Error)
		var got struct {
			ServerFPS server.AnalysisFPS
			Summary   struct{ Source string }
		}
		require.NoError(t, json.Unmarshal(answer.Data, &got))
		assert.Equal(t, source, got.Summary.Source)
		assert.Equal(t, expected, got.ServerFPS)
	}
	for _, early := range []int{-1, 0} {
		recording := fmt.Sprintf(`{"worldName":"altis","missionName":%q,"endFrame":10,"captureDelay":1,"entities":[],
			"events":[[%d,"serverFps",{"fps":26}],[0,"serverFps",{"fps":27}],[10,"serverFps",{"fps":80}]]}`, mission, early)
		filename := fmt.Sprintf("legacy-%d", early)
		path := filepath.Join(a.data, filename+".json")
		require.NoError(t, os.WriteFile(path, []byte(recording), 0o644))
		check(filename, "json", 1, "json")

		converted := fmt.Sprintf("converted-%d", early)
		require.NoError(t, storage.NewConverter(300).Convert(t.Context(), path, filepath.Join(a.data, converted)))
		check(converted, "protobuf", 1, "protobuf")
	}
	for _, telemetry := range []bool{false, true} {
		filename := "native-general"
		if telemetry {
			filename = "native-telemetry"
		}
		dir := filepath.Join(a.data, filename)
		require.NoError(t, os.MkdirAll(filepath.Join(dir, "chunks"), 0o755))
		write := func(name string, message proto.Message) {
			t.Helper()
			data, err := proto.Marshal(message)
			require.NoError(t, err)
			require.NoError(t, os.WriteFile(filepath.Join(dir, name), data, 0o644))
		}
		manifest := &pbv2.Manifest{Version: 2, FrameCount: 11, ChunkSize: 300, ChunkCount: 1, CaptureDelayMs: 1000,
			World: &pbv2.WorldMeta{WorldName: "altis"}, Mission: &pbv2.MissionMeta{MissionName: mission}}
		for i, fps := range []int{26, 27, 80} {
			frame := []uint32{0, 0, 10}[i]
			event := &pbv2.Event{FrameNum: frame}
			if telemetry {
				event.Event = &pbv2.Event_Telemetry{Telemetry: &pbv2.TelemetryEvent{FpsAverage: float32(fps)}}
			} else {
				event.Event = &pbv2.Event_General{General: &pbv2.GeneralEvent{Name: "serverFps", Message: fmt.Sprintf(`{"fps":%d}`, fps)}}
			}
			manifest.Events = append(manifest.Events, event)
		}
		write("manifest.pb", manifest)
		chunk := &pbv2.Chunk{FrameCount: 11}
		for i := uint32(0); i < chunk.FrameCount; i++ {
			chunk.Frames = append(chunk.Frames, &pbv2.Frame{FrameNum: i})
		}
		write("chunks/0000.pb", chunk)
		check(filename, "protobuf", 2, "native")
	}

	status, answer := a.call("mission_history", map[string]any{"missionName": mission})
	require.Equal(t, http.StatusOK, status, answer.Error)
	var history struct {
		Runs    []struct{ ServerFPS *float64 }
		Summary struct{ AverageServerFPS float64 }
	}
	require.NoError(t, json.Unmarshal(answer.Data, &history))
	require.Len(t, history.Runs, 6)
	for _, run := range history.Runs {
		require.NotNil(t, run.ServerFPS)
		assert.Equal(t, expected.Average, *run.ServerFPS)
	}
	assert.Equal(t, expected.Average, history.Summary.AverageServerFPS)
}

// checkSameMetadataRepair stores damaged and repaired bytes without touching
// the operation row or changing the artifact's size and modification time.
func checkSameMetadataRepair(t *testing.T, path string) (original []byte, replace func([]byte)) {
	t.Helper()
	original, err := os.ReadFile(path)
	require.NoError(t, err)
	require.NotEmpty(t, original)
	before, err := os.Stat(path)
	require.NoError(t, err)
	return original, func(data []byte) {
		t.Helper()
		require.NoError(t, os.WriteFile(path, data, 0o644))
		require.NoError(t, os.Chtimes(path, before.ModTime(), before.ModTime()))
		after, err := os.Stat(path)
		require.NoError(t, err)
		require.Equal(t, before.Size(), after.Size())
		require.True(t, before.ModTime().Equal(after.ModTime()))
	}
}

func TestAgentCachesFollowSameMetadataChunkRepair(t *testing.T) {
	a := newAgentServer(t)
	op := writeTakeover(t, a)
	path := filepath.Join(a.data, op.Filename, "chunks", "0001.pb")
	good, replace := checkSameMetadataRepair(t, path)
	bad := make([]byte, len(good))
	analyze := func() server.AnalysisCombat {
		status, answer := a.call("analyze_recording", map[string]any{"id": op.ID, "sections": []string{"combat"}})
		require.Equal(t, http.StatusOK, status, answer.Error)
		var report struct{ Combat server.AnalysisCombat }
		require.NoError(t, json.Unmarshal(answer.Data, &report))
		return report.Combat
	}
	timeline := func() agentIdentityTimeline {
		return a.identityTimeline(op, map[string]any{"uid": takeoverUID})
	}

	replace(bad)
	damaged := analyze()
	assert.Equal(t, server.AttributionEstimate, damaged.Attribution)
	assert.Equal(t, damaged, analyze())
	assert.Equal(t, server.AttributionEstimate, timeline().Attribution)

	replace(good)
	corrected := analyze()
	assert.Equal(t, server.AttributionEventFrame, corrected.Attribution)
	assert.NotEqual(t, damaged.KillsByPlayers, corrected.KillsByPlayers)
	assert.Equal(t, server.AttributionEventFrame, timeline().Attribution)
	assert.Equal(t, corrected, analyze())

	replace(bad)
	assert.Equal(t, server.AttributionEstimate, timeline().Attribution, "a warm resolution is also invalidated")
}

func TestAgentCachesFollowSameMetadataManifestRepair(t *testing.T) {
	a := newAgentServer(t)
	op := writeTakeover(t, a)
	a.writeJSON(op.Filename)
	path := filepath.Join(a.data, op.Filename, "manifest.pb")
	good, replace := checkSameMetadataRepair(t, path)
	source := func() string {
		status, answer := a.call("analyze_recording", map[string]any{"id": op.ID, "sections": []string{"summary"}})
		require.Equal(t, http.StatusOK, status, answer.Error)
		var report struct{ Summary struct{ Source string } }
		require.NoError(t, json.Unmarshal(answer.Data, &report))
		return report.Summary.Source
	}

	replace(make([]byte, len(good)))
	assert.Equal(t, "json", source())
	assert.Equal(t, "Corner", a.identityTimeline(op, map[string]any{"name": "Corner"}).Player.Name)
	status, answer := a.call("player_timeline", map[string]any{"id": op.ID, "uid": takeoverUID})
	require.Equal(t, http.StatusNotFound, status, answer.Error)

	replace(good)
	assert.Equal(t, "native", source())
	assert.Equal(t, "Takeover", a.identityTimeline(op, map[string]any{"uid": takeoverUID}).Player.Name)
}

func TestAgentPositionsRejectTruncatedV1ChunkAndAcceptHistoricalBounds(t *testing.T) {
	a := newAgentServer(t)
	op := a.store(server.Operation{Filename: "historical-v1", WorldName: "altis", MissionName: "Historical v1", Date: "2026-01-01",
		StorageFormat: "protobuf", SchemaVersion: 1, ChunkCount: 2, ConversionStatus: server.ConversionStatusCompleted})
	dir := filepath.Join(a.data, op.Filename)
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "chunks"), 0o755))
	write := func(name string, message proto.Message) {
		t.Helper()
		data, err := proto.Marshal(message)
		require.NoError(t, err)
		require.NoError(t, os.WriteFile(filepath.Join(dir, name), data, 0o644))
	}
	// Historical writers stored the exclusive frame count in EndFrame.
	write("manifest.pb", &pbv1.Manifest{Version: 1, WorldName: op.WorldName, MissionName: op.MissionName,
		EndFrame: 5, ChunkSize: 3, ChunkCount: 2, CaptureDelayMs: 1000, Entities: []*pbv1.EntityDef{
			{Id: 1, Type: pbv1.EntityType_ENTITY_TYPE_UNIT, Name: "Walker", IsPlayer: true, EndFrame: 4},
		}})
	chunk := &pbv1.Chunk{Index: 1, StartFrame: 3, FrameCount: 2, Frames: []*pbv1.Frame{{FrameNum: 3}}}
	write("chunks/0001.pb", chunk)
	status, answer := a.call("positions_at", map[string]any{"id": op.ID, "frame": 4})
	require.Equal(t, http.StatusUnprocessableEntity, status)
	assert.Equal(t, "unreadable_recording", answer.Error.Code)

	chunk.Frames = append(chunk.Frames, &pbv1.Frame{FrameNum: 4, Entities: []*pbv1.EntityState{{EntityId: 1, PosX: 123, IsPlayer: true}}})
	chunk.Index = 0
	write("chunks/0001.pb", chunk)
	status, answer = a.call("positions_at", map[string]any{"id": op.ID, "frame": 4})
	require.Equal(t, http.StatusUnprocessableEntity, status)
	assert.Equal(t, "unreadable_recording", answer.Error.Code)

	chunk.Index = 1
	write("chunks/0001.pb", chunk)
	assert.Equal(t, map[uint32]float64{1: 123}, a.positions(op, 4), "last recorded historical frame")
	assert.Empty(t, a.positions(op, 3), "an intact frame may have no positions")
	assert.Empty(t, a.positions(op, 5), "the historical end frame was exclusive")
}

type agentIdentityTimeline struct {
	FirstSeen, LastSeen, Presence string
	Attribution                   string
	Player                        struct{ Name, UID string }
	Totals                        map[string]int
	Units                         []struct{ ID uint32 }
	Timeline                      []struct {
		Frame uint32
		Type  string
	}
}

func (a *agentServer) identityTimeline(op server.Operation, selector map[string]any) agentIdentityTimeline {
	a.t.Helper()
	selector["id"] = op.ID
	status, answer := a.call("player_timeline", selector)
	require.Equal(a.t, http.StatusOK, status, answer.Error)
	var got agentIdentityTimeline
	require.NoError(a.t, json.Unmarshal(answer.Data, &got))
	return got
}

func TestAgentTimelineUsesStatisticsPlayerIdentities(t *testing.T) {
	a := newAgentServer(t)
	op := a.store(server.Operation{Filename: "identity", WorldName: "altis", MissionName: "Player identity", Date: "2026-01-01",
		StorageFormat: "json", ConversionStatus: server.ConversionStatusCompleted})
	legacy := `{"worldName":"altis","missionName":"Player identity","endFrame":5,"captureDelay":1,"entities":[
		{"id":1,"type":"unit","name":"Ridge","side":"WEST","isPlayer":1,"startFrameNum":0,"positions":[[[0,0],0,1,0,"Ridge",1],[[1,0],0,1,0,"Ridge",1],[[2,0],0,1,0,"Ridge",1]]},
		{"id":2,"type":"unit","name":"ridge","side":"WEST","isPlayer":1,"playerUid":"76561190000000001","startFrameNum":3,"positions":[[[3,0],0,1,0,"Ridge",1],[[4,0],0,1,0,"Ridge",1],[[5,0],0,1,0,"Ridge",1]]},
		{"id":3,"type":"unit","name":"Echo","side":"WEST","isPlayer":1,"playerUid":"76561190000000002"},
		{"id":4,"type":"unit","name":"Echo","side":"WEST","isPlayer":1,"playerUid":"76561190000000003"},
		{"id":5,"type":"unit","name":"Echo","side":"WEST","isPlayer":1},
		{"id":6,"type":"unit","name":"Guard One","side":"EAST"},
		{"id":7,"type":"unit","name":"Guard Two","side":"EAST"},
		{"id":8,"type":"unit","name":"Guard Three","side":"EAST"},
		{"id":9,"type":"unit","name":"Guard Four","side":"EAST"}
	],"events":[
		[0,"connected"," RIdge "],[0,"connected","Echo","76561190000000002"],
		[1,"connected","Echo","76561190000000003"],[2,"connected","Echo"],
		[2,"killed",6,[1,"Rifle"],10],[2,"disconnected","Ridge"],
		[3,"connected","Scout","76561190000000001"],[3,"killed",7,[2,"Rifle"],20],
		[3,"killed",8,[3,"Rifle"],30],[4,"killed",9,[5,"Rifle"],40],
		[5,"disconnected","Echo","76561190000000003"]
	]}`
	require.NoError(t, os.WriteFile(filepath.Join(a.data, op.Filename+".json"), []byte(legacy), 0o644))
	require.NoError(t, a.worker.IndexPlayersFor(t.Context(), op))
	statistics, err := a.repo.MissionStatistics(t.Context(), op.ID)
	require.NoError(t, err)
	require.True(t, statistics.IndexReady)
	indexed := map[string]int{}
	for _, player := range statistics.Players {
		indexed[player.UID] = player.Kills
	}
	require.Equal(t, map[string]int{"76561190000000001": 2, "76561190000000002": 1, "76561190000000003": 0, "": 1}, indexed)
	status, answer := a.call("analyze_recording", map[string]any{"id": op.ID, "sections": []string{"roster", "connections"}})
	require.Equal(t, http.StatusOK, status, answer.Error)
	var analysis server.RecordingAnalysis
	require.NoError(t, json.Unmarshal(answer.Data, &analysis))
	assert.Equal(t, len(statistics.Players), analysis.Roster.DistinctPlayers)
	require.Len(t, analysis.Connections.Reconnected, 1)
	assert.Contains(t, []string{"Ridge", "ridge"}, analysis.Connections.Reconnected[0])
	assert.Equal(t, []string{"Echo"}, analysis.Connections.LeftEarly)
	connections := func(timeline agentIdentityTimeline) []uint32 {
		var frames []uint32
		for _, event := range timeline.Timeline {
			if event.Type == "connected" || event.Type == "disconnected" {
				frames = append(frames, event.Frame)
			}
		}
		return frames
	}
	for _, test := range []struct {
		uid         string
		unitIDs     []uint32
		connections []uint32
	}{
		{"76561190000000001", []uint32{1, 2}, []uint32{0, 2, 3}},
		{"76561190000000002", []uint32{3}, []uint32{0}},
		{"76561190000000003", []uint32{4}, []uint32{1, 5}},
	} {
		got := a.identityTimeline(op, map[string]any{"uid": test.uid})
		assert.Equal(t, test.uid, got.Player.UID)
		assert.Equal(t, indexed[test.uid], got.Totals["kills"], test.uid)
		var units []uint32
		for _, unit := range got.Units {
			units = append(units, unit.ID)
		}
		assert.Equal(t, test.unitIDs, units, test.uid)
		assert.Equal(t, test.connections, connections(got), test.uid)
	}
	byName := a.identityTimeline(op, map[string]any{"name": "RIDGE"})
	assert.Equal(t, "76561190000000001", byName.Player.UID)
	assert.Equal(t, 2, byName.Totals["kills"])
	status, answer = a.call("player_timeline", map[string]any{"id": op.ID, "name": "Echo"})
	require.Equal(t, http.StatusBadRequest, status)
	assert.Equal(t, "ambiguous_player", answer.Error.Code)
	status, answer = a.call("player_timeline", map[string]any{"id": op.ID, "uid": "76561190000000004", "name": "Ridge"})
	require.Equal(t, http.StatusNotFound, status)
	assert.Equal(t, "not_found", answer.Error.Code)
}
