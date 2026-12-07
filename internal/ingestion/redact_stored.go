package ingestion

import (
	"bufio"
	"compress/gzip"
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

// ErrUnreadableRecording is returned for a v1 recording that is not one JSON
// object, plain or gzipped, whole to the end of its file: its chat cannot be
// checked.
var ErrUnreadableRecording = errors.New("not a readable JSON recording")

// storedTemp is the temporary file a rewritten JSON recording is written to.
type storedTemp interface {
	io.Writer
	Close() error
	Name() string
}

// A ChatPart is one form of a recording, served under names of its own, that
// can hold chat. Each part is checked on its own and served once it is clean,
// so a damaged copy in one form does not keep the other from playing.
type ChatPart int

const (
	// ChatManifest is the manifest in the recording's directory, with its
	// precompressed sidecars.
	ChatManifest ChatPart = iota
	// ChatJSONGzip is the v1 JSON named <recording>.json.gz, gzipped or plain:
	// the copy of a v2 recording, or an upload.
	ChatJSONGzip
	// ChatJSON is the v1 JSON named <recording>.json.
	ChatJSON
	// NumChatParts is the number of parts.
	NumChatParts
)

// errUnknownManifest is a manifest of no schema this server writes, such as
// one damaged before its version: nothing about its chat is known.
var errUnknownManifest = errors.New("not a manifest of a known schema")

// RedactStoredChat masks the password of #login chat commands in one part of
// a recording stored before ingestion masked them. It reports whether a file
// changed, and fails unless the part is known to be clean; a part with no file
// is. A file is replaced by a rename, so a request reads the old bytes or the
// new ones.
//
// Chunks hold no chat, and a converted v1 manifest holds none from before
// conversion carried chat, which masks it on the way since.
func RedactStoredChat(dataDir, filename string, part ChatPart) (bool, error) {
	var name string
	var redactPart func(string) (bool, error)
	switch part {
	case ChatManifest:
		name, redactPart = filepath.Join(filename, "manifest.pb"), redactManifestChat
	case ChatJSONGzip:
		name, redactPart = filename+".json.gz", redactStoredJSON
	case ChatJSON:
		name, redactPart = filename+".json", redactStoredJSON
	default:
		return false, fmt.Errorf("no chat part %d", part)
	}
	changed, err := redactPart(filepath.Join(dataDir, name))
	if err != nil {
		return false, fmt.Errorf("mask chat in %s: %w", filepath.ToSlash(name), err)
	}
	return changed, nil
}

// redactManifestChat masks chat passwords in a recording's manifest, and
// makes sure each precompressed sidecar of it decodes to the manifest: a
// sidecar can be asked for by name, so one from before masking, or one a
// replacement left half done, is written again. A sidecar with no manifest to
// check it against fails, and so does a manifest of no known schema.
func redactManifestChat(path string) (bool, error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return false, sidecarsWithoutManifest(path)
	}
	if err != nil {
		return false, err
	}
	switch storage.ManifestVersion(data) {
	case uint64(storage.SchemaVersionV1):
		// Converted: its chat was masked on the way, if it carried any.
	case uint64(storage.SchemaVersionV2):
		masked, changed, err := maskManifestChat(data)
		if err != nil {
			return false, err
		}
		if changed {
			if err := replaceStoredArtifact(path, masked); err != nil {
				return false, err
			}
			return true, nil
		}
	default:
		return false, errUnknownManifest
	}
	match, err := storage.SidecarsMatch(path, data)
	if err != nil || match {
		return false, err
	}
	if err := rewriteStoredSidecars(path, data); err != nil {
		return false, err
	}
	return true, nil
}

// maskManifestChat masks the chat passwords in an encoded v2 manifest, and
// reports whether any was there.
func maskManifestChat(data []byte) ([]byte, bool, error) {
	var manifest pbv2.Manifest
	if err := proto.Unmarshal(data, &manifest); err != nil {
		return nil, false, err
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
		return data, false, nil
	}
	masked, err := marshalStoredManifest(&manifest)
	if err != nil {
		return nil, false, err
	}
	return masked, true, nil
}

// sidecarsWithoutManifest fails if a precompressed sidecar of a missing
// manifest is there, as one a partial restore left behind would be: it can be
// asked for by name, and with no manifest there is nothing to check it
// against or write it again from.
func sidecarsWithoutManifest(path string) error {
	for _, encoding := range storage.PrecompressEncodings {
		sidecar := path + storage.PrecompressSuffix[encoding]
		if _, err := os.Lstat(sidecar); !errors.Is(err, fs.ErrNotExist) {
			return fmt.Errorf("%s may hold chat with no manifest to check it against", filepath.Base(sidecar))
		}
	}
	return nil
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
// replaced by a rename. A file that is not one JSON object, with nothing but
// whitespace after it and its gzip stream whole, is ErrUnreadableRecording:
// nothing about its chat is known, and nothing reading it can trust it.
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
	changed, err = maskJSONChat(src, sink)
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
