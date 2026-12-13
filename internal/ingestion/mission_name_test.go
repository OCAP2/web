package ingestion

import (
	"context"
	"strings"
	"testing"

	"github.com/OCAP2/extension/v5/pkg/core"
	"github.com/OCAP2/web/internal/storage"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestDisplayMissionName(t *testing.T) {
	assert.Equal(t, "", DisplayMissionName(nil))
	assert.Equal(t, "Operation Alpha", DisplayMissionName(&core.Mission{
		MissionName:  "op_alpha_v1",
		BriefingName: "Operation Alpha",
	}))
	assert.Equal(t, "Operation Bravo", DisplayMissionName(&core.Mission{
		MissionName:  "op_bravo_v1",
		BriefingName: "op_bravo_v1",
		OnLoadName:   "Operation Bravo",
	}))
	assert.Equal(t, "op_charlie_v1", DisplayMissionName(&core.Mission{
		MissionName: "op_charlie_v1",
	}))
}

func TestSession_UsesResolvedDisplayMissionNameForV1(t *testing.T) {
	s := NewSession()
	s.SetMission(&core.Mission{
		MissionName:  "op_delta_v1",
		BriefingName: "Operation Delta",
		CaptureDelay: 1,
	}, &core.World{WorldName: "altis"})

	v1 := s.ToV1JSON()
	assert.Equal(t, "Operation Delta", v1["missionName"])

	dir := t.TempDir()
	filename, err := s.WriteJSONGz(dir)
	require.NoError(t, err)
	assert.True(t, strings.HasPrefix(filename, "Operation_Delta_"), "got %q", filename)

	manifest, err := storage.NewJSONEngine(dir).GetManifest(context.Background(), filename)
	require.NoError(t, err)
	assert.Equal(t, "Operation Delta", manifest.MissionName)
}

func TestMakeFilename_BoundsLengthAndSanitizesLeadingDots(t *testing.T) {
	longTitle := strings.Repeat("Operation_Dunes_", 16) // 256 bytes
	fn := MakeFilename(longTitle)
	assert.LessOrEqual(t, len(fn), maxFilenamePrefix+len("_20060102_150405"))
	assert.True(t, strings.HasPrefix(fn, longTitle[:maxFilenamePrefix]+"_"))

	dotted := MakeFilename("...hidden_op")
	assert.True(t, strings.HasPrefix(dotted, "hidden_op_"), "got %q", dotted)

	onlyDots := MakeFilename("...")
	assert.True(t, strings.HasPrefix(onlyDots, "unknown_"), "got %q", onlyDots)
}
