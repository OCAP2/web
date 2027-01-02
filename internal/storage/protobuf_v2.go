package storage

import (
	"cmp"
	"crypto/sha256"
	"encoding/json"
	"math"
	"slices"
	"strings"

	"github.com/OCAP2/web/internal/redact"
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
	m := &Manifest{Version: p.Version, EndFrame: endFrame, ChunkSize: p.ChunkSize, CaptureDelayMs: p.CaptureDelayMs, ChunkCount: p.ChunkCount, SnapshotUnitIDs: p.SnapshotUnitIds, ChunkSHA256: p.ChunkSha256}
	// Chat redaction can rewrite the manifest of a historical recording while
	// leaving every input to the index unchanged. Compare its parsed manifest
	// without chat text so that rewrite does not invalidate a repair baseline.
	// The text is kept aside first, with #login passwords masked.
	var chatEvents []Event
	for _, event := range p.Events {
		if chat := event.GetChat(); chat != nil {
			payload, _ := json.Marshal(ChatPayload{ // strings always encode
				Message: redact.LoginCommand(chat.Message), FromName: chat.FromName, Channel: chat.Channel,
			})
			chatEvents = append(chatEvents, Event{FrameNum: event.FrameNum, Type: "chat", Message: string(payload)})
			chat.Message = ""
		}
	}
	canonical, _ := proto.MarshalOptions{Deterministic: true}.Marshal(&p) // the decoded message is already valid
	diskSum := sha256.Sum256(data)
	m.indexManifestBytes, m.manifestDiskLength, m.manifestDiskSHA256 = canonical, len(data), diskSum[:]
	m.ChatEvents = chatEvents
	soldierIDs := make(map[uint32]struct{}, len(p.Soldiers))
	fireLines := make(map[nativeFireLine]int)
	projectileHits := collectProjectileHits(p.Events)
	if p.World != nil {
		m.WorldName = p.World.WorldName
	}
	if p.Mission != nil {
		m.MissionName = ResolveMissionName(p.Mission.MissionName, p.Mission.BriefingName, v2MetadataOnLoadName(p.MetadataJson))
		m.MissionAuthor = p.Mission.Author
		m.ExtensionVersion = p.Mission.ExtensionVersion
		m.AddonVersion = p.Mission.AddonVersion
		m.ServerVersion = p.Mission.ServerVersion
		m.ServerCommit = p.Mission.ServerCommit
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
			evt.SourceID = killSourceID(k, soldierIDs)
			evt.TargetID = k.VictimSoldierId
			// The free-form text may describe a kill rather than name a weapon.
			evt.Weapon = cmp.Or(strings.TrimSpace(k.WeaponName), k.EventText)
			evt.Distance = k.Distance
			if k.KillerIsVehicle {
				evt.SourceVehicleID = k.KillerVehicleId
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
			fired, linked := projectileHits.link(e.FrameNum, k)
			evt.FiredFrameNum, evt.HasFiredFrame = fired, linked
			if k.ShooterIsVehicle {
				evt.SourceVehicleID = k.ShooterVehicleId
				evt.SourceID = mountedHitSourceID(k, soldierIDs, linked)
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
		case e.GetTelemetry() != nil:
			// Kept aside: the player index and its repair evidence read events,
			// and telemetry is a metric, not a gameplay event.
			// A NaN or infinite average does not encode and is skipped as an
			// unreadable sample.
			fps, _ := json.Marshal(map[string]float32{"fps": e.GetTelemetry().FpsAverage})
			m.TelemetryFPS = append(m.TelemetryFPS, Event{FrameNum: e.FrameNum, Type: "serverFps", Message: string(fps)})
			continue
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

// WithChat returns the manifest with its chat among its events, in frame
// order, for readers of the whole event log. m itself is unchanged.
func (m *Manifest) WithChat() *Manifest {
	if len(m.ChatEvents) == 0 {
		return m
	}
	view := *m
	view.Events = append(slices.Clone(m.Events), m.ChatEvents...)
	slices.SortStableFunc(view.Events, func(a, b Event) int { return cmp.Compare(a.FrameNum, b.FrameNum) })
	return &view
}

func killSourceID(kill *pb.KillEvent, soldierIDs map[uint32]struct{}) uint32 {
	soldierID := kill.KillerSoldierId
	if !kill.KillerIsVehicle {
		if kill.HasKillerSoldier != nil && !kill.GetHasKillerSoldier() {
			// Native unit IDs are uint16. Use a reserved ID for an unknown source.
			return math.MaxUint32
		}
		return soldierID
	}
	// Older mounted kills used zero when there was no known soldier.
	hasSoldier := soldierID != 0
	if kill.HasKillerSoldier != nil {
		hasSoldier = kill.GetHasKillerSoldier()
	}
	if _, exists := soldierIDs[soldierID]; hasSoldier && exists {
		return soldierID
	}
	return kill.KillerVehicleId
}

// projectileHitKey holds the fields ingestion copies from a raw projectile hit
// into the HitEvent it derives, at the hit's impact frame.
type projectileHitKey struct {
	frame           uint32
	shooterSoldier  uint32
	shooterVehicle  uint32
	victimID        uint32
	victimIsVehicle bool
	weapon          string
	magazine        string
}

// projectileHits maps each raw projectile hit to the frames its projectiles
// were fired on. Hits sharing a key differ only in that frame, so they can be
// linked in any order.
type projectileHits map[projectileHitKey][]uint32

func collectProjectileHits(events []*pb.Event) projectileHits {
	hits := make(projectileHits)
	for _, e := range events {
		proj := e.GetProjectile()
		if proj == nil {
			continue
		}
		weapon := cmp.Or(proj.Muzzle, proj.Weapon)
		for _, h := range proj.Hits {
			victimID := h.GetSoldierId()
			victimIsVehicle := h.GetHitVehicle()
			if victimIsVehicle {
				victimID = h.GetVehicleId()
			}
			key := projectileHitKey{
				frame:           h.GetFrameNum(),
				shooterSoldier:  proj.FirerId,
				shooterVehicle:  proj.VehicleId,
				victimID:        victimID,
				victimIsVehicle: victimIsVehicle,
				weapon:          weapon,
				magazine:        proj.Magazine,
			}
			hits[key] = append(hits[key], e.FrameNum)
		}
	}
	return hits
}

// link consumes the raw projectile hit a HitEvent was derived from and returns
// the frame its projectile was fired on. A hit the producer reported on its
// own, or one from before raw projectiles were stored, has none.
func (hits projectileHits) link(frame uint32, hit *pb.HitEvent) (uint32, bool) {
	victimID := hit.VictimSoldierId
	if hit.VictimIsVehicle {
		victimID = hit.VictimVehicleId
	}
	key := projectileHitKey{
		frame:           frame,
		shooterSoldier:  hit.ShooterSoldierId,
		shooterVehicle:  hit.ShooterVehicleId,
		victimID:        victimID,
		victimIsVehicle: hit.VictimIsVehicle,
		weapon:          hit.WeaponName,
		magazine:        hit.WeaponMagazine,
	}
	fired := hits[key]
	if len(fired) == 0 {
		return 0, false
	}
	hits[key] = fired[1:]
	return fired[0], true
}

// mountedHitSourceID keeps the soldier of a mounted hit when ingestion knew
// one. Legacy v2 scalar IDs do not distinguish an absent soldier ID from zero,
// so soldier 0 counts only when the hit's raw projectile names it.
func mountedHitSourceID(hit *pb.HitEvent, soldierIDs map[uint32]struct{}, linked bool) uint32 {
	if _, exists := soldierIDs[hit.ShooterSoldierId]; exists && (hit.ShooterSoldierId != 0 || linked) {
		return hit.ShooterSoldierId
	}
	return hit.ShooterVehicleId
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
