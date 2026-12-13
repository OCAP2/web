package storage

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	pbv2 "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/proto"
)

func TestResolveMissionName(t *testing.T) {
	cases := []struct {
		name         string
		missionName  string
		briefingName string
		onLoadName   string
		want         string
	}{
		{
			name:         "distinct briefingName wins over PBO missionName",
			missionName:  "op_alpha_v1",
			briefingName: "Operation Alpha",
			onLoadName:   "",
			want:         "Operation Alpha",
		},
		{
			name:         "distinct briefingName wins over onLoadName",
			missionName:  "op_alpha_v1",
			briefingName: "Operation Alpha",
			onLoadName:   "Operation Alpha Loading",
			want:         "Operation Alpha",
		},
		{
			name:         "onLoadName wins when briefingName equals PBO missionName",
			missionName:  "op_bravo_v2",
			briefingName: "op_bravo_v2",
			onLoadName:   "Operation Bravo",
			want:         "Operation Bravo",
		},
		{
			name:         "onLoadName wins when briefingName is empty",
			missionName:  "op_charlie_v1",
			briefingName: "",
			onLoadName:   "Operation Charlie",
			want:         "Operation Charlie",
		},
		{
			name:         "whitespace-only briefingName falls through to onLoadName",
			missionName:  "op_delta_v1",
			briefingName: "   ",
			onLoadName:   "  Operation Delta  ",
			want:         "Operation Delta",
		},
		{
			name:         "falls back to PBO missionName when briefingName matches and onLoadName is empty",
			missionName:  "op_echo_v1",
			briefingName: "op_echo_v1",
			onLoadName:   "",
			want:         "op_echo_v1",
		},
		{
			name:         "falls back to PBO missionName when both display names are empty",
			missionName:  "op_foxtrot_v1",
			briefingName: "",
			onLoadName:   "",
			want:         "op_foxtrot_v1",
		},
		{
			name:         "uses briefingName when missionName is empty",
			missionName:  "",
			briefingName: "Operation Golf",
			onLoadName:   "",
			want:         "Operation Golf",
		},
		{
			name:         "uses onLoadName when missionName and briefingName are empty",
			missionName:  "",
			briefingName: "",
			onLoadName:   "Operation Hotel",
			want:         "Operation Hotel",
		},
		{
			name:         "all empty returns empty",
			missionName:  " ",
			briefingName: " ",
			onLoadName:   " ",
			want:         "",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			assert.Equal(t, tc.want, ResolveMissionName(tc.missionName, tc.briefingName, tc.onLoadName))
		})
	}
}

func TestReadV2Manifest_ResolvesMissionDisplayName(t *testing.T) {
	t.Run("prefers briefingName over PBO missionName", func(t *testing.T) {
		raw, err := proto.Marshal(&pbv2.Manifest{
			Version: 2,
			Mission: &pbv2.MissionMeta{
				MissionName:  "op_alpha_v1",
				BriefingName: "Operation Alpha",
			},
		})
		require.NoError(t, err)

		m, err := readV2Manifest(raw)
		require.NoError(t, err)
		assert.Equal(t, "Operation Alpha", m.MissionName)
	})

	t.Run("uses metadataJson onLoadName when briefingName matches PBO missionName", func(t *testing.T) {
		raw, err := proto.Marshal(&pbv2.Manifest{
			Version: 2,
			Mission: &pbv2.MissionMeta{
				MissionName:  "op_bravo_v1",
				BriefingName: "op_bravo_v1",
			},
			MetadataJson: []byte(`{"Mission":{"MissionName":"op_bravo_v1","BriefingName":"op_bravo_v1","OnLoadName":"Operation Bravo"}}`),
		})
		require.NoError(t, err)

		m, err := readV2Manifest(raw)
		require.NoError(t, err)
		assert.Equal(t, "Operation Bravo", m.MissionName)
	})

	t.Run("ignores malformed metadataJson and falls back to PBO missionName", func(t *testing.T) {
		raw, err := proto.Marshal(&pbv2.Manifest{
			Version: 2,
			Mission: &pbv2.MissionMeta{
				MissionName: "op_charlie_v1",
			},
			MetadataJson: []byte(`{not-json`),
		})
		require.NoError(t, err)

		m, err := readV2Manifest(raw)
		require.NoError(t, err)
		assert.Equal(t, "op_charlie_v1", m.MissionName)
	})
}

func TestJSONReaders_ResolveMissionDisplayName(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "op_delta.json")
	payload := `{
		"worldName": "altis",
		"missionName": "op_delta_v1",
		"briefingName": "op_delta_v1",
		"onLoadName": "Operation Delta",
		"captureDelay": 1,
		"endFrame": 5,
		"entities": [],
		"events": []
	}`
	require.NoError(t, os.WriteFile(path, []byte(payload), 0644))

	engine := NewJSONEngine(dir)

	manifest, err := engine.GetManifest(context.Background(), "op_delta")
	require.NoError(t, err)
	assert.Equal(t, "Operation Delta", manifest.MissionName)

	streamed, err := engine.StreamManifest(context.Background(), "op_delta")
	require.NoError(t, err)
	assert.Equal(t, "Operation Delta", streamed.MissionName)

	parsed, err := (&ParserV1{}).Parse(map[string]any{
		"worldName":    "altis",
		"missionName":  "op_echo_v1",
		"briefingName": "Operation Echo",
		"captureDelay": float64(1),
		"endFrame":     float64(5),
	}, 300)
	require.NoError(t, err)
	assert.Equal(t, "Operation Echo", parsed.MissionName)
}
