package server

import (
	"context"
	"io/fs"
	"testing"
	"testing/fstest"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// unavailableAnalysisFile simulates an artifact that becomes unreadable after
// its metadata was read.
type unavailableAnalysisFile struct{ fstest.MapFS }

func (unavailableAnalysisFile) Open(string) (fs.File, error) { return nil, fs.ErrPermission }

func TestRecordingGenerationRequiresReadableArtifacts(t *testing.T) {
	ctx := t.Context()
	base := fstest.MapFS{"mission.json": {Data: []byte("source")}}
	invalid := []struct {
		name string
		data fs.FS
	}{
		{"chunks path is a file", fstest.MapFS{"mission/chunks": {}}},
		{"artifact is a directory", fstest.MapFS{"mission.json": {Mode: fs.ModeDir}}},
		{"chunk is a directory", fstest.MapFS{"mission/chunks/0000.pb": {Mode: fs.ModeDir}}},
		{"artifact cannot be opened", unavailableAnalysisFile{base}},
	}
	for _, test := range invalid {
		t.Run(test.name, func(t *testing.T) {
			generation, ok := recordingGeneration(ctx, test.data, "mission", false, true)
			assert.Empty(t, generation)
			assert.False(t, ok)
		})
	}
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	_, ok := recordingGeneration(canceled, base, "mission", false, false)
	assert.False(t, ok)
}

func TestRecordingGenerationIncludesCompressedChunks(t *testing.T) {
	data := fstest.MapFS{"mission/chunks/0000.pb.zst": {Data: []byte("one")}, "mission/chunks/0001.pb.gz": {Data: []byte("two")}}
	before, ok := recordingGeneration(t.Context(), data, "mission", true, true)
	require.True(t, ok)
	data["mission/chunks/0000.pb.zst"].Data = []byte("new")
	second, ok := recordingGeneration(t.Context(), data, "mission", true, true)
	require.True(t, ok)
	assert.NotEqual(t, before, second)
	data["mission/chunks/0001.pb.gz"].Data = []byte("new")
	after, ok := recordingGeneration(t.Context(), data, "mission", true, true)
	require.True(t, ok)
	assert.NotEqual(t, second, after)
}

func TestRecordingGenerationHashesOnlyNeededCopies(t *testing.T) {
	data := fstest.MapFS{
		"mission/manifest.pb":       {Data: []byte("native")},
		"mission.json.gz":           {Data: []byte("broken")},
		"mission.json":              {Data: []byte("before")},
		"mission/chunks/0000.pb":    {Data: []byte("source")},
		"mission/chunks/0000.pb.gz": {Data: []byte("unused")},
	}
	ctx := t.Context()
	native, ok := recordingGeneration(ctx, data, "mission", true, true)
	require.True(t, ok)
	fallback, ok := recordingGeneration(ctx, data, "mission", false, true)
	require.True(t, ok)
	data["mission.json"].Data = []byte("repair")
	data["mission/chunks/0000.pb.gz"].Data = []byte("change")
	after, ok := recordingGeneration(ctx, data, "mission", true, true)
	require.True(t, ok)
	assert.Equal(t, native, after)
	after, ok = recordingGeneration(ctx, data, "mission", false, true)
	require.True(t, ok)
	assert.NotEqual(t, fallback, after)
	fallback = after
	data["mission/chunks/0000.pb"].Data = []byte("repair")
	after, ok = recordingGeneration(ctx, data, "mission", false, true)
	require.True(t, ok)
	assert.Equal(t, fallback, after, "JSON analysis does not read protobuf chunks")
}

func TestCachedReadDoesNotSaveResultIfArtifactsChangeDuringRead(t *testing.T) {
	a := newAgentHarness(t, "public")
	op := a.store(Operation{Filename: "mission"})
	ctx := t.Context()
	cache := newRecentCache[string](1)
	a.write("mission.json", "before")
	value, err := cachedRead(ctx, a.h, cache, op, false, func(context.Context, Operation) (string, error) {
		a.write("mission.json", "during")
		return "during", nil
	})
	require.NoError(t, err)
	assert.Equal(t, "during", value)
	a.write("mission.json", "before")
	value, err = cachedRead(ctx, a.h, cache, op, false, func(context.Context, Operation) (string, error) {
		return "before", nil
	})
	require.NoError(t, err)
	assert.Equal(t, "before", value)
}

func TestCachedReadReturnsCurrentRecordingQueryFailure(t *testing.T) {
	a := newAgentHarness(t, "public")
	op := a.store(Operation{Filename: "mission"})
	cache := newRecentCache[string](1)
	breakQueries(t, a.repo, `CREATE TEMP VIEW operations AS SELECT 1 AS x`)
	value, err := cachedRead(t.Context(), a.h, cache, op, false, func(context.Context, Operation) (string, error) {
		t.Fatal("read must not run when the current recording query failed")
		return "", nil
	})
	assert.Error(t, err)
	assert.NotErrorIs(t, err, ErrRecordingUnavailable)
	assert.Empty(t, value)
	breakQueries(t, a.repo, `DROP VIEW temp.operations`)
	value, err = cachedRead(t.Context(), a.h, cache, op, false, func(context.Context, Operation) (string, error) {
		return "recovered", nil
	})
	require.NoError(t, err)
	assert.Equal(t, "recovered", value)
}
