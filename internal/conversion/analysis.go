package conversion

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"maps"
	"math"
	"slices"
	"strings"

	"github.com/OCAP2/web/internal/server"
	"github.com/OCAP2/web/internal/storage"
)

// Bounds of the lists an analysis returns, so one mission's report stays a
// size an assistant can read.
const (
	analysisTopItems       = 15
	analysisMaxPlayers     = 300
	analysisMaxKillList    = 50
	analysisMaxTimeline    = 150
	analysisMaxNames       = 100
	analysisMaxIssues      = 25
	analysisMaxDuplicateID = 50
	// A burst of this many disconnects within massDisconnectWindow seconds
	// is reported as a mass disconnect.
	massDisconnectCount  = 5
	massDisconnectWindow = 30.0
)

// readCurrentRecording runs read while op's files are reserved. A read that
// does not run, because the row was replaced or its upload is being
// recovered, is an error: an empty result would pass for the recording's.
func (w *Worker) readCurrentRecording(ctx context.Context, op server.Operation, read func() error) error {
	ran := false
	err := w.withCurrentRecording(ctx, op, func() error {
		ran = true
		return read()
	})
	if err == nil && !ran {
		return server.ErrRecordingUnavailable
	}
	return err
}

// AnalyzeRecording reads op's manifest, from the same copy the player index is
// built from, and summarizes it.
func (w *Worker) AnalyzeRecording(ctx context.Context, op server.Operation) (*server.RecordingAnalysis, error) {
	var analysis *server.RecordingAnalysis
	err := w.readCurrentRecording(ctx, op, func() error {
		src, err := w.readManifest(ctx, op)
		if err != nil {
			return fmt.Errorf("read manifest for analysis: %w", err)
		}
		res, err := w.eventResolution(ctx, op, src)
		if err != nil {
			return err
		}
		analysis = buildRecordingAnalysis(src.manifest.WithChat(), res)
		analysis.Source = analysisSource(src.source)
		return nil
	})
	return analysis, err
}

func analysisSource(source server.PlayerIndexSource) string {
	switch source {
	case server.PlayerIndexSourceNative:
		return "native"
	case server.PlayerIndexSourceConvertedProtobuf:
		return "protobuf"
	default:
		return "json"
	}
}

// analysisEntity is what the analysis needs to know about an entity.
type analysisEntity struct {
	name string
	side string
	// vehicle is anything but a unit, as the statistics tell kills of
	// vehicles from kills.
	vehicle bool
}

// buildRecordingAnalysis summarizes a manifest. It reads entities and events
// only; positions live in the chunks.
//
// Units and connections belong to the players the statistics assign them to:
// one who returned without a UID, or under another name, is the same player.
//
// res is the event resolution the statistics credit kills by; nil leaves
// the combat figures as estimates from the spawn definitions.
func buildRecordingAnalysis(m *storage.Manifest, res *server.EventResolution) *server.RecordingAnalysis {
	delay := float64(m.CaptureDelayMs) / 1000
	seconds := func(frame uint32) float64 { return math.Round(float64(frame)*delay*10) / 10 }
	a := &server.RecordingAnalysis{
		WorldName:           m.WorldName,
		MissionName:         m.MissionName,
		MissionAuthor:       m.MissionAuthor,
		AddonVersion:        m.AddonVersion,
		ExtensionVersion:    m.ExtensionVersion,
		ServerVersion:       m.ServerVersion,
		ServerCommit:        m.ServerCommit,
		CaptureDelaySeconds: delay,
		EndFrame:            m.EndFrame,
		DurationSeconds:     recordingDuration(m),
	}

	attribution := server.AttributionEventFrame
	if res == nil {
		attribution, res = server.AttributionEstimate, &server.EventResolution{}
	}
	players := buildPlayerRoster(m)
	entities := make(map[uint32]analysisEntity, len(m.Entities))
	a.Roster, a.Integrity = analyzeEntities(m, entities, players, res)
	a.Combat = analyzeCombat(m, entities, players, seconds, res)
	a.Combat.Attribution = attribution
	a.Connections = analyzeConnections(m.Events, players, seconds)
	a.ServerFPS = analyzeFPS(fpsEvents(m))
	a.Zeus = analyzeZeus(m.Events)

	eventCounts := map[string]int{}
	for _, e := range m.Events {
		eventCounts[e.Type]++
		if m.EndFrame > 0 && e.FrameNum > m.EndFrame {
			a.Integrity.EventsAfterEnd++
		}
		if e.Type == "endMission" {
			a.EndMission = &server.AnalysisEndMission{Side: e.Side, Message: e.Message, Frame: e.FrameNum, TimeSeconds: seconds(e.FrameNum)}
		}
		if e.Type == "killed" || e.Type == "hit" {
			if _, ok := entities[e.TargetID]; !ok {
				a.Integrity.UnknownEntityReferences++
			}
		}
	}
	a.EventCounts = rankCounts(eventCounts, 0)
	if a.Integrity.EventsAfterEnd > 0 {
		a.Integrity.Issues = append(a.Integrity.Issues, fmt.Sprintf("%d events are after the last frame %d", a.Integrity.EventsAfterEnd, m.EndFrame))
	}
	if a.Integrity.UnknownEntityReferences > 0 {
		a.Integrity.Issues = append(a.Integrity.Issues, fmt.Sprintf("%d hit or killed events name a victim that is not in the entity list", a.Integrity.UnknownEntityReferences))
	}
	if a.ServerFPS == nil {
		a.Integrity.Issues = append(a.Integrity.Issues, "no server FPS samples were recorded")
	}
	if a.Combat.Attribution == server.AttributionEstimate {
		a.Integrity.Issues = append(a.Integrity.Issues,
			"kills by players and same-side kills are estimated from spawn definitions: the control and side samples could not be read")
	}
	a.Integrity.Issues = a.Integrity.Issues[:min(len(a.Integrity.Issues), analysisMaxIssues)]
	return a
}

func analyzeEntities(m *storage.Manifest, entities map[uint32]analysisEntity, players playerRoster, res *server.EventResolution) (server.AnalysisRoster, server.AnalysisIntegrity) {
	roster := server.AnalysisRoster{Players: []server.AnalysisPlayer{}}
	integrity := server.AnalysisIntegrity{DuplicateEntityIDs: []uint32{}, Issues: []string{}}
	sides, playerSides, groups, roles, classes := map[string]int{}, map[string]int{}, map[string]int{}, map[string]int{}, map[string]int{}
	for _, ent := range m.Entities {
		roster.Entities++
		if _, dup := entities[ent.ID]; dup {
			if len(integrity.DuplicateEntityIDs) < analysisMaxDuplicateID {
				integrity.DuplicateEntityIDs = append(integrity.DuplicateEntityIDs, ent.ID)
			}
		} else {
			entities[ent.ID] = analysisEntity{name: strings.TrimSpace(ent.Name), side: normalizedSide(ent.Side), vehicle: ent.Type != "unit"}
		}
		if ent.Type == "vehicle" {
			roster.Vehicles++
			classes[ent.VehicleClass]++
			continue
		}
		roster.Units++
		sides[normalizedSide(ent.Side)]++
		if !ent.IsPlayer {
			roster.AIUnits++
			continue
		}
		roster.PlayerUnits++
		playerSides[normalizedSide(ent.Side)]++
		groups[ent.Group]++
		roles[ent.Role]++
		if len(roster.Players) < analysisMaxPlayers {
			presence := res.Presence(ent)
			first, last := presence.Frames()
			roster.Players = append(roster.Players, server.AnalysisPlayer{
				EntityID: ent.ID, Name: ent.Name, UID: players.identities.UID(ent.Name, ent.PlayerUID), Side: normalizedSide(ent.Side),
				Group: ent.Group, Role: ent.Role, StartFrame: first, EndFrame: last, Presence: presence.Source,
				Shots: len(ent.FramesFired),
			})
		}
	}
	roster.DistinctPlayers = len(players.units)
	roster.Sides = rankCounts(sides, 0)
	roster.PlayerSides = rankCounts(playerSides, 0)
	roster.PlayerGroups = rankCounts(groups, analysisTopItems)
	roster.PlayerRoles = rankCounts(roles, analysisTopItems)
	roster.VehicleClasses = rankCounts(classes, analysisTopItems)
	// An unknown start sorts after the known ones.
	start := func(p server.AnalysisPlayer) uint64 {
		if p.StartFrame == nil {
			return math.MaxUint64
		}
		return uint64(*p.StartFrame)
	}
	slices.SortStableFunc(roster.Players, func(x, y server.AnalysisPlayer) int {
		return cmp.Or(strings.Compare(strings.ToLower(x.Name), strings.ToLower(y.Name)), cmp.Compare(start(x), start(y)))
	})

	multiple := maps.Clone(players.units)
	maps.DeleteFunc(multiple, func(_ *server.OperationPlayer, units int) bool { return units < 2 })
	integrity.PlayersWithMultipleUnits = rankPlayers(multiple, analysisMaxNames)
	if n := len(integrity.DuplicateEntityIDs); n > 0 {
		integrity.Issues = append(integrity.Issues, fmt.Sprintf("%d entity ids are used by more than one entity", n))
	}
	return roster, integrity
}

func analyzeCombat(m *storage.Manifest, entities map[uint32]analysisEntity, players playerRoster, seconds func(uint32) float64, res *server.EventResolution) server.AnalysisCombat {
	combat := server.AnalysisCombat{SameSideKillList: []server.AnalysisKill{}, PlayerDeathTimeline: []server.AnalysisKill{}}
	for _, ent := range m.Entities {
		combat.Shots += len(ent.FramesFired)
	}
	label := func(id uint32) (name, side string) {
		ent, ok := entities[id]
		if !ok {
			return fmt.Sprintf("unknown entity %d", id), ""
		}
		if ent.name == "" {
			return fmt.Sprintf("entity %d", id), ent.side
		}
		return ent.name, ent.side
	}
	killers, victims, weapons := map[*server.OperationPlayer]int{}, map[*server.OperationPlayer]int{}, map[string]int{}
	for _, e := range m.Events {
		switch e.Type {
		case "hit":
			combat.Hits++
			continue
		case "killed":
		default:
			continue
		}
		combat.Kills++
		kill := server.AnalysisKill{Frame: e.FrameNum, TimeSeconds: seconds(e.FrameNum), Weapon: e.Weapon}
		if validDistance(float64(e.Distance)) {
			kill.Distance = math.Round(float64(e.Distance)*10) / 10
		}
		kill.Victim, kill.VictimSide = label(e.TargetID)
		kill.VictimSide = res.SideAt(e.TargetID, e.FrameNum, kill.VictimSide)
		dead := players.owners[e.TargetID]
		kill.VictimIsPlayer = dead != nil
		// A killer that is the victim, or no entity at all, is a suicide,
		// a fall, a crash or the mission itself.
		_, killerKnown := entities[e.SourceID]
		selfOrEnvironment := !killerKnown || e.SourceID == e.TargetID
		if !selfOrEnvironment {
			kill.Killer, kill.KillerSide = label(e.SourceID)
			// The side at the kill, and no player's kill while AI had the
			// unit: as the statistics credit it.
			kill.KillerSide = res.SideAt(e.SourceID, e.FrameNum, kill.KillerSide)
			kill.KillerIsPlayer = players.owners[e.SourceID] != nil && !res.ControlledByAI(e.SourceID, e.ActorFrame())
		}
		if e.Weapon != "" {
			weapons[e.Weapon]++
		}
		if combat.FirstKillSeconds == nil {
			first := kill.TimeSeconds
			combat.FirstKillSeconds = &first
		}
		victim, victimKnown := entities[e.TargetID]
		if victimKnown && victim.vehicle {
			combat.VehicleKills++
		}
		if kill.VictimIsPlayer {
			combat.PlayerDeaths++
			victims[dead]++
			if len(combat.PlayerDeathTimeline) < analysisMaxTimeline {
				combat.PlayerDeathTimeline = append(combat.PlayerDeathTimeline, kill)
			}
		}
		if selfOrEnvironment {
			combat.SelfOrEnvironmentKills++
			continue
		}
		// As the statistics classify them: a vehicle destroyed is not a
		// kill, and a unit killed by a unit of its side at the kill, civilians
		// included, is a team kill.
		unitKill := victimKnown && !victim.vehicle
		sameSide := unitKill && !entities[e.SourceID].vehicle && kill.KillerSide != "" && kill.KillerSide == kill.VictimSide
		if kill.KillerIsPlayer {
			killers[players.owners[e.SourceID]]++
			switch {
			case victimKnown && victim.vehicle:
				combat.VehicleKillsByPlayers++
			case unitKill:
				combat.KillsByPlayers++
				if sameSide {
					combat.TeamKillsByPlayers++
				}
			}
		}
		if sameSide {
			combat.SameSideKills++
			if len(combat.SameSideKillList) < analysisMaxKillList {
				combat.SameSideKillList = append(combat.SameSideKillList, kill)
			}
		}
		if kill.Distance > 0 && (combat.LongestKill == nil || kill.Distance > combat.LongestKill.Distance) {
			longest := kill
			combat.LongestKill = &longest
		}
	}
	combat.TopKillers = rankPlayers(killers, analysisTopItems)
	combat.TopVictims = rankPlayers(victims, analysisTopItems)
	combat.TopWeapons = rankCounts(weapons, analysisTopItems)
	return combat
}

func analyzeConnections(events []storage.Event, players playerRoster, seconds func(uint32) float64) server.AnalysisConnections {
	conn := server.AnalysisConnections{Reconnected: []string{}, LeftEarly: []string{}, MassDisconnects: []server.AnalysisMassDisconnect{}}
	last := map[string]string{}
	names := map[string]string{}
	disconnectedOnce := map[string]bool{}
	reconnected := map[string]bool{}
	var disconnectTimes []float64
	var disconnectFrames []uint32
	for _, e := range events {
		if e.Type != "connected" && e.Type != "disconnected" {
			continue
		}
		if e.Type == "connected" {
			conn.Connects++
		} else {
			conn.Disconnects++
			disconnectTimes = append(disconnectTimes, seconds(e.FrameNum))
			disconnectFrames = append(disconnectFrames, e.FrameNum)
		}
		key := players.identities.Key(e.Message, e.PlayerUID)
		if key == "" {
			continue // without a name or UID it is nobody's
		}
		names[key] = cmp.Or(strings.TrimSpace(e.Message), strings.TrimSpace(e.PlayerUID))
		if player := players.byKey[key]; player != nil {
			names[key] = player.Name // as their unit, whatever they connected as
		}
		switch {
		case e.Type == "disconnected":
			disconnectedOnce[key] = true
		case disconnectedOnce[key]:
			reconnected[key] = true
		}
		last[key] = e.Type
	}
	for key := range reconnected {
		conn.Reconnected = append(conn.Reconnected, names[key])
	}
	for key, kind := range last {
		if kind == "disconnected" {
			conn.LeftEarly = append(conn.LeftEarly, names[key])
		}
	}
	slices.Sort(conn.Reconnected)
	slices.Sort(conn.LeftEarly)
	conn.Reconnected = conn.Reconnected[:min(len(conn.Reconnected), analysisMaxNames)]
	conn.LeftEarly = conn.LeftEarly[:min(len(conn.LeftEarly), analysisMaxNames)]

	// A burst starts at a disconnect and takes every one within the window
	// after it; the next burst starts after the last one counted.
	for i := 0; i < len(disconnectTimes); {
		j := i
		for j < len(disconnectTimes) && disconnectTimes[j]-disconnectTimes[i] <= massDisconnectWindow {
			j++
		}
		if j-i >= massDisconnectCount {
			conn.MassDisconnects = append(conn.MassDisconnects, server.AnalysisMassDisconnect{
				Frame: disconnectFrames[i], TimeSeconds: disconnectTimes[i], Count: j - i,
			})
			i = j
			continue
		}
		i++
	}
	return conn
}

// fpsEvents are the serverFps samples replay and the v1 export show: the
// recording's own serverFps events, or when it has none the telemetry FPS
// of a native recording, never both.
func fpsEvents(m *storage.Manifest) []storage.Event {
	if slices.ContainsFunc(m.Events, func(e storage.Event) bool { return e.Type == "serverFps" }) {
		return m.Events
	}
	return m.TelemetryFPS
}

func analyzeFPS(events []storage.Event) *server.AnalysisFPS {
	var samples []float64
	seenFrames := make(map[uint32]struct{})
	for _, e := range events {
		if e.Type != "serverFps" {
			continue
		}
		var payload struct {
			FPS *float64 `json:"fps"`
		}
		if json.Unmarshal([]byte(e.Message), &payload) != nil || payload.FPS == nil ||
			*payload.FPS < 0 || math.IsInf(*payload.FPS, 0) {
			continue
		}
		// Replay keeps the first valid sample per frame. The JSON parser
		// already normalizes a pre-start FPS frame to zero.
		if _, seen := seenFrames[e.FrameNum]; seen {
			continue
		}
		seenFrames[e.FrameNum] = struct{}{}
		samples = append(samples, *payload.FPS)
	}
	if len(samples) == 0 {
		return nil
	}
	slices.Sort(samples)
	sum := 0.0
	for _, s := range samples {
		sum += s
	}
	round := func(v float64) float64 { return math.Round(v*10) / 10 }
	median := samples[len(samples)/2]
	if len(samples)%2 == 0 {
		median = (samples[len(samples)/2-1] + samples[len(samples)/2]) / 2
	}
	return &server.AnalysisFPS{
		Samples:     len(samples),
		Average:     round(sum / float64(len(samples))),
		Median:      round(median),
		Low5Percent: round(samples[(len(samples)-1)*5/100]),
		Min:         round(samples[0]),
		Max:         round(samples[len(samples)-1]),
	}
}

func analyzeZeus(events []storage.Event) server.AnalysisZeus {
	zeus := server.AnalysisZeus{TopModules: []server.AnalysisCount{}}
	curators := map[uint32]bool{}
	modules := map[string]int{}
	for _, e := range events {
		switch e.Type {
		case "zeusEntity":
			var payload struct {
				CuratorID uint32 `json:"curatorId"`
			}
			if json.Unmarshal([]byte(e.Message), &payload) == nil {
				curators[payload.CuratorID] = true
			}
		case "zeusModule":
			zeus.Modules++
			var payload struct {
				DisplayName string `json:"displayName"`
			}
			if json.Unmarshal([]byte(e.Message), &payload) == nil && payload.DisplayName != "" {
				modules[payload.DisplayName]++
			}
		case "zeusPing":
			zeus.Pings++
		case "zeusRemoteControl":
			zeus.RemoteControls++
		}
	}
	zeus.Curators = len(curators)
	zeus.TopModules = rankCounts(modules, analysisTopItems)
	return zeus
}

// rankCounts orders counts by count, then name, keeping at most limit
// (0 keeps all). An empty name is shown as "(none)".
func rankCounts(counts map[string]int, limit int) []server.AnalysisCount {
	ranked := make([]server.AnalysisCount, 0, len(counts))
	for name, count := range counts {
		ranked = append(ranked, server.AnalysisCount{Name: cmp.Or(name, "(none)"), Count: count})
	}
	return topCounts(ranked, limit)
}

// rankPlayers is rankCounts for players: two who share a name keep their own
// counts.
func rankPlayers(counts map[*server.OperationPlayer]int, limit int) []server.AnalysisCount {
	ranked := make([]server.AnalysisCount, 0, len(counts))
	for player, count := range counts {
		ranked = append(ranked, server.AnalysisCount{Name: player.Name, Count: count})
	}
	return topCounts(ranked, limit)
}

func topCounts(ranked []server.AnalysisCount, limit int) []server.AnalysisCount {
	slices.SortFunc(ranked, func(x, y server.AnalysisCount) int {
		return cmp.Or(cmp.Compare(y.Count, x.Count), strings.Compare(x.Name, y.Name))
	})
	if limit > 0 && len(ranked) > limit {
		ranked = ranked[:limit]
	}
	return ranked
}

// RecordingTimeline reads op's manifest and, from the same copy, who
// controlled each player unit and when, and the side of each unit in a hit or
// kill: what the statistics credit kills and team kills by.
func (w *Worker) RecordingTimeline(ctx context.Context, op server.Operation) (*server.RecordingTimeline, error) {
	var timeline *server.RecordingTimeline
	err := w.readCurrentRecording(ctx, op, func() error {
		src, err := w.readManifest(ctx, op)
		if err != nil {
			return fmt.Errorf("read manifest: %w", err)
		}
		res, err := w.eventResolution(ctx, op, src)
		if err != nil {
			return err
		}
		timeline = &server.RecordingTimeline{Manifest: src.manifest.WithChat(), Resolution: res}
		return nil
	})
	return timeline, err
}

// eventResolution reads the resolution from the copy src came from, as the
// player index does. It is nil when the samples cannot be read: what they
// decide is then estimated from the spawn definitions, and says so. Only the
// end of ctx is an error.
func (w *Worker) eventResolution(ctx context.Context, op server.Operation, src recordingCopy) (*server.EventResolution, error) {
	roster := buildPlayerRoster(src.manifest)
	owners := make(map[uint32]string, len(roster.owners))
	for id, player := range roster.owners {
		owners[id] = server.PlayerKey(player.UID, player.Name)
	}
	telemetry, err := readPlayerTelemetry(ctx, w.dataDir, op, src, owners)
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil {
		slog.Warn("recording read without its control and side samples", "operation_id", op.ID, "error", err)
		return nil, nil
	}
	return &server.EventResolution{Control: telemetry.Control, Sides: telemetry.EventSides, Sightings: telemetry.Sightings}, nil
}

// RecordingManifest reads op's manifest, from the same copy the player index
// is built from: its entities and events, for the agent API's event tool.
func (w *Worker) RecordingManifest(ctx context.Context, op server.Operation) (*storage.Manifest, error) {
	var manifest *storage.Manifest
	err := w.readCurrentRecording(ctx, op, func() error {
		src, err := w.readManifest(ctx, op)
		if err != nil {
			return fmt.Errorf("read manifest: %w", err)
		}
		manifest = src.manifest.WithChat()
		return nil
	})
	return manifest, err
}

// FrameStates reads the state of every entity at the frame pick chooses, from
// the copy of op its manifest was read from: the protobuf chunks, or the JSON.
func (w *Worker) FrameStates(ctx context.Context, op server.Operation, pick func(*storage.Manifest) uint32) (*server.RecordingFrame, error) {
	var recorded *server.RecordingFrame
	err := w.readCurrentRecording(ctx, op, func() error {
		src, err := w.readManifest(ctx, op)
		if err != nil {
			return fmt.Errorf("read manifest: %w", err)
		}
		frame := pick(src.manifest)
		var states []storage.FrameState
		if src.jsonPath != "" {
			states, err = storage.ReadJSONFrameStates(ctx, src.jsonPath, frame)
		} else {
			states, err = storage.ReadProtobufFrameStates(ctx, w.dataDir, op.Filename, src.manifest, frame)
		}
		if err != nil {
			return err
		}
		recorded = &server.RecordingFrame{Manifest: src.manifest, Frame: frame, States: states}
		return nil
	})
	return recorded, err
}

// readPlayerTelemetry reads the position samples of the copy src came from.
// Tests replace it to fail the read on its own, or to act between the manifest
// and the samples.
var readPlayerTelemetry = func(ctx context.Context, dataDir string, op server.Operation, src recordingCopy, owners map[uint32]string) (storage.PlayerTelemetry, error) {
	if src.jsonPath != "" {
		return storage.ReadJSONPlayerTelemetry(ctx, src.jsonPath, src.manifest, owners)
	}
	return storage.NewProtobufEngine(dataDir).ReadPlayerTelemetry(ctx, op.Filename, src.manifest, owners)
}
