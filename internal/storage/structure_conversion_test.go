package storage

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	pbv1 "github.com/OCAP2/web/pkg/schemas/protobuf/v1"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/proto"
)

func TestParseMissionStructureEvents(t *testing.T) {
	createEvent := parseEventArray([]interface{}{
		0.0,
		"missionStructure",
		map[string]interface{}{
			"id":      1.0,
			"class":   "Land_BagBunker_Tower_F",
			"model":   "a3/structures_f/mil/bagbunker/bagbunker_tower_f.p3d",
			"pos":     []interface{}{100.5, 200.5, 15.0},
			"dir":     []interface{}{0.0, 1.0, 0.0},
			"up":      []interface{}{0.0, 0.0, 1.0},
			"bboxMin": []interface{}{-3.2, -4.9, -2.8},
			"bboxMax": []interface{}{3.2, 4.9, 2.8},
		},
	})
	require.NotNil(t, createEvent)
	assert.Equal(t, uint32(0), createEvent.FrameNum)
	assert.Equal(t, "missionStructure", createEvent.Type)
	assert.JSONEq(t, `{"id":1,"class":"Land_BagBunker_Tower_F","model":"a3/structures_f/mil/bagbunker/bagbunker_tower_f.p3d","pos":[100.5,200.5,15],"dir":[0,1,0],"up":[0,0,1],"bboxMin":[-3.2,-4.9,-2.8],"bboxMax":[3.2,4.9,2.8]}`, createEvent.Message)
	assert.Zero(t, createEvent.SourceID)

	batchEvent := parseEventArray([]interface{}{
		0.0,
		"missionStructures",
		map[string]interface{}{
			"structures": []interface{}{
				map[string]interface{}{
					"id":    2.0,
					"class": "Land_HBarrier_Big_F",
					"model": "a3/structures_f/mil/fortification/hbarrier_big_f.p3d",
					"pos":   []interface{}{120.0, 210.0, 15.0},
				},
			},
		},
	})
	require.NotNil(t, batchEvent)
	assert.Equal(t, "missionStructures", batchEvent.Type)
	assert.JSONEq(t, `{"structures":[{"id":2,"class":"Land_HBarrier_Big_F","model":"a3/structures_f/mil/fortification/hbarrier_big_f.p3d","pos":[120,210,15]}]}`, batchEvent.Message)

	removedEvent := parseEventArray([]interface{}{
		42.0,
		"missionStructureRemoved",
		map[string]interface{}{"id": 1.0, "reason": "destroyed"},
	})
	require.NotNil(t, removedEvent)
	assert.Equal(t, uint32(42), removedEvent.FrameNum)
	assert.Equal(t, "missionStructureRemoved", removedEvent.Type)
	assert.JSONEq(t, `{"id":1,"reason":"destroyed"}`, removedEvent.Message)
	assert.Zero(t, removedEvent.SourceID)

	hideZoneEvent := parseEventArray([]interface{}{
		0.0,
		"terrainHideZone",
		map[string]interface{}{"pos": []interface{}{100.0, 200.0}, "a": 5.0, "b": 5.0, "angle": 0.0, "rect": false, "filter": 15.0, "hide": true},
	})
	require.NotNil(t, hideZoneEvent)
	assert.Equal(t, uint32(0), hideZoneEvent.FrameNum)
	assert.Equal(t, "terrainHideZone", hideZoneEvent.Type)
	assert.JSONEq(t, `{"pos":[100,200],"a":5,"b":5,"angle":0,"rect":false,"filter":15,"hide":true}`, hideZoneEvent.Message)
}

func TestConvertKeepsMissionStructureEventsAndServerMetadata(t *testing.T) {
	dir := t.TempDir()
	jsonPath := filepath.Join(dir, "structures.json")
	require.NoError(t, os.WriteFile(jsonPath, []byte(`{
		"worldName": "altis",
		"missionName": "Synthetic structure op",
		"extensionVersion": "v5.0.1",
		"addonVersion": "v2.1.0",
		"endFrame": 50,
		"captureDelay": 1,
		"entities": [],
		"Markers": [],
		"times": [],
		"events": [
			[0, "missionStructure", {"id":1,"class":"Land_BagBunker_Tower_F","model":"a3/structures_f/mil/bagbunker/bagbunker_tower_f.p3d","pos":[100,200,15],"dir":[0,1,0],"up":[0,0,1]}],
			[40, "missionStructureRemoved", {"id":1,"reason":"destroyed"}]
		]
	}`), 0o644))
	output := filepath.Join(dir, "structures")

	eng := NewProtobufEngine(dir)
	eng.SetServerBuildInfo("v2.2.0", "abc1234deadbeef")
	require.NoError(t, eng.Convert(context.Background(), jsonPath, output))

	data, err := os.ReadFile(filepath.Join(output, "manifest.pb"))
	require.NoError(t, err)
	var pbManifest pbv1.Manifest
	require.NoError(t, proto.Unmarshal(data, &pbManifest))
	assert.Equal(t, "v2.2.0", pbManifest.ServerVersion)
	assert.Equal(t, "abc1234deadbeef", pbManifest.ServerCommit)
	require.Len(t, pbManifest.Events, 2)
	assert.Equal(t, "missionStructure", pbManifest.Events[0].Type)
	assert.Equal(t, uint32(0), pbManifest.Events[0].FrameNum)
	assert.JSONEq(t, `{"id":1,"class":"Land_BagBunker_Tower_F","model":"a3/structures_f/mil/bagbunker/bagbunker_tower_f.p3d","pos":[100,200,15],"dir":[0,1,0],"up":[0,0,1]}`, pbManifest.Events[0].Message)
	assert.Equal(t, "missionStructureRemoved", pbManifest.Events[1].Type)
	assert.Equal(t, uint32(40), pbManifest.Events[1].FrameNum)
	assert.JSONEq(t, `{"id":1,"reason":"destroyed"}`, pbManifest.Events[1].Message)

	// Verify GetManifest reads back all version metadata on v1 protobuf.
	m, err := eng.GetManifest(context.Background(), "structures")
	require.NoError(t, err)
	assert.Equal(t, "v5.0.1", m.ExtensionVersion)
	assert.Equal(t, "v2.1.0", m.AddonVersion)
	assert.Equal(t, "v2.2.0", m.ServerVersion)
	assert.Equal(t, "abc1234deadbeef", m.ServerCommit)
}

func TestConvertPreservesJSONServerMetadataWhenEngineUnset(t *testing.T) {
	dir := t.TempDir()
	jsonPath := filepath.Join(dir, "meta.json")
	require.NoError(t, os.WriteFile(jsonPath, []byte(`{
		"worldName": "altis",
		"missionName": "Server meta fallback",
		"serverVersion": "v2.1.9",
		"serverCommit": "feedface",
		"endFrame": 10,
		"captureDelay": 1,
		"entities": [],
		"Markers": [],
		"times": [],
		"events": []
	}`), 0o644))
	output := filepath.Join(dir, "meta")

	eng := NewProtobufEngine(dir)
	require.NoError(t, eng.Convert(context.Background(), jsonPath, output))

	m, err := eng.GetManifest(context.Background(), "meta")
	require.NoError(t, err)
	assert.Equal(t, "v2.1.9", m.ServerVersion)
	assert.Equal(t, "feedface", m.ServerCommit)

	jm, err := NewJSONEngine(dir).GetManifest(context.Background(), "meta")
	require.NoError(t, err)
	assert.Equal(t, "v2.1.9", jm.ServerVersion)
	assert.Equal(t, "feedface", jm.ServerCommit)

	sm, err := NewJSONEngine(dir).StreamManifest(context.Background(), "meta")
	require.NoError(t, err)
	assert.Equal(t, "v2.1.9", sm.ServerVersion)
	assert.Equal(t, "feedface", sm.ServerCommit)
}
