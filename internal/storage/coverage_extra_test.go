package storage

import (
	"bufio"
	"compress/gzip"
	"context"
	"errors"
	"io"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/OCAP2/web/internal/testfs"
	pbv1 "github.com/OCAP2/web/pkg/schemas/protobuf/v1"
	"github.com/klauspost/compress/zstd"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/proto"
)

func TestJSONEngine_LoadErrors(t *testing.T) {
	eng := NewJSONEngine(t.TempDir())
	_, err := eng.loadGzipJSON(filepath.Join(t.TempDir(), "missing.json.gz"))
	assert.Error(t, err)
	_, err = eng.loadPlainJSON(filepath.Join(t.TempDir(), "missing.json"))
	assert.Error(t, err)
}

func TestPlayerSnapshots_ExtraBranches(t *testing.T) {
	// Nil event in SplitPlayerSnapshots
	manifest, byUnit := SplitPlayerSnapshots([]*pbv1.Event{nil, {Type: "killed", Message: "x"}})
	assert.Len(t, manifest, 1)
	assert.Empty(t, byUnit)

	// MkdirAll error (outputPath is an existing regular file)
	dir := t.TempDir()
	filePath := filepath.Join(dir, "file")
	require.NoError(t, os.WriteFile(filePath, []byte("x"), 0644))
	err := WritePlayerSnapshots(filePath, map[uint32][]*pbv1.Event{
		1: {{Type: "playerSnapshot", Message: `{"id":1}`}},
	})
	assert.Error(t, err)

	// proto.Marshal error (invalid UTF-8 in proto3 string field)
	err = WritePlayerSnapshots(t.TempDir(), map[uint32][]*pbv1.Event{
		1: {{Type: "playerSnapshot", Message: "\xff"}},
	})
	assert.ErrorContains(t, err, "marshal snapshots")

	// WriteArtifact error (target 1.pb is an existing directory)
	outDir := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(outDir, SnapshotsDirName, "1.pb"), 0755))
	err = WritePlayerSnapshots(outDir, map[uint32][]*pbv1.Event{
		1: {{Type: "playerSnapshot", Message: "{}"}},
	})
	assert.ErrorContains(t, err, "write snapshots")
}

func TestProtobufEngine_ExtraBranches(t *testing.T) {
	dir := t.TempDir()
	eng := NewProtobufEngine(dir)

	// manifest.pb is a directory -> io.ReadAll fails
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "dir_manifest", "manifest.pb"), 0755))
	_, err := eng.GetManifest(context.Background(), "dir_manifest")
	assert.Error(t, err)

	// v1 manifest with Events
	pbManifest := &pbv1.Manifest{
		Version:     1,
		WorldName:   "altis",
		MissionName: "M",
		Events: []*pbv1.Event{
			{FrameNum: 1, Type: "killed", SourceId: 1, TargetId: 2, Message: "hit", Distance: 10, Weapon: "rifle", PosX: 1, PosY: 2, ObjectType: "unit", UnitName: "U", Side: "WEST"},
		},
	}
	raw, err := proto.Marshal(pbManifest)
	require.NoError(t, err)
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "with_events"), 0755))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "with_events", "manifest.pb"), raw, 0644))
	got, err := eng.GetManifest(context.Background(), "with_events")
	require.NoError(t, err)
	assert.Len(t, got.Events, 1)

	// protobufVersion edge cases
	assert.Equal(t, uint64(0), protobufVersion(nil))
	assert.Equal(t, uint64(0), protobufVersion([]byte{0x80}))       // invalid tag
	assert.Equal(t, uint64(0), protobufVersion([]byte{0x10, 0x01})) // field 2, not 1

	// Convert refuses to overwrite a v2 manifest
	v2Dir := filepath.Join(dir, "v2_rec")
	require.NoError(t, os.MkdirAll(v2Dir, 0755))
	require.NoError(t, os.WriteFile(filepath.Join(v2Dir, "manifest.pb"), []byte{0x08, 0x02}, 0644))
	assert.ErrorContains(t, eng.Convert(context.Background(), "ignored.json.gz", v2Dir), "native v2")
}

func TestChunkBucket_ErrorBranches(t *testing.T) {
	// proto.Marshal error via invalid UTF-8
	b, err := NewChunkBucket(t.TempDir())
	require.NoError(t, err)
	defer b.Cleanup()

	err = b.Write(0, &pbv1.EntityState{Name: "\xff"})
	assert.ErrorContains(t, err, "marshal entity state")

	// Write length error with size-1 bufio writer on closed file
	closedF, err := os.CreateTemp(t.TempDir(), "closed")
	require.NoError(t, err)
	require.NoError(t, closedF.Close())

	b.writers[1] = bufio.NewWriterSize(closedF, 1)
	b.files[1] = closedF
	err = b.Write(1, &pbv1.EntityState{EntityId: 1})
	assert.Error(t, err)

	// Write data error: size-4 writer writes 4-byte length into buffer, then data flushes and fails
	b.writers[2] = bufio.NewWriterSize(closedF, 4)
	err = b.Write(2, &pbv1.EntityState{EntityId: 1, Name: "abc"})
	assert.Error(t, err)

	// Flush error on buffered writer over closed file
	b.writers[3] = bufio.NewWriterSize(closedF, 4096)
	_, _ = b.writers[3].WriteString("pending")
	assert.ErrorContains(t, b.Flush(), "flush chunk")

	// Flush close error when writer is empty but file is closed
	b2, err := NewChunkBucket(t.TempDir())
	require.NoError(t, err)
	b2.writers[0] = bufio.NewWriter(closedF)
	b2.files[0] = closedF
	assert.ErrorContains(t, b2.Flush(), "close chunk")

	// Cleanup propagates both close and directory removal failures.
	dir := t.TempDir()
	b3, err := NewChunkBucket(dir)
	require.NoError(t, err)
	b3.files[0] = closedF
	assert.Error(t, b3.Cleanup())

	b4 := &ChunkBucket{dir: testfs.InvalidPath(t)}
	assert.Error(t, b4.Cleanup())
}

type errCloser struct{}

func (errCloser) Close() error { return errors.New("close failed") }

func TestStreamingJSONReader_ExtraBranches(t *testing.T) {
	// read key error (truncated after comma)
	r1 := NewStreamingJSONReader(strings.NewReader(`{"worldName":"altis",`))
	_, err := r1.Process(StreamingCallbacks{})
	assert.ErrorContains(t, err, "read key")

	// expectToken error (truncated before '[')
	r2 := NewStreamingJSONReader(strings.NewReader(`{"entities":`))
	_, err = r2.Process(StreamingCallbacks{})
	assert.ErrorContains(t, err, "expected '['")

	// skipToEndOfArray error
	r3 := NewStreamingJSONReader(strings.NewReader(`{"times":[1, 2`))
	_, err = r3.Process(StreamingCallbacks{})
	assert.Error(t, err)

	// multiCloser error
	mc := &multiCloser{closers: []io.Closer{errCloser{}}}
	assert.ErrorContains(t, mc.Close(), "close failed")
}

func TestWriterProtobufV1_ErrorBranches(t *testing.T) {
	w := &ProtobufWriterV1{}
	ctx := context.Background()

	// WriteManifest: WritePlayerSnapshots error
	badOut := filepath.Join(t.TempDir(), "file")
	require.NoError(t, os.WriteFile(badOut, []byte("x"), 0644))
	err := w.WriteManifest(ctx, badOut, &ParseResult{
		ChunkSize: 300,
		Events:    []Event{{Type: "inventorySnapshot", Message: `{"unitId":1}`}},
	})
	assert.Error(t, err)

	// WriteManifest: proto.Marshal error (invalid UTF-8)
	err = w.WriteManifest(ctx, t.TempDir(), &ParseResult{
		ChunkSize:   300,
		MissionName: "\xff",
	})
	assert.ErrorContains(t, err, "marshal manifest")

	// WriteChunks: MkdirAll error
	err = w.WriteChunks(ctx, badOut, &ParseResult{ChunkSize: 300})
	assert.ErrorContains(t, err, "create chunks directory")

	// WriteChunks + toProtoManifest: EndFrame == MaxUint32 -> chunkCount == 0 -> 1
	outDir := t.TempDir()
	resMax := &ParseResult{
		WorldName:   "altis",
		MissionName: "Max",
		EndFrame:    math.MaxUint32,
		ChunkSize:   300,
	}
	assert.NoError(t, w.WriteManifest(ctx, outDir, resMax))
	assert.NoError(t, w.WriteChunks(ctx, outDir, resMax))

	// writeChunk: proto.Marshal error (invalid UTF-8 in chunk entity state)
	err = w.writeChunk(t.TempDir(), 0, &pbv1.Chunk{
		Frames: []*pbv1.Frame{{Entities: []*pbv1.EntityState{{Name: "\xff"}}}},
	})
	assert.ErrorContains(t, err, "marshal chunk")
}

func TestPrecompress_ExtraBranches(t *testing.T) {
	// Unknown encoding
	_, err := compress("lz4", []byte("data"))
	assert.ErrorContains(t, err, "unknown encoding")

	// removeSidecar error when encoded >= raw and sidecar path is a non-empty directory
	dir := t.TempDir()
	art := filepath.Join(dir, "incompressible.pb")
	// Random-like incompressible data >= precompressMinSize (512 bytes)
	data := make([]byte, 1024)
	for i := range data {
		data[i] = byte((i*73 + 19) ^ (i >> 2))
	}
	sidecarDir := art + PrecompressSuffix[EncodingZstd]
	require.NoError(t, os.MkdirAll(filepath.Join(sidecarDir, "nested"), 0755))
	err = WriteSidecars(art, data)
	assert.Error(t, err)
}

func TestStreamingConverter_ExtraBranches(t *testing.T) {
	ctx := context.Background()
	sc := NewConverter(300)

	writeGz := func(name, content string) string {
		p := filepath.Join(t.TempDir(), name)
		f, err := os.Create(p)
		require.NoError(t, err)
		gw := gzip.NewWriter(f)
		_, err = gw.Write([]byte(content))
		require.NoError(t, err)
		require.NoError(t, gw.Close())
		require.NoError(t, f.Close())
		return p
	}

	validJSON := `{"worldName":"altis","missionName":"M","endFrame":1,"captureDelay":1,"entities":[],"events":[]}`
	jp := writeGz("m.json.gz", validJSON)
	err := sc.Convert(ctx, jp, testfs.InvalidPath(t))
	assert.ErrorContains(t, err, "clean output directory")

	// Refuses to overwrite an existing regular file at outputPath (e.g. a
	// neighboring recording's plain .json file).
	existingFile := filepath.Join(t.TempDir(), "neighbor.json")
	require.NoError(t, os.WriteFile(existingFile, []byte(`{"keep":true}`), 0644))
	err = sc.Convert(ctx, jp, existingFile)
	assert.ErrorContains(t, err, "not a directory")
	kept, readErr := os.ReadFile(existingFile)
	require.NoError(t, readErr)
	assert.Equal(t, `{"keep":true}`, string(kept))

	// Error from scRemoveAll on an existing output directory.
	existingDir := filepath.Join(t.TempDir(), "stale_dir")
	require.NoError(t, os.MkdirAll(existingDir, 0755))
	origRemoveAll := scRemoveAll
	t.Cleanup(func() { scRemoveAll = origRemoveAll })
	scRemoveAll = func(string) error { return errors.New("remove boom") }
	err = sc.Convert(ctx, jp, existingDir)
	assert.ErrorContains(t, err, "clean output directory: remove boom")
	scRemoveAll = origRemoveAll

	// 2. Invalid UTF-8 in entity state -> bucket.Write or assembleChunk marshal error?
	// Invalid UTF-8 in MissionName -> manifest marshal error
	badNameJSON := "{\"worldName\":\"altis\",\"missionName\":\"\\ufffd\",\"endFrame\":1,\"captureDelay\":1,\"entities\":[],\"events\":[]}"
	_ = badNameJSON
	// Note: \xff raw bytes in JSON string isn't valid JSON; use raw gz with invalid UTF-8?
	// encoding/json replaces invalid UTF-8 with U+FFFD! So proto.Marshal won't fail from JSON.
	// Instead test EndFrame == MaxUint32 (4294967295) for chunkCount == 0 -> 1:
	maxFrameJSON := `{"worldName":"altis","missionName":"Max","endFrame":4294967295,"captureDelay":1,"entities":[],"events":[]}`
	jpMax := writeGz("max.json.gz", maxFrameJSON)
	assert.NoError(t, sc.Convert(ctx, jpMax, filepath.Join(t.TempDir(), "out_max")))

	// 3. assembleChunk read error (missing/corrupt bucket file)
	b, err := NewChunkBucket(t.TempDir())
	require.NoError(t, err)
	defer b.Cleanup()
	require.NoError(t, os.WriteFile(b.chunkPath(0), []byte{0x05, 0x00, 0x00, 0x00, 0x01}, 0644))
	err = sc.assembleChunk(b, t.TempDir(), 0, 10)
	assert.ErrorContains(t, err, "read bucket")

	// 4. assembleChunk write error (target 0000.pb is a directory)
	bOK, err := NewChunkBucket(t.TempDir())
	require.NoError(t, err)
	defer bOK.Cleanup()
	chunksDir := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(chunksDir, "0000.pb"), 0755))
	err = sc.assembleChunk(bOK, chunksDir, 0, 1)
	assert.ErrorContains(t, err, "write chunk")
}

type fakeStorageTemp struct {
	name     string
	writeErr error
	closeErr error
}

func (f fakeStorageTemp) Write(p []byte) (int, error) {
	if f.writeErr != nil {
		return 0, f.writeErr
	}
	return len(p), nil
}

func (f fakeStorageTemp) Close() error { return f.closeErr }
func (f fakeStorageTemp) Name() string { return f.name }

type fakeBucket struct {
	writeErr error
	flushErr error
	readErr  error
}

func (b fakeBucket) Write(uint32, *pbv1.EntityState) error { return b.writeErr }
func (b fakeBucket) Flush() error                          { return b.flushErr }
func (b fakeBucket) Read(uint32) ([]*pbv1.EntityState, error) {
	return nil, b.readErr
}
func (b fakeBucket) Cleanup() error { return nil }

type failSeekReader struct{ *strings.Reader }

func (failSeekReader) Seek(int64, int) (int64, error) { return 0, errors.New("seek fail") }
func (failSeekReader) Close() error                   { return nil }

func TestStorage_100PercentCoverage(t *testing.T) {
	// precompress.go:71, 154-169
	origZstd, origTemp, origChmod := precompressZstdEncoder, storageCreateTemp, storageChmod
	defer func() {
		precompressZstdEncoder = origZstd
		storageCreateTemp = origTemp
		storageChmod = origChmod
	}()

	precompressZstdEncoder = func() (*zstd.Encoder, error) { return nil, errors.New("zstd err") }
	_, err := compress(EncodingZstd, []byte("abc"))
	assert.ErrorContains(t, err, "zstd encoder")
	precompressZstdEncoder = origZstd

	tmpPath := filepath.Join(t.TempDir(), "s.tmp")
	storageCreateTemp = func(string, string) (storageTempWriteCloser, error) {
		return fakeStorageTemp{name: tmpPath, writeErr: errors.New("w fail")}, nil
	}
	assert.ErrorContains(t, writeFileAtomic(filepath.Join(t.TempDir(), "out"), []byte("data")), "w fail")

	storageCreateTemp = func(string, string) (storageTempWriteCloser, error) {
		return fakeStorageTemp{name: tmpPath, closeErr: errors.New("c fail")}, nil
	}
	assert.ErrorContains(t, writeFileAtomic(filepath.Join(t.TempDir(), "out"), []byte("data")), "c fail")

	storageCreateTemp = origTemp
	storageChmod = func(string, os.FileMode) error { return errors.New("chmod fail") }
	assert.ErrorContains(t, writeFileAtomic(filepath.Join(t.TempDir(), "out"), []byte("data")), "chmod fail")
	storageChmod = origChmod

	// streaming_json_reader.go:53 (Seek failure)
	origOpen := openStreamFile
	defer func() { openStreamFile = origOpen }()
	openStreamFile = func(string) (readSeekCloser, error) {
		return failSeekReader{strings.NewReader("{}")}, nil
	}
	_, err = OpenStreamingJSONReader("any.json")
	assert.ErrorContains(t, err, "seek")
	openStreamFile = origOpen

	// streaming_converter.go: 54, 61, 137, 224, 230, 247, 257, 279, 282, 330
	origMk, origNewB, origMarshal, origWriteArt, origWriteSnap := scMkdirAll, scNewChunkBucket, scProtoMarshal, scWriteArtifact, scWritePlayerSnapshots
	defer func() {
		scMkdirAll = origMk
		scNewChunkBucket = origNewB
		scProtoMarshal = origMarshal
		scWriteArtifact = origWriteArt
		scWritePlayerSnapshots = origWriteSnap
	}()

	jsonPath := filepath.Join(t.TempDir(), "m.json")
	validJSON := `{"worldName":"altis","missionName":"Test","endFrame":2,"captureDelay":1,"entities":[{"id":1,"type":"unit","name":"p1","side":"WEST","group":"G","role":"R","startFrameNum":0,"isPlayer":1,"positions":[[[0,0,0],0,1,0,"p1",1]]}],"events":[]}`
	require.NoError(t, os.WriteFile(jsonPath, []byte(validJSON), 0644))
	sc := NewConverter(2)
	ctx := context.Background()

	// 54: first scMkdirAll fails
	scMkdirAll = func(string, os.FileMode) error { return errors.New("mk out fail") }
	assert.ErrorContains(t, sc.Convert(ctx, jsonPath, t.TempDir()), "create output directory")
	scMkdirAll = origMk

	// 61: scNewChunkBucket fails
	scNewChunkBucket = func(string) (chunkBucket, error) { return nil, errors.New("bucket init fail") }
	assert.ErrorContains(t, sc.Convert(ctx, jsonPath, t.TempDir()), "create chunk bucket")
	scNewChunkBucket = origNewB

	// 137: bucket.Write fails inside OnEntity
	scNewChunkBucket = func(string) (chunkBucket, error) { return fakeBucket{writeErr: errors.New("bw fail")}, nil }
	assert.ErrorContains(t, sc.Convert(ctx, jsonPath, t.TempDir()), "bucket write")

	// 224: bucket.Flush fails
	scNewChunkBucket = func(string) (chunkBucket, error) { return fakeBucket{flushErr: errors.New("bf fail")}, nil }
	assert.ErrorContains(t, sc.Convert(ctx, jsonPath, t.TempDir()), "flush bucket")

	// 230: second scMkdirAll (chunksDir) fails
	scNewChunkBucket = func(string) (chunkBucket, error) { return fakeBucket{}, nil }
	mkCalls := 0
	scMkdirAll = func(p string, m os.FileMode) error {
		mkCalls++
		if mkCalls == 2 {
			return errors.New("mk chunks fail")
		}
		return os.MkdirAll(p, m)
	}
	assert.ErrorContains(t, sc.Convert(ctx, jsonPath, t.TempDir()), "create chunks directory")
	scMkdirAll = origMk

	// 247: assembleChunk fails
	scNewChunkBucket = func(string) (chunkBucket, error) { return fakeBucket{readErr: errors.New("br fail")}, nil }
	assert.ErrorContains(t, sc.Convert(ctx, jsonPath, t.TempDir()), "assemble chunk")

	// 257: WritePlayerSnapshots fails
	scNewChunkBucket = func(string) (chunkBucket, error) { return fakeBucket{}, nil }
	scWritePlayerSnapshots = func(string, map[uint32][]*pbv1.Event) error { return errors.New("snap fail") }
	assert.ErrorContains(t, sc.Convert(ctx, jsonPath, t.TempDir()), "snap fail")
	scWritePlayerSnapshots = origWriteSnap

	// 279: marshal manifest fails (fail after chunks marshal passes)
	marshalCalls := 0
	scProtoMarshal = func(m proto.Message) ([]byte, error) {
		marshalCalls++
		if _, isMan := m.(*pbv1.Manifest); isMan {
			return nil, errors.New("man marshal fail")
		}
		return proto.Marshal(m)
	}
	assert.ErrorContains(t, sc.Convert(ctx, jsonPath, t.TempDir()), "marshal manifest")
	scProtoMarshal = origMarshal

	// 282: write manifest fails
	scWriteArtifact = func(p string, d []byte) error {
		if strings.HasSuffix(p, "manifest.pb") {
			return errors.New("write man fail")
		}
		return WriteArtifact(p, d)
	}
	assert.ErrorContains(t, sc.Convert(ctx, jsonPath, t.TempDir()), "write manifest")
	scWriteArtifact = origWriteArt

	// 330: assembleChunk marshal fails
	scProtoMarshal = func(m proto.Message) ([]byte, error) { return nil, errors.New("chunk marshal fail") }
	assert.ErrorContains(t, sc.assembleChunk(fakeBucket{}, t.TempDir(), 0, 1), "marshal chunk")
	scProtoMarshal = origMarshal
}
