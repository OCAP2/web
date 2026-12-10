package storage

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"sort"

	pbv1 "github.com/OCAP2/web/pkg/schemas/protobuf/v1"
	pbv2 "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
	"google.golang.org/protobuf/proto"
)

// ErrIncompletePlayerPositionData means a declared chunk could not be read, so
// movement totals may only be partially available and must be backfilled.
var ErrIncompletePlayerPositionData = errors.New("incomplete player position data")

// PlayerPosition is one sampled player-unit position used to build movement
// totals without retaining a recording's full set of entity states.
type PlayerPosition struct {
	EntityID   uint32
	Frame      uint32
	StartFrame uint32
	X          float64
	Y          float64
}

// PlayerPositionStatistics contains only movement and control time with
// recorded evidence.
type PlayerPositionStatistics struct {
	DistanceTraveledMeters float64
	HasDistance            bool
	PlayTimeSeconds        float64
	HasPlayerControlStates bool
}

// ReadPlayerPositionSamples reads only the roughly five-second position samples
// for player entity IDs in entityOwners. Missing or incomplete chunk data yields
// no movement totals. JSON is streamed entity by entity.
func (e *JSONEngine) ReadPlayerPositionSamples(ctx context.Context, filename string, manifest *Manifest, entityOwners map[uint32]string) (map[string]PlayerPositionStatistics, error) {
	if !movementSamplingAvailable(manifest, entityOwners) {
		return map[string]PlayerPositionStatistics{}, nil
	}
	positions := make([]PlayerPosition, 0)
	activeFrames := make(map[string]map[uint32]struct{})
	hasPlayerStates := make(map[string]bool)
	var firstErr error
	for _, path := range e.jsonPaths(filename) {
		positions = positions[:0]
		clear(activeFrames)
		clear(hasPlayerStates)
		reader, err := OpenStreamingJSONReader(path)
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		parser := &ParserV1{}
		_, err = reader.Process(StreamingCallbacks{
			OnEntity: func(entity map[string]interface{}) error {
				if err := ctx.Err(); err != nil {
					return err
				}
				id := getUint32(entity, "id")
				owner, ok := entityOwners[id]
				if !ok || getString(entity, "type") != "unit" {
					return nil
				}
				start := getUint32(entity, "startFrameNum")
				raw, ok := entity["positions"].([]interface{})
				if !ok {
					return nil
				}
				return parser.visitEntityPositions(raw, start, "unit", func(pos EntityPosition) error {
					if pos.FrameNum < start || pos.FrameNum > manifest.EndFrame {
						return nil
					}
					if pos.HasPlayerFlag {
						hasPlayerStates[owner] = true
					}
					if pos.IsPlayer {
						addActivePlayerFrame(activeFrames, owner, pos.FrameNum)
					}
					if !pos.hasCoordinates || !isPlayerMovementSample(manifest, start, pos.FrameNum) {
						return nil
					}
					positions = append(positions, PlayerPosition{
						EntityID: id, Frame: pos.FrameNum, StartFrame: start,
						X: float64(pos.PosX), Y: float64(pos.PosY),
					})
					return nil
				})
			},
		})
		closeErr := reader.Close()
		if err == nil {
			err = closeErr
		}
		if err == nil {
			return movementStatistics(manifest, entityOwners, positions, activeFrames, hasPlayerStates), nil
		}
		if firstErr == nil {
			firstErr = err
		}
	}
	if firstErr != nil {
		return nil, firstErr
	}
	return map[string]PlayerPositionStatistics{}, nil
}

// ReadPlayerPositionSamples reads player states one protobuf chunk at a time.
// The raw chunk is authoritative, and every declared chunk must be readable
// before movement totals are reported.
func (e *ProtobufEngine) ReadPlayerPositionSamples(ctx context.Context, filename string, manifest *Manifest, entityOwners map[uint32]string) (map[string]PlayerPositionStatistics, error) {
	if !movementSamplingAvailable(manifest, entityOwners) || manifest.ChunkCount == 0 {
		if movementSamplingAvailable(manifest, entityOwners) && manifest.ChunkCount == 0 {
			return nil, ErrIncompletePlayerPositionData
		}
		return map[string]PlayerPositionStatistics{}, nil
	}
	positions := make([]PlayerPosition, 0)
	activeFrames := make(map[string]map[uint32]struct{})
	hasPlayerStates := make(map[string]bool)
	v2States := make(map[uint32]*pbv2.SoldierState)
	units := playerMovementUnits(manifest, entityOwners)
	chunksDir := filepath.Join(e.dataDir, filename, "chunks")
	for index := uint32(0); index < manifest.ChunkCount; index++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		path := filepath.Join(chunksDir, fmt.Sprintf("%04d.pb", index))
		data, err := readMovementChunk(path)
		if errors.Is(err, fs.ErrNotExist) {
			return nil, fmt.Errorf("movement chunk %d: %w", index, ErrIncompletePlayerPositionData)
		}
		if err != nil {
			return nil, fmt.Errorf("read movement chunk %d: %w", index, err)
		}
		if manifest.Version >= 2 {
			var chunk pbv2.Chunk
			if err := proto.Unmarshal(data, &chunk); err != nil {
				return nil, fmt.Errorf("decode movement chunk %d: %w", index, err)
			}
			positions = collectV2MovementSamples(&chunk, manifest, units, entityOwners, v2States, positions, activeFrames, hasPlayerStates)
			continue
		}
		var chunk pbv1.Chunk
		if err := proto.Unmarshal(data, &chunk); err != nil {
			return nil, fmt.Errorf("decode movement chunk %d: %w", index, err)
		}
		for _, frame := range chunk.Frames {
			for _, state := range frame.Entities {
				unit, ok := units[state.EntityId]
				owner := entityOwners[state.EntityId]
				if !ok || frame.FrameNum < unit.StartFrame || frame.FrameNum > unit.EndFrame {
					continue
				}
				if state.IsPlayer {
					hasPlayerStates[owner] = true
					addActivePlayerFrame(activeFrames, owner, frame.FrameNum)
				}
				if isPlayerMovementSample(manifest, unit.StartFrame, frame.FrameNum) {
					positions = append(positions, PlayerPosition{
						EntityID: state.EntityId, Frame: frame.FrameNum, StartFrame: unit.StartFrame,
						X: float64(state.PosX), Y: float64(state.PosY),
					})
				}
			}
		}
	}
	return movementStatistics(manifest, entityOwners, positions, activeFrames, hasPlayerStates), nil
}

// collectV2MovementSamples expands the state changes in a native v2 chunk
// across its timeline. Chunks contain sparse updates and a seed at each
// boundary, so the latest soldier state applies until the next update.
func collectV2MovementSamples(chunk *pbv2.Chunk, manifest *Manifest, units map[uint32]EntityDef, entityOwners map[uint32]string, states map[uint32]*pbv2.SoldierState, positions []PlayerPosition, activeFrames map[string]map[uint32]struct{}, hasPlayerStates map[string]bool) []PlayerPosition {
	updates := make(map[uint32][]*pbv2.SoldierState)
	for _, frame := range chunk.Frames {
		updates[frame.FrameNum] = append(updates[frame.FrameNum], frame.Soldiers...)
	}
	end := uint64(chunk.StartFrame) + uint64(chunk.FrameCount)
	if end > uint64(manifest.EndFrame)+1 {
		end = uint64(manifest.EndFrame) + 1
	}
	for frame := uint64(chunk.StartFrame); frame < end; frame++ {
		frameNum := uint32(frame)
		for _, state := range updates[frameNum] {
			if _, ok := units[state.Id]; ok {
				states[state.Id] = state
			}
		}
		for id, state := range states {
			unit := units[id]
			if frameNum < unit.StartFrame || frameNum > unit.EndFrame {
				continue
			}
			owner := entityOwners[id]
			hasPlayerStates[owner] = true
			if state.IsPlayer {
				addActivePlayerFrame(activeFrames, owner, frameNum)
			}
			if state.Position != nil && isPlayerMovementSample(manifest, unit.StartFrame, frameNum) {
				positions = append(positions, PlayerPosition{
					EntityID: id, Frame: frameNum, StartFrame: unit.StartFrame,
					X: float64(state.Position.X), Y: float64(state.Position.Y),
				})
			}
		}
	}
	return positions
}

func playerMovementUnits(manifest *Manifest, entityOwners map[uint32]string) map[uint32]EntityDef {
	units := make(map[uint32]EntityDef, len(entityOwners))
	for _, entity := range manifest.Entities {
		if entity.Type == "unit" {
			if _, ok := entityOwners[entity.ID]; ok {
				entity.EndFrame = min(entity.EndFrame, manifest.EndFrame)
				units[entity.ID] = entity
			}
		}
	}
	return units
}

func movementSamplingAvailable(manifest *Manifest, entityOwners map[uint32]string) bool {
	return manifest != nil && manifest.CaptureDelayMs > 0 && len(entityOwners) > 0
}

func isPlayerMovementSample(manifest *Manifest, start, frame uint32) bool {
	step := movementSampleStep(manifest.CaptureDelayMs)
	return frame >= start && (frame-start)%step == 0 && frame <= manifest.EndFrame
}

func movementSampleStep(captureDelayMs uint32) uint32 {
	step := uint32(math.Round(5000 / float64(captureDelayMs)))
	if step < 1 {
		return 1
	}
	return step
}

func movementStatistics(manifest *Manifest, entityOwners map[uint32]string, positions []PlayerPosition, activeFrames map[string]map[uint32]struct{}, hasPlayerStates map[string]bool) map[string]PlayerPositionStatistics {
	distance, hasDistance := calculateMovementTotals(manifest, entityOwners, positions)
	result := make(map[string]PlayerPositionStatistics, len(distance)+len(hasPlayerStates))
	for owner, metres := range distance {
		result[owner] = PlayerPositionStatistics{DistanceTraveledMeters: metres, HasDistance: hasDistance[owner]}
	}
	for owner, hasStates := range hasPlayerStates {
		stats := result[owner]
		stats.HasPlayerControlStates = hasStates
		stats.PlayTimeSeconds = float64(len(activeFrames[owner])) * float64(manifest.CaptureDelayMs) / 1000
		result[owner] = stats
	}
	return result
}

func movementTotals(manifest *Manifest, entityOwners map[uint32]string, positions []PlayerPosition) map[string]float64 {
	result, _ := calculateMovementTotals(manifest, entityOwners, positions)
	return result
}

func calculateMovementTotals(manifest *Manifest, entityOwners map[uint32]string, positions []PlayerPosition) (map[string]float64, map[string]bool) {
	owners := make(map[uint32]string, len(entityOwners))
	for _, entity := range manifest.Entities {
		if owner, ok := entityOwners[entity.ID]; ok && entity.Type == "unit" {
			owners[entity.ID] = owner
		}
	}

	type point struct {
		frame    uint32
		start    uint32
		entityID uint32
		x, y     float64
	}
	byPlayer := make(map[string]map[uint32]point)
	for _, position := range positions {
		owner := owners[position.EntityID]
		if owner == "" {
			continue
		}
		points := byPlayer[owner]
		if points == nil {
			points = make(map[uint32]point)
			byPlayer[owner] = points
		}
		current := point{
			frame: position.Frame, start: position.StartFrame, entityID: position.EntityID,
			x: position.X, y: position.Y,
		}
		if previous, ok := points[position.Frame]; !ok || current.start > previous.start || (current.start == previous.start && current.entityID < previous.entityID) {
			points[position.Frame] = current
		}
	}

	result := make(map[string]float64)
	observed := make(map[string]bool)
	step := movementSampleStep(manifest.CaptureDelayMs)
	for owner, points := range byPlayer {
		frames := make([]int, 0, len(points))
		for frame := range points {
			frames = append(frames, int(frame))
		}
		sort.Ints(frames)
		var previous *point
		hasValidSegment := false
		for _, frame := range frames {
			current := points[uint32(frame)]
			if previous != nil && current.entityID == previous.entityID && current.frame-previous.frame == step {
				distance := math.Hypot(current.x-previous.x, current.y-previous.y)
				if distance <= 400 {
					result[owner] += distance
					hasValidSegment = true
				}
			}
			previous = &current
		}
		if !hasValidSegment {
			delete(result, owner)
		} else {
			observed[owner] = true
		}
	}
	return result, observed
}

func addActivePlayerFrame(activeFrames map[string]map[uint32]struct{}, owner string, frame uint32) {
	if activeFrames[owner] == nil {
		activeFrames[owner] = make(map[uint32]struct{})
	}
	activeFrames[owner][frame] = struct{}{}
}

func readMovementChunk(path string) ([]byte, error) {
	if data, err := os.ReadFile(path); err == nil {
		return data, nil
	} else if !errors.Is(err, fs.ErrNotExist) {
		return nil, err
	}
	for _, encoding := range PrecompressEncodings {
		encoded, err := os.ReadFile(path + PrecompressSuffix[encoding])
		if err == nil {
			return decompress(encoding, encoded)
		}
		if !errors.Is(err, fs.ErrNotExist) {
			return nil, err
		}
	}
	return nil, fs.ErrNotExist
}
