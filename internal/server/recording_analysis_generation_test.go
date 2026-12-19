package server

import (
	"context"
	"errors"
	"io/fs"
	"strconv"
	"testing"
	"testing/fstest"
	"time"

	"github.com/OCAP2/web/internal/storage"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// deniedFile is a file system in which one file is listed but can be neither
// opened nor examined.
type deniedFile struct {
	fstest.MapFS
	name string
}

func (d deniedFile) Open(name string) (fs.File, error) {
	if name == d.name {
		return nil, fs.ErrPermission
	}
	return d.MapFS.Open(name)
}

func (d deniedFile) Stat(name string) (fs.FileInfo, error) {
	if name == d.name {
		return nil, fs.ErrPermission
	}
	return d.MapFS.Stat(name)
}

// generationOf returns the generation of the recording "mission" in data.
func generationOf(t *testing.T, data fs.FS, native bool, chunks chunkCheck) generation {
	t.Helper()
	current, err := recordingGeneration(t.Context(), data, "mission", native, chunks)
	require.NoError(t, err)
	require.NotEmpty(t, current.hash)
	return current
}

// A file that cannot be read is told apart from one that can, and from a
// missing one, but what was read of it is not known.
func TestRecordingGenerationWithUnreadableFiles(t *testing.T) {
	files := fstest.MapFS{"mission/manifest.pb": {Data: []byte("manifest")}, "mission/chunks/0000.pb": {Data: []byte("chunk")}}
	readable := generationOf(t, files, true, chunksHashed)
	require.True(t, readable.whole)
	for name, data := range map[string]fs.FS{
		"chunks path is a file": fstest.MapFS{"mission/manifest.pb": files["mission/manifest.pb"], "mission/chunks": {}},
		"chunk is a directory": fstest.MapFS{"mission/manifest.pb": files["mission/manifest.pb"],
			"mission/chunks/0000.pb": {Mode: fs.ModeDir}},
		"chunk is denied":         deniedFile{files, "mission/chunks/0000.pb"},
		"manifest is a directory": fstest.MapFS{"mission/manifest.pb": {Mode: fs.ModeDir}, "mission/chunks/0000.pb": files["mission/chunks/0000.pb"]},
		"manifest is denied":      deniedFile{files, "mission/manifest.pb"},
	} {
		t.Run(name, func(t *testing.T) {
			got := generationOf(t, data, true, chunksHashed)
			assert.False(t, got.whole)
			assert.NotEqual(t, readable.hash, got.hash)
			assert.Equal(t, got, generationOf(t, data, true, chunksHashed), "unchanged files have one generation")
		})
	}
	missing := generationOf(t, fstest.MapFS{}, true, chunksHashed)
	assert.True(t, missing.whole)
	assert.NotEqual(t, readable.hash, missing.hash)

	canceled, cancel := context.WithCancel(t.Context())
	cancel()
	_, err := recordingGeneration(canceled, files, "mission", false, chunksUnread)
	assert.ErrorIs(t, err, context.Canceled)
}

// Only the files the worker reads count, as it picks them: writing another
// copy or a sidecar must not make a running read start over.
func TestRecordingGenerationCoversTheFilesInUse(t *testing.T) {
	const (
		manifest = "mission/manifest.pb"
		chunk    = "mission/chunks/0000.pb"
		gzipJSON = "mission.json.gz"
		json     = "mission.json"
	)
	for _, test := range []struct {
		name          string
		files         []string
		native        bool
		used, ignored []string
	}{
		{"native", []string{manifest, chunk}, true,
			[]string{manifest, chunk}, []string{json, gzipJSON, manifest + ".zst", manifest + ".gz", chunk + ".zst", chunk + ".gz", "mission/chunks/notes.txt"}},
		{"JSON beside a manifest that is not used", []string{manifest, chunk, json}, false,
			[]string{json, gzipJSON}, []string{manifest, chunk, chunk + ".zst"}},
		{"converted without JSON", []string{manifest, chunk}, false,
			[]string{manifest, chunk, json, gzipJSON}, []string{manifest + ".zst", chunk + ".zst", chunk + ".gz"}},
		{"chunk kept as zstd", []string{manifest, chunk + ".zst"}, true,
			[]string{chunk, chunk + ".zst"}, []string{chunk + ".gz", chunk + ".zst.gz"}},
		{"chunk kept as gzip", []string{manifest, chunk + ".gz"}, true,
			[]string{chunk, chunk + ".zst", chunk + ".gz"}, nil},
	} {
		t.Run(test.name, func(t *testing.T) {
			write := func(extra string) fstest.MapFS {
				data := fstest.MapFS{}
				for _, name := range test.files {
					data[name] = &fstest.MapFile{Data: []byte("before")}
				}
				if extra != "" {
					data[extra] = &fstest.MapFile{Data: []byte("change")} // the same size and time
				}
				return data
			}
			before := generationOf(t, write(""), test.native, chunksHashed)
			require.True(t, before.whole)
			for _, name := range test.used {
				assert.NotEqual(t, before, generationOf(t, write(name), test.native, chunksHashed), name)
			}
			for _, name := range test.ignored {
				assert.Equal(t, before, generationOf(t, write(name), test.native, chunksHashed), name)
			}
		})
	}

	data := fstest.MapFS{manifest: {Data: []byte("manifest")}, json: {Mode: fs.ModeDir}}
	before := generationOf(t, data, false, chunksUnread)
	assert.True(t, before.whole, "a directory named as the JSON copy is another recording's")
	assert.NotEqual(t, before, generationOf(t, data, true, chunksUnread), "a manifest that became usable")
}

// A value that does not depend on the position chunks ignores them. One read
// notices that they changed by their sizes and times, without reading them.
func TestRecordingGenerationChecksChunksAsNeeded(t *testing.T) {
	const chunk = "mission/chunks/0000.pb"
	write := func(content string, modified time.Time) fstest.MapFS {
		return fstest.MapFS{"mission/manifest.pb": {Data: []byte("manifest")}, chunk: {Data: []byte(content), ModTime: modified}}
	}
	at := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	original := write("before", at)
	for _, test := range []struct {
		name  string
		data  fs.FS
		check chunkCheck
		same  bool
	}{
		{"unread", write("replacement", at.Add(time.Hour)), chunksUnread, true},
		{"listed, other time", write("before", at.Add(time.Hour)), chunksListed, false},
		{"listed, other size", write("replacement", at), chunksListed, false},
		{"listed, same size and time", write("change", at), chunksListed, true},
		{"hashed, same size and time", write("change", at), chunksHashed, false},
	} {
		before, after := generationOf(t, original, true, test.check), generationOf(t, test.data, true, test.check)
		assert.Equal(t, test.same, before == after, test.name)
	}
	assert.False(t, generationOf(t, deniedFile{original, chunk}, true, chunksListed).whole)
	assert.True(t, generationOf(t, deniedFile{original, chunk}, true, chunksUnread).whole)
}

// An answer comes from one state of the recording's files. A read during
// which they changed starts over, whether it failed or not, and what it found
// is not kept.
func TestCachedReadStartsOverWhenTheFilesChange(t *testing.T) {
	a := newAgentHarness(t, "public")
	op := a.store(Operation{Filename: "mission"})
	ctx := t.Context()
	cache := newRecentCache[string](4)
	copies, reads := 0, 0
	restore := func() {
		copies++
		a.write("mission.json", "copy "+strconv.Itoa(copies))
	}
	// restoring reads a value while another copy is put in place, as often as
	// changes says.
	restoring := func(changes int, failure error) func(context.Context, Operation) (string, error) {
		reads = 0
		return func(context.Context, Operation) (string, error) {
			reads++
			if reads <= changes {
				restore()
				return "torn", failure
			}
			return "read " + strconv.Itoa(reads), nil
		}
	}
	for _, failure := range []error{nil, errors.New("synthetic failure of a torn read")} {
		a.write("mission.json", "original")
		value, err := cachedRead(ctx, a.h, cache, op, chunksUnread, restoring(2, failure))
		require.NoError(t, err)
		assert.Equal(t, "read 3", value)
		assert.Equal(t, 3, reads)
	}
	a.write("mission.json", "original")
	value, err := cachedRead(ctx, a.h, cache, op, chunksUnread, restoring(0, nil))
	require.NoError(t, err)
	assert.Equal(t, "read 1", value, "nothing was kept for the copy the torn reads began with")

	// A change back to a copy already read is answered from the cache.
	restore()
	value, err = cachedRead(ctx, a.h, cache, op, chunksUnread, func(context.Context, Operation) (string, error) {
		a.write("mission.json", "original")
		return "torn", nil
	})
	require.NoError(t, err)
	assert.Equal(t, "read 1", value)

	_, err = cachedRead(ctx, a.h, cache, op, chunksUnread, restoring(readAttempts, nil))
	require.Equal(t, 0, reads, "the original is kept")
	require.NoError(t, err)
	restore()
	_, err = cachedRead(ctx, a.h, cache, op, chunksUnread, restoring(readAttempts, nil))
	require.ErrorIs(t, err, ErrRecordingUnavailable, "files that keep changing have no answer yet")
	assert.Equal(t, readAttempts, reads)

	// A recording that is replaced or removed while it is read is gone.
	_, err = cachedRead(ctx, a.h, nil, op, chunksUnread, func(context.Context, Operation) (string, error) {
		require.NoError(t, a.repo.Delete(ctx, op.ID))
		return "removed", nil
	})
	assert.ErrorIs(t, err, ErrRecordingUnavailable)
}

func TestCachedReadKeepsOnlyWhatItCanIdentify(t *testing.T) {
	a := newAgentHarness(t, "public")
	op := a.store(Operation{Filename: "mission"})
	reads := 0
	count := func(context.Context, Operation) (int, error) {
		reads++
		return reads, nil
	}
	read := func(cache *recentCache[int]) int {
		value, err := cachedRead(t.Context(), a.h, cache, op, chunksHashed, count)
		require.NoError(t, err)
		return value
	}
	cache := newRecentCache[int](1)
	a.write("mission/manifest.pb", "manifest")
	a.write("mission/chunks/0000.pb/blocked", "a directory where the chunk belongs")
	assert.Equal(t, 1, read(cache))
	assert.Equal(t, 2, read(cache), "the contents of a file that cannot be read are not known")
	a.write("mission.json", "{}")
	assert.Equal(t, 3, read(cache))
	assert.Equal(t, 3, read(cache), "the JSON copy is used and kept")
	assert.Equal(t, 4, read(nil), "no cache keeps nothing")

	failure := errors.New("synthetic read failure")
	_, err := cachedRead(t.Context(), a.h, newRecentCache[int](1), op, chunksHashed, func(context.Context, Operation) (int, error) {
		return 0, failure
	})
	assert.ErrorIs(t, err, failure)
}

func TestCachedReadReturnsCurrentRecordingQueryFailure(t *testing.T) {
	a := newAgentHarness(t, "public")
	op := a.store(Operation{Filename: "mission"})
	cache := newRecentCache[string](1)
	breakQueries(t, a.repo, `CREATE TEMP VIEW operations AS SELECT 1 AS x`)
	value, err := cachedRead(t.Context(), a.h, cache, op, chunksUnread, func(context.Context, Operation) (string, error) {
		t.Fatal("read must not run when the current recording query failed")
		return "", nil
	})
	assert.Error(t, err)
	assert.NotErrorIs(t, err, ErrRecordingUnavailable)
	assert.Empty(t, value)
	breakQueries(t, a.repo, `DROP VIEW temp.operations`)
	value, err = cachedRead(t.Context(), a.h, cache, op, chunksUnread, func(context.Context, Operation) (string, error) {
		return "recovered", nil
	})
	require.NoError(t, err)
	assert.Equal(t, "recovered", value)
}

// positions_at keeps nothing between calls, so a chunk repaired in place is
// read at once, and a change while it reads starts it over.
func TestAgentPositionsAtNoticesChangedChunks(t *testing.T) {
	a := newAgentHarness(t, "public")
	op := a.store(Operation{Filename: "native", StorageFormat: "protobuf", SchemaVersion: 2, ConversionStatus: ConversionStatusCompleted})
	a.write("native/manifest.pb", "manifest")
	a.write("native/chunks/0000.pb", "chunk")
	a.worker.manifest = &storage.Manifest{Version: 2, CaptureDelayMs: 1000, EndFrame: 10}
	a.worker.onFrame = func(reads int) {
		if reads == 1 {
			a.write("native/chunks/0000.pb", "repaired chunk")
		}
	}
	status, env := a.call("positions_at", "", map[string]any{"id": op.ID, "time": 4})
	require.Equal(t, 200, status, env.Error)
	assert.Equal(t, []uint32{4, 4}, a.worker.frameCalls)
	status, _ = a.call("positions_at", "", map[string]any{"id": op.ID, "time": 5})
	require.Equal(t, 200, status)
	assert.Equal(t, []uint32{4, 4, 5}, a.worker.frameCalls)
}

func TestPositionsRetryFrameSelectionAfterNativeRestore(t *testing.T) {
	a := newAgentHarness(t, "public")
	op := a.store(Operation{Filename: "mission", StorageFormat: "protobuf", SchemaVersion: 2, ConversionStatus: ConversionStatusCompleted})
	a.write("mission.json", "fallback")
	a.worker.manifest = &storage.Manifest{Version: 1, CaptureDelayMs: 2000, EndFrame: 10}
	a.worker.onFrame = func(reads int) {
		if reads == 1 {
			a.write("mission/manifest.pb", "restored")
			a.worker.manifest = &storage.Manifest{Version: 2, CaptureDelayMs: 1000, EndFrame: 10}
		}
	}
	status, env := a.call("positions_at", "", map[string]any{"id": op.ID, "time": 4})
	require.Equal(t, 200, status, env.Error)
	assert.Equal(t, []uint32{2, 4}, a.worker.frameCalls)
}
