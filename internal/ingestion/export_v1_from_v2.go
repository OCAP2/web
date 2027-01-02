package ingestion

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/OCAP2/extension/v5/pkg/core"
	"github.com/OCAP2/web/internal/redact"
	pbv1 "github.com/OCAP2/web/pkg/schemas/protobuf/v1"
	pbv2 "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
	"google.golang.org/protobuf/proto"
)

// ExportV2AsV1JSON reconstructs the legacy recording document from the native
// protobuf manifest and frame chunks. Context cancellation is checked before
// each chunk read so large mission exports can be abandoned promptly.
func ExportV2AsV1JSON(ctx context.Context, recordingDir string) (map[string]any, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	manifestData, err := os.ReadFile(filepath.Join(recordingDir, "manifest.pb"))
	if err != nil {
		return nil, fmt.Errorf("read v2 manifest: %w", err)
	}
	manifest := new(pbv2.Manifest)
	if err := proto.Unmarshal(manifestData, manifest); err != nil {
		return nil, fmt.Errorf("decode v2 manifest: %w", err)
	}
	if manifest.Version != 2 {
		return nil, fmt.Errorf("unsupported v2 manifest version %d", manifest.Version)
	}
	for _, d := range manifest.Soldiers {
		if d.Id > 65535 {
			return nil, fmt.Errorf("soldier id %d exceeds legacy entity id range", d.Id)
		}
	}
	for _, d := range manifest.Vehicles {
		if d.Id > 65535 {
			return nil, fmt.Errorf("vehicle id %d exceeds legacy entity id range", d.Id)
		}
	}
	session := sessionFromV2Manifest(manifest)
	if err := appendV2Snapshots(ctx, session, recordingDir, manifest.SnapshotUnitIds); err != nil {
		return nil, err
	}
	for i := uint32(0); i < manifest.ChunkCount; i++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		chunkPath := filepath.Join(recordingDir, "chunks", fmt.Sprintf("%04d.pb", i))
		data, err := os.ReadFile(chunkPath)
		if err != nil {
			return nil, fmt.Errorf("read v2 chunk %d: %w", i, err)
		}
		chunk := new(pbv2.Chunk)
		if err := proto.Unmarshal(data, chunk); err != nil {
			return nil, fmt.Errorf("decode v2 chunk %d: %w", i, err)
		}
		for _, frame := range chunk.Frames {
			for _, state := range frame.Soldiers {
				if state.Id > 65535 {
					return nil, fmt.Errorf("soldier state id %d exceeds legacy entity id range", state.Id)
				}
			}
			for _, state := range frame.Vehicles {
				if state.Id > 65535 {
					return nil, fmt.Errorf("vehicle state id %d exceeds legacy entity id range", state.Id)
				}
			}
		}
		appendV2Chunk(session, chunk)
	}
	repairReconnectedSoldierBounds(session, manifest.Soldiers)
	return session.ToV1JSON(), nil
}

// repairReconnectedSoldierBounds handles historical manifests whose bounds
// describe the later stint while chunks still contain samples from an earlier
// stint. Preserve the old deletion boundary as a gap, but do not expose it as
// the entity's terminal end frame.
func repairReconnectedSoldierBounds(s *Session, defs []*pbv2.SoldierDef) {
	for _, def := range defs {
		rec := s.soldiers[uint16(def.Id)]
		if rec == nil || len(rec.States) == 0 {
			continue
		}
		lastState := core.Frame(0)
		for _, state := range rec.States {
			if state.CaptureFrame > lastState {
				lastState = state.CaptureFrame
			}
		}
		end := core.Frame(def.EndFrame)
		if lastState <= end {
			continue
		}
		// A later sample proves that this end bound belongs to a prior stint.
		// Keep the boundary so JSON readers leave the disconnected frames empty.
		if !slices.Contains(rec.deleteFrames, end) {
			rec.deleteFrames = append(rec.deleteFrames, end)
		}
		rec.deleted = false
		rec.Soldier.DeleteFrame = 0
	}
}

func sessionFromV2Manifest(m *pbv2.Manifest) *Session {
	s := NewSession()
	s.frameCount = core.Frame(m.FrameCount)
	if len(m.MetadataJson) > 0 {
		var metadata struct {
			Mission *core.Mission
			World   *core.World
		}
		if json.Unmarshal(m.MetadataJson, &metadata) == nil {
			s.mission, s.world = metadata.Mission, metadata.World
		}
	}
	if s.world == nil && m.World != nil {
		s.world = &core.World{WorldName: m.World.WorldName, WorldSize: m.World.WorldSize, Latitude: m.World.Latitude, Longitude: m.World.Longitude, Author: m.World.Author, DisplayName: m.World.DisplayName}
	}
	if s.mission == nil && m.Mission != nil {
		s.mission = &core.Mission{MissionName: m.Mission.MissionName, BriefingName: m.Mission.BriefingName, Author: m.Mission.Author, ServerName: m.Mission.ServerName, ExtensionVersion: m.Mission.ExtensionVersion, AddonVersion: m.Mission.AddonVersion, ExtensionBuild: m.Mission.ExtensionBuild, Tag: m.Mission.Tag, CaptureDelay: float32(m.CaptureDelayMs) / 1000}
	}
	if m.Mission != nil {
		s.SetServerBuildInfo(m.Mission.ServerVersion, m.Mission.ServerCommit)
	}
	for _, d := range m.Soldiers {
		deleted := core.Frame(d.EndFrame) < lastFrame(s.frameCount)
		deleteFrame := core.Frame(0)
		if deleted {
			deleteFrame = core.Frame(d.EndFrame)
		}
		soldier := core.Soldier{ID: uint16(d.Id), UnitName: d.Name, Side: protoSideName(d.Side), GroupID: d.GroupName, RoleDescription: d.Role, JoinFrame: core.Frame(d.StartFrame), DeleteFrame: deleteFrame, IsPlayer: d.IsPlayer, ClassName: d.ClassName, PlayerUID: d.PlayerUid}
		rec := &soldierRecord{Soldier: soldier, deleted: deleted}
		for _, f := range d.FramesFired {
			rec.FiredEvents = append(rec.FiredEvents, core.FiredEvent{SoldierID: soldier.ID, CaptureFrame: core.Frame(f.FrameNum), StartPos: v2Position(f.StartPos), EndPos: v2Position(f.EndPos), Weapon: f.Weapon, Magazine: f.Magazine, FiringMode: f.FiringMode})
		}
		s.soldiers[soldier.ID] = rec
	}
	for _, d := range m.Vehicles {
		deleted := core.Frame(d.EndFrame) < lastFrame(s.frameCount)
		deleteFrame := core.Frame(0)
		if deleted {
			deleteFrame = core.Frame(d.EndFrame)
		}
		vehicle := core.Vehicle{ID: uint16(d.Id), DisplayName: d.Name, OcapType: d.VehicleClass, ClassName: d.ClassName, JoinFrame: core.Frame(d.StartFrame), DeleteFrame: deleteFrame, Customization: d.Customization}
		s.vehicles[vehicle.ID] = &vehicleRecord{Vehicle: vehicle, deleted: deleted}
	}
	for _, f := range m.FocusRanges {
		s.focusRanges = append(s.focusRanges, core.FocusRange{Start: core.Frame(f.Start), End: core.Frame(f.End)})
	}
	for _, t := range m.Times {
		s.times = append(s.times, core.TimeState{CaptureFrame: core.Frame(t.FrameNum), SystemTimeUTC: t.SystemTimeUtc, MissionDate: t.Date, TimeMultiplier: t.TimeMultiplier, MissionTime: t.Time})
	}
	for _, marker := range m.Markers {
		// Zero-padded keys keep the manifest's marker order after markersToV1 sorts by name.
		s.markers[fmt.Sprintf("v2-%08d", len(s.markers))] = markerRecordFromProto(marker)
	}
	for _, event := range m.Events {
		appendV2Event(s, event)
	}
	// The native manifest stores artifacts after the writer's derivation pass:
	// generated projectile lines, hit events, and placed-object markers are
	// already present. Re-deriving them would duplicate those legacy outputs.
	s.projectilesDerived = true
	return s
}

func appendV2Snapshots(ctx context.Context, s *Session, dir string, ids []uint32) error {
	for _, id := range ids {
		if err := ctx.Err(); err != nil {
			return err
		}
		path := filepath.Join(dir, "snapshots", fmt.Sprintf("%d.pb", id))
		data, err := os.ReadFile(path)
		if err != nil {
			if os.IsNotExist(err) {
				continue
			}
			return fmt.Errorf("read v2 player snapshot %d: %w", id, err)
		}
		series := new(pbv1.PlayerSnapshotSeries)
		if err := proto.Unmarshal(data, series); err != nil {
			return fmt.Errorf("decode v2 player snapshot %d: %w", id, err)
		}
		for _, e := range series.Events {
			s.events = append(s.events, eventRecord{eventType: e.Type, frame: core.Frame(e.FrameNum), general: &core.GeneralEvent{CaptureFrame: core.Frame(e.FrameNum), Name: e.Type, Message: e.Message}})
		}
	}
	return nil
}

func appendV2Chunk(s *Session, chunk *pbv2.Chunk) {
	for _, frame := range chunk.Frames {
		f := core.Frame(frame.FrameNum)
		for _, state := range frame.Soldiers {
			id := uint16(state.Id)
			rec := s.soldiers[id]
			if rec == nil {
				rec = &soldierRecord{Soldier: core.Soldier{ID: id, JoinFrame: f}}
				s.soldiers[id] = rec
			}
			if f > 0 && state.Position == nil && !state.IsPlayer &&
				state.Lifestate == 0 && state.Side == "" && state.Name == "" &&
				state.VehicleId == 0 && !state.InVehicle && state.Bearing == 0 &&
				state.GroupName == "" && state.Role == "" && state.Scores == nil {
				rec.deleteFrames = append(rec.deleteFrames, f-1)
				continue
			}
			// The extension reports occupancy through the vehicle id alone and
			// leaves InVehicle unset, so either field marks a mounted unit, as
			// in the v2 playback decoder.
			var vehicleID *uint16
			if state.InVehicle || state.VehicleId != 0 {
				v := uint16(state.VehicleId)
				vehicleID = &v
			}
			rec.States = append(rec.States, core.SoldierState{SoldierID: id, CaptureFrame: f, Position: v2Position(state.Position), Bearing: uint16(state.Bearing), Lifestate: uint8(state.Lifestate), InVehicle: state.InVehicle, InVehicleObjectID: vehicleID, UnitName: state.Name, IsPlayer: state.IsPlayer, GroupID: state.GroupName, Side: state.Side, CurrentRole: state.Role})
		}
		for _, state := range frame.Vehicles {
			id := uint16(state.Id)
			rec := s.vehicles[id]
			if rec == nil {
				rec = &vehicleRecord{Vehicle: core.Vehicle{ID: id, JoinFrame: f}}
				s.vehicles[id] = rec
			}
			crew, _ := json.Marshal(state.CrewIds)
			if len(state.CrewIds) == 0 {
				crew = []byte("[]")
			}
			rec.States = append(rec.States, core.VehicleState{VehicleID: id, CaptureFrame: f, Position: v2Position(state.Position), Bearing: uint16(state.Bearing), IsAlive: state.Alive, Crew: string(crew), Side: state.Side})
		}
	}
}

func appendV2Event(s *Session, e *pbv2.Event) {
	frame := core.Frame(e.FrameNum)
	switch ev := e.Event.(type) {
	case *pbv2.Event_Kill:
		k := ev.Kill
		victim, killer := uint(k.VictimSoldierId), uint(k.KillerSoldierId)
		if k.VictimIsVehicle {
			victim = uint(k.VictimVehicleId)
		}
		if k.KillerIsVehicle {
			killer = uint(k.KillerVehicleId)
		}
		killerSoldierID := ptrUnlessVehicle(killer, k.KillerIsVehicle)
		if k.HasKillerSoldier != nil && !k.GetHasKillerSoldier() {
			killerSoldierID = nil
		}
		s.events = append(s.events, eventRecord{eventType: "killed", frame: frame, kill: &core.KillEvent{CaptureFrame: frame, VictimSoldierID: ptrUnlessVehicle(victim, k.VictimIsVehicle), VictimVehicleID: ptrIfVehicle(victim, k.VictimIsVehicle), KillerSoldierID: killerSoldierID, KillerVehicleID: ptrIfVehicle(killer, k.KillerIsVehicle), WeaponName: k.WeaponName, WeaponMagazine: k.WeaponMagazine, EventText: k.EventText, Distance: k.Distance}})
	case *pbv2.Event_Hit:
		h := ev.Hit
		victim, source := uint(h.VictimSoldierId), uint(h.ShooterSoldierId)
		if h.VictimIsVehicle {
			victim = uint(h.VictimVehicleId)
		}
		if h.ShooterIsVehicle {
			source = uint(h.ShooterVehicleId)
		}
		s.events = append(s.events, eventRecord{eventType: "hit", frame: frame, hit: &core.HitEvent{CaptureFrame: frame, VictimSoldierID: ptrUnlessVehicle(victim, h.VictimIsVehicle), VictimVehicleID: ptrIfVehicle(victim, h.VictimIsVehicle), ShooterSoldierID: ptrUnlessVehicle(source, h.ShooterIsVehicle), ShooterVehicleID: ptrIfVehicle(source, h.ShooterIsVehicle), WeaponName: h.WeaponName, WeaponMagazine: h.WeaponMagazine, EventText: h.EventText, Distance: h.Distance}})
	case *pbv2.Event_Chat:
		c := ev.Chat
		id := uint(c.SoldierId)
		// Recordings saved before ingestion masked #login still hold the password.
		s.events = append(s.events, eventRecord{eventType: "chat", frame: frame, chat: &core.ChatEvent{CaptureFrame: frame, SoldierID: &id, Channel: c.Channel, FromName: c.FromName, Message: redact.LoginCommand(c.Message), PlayerUID: c.PlayerUid}})
	case *pbv2.Event_General:
		g := ev.General
		var extra map[string]any
		_ = json.Unmarshal(g.ExtraDataJson, &extra)
		if extra == nil {
			extra = map[string]any{}
		}
		s.events = append(s.events, eventRecord{eventType: g.Name, frame: frame, general: &core.GeneralEvent{CaptureFrame: frame, Name: g.Name, Message: g.Message, ExtraData: extra}})
	case *pbv2.Event_Radio:
		r := ev.Radio
		id := uint(r.SoldierId)
		s.radio = append(s.radio, core.RadioEvent{CaptureFrame: frame, SoldierID: &id, Radio: r.Radio, RadioType: r.RadioType, StartEnd: r.StartEnd, Channel: int8(r.Channel), IsAdditional: r.IsAdditional, Frequency: r.Frequency, Code: r.Code})
	case *pbv2.Event_Ace3Death:
		d := ev.Ace3Death
		var source *uint
		if d.HasDamageSource {
			v := uint(d.LastDamageSourceId)
			source = &v
		}
		s.aceDeaths = append(s.aceDeaths, core.Ace3DeathEvent{CaptureFrame: frame, SoldierID: uint(d.SoldierId), Reason: d.Reason, LastDamageSourceID: source})
	case *pbv2.Event_Ace3Unconscious:
		u := ev.Ace3Unconscious
		s.aceUnconscious = append(s.aceUnconscious, core.Ace3UnconsciousEvent{CaptureFrame: frame, SoldierID: uint(u.SoldierId), IsUnconscious: u.IsUnconscious})
	case *pbv2.Event_EndMission:
		v := ev.EndMission
		s.events = append(s.events, eventRecord{eventType: "endMission", frame: frame, general: &core.GeneralEvent{CaptureFrame: frame, Name: "endMission", Message: v.Message, ExtraData: map[string]any{"side": v.Side}}})
	case *pbv2.Event_Connect:
		v := ev.Connect
		name := "disconnected"
		if v.IsConnect {
			name = "connected"
		}
		s.events = append(s.events, eventRecord{eventType: name, frame: frame, general: &core.GeneralEvent{CaptureFrame: frame, Name: name, Message: v.UnitName}})
	case *pbv2.Event_Telemetry:
		t := ev.Telemetry
		te := core.TelemetryEvent{CaptureFrame: frame, FpsAverage: t.FpsAverage, FpsMin: t.FpsMin}
		if t.Weather != nil {
			w := t.Weather
			te.Weather = core.WeatherData{Fog: w.Fog, Overcast: w.Overcast, Rain: w.Rain, Humidity: w.Humidity, Waves: w.Waves, WindDir: w.WindDir, WindStr: w.WindStr, Gusts: w.Gusts, Lightnings: w.Lightnings, MoonIntensity: w.MoonIntensity, MoonPhase: w.MoonPhase, SunOrMoon: w.SunOrMoon}
		}
		s.telemetry = append(s.telemetry, te)
	}
}

func markerRecordFromProto(m *pbv2.MarkerDef) *markerRecord {
	marker := core.Marker{MarkerType: m.Type, Text: m.Text, CaptureFrame: core.Frame(m.StartFrame), EndFrame: core.Frame(m.EndFrame), OwnerID: int(m.PlayerId), Color: strings.TrimPrefix(m.Color, "#"), Side: protoSideName(m.Side), Shape: m.Shape, Brush: m.Brush, Size: "[1,1]"}
	if len(m.Size) == 2 {
		b, _ := json.Marshal(m.Size)
		marker.Size = string(b)
	}
	if m.DeletedFrame != nil {
		marker.EndFrame = core.Frame(*m.DeletedFrame)
		marker.IsDeleted = true
	}
	rec := &markerRecord{Marker: marker}
	for i, p := range m.Positions {
		if i == 0 {
			marker.Position, marker.Direction, marker.Alpha = v2Position(p.Position), p.Direction, p.Alpha
			if len(p.LineCoords) >= 2 {
				for j := 0; j+1 < len(p.LineCoords); j += 2 {
					marker.Polyline = append(marker.Polyline, core.Position2D{X: float64(p.LineCoords[j]), Y: float64(p.LineCoords[j+1])})
				}
			}
			continue
		}
		state := core.MarkerState{MarkerID: uint(marker.ID), CaptureFrame: core.Frame(p.FrameNum), Position: v2Position(p.Position), Direction: p.Direction, Alpha: p.Alpha, Text: p.Text, Color: p.Color, MarkerType: p.Type, Brush: p.Brush, Shape: p.Shape}
		if p.HasStyle && len(p.Size) == 2 {
			b, _ := json.Marshal(p.Size)
			state.Size = string(b)
		}
		rec.States = append(rec.States, state)
	}
	rec.Marker = marker
	return rec
}

func v2Position(p *pbv2.Position3D) core.Position3D {
	if p == nil {
		return core.Position3D{}
	}
	return core.Position3D{X: float64(p.X), Y: float64(p.Y), Z: float64(p.Z)}
}

func protoSideName(side pbv2.Side) string {
	switch side {
	case pbv2.Side_SIDE_WEST:
		return "WEST"
	case pbv2.Side_SIDE_EAST:
		return "EAST"
	case pbv2.Side_SIDE_GUER:
		return "GUER"
	case pbv2.Side_SIDE_CIV:
		return "CIV"
	case pbv2.Side_SIDE_GLOBAL:
		return "GLOBAL"
	default:
		return "UNKNOWN"
	}
}

func ptrIfVehicle(id uint, vehicle bool) *uint {
	if !vehicle {
		return nil
	}
	return &id
}
func ptrUnlessVehicle(id uint, vehicle bool) *uint {
	if vehicle {
		return nil
	}
	return &id
}
