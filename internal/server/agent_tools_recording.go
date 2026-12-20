package server

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"

	"github.com/OCAP2/web/internal/redact"
	"github.com/OCAP2/web/internal/storage"
)

// Tools that read inside one recording, or across the runs of one mission:
// a player's timeline, the event log, where everyone was at a moment, and a
// mission's history.

const (
	defaultTimelineItems = 200
	maxTimelineItems     = 1000
	defaultEventItems    = 100
	maxEventItems        = 500
	defaultPositions     = 200
	maxPositions         = 1000
	defaultHistoryRuns   = 10
	maxHistoryRuns       = 25
)

// eventTypeFilters are the event kinds recording_events selects; zeus stands
// for every Zeus event.
var eventTypeFilters = []string{"chat", "generalEvent", "endMission", "captured", "contested", "killed", "hit", "connected", "disconnected", "zeus"}

// defaultEventTypes leaves out hits and Zeus events, which outnumber the rest.
var defaultEventTypes = []string{"chat", "generalEvent", "endMission", "captured", "contested", "killed", "connected", "disconnected"}

var sideEnum = []string{"WEST", "EAST", "GUER", "CIV"}

func (h *Handler) recordingDataTools() []*agentTool {
	return []*agentTool{
		{
			Name: "player_timeline", Title: "Player timeline", Access: roleViewer, Expensive: true,
			Description: "What happened to one player in a recording, in order: kills, deaths, hits given and taken, connects and disconnects, with times, opponents and weapons, plus totals and the units they played.",
			Params: []agentParam{
				recordingIDParam,
				{Name: "uid", Type: paramString, Description: "The player's Steam UID, used when supplied"},
				{Name: "name", Type: paramString, Description: "The player's in-game name, any case. Use uid when players share a name"},
				{Name: "limit", Type: paramInteger, Minimum: intPtr(1), Maximum: intPtr(maxTimelineItems), Default: defaultTimelineItems, Description: "Timeline entries to return"},
			},
			Example: map[string]any{"id": "42", "name": "Viper"},
			Run:     h.toolPlayerTimeline,
		},
		{
			Name: "recording_events", Title: "Recording events", Access: roleViewer, Expensive: true,
			Description: "The event log of a recording: chat, mission messages, sector captures, kills, hits, connections and Zeus actions, filtered by type, time and text. Times are seconds from the start.",
			Params: []agentParam{
				recordingIDParam,
				{Name: "types", Type: paramArray, Enum: eventTypeFilters, Description: "Event types; omitted selects all but hit and zeus"},
				{Name: "from", Type: paramInteger, Minimum: intPtr(0), Description: "Only events at or after this many seconds"},
				{Name: "to", Type: paramInteger, Minimum: intPtr(0), Description: "Only events at or before this many seconds"},
				{Name: "query", Type: paramString, Description: "Only events whose text contains this, any case"},
				{Name: "limit", Type: paramInteger, Minimum: intPtr(1), Maximum: intPtr(maxEventItems), Default: defaultEventItems, Description: "Events to return"},
				{Name: "offset", Type: paramInteger, Minimum: intPtr(0), Default: 0, Description: "Matching events to skip"},
			},
			Example: map[string]any{"id": "42", "types": []string{"chat"}},
			Run:     h.toolRecordingEvents,
		},
		{
			Name: "positions_at", Title: "Positions at a moment", Access: roleViewer, Expensive: true,
			Description: "Where every unit and vehicle was at one moment of a recording, with map grid references, life state, vehicle and crew. Filter by side, group or player name.",
			Params: []agentParam{
				recordingIDParam,
				{Name: "time", Type: paramInteger, Minimum: intPtr(0), Description: "Seconds from the start; or give frame"},
				{Name: "frame", Type: paramInteger, Minimum: intPtr(0), Description: "Frame number; or give time"},
				{Name: "side", Type: paramString, Enum: sideEnum, Description: "Only units of this side"},
				{Name: "group", Type: paramString, Description: "Only units whose group name contains this, any case"},
				{Name: "player", Type: paramString, Description: "Only units whose name contains this, any case"},
				{Name: "includeAI", Type: paramBoolean, Default: true, Description: "Include units no player controlled"},
				{Name: "includeVehicles", Type: paramBoolean, Default: true, Description: "Include vehicles"},
				{Name: "limit", Type: paramInteger, Minimum: intPtr(1), Maximum: intPtr(maxPositions), Default: defaultPositions, Description: "Units to return"},
			},
			Example: map[string]any{"id": "42", "time": 840, "side": "WEST"},
			Run:     h.toolPositionsAt,
		},
		{
			Name: "mission_history", Title: "Mission history", Access: roleViewer, Expensive: true,
			Description: "Every recorded run of one mission, newest first, and how they compare: attendance, duration, outcome, server FPS and friendly fire, with the attendance trend.",
			Params: []agentParam{
				{Name: "missionName", Type: paramString, Required: true, Description: "The mission name, matched whole in any case"},
				{Name: "limit", Type: paramInteger, Minimum: intPtr(1), Maximum: intPtr(maxHistoryRuns), Default: defaultHistoryRuns, Description: "Runs to compare, newest first"},
				{Name: "analyze", Type: paramBoolean, Default: true, Description: "Read each run for outcome, FPS and friendly fire; false uses the stored totals only"},
			},
			Example: map[string]any{"missionName": "Operation Example"},
			Run:     h.toolMissionHistory,
		},
	}
}

// formatClock is seconds as m:ss or h:mm:ss.
func formatClock(seconds float64) string {
	total := int(math.Round(seconds))
	if total >= 3600 {
		return fmt.Sprintf("%d:%02d:%02d", total/3600, total%3600/60, total%60)
	}
	return fmt.Sprintf("%d:%02d", total/60, total%60)
}

func normSide(side string) string { return strings.ToUpper(strings.TrimSpace(side)) }

// manifestSeconds converts frames of m to seconds.
func manifestSeconds(m *storage.Manifest) func(uint32) float64 {
	delay := float64(m.CaptureDelayMs) / 1000
	return func(frame uint32) float64 { return math.Round(float64(frame)*delay*10) / 10 }
}

// entityLabels names every entity of m, an unnamed one by its id.
func entityLabels(m *storage.Manifest) map[uint32]storage.EntityDef {
	byID := make(map[uint32]storage.EntityDef, len(m.Entities))
	for _, e := range m.Entities {
		if _, dup := byID[e.ID]; !dup {
			byID[e.ID] = e
		}
	}
	return byID
}

func entityName(byID map[uint32]storage.EntityDef, id uint32) string {
	e, ok := byID[id]
	switch {
	case !ok:
		return fmt.Sprintf("unknown entity %d", id)
	case strings.TrimSpace(e.Name) != "":
		return strings.TrimSpace(e.Name)
	default:
		return fmt.Sprintf("entity %d", id)
	}
}

// timelineEntry is one moment of a player's timeline.
type timelineEntry struct {
	Frame       uint32  `json:"frame"`
	TimeSeconds float64 `json:"timeSeconds"`
	Time        string  `json:"time"`
	Type        string  `json:"type"`
	Other       string  `json:"other,omitempty"`
	OtherSide   string  `json:"otherSide,omitempty"`
	Weapon      string  `json:"weapon,omitempty"`
	Distance    float64 `json:"distance,omitempty"`
	TeamKill    bool    `json:"teamKill,omitempty"`
}

func (h *Handler) toolPlayerTimeline(ctx context.Context, call *agentCall) (*agentResult, error) {
	uid, name := call.str("uid"), call.str("name")
	if uid == "" && name == "" {
		return nil, agentErrorf(http.StatusBadRequest, "missing_argument", "pass uid or name", "player_timeline needs the player's uid or name")
	}
	op, err := h.readableRecording(ctx, call.str("id"))
	if err != nil {
		return nil, err
	}
	recording, err := h.recordingTimeline(ctx, *op)
	if err != nil {
		return nil, readFailure(op, err)
	}
	m := recording.Manifest
	identities := ResolveRecordingPlayerIdentities(m)
	key, err := timelinePlayerKey(m, identities, uid, name)
	if err != nil {
		return nil, err
	}
	var units []storage.EntityDef
	for _, e := range m.Entities {
		if e.Type == "unit" && e.IsPlayer && NameKey(e.Name) != "" && identities.Key(e.Name, e.PlayerUID) == key {
			units = append(units, e)
		}
	}
	if len(units) == 0 {
		return nil, agentErrorf(http.StatusNotFound, "not_found", "analyze_recording with sections=[\"roster\"] lists the players",
			"no player unit matches in %q", op.MissionName)
	}
	// Kills and team kills are told as the statistics tell them: by the
	// unit's control and the sides at the event. Without those samples the
	// spawn definitions are used, and the answer says it is an estimate.
	attribution, res := AttributionEventFrame, recording.Resolution
	if res == nil {
		attribution, res = AttributionEstimate, &EventResolution{}
	}
	byID := entityLabels(m)
	seconds := manifestSeconds(m)
	playerName := units[0].Name
	var timeline []timelineEntry
	totals := map[string]int{"kills": 0, "deaths": 0, "teamKills": 0, "vehicleKills": 0, "hitsGiven": 0, "hitsTaken": 0, "shots": 0}
	mine := map[uint32]storage.EntityDef{}
	for _, u := range units {
		mine[u.ID] = u
		for _, fired := range u.FramesFired {
			if !res.ControlledByAI(u.ID, fired.FrameNum) {
				totals["shots"]++
			}
		}
	}
	// other is the opponent's entity id; noOther marks an entry without one.
	const noOther = math.MaxUint32
	entry := func(e storage.Event, kind string, other uint32) timelineEntry {
		t := timelineEntry{Frame: e.FrameNum, TimeSeconds: seconds(e.FrameNum), Type: kind, Weapon: e.Weapon}
		t.Time = formatClock(t.TimeSeconds)
		if def, known := byID[other]; known && other != noOther {
			t.Other, t.OtherSide = entityName(byID, other), res.SideAt(other, e.FrameNum, normSide(def.Side))
		}
		if e.Distance > 0 && !math.IsInf(float64(e.Distance), 0) {
			t.Distance = math.Round(float64(e.Distance)*10) / 10
		}
		return t
	}
	for _, e := range m.Events {
		source, isSource := mine[e.SourceID]
		_, isTarget := mine[e.TargetID]
		selfEntity := e.SourceID == e.TargetID
		// What the unit did while AI controlled it is not the player's.
		acted := isSource && !res.ControlledByAI(e.SourceID, e.ActorFrame())
		switch e.Type {
		case "projectile":
			if acted && !e.ProjectileHasFireLine {
				totals["shots"]++
			}
		case "killed":
			if isTarget {
				totals["deaths"]++
				killer := e.SourceID
				if selfEntity {
					killer = noOther // exact entity self-kill: a suicide or an accident
				}
				timeline = append(timeline, entry(e, "death", killer))
			}
			if acted && !selfEntity {
				// As the statistics count them: a vehicle destroyed is a
				// vehicle kill; a unit of the player's side at the kill,
				// civilians included, a team kill.
				target, known := byID[e.TargetID]
				if known && target.Type != "unit" {
					totals["vehicleKills"]++
					timeline = append(timeline, entry(e, "vehicle_kill", e.TargetID))
					continue
				}
				t := entry(e, "kill", e.TargetID)
				if known {
					t.TeamKill = t.OtherSide != "" && t.OtherSide == res.SideAt(e.SourceID, e.FrameNum, normSide(source.Side))
					totals["kills"]++
				}
				if t.TeamKill {
					totals["teamKills"]++
				}
				timeline = append(timeline, t)
			}
		case "hit":
			if isTarget && !selfEntity {
				totals["hitsTaken"]++
				timeline = append(timeline, entry(e, "hit_taken", e.SourceID))
			}
			if acted && !selfEntity {
				totals["hitsGiven"]++
				timeline = append(timeline, entry(e, "hit_given", e.TargetID))
			}
		case "connected", "disconnected":
			if identities.Key(e.Message, e.PlayerUID) == key {
				timeline = append(timeline, entry(e, e.Type, noOther))
			}
		}
	}
	slices.SortStableFunc(timeline, func(a, b timelineEntry) int { return cmp.Compare(a.Frame, b.Frame) })
	limit := call.integer("limit")
	truncated := len(timeline) > limit
	timeline = timeline[:min(len(timeline), limit)]
	// clock is null for a frame that is not known.
	clock := func(frame *uint32) any {
		if frame == nil {
			return nil
		}
		return formatClock(seconds(*frame))
	}
	unitViews := make([]map[string]any, len(units))
	for i, u := range units {
		presence := res.Presence(u)
		from, to := presence.Frames()
		unitViews[i] = map[string]any{"id": u.ID, "name": u.Name, "side": normSide(u.Side), "group": u.Group, "role": u.Role,
			"from": clock(from), "to": clock(to), "presence": presence.Source}
	}
	presence := playerPresence(res, units)
	firstSeen, lastSeen := presence.Frames()
	var next []agentNext
	if moment := firstMoment(timeline, firstSeen); moment != nil {
		next = []agentNext{{Tool: "positions_at", Arguments: map[string]any{"id": strconv.FormatInt(op.ID, 10), "player": playerName, "frame": *moment},
			Reason: "where the player was at the first event, or when first seen"}}
	}
	return &agentResult{
		Summary: fmt.Sprintf("%s in %q: %d kills, %d deaths, %d hits given, %d taken.", playerName, op.MissionName,
			totals["kills"], totals["deaths"], totals["hitsGiven"], totals["hitsTaken"]),
		Data: map[string]any{
			"recording": h.recordingView(call.r, *op), "player": map[string]any{"name": playerName, "uid": identities.UID(playerName, units[0].PlayerUID)},
			"totals": totals, "attribution": attribution, "units": unitViews,
			"firstSeen": clock(firstSeen), "lastSeen": clock(lastSeen), "presence": presence.Source,
			"timeline": nonNil(timeline), "truncated": truncated,
		},
		Next: next,
	}, nil
}

// playerPresence joins when a player was seen in each of their units. The
// units they were seen in tell it. Without any, the stored bounds do, if
// those of every unit can be used.
func playerPresence(res *EventResolution, units []storage.EntityDef) PlayerPresence {
	bySource := map[string]storage.FrameSpan{}
	for _, u := range units {
		p := res.Presence(u)
		span, known := bySource[p.Source]
		if !known {
			span = p.FrameSpan
		}
		bySource[p.Source] = storage.FrameSpan{First: min(span.First, p.First), Last: larger(span.Last, p.Last)}
	}
	source := PresenceRecorded
	if _, seen := bySource[PresenceObserved]; seen {
		source = PresenceObserved
	} else if _, unknown := bySource[PresenceUnknown]; unknown {
		source = PresenceUnknown
	}
	return PlayerPresence{FrameSpan: bySource[source], Source: source}
}

func timelinePlayerKey(m *storage.Manifest, identities RecordingPlayerIdentities, uid, name string) (string, error) {
	if uid != "" {
		return PlayerKey(uid, ""), nil
	}
	var key string
	name = NameKey(name)
	for _, e := range m.Entities {
		if e.Type != "unit" || !e.IsPlayer || NameKey(e.Name) != name {
			continue
		}
		match := identities.Key(e.Name, e.PlayerUID)
		if key != "" && key != match {
			return "", agentErrorf(http.StatusBadRequest, "ambiguous_player", "pass the player's uid", "multiple players use that name")
		}
		key = match
	}
	return key, nil
}

// firstMoment is the frame of the first entry, or firstSeen without one.
func firstMoment(timeline []timelineEntry, firstSeen *uint32) *uint32 {
	if len(timeline) > 0 {
		return &timeline[0].Frame
	}
	return firstSeen
}

func nonNil[T any](items []T) []T {
	if items == nil {
		return []T{}
	}
	return items
}

// eventItem is one entry of the event log.
type eventItem struct {
	Frame       uint32         `json:"frame"`
	TimeSeconds float64        `json:"timeSeconds"`
	Time        string         `json:"time"`
	Type        string         `json:"type"`
	Text        string         `json:"text"`
	Details     map[string]any `json:"details,omitempty"`
}

func (h *Handler) toolRecordingEvents(ctx context.Context, call *agentCall) (*agentResult, error) {
	op, err := h.readableRecording(ctx, call.str("id"))
	if err != nil {
		return nil, err
	}
	m, err := h.recordingManifest(ctx, *op)
	if err != nil {
		return nil, readFailure(op, err)
	}
	types := call.strs("types")
	if len(types) == 0 {
		types = defaultEventTypes
	}
	byID := entityLabels(m)
	seconds := manifestSeconds(m)
	query := strings.ToLower(call.str("query"))
	from, to := float64(call.integer("from")), math.Inf(1)
	if call.has("to") {
		to = float64(call.integer("to"))
	}
	var matched []eventItem
	for _, e := range m.Events {
		kind := e.Type
		if strings.HasPrefix(kind, "zeus") {
			kind = "zeus"
		}
		if !slices.Contains(types, kind) {
			continue
		}
		at := seconds(e.FrameNum)
		if at < from || at > to {
			continue
		}
		item := describeEvent(e, byID)
		if query != "" && !strings.Contains(strings.ToLower(item.Text), query) {
			continue
		}
		item.Frame, item.TimeSeconds, item.Time = e.FrameNum, at, formatClock(at)
		matched = append(matched, item)
	}
	offset, limit := call.integer("offset"), call.integer("limit")
	page := matched[min(offset, len(matched)):min(offset+limit, len(matched))]
	result := &agentResult{
		Summary: fmt.Sprintf("%d of %d matching events in %q.", len(page), len(matched), op.MissionName),
		Data:    map[string]any{"recording": h.recordingView(call.r, *op), "types": types, "total": len(matched), "events": nonNil(page)},
	}
	if offset+limit < len(matched) {
		next := maps.Clone(call.args)
		// The page continues this recording, also when it was asked for by a
		// filename another one may take.
		next["id"] = strconv.FormatInt(op.ID, 10)
		next["offset"] = offset + limit
		result.Next = []agentNext{{Tool: "recording_events", Arguments: next, Reason: "the next page"}}
	}
	return result, nil
}

// describeEvent renders an event as a line of text and its details.
func describeEvent(e storage.Event, byID map[uint32]storage.EntityDef) eventItem {
	item := eventItem{Type: e.Type}
	switch e.Type {
	case "chat":
		var chat storage.ChatPayload
		_ = json.Unmarshal([]byte(e.Message), &chat) // a message that is no payload stays empty
		chat.Message = redact.LoginCommand(chat.Message)
		item.Text = chat.Message
		if chat.FromName != "" {
			item.Text = chat.FromName + ": " + item.Text
		}
		if chat.Channel != "" {
			item.Text = "[" + chat.Channel + "] " + item.Text
		}
		item.Details = map[string]any{"from": chat.FromName, "channel": chat.Channel, "message": chat.Message}
	case "killed", "hit":
		killer, victim := entityName(byID, e.SourceID), entityName(byID, e.TargetID)
		if _, known := byID[e.SourceID]; !known || e.SourceID == e.TargetID {
			killer = ""
		}
		switch {
		case killer == "" && e.Type == "killed":
			item.Text = victim + " died"
		case killer == "":
			item.Text = victim + " was hit"
		default:
			item.Text = killer + " " + e.Type + " " + victim
		}
		if e.Weapon != "" {
			item.Text += " with " + e.Weapon
		}
		details := map[string]any{"source": killer, "target": victim, "weapon": e.Weapon}
		if e.Distance > 0 && !math.IsInf(float64(e.Distance), 0) {
			distance := math.Round(float64(e.Distance))
			item.Text += fmt.Sprintf(" (%.0f m)", distance)
			details["distance"] = distance
		}
		item.Details = details
	case "connected", "disconnected":
		item.Text = e.Message + " " + e.Type
		item.Details = map[string]any{"name": e.Message, "uid": e.PlayerUID}
	case "captured", "contested":
		item.Text = strings.TrimSpace(e.UnitName + " " + e.Type + " " + e.ObjectType)
		item.Details = map[string]any{"unit": e.UnitName, "object": e.ObjectType, "side": e.Side, "x": e.PosX, "y": e.PosY}
	case "endMission":
		item.Text = strings.TrimSpace("Mission ended: " + strings.TrimSpace(e.Side+" "+e.Message))
		item.Details = map[string]any{"side": e.Side, "message": e.Message}
	case "generalEvent":
		item.Text = e.Message
	default:
		// Zeus events keep their structured payload.
		var payload map[string]any
		if json.Unmarshal([]byte(e.Message), &payload) == nil {
			item.Details = payload
		}
		item.Text = e.Type
		if name, _ := payload["displayName"].(string); name != "" {
			item.Text += ": " + name
		}
	}
	return item
}

// positionView is a unit or vehicle in positions_at.
type positionView struct {
	ID          uint32   `json:"id"`
	Name        string   `json:"name"`
	Class       string   `json:"class,omitempty"`
	Side        string   `json:"side,omitempty"`
	Group       string   `json:"group,omitempty"`
	Role        string   `json:"role,omitempty"`
	Player      bool     `json:"player,omitempty"`
	Alive       bool     `json:"alive"`
	Unconscious bool     `json:"unconscious,omitempty"`
	X           float64  `json:"x"`
	Y           float64  `json:"y"`
	Grid        string   `json:"grid"`
	Bearing     uint32   `json:"bearing"`
	Vehicle     string   `json:"vehicle,omitempty"`
	Crew        []string `json:"crew,omitempty"`
}

// gridRef is a six-figure map grid reference: 100 m squares from the map's
// south-west corner.
func gridRef(x, y float64) string {
	return fmt.Sprintf("%03d%03d", int(larger(x, 0)/100), int(larger(y, 0)/100))
}

func (h *Handler) toolPositionsAt(ctx context.Context, call *agentCall) (*agentResult, error) {
	if !call.has("time") && !call.has("frame") {
		return nil, agentErrorf(http.StatusBadRequest, "missing_argument", "pass time in seconds or frame", "positions_at needs a time or a frame")
	}
	op, err := h.readableRecording(ctx, call.str("id"))
	if err != nil {
		return nil, err
	}
	recorded, err := h.recordingFrame(ctx, *op, func(m *storage.Manifest) uint32 {
		frame := float64(call.integer("frame"))
		if !call.has("frame") && m.CaptureDelayMs > 0 {
			frame = math.Round(float64(call.integer("time")) * 1000 / float64(m.CaptureDelayMs))
		}
		return uint32(min(frame, float64(m.EndFrame)))
	})
	if err != nil {
		return nil, readFailure(op, err)
	}
	m, frame := recorded.Manifest, recorded.Frame
	byID := entityLabels(m)
	names := func(ids []uint32) []string {
		var out []string
		for _, id := range ids {
			out = append(out, entityName(byID, id))
		}
		return out
	}
	side, group, player := call.str("side"), strings.ToLower(call.str("group")), strings.ToLower(call.str("player"))
	units, vehicles := []positionView{}, []positionView{}
	sides := map[string]map[string]int{}
	for _, s := range recorded.States {
		def := byID[s.EntityID]
		view := positionView{ID: s.EntityID, Name: firstNonEmpty(s.Name, def.Name), Side: normSide(firstNonEmpty(s.Side, def.Side)),
			Alive: s.Alive, Unconscious: s.Unconscious, X: math.Round(s.X), Y: math.Round(s.Y), Grid: gridRef(s.X, s.Y), Bearing: s.Bearing}
		if s.Vehicle {
			if !call.boolean("includeVehicles") {
				continue
			}
			view.Class, view.Crew = def.VehicleClass, names(s.CrewIDs)
			vehicles = append(vehicles, view)
			continue
		}
		isPlayer := s.IsPlayer
		if !s.HasPlayerFlag {
			isPlayer = def.IsPlayer
		}
		view.Group, view.Role, view.Player = firstNonEmpty(s.Group, def.Group), firstNonEmpty(s.Role, def.Role), isPlayer
		// In recordings without vehicle ids, 1 only marks a mounted unit, so it
		// is taken for a vehicle's id when the recording has that vehicle.
		if s.InVehicle && (s.VehicleID > 1 || byID[s.VehicleID].Type == "vehicle") {
			view.Vehicle = entityName(byID, s.VehicleID)
		}
		if view.Side != "" {
			if sides[view.Side] == nil {
				sides[view.Side] = map[string]int{"alive": 0, "dead": 0}
			}
			if s.Alive {
				sides[view.Side]["alive"]++
			} else {
				sides[view.Side]["dead"]++
			}
		}
		if (side != "" && view.Side != side) || (group != "" && !strings.Contains(strings.ToLower(view.Group), group)) ||
			(player != "" && !strings.Contains(strings.ToLower(view.Name), player)) || (!call.boolean("includeAI") && !view.Player) {
			continue
		}
		units = append(units, view)
	}
	limit := call.integer("limit")
	truncated := len(units) > limit
	units = units[:min(len(units), limit)]
	at := manifestSeconds(m)(frame)
	return &agentResult{
		Summary: fmt.Sprintf("%d units and %d vehicles at %s of %q.", len(units), len(vehicles), formatClock(at), op.MissionName),
		Data: map[string]any{
			"recording": h.recordingView(call.r, *op), "frame": frame, "timeSeconds": at, "time": formatClock(at),
			"sides": sides, "units": units, "vehicles": vehicles, "truncated": truncated,
			"note": "x and y are meters from the map's south-west corner; grid is the six-figure reference",
		},
	}, nil
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}

// historyRun is one run of a mission in mission_history.
type historyRun struct {
	ID              int64          `json:"id"`
	Date            string         `json:"date"`
	Tag             string         `json:"tag,omitempty"`
	WorldName       string         `json:"worldName"`
	DurationSeconds float64        `json:"durationSeconds"`
	Players         int            `json:"players"`
	Kills           int            `json:"kills"`
	PlayerKills     int            `json:"playerKills"`
	KillsByPlayers  *int           `json:"killsByPlayers,omitempty"`
	Outcome         string         `json:"outcome,omitempty"`
	ServerFPS       *float64       `json:"serverFps,omitempty"`
	SameSideKills   *int           `json:"sameSideKills,omitempty"`
	PlayerDeaths    *int           `json:"playerDeaths,omitempty"`
	Disconnects     *int           `json:"disconnects,omitempty"`
	Attribution     string         `json:"attribution,omitempty"`
	AnalysisError   string         `json:"analysisError,omitempty"`
	Links           recordingLinks `json:"links"`
	analyzedKills   int
}

func (h *Handler) toolMissionHistory(ctx context.Context, call *agentCall) (*agentResult, error) {
	name := call.str("missionName")
	candidates, err := h.repoOperation.Select(ctx, Filter{nameExact: &name, Sort: "date", Dir: "desc", Limit: call.integer("limit")})
	if err != nil {
		return nil, err
	}
	var runs []historyRun
	for _, op := range candidates {
		view := h.recordingView(call.r, op)
		run := historyRun{ID: op.ID, Date: op.Date, Tag: op.Tag, WorldName: op.WorldName, DurationSeconds: op.MissionDuration,
			Players: op.PlayerCount, Kills: op.KillCount, PlayerKills: op.PlayerKillCount, Links: view.Links}
		if call.boolean("analyze") && h.recordingWorker != nil && op.ConversionStatus != ConversionStatusStreaming {
			h.addRunAnalysis(ctx, op, &run)
		}
		runs = append(runs, run)
	}
	if len(runs) == 0 {
		return nil, agentErrorf(http.StatusNotFound, "not_found", "search_recordings with name finds missions by part of their name",
			"no recording of a mission named %q", name)
	}
	return &agentResult{
		Summary: fmt.Sprintf("%d runs of %q compared.", len(runs), name),
		Data:    map[string]any{"missionName": name, "runs": runs, "summary": summarizeRuns(runs)},
	}, nil
}

// addRunAnalysis adds what a run's analysis tells about it. A run that
// cannot be read keeps its stored totals.
func (h *Handler) addRunAnalysis(ctx context.Context, op Operation, run *historyRun) {
	analysis, err := h.analyzeRecording(ctx, op)
	if err != nil {
		run.AnalysisError = "the recording could not be read"
		return
	}
	run.DurationSeconds = analysis.DurationSeconds
	run.Kills = analysis.Combat.Kills
	// Stored playerKills includes vehicle targets and units under AI control.
	run.KillsByPlayers = &analysis.Combat.KillsByPlayers
	run.analyzedKills = analysis.Combat.Kills
	run.Attribution = analysis.Combat.Attribution
	run.Outcome = "no recorded ending"
	if end := analysis.EndMission; end != nil {
		run.Outcome = strings.TrimSpace(end.Side + " " + end.Message)
	}
	if analysis.ServerFPS != nil {
		run.ServerFPS = &analysis.ServerFPS.Average
	}
	run.SameSideKills = &analysis.Combat.SameSideKills
	run.PlayerDeaths = &analysis.Combat.PlayerDeaths
	run.Disconnects = &analysis.Connections.Disconnects
}

// summarizeRuns compares the runs of a mission.
func summarizeRuns(runs []historyRun) map[string]any {
	players, outcomes := []int{}, map[string]int{}
	var duration, fps, kills, sameSide float64
	minPlayers, maxPlayers, fpsRuns, analyzed, estimates := runs[0].Players, runs[0].Players, 0, 0, 0
	for i := len(runs) - 1; i >= 0; i-- {
		run := runs[i]
		players = append(players, run.Players)
		minPlayers, maxPlayers = min(minPlayers, run.Players), larger(maxPlayers, run.Players)
		duration += run.DurationSeconds
		if run.ServerFPS != nil {
			fps += *run.ServerFPS
			fpsRuns++
		}
		if run.SameSideKills != nil {
			analyzed++
			sameSide += float64(*run.SameSideKills)
			kills += float64(run.analyzedKills)
			if run.Attribution == AttributionEstimate {
				estimates++
			}
			outcomes[run.Outcome]++
		}
	}
	summary := map[string]any{
		"runs": len(runs), "minPlayers": minPlayers, "maxPlayers": maxPlayers,
		"averagePlayers":         math.Round(float64(sum(players))/float64(len(runs))*10) / 10,
		"averageDurationSeconds": math.Round(duration / float64(len(runs))),
		"playersOldestFirst":     players,
	}
	if analyzed > 0 {
		summary["outcomes"] = rankOutcomes(outcomes)
		if estimates > 0 {
			summary["attribution"] = AttributionEstimate
		} else {
			summary["attribution"] = AttributionEventFrame
		}
		if kills > 0 {
			summary["friendlyFireRate"] = math.Round(sameSide/kills*1000) / 1000
		}
	}
	if fpsRuns > 0 {
		summary["averageServerFps"] = math.Round(fps/float64(fpsRuns)*10) / 10
	}
	return summary
}

func sum(values []int) int {
	total := 0
	for _, v := range values {
		total += v
	}
	return total
}

func rankOutcomes(outcomes map[string]int) []map[string]any {
	names := make([]string, 0, len(outcomes))
	for name := range outcomes {
		names = append(names, name)
	}
	slices.SortFunc(names, func(a, b string) int {
		if outcomes[a] != outcomes[b] {
			return outcomes[b] - outcomes[a]
		}
		return strings.Compare(a, b)
	})
	out := make([]map[string]any, len(names))
	for i, name := range names {
		out[i] = map[string]any{"outcome": name, "runs": outcomes[name]}
	}
	return out
}

// larger is the builtin max, which this package's marker code shadows.
func larger[T cmp.Ordered](a, b T) T {
	if a > b {
		return a
	}
	return b
}
