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

func TestParseLaserEvents(t *testing.T) {
	stateEvent := parseEventArray([]interface{}{
		12.0,
		"laserState",
		map[string]interface{}{
			"id":        1.0,
			"emitterId": 4.0,
			"side":      "WEST",
			"code":      1688.0,
			"src":       []interface{}{100.5, 200.5, 15.0},
			"tgt":       []interface{}{500.5, 600.5, 25.0},
		},
	})
	require.NotNil(t, stateEvent)
	assert.Equal(t, uint32(12), stateEvent.FrameNum)
	assert.Equal(t, "laserState", stateEvent.Type)
	assert.JSONEq(t, `{"id":1,"emitterId":4,"side":"WEST","code":1688,"src":[100.5,200.5,15],"tgt":[500.5,600.5,25]}`, stateEvent.Message)
	assert.Zero(t, stateEvent.SourceID)

	offEvent := parseEventArray([]interface{}{
		40.0,
		"laserOff",
		map[string]interface{}{"id": 1.0},
	})
	require.NotNil(t, offEvent)
	assert.Equal(t, uint32(40), offEvent.FrameNum)
	assert.Equal(t, "laserOff", offEvent.Type)
	assert.JSONEq(t, `{"id":1}`, offEvent.Message)
	assert.Zero(t, offEvent.SourceID)
}

func TestConvertKeepsLaserEvents(t *testing.T) {
	dir := t.TempDir()
	jsonPath := filepath.Join(dir, "lasers.json")
	require.NoError(t, os.WriteFile(jsonPath, []byte(`{
		"worldName": "altis", "missionName": "Synthetic laser op", "endFrame": 50, "captureDelay": 1,
		"entities": [], "Markers": [], "times": [],
		"events": [
			[10, "laserState", {"id":1,"emitterId":4,"side":"WEST","code":1688,"src":[100,200,15],"tgt":[500,600,25]}],
			[40, "laserOff", {"id":1}]
		]
	}`), 0o644))
	output := filepath.Join(dir, "lasers")
	require.NoError(t, NewProtobufEngine(dir).Convert(context.Background(), jsonPath, output))

	data, err := os.ReadFile(filepath.Join(output, "manifest.pb"))
	require.NoError(t, err)
	var manifest pbv1.Manifest
	require.NoError(t, proto.Unmarshal(data, &manifest))
	require.Len(t, manifest.Events, 2)
	assert.Equal(t, "laserState", manifest.Events[0].Type)
	assert.Equal(t, uint32(10), manifest.Events[0].FrameNum)
	assert.JSONEq(t, `{"id":1,"emitterId":4,"side":"WEST","code":1688,"src":[100,200,15],"tgt":[500,600,25]}`, manifest.Events[0].Message)
	assert.Equal(t, "laserOff", manifest.Events[1].Type)
	assert.Equal(t, uint32(40), manifest.Events[1].FrameNum)
	assert.JSONEq(t, `{"id":1}`, manifest.Events[1].Message)
}
