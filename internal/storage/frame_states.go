package storage

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"sort"

	pbv1 "github.com/OCAP2/web/pkg/schemas/protobuf/v1"
	pbv2 "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
	"google.golang.org/protobuf/proto"
)

// FrameState is one entity's recorded state at a frame: where it was and
// what it was doing, as the playback draws it.
type FrameState struct {
	EntityID      uint32
	Vehicle       bool
	X, Y, Z       float64
	Bearing       uint32
	Alive         bool
	Unconscious   bool
	InVehicle     bool
	VehicleID     uint32
	Name          string
	IsPlayer      bool
	HasPlayerFlag bool
	Group         string
	Side          string
	Role          string
	CrewIDs       []uint32
}

// errFrameFound stops a JSON entity's position walk at the wanted frame.
var errFrameFound = errors.New("frame found")

// ReadJSONFrameStates streams the JSON recording at path for the state of
// every entity at frame. An entity without a state at frame, not yet spawned
// or gone, is left out, as is a row without coordinates: playback draws
// neither.
func ReadJSONFrameStates(ctx context.Context, path string, frame uint32) ([]FrameState, error) {
	reader, err := OpenStreamingJSONReader(path)
	if err != nil {
		return nil, err
	}
	defer reader.Close()
	var states []FrameState
	parser := &ParserV1{}
	_, err = reader.Process(StreamingCallbacks{OnEntity: func(entity map[string]interface{}) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		positions, _ := entity["positions"].([]interface{})
		entityType := getString(entity, "type")
		id := getUint32(entity, "id")
		return ignoreFound(parser.visitEntityPositions(positions, getUint32(entity, "startFrameNum"), entityType, func(pos EntityPosition) error {
			if pos.FrameNum != frame {
				return nil
			}
			if !pos.hasCoordinates {
				return errFrameFound
			}
			states = append(states, FrameState{
				EntityID: id, Vehicle: entityType == "vehicle",
				X: float64(pos.PosX), Y: float64(pos.PosY), Z: float64(pos.PosZ), Bearing: pos.Direction,
				Alive: pos.Alive > 0, Unconscious: pos.Alive == 2, InVehicle: pos.IsInVehicle, VehicleID: pos.VehicleID,
				Name: pos.Name, IsPlayer: pos.IsPlayer, HasPlayerFlag: pos.HasPlayerFlag, Group: pos.GroupName, Side: pos.Side, Role: pos.Role, CrewIDs: pos.CrewIDs,
			})
			return errFrameFound
		}))
	}})
	if err != nil {
		return nil, err
	}
	sortFrameStates(states)
	return states, nil
}

func ignoreFound(err error) error {
	if errors.Is(err, errFrameFound) {
		return nil
	}
	return err
}

// ReadProtobufFrameStates reads the state of every entity at frame from the
// chunks of a converted (v1) or native (v2) recording. A v1 chunk holds every
// state of its frames; a v2 chunk holds the states that changed, so v2
// states are carried forward from the first chunk to the one holding frame,
// which recordings without seeded chunk boundaries need. No later chunk is
// read: playback does not need one to draw frame either.
//
// Chunks are checked as the player index checks them. A v1 chunk cut short
// can decode without the requested frame. A truncated v2 chunk would carry
// forward a position its lost frames replaced. A state without coordinates
// is left out.
func ReadProtobufFrameStates(ctx context.Context, dataDir, filename string, manifest *Manifest, frame uint32) ([]FrameState, error) {
	if manifest.ChunkCount == 0 {
		return nil, fmt.Errorf("the recording has no position chunks")
	}
	chunksDir := filepath.Join(dataDir, filename, "chunks")
	read := func(index uint32) ([]byte, error) {
		data, err := readMovementChunk(filepath.Join(chunksDir, fmt.Sprintf("%04d.pb", index)))
		if err != nil {
			return nil, fmt.Errorf("read chunk %d: %w", index, err)
		}
		return data, nil
	}
	if manifest.Version >= 2 {
		return readV2FrameStates(ctx, read, manifest, frame)
	}
	return readV1FrameStates(read, manifest, frame)
}

func readV1FrameStates(read func(uint32) ([]byte, error), manifest *Manifest, frame uint32) ([]FrameState, error) {
	index := uint32(0)
	if manifest.ChunkSize > 0 {
		index = min(frame/manifest.ChunkSize, manifest.ChunkCount-1)
	}
	data, err := read(index)
	if err != nil {
		return nil, err
	}
	var chunk pbv1.Chunk
	if err := proto.Unmarshal(data, &chunk); err != nil {
		return nil, fmt.Errorf("decode chunk %d: %w", index, err)
	}
	if err := validateV1ChunkLayout(index, data, &chunk, manifest); err != nil {
		return nil, err
	}
	vehicles := map[uint32]bool{}
	entities := make(map[uint32]EntityDef, len(manifest.Entities))
	for _, e := range manifest.Entities {
		if e.Type == "vehicle" {
			vehicles[e.ID] = true
		}
		if _, dup := entities[e.ID]; !dup {
			entities[e.ID] = e
		}
	}
	var states []FrameState
	for _, f := range chunk.Frames {
		if f.FrameNum != frame {
			continue
		}
		for _, s := range f.Entities {
			if s.PositionMissing {
				continue
			}
			def := entities[s.EntityId]
			vehicleID := s.VehicleId
			if s.IsInVehicle && vehicleID == 0 {
				// Earlier conversions kept the JSON's 1 as the flag alone.
				vehicleID = 1
			}
			hasFlag := s.IsPlayer || (def.PlayerControlRecorded && !s.PlayerFlagMissing)
			states = append(states, FrameState{
				EntityID: s.EntityId, Vehicle: vehicles[s.EntityId],
				X: float64(s.PosX), Y: float64(s.PosY), Z: float64(s.PosZ), Bearing: s.Direction,
				Alive: s.Alive > 0, Unconscious: s.Alive == 2, InVehicle: s.IsInVehicle, VehicleID: vehicleID,
				Name: s.Name, IsPlayer: s.IsPlayer, HasPlayerFlag: hasFlag, Group: s.GroupName, Side: s.Side, CrewIDs: s.CrewIds,
			})
		}
	}
	sortFrameStates(states)
	return states, nil
}

func readV2FrameStates(ctx context.Context, read func(uint32) ([]byte, error), manifest *Manifest, frame uint32) ([]FrameState, error) {
	if err := validateNativeChunkDigests(manifest); err != nil {
		return nil, err
	}
	ends := make(map[uint32]uint32, len(manifest.Entities))
	for _, e := range manifest.Entities {
		ends[e.ID] = e.EndFrame
	}
	type sample struct {
		state *pbv2.SoldierState
		frame uint32
	}
	soldiers := map[uint32]sample{}
	vehicles := map[uint32]*pbv2.VehicleState{}
	last := manifest.ChunkCount - 1
	if manifest.ChunkSize > 0 {
		last = min(frame/manifest.ChunkSize, last)
	}
	loadChunk := func(index uint32) (*pbv2.Chunk, error) {
		data, err := read(index)
		if err != nil {
			return nil, err
		}
		if err := checkChunkDigest(index, data, manifest); err != nil {
			return nil, err
		}
		var chunk pbv2.Chunk
		if err := proto.Unmarshal(data, &chunk); err != nil {
			return nil, fmt.Errorf("decode chunk %d: %w", index, err)
		}
		if err := validateMovementChunk(index, data, chunk.Index, chunk.StartFrame, chunk.FrameCount, manifest); err != nil {
			return nil, err
		}
		return &chunk, nil
	}
	applyChunk := func(chunk *pbv2.Chunk) {
		for _, f := range chunk.Frames {
			if f.FrameNum > frame {
				break
			}
			for _, s := range f.Soldiers {
				if isV2DisconnectBreak(s) {
					delete(soldiers, s.Id)
					continue
				}
				soldiers[s.Id] = sample{state: s, frame: f.FrameNum}
			}
			for _, v := range f.Vehicles {
				vehicles[v.Id] = v
			}
		}
	}
	// Try reading from chunk 0 up to last (required for unseeded historical
	// v2 recordings). If a predecessor chunk is unavailable but target chunk
	// last is valid and seeded at its boundary (matching playback's per-chunk
	// expansion), read from target chunk last directly.
	var target *pbv2.Chunk
	for index := uint32(0); index <= last; index++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		chunk, err := loadChunk(index)
		if err != nil {
			if index < last && len(manifest.ChunkSHA256) > 0 && manifest.ChunkSize > 0 {
				t, tErr := loadChunk(last)
				if tErr == nil && len(t.Frames) > 0 && t.Frames[0].FrameNum == t.StartFrame {
					clear(soldiers)
					clear(vehicles)
					target = t
					break
				}
			}
			return nil, err
		}
		if chunk.StartFrame > frame {
			break
		}
		applyChunk(chunk)
	}
	if target != nil {
		applyChunk(target)
	}
	// A native manifest bounds every entity: one that stays to the end
	// ends at the last frame, so an EndFrame of 0 is a deletion at frame 0.
	gone := func(id uint32) bool {
		end, known := ends[id]
		return known && end < frame
	}
	var states []FrameState
	for id, sampled := range soldiers {
		// A recorded EndFrame ends what was carried from before it, as
		// playback does. A later sample, from a unit that rejoined, counts.
		if end, known := ends[id]; known && sampled.frame <= end && end < frame {
			continue
		}
		s := sampled.state
		if s.Position == nil {
			continue
		}
		states = append(states, FrameState{
			EntityID: id, Bearing: s.Bearing, Alive: s.Lifestate > 0, Unconscious: s.Lifestate == 2,
			InVehicle: s.InVehicle || s.VehicleId != 0, VehicleID: s.VehicleId, Name: s.Name, IsPlayer: s.IsPlayer, HasPlayerFlag: true,
			Group: s.GroupName, Side: s.Side, Role: s.Role,
			X: float64(s.Position.X), Y: float64(s.Position.Y), Z: float64(s.Position.Z),
		})
	}
	for id, v := range vehicles {
		if gone(id) || v.Position == nil {
			continue
		}
		states = append(states, FrameState{EntityID: id, Vehicle: true, Bearing: v.Bearing, Alive: v.Alive, Side: v.Side, CrewIDs: v.CrewIds,
			X: float64(v.Position.X), Y: float64(v.Position.Y), Z: float64(v.Position.Z)})
	}
	sortFrameStates(states)
	return states, nil
}

func sortFrameStates(states []FrameState) {
	sort.Slice(states, func(i, j int) bool { return states[i].EntityID < states[j].EntityID })
}
