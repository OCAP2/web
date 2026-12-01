package redact

import (
	"testing"

	"github.com/stretchr/testify/assert"
)

func TestLoginCommand(t *testing.T) {
	for _, tc := range []struct {
		message string
		want    string
	}{
		{"#login synthetic-password", "#login ********"},
		{"  #LOGIN synthetic-password  ", "#LOGIN ********"},
		{"#Login\tsynthetic password with spaces", "#Login ********"},
		{"#loginsynthetic", "#login ********"},
		{"\u00a0#login synthetic-password", "#login ********"},
		{"\ufeff\u3000\u0085\u2028#LOGIN synthetic-password", "#LOGIN ********"},
		{"#login\u00a0synthetic-password", "#login ********"},
		{"#login", "#login"},
		{" #login   ", "#login"},
		{"#login\u00a0\u3000", "#login"},
		{"#login ********", "#login ********"},
		{"#logout", "#logout"},
		{"#log", "#log"},
		{"say #login later", "say #login later"},
		{"\u00a0say #login later", "\u00a0say #login later"},
		{"\u200b#login not whitespace", "\u200b#login not whitespace"},
		{"", ""},
		{"  moving up  ", "  moving up  "},
	} {
		t.Run(tc.message, func(t *testing.T) {
			assert.Equal(t, tc.want, LoginCommand(tc.message))
		})
	}
}

// The addon lists these code points, and the UI's pattern matches the same.
func TestIsSpaceMatchesTheAddonSet(t *testing.T) {
	addon := []rune{
		9, 10, 11, 12, 13, 32, 133, 160, 5760,
		8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202,
		8232, 8233, 8239, 8287, 12288, 65279,
	}
	inAddon := map[rune]bool{}
	for _, r := range addon {
		inAddon[r] = true
	}
	for r := rune(0); r <= 0xFFFF; r++ {
		assert.Equal(t, inAddon[r], IsSpace(r), "U+%04X", r)
	}
}
