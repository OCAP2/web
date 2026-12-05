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

func TestParseChatEvent(t *testing.T) {
	for name, tc := range map[string]struct {
		event []interface{}
		want  string
	}{
		"every field": {
			[]interface{}{2.0, "chat", "Moving up", "Nosey", "Side"},
			`{"message":"Moving up","fromName":"Nosey","channel":"Side"}`,
		},
		"masked password": {
			[]interface{}{3.0, "chat", " #LOGIN synthetic-password", "Nosey", "Global"},
			`{"message":"#LOGIN ********","fromName":"Nosey","channel":"Global"}`,
		},
		"copy written before the sender was added": {
			[]interface{}{4.0, "chat", "contact"},
			`{"message":"contact","fromName":"","channel":""}`,
		},
		"no message": {
			[]interface{}{5.0, "chat"},
			`{"message":"","fromName":"","channel":""}`,
		},
	} {
		t.Run(name, func(t *testing.T) {
			event := parseEventArray(tc.event)
			require.NotNil(t, event)
			assert.Equal(t, "chat", event.Type)
			assert.JSONEq(t, tc.want, event.Message)
			assert.Zero(t, event.SourceID, "chat is not parsed as a kill")
		})
	}
}

// A converted recording keeps its chat, which playback reads back out of the
// v1 protobuf manifest; the UI's converted-chat test decodes the same message.
func TestConvertKeepsChat(t *testing.T) {
	dir := t.TempDir()
	jsonPath := filepath.Join(dir, "chat.json")
	require.NoError(t, os.WriteFile(jsonPath, []byte(`{
		"worldName": "altis", "missionName": "Synthetic chat", "endFrame": 10, "captureDelay": 1,
		"entities": [], "Markers": [], "times": [],
		"events": [
			[2, "chat", "Moving up", "Nosey", "Side"],
			[3, "chat", "#login synthetic-password", "Nosey", "Global"]
		]
	}`), 0o644))
	output := filepath.Join(dir, "chat")
	require.NoError(t, NewProtobufEngine(dir).Convert(context.Background(), jsonPath, output))

	data, err := os.ReadFile(filepath.Join(output, "manifest.pb"))
	require.NoError(t, err)
	var manifest pbv1.Manifest
	require.NoError(t, proto.Unmarshal(data, &manifest))
	require.Len(t, manifest.Events, 2)
	assert.Equal(t, "chat", manifest.Events[0].Type)
	assert.Equal(t, uint32(2), manifest.Events[0].FrameNum)
	assert.JSONEq(t, `{"message":"Moving up","fromName":"Nosey","channel":"Side"}`, manifest.Events[0].Message)
	assert.JSONEq(t, `{"message":"#login ********","fromName":"Nosey","channel":"Global"}`, manifest.Events[1].Message)
	assert.NotContains(t, string(data), "synthetic-password")
}
