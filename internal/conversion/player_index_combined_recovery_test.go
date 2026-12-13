package conversion

import (
	"bytes"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/OCAP2/extension/v5/pkg/core"
	"github.com/OCAP2/web/internal/ingestion"
	"github.com/OCAP2/web/internal/server"
	"github.com/OCAP2/web/internal/storage"
	pbv1 "github.com/OCAP2/web/pkg/schemas/protobuf/v1"
	pbv2 "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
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
	const plainOnly = "plain-only"
	const uid = "76561190000000304"
	const plain = `{"worldName":"altis","missionName":"Restored gzip","captureDelay":1,"endFrame":1,
		"entities":[{"id":1,"type":"unit","name":"Walker","side":"WEST","isPlayer":1,
			"positions":[[[0,0],0,1,0,"Walker",1]]}],"events":[]}`
	const gzipJSON = `{"worldName":"altis","missionName":"Restored gzip","missionAuthor":"MissionMaker","captureDelay":1,"endFrame":1,
		"entities":[{"id":1,"type":"unit","name":"Walker","side":"WEST","isPlayer":1,"playerUid":"` + uid + `",
			"positions":[[[0,0],0,1,0,"Walker",1]]}],"events":[]}`
	require.NoError(t, os.WriteFile(filepath.Join(dir, filename+".json"), []byte(plain), 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(dir, plainOnly+".json"), []byte(plain), 0o600))
	// A directory at the gzip candidate path is another recording, not a source.
	require.NoError(t, os.Mkdir(filepath.Join(dir, plainOnly+".json.gz"), 0o700))
	repo := openRepairTestRepo(t, dir)
	op := server.Operation{Filename: filename, StorageFormat: "json", ConversionStatus: server.ConversionStatusCompleted}
	plainOnlyOp := server.Operation{Filename: plainOnly, StorageFormat: "json", ConversionStatus: server.ConversionStatusCompleted}
	require.NoError(t, repo.Store(ctx, &op))
	require.NoError(t, repo.Store(ctx, &plainOnlyOp))
	NewWorker(repo, Config{DataDir: dir}).BackfillStats(ctx)
	before, err := repo.MissionStatistics(ctx, op.ID)
	require.NoError(t, err)
	require.True(t, before.IndexReady)
	require.Empty(t, before.Author)
	require.Len(t, before.Players, 1)
	require.Empty(t, before.Players[0].UID)
	require.NoError(t, repo.Close())

	writeRecording(t, dir, filename, gzipJSON)
	repo = openRepairTestRepo(t, dir)
	worker := NewWorker(repo, Config{DataDir: dir})
	worker.BackfillStats(ctx)
	worker.BackfillStats(ctx)
	after, err := repo.MissionStatistics(ctx, op.ID)
	require.NoError(t, err)
	require.True(t, after.IndexReady)
	require.Equal(t, "MissionMaker", after.Author)
	require.Len(t, after.Players, 1)
	require.Equal(t, uid, after.Players[0].UID)
	unchanged, err := repo.MissionStatistics(ctx, plainOnlyOp.ID)
	require.NoError(t, err)
	require.True(t, unchanged.IndexReady)
	require.Empty(t, unchanged.Author)
}
