package ingestion

import (
	"bytes"
	"compress/gzip"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/OCAP2/web/internal/storage"
	pbv2 "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/proto"
)

const storedPassword = "synthetic-password"

// storedV1JSON is a v1 copy as ingestion wrote it before masking.
const storedV1JSON = `{"worldName":"altis","missionName":"Stored chat","events":[` +
	`[1,"connected","Nosey"],` +
	`[2,"chat"," #LOGIN synthetic-password","Nosey","Global"],` +
	`[3,"chat","moving up","Nosey","Side"],` +
	`[4,"chat"],[5,"chat",7,"Nosey"],[6,"chat","#login"],"not an event",[7,8,9]` +
	`],"entities":[{"id":1,"name":"Nosey"}]}`

// storedV2Manifest is a native manifest saved before masking, big enough to
// carry precompressed sidecars.
func storedV2Manifest() *pbv2.Manifest {
	m := &pbv2.Manifest{Version: 2, FrameCount: 10, Events: []*pbv2.Event{
		{FrameNum: 2, Event: &pbv2.Event_Chat{Chat: &pbv2.ChatEvent{Message: "#login " + storedPassword, FromName: "Nosey", Channel: "Global"}}},
		{FrameNum: 3, Event: &pbv2.Event_Chat{Chat: &pbv2.ChatEvent{Message: "moving up", FromName: "Nosey", Channel: "Side"}}},
		{FrameNum: 4, Event: &pbv2.Event_General{General: &pbv2.GeneralEvent{Name: "connected", Message: "Nosey"}}},
	}}
	for i := range 200 {
		m.Soldiers = append(m.Soldiers, &pbv2.SoldierDef{Id: uint32(i), Name: "Rifleman"})
	}
	return m
}

func writeStoredManifest(t *testing.T, dir string, m *pbv2.Manifest) string {
	t.Helper()
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "rec"), 0o755))
	data, err := proto.Marshal(m)
	require.NoError(t, err)
	path := filepath.Join(dir, "rec", "manifest.pb")
	require.NoError(t, storage.WriteArtifact(path, data))
	return path
}

func writeGzip(t *testing.T, path, content string) {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	_, err := gz.Write([]byte(content))
	require.NoError(t, err)
	require.NoError(t, gz.Close())
	require.NoError(t, os.WriteFile(path, buf.Bytes(), 0o644))
}

func readGzipFile(t *testing.T, path string) string {
	t.Helper()
	f, err := os.Open(path)
	require.NoError(t, err)
	defer f.Close()
	gz, err := gzip.NewReader(f)
	require.NoError(t, err)
	data, err := io.ReadAll(gz)
	require.NoError(t, err)
	return string(data)
}

// redactAll checks every part of a recording, as the server does, and joins
// what failed.
func redactAll(dataDir, filename string) (bool, error) {
	changed := false
	var errs []error
	for part := range NumChatParts {
		partChanged, err := RedactStoredChat(dataDir, filename, part)
		changed = changed || partChanged
		errs = append(errs, err)
	}
	return changed, errors.Join(errs...)
}

func readManifestFile(t *testing.T, path string) *pbv2.Manifest {
	t.Helper()
	data, err := os.ReadFile(path)
	require.NoError(t, err)
	var m pbv2.Manifest
	require.NoError(t, proto.Unmarshal(data, &m))
	return &m
}

func TestRedactStoredChatMasksV2ManifestAndCopy(t *testing.T) {
	dir := t.TempDir()
	manifestPath := writeStoredManifest(t, dir, storedV2Manifest())
	require.FileExists(t, manifestPath+".gz", "the fixture has a sidecar to replace")
	writeGzip(t, filepath.Join(dir, "rec.json.gz"), storedV1JSON)

	changed, err := redactAll(dir, "rec")
	require.NoError(t, err)
	assert.True(t, changed)

	m := readManifestFile(t, manifestPath)
	assert.Equal(t, "#login ********", m.Events[0].GetChat().Message)
	assert.Equal(t, "Nosey", m.Events[0].GetChat().FromName)
	assert.Equal(t, "moving up", m.Events[1].GetChat().Message)
	assert.Equal(t, "connected", m.Events[2].GetGeneral().Name)
	assert.Len(t, m.Soldiers, 200)
	assert.NotContains(t, readGzipFile(t, manifestPath+".gz"), storedPassword, "the sidecar is replaced too")

	copyJSON := readGzipFile(t, filepath.Join(dir, "rec.json.gz"))
	assert.NotContains(t, copyJSON, storedPassword)
	assert.Contains(t, copyJSON, `[2,"chat","#LOGIN ********","Nosey","Global"]`)
	assert.Contains(t, copyJSON, `[3,"chat","moving up","Nosey","Side"]`, "other events are copied as they were")
	assert.Contains(t, copyJSON, `"entities":[{"id":1,"name":"Nosey"}]`)
	assert.True(t, strings.HasPrefix(copyJSON, `{"worldName":"altis","missionName":"Stored chat",`), "keys keep their order")

	changed, err = redactAll(dir, "rec")
	require.NoError(t, err)
	assert.False(t, changed, "a masked recording has nothing left to change")
}

func TestRedactStoredChatJSONEncodings(t *testing.T) {
	t.Run("plain JSON", func(t *testing.T) {
		dir := t.TempDir()
		require.NoError(t, os.WriteFile(filepath.Join(dir, "rec.json"), []byte(storedV1JSON), 0o644))
		changed, err := redactAll(dir, "rec")
		require.NoError(t, err)
		assert.True(t, changed)
		data, err := os.ReadFile(filepath.Join(dir, "rec.json"))
		require.NoError(t, err)
		assert.NotContains(t, string(data), storedPassword)
		assert.Contains(t, string(data), `"#LOGIN ********"`)
	})

	t.Run("plain JSON under a .json.gz name stays plain", func(t *testing.T) {
		dir := t.TempDir()
		require.NoError(t, os.WriteFile(filepath.Join(dir, "rec.json.gz"), []byte(storedV1JSON), 0o644))
		changed, err := redactAll(dir, "rec")
		require.NoError(t, err)
		assert.True(t, changed)
		data, err := os.ReadFile(filepath.Join(dir, "rec.json.gz"))
		require.NoError(t, err)
		assert.True(t, strings.HasPrefix(string(data), "{"))
		assert.NotContains(t, string(data), storedPassword)
	})

	t.Run("mentions login but holds no password", func(t *testing.T) {
		dir := t.TempDir()
		path := filepath.Join(dir, "rec.json.gz")
		writeGzip(t, path, `{"missionName":"Login practice","events":[[1,"chat","#login"]]}`)
		before, err := os.ReadFile(path)
		require.NoError(t, err)
		changed, err := redactAll(dir, "rec")
		require.NoError(t, err)
		assert.False(t, changed)
		after, err := os.ReadFile(path)
		require.NoError(t, err)
		assert.Equal(t, before, after, "nothing to mask leaves the file alone")
		leftovers, err := filepath.Glob(filepath.Join(dir, ".*tmp*"))
		require.NoError(t, err)
		assert.Empty(t, leftovers)
	})

	t.Run("never mentions login", func(t *testing.T) {
		dir := t.TempDir()
		writeGzip(t, filepath.Join(dir, "rec.json.gz"), `{"events":[[1,"chat","moving up"]]}`)
		changed, err := redactAll(dir, "rec")
		require.NoError(t, err)
		assert.False(t, changed)
	})

	t.Run("a command spelled with JSON escapes is masked", func(t *testing.T) {
		dir := t.TempDir()
		path := filepath.Join(dir, "rec.json.gz")
		writeGzip(t, path, `{"events":[[2,"chat","\u0023\u006C\u006f\u0067\u0069\u006e synthetic-\u0070assword","Nosey","Global"]]}`)
		require.NotContains(t, strings.ToLower(readGzipFile(t, path)), "login", "the raw text never spells the command")
		changed, err := redactAll(dir, "rec")
		require.NoError(t, err)
		assert.True(t, changed)
		masked := readGzipFile(t, path)
		assert.NotContains(t, masked, "synthetic-")
		assert.Contains(t, masked, `"#login ********"`)
	})

	t.Run("both names of the JSON are masked", func(t *testing.T) {
		dir := t.TempDir()
		writeGzip(t, filepath.Join(dir, "rec.json.gz"), storedV1JSON)
		require.NoError(t, os.WriteFile(filepath.Join(dir, "rec.json"), []byte(storedV1JSON), 0o644))
		changed, err := redactAll(dir, "rec")
		require.NoError(t, err)
		assert.True(t, changed)
		assert.NotContains(t, readGzipFile(t, filepath.Join(dir, "rec.json.gz")), storedPassword)
		data, err := os.ReadFile(filepath.Join(dir, "rec.json"))
		require.NoError(t, err)
		assert.NotContains(t, string(data), storedPassword)
	})

	t.Run("a file that is not a JSON recording is not passed as clean", func(t *testing.T) {
		dir := t.TempDir()
		require.NoError(t, os.WriteFile(filepath.Join(dir, "rec.json"), []byte("not json"), 0o644))
		_, err := redactAll(dir, "rec")
		assert.ErrorIs(t, err, ErrUnreadableRecording)
		assert.ErrorContains(t, err, "rec.json")
	})

	t.Run("no files", func(t *testing.T) {
		changed, err := redactAll(t.TempDir(), "missing")
		require.NoError(t, err)
		assert.False(t, changed)
	})
}

func TestRedactStoredChatManifestCases(t *testing.T) {
	t.Run("converted v1 manifest is left alone", func(t *testing.T) {
		dir := t.TempDir()
		require.NoError(t, os.MkdirAll(filepath.Join(dir, "rec"), 0o755))
		require.NoError(t, os.WriteFile(filepath.Join(dir, "rec", "manifest.pb"), []byte{0x08, 0x01}, 0o644))
		changed, err := redactAll(dir, "rec")
		require.NoError(t, err)
		assert.False(t, changed)
	})

	t.Run("manifest without a password", func(t *testing.T) {
		dir := t.TempDir()
		m := storedV2Manifest()
		m.Events = m.Events[1:]
		writeStoredManifest(t, dir, m)
		changed, err := redactAll(dir, "rec")
		require.NoError(t, err)
		assert.False(t, changed)
	})

	t.Run("unreadable manifest", func(t *testing.T) {
		dir := t.TempDir()
		require.NoError(t, os.MkdirAll(filepath.Join(dir, "rec", "manifest.pb"), 0o755))
		_, err := redactAll(dir, "rec")
		assert.ErrorContains(t, err, "rec/manifest.pb")
	})

	t.Run("corrupt manifest", func(t *testing.T) {
		dir := t.TempDir()
		require.NoError(t, os.MkdirAll(filepath.Join(dir, "rec"), 0o755))
		require.NoError(t, os.WriteFile(filepath.Join(dir, "rec", "manifest.pb"), []byte{0x08, 0x02, 0xff}, 0o644))
		_, err := redactAll(dir, "rec")
		assert.ErrorContains(t, err, "rec/manifest.pb")
	})

	t.Run("a manifest of no known schema is not passed as clean", func(t *testing.T) {
		for name, data := range map[string][]byte{
			"no version":       {0x12, 0x05, '#', 'l', 'o', 'g', 'i'},
			"a later version":  {0x08, 0x03},
			"damaged up front": {0xff, 0xff, 0xff},
		} {
			dir := t.TempDir()
			require.NoError(t, os.MkdirAll(filepath.Join(dir, "rec"), 0o755))
			require.NoError(t, os.WriteFile(filepath.Join(dir, "rec", "manifest.pb"), data, 0o644))
			changed, err := RedactStoredChat(dir, "rec", ChatManifest)
			assert.ErrorIs(t, err, errUnknownManifest, name)
			assert.False(t, changed, name)
		}
	})

	t.Run("marshal failure", func(t *testing.T) {
		dir := t.TempDir()
		writeStoredManifest(t, dir, storedV2Manifest())
		orig := marshalStoredManifest
		t.Cleanup(func() { marshalStoredManifest = orig })
		marshalStoredManifest = func(proto.Message) ([]byte, error) { return nil, errors.New("marshal failed") }
		_, err := redactAll(dir, "rec")
		assert.ErrorContains(t, err, "marshal failed")
	})

	t.Run("replace failure", func(t *testing.T) {
		dir := t.TempDir()
		writeStoredManifest(t, dir, storedV2Manifest())
		orig := replaceStoredArtifact
		t.Cleanup(func() { replaceStoredArtifact = orig })
		replaceStoredArtifact = func(string, []byte) error { return errors.New("replace failed") }
		_, err := redactAll(dir, "rec")
		assert.ErrorContains(t, err, "replace failed")
	})

	t.Run("each part is checked on its own", func(t *testing.T) {
		dir := t.TempDir()
		manifestPath := writeStoredManifest(t, dir, storedV2Manifest())
		require.NoError(t, os.WriteFile(filepath.Join(dir, "rec.json.gz"), []byte("\x1f\x8bnot gzip"), 0o644))
		require.NoError(t, os.WriteFile(filepath.Join(dir, "rec.json"), []byte(storedV1JSON), 0o644))

		changed, err := RedactStoredChat(dir, "rec", ChatJSONGzip)
		assert.ErrorContains(t, err, "rec.json.gz")
		assert.ErrorIs(t, err, ErrUnreadableRecording)
		assert.False(t, changed)

		changed, err = RedactStoredChat(dir, "rec", ChatManifest)
		require.NoError(t, err, "a damaged copy does not fail the manifest")
		assert.True(t, changed)
		assert.Equal(t, "#login ********", readManifestFile(t, manifestPath).Events[0].GetChat().Message)

		changed, err = RedactStoredChat(dir, "rec", ChatJSON)
		require.NoError(t, err, "nor the other name of the JSON")
		assert.True(t, changed)
		data, err := os.ReadFile(filepath.Join(dir, "rec.json"))
		require.NoError(t, err)
		assert.NotContains(t, string(data), storedPassword)
	})

	t.Run("no such part", func(t *testing.T) {
		_, err := RedactStoredChat(t.TempDir(), "rec", NumChatParts)
		assert.ErrorContains(t, err, "no chat part")
	})
}

// A sidecar asked for by name is served as it is, so one the manifest does not
// vouch for is never passed as clean.
func TestRedactStoredChatChecksSidecarsWithoutAManifest(t *testing.T) {
	leakySidecar := func(t *testing.T) []byte {
		t.Helper()
		data, err := proto.Marshal(storedV2Manifest())
		require.NoError(t, err)
		return data
	}

	for _, encoding := range storage.PrecompressEncodings {
		t.Run(encoding+" sidecar left without its manifest", func(t *testing.T) {
			dir := t.TempDir()
			path := writeStoredManifest(t, dir, storedV2Manifest())
			require.FileExists(t, path+storage.PrecompressSuffix[encoding])
			for _, other := range storage.PrecompressEncodings {
				if other != encoding {
					require.NoError(t, os.Remove(path+storage.PrecompressSuffix[other]))
				}
			}
			require.NoError(t, os.Remove(path))

			changed, err := RedactStoredChat(dir, "rec", ChatManifest)
			assert.ErrorContains(t, err, "manifest.pb"+storage.PrecompressSuffix[encoding]+" may hold chat with no manifest")
			assert.False(t, changed)
			assert.FileExists(t, path+storage.PrecompressSuffix[encoding], "nothing is deleted on a guess")
		})
	}

	t.Run("the sidecars of a converted manifest are checked too", func(t *testing.T) {
		dir := t.TempDir()
		path := filepath.Join(dir, "rec", "manifest.pb")
		require.NoError(t, os.MkdirAll(filepath.Dir(path), 0o755))
		require.NoError(t, os.WriteFile(path, []byte{0x08, 0x01}, 0o644))
		writeGzip(t, path+".gz", string(leakySidecar(t)))

		changed, err := RedactStoredChat(dir, "rec", ChatManifest)
		require.NoError(t, err)
		assert.True(t, changed)
		assert.NoFileExists(t, path+".gz", "a manifest this small carries none")
		data, err := os.ReadFile(path)
		require.NoError(t, err)
		assert.Equal(t, []byte{0x08, 0x01}, data, "the converted manifest itself is left alone")
	})
}

// A replacement that stopped after the manifest was masked, or any other
// sidecar out of step with it, is caught on the next check: the raw manifest
// alone no longer certifies a sidecar that can be requested by name.
func TestRedactStoredChatRewritesStaleSidecars(t *testing.T) {
	leakySidecar := func(t *testing.T) (string, []byte) {
		t.Helper()
		dir := t.TempDir()
		path := writeStoredManifest(t, dir, storedV2Manifest())
		leaky, err := os.ReadFile(path + ".zst")
		require.NoError(t, err)
		masked := storedV2Manifest()
		masked.Events[0].GetChat().Message = "#login ********"
		data, err := proto.Marshal(masked)
		require.NoError(t, err)
		require.NoError(t, os.WriteFile(path, data, 0o644))
		require.NoError(t, os.WriteFile(path+".zst", leaky, 0o644))
		return dir, data
	}

	t.Run("a sidecar of the unmasked manifest is written again", func(t *testing.T) {
		dir, data := leakySidecar(t)
		path := filepath.Join(dir, "rec", "manifest.pb")
		changed, err := redactAll(dir, "rec")
		require.NoError(t, err)
		assert.True(t, changed)
		match, err := storage.SidecarsMatch(path, data)
		require.NoError(t, err)
		assert.True(t, match)

		changed, err = redactAll(dir, "rec")
		require.NoError(t, err)
		assert.False(t, changed, "matching sidecars are left alone")
	})

	t.Run("a failed rewrite is reported", func(t *testing.T) {
		dir, _ := leakySidecar(t)
		orig := rewriteStoredSidecars
		t.Cleanup(func() { rewriteStoredSidecars = orig })
		rewriteStoredSidecars = func(string, []byte) error { return errors.New("sidecar write failed") }
		_, err := redactAll(dir, "rec")
		assert.ErrorContains(t, err, "sidecar write failed")
	})

	t.Run("an unreadable sidecar is reported", func(t *testing.T) {
		dir := t.TempDir()
		m := storedV2Manifest()
		m.Events = m.Events[1:]
		path := writeStoredManifest(t, dir, m)
		require.NoError(t, os.Remove(path+".zst"))
		require.NoError(t, os.MkdirAll(path+".zst", 0o755))
		_, err := redactAll(dir, "rec")
		assert.ErrorContains(t, err, "rec/manifest.pb")
	})
}

// failingTemp stands in for the temporary file: writes succeed until limit
// bytes have been written, and Close returns closeErr.
type failingTemp struct {
	limit    int
	written  int
	closeErr error
}

func (f *failingTemp) Write(p []byte) (int, error) {
	if f.written+len(p) > f.limit {
		return 0, errors.New("disk full")
	}
	f.written += len(p)
	return len(p), nil
}
func (f *failingTemp) Close() error { return f.closeErr }
func (f *failingTemp) Name() string { return "synthetic-temp" }

// A recording counts as checked only once its file is read to the end: a gzip
// stream cut short or damaged after the recording's last brace, or anything
// but whitespace after the recording, leaves it unchecked and the file as it
// was.
func TestRedactJSONFileReadsToTheEnd(t *testing.T) {
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	_, err := gz.Write([]byte(storedV1JSON + "\n"))
	require.NoError(t, err)
	require.NoError(t, gz.Close())
	whole := buf.Bytes()
	wrongChecksum := bytes.Clone(whole)
	wrongChecksum[len(wrongChecksum)-8] ^= 0xff

	for name, tc := range map[string]struct {
		data []byte
		err  error // nil for the syntax error of what follows the recording
	}{
		"a gzip stream without its trailer":    {whole[:len(whole)-8], io.ErrUnexpectedEOF},
		"a gzip stream cut inside its trailer": {whole[:len(whole)-3], io.ErrUnexpectedEOF},
		"a gzip stream with a wrong checksum":  {wrongChecksum, gzip.ErrChecksum},
		"bytes after the gzip stream":          {append(bytes.Clone(whole), "#login "+storedPassword...), gzip.ErrHeader},
		"JSON after the recording":             {[]byte(`{"events":[]}` + "\n" + storedV1JSON), nil},
	} {
		t.Run(name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "rec.json.gz")
			require.NoError(t, os.WriteFile(path, tc.data, 0o644))
			_, err := RedactJSONFile(path)
			assert.ErrorIs(t, err, ErrUnreadableRecording)
			if tc.err != nil {
				assert.ErrorIs(t, err, tc.err)
			} else {
				assert.ErrorContains(t, err, "after the recording")
			}
			after, err := os.ReadFile(path)
			require.NoError(t, err)
			assert.Equal(t, tc.data, after, "the file is left as it was")
		})
	}

	t.Run("whitespace after the recording is kept", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "rec.json.gz")
		require.NoError(t, os.WriteFile(path, whole, 0o644))
		changed, err := RedactJSONFile(path)
		require.NoError(t, err)
		assert.True(t, changed)
		masked := readGzipFile(t, path)
		assert.NotContains(t, masked, storedPassword)
		assert.True(t, strings.HasSuffix(masked, "]}\n"), "the masked file ends as the original did")
	})
}

func TestRedactStoredChatJSONFailures(t *testing.T) {
	withTemp := func(t *testing.T, temp storedTemp, err error) {
		orig := createStoredTemp
		t.Cleanup(func() { createStoredTemp = orig })
		createStoredTemp = func(string, string) (storedTemp, error) { return temp, err }
	}
	gzipped := func(t *testing.T) string {
		path := filepath.Join(t.TempDir(), "rec.json.gz")
		writeGzip(t, path, storedV1JSON)
		return path
	}
	plain := func(t *testing.T) string {
		path := filepath.Join(t.TempDir(), "rec.json")
		require.NoError(t, os.WriteFile(path, []byte(storedV1JSON), 0o644))
		return path
	}

	t.Run("stat", func(t *testing.T) {
		_, err := redactStoredJSON("bad\x00path")
		assert.Error(t, err)
	})
	t.Run("open", func(t *testing.T) {
		_, err := RedactJSONFile(filepath.Join(t.TempDir(), "missing.json"))
		assert.ErrorIs(t, err, os.ErrNotExist)
		assert.NotErrorIs(t, err, ErrUnreadableRecording, "a missing file is not a bad recording")
		_, _, err = writeMaskedJSON(filepath.Join(t.TempDir(), "missing.json"))
		assert.Error(t, err)
	})
	t.Run("read", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "rec.json")
		require.NoError(t, os.MkdirAll(dir, 0o755))
		_, err := RedactJSONFile(dir)
		assert.Error(t, err)
	})
	t.Run("temporary file", func(t *testing.T) {
		withTemp(t, nil, errors.New("no temp"))
		_, err := RedactJSONFile(gzipped(t))
		assert.ErrorContains(t, err, "no temp")
	})
	t.Run("malformed JSON", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "rec.json")
		require.NoError(t, os.WriteFile(path, []byte(`{"login":`), 0o644))
		_, err := RedactJSONFile(path)
		assert.ErrorIs(t, err, ErrUnreadableRecording)
	})
	t.Run("flush", func(t *testing.T) {
		withTemp(t, &failingTemp{}, nil)
		_, err := RedactJSONFile(plain(t))
		assert.ErrorContains(t, err, "disk full")
	})
	t.Run("gzip close", func(t *testing.T) {
		withTemp(t, &failingTemp{limit: 10}, nil)
		_, err := RedactJSONFile(gzipped(t))
		assert.ErrorContains(t, err, "disk full")
	})
	t.Run("close", func(t *testing.T) {
		withTemp(t, &failingTemp{limit: 1 << 20, closeErr: errors.New("close failed")}, nil)
		_, err := RedactJSONFile(plain(t))
		assert.ErrorContains(t, err, "close failed")
	})
	t.Run("replace", func(t *testing.T) {
		path := plain(t)
		orig := replaceStoredFile
		t.Cleanup(func() { replaceStoredFile = orig })
		replaceStoredFile = func(string, string) error { return errors.New("rename failed") }
		_, err := RedactJSONFile(path)
		assert.ErrorContains(t, err, "rename failed")
		leftovers, err := filepath.Glob(filepath.Join(filepath.Dir(path), ".*tmp*"))
		require.NoError(t, err)
		assert.Empty(t, leftovers, "the temporary file is removed")
		data, err := os.ReadFile(path)
		require.NoError(t, err)
		assert.Equal(t, storedV1JSON, string(data))
	})
}

func TestReplaceFile(t *testing.T) {
	dir := t.TempDir()
	assert.Error(t, replaceFile(filepath.Join(dir, "missing"), filepath.Join(dir, "target")), "chmod of a missing file")

	tmp := filepath.Join(dir, "tmp")
	require.NoError(t, os.WriteFile(tmp, []byte("x"), 0o600))
	assert.Error(t, replaceFile(tmp, filepath.Join(dir, "no-such-dir", "target")), "rename into a missing directory")
}
