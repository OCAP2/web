package ingestion

import (
	"testing"

	"github.com/OCAP2/extension/v5/pkg/core"
	pbv2 "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestRedactLoginCommand(t *testing.T) {
	for _, tc := range []struct {
		message string
		want    string
	}{
		{"#login synthetic-password", "#login ********"},
		{"  #LOGIN synthetic-password  ", "#LOGIN ********"},
		{"#Login\tsynthetic password with spaces", "#Login ********"},
		{"#loginsynthetic", "#login ********"},
		{"#login", "#login"},
		{" #login   ", "#login"},
		{"#login ********", "#login ********"},
		{"#logout", "#logout"},
		{"#log", "#log"},
		{"say #login later", "say #login later"},
		{"", ""},
		{"  moving up  ", "  moving up  "},
	} {
		t.Run(tc.message, func(t *testing.T) {
			assert.Equal(t, tc.want, RedactLoginCommand(tc.message))
		})
	}
}

func TestHandleChatEventMasksLoginPassword(t *testing.T) {
	s := NewSession()
	s.HandleChatEvent(core.ChatEvent{CaptureFrame: 3, Channel: "Global", FromName: "Nosey", Message: " #login synthetic-password"})
	s.HandleChatEvent(core.ChatEvent{CaptureFrame: 4, Channel: "Side", FromName: "Nosey", Message: "moving up"})
	require.Len(t, s.events, 2)
	assert.Equal(t, "#login ********", s.events[0].chat.Message, "the stored message must not carry the password")

	events := s.ToV1JSON()["events"]
	assert.Contains(t, events, []any{core.Frame(3), "chat", "#login ********", "Nosey", "Global"})
	assert.Contains(t, events, []any{core.Frame(4), "chat", "moving up", "Nosey", "Side"})
	assert.NotContains(t, events, []any{core.Frame(3), "chat", " #login synthetic-password", "Nosey", "Global"})
}

func TestAppendV2EventMasksStoredLoginPassword(t *testing.T) {
	s := NewSession()
	appendV2Event(s, &pbv2.Event{FrameNum: 2, Event: &pbv2.Event_Chat{Chat: &pbv2.ChatEvent{Message: "#LOGIN synthetic-password", FromName: "Nosey", Channel: "Global"}}})
	appendV2Event(s, &pbv2.Event{FrameNum: 2, Event: &pbv2.Event_Chat{Chat: &pbv2.ChatEvent{Message: "contact", FromName: "Nosey", Channel: "Group"}}})
	require.Len(t, s.events, 2)

	events := s.ToV1JSON()["events"]
	assert.Contains(t, events, []any{core.Frame(2), "chat", "#LOGIN ********", "Nosey", "Global"},
		"a recording stored before masking must not leak the password into the v1 export")
	assert.Contains(t, events, []any{core.Frame(2), "chat", "contact", "Nosey", "Group"})
}
