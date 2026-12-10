package storage

import (
	"cmp"
	"encoding/json"
	"strings"

	pb "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
	"google.golang.org/protobuf/proto"
)

// The storage engine serves metadata/stats for both formats. Legacy conversion
// continues writing v1; v2 is produced directly by live ingestion.
func readV2Manifest(data []byte) (*Manifest, error) {
	var p pb.Manifest
	if err := proto.Unmarshal(data, &p); err != nil {
		return nil, err
	}
	endFrame := p.FrameCount
	if endFrame > 0 {
		endFrame--
	}
	m := &Manifest{Version: p.Version, EndFrame: endFrame, ChunkSize: p.ChunkSize, CaptureDelayMs: p.CaptureDelayMs, ChunkCount: p.ChunkCount, SnapshotUnitIDs: p.SnapshotUnitIds}
	soldierIDs := make(map[uint32]struct{}, len(p.Soldiers))
	fireLines := make(map[nativeFireLine]int)
	mountedHits := collectMountedProjectileHits(p.Events)
	if p.World != nil {
		m.WorldName = p.World.WorldName
	}
	if p.Mission != nil {
		m.MissionName = p.Mission.MissionName
		m.MissionAuthor = p.Mission.Author
		m.ExtensionVersion = p.Mission.ExtensionVersion
		m.AddonVersion = p.Mission.AddonVersion
	}
	for _, s := range p.Soldiers {
		soldierIDs[s.Id] = struct{}{}
		for _, line := range s.FramesFired {
			key := nativeFireLine{s.Id, line.GetFrameNum(), line.GetWeapon(), line.GetMagazine(), v2Point(line.GetStartPos()), v2Point(line.GetEndPos())}
			fireLines[key]++
		}
		m.Entities = append(m.Entities, EntityDef{ID: s.Id, Type: "unit", Name: s.Name, Side: v2Side(s.Side), Group: s.GroupName, Role: s.Role, StartFrame: s.StartFrame, EndFrame: s.EndFrame, IsPlayer: s.IsPlayer, PlayerUID: s.PlayerUid, FramesFired: firedFramesV2(s.FramesFired), HasFramesFired: len(s.FramesFired) > 0})
	}
	for _, v := range p.Vehicles {
		m.Entities = append(m.Entities, EntityDef{ID: v.Id, Type: "vehicle", Name: v.Name, VehicleClass: v.VehicleClass, StartFrame: v.StartFrame, EndFrame: v.EndFrame})
	}
	for _, e := range p.Events {
		evt := Event{FrameNum: e.FrameNum}
		switch {
		case e.GetKill() != nil:
			k := e.GetKill()
			evt.Type = "killed"
			evt.SourceID = k.KillerSoldierId
			evt.TargetID = k.VictimSoldierId
			// The free-form text may describe a kill rather than name a weapon.
			evt.Weapon = cmp.Or(strings.TrimSpace(k.WeaponName), k.EventText)
			evt.Distance = k.Distance
			if k.KillerIsVehicle {
				evt.SourceVehicleID = k.KillerVehicleId
				evt.SourceID = mountedSourceID(k.KillerSoldierId, k.KillerVehicleId, soldierIDs)
			}
			if k.VictimIsVehicle {
				evt.TargetID = k.VictimVehicleId
			}
		case e.GetHit() != nil:
			k := e.GetHit()
			evt.Type = "hit"
			evt.SourceID = k.ShooterSoldierId
			evt.TargetID = k.VictimSoldierId
			evt.Weapon = cmp.Or(strings.TrimSpace(k.WeaponName), k.EventText)
			evt.Distance = k.Distance
			if k.ShooterIsVehicle {
				evt.SourceVehicleID = k.ShooterVehicleId
				evt.SourceID = mountedHitSourceID(e.FrameNum, k, soldierIDs, mountedHits)
			}
			if k.VictimIsVehicle {
				evt.TargetID = k.VictimVehicleId
			}
		case e.GetProjectile() != nil:
			// One event represents one observed projectile. Keep it separate
			// from hit/killed events so conversion never counts a projectile
			// once as fired and again for each resulting hit.
			evt.Type = "projectile"
			projectile := e.GetProjectile()
			evt.SourceID = projectile.FirerId
			evt.ProjectileHasFireLine = matchProjectileFireLine(e.FrameNum, projectile, fireLines)
		case e.GetGeneral() != nil:
			g := e.GetGeneral()
			evt.Type = g.Name
			evt.Message = g.Message
			evt.Side = g.Side
			evt.ObjectType = g.ObjectType
			evt.UnitName = g.UnitName
			var extra struct {
				Side      string
				Position  []float32
				PlayerUID string `json:"playerUid"`
			}
			json.Unmarshal(g.ExtraDataJson, &extra)
			if evt.Side == "" {
				evt.Side = extra.Side
			}
			evt.PlayerUID = extra.PlayerUID
			if len(extra.Position) >= 2 {
				evt.PosX = extra.Position[0]
				evt.PosY = extra.Position[1]
			}
		case e.GetConnect() != nil:
			c := e.GetConnect()
			evt.Type = "disconnected"
			if c.IsConnect {
				evt.Type = "connected"
			}
			evt.Message = c.UnitName
		case e.GetEndMission() != nil:
			k := e.GetEndMission()
			evt.Type = "endMission"
			evt.Side = k.Side
			evt.Message = k.Message
		default:
			continue
		}
		m.Events = append(m.Events, evt)
	}
	return m, nil
}

func mountedSourceID(soldierID, vehicleID uint32, soldierIDs map[uint32]struct{}) uint32 {
	// Legacy v2 scalar IDs do not distinguish an absent soldier ID from zero.
	if _, exists := soldierIDs[soldierID]; soldierID != 0 && exists {
		return soldierID
	}
	return vehicleID
}

type mountedProjectileHit struct {
	frame           uint32
	shooterSoldier  uint32
	shooterVehicle  uint32
	victimID        uint32
	victimIsVehicle bool
	weapon          string
	magazine        string
}

// collectMountedProjectileHits indexes raw projectile hits so derived HitEvents
// can recover a known mounted shooter whose soldier ID is zero without treating
// every legacy zero scalar as a known actor.
func collectMountedProjectileHits(events []*pb.Event) map[mountedProjectileHit]int {
	hits := make(map[mountedProjectileHit]int)
	for _, e := range events {
		proj := e.GetProjectile()
		if proj == nil || len(proj.Hits) == 0 {
			continue
		}
		weapon := cmp.Or(proj.Muzzle, proj.Weapon)
		for _, h := range proj.Hits {
			victimID := h.GetSoldierId()
			victimIsVehicle := h.GetHitVehicle()
			if victimIsVehicle {
				victimID = h.GetVehicleId()
			}
			key := mountedProjectileHit{
				frame:           h.GetFrameNum(),
				shooterSoldier:  proj.FirerId,
				shooterVehicle:  proj.VehicleId,
				victimID:        victimID,
				victimIsVehicle: victimIsVehicle,
				weapon:          weapon,
				magazine:        proj.Magazine,
			}
			hits[key]++
		}
	}
	return hits
}

func mountedHitSourceID(frame uint32, hit *pb.HitEvent, soldierIDs map[uint32]struct{}, mountedHits map[mountedProjectileHit]int) uint32 {
	if _, exists := soldierIDs[hit.ShooterSoldierId]; exists {
		if hit.ShooterSoldierId != 0 || consumeMountedProjectileHit(frame, hit, mountedHits) {
			return hit.ShooterSoldierId
		}
	}
	return hit.ShooterVehicleId
}

func consumeMountedProjectileHit(frame uint32, hit *pb.HitEvent, mountedHits map[mountedProjectileHit]int) bool {
	victimID := hit.VictimSoldierId
	if hit.VictimIsVehicle {
		victimID = hit.VictimVehicleId
	}
	key := mountedProjectileHit{
		frame:           frame,
		shooterSoldier:  hit.ShooterSoldierId,
		shooterVehicle:  hit.ShooterVehicleId,
		victimID:        victimID,
		victimIsVehicle: hit.VictimIsVehicle,
		weapon:          hit.WeaponName,
		magazine:        hit.WeaponMagazine,
	}
	if mountedHits[key] == 0 {
		return false
	}
	mountedHits[key]--
	return true
}

type nativeFireLine struct {
	soldier, frame   uint32
	weapon, magazine string
	start, end       [3]float32
}

func v2Point(p *pb.Position3D) [3]float32 {
	return [3]float32{p.GetX(), p.GetY(), p.GetZ()}
}

// Match the fire line produced by ingestion for a bullet with a trajectory.
// Consume one match per projectile so multiple shots on one frame count.
func matchProjectileFireLine(frame uint32, p *pb.ProjectileEvent, fireLines map[nativeFireLine]int) bool {
	if p.SimulationType != "shotBullet" || len(p.Trajectory) < 2 {
		return false
	}
	end := p.Trajectory[len(p.Trajectory)-1].GetPosition()
	if len(p.Hits) > 0 {
		end = p.Hits[len(p.Hits)-1].GetPosition()
	}
	key := nativeFireLine{p.FirerId, frame, p.Weapon, p.Magazine, v2Point(p.Trajectory[0].GetPosition()), v2Point(end)}
	if fireLines[key] == 0 {
		return false
	}
	fireLines[key]--
	return true
}

func firedFramesV2(frames []*pb.FiredFrame) []FiredFrame {
	if len(frames) == 0 {
		return nil
	}
	result := make([]FiredFrame, 0, len(frames))
	for _, frame := range frames {
		if frame == nil {
			continue
		}
		result = append(result, FiredFrame{FrameNum: frame.FrameNum})
	}
	return result
}

func v2Side(s pb.Side) string {
	switch s {
	case pb.Side_SIDE_WEST:
		return "WEST"
	case pb.Side_SIDE_EAST:
		return "EAST"
	case pb.Side_SIDE_GUER:
		return "GUER"
	case pb.Side_SIDE_CIV:
		return "CIV"
	default:
		return "UNKNOWN"
	}
}
