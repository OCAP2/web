package storage

import (
	"bytes"
	"context"
	"crypto/sha256"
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
	Stint      uint32
	Frame      uint32
	StartFrame uint32
	X          float64
	Y          float64
}

type playerControlStint struct {
	id     uint32
	start  uint32
	active bool
}

// PlayerPositionStatistics contains only movement and control time with
// recorded evidence.
type PlayerPositionStatistics struct {
	DistanceTraveledMeters float64
	HasDistance            bool
	PlayTimeSeconds        float64
	HasPlayerControlStates bool
}

// EventSides maps frame -> entityID -> recorded side for units involved in
// hit or killed events. Missing entries fall back to the unit's spawn side.
type EventSides map[uint32]map[uint32]string

// FrameRange is an inclusive span of frames with the same recorded control:
// a player's when Player is set, AI's otherwise.
type FrameRange struct {
	Start, End uint32
	Player     bool
}

// PlayerControl maps a unit to the ascending frame ranges in which its state
// carried a control flag. Frames outside them have no recorded control.
type PlayerControl map[uint32][]FrameRange

// add records the control flag of the unit's state at frame. Frames of one
// unit arrive in ascending order.
func (c PlayerControl) add(entityID, frame uint32, player bool) {
	ranges := c[entityID]
	if n := len(ranges); n > 0 && ranges[n-1].Player == player && frame <= ranges[n-1].End+1 {
		ranges[n-1].End = max(ranges[n-1].End, frame)
		return
	}
	c[entityID] = append(ranges, FrameRange{Start: frame, End: frame, Player: player})
}

// At reports whether a player controlled the unit at frame. known is false
// when the unit's state at that frame carried no control flag, even if other
// frames did.
func (c PlayerControl) At(entityID, frame uint32) (controlled, known bool) {
	ranges := c[entityID]
	i := sort.Search(len(ranges), func(i int) bool { return ranges[i].End >= frame })
	if i < len(ranges) && ranges[i].Start <= frame {
		return ranges[i].Player, true
	}
	return false, false
}

// FrameSpan is the first and the last of a set of frames.
type FrameSpan struct {
	First, Last uint32
}

// PlayerSightings maps a player unit to when its player was seen in it: the
// first and last frame with a position of the unit, as positions are drawn,
// other than those whose control flag says AI had it.
type PlayerSightings map[uint32]FrameSpan

func (s PlayerSightings) add(entityID, frame uint32) {
	span, seen := s[entityID]
	if !seen {
		span.First = frame
	}
	s[entityID] = FrameSpan{First: min(span.First, frame), Last: max(span.Last, frame)}
}

// PlayerTelemetry holds player movement/control statistics, the frames each
// player unit was under player control and seen in, and event-frame unit
// sides sampled together in a single streaming pass over the recording.
type PlayerTelemetry struct {
	Movement   map[string]PlayerPositionStatistics
	EventSides EventSides
	Control    PlayerControl
	Sightings  PlayerSightings
}

// ReadPlayerPositionSamples reads only the roughly five-second position samples
// for player entity IDs in entityOwners. Missing or incomplete chunk data yields
// no movement totals. JSON is streamed entity by entity.
func (e *JSONEngine) ReadPlayerPositionSamples(ctx context.Context, filename string, manifest *Manifest, entityOwners map[uint32]string) (map[string]PlayerPositionStatistics, error) {
	if !movementSamplingAvailable(manifest, entityOwners) {
		return map[string]PlayerPositionStatistics{}, nil
	}
	telemetry, err := e.ReadPlayerTelemetry(ctx, filename, manifest, entityOwners)
	if err != nil {
		return nil, err
	}
	return telemetry.Movement, nil
}

// ReadPlayerTelemetry streams a JSON recording once to collect player movement,
// active control frames, and event-frame unit sides for hit and killed events.
func (e *JSONEngine) ReadPlayerTelemetry(ctx context.Context, filename string, manifest *Manifest, entityOwners map[uint32]string) (PlayerTelemetry, error) {
	return readJSONPlayerTelemetry(ctx, e.jsonPaths(filename), manifest, entityOwners)
}

// ReadJSONPlayerTelemetry reads the same copy selected by StreamManifestWithPath.
func ReadJSONPlayerTelemetry(ctx context.Context, path string, manifest *Manifest, entityOwners map[uint32]string) (PlayerTelemetry, error) {
	return readJSONPlayerTelemetry(ctx, []string{path}, manifest, entityOwners)
}

func readJSONPlayerTelemetry(ctx context.Context, paths []string, manifest *Manifest, entityOwners map[uint32]string) (PlayerTelemetry, error) {
	wantMovement := movementSamplingAvailable(manifest, entityOwners)
	wantedByEntity, _ := wantedCombatSides(manifest)
	if len(entityOwners) == 0 && len(wantedByEntity) == 0 {
		return PlayerTelemetry{Movement: map[string]PlayerPositionStatistics{}}, nil
	}
	positions := make([]PlayerPosition, 0)
	activeFrames := make(map[string]map[uint32]struct{})
	hasPlayerStates := make(map[string]bool)
	eventSides := make(EventSides)
	control := make(PlayerControl)
	sightings := make(PlayerSightings)
	var firstErr error
	for _, path := range paths {
		positions = positions[:0]
		clear(activeFrames)
		clear(hasPlayerStates)
		clear(eventSides)
		clear(control)
		clear(sightings)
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
				if getString(entity, "type") != "unit" {
					return nil
				}
				id := getUint32(entity, "id")
				owner, isOwned := entityOwners[id]
				wantedFrames := wantedByEntity[id]
				if !isOwned && len(wantedFrames) == 0 {
					return nil
				}
				start := getUint32(entity, "startFrameNum")
				raw, ok := entity["positions"].([]interface{})
				if !ok {
					return nil
				}
				var stint playerControlStint
				var fallbackStint playerControlStint
				fallbackPositions := make([]PlayerPosition, 0)
				hasPlayerControl := false
				var previous uint32
				visited := false
				if err := parser.visitEntityPositions(raw, start, "unit", func(pos EntityPosition) error {
					if err := ctx.Err(); err != nil {
						return err
					}
					// An empty row is a disconnected frame, as a native break
					// state is: control after it starts a new stint.
					if visited && pos.FrameNum != previous+1 {
						stint.active = false
						fallbackStint.active = false
					}
					previous, visited = pos.FrameNum, true
					if pos.FrameNum < start || pos.FrameNum > manifest.EndFrame {
						return nil
					}
					if _, wantSide := wantedFrames[pos.FrameNum]; wantSide && pos.Side != "" {
						recordEventSide(eventSides, pos.FrameNum, id, pos.Side)
					}
					// Control credits events and shots, so it is read without
					// the capture interval that movement needs.
					if isOwned && pos.HasPlayerFlag {
						control.add(id, pos.FrameNum, pos.IsPlayer)
					}
					if isOwned && pos.hasCoordinates && (pos.IsPlayer || !pos.HasPlayerFlag) {
						sightings.add(id, pos.FrameNum)
					}
					if !wantMovement || !isOwned {
						return nil
					}
					if pos.HasPlayerFlag {
						fallbackStint.active = false
						hasPlayerStates[owner] = true
						if !pos.IsPlayer {
							stint.active = false
							return nil
						}
						hasPlayerControl = true
						addActivePlayerFrame(activeFrames, owner, pos.FrameNum)
						if !stint.active {
							stint.id++
							stint.start = pos.FrameNum
							stint.active = true
						}
						if !pos.hasCoordinates || !isPlayerMovementSample(manifest, stint.start, pos.FrameNum) {
							return nil
						}
						positions = append(positions, PlayerPosition{
							EntityID: id, Stint: stint.id, Frame: pos.FrameNum, StartFrame: stint.start,
							X: float64(pos.PosX), Y: float64(pos.PosY),
						})
						return nil
					}
					stint.active = false
					if !fallbackStint.active {
						fallbackStint.id++
						fallbackStint.start = pos.FrameNum
						fallbackStint.active = true
					}
					if !pos.hasCoordinates || !isPlayerMovementSample(manifest, fallbackStint.start, pos.FrameNum) {
						return nil
					}
					fallbackPositions = append(fallbackPositions, PlayerPosition{
						EntityID: id, Stint: fallbackStint.id, Frame: pos.FrameNum, StartFrame: fallbackStint.start,
						X: float64(pos.PosX), Y: float64(pos.PosY),
					})
					return nil
				}); err != nil {
					return err
				}
				if !hasPlayerControl {
					positions = append(positions, fallbackPositions...)
				}
				return nil
			},
		})
		closeErr := reader.Close()
		if err == nil {
			err = closeErr
		}
		if err == nil {
			movement := map[string]PlayerPositionStatistics{}
			if wantMovement {
				movement = movementStatistics(manifest, entityOwners, positions, activeFrames, hasPlayerStates)
			}
			return PlayerTelemetry{Movement: movement, EventSides: eventSides, Control: control, Sightings: sightings}, nil
		}
		if firstErr == nil {
			firstErr = err
		}
	}
	if firstErr != nil {
		return PlayerTelemetry{}, firstErr
	}
	return PlayerTelemetry{Movement: map[string]PlayerPositionStatistics{}}, nil
}

// ReadPlayerPositionSamples reads player states one protobuf chunk at a time.
// The raw chunk is authoritative, and every declared chunk must be readable
// before movement totals are reported.
func (e *ProtobufEngine) ReadPlayerPositionSamples(ctx context.Context, filename string, manifest *Manifest, entityOwners map[uint32]string) (map[string]PlayerPositionStatistics, error) {
	if !movementSamplingAvailable(manifest, entityOwners) {
		return map[string]PlayerPositionStatistics{}, nil
	}
	telemetry, err := e.ReadPlayerTelemetry(ctx, filename, manifest, entityOwners)
	if err != nil {
		return nil, err
	}
	return telemetry.Movement, nil
}

// ReadPlayerTelemetry reads protobuf chunks once to collect player movement,
// active control frames, and event-frame unit sides for hit and killed events.
// Every declared chunk is validated for identity and frame range before results
// are returned.
func (e *ProtobufEngine) ReadPlayerTelemetry(ctx context.Context, filename string, manifest *Manifest, entityOwners map[uint32]string, artifacts ...*PlayerIndexArtifacts) (PlayerTelemetry, error) {
	if err := validateNativeChunkDigests(manifest); err != nil {
		return PlayerTelemetry{}, err
	}
	wantMovement := movementSamplingAvailable(manifest, entityOwners)
	wantedByEntity, wantedByFrame := wantedCombatSides(manifest)
	if len(entityOwners) == 0 && len(wantedByEntity) == 0 {
		return PlayerTelemetry{Movement: map[string]PlayerPositionStatistics{}}, nil
	}
	if manifest.ChunkCount == 0 {
		if !wantMovement && len(wantedByEntity) == 0 {
			// Without chunks there is no control to read.
			return PlayerTelemetry{Movement: map[string]PlayerPositionStatistics{}}, nil
		}
		return PlayerTelemetry{}, ErrIncompletePlayerPositionData
	}
	positions := make([]PlayerPosition, 0)
	v1FallbackPositions := make([]PlayerPosition, 0)
	v1HasControl := make(map[uint32]bool)
	v1LastStateFrame := make(map[uint32]uint32)
	v1HasLastState := make(map[uint32]bool)
	stints := make(map[uint32]playerControlStint)
	v1FallbackStints := make(map[uint32]playerControlStint)
	activeFrames := make(map[string]map[uint32]struct{})
	hasPlayerStates := make(map[string]bool)
	eventSides := make(EventSides)
	control := make(PlayerControl)
	sightings := make(PlayerSightings)
	v2States := make(map[uint32]*pbv2.SoldierState)
	units := playerMovementUnits(manifest, entityOwners)
	trackedUnits := trackedTelemetryUnits(manifest, units, wantedByEntity)
	chunksDir := filepath.Join(e.dataDir, filename, "chunks")
	for index := uint32(0); index < manifest.ChunkCount; index++ {
		if err := ctx.Err(); err != nil {
			return PlayerTelemetry{}, err
		}
		name := fmt.Sprintf("%04d.pb", index)
		path := filepath.Join(chunksDir, name)
		data, err := readMovementChunk(path, func(suffix string, diskBytes, data []byte) {
			if len(artifacts) != 0 {
				tracker := artifacts[0]
				relative := "chunks/" + name
				// A restored manifest can supply digests a previous parse lacked.
				// Compare those chunks to the saved byte baselines as well.
				if _, observed := tracker.previous[relative]; observed || len(manifest.ChunkSHA256) == 0 {
					tracker.record(indexArtifact(relative, relative+suffix, diskBytes, data), data)
				}
			}
		})
		if errors.Is(err, fs.ErrNotExist) {
			return PlayerTelemetry{}, fmt.Errorf("movement chunk %d: %w", index, ErrIncompletePlayerPositionData)
		}
		if err != nil {
			return PlayerTelemetry{}, fmt.Errorf("read movement chunk %d: %w", index, err)
		}
		if err := checkChunkDigest(index, data, manifest); err != nil {
			return PlayerTelemetry{}, err
		}
		if manifest.Version >= 2 {
			var chunk pbv2.Chunk
			if err := proto.Unmarshal(data, &chunk); err != nil {
				return PlayerTelemetry{}, fmt.Errorf("decode movement chunk %d: %w", index, err)
			}
			if err := validateMovementChunk(index, data, chunk.Index, chunk.StartFrame, chunk.FrameCount, manifest); err != nil {
				return PlayerTelemetry{}, err
			}
			positions = collectV2TelemetrySamples(&chunk, manifest, units, trackedUnits, entityOwners, wantedByFrame, v2States, stints, positions, activeFrames, hasPlayerStates, eventSides, control, sightings)
			continue
		}
		var chunk pbv1.Chunk
		if err := proto.Unmarshal(data, &chunk); err != nil {
			return PlayerTelemetry{}, fmt.Errorf("decode movement chunk %d: %w", index, err)
		}
		if err := validateV1ChunkLayout(index, data, &chunk, manifest); err != nil {
			return PlayerTelemetry{}, err
		}
		for _, frame := range chunk.Frames {
			for _, state := range frame.Entities {
				if _, wantSide := wantedByEntity[state.EntityId][frame.FrameNum]; wantSide && state.Side != "" {
					recordEventSide(eventSides, frame.FrameNum, state.EntityId, state.Side)
				}
				unit, ok := units[state.EntityId]
				owner := entityOwners[state.EntityId]
				// A row without the flag records no control, as in JSON.
				hasControl := state.IsPlayer || (unit.PlayerControlRecorded && !state.PlayerFlagMissing)
				// The stored bounds can be wrong, so sightings do not use them.
				if ok && !state.PositionMissing && frame.FrameNum <= manifest.EndFrame && (state.IsPlayer || !hasControl) {
					sightings.add(state.EntityId, frame.FrameNum)
				}
				if !ok || frame.FrameNum < unit.StartFrame || frame.FrameNum > unit.EndFrame {
					continue
				}
				if hasControl {
					control.add(state.EntityId, frame.FrameNum, state.IsPlayer)
				}
				if !wantMovement {
					continue
				}
				if v1HasLastState[state.EntityId] && frame.FrameNum > v1LastStateFrame[state.EntityId] &&
					frame.FrameNum-v1LastStateFrame[state.EntityId] > 1 {
					st := stints[state.EntityId]
					st.active = false
					stints[state.EntityId] = st
					fallback := v1FallbackStints[state.EntityId]
					fallback.active = false
					v1FallbackStints[state.EntityId] = fallback
				}
				v1LastStateFrame[state.EntityId] = frame.FrameNum
				v1HasLastState[state.EntityId] = true
				if state.IsPlayer {
					v1HasControl[state.EntityId] = true
					hasPlayerStates[owner] = true
					addActivePlayerFrame(activeFrames, owner, frame.FrameNum)
					st := stints[state.EntityId]
					if !st.active {
						st.id++
						st.start = frame.FrameNum
						st.active = true
						stints[state.EntityId] = st
					}
					if !state.PositionMissing && isPlayerMovementSample(manifest, st.start, frame.FrameNum) {
						positions = append(positions, PlayerPosition{
							EntityID: state.EntityId, Stint: st.id, Frame: frame.FrameNum, StartFrame: st.start,
							X: float64(state.PosX), Y: float64(state.PosY),
						})
					}
				} else if hasControl {
					// The row carried the flag: AI controlled the unit.
					hasPlayerStates[owner] = true
					fallback := v1FallbackStints[state.EntityId]
					fallback.active = false
					v1FallbackStints[state.EntityId] = fallback
					st := stints[state.EntityId]
					st.active = false
					stints[state.EntityId] = st
				} else {
					st := stints[state.EntityId]
					st.active = false
					stints[state.EntityId] = st
					fallback := v1FallbackStints[state.EntityId]
					if !fallback.active {
						fallback.id++
						fallback.start = frame.FrameNum
						fallback.active = true
						v1FallbackStints[state.EntityId] = fallback
					}
					if !state.PositionMissing && isPlayerMovementSample(manifest, fallback.start, frame.FrameNum) {
						v1FallbackPositions = append(v1FallbackPositions, PlayerPosition{
							EntityID: state.EntityId, Stint: fallback.id, Frame: frame.FrameNum, StartFrame: fallback.start,
							X: float64(state.PosX), Y: float64(state.PosY),
						})
					}
				}
			}
		}
	}
	for _, pos := range v1FallbackPositions {
		if !v1HasControl[pos.EntityID] {
			positions = append(positions, pos)
		}
	}
	movement := map[string]PlayerPositionStatistics{}
	if wantMovement {
		movement = movementStatistics(manifest, entityOwners, positions, activeFrames, hasPlayerStates)
	}
	return PlayerTelemetry{Movement: movement, EventSides: eventSides, Control: control, Sightings: sightings}, nil
}

func validateNativeChunkDigests(manifest *Manifest) error {
	if manifest == nil || len(manifest.ChunkSHA256) == 0 {
		return nil
	}
	if manifest.Version < 2 || len(manifest.ChunkSHA256) != int(manifest.ChunkCount) {
		return fmt.Errorf("native chunk digest table does not match the manifest: %w", ErrIncompletePlayerPositionData)
	}
	for _, digest := range manifest.ChunkSHA256 {
		if len(digest) != sha256.Size {
			return fmt.Errorf("native chunk digest has invalid length: %w", ErrIncompletePlayerPositionData)
		}
	}
	return nil
}

// checkChunkDigest compares a chunk with the digest a native manifest
// records for it, when it records one: a chunk cut short can still decode,
// as a prefix of fewer frames. validateNativeChunkDigests has checked the
// table.
func checkChunkDigest(index uint32, data []byte, manifest *Manifest) error {
	if len(manifest.ChunkSHA256) == 0 {
		return nil
	}
	digest := sha256.Sum256(data)
	if !bytes.Equal(digest[:], manifest.ChunkSHA256[index]) {
		return fmt.Errorf("movement chunk %d: digest mismatch: %w", index, ErrIncompletePlayerPositionData)
	}
	return nil
}

func validateV1ChunkLayout(index uint32, data []byte, chunk *pbv1.Chunk, manifest *Manifest) error {
	if err := validateMovementChunk(index, data, chunk.Index, chunk.StartFrame, chunk.FrameCount, manifest); err != nil {
		return err
	}
	if !denseV1Frames(chunk) {
		return fmt.Errorf("movement chunk %d: %w", index, ErrIncompletePlayerPositionData)
	}
	return nil
}

// denseV1Frames reports whether a v1 chunk holds the record of every frame it
// declares. Both v1 converters write each frame in order, with or without
// entities, after the chunk header, so a chunk truncated between frame records
// keeps a header that passes validateMovementChunk.
func denseV1Frames(chunk *pbv1.Chunk) bool {
	if uint64(len(chunk.Frames)) != uint64(chunk.FrameCount) {
		return false
	}
	for i, frame := range chunk.Frames {
		if uint64(frame.FrameNum) != uint64(chunk.StartFrame)+uint64(i) {
			return false
		}
	}
	return true
}

func validateMovementChunk(index uint32, data []byte, chunkIndex, startFrame, frameCount uint32, manifest *Manifest) error {
	if len(data) == 0 || chunkIndex != index || frameCount == 0 {
		return fmt.Errorf("movement chunk %d: %w", index, ErrIncompletePlayerPositionData)
	}
	if manifest.ChunkSize > 0 {
		expectedStart := uint64(index) * uint64(manifest.ChunkSize)
		totalFrames := uint64(manifest.EndFrame) + 1
		expectedFrames := uint64(manifest.ChunkSize)
		if expectedStart < totalFrames && totalFrames-expectedStart < expectedFrames {
			expectedFrames = totalFrames - expectedStart
		}
		// Before schema v1 renamed frame_count to end_frame, writers persisted
		// an exclusive bound on the same wire field. Its final chunk has one
		// fewer frame. The v1 dense-frame check verifies the header's count.
		if manifest.Version == 1 && expectedStart < uint64(manifest.EndFrame) && totalFrames-expectedStart <= uint64(manifest.ChunkSize) {
			expectedFrames--
		}
		if uint64(startFrame) != expectedStart || uint64(frameCount) < expectedFrames || uint64(frameCount) > uint64(manifest.ChunkSize) {
			return fmt.Errorf("movement chunk %d: %w", index, ErrIncompletePlayerPositionData)
		}
	}
	return nil
}

// collectV2TelemetrySamples expands the state changes in a native v2 chunk
// across its timeline. Chunks contain sparse updates and a seed at each
// boundary, so the latest soldier state applies until the next update or a
// disconnect break.
func collectV2TelemetrySamples(chunk *pbv2.Chunk, manifest *Manifest, units, trackedUnits map[uint32]EntityDef, entityOwners map[uint32]string, wantedByFrame map[uint32]map[uint32]struct{}, states map[uint32]*pbv2.SoldierState, stints map[uint32]playerControlStint, positions []PlayerPosition, activeFrames map[string]map[uint32]struct{}, hasPlayerStates map[string]bool, eventSides EventSides, control PlayerControl, sightings PlayerSightings) []PlayerPosition {
	updates := make(map[uint32][]*pbv2.SoldierState)
	for _, frame := range chunk.Frames {
		updates[frame.FrameNum] = append(updates[frame.FrameNum], frame.Soldiers...)
	}
	wantMovement := movementSamplingAvailable(manifest, entityOwners)
	end := uint64(chunk.StartFrame) + uint64(chunk.FrameCount)
	if end > uint64(manifest.EndFrame)+1 {
		end = uint64(manifest.EndFrame) + 1
	}
	for frame := uint64(chunk.StartFrame); frame < end; frame++ {
		frameNum := uint32(frame)
		// Break carry-forward right after a unit's recorded EndFrame so
		// already-stored recordings with an earlier disconnect deletion do not
		// carry across the disconnected gap while still allowing later resumed
		// states for the same ID to register.
		for id := range states {
			if unit, ok := trackedUnits[id]; ok && frameNum == unit.EndFrame+1 {
				delete(states, id)
				st := stints[id]
				st.active = false
				stints[id] = st
			}
		}
		for _, state := range updates[frameNum] {
			if _, ok := trackedUnits[state.Id]; !ok {
				continue
			}
			if isV2DisconnectBreak(state) {
				if owner, ok := entityOwners[state.Id]; ok && wantMovement {
					hasPlayerStates[owner] = true
				}
				delete(states, state.Id)
				st := stints[state.Id]
				st.active = false
				stints[state.Id] = st
				continue
			}
			states[state.Id] = state
		}
		for id := range wantedByFrame[frameNum] {
			if state := states[id]; state != nil && state.Side != "" {
				recordEventSide(eventSides, frameNum, id, state.Side)
			}
		}
		for id, state := range states {
			if _, ok := units[id]; !ok {
				continue
			}
			control.add(id, frameNum, state.IsPlayer)
			if state.IsPlayer && state.Position != nil {
				sightings.add(id, frameNum)
			}
			if !wantMovement {
				continue
			}
			owner := entityOwners[id]
			hasPlayerStates[owner] = true
			if !state.IsPlayer {
				st := stints[id]
				st.active = false
				stints[id] = st
				continue
			}
			addActivePlayerFrame(activeFrames, owner, frameNum)
			st := stints[id]
			if !st.active {
				st.id++
				st.start = frameNum
				st.active = true
				stints[id] = st
			}
			if state.Position != nil && isPlayerMovementSample(manifest, st.start, frameNum) {
				positions = append(positions, PlayerPosition{
					EntityID: id, Stint: st.id, Frame: frameNum, StartFrame: st.start,
					X: float64(state.Position.X), Y: float64(state.Position.Y),
				})
			}
		}
	}
	return positions
}

func isV2DisconnectBreak(state *pbv2.SoldierState) bool {
	return !state.IsPlayer && state.Position == nil && state.Lifestate == 0 && state.Side == "" &&
		state.Name == "" && state.VehicleId == 0 && !state.InVehicle && state.Bearing == 0 &&
		state.GroupName == "" && state.Role == "" && state.Scores == nil
}

func wantedCombatSides(manifest *Manifest) (map[uint32]map[uint32]struct{}, map[uint32]map[uint32]struct{}) {
	byEntity := make(map[uint32]map[uint32]struct{})
	byFrame := make(map[uint32]map[uint32]struct{})
	if manifest == nil {
		return byEntity, byFrame
	}
	units := make(map[uint32]EntityDef, len(manifest.Entities))
	for _, entity := range manifest.Entities {
		if entity.Type == "unit" {
			entity.EndFrame = min(entity.EndFrame, manifest.EndFrame)
			units[entity.ID] = entity
		}
	}
	for _, event := range manifest.Events {
		if event.Type != "hit" && event.Type != "killed" {
			continue
		}
		for _, id := range []uint32{event.SourceID, event.TargetID} {
			unit, ok := units[id]
			// Older native recordings can retain a later join StartFrame or an
			// earlier deletion EndFrame when states exist on both sides of a
			// reconnect; trust recorded chunk samples instead of stale bounds.
			if !ok || (manifest.Version < 2 && event.FrameNum < unit.StartFrame) || event.FrameNum > manifest.EndFrame {
				continue
			}
			if byEntity[id] == nil {
				byEntity[id] = make(map[uint32]struct{})
			}
			byEntity[id][event.FrameNum] = struct{}{}
			if byFrame[event.FrameNum] == nil {
				byFrame[event.FrameNum] = make(map[uint32]struct{})
			}
			byFrame[event.FrameNum][id] = struct{}{}
		}
	}
	return byEntity, byFrame
}

func trackedTelemetryUnits(manifest *Manifest, playerUnits map[uint32]EntityDef, wantedByEntity map[uint32]map[uint32]struct{}) map[uint32]EntityDef {
	tracked := make(map[uint32]EntityDef, len(playerUnits)+len(wantedByEntity))
	for id, unit := range playerUnits {
		tracked[id] = unit
	}
	for _, entity := range manifest.Entities {
		if entity.Type == "unit" {
			if _, ok := wantedByEntity[entity.ID]; ok {
				entity.EndFrame = min(entity.EndFrame, manifest.EndFrame)
				tracked[entity.ID] = entity
			}
		}
	}
	return tracked
}

func recordEventSide(sides EventSides, frame, entityID uint32, side string) {
	atFrame := sides[frame]
	if atFrame == nil {
		atFrame = make(map[uint32]string)
		sides[frame] = atFrame
	}
	atFrame[entityID] = side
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
		frame uint32
		start uint32
		x, y  float64
	}
	type stintKey struct {
		entityID uint32
		stint    uint32
	}
	type segment struct {
		from, to uint32
		start    uint32
		entityID uint32
		distance float64
	}

	byPlayerStint := make(map[string]map[stintKey]map[uint32]point)
	for _, position := range positions {
		owner := owners[position.EntityID]
		if owner == "" {
			continue
		}
		stints := byPlayerStint[owner]
		if stints == nil {
			stints = make(map[stintKey]map[uint32]point)
			byPlayerStint[owner] = stints
		}
		key := stintKey{entityID: position.EntityID, stint: position.Stint}
		points := stints[key]
		if points == nil {
			points = make(map[uint32]point)
			stints[key] = points
		}
		points[position.Frame] = point{
			frame: position.Frame, start: position.StartFrame,
			x: position.X, y: position.Y,
		}
	}

	result := make(map[string]float64)
	observed := make(map[string]bool)
	step := movementSampleStep(manifest.CaptureDelayMs)
	for owner, stints := range byPlayerStint {
		var segments []segment
		for key, points := range stints {
			frames := make([]int, 0, len(points))
			for frame := range points {
				frames = append(frames, int(frame))
			}
			sort.Ints(frames)
			for i := 1; i < len(frames); i++ {
				prev := points[uint32(frames[i-1])]
				curr := points[uint32(frames[i])]
				if curr.frame-prev.frame != step {
					continue
				}
				distance := math.Hypot(curr.x-prev.x, curr.y-prev.y)
				if distance <= 400 {
					segments = append(segments, segment{
						from: prev.frame, to: curr.frame, start: curr.start, entityID: key.entityID, distance: distance,
					})
				}
			}
		}
		// Prefer replacement slots (later StartFrame), tie-breaking by lower entityID.
		sort.Slice(segments, func(i, j int) bool {
			if segments[i].start != segments[j].start {
				return segments[i].start > segments[j].start
			}
			if segments[i].entityID != segments[j].entityID {
				return segments[i].entityID < segments[j].entityID
			}
			return segments[i].from < segments[j].from
		})
		var accepted []segment
		for _, seg := range segments {
			overlaps := false
			for _, kept := range accepted {
				if seg.from < kept.to && kept.from < seg.to {
					overlaps = true
					break
				}
			}
			if overlaps {
				continue
			}
			accepted = append(accepted, seg)
			result[owner] += seg.distance
		}
		if len(accepted) > 0 {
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

func readMovementChunk(path string, observe ...func(string, []byte, []byte)) ([]byte, error) {
	if data, err := os.ReadFile(path); err == nil {
		if len(observe) != 0 {
			observe[0]("", data, data)
		}
		return data, nil
	} else if !errors.Is(err, fs.ErrNotExist) {
		return nil, err
	}
	for _, encoding := range PrecompressEncodings {
		suffix := PrecompressSuffix[encoding]
		encoded, err := os.ReadFile(path + suffix)
		if err == nil {
			data, err := decompress(encoding, encoded)
			if err == nil && len(observe) != 0 {
				observe[0](suffix, encoded, data)
			}
			return data, err
		}
		if !errors.Is(err, fs.ErrNotExist) {
			return nil, err
		}
	}
	return nil, fs.ErrNotExist
}
