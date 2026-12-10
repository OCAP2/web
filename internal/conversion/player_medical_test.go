package conversion

import (
	"testing"

	"github.com/OCAP2/web/internal/server"
	"github.com/OCAP2/web/internal/storage"
	"github.com/stretchr/testify/require"
)

func TestAddPlayerMedicalCountsObservedTransitions(t *testing.T) {
	player := &server.OperationPlayer{}
	owners := map[uint32]*server.OperationPlayer{1: player}
	events := []storage.Event{
		{FrameNum: 0, Type: "medicalSnapshot", Message: `{"unitId":1,"ace":{"unconscious":false},"vanilla":{"incapacitated":false}}`},
		{FrameNum: 10, Type: "medicalSnapshot", Message: `{"unitId":1,"diffOf":0,"set":{"ace":{"unconscious":true}}}`},
		{FrameNum: 20, Type: "medicalSnapshot", Message: `{"unitId":1,"diffOf":10,"set":{"ace":{"heartRate":80},"vanilla":{"lifeState":"INJURED"}}}`},
		{FrameNum: 30, Type: "medicalSnapshot", Message: `{"unitId":1,"diffOf":20,"unset":["ace.unconscious"]}`},
		{FrameNum: 40, Type: "medicalSnapshot", Message: `{"unitId":1,"diffOf":30,"set":{"vanilla":{"incapacitated":true}}}`},
		{FrameNum: 50, Type: "medicalSnapshot", Message: `{"unitId":1,"diffOf":0,"set":{"ace":{"unconscious":true}}}`},
		// Two submissions at one frame are one observed sample. Both name
		// frame 0, so the later one sets the frame's state.
		{FrameNum: 50, Type: "medicalSnapshot", Message: `{"unitId":1,"diffOf":0,"set":{"ace":{"unconscious":false}}}`},
		// A full keyframe may use the vanilla lifeState string instead of the bool.
		{FrameNum: 60, Type: "medicalSnapshot", Message: `{"unitId":1,"vanilla":{"lifeState":"INCAPACITATED"}}`},
	}

	addPlayerMedical(events, owners)

	require.Equal(t, &server.PlayerMedical{Samples: 7, Incapacitations: 3}, player.Medical)
}

func TestAddPlayerMedicalAppliesSameFrameDiffsInRecordedOrder(t *testing.T) {
	player := &server.OperationPlayer{}
	events := []storage.Event{
		{FrameNum: 4, Type: "medicalSnapshot", Message: `{"unitId":1,"ace":{"unconscious":false,"heartRate":70}}`},
		{FrameNum: 5, Type: "medicalSnapshot", Message: `{"unitId":1,"diffOf":4,"set":{"ace":{"unconscious":true}}}`},
		// Capture is slower than medical sampling: the second frame-5
		// submission diffs against the first one at the same frame.
		{FrameNum: 5, Type: "medicalSnapshot", Message: `{"unitId":1,"diffOf":5,"set":{"ace":{"heartRate":40}}}`},
		{FrameNum: 6, Type: "medicalSnapshot", Message: `{"unitId":1,"diffOf":5,"set":{"ace":{"heartRate":45}}}`},
		{FrameNum: 7, Type: "medicalSnapshot", Message: `{"unitId":1,"diffOf":6,"set":{"ace":{"unconscious":false}}}`},
		// An unresolvable submission leaves the frame's earlier one observed.
		{FrameNum: 7, Type: "medicalSnapshot", Message: `{"unitId":1,"diffOf":3,"set":{"ace":{"unconscious":true}}}`},
		{FrameNum: 8, Type: "medicalSnapshot", Message: `{"unitId":1,"diffOf":7,"set":{"ace":{"unconscious":true}}}`},
	}

	addPlayerMedical(events, map[uint32]*server.OperationPlayer{1: player})

	require.Equal(t, &server.PlayerMedical{Samples: 5, Incapacitations: 2}, player.Medical)
}

func TestAddPlayerMedicalUsesTheNamedDiffBase(t *testing.T) {
	player := &server.OperationPlayer{}
	events := []storage.Event{
		{FrameNum: 2, Type: "medicalSnapshot", Message: `{"unitId":1,"vanilla":{"incapacitated":false}}`},
		{FrameNum: 8, Type: "medicalSnapshot", Message: `{"unitId":1,"vanilla":{"incapacitated":true}}`},
		// Compare with frame 2, rather than the intervening frame 8.
		{FrameNum: 10, Type: "medicalSnapshot", Message: `{"unitId":1,"diffOf":2,"set":{"vanilla":{"incapacitated":false}}}`},
		{FrameNum: 12, Type: "medicalSnapshot", Message: `{"unitId":1,"diffOf":11,"set":{"ace":{"unconscious":true}}}`},
		// The missing diff base does not copy frame 10's vanilla state.
		{FrameNum: 14, Type: "medicalSnapshot", Message: `{"unitId":1,"diffOf":12,"set":{"ace":{"unconscious":true}}}`},
	}

	addPlayerMedical(events, map[uint32]*server.OperationPlayer{1: player})

	require.Equal(t, &server.PlayerMedical{Samples: 3, Incapacitations: 1}, player.Medical)
}

func TestAddPlayerMedicalIgnoresInvalidAndUnownedSnapshots(t *testing.T) {
	player := &server.OperationPlayer{}
	owners := map[uint32]*server.OperationPlayer{0: player, 1: player}
	events := []storage.Event{
		{FrameNum: 0, Type: "medicalSnapshot", Message: `{"unitId":0,"ace":{"unconscious":false}}`},
		{FrameNum: 1, Type: "medicalSnapshot", Message: `{"ace":{"unconscious":true}}`},
		{FrameNum: 2, Type: "medicalSnapshot", Message: `{"unitId":1,"ace":{"unconscious":true}}`},
		{FrameNum: 3, Type: "medicalSnapshot", Message: `{"unitId":1,"ace":{"unconscious":false}}`},
		{FrameNum: 4, Type: "medicalSnapshot", Message: `not json`},
		{FrameNum: 5, Type: "medicalSnapshot", Message: `{"unitId":4294967296,"ace":{"unconscious":true}}`},
		{FrameNum: 6, Type: "medicalSnapshot", Message: `{"unitId":2,"ace":{"unconscious":true}}`},
		{FrameNum: 7, Type: "medicalSnapshot", Message: `{"unitId":null,"ace":{"unconscious":true}}`},
		{FrameNum: 8, Type: "killed"},
	}

	addPlayerMedical(events, owners)

	require.Equal(t, &server.PlayerMedical{Samples: 3}, player.Medical)
}

func TestAddPlayerMedicalCountsAcrossOwnedRespawnUnits(t *testing.T) {
	player := &server.OperationPlayer{}
	owners := map[uint32]*server.OperationPlayer{1: player, 2: player}
	events := []storage.Event{
		{FrameNum: 0, Type: "medicalSnapshot", Message: `{"unitId":1,"ace":{"unconscious":false}}`},
		{FrameNum: 2, Type: "medicalSnapshot", Message: `{"unitId":1,"diffOf":0,"set":{"ace":{"unconscious":true}}}`},
		{FrameNum: 3, Type: "medicalSnapshot", Message: `{"unitId":2,"vanilla":{"incapacitated":false}}`},
		{FrameNum: 4, Type: "medicalSnapshot", Message: `{"unitId":2,"vanilla":{"incapacitated":true}}`},
	}

	addPlayerMedical(events, owners)

	require.Equal(t, &server.PlayerMedical{Samples: 4, Incapacitations: 2}, player.Medical)
}

func TestAddPlayerMedicalExcludesUnknownStatesFromSamples(t *testing.T) {
	player := &server.OperationPlayer{}
	events := []storage.Event{
		{FrameNum: 1, Type: "medicalSnapshot", Message: `{"unitId":1,"ace":{"unconscious":"yes"}}`},
		{FrameNum: 2, Type: "medicalSnapshot", Message: `{"unitId":1,"vanilla":{"lifeState":"UNKNOWN"}}`},
		{FrameNum: 3, Type: "medicalSnapshot", Message: `{"unitId":1,"ace":{"unconscious":null}}`},
		{FrameNum: 4, Type: "medicalSnapshot", Message: `{"unitId":1,"diffOf":3,"set":{"ace":{"unconscious":false}}}`},
	}

	addPlayerMedical(events, map[uint32]*server.OperationPlayer{1: player})

	require.Equal(t, &server.PlayerMedical{Samples: 1}, player.Medical)
}

func TestAddPlayerMedicalClearsRemovedSnapshotFields(t *testing.T) {
	player := &server.OperationPlayer{}
	events := []storage.Event{
		{FrameNum: 1, Type: "medicalSnapshot", Message: `{"unitId":1,"ace":{"unconscious":false},"vanilla":{"incapacitated":false,"lifeState":"HEALTHY"}}`},
		{FrameNum: 2, Type: "medicalSnapshot", Message: `{"unitId":1,"diffOf":1,"set":{"ace":null},"unset":["vanilla.incapacitated","vanilla.lifeState"]}`},
		{FrameNum: 3, Type: "medicalSnapshot", Message: `{"unitId":1,"diffOf":1,"set":{"vanilla":null},"unset":["ace"]}`},
		{FrameNum: 4, Type: "medicalSnapshot", Message: `{"unitId":1,"diffOf":1,"unset":["ace","vanilla"]}`},
	}

	addPlayerMedical(events, map[uint32]*server.OperationPlayer{1: player})

	require.Equal(t, &server.PlayerMedical{Samples: 1}, player.Medical)
}
