// Package redact masks secrets that players type into chat before a recording
// keeps them.
package redact

import (
	"strings"
	"unicode"
)

// loginCommand starts the chat command that logs a player in as server admin.
const loginCommand = "#login"

// LoginMask stands in for everything typed after #login. It is fixed, so it
// does not reveal the password's length; the OCAP addon and the UI mask the
// same way.
const LoginMask = "********"

// IsSpace reports whether r is whitespace around a #login command: Unicode
// White_Space, as unicode.IsSpace has it, and U+FEFF, which JavaScript's trim
// removes too. The addon and the UI skip exactly this set, so a non-breaking
// space or a byte-order mark cannot hide the command from one of them.
func IsSpace(r rune) bool {
	return unicode.IsSpace(r) || r == '\ufeff'
}

// LoginCommand masks the server admin password in an Arma #login chat command.
// The command, matched in any case and ignoring surrounding whitespace, is
// kept, so playback still shows the login, and everything typed after it
// becomes LoginMask. Any other message is returned unchanged.
func LoginCommand(message string) string {
	m := strings.TrimFunc(message, IsSpace)
	if len(m) < len(loginCommand) || !strings.EqualFold(m[:len(loginCommand)], loginCommand) {
		return message
	}
	command := m[:len(loginCommand)]
	if strings.TrimFunc(m[len(loginCommand):], IsSpace) == "" {
		return command
	}
	return command + " " + LoginMask
}
