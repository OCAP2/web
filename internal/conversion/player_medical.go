package conversion

import (
	"bytes"
	"encoding/json"
	"sort"
	"strconv"
	"strings"

	"github.com/OCAP2/web/internal/server"
	"github.com/OCAP2/web/internal/storage"
)

type medicalSnapshot struct {
	unitID  uint32
	frame   uint32
	payload map[string]json.RawMessage
}

type observedMedicalState struct {
	aceUnconscious       *bool
	vanillaIncapacitated *bool
	vanillaLifeState     *bool
}

func addPlayerMedical(events []storage.Event, owners map[uint32]*server.OperationPlayer) {
	snapshots := make([]medicalSnapshot, 0)
	for _, event := range events {
		if event.Type != "medicalSnapshot" {
			continue
		}

		var payload map[string]json.RawMessage
		if err := json.Unmarshal([]byte(event.Message), &payload); err != nil || payload == nil {
			continue
		}
		unitID, ok := readUint32(payload["unitId"])
		if !ok || owners[unitID] == nil {
			continue
		}
		snapshots = append(snapshots, medicalSnapshot{
			unitID:  unitID,
			frame:   event.FrameNum,
			payload: payload,
		})
	}

	sort.SliceStable(snapshots, func(i, j int) bool {
		if snapshots[i].unitID != snapshots[j].unitID {
			return snapshots[i].unitID < snapshots[j].unitID
		}
		return snapshots[i].frame < snapshots[j].frame
	})

	statesByUnit := make(map[uint32]map[uint32]observedMedicalState)
	previousKnownByUnit := make(map[uint32]bool)

	for i := 0; i < len(snapshots); {
		unitID, frame := snapshots[i].unitID, snapshots[i].frame
		states := statesByUnit[unitID]
		if states == nil {
			states = make(map[uint32]observedMedicalState)
			statesByUnit[unitID] = states
		}
		// The addon diffs against its preceding submission, which shares the
		// capture frame when capture is slower than medical sampling. Apply a
		// frame's submissions in recorded order, then count the frame once.
		observed := false
		for ; i < len(snapshots) && snapshots[i].unitID == unitID && snapshots[i].frame == frame; i++ {
			payload := snapshots[i].payload
			if _, isDiff := payload["diffOf"]; !isDiff {
				states[frame] = decodeMedicalKeyframe(payload)
				observed = true
				continue
			}
			baseFrame, ok := readUint32(payload["diffOf"])
			base, found := states[baseFrame]
			if !ok || !found {
				continue
			}
			states[frame] = applyMedicalDiff(base, payload)
			observed = true
		}
		if !observed {
			continue
		}

		isIncapacitated, isKnown := incapacitated(states[frame])
		if isKnown {
			player := owners[unitID]
			if player.Medical == nil {
				player.Medical = &server.PlayerMedical{}
			}
			player.Medical.Samples++
			if wasIncapacitated, found := previousKnownByUnit[unitID]; found && !wasIncapacitated && isIncapacitated {
				player.Medical.Incapacitations++
			}
			previousKnownByUnit[unitID] = isIncapacitated
		}
	}
}

func decodeMedicalKeyframe(payload map[string]json.RawMessage) observedMedicalState {
	var state observedMedicalState
	var ace, vanilla map[string]json.RawMessage
	_ = json.Unmarshal(payload["ace"], &ace)
	_ = json.Unmarshal(payload["vanilla"], &vanilla)
	state.aceUnconscious = readBool(ace["unconscious"])
	state.vanillaIncapacitated = readBool(vanilla["incapacitated"])
	state.vanillaLifeState = lifeStateIncapacitated(vanilla["lifeState"])
	return state
}

func applyMedicalDiff(base observedMedicalState, payload map[string]json.RawMessage) observedMedicalState {
	state := base
	set := make(map[string]json.RawMessage)
	_ = json.Unmarshal(payload["set"], &set)
	if ace, ok := set["ace"]; ok {
		var fields map[string]json.RawMessage
		err := json.Unmarshal(ace, &fields)
		if err != nil || fields == nil {
			state.aceUnconscious = nil
		} else if unconscious, found := fields["unconscious"]; found {
			state.aceUnconscious = readBool(unconscious)
		}
	}
	if vanilla, ok := set["vanilla"]; ok {
		var fields map[string]json.RawMessage
		err := json.Unmarshal(vanilla, &fields)
		if err != nil || fields == nil {
			state.vanillaIncapacitated = nil
			state.vanillaLifeState = nil
		}
		if value, ok := fields["incapacitated"]; ok {
			state.vanillaIncapacitated = readBool(value)
		}
		if value, ok := fields["lifeState"]; ok {
			state.vanillaLifeState = lifeStateIncapacitated(value)
		}
	}
	var unset []string
	_ = json.Unmarshal(payload["unset"], &unset)
	for _, path := range unset {
		switch path {
		case "ace", "ace.unconscious":
			state.aceUnconscious = nil
		case "vanilla":
			state.vanillaIncapacitated = nil
			state.vanillaLifeState = nil
		case "vanilla.incapacitated":
			state.vanillaIncapacitated = nil
		case "vanilla.lifeState":
			state.vanillaLifeState = nil
		}
	}
	return state
}

func readBool(raw json.RawMessage) *bool {
	if bytes.Equal(bytes.TrimSpace(raw), []byte("null")) || len(bytes.TrimSpace(raw)) == 0 {
		return nil
	}
	var value bool
	if err := json.Unmarshal(raw, &value); err != nil {
		return nil
	}
	return &value
}

func lifeStateIncapacitated(raw json.RawMessage) *bool {
	var value string
	if err := json.Unmarshal(raw, &value); err != nil || value == "" {
		return nil
	}
	switch strings.ToUpper(value) {
	case "INCAPACITATED":
		incapacitated := true
		return &incapacitated
	case "HEALTHY", "INJURED", "DEAD":
		incapacitated := false
		return &incapacitated
	default:
		return nil
	}
}

func readUint32(raw json.RawMessage) (uint32, bool) {
	number, err := strconv.ParseUint(strings.TrimSpace(string(raw)), 10, 32)
	return uint32(number), err == nil
}

func incapacitated(state observedMedicalState) (bool, bool) {
	if state.aceUnconscious != nil && *state.aceUnconscious ||
		state.vanillaIncapacitated != nil && *state.vanillaIncapacitated ||
		state.vanillaLifeState != nil && *state.vanillaLifeState {
		return true, true
	}
	if state.aceUnconscious != nil || state.vanillaIncapacitated != nil || state.vanillaLifeState != nil {
		return false, true
	}
	return false, false
}
