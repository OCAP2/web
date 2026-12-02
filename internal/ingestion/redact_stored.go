package ingestion

import (
	"bufio"
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"

	"github.com/OCAP2/web/internal/redact"
	"github.com/OCAP2/web/internal/storage"
	pbv2 "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
	"google.golang.org/protobuf/proto"
)

// Replaceable in tests, to reach the failures a real disk rarely produces.
var (
	marshalStoredManifest = proto.Marshal
	replaceStoredArtifact = storage.ReplaceArtifact
	rewriteStoredSidecars = storage.WriteSidecars
	createStoredTemp      = func(dir, pattern string) (storedTemp, error) { return os.CreateTemp(dir, pattern) }
	replaceStoredFile     = replaceFile
)

// ErrUnreadableRecording is returned for a v1 recording that is not a JSON
// object, or not gzipped JSON, so its chat cannot be checked.
var ErrUnreadableRecording = errors.New("not a readable JSON recording")

// storedTemp is the temporary file a rewritten JSON recording is written to.
type storedTemp interface {
	io.Writer
	Close() error
	Name() string
}

// RedactStoredChat masks the password of #login chat commands in every file of
// a recording the server can serve with chat in it, stored before ingestion
// masked them: the native v2 manifest and each of its precompressed sidecars,
// and both names a v1 JSON can have, whether the copy of a v2 recording or an
// upload. It reports whether a file changed, and fails unless every one of
// them is known to be clean. Each file is replaced by a rename, so a request
// reads the old bytes or the new ones.
//
// Chunks hold no chat, and a converted v1 manifest holds none from before
// conversion carried chat, which masks it on the way since.
func RedactStoredChat(dataDir, filename string) (bool, error) {
	changed, err := redactManifestChat(filepath.Join(dataDir, filename, "manifest.pb"))
	if err != nil {
		return false, fmt.Errorf("mask chat in the v2 manifest: %w", err)
	}
	for _, name := range []string{filename + ".json.gz", filename + ".json"} {
		jsonChanged, err := redactStoredJSON(filepath.Join(dataDir, name))
		if err != nil {
			return changed, fmt.Errorf("mask chat in %s: %w", name, err)
		}
		changed = changed || jsonChanged
	}
	return changed, nil
}

// redactManifestChat masks chat passwords in a native v2 manifest.
func redactManifestChat(path string) (bool, error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if storage.ManifestVersion(data) < 2 {
		return false, nil
	}
	var manifest pbv2.Manifest
	if err := proto.Unmarshal(data, &manifest); err != nil {
		return false, err
	}
	changed := false
	for _, event := range manifest.Events {
		if chat := event.GetChat(); chat != nil {
			if masked := redact.LoginCommand(chat.Message); masked != chat.Message {
				chat.Message = masked
				changed = true
			}
		}
	}
	if !changed {
		// The manifest is clean, but a sidecar can be asked for by name: one
		// from before, or from a replacement that failed halfway, is written
		// again from it.
		match, err := storage.SidecarsMatch(path, data)
		if err != nil || match {
			return false, err
		}
		if err := rewriteStoredSidecars(path, data); err != nil {
			return false, err
		}
		return true, nil
	}
	masked, err := marshalStoredManifest(&manifest)
	if err != nil {
		return false, err
	}
	if err := replaceStoredArtifact(path, masked); err != nil {
		return false, err
	}
	return true, nil
}

// redactStoredJSON masks chat passwords in a v1 JSON recording if there is one
// at path.
func redactStoredJSON(path string) (bool, error) {
	if _, err := os.Stat(path); errors.Is(err, fs.ErrNotExist) {
		return false, nil
	} else if err != nil {
		return false, err
	}
	return RedactJSONFile(path)
}

// RedactJSONFile masks the passwords of #login chat commands in a v1 JSON
// recording, gzipped or plain, and reports whether it changed. Messages are
// matched as decoded: a JSON writer may spell any letter as a \u escape, so
// the raw text proves nothing. A clean file is only read, and a changed one
// replaced by a rename. A file that is not a JSON object is
// ErrUnreadableRecording: nothing about its chat is known.
func RedactJSONFile(path string) (bool, error) {
	needed, err := jsonNeedsMasking(path)
	if err != nil || !needed {
		return false, err
	}
	tmpPath, changed, err := writeMaskedJSON(path)
	if err != nil || !changed {
		return false, err
	}
	if err := replaceStoredFile(tmpPath, path); err != nil {
		os.Remove(tmpPath)
		return false, err
	}
	return true, nil
}

// jsonNeedsMasking reads a v1 JSON recording through, decoding its chat, and
// reports whether any message holds a #login password.
func jsonNeedsMasking(path string) (bool, error) {
	r, _, closeFile, err := openRecordingJSON(path)
	if errors.Is(err, fs.ErrNotExist) {
		return false, err
	}
	if err != nil {
		return false, fmt.Errorf("%w: %w", ErrUnreadableRecording, err)
	}
	defer closeFile()
	needed, err := maskJSONChat(r, io.Discard)
	if err != nil {
		return false, fmt.Errorf("%w: %w", ErrUnreadableRecording, err)
	}
	return needed, nil
}

// openRecordingJSON opens a v1 recording for reading, gzipped or plain:
// legacy uploads may hold plain JSON under a .json.gz name.
func openRecordingJSON(path string) (io.Reader, bool, func(), error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, false, nil, err
	}
	buffered := bufio.NewReader(f)
	if magic, _ := buffered.Peek(2); len(magic) == 2 && magic[0] == 0x1f && magic[1] == 0x8b {
		gz, err := gzip.NewReader(buffered)
		if err != nil {
			f.Close()
			return nil, false, nil, err
		}
		return gz, true, func() { gz.Close(); f.Close() }, nil
	}
	return buffered, false, func() { f.Close() }, nil
}

// writeMaskedJSON writes a recording, with chat passwords masked, to a
// temporary file beside it in the same encoding. The file is removed again
// when nothing changed or anything failed.
func writeMaskedJSON(path string) (tmpPath string, changed bool, err error) {
	src, gzipped, closeSrc, err := openRecordingJSON(path)
	if err != nil {
		return "", false, err
	}
	defer closeSrc()
	tmp, err := createStoredTemp(filepath.Dir(path), "."+filepath.Base(path)+".tmp*")
	if err != nil {
		return "", false, err
	}
	tmpPath = tmp.Name()

	var sink io.Writer = tmp
	var gz *gzip.Writer
	if gzipped {
		gz = gzip.NewWriter(tmp)
		sink = gz
	}
	buffered := bufio.NewWriter(sink)
	changed, err = maskJSONChat(src, buffered)
	if err == nil && changed {
		err = buffered.Flush()
	}
	if err == nil && changed && gz != nil {
		err = gz.Close()
	}
	if closeErr := tmp.Close(); err == nil {
		err = closeErr
	}
	if err != nil || !changed {
		os.Remove(tmpPath)
		return "", false, err
	}
	return tmpPath, true, nil
}

// replaceFile moves a finished temporary file over the recording it replaces.
func replaceFile(tmpPath, path string) error {
	if err := os.Chmod(tmpPath, 0o644); err != nil {
		return err
	}
	return os.Rename(tmpPath, path)
}

// maskJSONChat copies a v1 recording from r to w with the passwords of #login
// chat commands masked, and reports whether there were any. Every other value
// is copied as it was read; only a changed chat event is re-encoded.
func maskJSONChat(r io.Reader, w io.Writer) (bool, error) {
	dec := json.NewDecoder(r)
	out := &stickyWriter{w: w}
	if err := expectDelim(dec, '{'); err != nil {
		return false, err
	}
	out.write([]byte("{"))
	changed := false
	for i := 0; dec.More(); i++ {
		key, err := dec.Token()
		if err != nil {
			return false, err
		}
		var value json.RawMessage
		if err := dec.Decode(&value); err != nil {
			return false, err
		}
		if key == "events" {
			var masked bool
			value, masked = maskChatEvents(value)
			changed = changed || masked
		}
		if i > 0 {
			out.write([]byte(","))
		}
		name, _ := json.Marshal(key) // a decoded key always encodes
		out.write(append(name, ':'))
		out.write(value)
	}
	if err := expectDelim(dec, '}'); err != nil {
		return false, err
	}
	out.write([]byte("}"))
	return changed, out.err
}

// maskChatEvents masks the message of each [frame, "chat", message, ...] event
// in a v1 events array. Anything that is not such an array is left as it is.
func maskChatEvents(raw json.RawMessage) (json.RawMessage, bool) {
	var events []json.RawMessage
	if json.Unmarshal(raw, &events) != nil {
		return raw, false
	}
	changed := false
	for i, event := range events {
		var fields []json.RawMessage
		var kind, message string
		if json.Unmarshal(event, &fields) != nil || len(fields) < 3 ||
			json.Unmarshal(fields[1], &kind) != nil || kind != "chat" ||
			json.Unmarshal(fields[2], &message) != nil {
			continue
		}
		masked := redact.LoginCommand(message)
		if masked == message {
			continue
		}
		// Values decoded from valid JSON encode again without error.
		fields[2], _ = json.Marshal(masked)
		events[i], _ = json.Marshal(fields)
		changed = true
	}
	if !changed {
		return raw, false
	}
	masked, _ := json.Marshal(events)
	return masked, true
}

// expectDelim reads the next token and checks it is the delimiter want.
func expectDelim(dec *json.Decoder, want json.Delim) error {
	tok, err := dec.Token()
	if err != nil {
		return err
	}
	if delim, ok := tok.(json.Delim); !ok || delim != want {
		return fmt.Errorf("expected %q, found %v", want, tok)
	}
	return nil
}

// stickyWriter keeps the first write error and skips every write after it, so
// a sequence of writes is checked once at the end.
type stickyWriter struct {
	w   io.Writer
	err error
}

func (s *stickyWriter) write(data []byte) {
	if s.err == nil {
		_, s.err = s.w.Write(data)
	}
}
