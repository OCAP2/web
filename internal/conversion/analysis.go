package conversion

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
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
		analysis = buildRecordingAnalysis(src.manifest.WithChat())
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
	name     string
	side     string
	isPlayer bool
}

// buildRecordingAnalysis summarizes a manifest. It reads entities and events
// only; positions live in the chunks.
func buildRecordingAnalysis(m *storage.Manifest) *server.RecordingAnalysis {
	delay := float64(m.CaptureDelayMs) / 1000
	seconds := func(frame uint32) float64 { return math.Round(float64(frame)*delay*10) / 10 }
	a := &server.RecordingAnalysis{
		WorldName:           m.WorldName,
		MissionName:         m.MissionName,
		MissionAuthor:       m.MissionAuthor,
		AddonVersion:        m.AddonVersion,
		ExtensionVersion:    m.ExtensionVersion,
		CaptureDelaySeconds: delay,
		EndFrame:            m.EndFrame,
		DurationSeconds:     recordingDuration(m),
	}

	entities := make(map[uint32]analysisEntity, len(m.Entities))
	a.Roster, a.Integrity = analyzeEntities(m, entities)
	a.Combat = analyzeCombat(m, entities, seconds)
	a.Connections = analyzeConnections(m.Events, seconds)
	a.ServerFPS = analyzeFPS(m.Events)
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
	a.Integrity.Issues = a.Integrity.Issues[:min(len(a.Integrity.Issues), analysisMaxIssues)]
	return a
}

func analyzeEntities(m *storage.Manifest, entities map[uint32]analysisEntity) (server.AnalysisRoster, server.AnalysisIntegrity) {
	roster := server.AnalysisRoster{Players: []server.AnalysisPlayer{}}
	integrity := server.AnalysisIntegrity{DuplicateEntityIDs: []uint32{}, Issues: []string{}}
	sides, playerSides, groups, roles, classes := map[string]int{}, map[string]int{}, map[string]int{}, map[string]int{}, map[string]int{}
	unitsPerPlayer := map[string]int{}
	for _, ent := range m.Entities {
		roster.Entities++
		if _, dup := entities[ent.ID]; dup {
			if len(integrity.DuplicateEntityIDs) < analysisMaxDuplicateID {
				integrity.DuplicateEntityIDs = append(integrity.DuplicateEntityIDs, ent.ID)
			}
		} else {
			entities[ent.ID] = analysisEntity{name: ent.Name, side: normalizedSide(ent.Side), isPlayer: ent.IsPlayer && ent.Type == "unit"}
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
		key := server.PlayerKey(ent.PlayerUID, ent.Name)
		unitsPerPlayer[key]++
		if len(roster.Players) < analysisMaxPlayers {
			roster.Players = append(roster.Players, server.AnalysisPlayer{
				EntityID: ent.ID, Name: ent.Name, UID: ent.PlayerUID, Side: normalizedSide(ent.Side),
				Group: ent.Group, Role: ent.Role, StartFrame: ent.StartFrame, EndFrame: ent.EndFrame,
				Shots: len(ent.FramesFired),
			})
		}
	}
	roster.DistinctPlayers = len(unitsPerPlayer)
	roster.Sides = rankCounts(sides, 0)
	roster.PlayerSides = rankCounts(playerSides, 0)
	roster.PlayerGroups = rankCounts(groups, analysisTopItems)
	roster.PlayerRoles = rankCounts(roles, analysisTopItems)
	roster.VehicleClasses = rankCounts(classes, analysisTopItems)
	slices.SortStableFunc(roster.Players, func(x, y server.AnalysisPlayer) int {
		return cmp.Or(strings.Compare(strings.ToLower(x.Name), strings.ToLower(y.Name)), cmp.Compare(x.StartFrame, y.StartFrame))
	})

	multiple := map[string]int{}
	names := map[string]string{}
	for _, ent := range m.Entities {
		if ent.Type == "unit" && ent.IsPlayer {
			names[server.PlayerKey(ent.PlayerUID, ent.Name)] = ent.Name
		}
	}
	for key, n := range unitsPerPlayer {
		if n > 1 {
			multiple[names[key]] = n
		}
	}
	integrity.PlayersWithMultipleUnits = rankCounts(multiple, analysisMaxNames)
	if n := len(integrity.DuplicateEntityIDs); n > 0 {
		integrity.Issues = append(integrity.Issues, fmt.Sprintf("%d entity ids are used by more than one entity", n))
	}
	return roster, integrity
}

func analyzeCombat(m *storage.Manifest, entities map[uint32]analysisEntity, seconds func(uint32) float64) server.AnalysisCombat {
	combat := server.AnalysisCombat{
		TopKillers: []server.AnalysisCount{}, TopVictims: []server.AnalysisCount{}, TopWeapons: []server.AnalysisCount{},
		SameSideKillList: []server.AnalysisKill{}, PlayerDeathTimeline: []server.AnalysisKill{},
	}
	for _, ent := range m.Entities {
		combat.Shots += len(ent.FramesFired)
	}
	label := func(id uint32) (string, string, bool) {
		ent, ok := entities[id]
		if !ok {
			return fmt.Sprintf("unknown entity %d", id), "", false
		}
		if ent.name == "" {
			return fmt.Sprintf("entity %d", id), ent.side, ent.isPlayer
		}
		return ent.name, ent.side, ent.isPlayer
	}
	killers, victims, weapons := map[string]int{}, map[string]int{}, map[string]int{}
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
		kill.Victim, kill.VictimSide, kill.VictimIsPlayer = label(e.TargetID)
		// A killer that is the victim, or no entity at all, is a suicide,
		// a fall, a crash or the mission itself.
		_, killerKnown := entities[e.SourceID]
		selfOrEnvironment := !killerKnown || e.SourceID == e.TargetID
		if !selfOrEnvironment {
			kill.Killer, kill.KillerSide, kill.KillerIsPlayer = label(e.SourceID)
		}
		if e.Weapon != "" {
			weapons[e.Weapon]++
		}
		if combat.FirstKillSeconds == nil {
			first := kill.TimeSeconds
			combat.FirstKillSeconds = &first
		}
		if kill.VictimIsPlayer {
			combat.PlayerDeaths++
			victims[kill.Victim]++
			if len(combat.PlayerDeathTimeline) < analysisMaxTimeline {
				combat.PlayerDeathTimeline = append(combat.PlayerDeathTimeline, kill)
			}
		}
		if selfOrEnvironment {
			combat.SelfOrEnvironmentKills++
			continue
		}
		if kill.KillerIsPlayer {
			combat.KillsByPlayers++
			killers[kill.Killer]++
		}
		if kill.KillerSide != "" && kill.KillerSide == kill.VictimSide && kill.KillerSide != "CIV" {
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
	combat.TopKillers = rankCounts(killers, analysisTopItems)
	combat.TopVictims = rankCounts(victims, analysisTopItems)
	combat.TopWeapons = rankCounts(weapons, analysisTopItems)
	return combat
}

func analyzeConnections(events []storage.Event, seconds func(uint32) float64) server.AnalysisConnections {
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
		key := server.PlayerKey(e.PlayerUID, e.Message)
		names[key] = e.Message
		if e.Type == "connected" {
			conn.Connects++
			if disconnectedOnce[key] {
				reconnected[key] = true
			}
		} else {
			conn.Disconnects++
			disconnectedOnce[key] = true
			disconnectTimes = append(disconnectTimes, seconds(e.FrameNum))
			disconnectFrames = append(disconnectFrames, e.FrameNum)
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

func analyzeFPS(events []storage.Event) *server.AnalysisFPS {
	var samples []float64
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
		if name == "" {
			name = "(none)"
		}
		ranked = append(ranked, server.AnalysisCount{Name: name, Count: count})
	}
	slices.SortFunc(ranked, func(x, y server.AnalysisCount) int {
		return cmp.Or(cmp.Compare(y.Count, x.Count), strings.Compare(x.Name, y.Name))
	})
	if limit > 0 && len(ranked) > limit {
		ranked = ranked[:limit]
	}
	return ranked
}

// RecordingManifest reads op's manifest, from the same copy the player index
// is built from: its entities and events, for the agent API's timeline and
// event tools.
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

// FrameStates reads the state of every entity at frame from op's stored
// copy: its protobuf chunks, or its JSON when that is what the manifest was
// read from.
func (w *Worker) FrameStates(ctx context.Context, op server.Operation, frame uint32) ([]storage.FrameState, error) {
	var states []storage.FrameState
	err := w.readCurrentRecording(ctx, op, func() error {
		src, err := w.readManifest(ctx, op)
		if err != nil {
			return fmt.Errorf("read manifest: %w", err)
		}
		if src.jsonPath != "" {
			states, err = storage.ReadJSONFrameStates(ctx, src.jsonPath, frame)
		} else {
			states, err = storage.ReadProtobufFrameStates(ctx, w.dataDir, op.Filename, src.manifest, frame)
		}
		return err
	})
	return states, err
}
