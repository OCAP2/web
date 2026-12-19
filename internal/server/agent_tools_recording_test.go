package server

import (
	"context"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/OCAP2/web/internal/redact"
	"github.com/OCAP2/web/internal/storage"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

const (
	aliceUID = "76561190000000001"
	bobUID   = "76561190000000002"
)

// sampleManifest is a synthetic mission: Alice (WEST, two units), Bob
// (EAST), Carol (WEST), an unnamed WEST AI, a civilian and a car.
func sampleManifest() *storage.Manifest {
	return &storage.Manifest{
		MissionName: "Operation Alpha", WorldName: "altis", EndFrame: 120, CaptureDelayMs: 1000,
		Entities: []storage.EntityDef{
			{ID: 1, Type: "unit", Name: "Alice", Side: "WEST", Group: "Alpha 1-1", Role: "Rifleman", IsPlayer: true, PlayerUID: aliceUID,
				StartFrame: 0, EndFrame: 45, FramesFired: []storage.FiredFrame{{FrameNum: 20}, {FrameNum: 30}}},
			{ID: 2, Type: "unit", Name: "Bob", Side: "EAST", Group: "Red 1", IsPlayer: true, PlayerUID: bobUID, StartFrame: 10, EndFrame: 90},
			{ID: 3, Type: "unit", Side: "WEST", Group: "Alpha 1-2"},
			{ID: 4, Type: "vehicle", Name: "Hunter", Side: "WEST", VehicleClass: "car"},
			{ID: 4, Type: "vehicle", Name: "Duplicate"},
			{ID: 5, Type: "unit", Name: "alice ", Side: "WEST", IsPlayer: true, PlayerUID: aliceUID, StartFrame: 50, EndFrame: 120},
			{ID: 6, Type: "unit", Name: "Carol", Side: "west", IsPlayer: true},
			{ID: 7, Type: "unit", Name: "Villager", Side: "CIV"},
		},
		Events: []storage.Event{
			{FrameNum: 5, Type: "connected", Message: "Alice", PlayerUID: aliceUID},
			{FrameNum: 15, Type: "killed", SourceID: 99, TargetID: 3},
			{FrameNum: 20, Type: "hit", SourceID: 1, TargetID: 2, Weapon: "MX", Distance: 120.44},
			{FrameNum: 21, Type: "hit", SourceID: 2, TargetID: 1},
			{FrameNum: 22, Type: "hit", SourceID: 1, TargetID: 5},
			{FrameNum: 30, Type: "killed", SourceID: 1, TargetID: 2, Weapon: "MX", Distance: 150},
			{FrameNum: 35, Type: "killed", SourceID: 1, TargetID: 6},
			{FrameNum: 36, Type: "killed", SourceID: 1, TargetID: 7},
			{FrameNum: 40, Type: "killed", SourceID: 2, TargetID: 1, Distance: float32(math.Inf(1))},
			{FrameNum: 45, Type: "killed", SourceID: 5, TargetID: 5},
			{FrameNum: 60, Type: "chat", Message: `{"message":"#login hunter2","fromName":"Alice","channel":"side"}`},
			{FrameNum: 61, Type: "chat", Message: "not a payload"},
			{FrameNum: 62, Type: "generalEvent", Message: "Mission started"},
			{FrameNum: 63, Type: "captured", UnitName: "Alice", ObjectType: "flag", Side: "WEST", PosX: 10, PosY: 20},
			{FrameNum: 63, Type: "contested", ObjectType: "sector"},
			{FrameNum: 64, Type: "endMission", Side: "WEST", Message: "Won"},
			{FrameNum: 65, Type: "zeusModule", Message: `{"displayName":"Spawn"}`},
			{FrameNum: 66, Type: "zeusPing", Message: "no payload"},
			{FrameNum: 70, Type: "disconnected", Message: "ALICE"},
			{FrameNum: 71, Type: "hit", SourceID: 2, TargetID: 3},
			{FrameNum: 72, Type: "hit", SourceID: 99, TargetID: 3},
			{FrameNum: 80, Type: "disconnected", Message: "Bob", PlayerUID: bobUID},
		},
	}
}

func timelineOf(t *testing.T, env envelope) (map[string]int, []timelineEntry, bool) {
	t.Helper()
	d := data[struct {
		Totals    map[string]int  `json:"totals"`
		Timeline  []timelineEntry `json:"timeline"`
		Truncated bool            `json:"truncated"`
		FirstSeen string          `json:"firstSeen"`
		LastSeen  string          `json:"lastSeen"`
	}](t, env)
	return d.Totals, d.Timeline, d.Truncated
}

// Without the position samples the timeline is an estimate from the unit
// definitions and says so; a recording being recovered is unavailable.
func TestAgentPlayerTimelineResolution(t *testing.T) {
	a := newAgentHarness(t, "public")
	f := a.seedArchive()
	a.worker.manifest = sampleManifest()
	a.worker.unsampled = true
	status, env := a.call("player_timeline", "", map[string]any{"id": f.alpha.ID, "uid": aliceUID})
	require.Equal(t, http.StatusOK, status, env.Error)
	estimate := data[map[string]any](t, env)
	assert.Equal(t, AttributionEstimate, estimate["attribution"])
	assert.Equal(t, PresenceRecorded, estimate["presence"])
	totals, _, _ := timelineOf(t, env)
	assert.Equal(t, 3, totals["kills"])

	b := newAgentHarness(t, "public")
	g := b.seedArchive()
	b.worker.manifestErr = ErrRecordingUnavailable
	status, env = b.call("player_timeline", "", map[string]any{"id": g.alpha.ID, "uid": aliceUID})
	assert.Equal(t, http.StatusConflict, status)
	assert.Equal(t, "recording_unavailable", env.Error.Code)
}

// When a player was seen comes from their positions. The bounds stored with a
// unit stand in for one without, unless they contradict each other.
func TestAgentPlayerTimelinePresence(t *testing.T) {
	unit := func(id, start, end uint32) storage.EntityDef {
		return storage.EntityDef{ID: id, Type: "unit", Name: "Ridge", Side: "WEST", IsPlayer: true, StartFrame: start, EndFrame: end}
	}
	type unitPresence struct {
		From, To *string
		Presence string
	}
	type presence struct {
		FirstSeen, LastSeen *string
		Presence            string
		Units               []unitPresence
	}
	at := func(clock string) *string { return &clock }
	for _, test := range []struct {
		name       string
		units      []storage.EntityDef
		resolution *EventResolution
		want       presence
		next       any
	}{
		{
			name: "seen in both stints of a reconnect stored with its end before its start", units: []storage.EntityDef{unit(1, 4, 1)},
			resolution: &EventResolution{Sightings: storage.PlayerSightings{1: {First: 0, Last: 4}}},
			want: presence{FirstSeen: at("0:00"), LastSeen: at("0:04"), Presence: PresenceObserved,
				Units: []unitPresence{{From: at("0:00"), To: at("0:04"), Presence: PresenceObserved}}},
			next: float64(0),
		},
		{
			name: "seen in one unit only", units: []storage.EntityDef{unit(1, 0, 90), unit(2, 4, 1), unit(3, 10, 70)},
			resolution: &EventResolution{Sightings: storage.PlayerSightings{3: {First: 20, Last: 65}}},
			want: presence{FirstSeen: at("0:20"), LastSeen: at("1:05"), Presence: PresenceObserved,
				Units: []unitPresence{{From: at("0:00"), To: at("1:30"), Presence: PresenceRecorded}, {Presence: PresenceUnknown},
					{From: at("0:20"), To: at("1:05"), Presence: PresenceObserved}}},
			next: float64(20),
		},
		{
			name: "only stored bounds", units: []storage.EntityDef{unit(1, 30, 60), unit(2, 5, 40)},
			want: presence{FirstSeen: at("0:05"), LastSeen: at("1:00"), Presence: PresenceRecorded,
				Units: []unitPresence{{From: at("0:30"), To: at("1:00"), Presence: PresenceRecorded}, {From: at("0:05"), To: at("0:40"), Presence: PresenceRecorded}}},
			next: float64(5),
		},
		{
			name: "one unit with contradictory bounds", units: []storage.EntityDef{unit(1, 30, 60), unit(2, 4, 1)},
			want: presence{Presence: PresenceUnknown,
				Units: []unitPresence{{From: at("0:30"), To: at("1:00"), Presence: PresenceRecorded}, {Presence: PresenceUnknown}}},
		},
		{
			name: "AI had the unit throughout", units: []storage.EntityDef{unit(1, 0, 60)},
			resolution: &EventResolution{Control: storage.PlayerControl{1: {{Start: 0, End: 60}}}},
			want:       presence{Presence: PresenceUnknown, Units: []unitPresence{{Presence: PresenceUnknown}}},
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			a := newAgentHarness(t, "public")
			op := a.store(Operation{Filename: "presence", ConversionStatus: ConversionStatusCompleted})
			a.worker.manifest = &storage.Manifest{CaptureDelayMs: 1000, EndFrame: 100, Entities: test.units}
			a.worker.resolution = test.resolution
			status, env := a.call("player_timeline", "", map[string]any{"id": op.ID, "name": "ridge"})
			require.Equal(t, http.StatusOK, status, env.Error)
			assert.Equal(t, test.want, data[presence](t, env))
			if test.next == nil {
				assert.Empty(t, env.Next, "no moment to point at")
				return
			}
			require.Len(t, env.Next, 1)
			assert.Equal(t, test.next, env.Next[0].Arguments["frame"])
		})
	}
}

// A kill or hit while AI had the player's unit is not the player's, and a
// team kill is judged by the sides at the kill.
func TestAgentPlayerTimelineFollowsControlAndSides(t *testing.T) {
	m := &storage.Manifest{CaptureDelayMs: 1000, EndFrame: 30, Entities: []storage.EntityDef{
		{ID: 1, Type: "unit", Name: "Takeover", Side: "WEST", IsPlayer: true, PlayerUID: "synthetic-uid"},
		{ID: 2, Type: "unit", Name: "Victim", Side: "EAST"},
		{ID: 3, Type: "unit", Name: "Ally", Side: "WEST"},
		{ID: 4, Type: "unit", Name: "Villager", Side: "CIV"},
		{ID: 5, Type: "vehicle", Name: "Truck"},
	}, Events: []storage.Event{
		{Type: "hit", FrameNum: 2, SourceID: 1, TargetID: 2},
		{Type: "killed", FrameNum: 3, SourceID: 1, TargetID: 2},
		{Type: "killed", FrameNum: 10, SourceID: 1, TargetID: 3},
		{Type: "killed", FrameNum: 12, SourceID: 1, TargetID: 4},
		{Type: "killed", FrameNum: 14, SourceID: 1, TargetID: 5},
	}}
	a := newAgentHarness(t, "public")
	op := a.store(Operation{MissionName: "Takeover", Filename: "takeover", Date: "2026-01-01", ConversionStatus: ConversionStatusCompleted})
	a.worker.manifest = m
	a.worker.resolution = &EventResolution{
		Control: storage.PlayerControl{1: {{Start: 0, End: 5}, {Start: 6, End: 30, Player: true}}},
		Sides:   storage.EventSides{10: {1: "EAST", 3: "west"}, 12: {1: "CIV"}},
	}
	status, env := a.call("player_timeline", "", map[string]any{"id": op.ID, "uid": "synthetic-uid"})
	require.Equal(t, http.StatusOK, status, env.Error)
	totals, timeline, _ := timelineOf(t, env)
	assert.Equal(t, 2, totals["kills"], "the vehicle is not a kill")
	assert.Equal(t, 1, totals["vehicleKills"])
	assert.Zero(t, totals["hitsGiven"])
	assert.Equal(t, 1, totals["teamKills"], "a civilian killing a civilian, as in the statistics; the player was EAST when the ally died")
	require.Len(t, timeline, 3)
	assert.Equal(t, "WEST", timeline[0].OtherSide)
	assert.False(t, timeline[0].TeamKill)
	assert.True(t, timeline[1].TeamKill)
	assert.Equal(t, "vehicle_kill", timeline[2].Type)
}

func TestAgentPlayerTimeline(t *testing.T) {
	a := newAgentHarness(t, "public")
	f := a.seedArchive()
	a.worker.manifest = sampleManifest()

	status, env := a.call("player_timeline", "", map[string]any{"id": f.alpha.ID, "uid": aliceUID})
	require.Equal(t, http.StatusOK, status, env.Error)
	assert.Equal(t, `Alice in "Operation Alpha": 3 kills, 2 deaths, 2 hits given, 2 taken.`, env.Summary)
	totals, timeline, truncated := timelineOf(t, env)
	assert.Equal(t, map[string]int{"kills": 3, "deaths": 2, "teamKills": 1, "vehicleKills": 0, "hitsGiven": 2, "hitsTaken": 2, "shots": 2}, totals)
	assert.False(t, truncated)
	var kinds []string
	for _, e := range timeline {
		kinds = append(kinds, e.Type)
	}
	assert.Equal(t, []string{"connected", "hit_given", "hit_taken", "hit_taken", "hit_given", "kill", "kill", "kill", "death", "death", "disconnected"}, kinds)
	assert.Equal(t, timelineEntry{Frame: 20, TimeSeconds: 20, Time: "0:20", Type: "hit_given", Other: "Bob", OtherSide: "EAST",
		Weapon: "MX", Distance: 120.4}, timeline[1])
	assert.True(t, timeline[6].TeamKill, "Carol was on the same side")
	assert.False(t, timeline[7].TeamKill, "civilians are no team kill")
	assert.Equal(t, "Bob", timeline[8].Other)
	assert.Zero(t, timeline[8].Distance, "an infinite distance is left out")
	assert.Empty(t, timeline[9].Other, "a death by the player's own unit has no opponent")
	whole := data[map[string]any](t, env)
	assert.Equal(t, AttributionEventFrame, whole["attribution"])
	assert.Equal(t, "0:00", whole["firstSeen"])
	assert.Equal(t, "2:00", whole["lastSeen"])
	assert.Equal(t, PresenceRecorded, whole["presence"])
	assert.Len(t, whole["units"], 2)
	require.Len(t, env.Next, 1)
	assert.Equal(t, "positions_at", env.Next[0].Tool)
	assert.Equal(t, float64(5), env.Next[0].Arguments["frame"])

	// By name, any case, and limited.
	status, env = a.call("player_timeline", "", map[string]any{"id": f.alpha.ID, "name": "BOB", "limit": 2})
	require.Equal(t, http.StatusOK, status)
	totals, timeline, truncated = timelineOf(t, env)
	assert.True(t, truncated)
	assert.Len(t, timeline, 2)
	assert.Equal(t, 1, totals["kills"])
	assert.Equal(t, 1, a.worker.manifests, "the recording is read once")

	// A player without events still gets the units.
	status, env = a.call("player_timeline", "", map[string]any{"id": f.alpha.ID, "name": "carol"})
	require.Equal(t, http.StatusOK, status)
	_, timeline, _ = timelineOf(t, env)
	require.Len(t, timeline, 1)
	assert.Equal(t, "death", timeline[0].Type)

	quiet := sampleManifest()
	quiet.Events = nil
	a.h.timelines = newRecentCache[*RecordingTimeline](manifestCacheSize)
	a.worker.manifest = quiet
	status, env = a.call("player_timeline", "", map[string]any{"id": f.alpha.ID, "name": "Bob"})
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, float64(10), env.Next[0].Arguments["frame"], "without events, the first frame seen")

	for _, test := range []struct {
		args   map[string]any
		status int
		code   string
	}{
		{map[string]any{"id": f.alpha.ID}, http.StatusBadRequest, "missing_argument"},
		{map[string]any{"id": f.alpha.ID, "uid": "76561199999999999", "name": "nobody"}, http.StatusNotFound, "not_found"},
		{map[string]any{"id": f.live.ID, "name": "Bob"}, http.StatusConflict, "recording_in_progress"},
	} {
		status, env = a.call("player_timeline", "", test.args)
		assert.Equal(t, test.status, status, test.args)
		assert.Equal(t, test.code, env.Error.Code)
	}

	a.worker.manifestErr = errors.New("synthetic read failure")
	status, env = a.call("player_timeline", "", map[string]any{"id": f.ghost.ID, "name": "Bob"})
	assert.Equal(t, http.StatusUnprocessableEntity, status)
	assert.Equal(t, "unreadable_recording", env.Error.Code)
}

func TestAgentRecordingEvents(t *testing.T) {
	a := newAgentHarness(t, "public")
	f := a.seedArchive()
	a.worker.manifest = sampleManifest()
	type page struct {
		Total  int         `json:"total"`
		Events []eventItem `json:"events"`
		Types  []string    `json:"types"`
	}

	status, env := a.call("recording_events", "", map[string]any{"id": f.alpha.ID, "limit": 500})
	require.Equal(t, http.StatusOK, status, env.Error)
	all := data[page](t, env)
	assert.Equal(t, defaultEventTypes, all.Types)
	texts := map[string]string{}
	for _, e := range all.Events {
		assert.NotEqual(t, "hit", e.Type, "hits are left out by default")
		texts[e.Time] = e.Text
	}
	assert.Equal(t, 15, all.Total)
	assert.Equal(t, "Alice connected", texts["0:05"])
	assert.Equal(t, "entity 3 died", texts["0:15"])
	assert.Equal(t, "Alice killed Bob with MX (150 m)", texts["0:30"])
	assert.Equal(t, "Bob killed Alice", texts["0:40"])
	assert.Equal(t, "alice died", texts["0:45"])
	assert.Equal(t, "[side] Alice: #login "+redact.LoginMask, texts["1:00"])
	assert.NotContains(t, texts["1:00"], "hunter2", "a #login password is masked")
	assert.Equal(t, "", texts["1:01"])
	assert.Equal(t, "Mission started", texts["1:02"])
	assert.Equal(t, "Mission ended: WEST Won", texts["1:04"])
	assert.Equal(t, "ALICE disconnected", texts["1:10"])
	assert.Empty(t, env.Next)

	status, env = a.call("recording_events", "", map[string]any{"id": f.alpha.ID, "types": []string{"hit", "zeus", "captured", "contested"}})
	require.Equal(t, http.StatusOK, status)
	texts = map[string]string{}
	var details []map[string]any
	for _, e := range data[page](t, env).Events {
		texts[e.Time] += e.Text
		details = append(details, e.Details)
	}
	assert.Equal(t, "Alice hit Bob with MX (120 m)", texts["0:20"])
	assert.Equal(t, "Alice captured flagcontested sector", texts["1:03"])
	assert.Equal(t, "zeusModule: Spawn", texts["1:05"])
	assert.Equal(t, "zeusPing", texts["1:06"])
	assert.Equal(t, "Bob hit entity 3", texts["1:11"])
	assert.Equal(t, "entity 3 was hit", texts["1:12"])
	assert.Contains(t, details, map[string]any{"displayName": "Spawn"})

	status, env = a.call("recording_events", "", map[string]any{"id": f.alpha.ID, "from": 30, "to": 40, "query": "ALICE", "limit": 1})
	require.Equal(t, http.StatusOK, status)
	first := data[page](t, env)
	assert.Equal(t, 4, first.Total)
	assert.Equal(t, `1 of 4 matching events in "Operation Alpha".`, env.Summary)
	require.Len(t, env.Next, 1)
	assert.Equal(t, float64(1), env.Next[0].Arguments["offset"])
	assert.Equal(t, "ALICE", env.Next[0].Arguments["query"])
	status, env = a.call("recording_events", "", map[string]any{"id": f.alpha.ID, "from": 30, "to": 40, "query": "carol"})
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, 1, data[page](t, env).Total, "the query leaves out the other kills")
	status, env = a.call("recording_events", "", map[string]any{"id": f.alpha.ID, "offset": 99})
	require.Equal(t, http.StatusOK, status)
	assert.Empty(t, data[page](t, env).Events)

	status, _ = a.call("recording_events", "", map[string]any{"id": f.live.ID})
	assert.Equal(t, http.StatusConflict, status)
	a.h.manifests = newRecentCache[*storage.Manifest](manifestCacheSize)
	a.worker.manifestErr = errors.New("synthetic read failure")
	status, _ = a.call("recording_events", "", map[string]any{"id": f.alpha.ID})
	assert.Equal(t, http.StatusUnprocessableEntity, status)
}

func TestAgentPositionsAt(t *testing.T) {
	a := newAgentHarness(t, "public")
	f := a.seedArchive()
	a.worker.manifest = sampleManifest()
	a.worker.frames = map[uint32][]storage.FrameState{
		30: {
			{EntityID: 1, Name: "Alice", Side: "WEST", Group: "Alpha 1-1", IsPlayer: true, Alive: true, X: 1234.4, Y: 5678.6, Bearing: 90},
			{EntityID: 2, Name: "Bob", Side: "EAST", IsPlayer: true, Alive: true, Unconscious: true, X: -5, Y: 50},
			{EntityID: 3, InVehicle: true, VehicleID: 4, X: 300, Y: 300},
			{EntityID: 4, Vehicle: true, CrewIDs: []uint32{3, 77}, Alive: true, X: 300, Y: 300},
			{EntityID: 8, Alive: true},
		},
		120: {{EntityID: 5, Name: "Alice", Side: "WEST", IsPlayer: true, Alive: true}},
	}
	type positions struct {
		Frame     uint32                    `json:"frame"`
		Time      string                    `json:"time"`
		Sides     map[string]map[string]int `json:"sides"`
		Units     []positionView            `json:"units"`
		Vehicles  []positionView            `json:"vehicles"`
		Truncated bool                      `json:"truncated"`
	}

	status, env := a.call("positions_at", "", map[string]any{"id": f.alpha.ID, "time": 30})
	require.Equal(t, http.StatusOK, status, env.Error)
	all := data[positions](t, env)
	assert.Equal(t, uint32(30), all.Frame)
	assert.Equal(t, `4 units and 1 vehicles at 0:30 of "Operation Alpha".`, env.Summary)
	assert.Equal(t, map[string]map[string]int{"WEST": {"alive": 1, "dead": 1}, "EAST": {"alive": 1, "dead": 0}}, all.Sides)
	assert.Equal(t, positionView{ID: 1, Name: "Alice", Side: "WEST", Group: "Alpha 1-1", Role: "Rifleman", Player: true, Alive: true,
		X: 1234, Y: 5679, Grid: "012056", Bearing: 90}, all.Units[0])
	assert.Equal(t, "000000", all.Units[1].Grid, "negative positions clamp to the map")
	assert.Equal(t, "Hunter", all.Units[2].Vehicle)
	assert.Equal(t, "Alpha 1-2", all.Units[2].Group, "the definition fills what the state lacks")
	assert.Equal(t, "WEST", all.Units[2].Side)
	assert.Equal(t, []string{"entity 3", "unknown entity 77"}, all.Vehicles[0].Crew)
	assert.Equal(t, "car", all.Vehicles[0].Class)

	for _, test := range []struct {
		args  map[string]any
		names []string
	}{
		{map[string]any{"side": "WEST"}, []string{"Alice", ""}},
		{map[string]any{"group": "ALPHA 1-1"}, []string{"Alice"}},
		{map[string]any{"player": "bo"}, []string{"Bob"}},
		{map[string]any{"includeAI": false}, []string{"Alice", "Bob"}},
	} {
		test.args["id"], test.args["frame"] = f.alpha.ID, 30
		status, env = a.call("positions_at", "", test.args)
		require.Equal(t, http.StatusOK, status)
		var names []string
		for _, u := range data[positions](t, env).Units {
			names = append(names, u.Name)
		}
		assert.Equal(t, test.names, names, test.args)
	}

	status, env = a.call("positions_at", "", map[string]any{"id": f.alpha.ID, "frame": 30, "includeVehicles": false, "limit": 1})
	require.Equal(t, http.StatusOK, status)
	limited := data[positions](t, env)
	assert.Empty(t, limited.Vehicles)
	assert.Len(t, limited.Units, 1)
	assert.True(t, limited.Truncated)

	status, env = a.call("positions_at", "", map[string]any{"id": f.alpha.ID, "time": 5000})
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, uint32(120), data[positions](t, env).Frame, "a time past the end reads the last frame")
	assert.Equal(t, []uint32{30, 30, 30, 30, 30, 30, 120}, a.worker.frameCalls)
	// At ten frames a second this time is frame 2^32 + 4.
	a.worker.manifest.CaptureDelayMs = 100
	status, env = a.call("positions_at", "", map[string]any{"id": f.alpha.ID, "time": 429496730})
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, uint32(120), data[positions](t, env).Frame, "a frame number past 32 bits does not wrap around")
	a.worker.manifest.CaptureDelayMs = 1000

	status, env = a.call("positions_at", "", map[string]any{"id": f.alpha.ID})
	assert.Equal(t, http.StatusBadRequest, status)
	assert.Equal(t, "missing_argument", env.Error.Code)
	status, _ = a.call("positions_at", "", map[string]any{"id": f.live.ID, "time": 1})
	assert.Equal(t, http.StatusConflict, status)
	a.worker.framesErr = errors.New("synthetic chunk failure")
	status, env = a.call("positions_at", "", map[string]any{"id": f.alpha.ID, "time": 1})
	assert.Equal(t, http.StatusUnprocessableEntity, status)
	assert.Equal(t, "unreadable_recording", env.Error.Code)
	a.worker.framesErr = nil

	// The read waits for a free slot, until the caller gives up.
	for range cap(analysisSlots) {
		analysisSlots <- struct{}{}
	}
	defer func() {
		for range cap(analysisSlots) {
			<-analysisSlots
		}
	}()
	ctx, cancel := context.WithTimeout(t.Context(), 300*time.Millisecond)
	defer cancel()
	call := &agentCall{h: a.h, r: httptest.NewRequest(http.MethodGet, "/", nil), role: roleViewer,
		args: map[string]any{"id": idOf(f.alpha), "time": 1, "includeAI": true, "includeVehicles": true, "limit": 10}}
	_, err := a.h.toolPositionsAt(ctx, call)
	require.ErrorIs(t, err, context.DeadlineExceeded)
}

func TestAgentMissionHistoryMatchesWholeUnicodeNameBeforePaging(t *testing.T) {
	a := newAgentHarness(t, "public")
	store := func(name, filename, date string) Operation {
		return a.store(Operation{MissionName: name, Filename: filename, WorldName: "altis", Date: date,
			ConversionStatus: ConversionStatusCompleted})
	}
	older := store("Opération Été Σ", "older", "2026-01-01")
	newer := store("\u2003opération été σ\u00a0", "newer", "2026-01-02")
	store("opération été σ extra", "similar", "2026-01-03")
	type history struct {
		Runs []historyRun `json:"runs"`
	}
	status, env := a.call("mission_history", "", map[string]any{"missionName": "opération été ς", "analyze": false})
	require.Equal(t, http.StatusOK, status, env.Error)
	runs := data[history](t, env).Runs
	require.Len(t, runs, 2)
	assert.Equal(t, newer.ID, runs[0].ID)
	assert.Equal(t, older.ID, runs[1].ID)
	status, env = a.call("mission_history", "", map[string]any{"missionName": "OPÉRATION ÉTÉ Σ", "analyze": false, "limit": 1})
	require.Equal(t, http.StatusOK, status, env.Error)
	runs = data[history](t, env).Runs
	require.Len(t, runs, 1)
	assert.Equal(t, newer.ID, runs[0].ID)

	exact := store("Training", "exact", "2026-01-01")
	for i := range 501 {
		store("Training practice", fmt.Sprintf("practice-%d", i), "2026-02-01")
	}
	status, env = a.call("mission_history", "", map[string]any{"missionName": "training", "analyze": false, "limit": 1})
	require.Equal(t, http.StatusOK, status, env.Error)
	runs = data[history](t, env).Runs
	require.Len(t, runs, 1)
	assert.Equal(t, exact.ID, runs[0].ID)

	blank := store(" ", "blank", "2026-01-01")
	status, env = a.call("mission_history", "", map[string]any{"missionName": " ", "analyze": false})
	require.Equal(t, http.StatusOK, status, env.Error)
	runs = data[history](t, env).Runs
	require.Len(t, runs, 1)
	assert.Equal(t, blank.ID, runs[0].ID)
}

func TestAgentMissionHistory(t *testing.T) {
	a := newAgentHarness(t, "public")
	store := func(name, date string, players, kills int, status string) Operation {
		return a.store(Operation{MissionName: name, Filename: "run-" + date + "-" + name, WorldName: "altis", Date: date,
			MissionDuration: 3000, PlayerCount: players, KillCount: kills, ConversionStatus: status})
	}
	oldest := store("Operation Example", "2026-01-01", 10, 20, ConversionStatusCompleted)
	store("operation example ", "2026-02-01", 14, 10, ConversionStatusCompleted)
	newest := store("Operation Example", "2026-03-01", 18, 0, ConversionStatusCompleted)
	store("Operation Example", "2026-03-02", 2, 0, ConversionStatusStreaming)
	store("Operation Example 2", "2026-03-03", 30, 0, ConversionStatusCompleted)

	// Runs that cannot be read keep their stored totals.
	a.worker.analyzeErr = errors.New("synthetic read failure")
	status, env := a.call("mission_history", "", map[string]any{"missionName": "operation example"})
	require.Equal(t, http.StatusOK, status, env.Error)
	type history struct {
		Runs    []historyRun   `json:"runs"`
		Summary map[string]any `json:"summary"`
	}
	failed := data[history](t, env)
	require.Len(t, failed.Runs, 4)
	assert.Equal(t, "the recording could not be read", failed.Runs[1].AnalysisError)
	assert.Empty(t, failed.Runs[0].AnalysisError, "a run still being recorded is not read")
	assert.NotContains(t, failed.Summary, "outcomes")

	a.worker.analyzeErr = nil
	a.worker.analysis = sampleAnalysis()
	status, env = a.call("mission_history", "", map[string]any{"missionName": "Operation Example", "limit": 3})
	require.Equal(t, http.StatusOK, status)
	assert.Equal(t, `3 runs of "Operation Example" compared.`, env.Summary)
	got := data[history](t, env)
	require.Len(t, got.Runs, 3)
	assert.Equal(t, newest.ID, got.Runs[1].ID)
	assert.Equal(t, "WEST Won", got.Runs[1].Outcome)
	assert.Equal(t, float64(3725), got.Runs[1].DurationSeconds)
	assert.Equal(t, map[string]any{
		"runs": float64(3), "minPlayers": float64(2), "maxPlayers": float64(18), "averagePlayers": 11.3,
		"averageDurationSeconds": float64(3483), "playersOldestFirst": []any{float64(14), float64(18), float64(2)},
		"outcomes": []any{map[string]any{"outcome": "WEST Won", "runs": float64(2)}}, "friendlyFireRate": 0.333,
		"attribution": AttributionEventFrame, "averageServerFps": float64(0),
	}, got.Summary)

	status, env = a.call("mission_history", "", map[string]any{"missionName": "Operation Example", "analyze": false})
	require.Equal(t, http.StatusOK, status)
	plain := data[history](t, env)
	assert.Empty(t, plain.Runs[1].Outcome)
	assert.Equal(t, oldest.ID, plain.Runs[3].ID)

	status, env = a.call("mission_history", "", map[string]any{"missionName": "Operation"})
	assert.Equal(t, http.StatusNotFound, status, "the name is matched whole")
	assert.Equal(t, "not_found", env.Error.Code)

	breakQueries(t, a.repo, `CREATE TEMP VIEW operations AS SELECT 1 AS x`)
	status, _ = a.call("mission_history", "", map[string]any{"missionName": "Operation Example"})
	assert.Equal(t, http.StatusInternalServerError, status)
}

func TestRunAnalysisAndSummary(t *testing.T) {
	worker := &fakeRecordingWorker{analysis: &RecordingAnalysis{DurationSeconds: 60, Combat: AnalysisCombat{SameSideKills: 1}}}
	repo := newTestRepo(t)
	stored := Operation{Filename: "run-1", Date: "2026-01-01", ConversionStatus: ConversionStatusCompleted}
	require.NoError(t, repo.Store(t.Context(), &stored))
	h := &Handler{analyses: newAnalysisCache(), recordingWorker: worker, repoOperation: repo}
	var run historyRun
	h.addRunAnalysis(t.Context(), stored, &run)
	assert.Equal(t, "no recorded ending", run.Outcome)
	assert.Nil(t, run.ServerFPS)
	require.NotNil(t, run.SameSideKills)

	fps := 40.0
	summary := summarizeRuns([]historyRun{
		{Players: 5, DurationSeconds: 100, ServerFPS: &fps, Outcome: "b", SameSideKills: run.SameSideKills},
		{Players: 3, DurationSeconds: 50, Outcome: "a", SameSideKills: run.SameSideKills},
	})
	assert.Equal(t, 40.0, summary["averageServerFps"])
	assert.NotContains(t, summary, "friendlyFireRate", "no kills, no rate")
	assert.Equal(t, []map[string]any{{"outcome": "a", "runs": 1}, {"outcome": "b", "runs": 1}}, summary["outcomes"])
	assert.Equal(t, []map[string]any{{"outcome": "won", "runs": 2}, {"outcome": "lost", "runs": 1}},
		rankOutcomes(map[string]int{"lost": 1, "won": 2}), "the most frequent first")

	assert.Equal(t, "1:01:01", formatClock(3661))
	assert.Equal(t, "0:59", formatClock(59.4))
	assert.Equal(t, "unknown entity 9", entityName(map[uint32]storage.EntityDef{}, 9))
	assert.Equal(t, "", firstNonEmpty("", ""))
	assert.Equal(t, 3, larger(3, 2))
}
