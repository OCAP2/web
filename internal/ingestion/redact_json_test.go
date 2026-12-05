package ingestion

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// A clean recording passes through byte for byte, whatever JSON it is written
// in.
func TestMaskJSONChatCopiesCleanRecordingsAsTheyAre(t *testing.T) {
	for name, input := range map[string]string{
		"empty object":          `{}`,
		"whitespace everywhere": " \t\r\n{ \"a\" : [ 1 , { } , [ ] , \"x\" ] ,\n\"events\" : [ ] , \"b\" :\tnull }",
		"every kind of value": `{"n":[0,-0,12,-3.25,1e5,1E-5,2.5e+10,-0.0e0],"lit":[true,false,null],` +
			`"s":["","\"\\\/\b\f\n\r\t","\u00e9\u20AC\uD83D\uDE00","é€😀"],"o":{"a":{"b":{"c":[{}]}}}}`,
		"events that are not an array":      `{"events":{"not":"an array"}}`,
		"events of every other kind":        `{"events":[1,"chat",{"chat":"#login x"},[],[1],[1,"chat"],[1,"chat",7],[1,"killed","#login x"],[1,"chat","#login"],[1,"chat","moving up"]]}`,
		"chat keyed deeper than events":     `{"entities":[{"events":[[1,"chat","#login nested"]]}]}`,
		"a chat event spelled with escapes": `{"events":[[1,"\u0063hat","no command \u0021"]]}`,
		"whitespace after the recording":    "{\"events\":[]} \t\r\n\n",
	} {
		t.Run(name, func(t *testing.T) {
			require.True(t, json.Valid([]byte(input)), "the fixture is JSON")
			var out bytes.Buffer
			changed, err := maskJSONChat(strings.NewReader(input), &out)
			require.NoError(t, err)
			assert.False(t, changed)
			assert.Equal(t, input, out.String())

			changed, err = maskJSONChat(strings.NewReader(input), io.Discard)
			require.NoError(t, err)
			assert.False(t, changed)
		})
	}
}

// Only a chat event holding a password is written again; every other byte is
// copied as read.
func TestMaskJSONChatMasksOnlyTheChatThatNeedsIt(t *testing.T) {
	input := `{"worldName":"altis", "events": [ [1,"connected","Nosey"], ` +
		`[ 2 , "chat" , "#login synthetic-password" , "Nosey" , "Global" ],` +
		`[3,"\u0063hat","\u0023LOGIN\u00a0synthetic-password"],[4,"chat","moving up"]],` +
		`"\u0065vents":[[5,"chat","  #login synthetic-password"]],"entities":[{"id":1}]}` + "\r\n"
	want := `{"worldName":"altis", "events": [ [1,"connected","Nosey"], ` +
		`[2,"chat","#login ********","Nosey","Global"],` +
		`[3,"\u0063hat","#LOGIN ********"],[4,"chat","moving up"]],` +
		`"\u0065vents":[[5,"chat","#login ********"]],"entities":[{"id":1}]}` + "\r\n"

	var out bytes.Buffer
	changed, err := maskJSONChat(strings.NewReader(input), &out)
	require.NoError(t, err)
	assert.True(t, changed)
	assert.Equal(t, want, out.String())

	changed, err = maskJSONChat(strings.NewReader(input), io.Discard)
	require.NoError(t, err)
	assert.True(t, changed, "checking alone finds it too")

	t.Run("an unchanged event longer than a write", func(t *testing.T) {
		input := `{"events":[[1,"chat","` + strings.Repeat("x", 2*jsonChunk) + `"]]}`
		var out bytes.Buffer
		changed, err := maskJSONChat(strings.NewReader(input), &out)
		require.NoError(t, err)
		assert.False(t, changed)
		assert.Equal(t, input, out.String())
	})

	t.Run("an event longer than a write", func(t *testing.T) {
		long := strings.Repeat("x", 2*jsonChunk)
		input := `{"events":[[1,"chat","#login ` + long + `"]]}`
		var out bytes.Buffer
		changed, err := maskJSONChat(strings.NewReader(input), &out)
		require.NoError(t, err)
		assert.True(t, changed)
		assert.Equal(t, `{"events":[[1,"chat","#login ********"]]}`, out.String())
	})
}

// Whatever encoding/json refuses is refused, so a file that is not a JSON
// recording is never passed as clean.
func TestMaskJSONChatRefusesWhatIsNotJSON(t *testing.T) {
	for _, input := range []string{`[1]`, `"x"`, `1`, `null`} {
		require.True(t, json.Valid([]byte(input)))
		_, err := maskJSONChat(strings.NewReader(input), io.Discard)
		assert.Error(t, err, "%q is JSON but no recording", input)
	}

	for _, input := range []string{
		``, `   `, "\xef\xbb\xbf{}", `{`, `{"a"`, `{"a":`, `{"a" 1}`, `{1:2}`, `{"a":1,}`,
		`{"a":1 "b":2}`, `{"a":1]`, `{"a":[1,]}`, `{"a":[1 2]}`, `{"a":[`, `{"a":{"b" 1}}`, `{"a":{"b":1,}}`,
		`{"a":{"b":1 "c":2}}`, `{"a":{1:2}}`, `{"a":@}`, `{"a":tru}`, `{"a":nul}`, `{"a":fals}`, `{"a":t`,
		`{"a":-}`, `{"a":-a}`, `{"a":-`, `{"a":01}`, `{"a":1.}`, `{"a":1.e3}`, `{"a":1e}`, `{"a":1e+}`,
		`{"a":1E-x}`, `{"a":.5}`, `{"a":+1}`, `{"a":0`, `{"a":1`, `{"a":1.5`, `{"a":1e5`, `{"a":1e`,
		"{\"a\":\"\x01\"}", `{"a":"\q"}`, `{"a":"\u12G4"}`, `{"a":"\u12"}`, `{"a":"\`, `{"a":"\u`, `{"a":"abc`,
		`{"\q":1}`, `{"events"`, `{"events":`, `{"events":[`, `{"events":[[`, `{"events":[[1,"chat"]`,
		`{"events":[[1] [2]]}`, `{"events":[1,]}`, `{"events":[[1,]]}`, `{"events" 1}`, `{"events":[],}`,
		`{"events":[] "a":1}`, `{"events":@}`,
		// The input ends right after a value, a comma, a decimal point or an
		// exponent's sign.
		`{"a":"x"`, `{"a":true`, `{"a":1,`, `{"a":["x"`, `{"a":1.`, `{"a":1e+`, `{"events":[1,`,
		// Something other than whitespace after the recording, which would be
		// served unread.
		`{}{}`, `{} x`, `{}]`, `{"events":[]},`, "{}\x00", "{}\n" + `{"events":[[1,"chat","#login x"]]}`,
	} {
		require.False(t, json.Valid([]byte(input)), "encoding/json refuses %q", input)
		_, err := maskJSONChat(strings.NewReader(input), io.Discard)
		assert.Error(t, err, "%q", input)
	}

	t.Run("nesting as deep as encoding/json allows", func(t *testing.T) {
		for _, open := range []string{"[", `{"a":`} {
			closer := map[string]string{"[": "]", `{"a":`: "}"}[open]
			deep := func(n int) string {
				return `{"a":` + strings.Repeat(open, n) + "1" + strings.Repeat(closer, n) + "}"
			}
			// The recording is one level, so this many more is the most there may be.
			limit := maxJSONDepth - 1
			require.True(t, json.Valid([]byte(deep(limit))))
			_, err := maskJSONChat(strings.NewReader(deep(limit)), io.Discard)
			assert.NoError(t, err, open)

			require.False(t, json.Valid([]byte(deep(limit+1))))
			_, err = maskJSONChat(strings.NewReader(deep(limit+1)), io.Discard)
			assert.ErrorIs(t, err, errJSONTooDeep, open)
		}
	})

	t.Run("the end of the input inside the recording", func(t *testing.T) {
		_, err := maskJSONChat(strings.NewReader(`{"a":[1,2`), io.Discard)
		assert.ErrorIs(t, err, io.ErrUnexpectedEOF)
	})

	t.Run("a read error", func(t *testing.T) {
		broken := io.MultiReader(strings.NewReader(`{"a":`), iotestErrReader{errors.New("bad sector")})
		_, err := maskJSONChat(broken, io.Discard)
		assert.ErrorContains(t, err, "bad sector")
	})

	// The input is read to its end, where a gzip reader checks its trailer.
	t.Run("a read error after the recording", func(t *testing.T) {
		broken := io.MultiReader(strings.NewReader("{}\n"), iotestErrReader{errors.New("bad sector")})
		_, err := maskJSONChat(broken, io.Discard)
		assert.ErrorContains(t, err, "bad sector")
	})
}

type iotestErrReader struct{ err error }

func (r iotestErrReader) Read([]byte) (int, error) { return 0, r.err }

// A failed write stops the copy and is the error.
func TestMaskJSONChatWriteFailures(t *testing.T) {
	t.Run("at the end", func(t *testing.T) {
		_, err := maskJSONChat(strings.NewReader(`{"a":1}`), &failingTemp{})
		assert.ErrorContains(t, err, "disk full")
	})

	t.Run("part way, without reading on", func(t *testing.T) {
		big := strings.NewReader(`{"a":"` + strings.Repeat("x", 4*jsonChunk) + `"}`)
		_, err := maskJSONChat(big, &failingTemp{})
		assert.ErrorContains(t, err, "disk full")
		assert.Positive(t, big.Len(), "the rest is left unread")
	})

	t.Run("in the whitespace after the recording, without reading on", func(t *testing.T) {
		after := strings.NewReader(`{"a":1}` + strings.Repeat(" ", 4*jsonChunk))
		_, err := maskJSONChat(after, &failingTemp{})
		assert.ErrorContains(t, err, "disk full")
		assert.Positive(t, after.Len(), "the rest is left unread")
	})

	t.Run("writing an event again", func(t *testing.T) {
		input := `{"events":[[1,"chat","#login ` + strings.Repeat("x", 2*jsonChunk) + `"]]}`
		_, err := maskJSONChat(strings.NewReader(input), &failingTemp{})
		assert.ErrorContains(t, err, "disk full")
	})
}

// synthRecording streams a v1 recording of count entities, each with its own
// position history, without holding more than one entity: it stands in for a
// recording far larger than any buffer the check may keep.
type synthRecording struct {
	head, body, tail string
	count            int
	seg, pos         int
}

func newSynthRecording(count int, chat string) *synthRecording {
	var positions strings.Builder
	for frame := range 40 {
		if frame > 0 {
			positions.WriteByte(',')
		}
		positions.WriteString(`[[12345.678,6789.125],271,1,0,"Rifleman \"Alpha\" 1-1",1]`)
	}
	entity := `{"id":7,"name":"Rifleman \"Alpha\"","side":"WEST","group":"Alpha 1-1","isPlayer":1,` +
		`"type":"unit","startFrameNum":0,"positions":[` + positions.String() + `],"framesFired":[[12,[1.5,2.5]]]}`
	return &synthRecording{
		head:  `{"worldName":"altis","missionName":"Synthetic","endFrame":5000,"captureDelay":1,"entities":[` + entity,
		body:  "," + entity,
		tail:  `],"events":[[1,"connected","Nosey"],[2,"chat",` + chat + `,"Nosey","Global"],[3,"killed",7,[8,"rifle"],120]],"Markers":[]}`,
		count: count - 1,
	}
}

func (r *synthRecording) segment() (string, bool) {
	switch {
	case r.seg == 0:
		return r.head, true
	case r.seg <= r.count:
		return r.body, true
	case r.seg == r.count+1:
		return r.tail, true
	}
	return "", false
}

func (r *synthRecording) Read(p []byte) (int, error) {
	n := 0
	for n < len(p) {
		seg, ok := r.segment()
		if !ok {
			if n == 0 {
				return 0, io.EOF
			}
			break
		}
		copied := copy(p[n:], seg[r.pos:])
		n += copied
		r.pos += copied
		if r.pos == len(seg) {
			r.seg, r.pos = r.seg+1, 0
		}
	}
	return n, nil
}

// synthEntities makes the synthetic recording about 32 MiB.
const synthEntities = 13000

// allocatedBy returns the bytes allocated while run ran.
func allocatedBy(run func()) uint64 {
	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	run()
	runtime.ReadMemStats(&after)
	return after.TotalAlloc - before.TotalAlloc
}

// boundedAlloc is what checking or rewriting a recording of any size may
// allocate: a few buffers, the gzip state and one event.
const boundedAlloc = 4 << 20

// A recording far larger than any buffer passes through the check, and a
// rewrite, without the check holding its position history: memory stays a
// few buffers whatever its length.
func TestMaskJSONChatStreamsLargeRecordings(t *testing.T) {
	clean := newSynthRecording(synthEntities, `"moving up"`)
	size, err := io.Copy(io.Discard, newSynthRecording(synthEntities, `"moving up"`))
	require.NoError(t, err)
	require.Greater(t, size, int64(30<<20), "the fixture is large")

	t.Run("clean", func(t *testing.T) {
		var changed bool
		var err error
		alloc := allocatedBy(func() { changed, err = maskJSONChat(clean, io.Discard) })
		require.NoError(t, err)
		assert.False(t, changed)
		assert.Less(t, alloc, uint64(boundedAlloc), "allocated %d bytes checking %d", alloc, size)
	})

	t.Run("rewritten", func(t *testing.T) {
		want := sha256.New()
		_, err := io.Copy(want, newSynthRecording(synthEntities, `"#login ********"`))
		require.NoError(t, err)

		got := sha256.New()
		var changed bool
		alloc := allocatedBy(func() {
			changed, err = maskJSONChat(newSynthRecording(synthEntities, `"#login synthetic-password"`), got)
		})
		require.NoError(t, err)
		assert.True(t, changed)
		assert.Less(t, alloc, uint64(boundedAlloc), "allocated %d bytes rewriting %d", alloc, size)
		assert.Equal(t, want.Sum(nil), got.Sum(nil), "everything but the password is copied as it was")
	})
}

// The same holds for a stored recording, gzipped on disk, as the server
// checks it before serving and rewrites it when it must.
func TestRedactStoredChatStreamsLargeRecordings(t *testing.T) {
	write := func(t *testing.T, chat string) string {
		path := filepath.Join(t.TempDir(), "large.json.gz")
		f, err := os.Create(path)
		require.NoError(t, err)
		gz, err := gzip.NewWriterLevel(f, gzip.BestSpeed)
		require.NoError(t, err)
		_, err = io.Copy(gz, newSynthRecording(synthEntities, chat))
		require.NoError(t, err)
		require.NoError(t, gz.Close())
		require.NoError(t, f.Close())
		return path
	}

	t.Run("clean", func(t *testing.T) {
		path := write(t, `"moving up"`)
		before, err := os.ReadFile(path)
		require.NoError(t, err)
		var changed bool
		alloc := allocatedBy(func() { changed, err = RedactStoredChat(filepath.Dir(path), "large", ChatJSONGzip) })
		require.NoError(t, err)
		assert.False(t, changed)
		assert.Less(t, alloc, uint64(boundedAlloc), "allocated %d bytes", alloc)
		after, err := os.ReadFile(path)
		require.NoError(t, err)
		assert.Equal(t, before, after)
	})

	t.Run("rewritten", func(t *testing.T) {
		path := write(t, `"#login synthetic-password"`)
		var changed bool
		var err error
		alloc := allocatedBy(func() { changed, err = RedactStoredChat(filepath.Dir(path), "large", ChatJSONGzip) })
		require.NoError(t, err)
		assert.True(t, changed)
		assert.Less(t, alloc, uint64(boundedAlloc), "allocated %d bytes", alloc)

		f, err := os.Open(path)
		require.NoError(t, err)
		defer f.Close()
		gz, err := gzip.NewReader(f)
		require.NoError(t, err)
		got := sha256.New()
		_, err = io.Copy(got, gz)
		require.NoError(t, err)
		want := sha256.New()
		_, err = io.Copy(want, newSynthRecording(synthEntities, `"#login ********"`))
		require.NoError(t, err)
		assert.Equal(t, want.Sum(nil), got.Sum(nil))
	})
}

func TestMaskChatEventSkipsWhatCannotBeChat(t *testing.T) {
	for _, event := range []string{`[1,"killed",2]`, `[1,"chatter","#login x"]`, `[1,"Chat","#login x"]`} {
		got, changed := maskChatEvent([]byte(event))
		assert.False(t, changed, event)
		assert.Equal(t, event, string(got))
	}
}
