package conversion

import (
	"bytes"
	"encoding/binary"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"testing"

	"github.com/OCAP2/extension/v5/pkg/core"
	"github.com/OCAP2/web/internal/ingestion"
	"github.com/OCAP2/web/internal/server"
	"github.com/OCAP2/web/internal/storage"
	pbv1 "github.com/OCAP2/web/pkg/schemas/protobuf/v1"
	pbv2 "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
	"github.com/klauspost/compress/zstd"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/proto"
)

// First backfill must retain evidence from every input it observed, so a
// chunk and declared snapshot restored together can repair provisional stats.
func TestFirstBackfillRepairsCombinedNativeArtifactRestore(t *testing.T) {
	ctx := t.Context()
	dir := t.TempDir()
	const filename = "combined-restore"
	const uid = "76561190000000301"
	output := filepath.Join(dir, filename)
	flusher, err := ingestion.NewChunkFlusher(output, 300)
	require.NoError(t, err)
	session := ingestion.NewSession()
	session.SetMission(&core.Mission{MissionName: "Combined restore", CaptureDelay: 1}, &core.World{WorldName: "altis"})
	session.SetChunkFlusher(flusher)
	session.HandleAddSoldier(core.Soldier{ID: 1, UnitName: "Pat", Side: "WEST", IsPlayer: true, PlayerUID: uid})
	session.HandleAddSoldier(core.Soldier{ID: 2, UnitName: "Target", Side: "EAST"})
	for _, state := range []struct {
		frame    core.Frame
		isPlayer bool
	}{{0, true}, {5, true}, {9, true}, {10, false}} {
		session.HandleSoldierState(core.SoldierState{SoldierID: 1, UnitName: "Pat", Side: "WEST", CaptureFrame: state.frame,
			IsPlayer: state.isPlayer, Lifestate: 1, Position: core.Position3D{X: float64(state.frame)}})
	}
	session.HandleKillEvent(core.KillEvent{CaptureFrame: 12, KillerSoldierID: new(uint(1)), VictimSoldierID: new(uint(2)), WeaponName: "Rifle"})
	session.HandleGeneralEvent(core.GeneralEvent{CaptureFrame: 2, Name: "medicalSnapshot", Message: `{"unitId":1,"vanilla":{"incapacitated":false}}`})
	require.NoError(t, session.Finalize(output))
	writeUnannotatedNativeManifest(t, filepath.Join(output, "manifest.pb"))

	chunkPath := filepath.Join(output, "chunks", "0000.pb")
	completeChunk, err := os.ReadFile(chunkPath)
	require.NoError(t, err)
	var chunk pbv2.Chunk
	require.NoError(t, proto.Unmarshal(completeChunk, &chunk))
	require.NotEmpty(t, chunk.Frames)
	chunk.Frames = slices.DeleteFunc(chunk.Frames, func(frame *pbv2.Frame) bool { return frame.FrameNum >= 10 })
	partialChunk, err := proto.Marshal(&chunk)
	require.NoError(t, err)
	require.True(t, bytes.HasPrefix(completeChunk, partialChunk), "the cut is a valid chunk prefix")
	require.Less(t, len(partialChunk), len(completeChunk))
	require.NoError(t, os.WriteFile(chunkPath, partialChunk, 0o600))

	sidecarPath := filepath.Join(output, storage.SnapshotsDirName, "1.pb")
	completeSidecar, err := os.ReadFile(sidecarPath)
	require.NoError(t, err)
	var snapshots pbv1.PlayerSnapshotSeries
	require.NoError(t, proto.Unmarshal(completeSidecar, &snapshots))
	require.Len(t, snapshots.Events, 1)
	require.NoError(t, os.Remove(sidecarPath))

	repo := openRepairTestRepo(t, dir)
	op := server.Operation{Filename: filename, WorldName: "altis", MissionName: "Combined restore", StorageFormat: "protobuf",
		SchemaVersion: uint32(storage.SchemaVersionV2), ConversionStatus: server.ConversionStatusCompleted}
	require.NoError(t, repo.Store(ctx, &op))
	NewWorker(repo, Config{DataDir: dir}).BackfillStats(ctx)
	partial, err := repo.MissionStatistics(ctx, op.ID)
	require.NoError(t, err)
	require.False(t, partial.IndexReady, "declared but absent medical data and the sparse chunk make this index provisional")
	require.Len(t, partial.Players, 1)
	require.Equal(t, "Pat", partial.Players[0].Name)
	require.Equal(t, 1, partial.Players[0].Kills)
	require.Nil(t, partial.Players[0].Medical)
	require.NotNil(t, partial.Players[0].Participation)
	require.NotNil(t, partial.Players[0].Participation.PlayTimeSeconds)
	require.Equal(t, 13.0, *partial.Players[0].Participation.PlayTimeSeconds)
	require.NoError(t, repo.Close())

	repo = openRepairTestRepo(t, dir)
	require.NoError(t, os.WriteFile(chunkPath, completeChunk, 0o600))
	require.NoError(t, os.WriteFile(sidecarPath, completeSidecar, 0o600))
	worker := NewWorker(repo, Config{DataDir: dir})
	worker.BackfillStats(ctx)
	worker.BackfillStats(ctx)
	restored, err := repo.MissionStatistics(ctx, op.ID)
	require.NoError(t, err)
	require.True(t, restored.IndexReady)
	require.Len(t, restored.Players, 1)
	require.Equal(t, "Pat", restored.Players[0].Name)
	require.Zero(t, restored.Players[0].Kills)
	require.NotNil(t, restored.Players[0].Participation)
	require.NotNil(t, restored.Players[0].Participation.PlayTimeSeconds)
	require.Equal(t, 10.0, *restored.Players[0].Participation.PlayTimeSeconds)
	require.Equal(t, &server.PlayerMedical{Samples: 1}, restored.Players[0].Medical)
}

// A schema-v1 protobuf can be indexed while its source JSON is unavailable,
// but that provisional result must be retried if the preferred source returns.
func TestFirstBackfillRetriesConvertedV1WhenSourceReturns(t *testing.T) {
	ctx := t.Context()
	dir := t.TempDir()
	const filename = "v1-source-restore"
	const uid = "76561190000000302"
	jsonPath := filepath.Join(dir, filename+".json.gz")
	writeRecording(t, dir, filename, `{
		"worldName":"altis", "missionName":"Restored V1", "missionAuthor":"MissionMaker",
		"captureDelay":1, "endFrame":1,
		"entities":[{"id":1,"type":"unit","name":"Walker","side":"WEST","isPlayer":1,"startFrameNum":0,
			"positions":[[[0,0],0,1,0,"Walker",1]],"framesFired":[]}],
		"events":[[0,"connected","Walker","`+uid+`"]]
	}`)
	require.NoError(t, storage.NewProtobufEngine(dir).Convert(ctx, jsonPath, filepath.Join(dir, filename)))
	jsonAside := filepath.Join(dir, filename+".json.gz.aside")
	require.NoError(t, os.Rename(jsonPath, jsonAside))

	// This separate converted v1 row has no JSON source by design. It must still
	// be allowed to finish its initial backfill.
	const protobufOnly = "genuine-protobuf-only-v1"
	pbOnlyJSON := filepath.Join(dir, protobufOnly+".json.gz")
	writeRecording(t, dir, protobufOnly, `{
		"worldName":"altis", "missionName":"Protobuf only", "captureDelay":1, "endFrame":5,
		"entities":[{"id":1,"type":"unit","name":"Solo","side":"WEST","isPlayer":1,"startFrameNum":0,
			"positions":[[[0,0],0,1,0,"Solo",1]],"framesFired":[]}],"events":[]
	}`)
	require.NoError(t, storage.NewProtobufEngine(dir).Convert(ctx, pbOnlyJSON, filepath.Join(dir, protobufOnly)))
	require.NoError(t, os.Remove(pbOnlyJSON))

	repo := openRepairTestRepo(t, dir)
	op := server.Operation{Filename: filename, WorldName: "altis", MissionName: "Restored V1", StorageFormat: "protobuf", SchemaVersion: 1,
		ConversionStatus: server.ConversionStatusCompleted}
	require.NoError(t, repo.Store(ctx, &op))
	pbOnlyOp := server.Operation{Filename: protobufOnly, WorldName: "altis", MissionName: "Protobuf only", StorageFormat: "protobuf", SchemaVersion: 1,
		ConversionStatus: server.ConversionStatusCompleted}
	require.NoError(t, repo.Store(ctx, &pbOnlyOp))
	NewWorker(repo, Config{DataDir: dir}).BackfillStats(ctx)
	provisional, err := repo.MissionStatistics(ctx, op.ID)
	require.NoError(t, err)
	require.True(t, provisional.IndexReady, "the valid converted v1 manifest can supply a provisional first index")
	require.Equal(t, "", provisional.Author)
	require.Zero(t, provisional.MissionDuration)
	require.Len(t, provisional.Players, 1)
	require.Empty(t, provisional.Players[0].UID)
	pbOnly, err := repo.MissionStatistics(ctx, pbOnlyOp.ID)
	require.NoError(t, err)
	require.True(t, pbOnly.IndexReady, "a truly protobuf-only v1 recording can complete backfill")
	require.NoError(t, repo.Close())

	repo = openRepairTestRepo(t, dir)
	require.NoError(t, os.Rename(jsonAside, jsonPath))
	worker := NewWorker(repo, Config{DataDir: dir})
	worker.BackfillStats(ctx)
	worker.BackfillStats(ctx)
	restored, err := repo.MissionStatistics(ctx, op.ID)
	require.NoError(t, err)
	require.True(t, restored.IndexReady)
	require.Equal(t, "MissionMaker", restored.Author)
	require.Equal(t, 2.0, restored.MissionDuration)
	require.Len(t, restored.Players, 1)
	require.Equal(t, uid, restored.Players[0].UID)
	completePbOnly, err := repo.MissionStatistics(ctx, pbOnlyOp.ID)
	require.NoError(t, err)
	require.True(t, completePbOnly.IndexReady)
}

func TestFirstBackfillRetriesPlainJSONWhenGzipReturns(t *testing.T) {
	ctx := t.Context()
	dir := t.TempDir()
	const filename = "plain-source-restore"
	const producerFilename = "producer-duration"
	const plainOnly = "plain-only"
	const uid = "76561190000000304"
	const plain = `{"worldName":"altis","missionName":"Restored gzip","captureDelay":1,"endFrame":1,
		"entities":[{"id":1,"type":"unit","name":"Walker","side":"WEST","isPlayer":1,
			"positions":[[[0,0],0,1,0,"Walker",1]]}],"events":[]}`
	const gzipJSON = `{"worldName":"altis","missionName":"Restored gzip","missionAuthor":"MissionMaker","captureDelay":1,"endFrame":89,
		"entities":[{"id":1,"type":"unit","name":"Walker","side":"WEST","isPlayer":1,"playerUid":"` + uid + `",
			"positions":[[[0,0],0,1,0,"Walker",1]]}],"events":[]}`
	require.NoError(t, os.WriteFile(filepath.Join(dir, filename+".json"), []byte(plain), 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(dir, producerFilename+".json"), []byte(plain), 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(dir, plainOnly+".json"), []byte(plain), 0o600))
	// A directory at the gzip candidate path is another recording, not a source.
	require.NoError(t, os.Mkdir(filepath.Join(dir, plainOnly+".json.gz"), 0o700))
	repo := openRepairTestRepo(t, dir)
	op := server.Operation{Filename: filename, StorageFormat: "json", ConversionStatus: server.ConversionStatusCompleted}
	producerOp := server.Operation{Filename: producerFilename, MissionDuration: 45, StorageFormat: "json", ConversionStatus: server.ConversionStatusCompleted}
	plainOnlyOp := server.Operation{Filename: plainOnly, StorageFormat: "json", ConversionStatus: server.ConversionStatusCompleted}
	require.NoError(t, repo.Store(ctx, &op))
	require.NoError(t, repo.Store(ctx, &producerOp))
	require.NoError(t, repo.Store(ctx, &plainOnlyOp))
	NewWorker(repo, Config{DataDir: dir}).BackfillStats(ctx)
	before, err := repo.MissionStatistics(ctx, op.ID)
	require.NoError(t, err)
	require.True(t, before.IndexReady)
	require.Empty(t, before.Author)
	require.Equal(t, 2.0, before.MissionDuration)
	require.Len(t, before.Players, 1)
	require.Empty(t, before.Players[0].UID)
	require.NoError(t, repo.Close())

	writeRecording(t, dir, filename, gzipJSON)
	writeRecording(t, dir, producerFilename, gzipJSON)
	repo = openRepairTestRepo(t, dir)
	worker := NewWorker(repo, Config{DataDir: dir})
	worker.BackfillStats(ctx)
	worker.BackfillStats(ctx)
	after, err := repo.MissionStatistics(ctx, op.ID)
	require.NoError(t, err)
	require.True(t, after.IndexReady)
	require.Equal(t, "MissionMaker", after.Author)
	require.Equal(t, 90.0, after.MissionDuration, "returning preferred gzip must correct an inferred duration")
	require.Len(t, after.Players, 1)
	require.Equal(t, uid, after.Players[0].UID)

	storedOp, err := repo.GetByID(ctx, strconv.FormatInt(op.ID, 10))
	require.NoError(t, err)
	require.Equal(t, 90.0, storedOp.MissionDuration)

	producerAfter, err := repo.MissionStatistics(ctx, producerOp.ID)
	require.NoError(t, err)
	require.Equal(t, 45.0, producerAfter.MissionDuration, "producer-supplied duration must not be overwritten")

	archive, err := repo.ArchiveStatistics(ctx)
	require.NoError(t, err)
	require.Equal(t, 90.0+45.0+2.0, archive.DurationSeconds)

	unchanged, err := repo.MissionStatistics(ctx, plainOnlyOp.ID)
	require.NoError(t, err)
	require.True(t, unchanged.IndexReady)
	require.Empty(t, unchanged.Author)
	require.Equal(t, 2.0, unchanged.MissionDuration)
}

func TestFirstBackfillRepairsSameSizeCompressedArtifactAfterRestart(t *testing.T) {
	ctx := t.Context()
	dir := t.TempDir()
	const filename = "same-size-zst"
	const uid = "76561190000000305"
	output := filepath.Join(dir, filename)
	chunksDir := filepath.Join(output, "chunks")
	require.NoError(t, os.MkdirAll(chunksDir, 0o700))

	// Digest-less historical native archive with movement across 5-second steps:
	// prefix measures 65 m (frames 0..10), restored chunk measures 69 m (frames 0..15).
	manifest := &pbv2.Manifest{
		Version: 2, FrameCount: 16, ChunkSize: 16, ChunkCount: 1, CaptureDelayMs: 1000,
		World:   &pbv2.WorldMeta{WorldName: "altis"},
		Mission: &pbv2.MissionMeta{MissionName: "Same Size Zst"},
		Soldiers: []*pbv2.SoldierDef{{
			Id: 1, Name: "Walker", Side: pbv2.Side_SIDE_WEST, IsPlayer: true,
			StartFrame: 0, EndFrame: 15, PlayerUid: uid,
		}},
	}
	manifestBytes, err := proto.Marshal(manifest)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(output, "manifest.pb"), manifestBytes, 0o600))

	prefixChunk := &pbv2.Chunk{
		Index: 0, StartFrame: 0, FrameCount: 16,
		Frames: []*pbv2.Frame{
			{FrameNum: 0, Soldiers: []*pbv2.SoldierState{{Id: 1, IsPlayer: true, Lifestate: 1, Position: &pbv2.Position3D{X: 0}}}},
			{FrameNum: 5, Soldiers: []*pbv2.SoldierState{{Id: 1, IsPlayer: true, Lifestate: 1, Position: &pbv2.Position3D{X: 30}}}},
			{FrameNum: 10, Soldiers: []*pbv2.SoldierState{{Id: 1, IsPlayer: true, Lifestate: 1, Position: &pbv2.Position3D{X: 65}}}},
		},
	}
	fullChunk := &pbv2.Chunk{
		Index: 0, StartFrame: 0, FrameCount: 16,
		Frames: append(slices.Clone(prefixChunk.Frames), &pbv2.Frame{
			FrameNum: 15, Soldiers: []*pbv2.SoldierState{{Id: 1, IsPlayer: true, Lifestate: 1, Position: &pbv2.Position3D{X: 69}}},
		}),
	}
	prefixRaw, err := proto.Marshal(prefixChunk)
	require.NoError(t, err)
	fullRaw, err := proto.Marshal(fullChunk)
	require.NoError(t, err)
	require.True(t, bytes.HasPrefix(fullRaw, prefixRaw), "full chunk must extend prefix bytes")

	enc, err := zstd.NewWriter(nil)
	require.NoError(t, err)
	t.Cleanup(func() { _ = enc.Close() })
	prefixZst := enc.EncodeAll(prefixRaw, nil)
	fullZst := enc.EncodeAll(fullRaw, nil)

	// Pad the shorter zstd stream with a valid RFC 8878 skippable frame so both
	// compressed files have the exact same on-disk byte length.
	padZstd := func(stream []byte, target int) []byte {
		pad := target - len(stream)
		require.GreaterOrEqual(t, pad, 8)
		frame := make([]byte, pad)
		binary.LittleEndian.PutUint32(frame[0:4], 0x184D2A50)
		binary.LittleEndian.PutUint32(frame[4:8], uint32(pad-8))
		return append(slices.Clone(stream), frame...)
	}
	targetLen := max(len(prefixZst), len(fullZst)) + 8
	prefixZst = padZstd(prefixZst, targetLen)
	fullZst = padZstd(fullZst, targetLen)
	require.Equal(t, len(prefixZst), len(fullZst))

	zstPath := filepath.Join(chunksDir, "0000.pb.zst")
	require.NoError(t, os.WriteFile(zstPath, prefixZst, 0o600))

	repo := openRepairTestRepo(t, dir)
	op := server.Operation{
		Filename: filename, WorldName: "altis", MissionName: "Same Size Zst",
		StorageFormat: "protobuf", SchemaVersion: uint32(storage.SchemaVersionV2),
		ConversionStatus: server.ConversionStatusCompleted,
	}
	require.NoError(t, repo.Store(ctx, &op))
	NewWorker(repo, Config{DataDir: dir}).BackfillStats(ctx)

	before, err := repo.MissionStatistics(ctx, op.ID)
	require.NoError(t, err)
	require.True(t, before.IndexReady)
	require.Len(t, before.Players, 1)
	require.NotNil(t, before.Players[0].Participation)
	require.NotNil(t, before.Players[0].Participation.DistanceTraveledMeters)
	require.Equal(t, 65.0, *before.Players[0].Participation.DistanceTraveledMeters)
	require.NoError(t, repo.Close())

	// Replace with the full compressed chunk of identical on-disk length, reopen SQLite, and sweep.
	require.NoError(t, os.WriteFile(zstPath, fullZst, 0o600))
	repo = openRepairTestRepo(t, dir)
	NewWorker(repo, Config{DataDir: dir}).BackfillStats(ctx)

	after, err := repo.MissionStatistics(ctx, op.ID)
	require.NoError(t, err)
	require.True(t, after.IndexReady)
	require.Len(t, after.Players, 1)
	require.NotNil(t, after.Players[0].Participation)
	require.NotNil(t, after.Players[0].Participation.DistanceTraveledMeters)
	require.Equal(t, 69.0, *after.Players[0].Participation.DistanceTraveledMeters)
}
