// Package ingestion accumulates streaming missions, writes them as v2
// protobuf and v1 JSON, and exports stored v2 recordings as v1 JSON.
package ingestion

import (
	"compress/gzip"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/OCAP2/extension/v5/pkg/core"
	"github.com/OCAP2/web/internal/redact"
	"github.com/OCAP2/web/internal/storage"
	pbv2 "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
)

// soldierRecord tracks a soldier and their accumulated states/events.
type soldierRecord struct {
	deleted        bool
	deleteFrames   []core.Frame
	breakFrames    []core.Frame
	pendingDeletes map[core.Frame]struct{}
	Soldier        core.Soldier
	States         []core.SoldierState
	FiredEvents    []core.FiredEvent
	// bulletFireLines is populated at write time from session.projectiles.
	bulletFireLines []core.ProjectileEvent
}

// vehicleRecord tracks a vehicle and their accumulated states.
type vehicleRecord struct {
	deleted bool
	Vehicle core.Vehicle
	States  []core.VehicleState
}

// markerRecord tracks a marker and its accumulated states.
type markerRecord struct {
	Marker core.Marker
	States []core.MarkerState
}

// eventRecord stores a generic event with its type for serialization.
type eventRecord struct {
	eventType string
	frame     core.Frame
	kill      *core.KillEvent
	hit       *core.HitEvent
	general   *core.GeneralEvent
	chat      *core.ChatEvent
}

// Session accumulates streaming mission data in memory.
// All methods are called sequentially from a single goroutine (the WebSocket read loop).
type Session struct {
	frameBase uint8
	mission   *core.Mission
	world     *core.World

	soldiers    map[uint16]*soldierRecord
	vehicles    map[uint16]*vehicleRecord
	markers     map[string]*markerRecord
	markersByID map[uint]*markerRecord // reverse index for MarkerState routing

	events      []eventRecord
	projectiles []core.ProjectileEvent // raw 1:1 storage, derived at write time
	telemetry   []core.TelemetryEvent
	times       []core.TimeState

	frameCount core.Frame // highest CaptureFrame seen + 1

	projectileMarkerSeq uint // counter for unique projectile marker names
	projectilesDerived  bool // guard against double-derivation

	// v2 chunk flusher (optional, nil for v1-only sessions).
	chunkFlusher   *ChunkFlusher
	chunkErr       error
	radio          []core.RadioEvent
	aceDeaths      []core.Ace3DeathEvent
	aceUnconscious []core.Ace3UnconsciousEvent
	placed         map[uint16]core.PlacedObject
	placedEvents   []core.PlacedObjectEvent
	focusStart     *core.Frame
	focusRanges    []core.FocusRange

	// skipManifestJSON leaves out manifest.json; see SetManifestJSON.
	skipManifestJSON bool

	// serverVersion and serverCommit record the web server build that wrote
	// this recording's artifacts.
	serverVersion string
	serverCommit  string
}

// NewSession creates an empty ingestion session.
func NewSession() *Session {
	return &Session{
		frameBase:   1,
		soldiers:    make(map[uint16]*soldierRecord),
		vehicles:    make(map[uint16]*vehicleRecord),
		markers:     make(map[string]*markerRecord),
		markersByID: make(map[uint]*markerRecord),
		placed:      make(map[uint16]core.PlacedObject),
	}
}

// Mission returns the stored mission metadata.
func (s *Session) Mission() *core.Mission { return s.mission }

// World returns the stored world metadata.
func (s *Session) World() *core.World { return s.world }

// FrameCount returns the number of frames accumulated.
func (s *Session) FrameCount() core.Frame { return s.frameCount }

func (s *Session) LivePlayerCount() int {
	if len(s.telemetry) == 0 {
		return 0
	}
	return int(s.telemetry[len(s.telemetry)-1].GlobalCounts.PlayersConnected)
}

type SideStats struct {
	Players int
	Units   int
	Dead    int
	Kills   int
}

type SessionStats struct {
	PlayerCount     int
	KillCount       int
	PlayerKillCount int
	Sides           map[string]SideStats
}

// Stats derives final operation stats from accumulated session state.
// Players are deduplicated by name to handle respawn / JIP.
func (s *Session) Stats() SessionStats {
	stats := SessionStats{Sides: make(map[string]SideStats)}

	seenPlayer := make(map[string]bool)
	seenPlayerSide := make(map[string]map[string]bool)
	idIsPlayer := make(map[uint16]bool)

	for id, rec := range s.soldiers {
		side := normalizeSide(rec.Soldier.Side)
		if rec.Soldier.IsPlayer {
			idIsPlayer[id] = true
			name := rec.Soldier.UnitName
			if name == "" || !seenPlayer[name] {
				seenPlayer[name] = true
				stats.PlayerCount++
			}
		}
		if side != "" && side != "UNKNOWN" && side != "GLOBAL" {
			sc := stats.Sides[side]
			sc.Units++
			if rec.Soldier.IsPlayer {
				name := rec.Soldier.UnitName
				if name == "" {
					sc.Players++
				} else {
					if seenPlayerSide[name] == nil {
						seenPlayerSide[name] = make(map[string]bool)
					}
					if !seenPlayerSide[name][side] {
						seenPlayerSide[name][side] = true
						sc.Players++
					}
				}
			}
			stats.Sides[side] = sc
		}
	}

	seenZeus := make(map[uint32]bool)
	for _, evt := range s.events {
		if evt.general != nil && evt.eventType == "zeusEntity" {
			var p struct {
				CuratorID uint32 `json:"curatorId"`
				Name      string `json:"name"`
			}
			if json.Unmarshal([]byte(evt.general.Message), &p) == nil && !seenZeus[p.CuratorID] {
				seenZeus[p.CuratorID] = true
				sc := stats.Sides["VIRTUAL"]
				sc.Units++
				sc.Players++
				stats.Sides["VIRTUAL"] = sc
				if p.Name == "" || !seenPlayer[p.Name] {
					seenPlayer[p.Name] = true
					stats.PlayerCount++
				}
			}
		}
		if evt.kill == nil {
			continue
		}
		stats.KillCount++
		if evt.kill.KillerVehicleID == nil && evt.kill.KillerSoldierID != nil && idIsPlayer[uint16(*evt.kill.KillerSoldierID)] {
			stats.PlayerKillCount++
		}
		if evt.kill.KillerVehicleID == nil && evt.kill.KillerSoldierID != nil {
			if rec := s.soldiers[uint16(*evt.kill.KillerSoldierID)]; rec != nil {
				side := normalizeSide(rec.Soldier.Side)
				sc := stats.Sides[side]
				sc.Kills++
				stats.Sides[side] = sc
			}
		}
		if evt.kill.VictimVehicleID == nil && evt.kill.VictimSoldierID != nil {
			vid := uint16(*evt.kill.VictimSoldierID)
			if rec, ok := s.soldiers[vid]; ok {
				side := normalizeSide(rec.Soldier.Side)
				if side != "" && side != "UNKNOWN" && side != "GLOBAL" {
					sc := stats.Sides[side]
					sc.Dead++
					stats.Sides[side] = sc
				}
			}
		}
	}
	return stats
}

func normalizeSide(s string) string {
	return strings.ToUpper(strings.TrimSpace(s))
}

// [objectType, unitName, side, [posX, posY, posZ]?]
func capturedDataArray(ge *core.GeneralEvent) []any {
	parts := []any{
		stringFromExtra(ge.ExtraData, "objectType"),
		stringFromExtra(ge.ExtraData, "unitName"),
		stringFromExtra(ge.ExtraData, "side"),
	}
	if pos, ok := positionFromExtra(ge.ExtraData, "position"); ok {
		parts = append(parts, pos)
	}
	return parts
}

// [unitName, unitSide, flagSide]
func capturedFlagDataArray(ge *core.GeneralEvent) []any {
	return []any{
		stringFromExtra(ge.ExtraData, "unitName"),
		stringFromExtra(ge.ExtraData, "unitSide"),
		stringFromExtra(ge.ExtraData, "flagSide"),
	}
}

func stringFromExtra(extra map[string]any, key string) string {
	if v, ok := extra[key].(string); ok {
		return v
	}
	return ""
}

func positionFromExtra(extra map[string]any, key string) ([]any, bool) {
	v, ok := extra[key]
	if !ok {
		return nil, false
	}
	arr, ok := v.([]any)
	if !ok || len(arr) < 2 {
		return nil, false
	}
	return arr, true
}

// SetMission stores mission and world metadata from start_mission.
func (s *Session) SetMission(mission *core.Mission, world *core.World) {
	s.mission = mission
	s.world = world
}

// SetServerBuildInfo records the web server release version and commit hash
// imprinted into this session's v2 manifest and v1 JSON exports.
func (s *Session) SetServerBuildInfo(version, commit string) {
	s.serverVersion = version
	s.serverCommit = commit
}

// SetChunkFlusher attaches a v2 chunk flusher to this session.
// When set, state updates are also routed to the flusher for incremental writing.
func (s *Session) SetChunkFlusher(cf *ChunkFlusher) {
	s.chunkFlusher = cf
}

// ChunkFlusher returns the attached chunk flusher, or nil.
func (s *Session) ChunkFlusher() *ChunkFlusher {
	return s.chunkFlusher
}

// SetManifestJSON sets whether Finalize writes manifest.json, a readable
// summary of the v2 manifest for debugging, next to manifest.pb. It does
// unless set otherwise.
func (s *Session) SetManifestJSON(write bool) {
	s.skipManifestJSON = !write
}

// Finalize flushes remaining chunks and writes the v2 manifest.
// outputDir is the directory where chunks/ and manifest files are written.
func (s *Session) Finalize(outputDir string) error {
	if s.chunkErr != nil {
		return s.chunkErr
	}
	if s.chunkFlusher == nil {
		return nil
	}
	if err := s.chunkFlusher.FlushThrough(uint32(s.frameCount)); err != nil {
		return fmt.Errorf("flush final chunk: %w", err)
	}
	if err := s.seedChunkBoundaries(); err != nil {
		return err
	}
	return WriteV2Manifest(s, outputDir, s.chunkFlusher.ChunkCount())
}

// HandleAddSoldier registers a new soldier entity.
func (s *Session) HandleAddSoldier(sol core.Soldier) {
	if rec := s.soldiers[sol.ID]; rec != nil {
		if rec.deleted {
			// A repeated add has metadata. The next state ends the gap.
			sol.DeleteFrame = rec.Soldier.DeleteFrame
		}
		if len(rec.States) > 0 && rec.Soldier.JoinFrame < sol.JoinFrame {
			sol.JoinFrame = rec.Soldier.JoinFrame
		}
		if rec.Soldier.IsPlayer {
			sol.IsPlayer = true
			if rec.Soldier.UnitName != "" {
				sol.UnitName = rec.Soldier.UnitName
			}
		}
		rec.Soldier = sol
	} else {
		s.soldiers[sol.ID] = &soldierRecord{Soldier: sol}
	}
	s.trackFrame(sol.JoinFrame)
}

// HandleSoldierState appends a state snapshot for a soldier.
func (s *Session) HandleSoldierState(state core.SoldierState) {
	rec, ok := s.soldiers[state.SoldierID]
	if !ok {
		rec = &soldierRecord{Soldier: core.Soldier{ID: state.SoldierID, JoinFrame: state.CaptureFrame}}
		s.soldiers[state.SoldierID] = rec
	}
	// State batches can arrive after a repeated add and can include samples
	// from before that add. Let the earliest observed state correct the join
	// bound so playback and telemetry retain the first stint.
	if state.CaptureFrame < rec.Soldier.JoinFrame {
		rec.Soldier.JoinFrame = state.CaptureFrame
	}
	rec.States = append(rec.States, state)
	s.reconcileDisconnectBreaks(rec, state.SoldierID, state.CaptureFrame)
	if rec.deleted && state.CaptureFrame > rec.Soldier.DeleteFrame {
		s.clearSoldierDeletion(rec)
	}
	if rec.Soldier.Side == "" {
		rec.Soldier.Side = state.Side
	}
	if rec.Soldier.GroupID == "" {
		rec.Soldier.GroupID = state.GroupID
	}
	if rec.Soldier.UnitName == "" || state.IsPlayer {
		if state.UnitName != "" {
			rec.Soldier.UnitName = state.UnitName
		}
	}
	if state.IsPlayer {
		rec.Soldier.IsPlayer = true
	}
	s.trackFrame(state.CaptureFrame)

	if s.chunkFlusher != nil {
		s.recordChunkError(s.chunkFlusher.AddSoldierState(uint32(state.CaptureFrame), SoldierStateToProto(state)))
	}
}

// deleteSoldier records a soldier deletion at its capture frame. The extension
// buffers states and deletions separately, so a deletion can arrive after
// states captured later. Those states mean the soldier returned: the deletion
// opens a disconnected gap instead of ending the soldier.
func (s *Session) deleteSoldier(rec *soldierRecord, id uint16, frame core.Frame) {
	rec.deleteFrames = append(rec.deleteFrames, frame)
	var resumeFrame core.Frame
	resumeFound := false
	for _, st := range rec.States {
		if st.CaptureFrame > frame && (!resumeFound || st.CaptureFrame < resumeFrame) {
			resumeFrame = st.CaptureFrame
			resumeFound = true
		}
	}
	// Until a state resumes the soldier, the gap opens at the earliest
	// deletion: a same-ID add without states and a later deletion leave the
	// soldier disconnected since then.
	if !resumeFound && (!rec.deleted || frame < rec.Soldier.DeleteFrame) {
		rec.Soldier.DeleteFrame = frame
		rec.deleted = true
	}
	if resumeFound {
		s.addDisconnectBreakOnce(rec, id, frame, resumeFrame)
	} else {
		if rec.pendingDeletes == nil {
			rec.pendingDeletes = make(map[core.Frame]struct{})
		}
		rec.pendingDeletes[frame] = struct{}{}
	}
}

// reconcileDisconnectBreaks inserts one break for every deletion followed by
// an actual state frame. Deletions can arrive after buffered states and in an
// order different from their capture frames, so the latest deletion alone is
// not enough to describe the gaps.
func (s *Session) reconcileDisconnectBreaks(rec *soldierRecord, id uint16, stateFrame core.Frame) {
	for deletedAt := range rec.pendingDeletes {
		if stateFrame <= deletedAt {
			continue
		}
		delete(rec.pendingDeletes, deletedAt)
		s.addDisconnectBreakOnce(rec, id, deletedAt, stateFrame)
	}
}

func (s *Session) addDisconnectBreakOnce(rec *soldierRecord, id uint16, deleteFrame, resumeFrame core.Frame) {
	breakFrame := deleteFrame + 1
	if resumeFrame <= breakFrame || slices.Contains(rec.breakFrames, breakFrame) {
		return
	}
	rec.breakFrames = append(rec.breakFrames, breakFrame)
	s.addDisconnectBreak(id, deleteFrame, resumeFrame)
}

// clearSoldierDeletion ends a disconnected gap when the same soldier ID resumes
// after an earlier deletion. A deletion captured after the resuming state but
// buffered before it is still pending, and ends the soldier again.
func (s *Session) clearSoldierDeletion(rec *soldierRecord) {
	rec.deleted = false
	rec.Soldier.DeleteFrame = 0
	for frame := range rec.pendingDeletes {
		if !rec.deleted || frame < rec.Soldier.DeleteFrame {
			rec.Soldier.DeleteFrame = frame
			rec.deleted = true
		}
	}
}

// addDisconnectBreak writes a position-less break state at deleteFrame+1 so
// sparse v2 readers do not carry the last state across the gap. A chunk that
// was already flushed is amended.
func (s *Session) addDisconnectBreak(id uint16, deleteFrame, resumeFrame core.Frame) {
	if s.chunkFlusher != nil && resumeFrame > deleteFrame+1 {
		s.recordChunkError(s.chunkFlusher.AddSoldierState(uint32(deleteFrame+1), &pbv2.SoldierState{
			Id: uint32(id),
		}))
	}
}

// HandleAddVehicle registers a new vehicle entity.
func (s *Session) HandleAddVehicle(veh core.Vehicle) {
	if rec := s.vehicles[veh.ID]; rec != nil {
		rec.Vehicle = veh
	} else {
		s.vehicles[veh.ID] = &vehicleRecord{Vehicle: veh}
	}
	s.trackFrame(veh.JoinFrame)
}

// HandleVehicleState appends a state snapshot for a vehicle.
func (s *Session) HandleVehicleState(state core.VehicleState) {
	rec, ok := s.vehicles[state.VehicleID]
	if !ok {
		rec = &vehicleRecord{Vehicle: core.Vehicle{ID: state.VehicleID, JoinFrame: state.CaptureFrame}}
		s.vehicles[state.VehicleID] = rec
	}
	rec.States = append(rec.States, state)
	s.trackFrame(state.CaptureFrame)

	if s.chunkFlusher != nil {
		s.recordChunkError(s.chunkFlusher.AddVehicleState(uint32(state.CaptureFrame), VehicleStateToProto(state)))
	}
}

// HandleAddMarker registers a new marker.
func (s *Session) HandleAddMarker(marker core.Marker) {
	rec := &markerRecord{Marker: marker}
	s.markers[marker.MarkerName] = rec
	s.markersByID[marker.ID] = rec
	s.trackFrame(marker.CaptureFrame)
}

// HandleMarkerState appends a state snapshot for a marker, routed by MarkerID.
func (s *Session) HandleMarkerState(state core.MarkerState) {
	s.trackFrame(state.CaptureFrame)
	rec, ok := s.markersByID[state.MarkerID]
	if !ok {
		return
	}
	rec.States = append(rec.States, state)
}

// HandleDeleteMarker sets the end frame for a marker.
func (s *Session) HandleDeleteMarker(name string, endFrame core.Frame) {
	s.trackFrame(endFrame)
	rec, ok := s.markers[name]
	if !ok {
		return
	}
	rec.Marker.EndFrame = endFrame
	rec.Marker.IsDeleted = true
}

// HandleFiredEvent appends a fired event to the corresponding soldier.
func (s *Session) HandleFiredEvent(fe core.FiredEvent) {
	rec, ok := s.soldiers[fe.SoldierID]
	if !ok {
		rec = &soldierRecord{Soldier: core.Soldier{ID: fe.SoldierID}}
		s.soldiers[fe.SoldierID] = rec
	}
	rec.FiredEvents = append(rec.FiredEvents, fe)
	s.trackFrame(fe.CaptureFrame)
}

// HandleKillEvent stores a kill event.
func (s *Session) HandleKillEvent(evt core.KillEvent) {
	s.events = append(s.events, eventRecord{
		eventType: "killed",
		frame:     evt.CaptureFrame,
		kill:      &evt,
	})
	s.trackFrame(evt.CaptureFrame)
}

// HandleProjectileEvent stores a raw projectile event for later derivation.
// Raw events are stored 1:1; fire lines, markers, and hit events are derived at write time.
func (s *Session) HandleProjectileEvent(evt core.ProjectileEvent) {
	s.projectiles = append(s.projectiles, evt)
	s.trackFrame(evt.CaptureFrame)
	for _, p := range evt.Trajectory {
		s.trackFrame(p.FrameNum)
	}
	for _, h := range evt.Hits {
		s.trackFrame(h.CaptureFrame)
	}
}

// HandleHitEvent stores a hit event.
func (s *Session) HandleHitEvent(evt core.HitEvent) {
	s.events = append(s.events, eventRecord{
		eventType: "hit",
		frame:     evt.CaptureFrame,
		hit:       &evt,
	})
	s.trackFrame(evt.CaptureFrame)
}

// HandleGeneralEvent stores a general event.
func (s *Session) HandleGeneralEvent(evt core.GeneralEvent) {
	s.events = append(s.events, eventRecord{
		eventType: evt.Name,
		frame:     evt.CaptureFrame,
		general:   &evt,
	})
	s.trackFrame(evt.CaptureFrame)
}

// HandleChatEvent stores a chat event. The password in a #login command is
// masked first, so it never reaches a recording.
func (s *Session) HandleChatEvent(evt core.ChatEvent) {
	evt.Message = redact.LoginCommand(evt.Message)
	s.events = append(s.events, eventRecord{
		eventType: "chat",
		frame:     evt.CaptureFrame,
		chat:      &evt,
	})
	s.trackFrame(evt.CaptureFrame)
}

// HandleTelemetry stores a telemetry snapshot (FPS, entity counts, scripts, weather, player network).
func (s *Session) HandleTelemetry(evt core.TelemetryEvent) {
	s.telemetry = append(s.telemetry, evt)
	s.trackFrame(evt.CaptureFrame)
}

// HandleTimeState appends a time synchronization record.
func (s *Session) HandleTimeState(ts core.TimeState) {
	s.times = append(s.times, ts)
	s.trackFrame(ts.CaptureFrame)
}

// deriveProjectileData processes raw projectile events into fire lines, markers,
// and hit events. Called once at write time — never during ingestion.
func (s *Session) deriveProjectileData() {
	if s.projectilesDerived {
		return
	}
	s.projectilesDerived = true
	s.derivePlacedObjects()

	for _, evt := range s.projectiles {
		if !isProjectileMarker(evt.SimulationType) {
			// Bullets → fire lines on the soldier entity (need >= 2 trajectory points).
			if len(evt.Trajectory) >= 2 {
				if rec, ok := s.soldiers[evt.FirerObjectID]; ok {
					rec.bulletFireLines = append(rec.bulletFireLines, evt)
				}
			}
		} else {
			// Non-bullet projectiles → moving markers.
			s.addProjectileMarker(evt)
		}

		// All projectiles with hits → hit events.
		if len(evt.Hits) > 0 {
			s.addProjectileHits(evt)
		}
	}
}

// addProjectileMarker creates a moving marker from a non-bullet projectile.
// Matches the extension's builder.go logic for marker creation.
func (s *Session) addProjectileMarker(evt core.ProjectileEvent) {
	if len(evt.Trajectory) == 0 {
		return
	}

	// Determine icon and color.
	iconFilename := extractFilename(evt.MagazineIcon)
	var markerType, color string
	if iconFilename != "" {
		markerType = "magIcons/" + iconFilename
		color = "ColorWhite"
	} else {
		markerType = "mil_triangle"
		color = "ColorRed"
	}

	// Determine text.
	var text string
	switch {
	case evt.VehicleObjectID != nil && *evt.VehicleObjectID != evt.FirerObjectID:
		vehicleName := ""
		if vr, ok := s.vehicles[*evt.VehicleObjectID]; ok {
			vehicleName = vr.Vehicle.DisplayName
		}
		text = fmt.Sprintf("%s %s - %s", vehicleName, evt.MuzzleDisplay, evt.MagazineDisplay)
	case evt.SimulationType == "shotGrenade":
		text = evt.MagazineDisplay
	default:
		text = fmt.Sprintf("%s - %s", evt.MuzzleDisplay, evt.MagazineDisplay)
	}

	// EndFrame is the last trajectory point's frame.
	endFrame := evt.Trajectory[len(evt.Trajectory)-1].FrameNum

	// Generate unique marker name.
	s.projectileMarkerSeq++
	name := fmt.Sprintf("_projectile_%d", s.projectileMarkerSeq)

	firstTP := evt.Trajectory[0]
	marker := core.Marker{
		CaptureFrame: firstTP.FrameNum,
		EndFrame:     endFrame,
		MarkerName:   name,
		MarkerType:   markerType,
		Text:         text,
		OwnerID:      int(evt.FirerObjectID),
		Color:        color,
		Size:         "[1,1]",
		Shape:        "ICON",
		Alpha:        1.0,
		Brush:        "Solid",
		Position:     firstTP.Position,
	}

	rec := &markerRecord{Marker: marker}
	for i := 1; i < len(evt.Trajectory); i++ {
		tp := evt.Trajectory[i]
		rec.States = append(rec.States, core.MarkerState{
			CaptureFrame: tp.FrameNum,
			Position:     tp.Position,
			Alpha:        1.0,
		})
	}

	s.markers[name] = rec
}

// addProjectileHits extracts hit events from a projectile.
// Matches the extension's builder.go hit event extraction.
func (s *Session) addProjectileHits(evt core.ProjectileEvent) {
	weaponName := evt.MuzzleDisplay
	if weaponName == "" {
		weaponName = evt.WeaponDisplay
	}
	eventText := formatWeaponText(weaponName, evt.MagazineDisplay)

	var startPos core.Position3D
	if len(evt.Trajectory) > 0 {
		startPos = evt.Trajectory[0].Position
	}

	shooterID := uint(evt.FirerObjectID)

	for _, hit := range evt.Hits {
		dx := float64(startPos.X - hit.Position.X)
		dy := float64(startPos.Y - hit.Position.Y)
		dist := float32(math.Sqrt(dx*dx + dy*dy))

		hitEvt := core.HitEvent{
			CaptureFrame:     hit.CaptureFrame,
			ShooterSoldierID: &shooterID,
			EventText:        eventText,
			Distance:         dist,
			WeaponName:       weaponName,
			WeaponMagazine:   evt.MagazineDisplay,
		}

		if hit.SoldierID != nil {
			v := uint(*hit.SoldierID)
			hitEvt.VictimSoldierID = &v
		}
		if hit.VehicleID != nil {
			v := uint(*hit.VehicleID)
			hitEvt.VictimVehicleID = &v
		}
		if evt.VehicleObjectID != nil {
			v := uint(*evt.VehicleObjectID)
			hitEvt.ShooterVehicleID = &v
		}

		s.events = append(s.events, eventRecord{
			eventType: "hit",
			frame:     hit.CaptureFrame,
			hit:       &hitEvt,
		})
		s.trackFrame(hit.CaptureFrame)
	}
}

// projectileEndPos returns the best end position for a projectile fire line:
// last hit position if any, otherwise last trajectory point.
func projectileEndPos(pe core.ProjectileEvent) core.Position3D {
	if len(pe.Hits) > 0 {
		return pe.Hits[len(pe.Hits)-1].Position
	}
	if len(pe.Trajectory) > 0 {
		return pe.Trajectory[len(pe.Trajectory)-1].Position
	}
	return core.Position3D{}
}

// isProjectileMarker returns true if the projectile should be rendered as a
// moving marker rather than a fire-line. Bullets are fire-lines; everything
// else (grenades, rockets, missiles, shells, etc.) becomes a marker.
func isProjectileMarker(sim string) bool {
	return sim != "shotBullet"
}

// extractFilename returns the last path component from a file path.
// Handles both forward and backslash separators (Arma uses backslashes).
func extractFilename(path string) string {
	for i := len(path) - 1; i >= 0; i-- {
		if path[i] == '/' || path[i] == '\\' {
			return path[i+1:]
		}
	}
	return path
}

// formatWeaponText formats weapon and magazine into display text: "weapon [magazine]".
func formatWeaponText(weapon, magazine string) string {
	if magazine == "" {
		return weapon
	}
	return weapon + " [" + magazine + "]"
}

// trackFrame updates frameCount to be max(current, frame+1).
func (s *Session) trackFrame(frame core.Frame) {
	if frame+1 > s.frameCount {
		s.frameCount = frame + 1
	}
}

// --- V1 JSON Serialization ---
// Produces the same format as the extension's internal/storage/memory/export/v1/builder.go
// which parser_v1.go in internal/storage/ is proven to parse.

// ToV1JSON converts accumulated session data to the v1 JSON map structure.
func (s *Session) ToV1JSON() map[string]any {
	// Derive fire lines, markers, and hit events from raw projectile data.
	s.deriveProjectileData()

	result := map[string]any{
		"worldName":    "",
		"missionName":  "",
		"endFrame":     lastFrame(s.frameCount),
		"captureDelay": float32(0),
		"entities":     s.entitiesToV1(),
		"events":       s.eventsToV1(),
		"Markers":      s.markersToV1(),
		"times":        s.timesToV1(),
	}

	if s.world != nil {
		result["worldName"] = s.world.WorldName
	}
	if s.mission != nil {
		result["missionName"] = DisplayMissionName(s.mission)
		result["captureDelay"] = s.mission.CaptureDelay
		if s.mission.ExtensionVersion != "" {
			result["extensionVersion"] = s.mission.ExtensionVersion
		}
		if s.mission.AddonVersion != "" {
			result["addonVersion"] = s.mission.AddonVersion
		}
		if s.mission.ExtensionBuild != "" {
			result["extensionBuild"] = s.mission.ExtensionBuild
		}
		if s.mission.Author != "" {
			result["missionAuthor"] = s.mission.Author
		}
		if s.mission.Tag != "" {
			result["tags"] = s.mission.Tag
		}
	}
	if s.serverVersion != "" {
		result["serverVersion"] = s.serverVersion
	}
	if s.serverCommit != "" {
		result["serverCommit"] = s.serverCommit
	}
	if ranges := s.FocusRanges(); len(ranges) > 0 {
		result["focusRanges"] = ranges
	}

	return result
}

// entitiesToV1 converts soldiers and vehicles to v1 entity format.
// Matches the extension's v1 builder: entities array indexed by ID.
func (s *Session) entitiesToV1() []any {
	// Find max entity ID to size array correctly (JS frontend uses entities[id])
	var maxID uint16
	for _, rec := range s.soldiers {
		if rec.Soldier.ID > maxID {
			maxID = rec.Soldier.ID
		}
	}
	for _, rec := range s.vehicles {
		if rec.Vehicle.ID > maxID {
			maxID = rec.Vehicle.ID
		}
	}

	if len(s.soldiers) == 0 && len(s.vehicles) == 0 {
		return []any{}
	}

	entities := make([]any, int(maxID)+1)
	// Fill with placeholder maps for empty slots
	for i := range entities {
		entities[i] = map[string]any{
			"id":            i,
			"type":          "",
			"name":          "",
			"side":          "",
			"isPlayer":      0,
			"startFrameNum": 0,
			"positions":     []any{},
			"framesFired":   []any{},
		}
	}

	for _, rec := range s.soldiers {
		sol := rec.Soldier

		positions := make([][]any, 0, len(rec.States))
		sort.SliceStable(rec.States, func(i, j int) bool { return rec.States[i].CaptureFrame < rec.States[j].CaptureFrame })
		for i, st := range rec.States {
			if i+1 < len(rec.States) && rec.States[i+1].CaptureFrame <= st.CaptureFrame {
				continue
			}
			var inVehicleID any = 0
			if st.InVehicleObjectID != nil {
				inVehicleID = *st.InVehicleObjectID
			}

			pos := []any{
				[]float64{st.Position.X, st.Position.Y, st.Position.Z},
				st.Bearing,
				st.Lifestate,
				inVehicleID,
				st.UnitName,
				boolToInt(st.IsPlayer),
				st.CurrentRole,
				st.GroupID,
				st.Side,
			}
			end := lastFrame(s.frameCount)
			if rec.deleted || sol.DeleteFrame > 0 {
				end = sol.DeleteFrame
			}
			if i+1 < len(rec.States) {
				end = rec.States[i+1].CaptureFrame - 1
			}
			for f := st.CaptureFrame; f <= end; f++ {
				// An empty row keeps the dense frame index while the unit is
				// disconnected. Readers treat it as absent rather than repeating
				// the last position across the gap.
				if f > st.CaptureFrame && soldierDeletedAt(rec, f) {
					positions = append(positions, []any{})
					continue
				}
				positions = append(positions, pos)
			}
		}

		firedFrames := make([][]any, 0, len(rec.FiredEvents)+len(rec.bulletFireLines))
		for _, fe := range rec.FiredEvents {
			firedFrames = append(firedFrames, []any{
				fe.CaptureFrame,
				[]float64{fe.EndPos.X, fe.EndPos.Y, fe.EndPos.Z},
			})
		}
		for _, pe := range rec.bulletFireLines {
			endPos := projectileEndPos(pe)
			firedFrames = append(firedFrames, []any{
				pe.CaptureFrame,
				[]float64{endPos.X, endPos.Y, endPos.Z},
			})
		}

		entity := map[string]any{
			"id":            sol.ID,
			"type":          "unit",
			"name":          sol.UnitName,
			"side":          sol.Side,
			"group":         sol.GroupID,
			"isPlayer":      boolToInt(sol.IsPlayer),
			"role":          sol.RoleDescription,
			"startFrameNum": sol.JoinFrame,
			"positions":     positions,
			"framesFired":   firedFrames,
		}
		if rec.deleted || sol.DeleteFrame > 0 {
			entity["endFrameNum"] = sol.DeleteFrame
		}
		if len(rec.States) > 0 {
			entity["startFrameNum"] = rec.States[0].CaptureFrame
		}
		entities[sol.ID] = entity
	}

	for _, rec := range s.vehicles {
		veh := rec.Vehicle

		positions := make([][]any, 0, len(rec.States))
		sort.SliceStable(rec.States, func(i, j int) bool { return rec.States[i].CaptureFrame < rec.States[j].CaptureFrame })
		for i, st := range rec.States {
			if i+1 < len(rec.States) && rec.States[i+1].CaptureFrame <= st.CaptureFrame {
				continue
			}
			// Parse crew JSON string into actual JSON array
			var crew any
			if st.Crew != "" {
				if err := json.Unmarshal([]byte(st.Crew), &crew); err != nil {
					crew = []any{}
				}
			} else {
				crew = []any{}
			}

			end := lastFrame(s.frameCount)
			if rec.deleted || veh.DeleteFrame > 0 {
				end = veh.DeleteFrame
			}
			if i+1 < len(rec.States) {
				end = rec.States[i+1].CaptureFrame - 1
			}
			pos := []any{
				[]float64{st.Position.X, st.Position.Y, st.Position.Z},
				st.Bearing,
				boolToInt(st.IsAlive),
				crew,
				[]core.Frame{st.CaptureFrame, end},
			}
			positions = append(positions, pos)
		}

		entity := map[string]any{
			"id":            veh.ID,
			"type":          "vehicle",
			"name":          veh.DisplayName,
			"side":          "UNKNOWN",
			"class":         veh.OcapType,
			"isPlayer":      0,
			"startFrameNum": veh.JoinFrame,
			"positions":     positions,
			"framesFired":   []any{},
		}
		entities[veh.ID] = entity
		if len(rec.States) > 0 {
			entity["startFrameNum"] = rec.States[0].CaptureFrame
		}
	}

	return entities
}

// eventsToV1 converts events to v1 format.
// Uses the extension's "old" format: [frame, "killed", victimId, [killerId, weapon], distance]
func (s *Session) eventsToV1() []any {
	events := make([]any, 0, len(s.events))

	for _, e := range s.events {
		switch e.eventType {
		case "killed":
			evt := e.kill
			var victimID uint
			if evt.VictimVehicleID != nil {
				victimID = *evt.VictimVehicleID
			} else if evt.VictimSoldierID != nil {
				victimID = *evt.VictimSoldierID
			}
			// Keep an unknown killer outside the legacy entity ID range so
			// converting or playing this JSON cannot credit unit zero.
			killerID := uint(math.MaxUint32)
			if evt.KillerVehicleID != nil {
				killerID = *evt.KillerVehicleID
			} else if evt.KillerSoldierID != nil {
				killerID = *evt.KillerSoldierID
			}
			events = append(events, []any{
				evt.CaptureFrame, "killed",
				victimID,
				[]any{killerID, evt.EventText},
				evt.Distance,
			})

		case "hit":
			evt := e.hit
			var victimID uint
			if evt.VictimVehicleID != nil {
				victimID = *evt.VictimVehicleID
			} else if evt.VictimSoldierID != nil {
				victimID = *evt.VictimSoldierID
			}
			var sourceID uint
			if evt.ShooterVehicleID != nil {
				sourceID = *evt.ShooterVehicleID
			} else if evt.ShooterSoldierID != nil {
				sourceID = *evt.ShooterSoldierID
			}
			events = append(events, []any{
				evt.CaptureFrame, "hit",
				victimID,
				[]any{sourceID, evt.EventText},
				evt.Distance,
			})

		default:
			if e.general != nil {
				switch e.eventType {
				case "connected", "disconnected":
					event := []any{e.general.CaptureFrame, e.eventType, e.general.Message}
					if uid := stringFromExtra(e.general.ExtraData, "playerUid"); uid != "" {
						event = append(event, uid)
					}
					events = append(events, event)
				case "endMission":
					events = append(events, []any{e.frame, "endMission", []any{stringFromExtra(e.general.ExtraData, "side"), e.general.Message}})
				case "captured", "contested":
					events = append(events, []any{
						e.general.CaptureFrame, e.eventType,
						capturedDataArray(e.general),
					})
				case "capturedFlag":
					events = append(events, []any{
						e.general.CaptureFrame, e.eventType,
						capturedFlagDataArray(e.general),
					})
				default:
					var payload any = e.general.Message
					if json.Valid([]byte(e.general.Message)) {
						json.Unmarshal([]byte(e.general.Message), &payload)
					}
					events = append(events, []any{
						e.general.CaptureFrame, e.eventType, payload,
					})
				}
			} else if e.chat != nil {
				events = append(events, []any{
					e.chat.CaptureFrame, "chat", e.chat.Message, e.chat.FromName, e.chat.Channel,
				})
			}
		}
	}

	return s.appendExtraV1Events(events)
}

// markersToV1 converts markers to v1 format.
// Format: [type, text, startFrame, endFrame, playerId, color, sideIndex, positions, size, shape, brush]
func (s *Session) markersToV1() []any {
	markers := make([]any, 0, len(s.markers))

	for _, name := range slices.Sorted(maps.Keys(s.markers)) {
		rec := s.markers[name]
		m := rec.Marker

		posArray := make([][]any, 0, 1+len(rec.States))

		if m.Shape == "POLYLINE" && len(m.Polyline) > 0 {
			coords := make([][]float64, len(m.Polyline))
			for i, pt := range m.Polyline {
				coords[i] = []float64{pt.X, pt.Y}
			}
			posArray = append(posArray, []any{
				m.CaptureFrame, coords, m.Direction, m.Alpha,
			})
		} else {
			posArray = append(posArray, []any{
				m.CaptureFrame,
				[]float64{m.Position.X, m.Position.Y, m.Position.Z},
				m.Direction, m.Alpha,
			})

			for _, st := range rec.States {
				entry := []any{
					st.CaptureFrame,
					[]float64{st.Position.X, st.Position.Y, st.Position.Z},
					st.Direction, st.Alpha,
				}
				// Zeus and scripts name or recolour markers after placing them, so
				// the state carries the label. Same columns as the extension's v1 export.
				if markerStateHasStyle(st) {
					entry = append(entry, st.Text, strings.TrimPrefix(st.Color, "#"),
						parseMarkerSize(st.Size), st.MarkerType, st.Brush, st.Shape)
				}
				posArray = append(posArray, entry)
			}
		}

		// Strip "#" prefix from hex colors for URL compatibility
		markerColor := strings.TrimPrefix(m.Color, "#")

		endFrame := int(m.EndFrame)
		if endFrame == 0 && !m.IsDeleted {
			endFrame = -1
		}

		markers = append(markers, []any{
			m.MarkerType,
			m.Text,
			m.CaptureFrame,
			endFrame,
			m.OwnerID,
			markerColor,
			sideToIndex(m.Side),
			posArray,
			parseMarkerSize(m.Size),
			m.Shape,
			m.Brush,
		})
	}

	return markers
}

// timesToV1 converts time states to v1 format.
func (s *Session) timesToV1() []any {
	times := make([]any, 0, len(s.times))
	for _, ts := range s.times {
		times = append(times, map[string]any{
			"frameNum":       ts.CaptureFrame,
			"systemTimeUTC":  ts.SystemTimeUTC,
			"date":           ts.MissionDate,
			"timeMultiplier": ts.TimeMultiplier,
			"time":           ts.MissionTime,
		})
	}
	return times
}

// sanitizeFilename replaces non-filesystem-safe characters with underscores.
var unsafeChars = regexp.MustCompile(`[^a-zA-Z0-9._-]`)

func sanitizeFilename(name string) string {
	return unsafeChars.ReplaceAllString(strings.TrimSpace(name), "_")
}

// DisplayMissionName returns the preferred display name for a mission,
// using the mission maker's briefingName or description.ext onLoadName
// and falling back to the PBO missionName.
func DisplayMissionName(m *core.Mission) string {
	if m == nil {
		return ""
	}
	return storage.ResolveMissionName(m.MissionName, m.BriefingName, m.OnLoadName)
}

// maxFilenamePrefix caps the sanitized mission prefix in generated storage keys
// so the recording directory name plus all runtime suffixes (timestamp, temp
// suffixes, ".json.gz", and chat-redaction temp files) always stays well below
// the 255-byte filesystem component limit.
const maxFilenamePrefix = 128

// MakeFilename creates a sanitized, length-bounded timestamped filename from a
// mission name.
func MakeFilename(missionName string) string {
	name := strings.TrimLeft(sanitizeFilename(missionName), ".")
	if len(name) > maxFilenamePrefix {
		name = name[:maxFilenamePrefix]
	}
	if name == "" {
		name = "unknown"
	}
	return name + "_" + time.Now().Format("20060102_150405")
}

// WriteJSONGz serializes the session to v1 JSON, gzip-compresses it,
// and writes it to dataDir/{filename}.json.gz. Returns the sanitized filename (without extension).
func (s *Session) WriteJSONGz(dataDir string) (string, error) {
	missionName := "unknown"
	if name := DisplayMissionName(s.mission); name != "" {
		missionName = name
	}

	filename := MakeFilename(missionName)
	return filename, s.WriteJSONGzNamed(dataDir, filename)
}

var newGzipWriter = func(w io.Writer) io.WriteCloser { return gzip.NewWriter(w) }

// WriteJSONGzNamed uses the same storage key as the v2 recording and DB row.
func (s *Session) WriteJSONGzNamed(dataDir, filename string) error {
	outPath := filepath.Join(dataDir, filename+".json.gz")
	f, err := createTempFile(dataDir, ".stream-json-*")
	if err != nil {
		return fmt.Errorf("create file: %w", err)
	}
	defer os.Remove(f.Name())

	gw := newGzipWriter(f)
	encodeErr := json.NewEncoder(gw).Encode(s.ToV1JSON())
	gzipErr := gw.Close()
	fileErr := f.Close()

	if encodeErr != nil {
		return fmt.Errorf("encode JSON: %w", encodeErr)
	}
	if gzipErr != nil {
		return fmt.Errorf("close gzip: %w", gzipErr)
	}
	if fileErr != nil {
		return fmt.Errorf("close file: %w", fileErr)
	}
	// os.CreateTemp creates files as 0600; match the permissions of uploaded recordings.
	if err := chmodFile(f.Name(), 0644); err != nil {
		return fmt.Errorf("chmod file: %w", err)
	}

	return os.Rename(f.Name(), outPath)
}

func boolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

func sideToIndex(side string) int {
	switch strings.ToUpper(side) {
	case "EAST", "OPFOR":
		return 0
	case "WEST", "BLUFOR":
		return 1
	case "GUER", "INDEPENDENT":
		return 2
	case "CIV", "CIVILIAN":
		return 3
	default:
		return -1
	}
}

// markerStateHasStyle reports whether a state carries appearance fields.
// Movement-only states, such as projectile trajectories, leave them all empty.
func markerStateHasStyle(st core.MarkerState) bool {
	return st.Text != "" || st.Color != "" || st.Size != "" || st.MarkerType != "" || st.Brush != "" || st.Shape != ""
}

func parseMarkerSize(sizeStr string) []float64 {
	var size []float64
	if err := json.Unmarshal([]byte(sizeStr), &size); err != nil || len(size) != 2 {
		return []float64{1.0, 1.0}
	}
	return size
}
