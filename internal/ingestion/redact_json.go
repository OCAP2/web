package ingestion

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"

	"github.com/OCAP2/web/internal/redact"
)

// maxJSONDepth is how deeply a recording may nest, the limit encoding/json
// applies.
const maxJSONDepth = 10000

// jsonChunk is how much read JSON is collected before it is written on.
const jsonChunk = 32 << 10

// errJSONTooDeep is returned for a recording nested deeper than maxJSONDepth.
var errJSONTooDeep = errors.New("JSON nested too deeply")

// maskJSONChat copies a v1 recording from r to w with the passwords of #login
// chat commands masked, and reports whether there were any. It streams: each
// byte is checked as JSON and passed on as it was read, and only the element
// of the top-level events array being read is held, so a position history of
// any length passes through in a few buffers. A chat event that changed is the
// only value encoded again. With w io.Discard nothing is kept for it.
//
// Only whitespace may follow the recording's object, as in encoding/json, and
// r is read to its end: a gzip reader under it checks its trailer only there,
// so a file cut short or damaged after its last brace fails like one damaged
// before it.
func maskJSONChat(r io.Reader, w io.Writer) (bool, error) {
	s := &jsonStream{in: bufio.NewReaderSize(r, 64<<10)}
	if w != io.Discard {
		s.w = w
	}
	changed, err := s.recording()
	if err == nil {
		err = s.end()
	}
	if err == nil {
		s.flush()
		err = s.err
	}
	if err != nil {
		return false, err
	}
	return changed, nil
}

// jsonStream reads JSON a byte at a time and passes each byte it reads on to
// w, or to held while an event or key is held back.
type jsonStream struct {
	in      *bufio.Reader
	w       io.Writer // nil keeps nothing
	out     []byte    // read and not yet written to w
	held    []byte
	holding bool
	err     error // the first error writing to w
}

// recording reads the recording's top-level object.
func (s *jsonStream) recording() (bool, error) {
	c, err := s.token()
	if err != nil {
		return false, err
	}
	if c != '{' {
		return false, syntaxError(c, "the object a recording is")
	}
	return s.object(1)
}

// end reads what follows the recording up to the end of the input, which may
// only be whitespace, and passes it on. It stops at a failed write, as take
// does.
func (s *jsonStream) end() error {
	for s.err == nil {
		c, err := s.in.ReadByte()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		if c != ' ' && c != '\t' && c != '\n' && c != '\r' {
			return syntaxError(c, "the end of the input after the recording")
		}
		s.keep(c)
	}
	return s.err
}

// object reads the rest of an object at depth, its brace already read. Depth
// 1 is the recording itself, whose events are masked; it reports whether any
// changed.
func (s *jsonStream) object(depth int) (bool, error) {
	if depth > maxJSONDepth {
		return false, errJSONTooDeep
	}
	c, err := s.token()
	if err != nil || c == '}' {
		return false, err
	}
	changed := false
	for {
		if c != '"' {
			return false, syntaxError(c, "an object key")
		}
		events := false
		if depth == 1 {
			events, err = s.key()
		} else {
			err = s.str()
		}
		if err != nil {
			return false, err
		}
		if c, err = s.token(); err != nil {
			return false, err
		}
		if c != ':' {
			return false, syntaxError(c, "a colon after an object key")
		}
		if events {
			masked, err := s.events()
			if err != nil {
				return false, err
			}
			changed = changed || masked
		} else if err := s.value(depth); err != nil {
			return false, err
		}
		if c, err = s.token(); err != nil {
			return false, err
		}
		if c == '}' {
			return changed, nil
		}
		if c != ',' {
			return false, syntaxError(c, "a comma or the end of an object")
		}
		if c, err = s.token(); err != nil {
			return false, err
		}
	}
}

// key reads the rest of a key of the recording, its quote already read, and
// reports whether it is "events", however its letters are spelled.
func (s *jsonStream) key() (bool, error) {
	s.held, s.holding = append(s.held[:0], '"'), true
	err := s.str()
	s.holding = false
	if err != nil {
		return false, err
	}
	var key string
	_ = json.Unmarshal(s.held, &key) // str checked the string
	s.write(s.held[1:])              // the quote went on before it
	return key == "events", nil
}

// events reads the value of the recording's events key and masks the message
// of each chat event in it, reporting whether any changed. Each event array is
// held while it is read, to be written again if it changed; anything else
// streams through.
func (s *jsonStream) events() (bool, error) {
	c, err := s.space()
	if err != nil {
		return false, err
	}
	if c != '[' {
		return false, s.value(1)
	}
	s.advance(c)
	if c, err = s.space(); err != nil {
		return false, err
	}
	if c == ']' {
		s.advance(c)
		return false, nil
	}
	changed := false
	for {
		if c == '[' {
			s.held, s.holding = s.held[:0], true
			s.advance(c)
			err := s.array(3)
			s.holding = false
			if err != nil {
				return false, err
			}
			event, masked := maskChatEvent(s.held)
			changed = changed || masked
			s.write(event)
		} else if err := s.value(2); err != nil {
			return false, err
		}
		if c, err = s.token(); err != nil {
			return false, err
		}
		if c == ']' {
			return changed, nil
		}
		if c != ',' {
			return false, syntaxError(c, "a comma or the end of the events")
		}
		if c, err = s.space(); err != nil {
			return false, err
		}
	}
}

// value reads one value inside a container at depth.
func (s *jsonStream) value(depth int) error {
	c, err := s.token()
	if err != nil {
		return err
	}
	switch c {
	case '{':
		_, err := s.object(depth + 1)
		return err
	case '[':
		return s.array(depth + 1)
	case '"':
		return s.str()
	case 't':
		return s.literal("rue")
	case 'f':
		return s.literal("alse")
	case 'n':
		return s.literal("ull")
	}
	if c == '-' || isDigit(c) {
		return s.number(c)
	}
	return syntaxError(c, "the start of a value")
}

// array reads the rest of an array at depth, its bracket already read.
func (s *jsonStream) array(depth int) error {
	if depth > maxJSONDepth {
		return errJSONTooDeep
	}
	c, err := s.space()
	if err != nil {
		return err
	}
	if c == ']' {
		s.advance(c)
		return nil
	}
	for {
		if err := s.value(depth); err != nil {
			return err
		}
		if c, err = s.token(); err != nil {
			return err
		}
		if c == ']' {
			return nil
		}
		if c != ',' {
			return syntaxError(c, "a comma or the end of an array")
		}
	}
}

// str reads the rest of a string, its quote already read, and checks it as
// encoding/json does: no control character left raw and only valid escapes.
func (s *jsonStream) str() error {
	for {
		c, err := s.take()
		if err != nil {
			return err
		}
		switch {
		case c == '"':
			return nil
		case c == '\\':
			if err := s.escape(); err != nil {
				return err
			}
		case c < 0x20:
			return syntaxError(c, "a string character")
		}
	}
}

// escape reads the rest of an escape in a string, its backslash already read.
func (s *jsonStream) escape() error {
	c, err := s.take()
	if err != nil {
		return err
	}
	switch c {
	case '"', '\\', '/', 'b', 'f', 'n', 'r', 't':
		return nil
	case 'u':
		for range 4 {
			if c, err = s.take(); err != nil {
				return err
			}
			if !isHex(c) {
				return syntaxError(c, "a hexadecimal digit of a \\u escape")
			}
		}
		return nil
	}
	return syntaxError(c, "an escape character")
}

// number reads the rest of a number whose first byte, c, was read.
func (s *jsonStream) number(c byte) error {
	var err error
	if c == '-' {
		if c, err = s.take(); err != nil {
			return err
		}
		if !isDigit(c) {
			return syntaxError(c, "a digit")
		}
	}
	var next byte
	if c == '0' {
		next, err = s.peek() // a leading zero stands alone
	} else {
		next, err = s.digits()
	}
	if err == nil && next == '.' {
		s.advance(next)
		next, err = s.someDigits()
	}
	if err == nil && (next == 'e' || next == 'E') {
		s.advance(next)
		if next, err = s.peek(); err == nil && (next == '+' || next == '-') {
			s.advance(next)
		}
		if err == nil {
			_, err = s.someDigits()
		}
	}
	return err
}

// digits reads the digits that come next and returns the byte after them,
// unread.
func (s *jsonStream) digits() (byte, error) {
	for {
		c, err := s.peek()
		if err != nil || !isDigit(c) {
			return c, err
		}
		s.advance(c)
	}
}

// someDigits is digits where at least one has to come.
func (s *jsonStream) someDigits() (byte, error) {
	c, err := s.take()
	if err != nil {
		return 0, err
	}
	if !isDigit(c) {
		return 0, syntaxError(c, "a digit")
	}
	return s.digits()
}

// literal reads the rest of true, false or null, its first letter read.
func (s *jsonStream) literal(rest string) error {
	for i := range len(rest) {
		c, err := s.take()
		if err != nil {
			return err
		}
		if c != rest[i] {
			return syntaxError(c, "the rest of a literal")
		}
	}
	return nil
}

// token passes the whitespace that comes next and reads the byte after it.
func (s *jsonStream) token() (byte, error) {
	if _, err := s.space(); err != nil {
		return 0, err
	}
	return s.take()
}

// space passes the whitespace that comes next and returns the byte after it,
// unread.
func (s *jsonStream) space() (byte, error) {
	for {
		c, err := s.peek()
		if err != nil || (c != ' ' && c != '\t' && c != '\n' && c != '\r') {
			return c, err
		}
		s.advance(c)
	}
}

// peek returns the next byte without reading it.
func (s *jsonStream) peek() (byte, error) {
	next, err := s.in.Peek(1)
	if err != nil {
		return 0, unexpectedEnd(err)
	}
	return next[0], nil
}

// take reads the next byte and passes it on. It stops at a failed write, so a
// rewrite that cannot be stored does not read on to the end.
func (s *jsonStream) take() (byte, error) {
	if s.err != nil {
		return 0, s.err
	}
	c, err := s.in.ReadByte()
	if err != nil {
		return 0, unexpectedEnd(err)
	}
	s.keep(c)
	return c, nil
}

// advance reads c, the byte peek returned, and passes it on.
func (s *jsonStream) advance(c byte) {
	_, _ = s.in.Discard(1) // peek buffered it
	s.keep(c)
}

// keep passes a byte read on: to the held bytes, or towards w.
func (s *jsonStream) keep(c byte) {
	switch {
	case s.holding:
		s.held = append(s.held, c)
	case s.w != nil:
		s.out = append(s.out, c)
		if len(s.out) >= jsonChunk {
			s.flush()
		}
	}
}

// write passes data on towards w as if it had been read.
func (s *jsonStream) write(data []byte) {
	if s.w != nil {
		s.out = append(s.out, data...)
		if len(s.out) >= jsonChunk {
			s.flush()
		}
	}
}

// flush writes what was passed on so far to w.
func (s *jsonStream) flush() {
	if s.err == nil && len(s.out) > 0 {
		_, s.err = s.w.Write(s.out)
	}
	s.out = s.out[:0]
}

// maskChatEvent masks the message of a [frame, "chat", message, ...] event,
// which is valid JSON. Anything else, or a chat event with no password, is
// returned as it is. The kind is written "chat" or with an escape in it, so
// an event with neither is not decoded at all.
func maskChatEvent(event []byte) ([]byte, bool) {
	if !bytes.Contains(event, []byte(`"chat"`)) && bytes.IndexByte(event, '\\') < 0 {
		return event, false
	}
	var fields []json.RawMessage
	var kind, message string
	if json.Unmarshal(event, &fields) != nil || len(fields) < 3 ||
		json.Unmarshal(fields[1], &kind) != nil || kind != "chat" ||
		json.Unmarshal(fields[2], &message) != nil {
		return event, false
	}
	masked := redact.LoginCommand(message)
	if masked == message {
		return event, false
	}
	// Values decoded from valid JSON encode again without error.
	fields[2], _ = json.Marshal(masked)
	encoded, _ := json.Marshal(fields)
	return encoded, true
}

// unexpectedEnd reports the end of the input inside a recording as the error
// it is there.
func unexpectedEnd(err error) error {
	if err == io.EOF {
		return io.ErrUnexpectedEOF
	}
	return err
}

// syntaxError describes byte c where JSON wanted something else.
func syntaxError(c byte, want string) error {
	return fmt.Errorf("invalid character %q where JSON wants %s", c, want)
}

func isDigit(c byte) bool { return c >= '0' && c <= '9' }

func isHex(c byte) bool {
	return isDigit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
}
