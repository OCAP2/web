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
		j := i + 1
		for j < len(snapshots) && snapshots[j].unitID == snapshots[i].unitID && snapshots[j].frame == snapshots[i].frame {
			j++
		}
		snapshot := snapshots[j-1]
		player := owners[snapshot.unitID]

		states := statesByUnit[snapshot.unitID]
		if states == nil {
			states = make(map[uint32]observedMedicalState)
			statesByUnit[snapshot.unitID] = states
		}
		var state observedMedicalState
		_, isDiff := snapshot.payload["diffOf"]
		if isDiff {
			baseFrame, ok := readUint32(snapshot.payload["diffOf"])
			base, found := states[baseFrame]
			if !ok || !found {
				i = j
				continue
			}
			state = applyMedicalDiff(base, snapshot.payload)
		} else {
			state = decodeMedicalKeyframe(snapshot.payload)
		}
		states[snapshot.frame] = state

		isIncapacitated, isKnown := incapacitated(state)
		if isKnown {
			if player.Medical == nil {
				player.Medical = &server.PlayerMedical{}
			}
			player.Medical.Samples++
			if wasIncapacitated, found := previousKnownByUnit[snapshot.unitID]; found && !wasIncapacitated && isIncapacitated {
				player.Medical.Incapacitations++
			}
			previousKnownByUnit[snapshot.unitID] = isIncapacitated
		}
		i = j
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
