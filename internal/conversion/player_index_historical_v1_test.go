package conversion

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/OCAP2/web/internal/server"
	pbv1 "github.com/OCAP2/web/pkg/schemas/protobuf/v1"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/proto"
)

func TestBackfillIndexesHistoricalV1ProtobufOnlyRecording(t *testing.T) {
	ctx := t.Context()
	dir := t.TempDir()
	filename := "historical-v1"
	recordingDir := filepath.Join(dir, filename)
	chunksDir := filepath.Join(recordingDir, "chunks")
	require.NoError(t, os.MkdirAll(chunksDir, 0o700))

	manifest := &pbv1.Manifest{
		Version: 1, WorldName: "altis", MissionName: "Historical v1", EndFrame: 10,
		ChunkSize: 300, ChunkCount: 1, CaptureDelayMs: 1000,
		Entities: []*pbv1.EntityDef{{
			Id: 1, Type: pbv1.EntityType_ENTITY_TYPE_UNIT, Name: "Walker", Side: pbv1.Side_SIDE_WEST,
			IsPlayer: true, StartFrame: 0, EndFrame: 9,
		}},
	}
	data, err := proto.Marshal(manifest)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(recordingDir, "manifest.pb"), data, 0o600))
	writeChunk := func(frameCount, recordedFrames uint32) {
		t.Helper()
		frames := make([]*pbv1.Frame, 0, recordedFrames)
		for frame := uint32(0); frame < recordedFrames; frame++ {
			frames = append(frames, &pbv1.Frame{
				FrameNum: frame,
				Entities: []*pbv1.EntityState{{EntityId: 1, PosX: float32(frame), IsPlayer: true}},
			})
		}
		data, err := proto.Marshal(&pbv1.Chunk{Index: 0, StartFrame: 0, FrameCount: frameCount, Frames: frames})
		require.NoError(t, err)
		require.NoError(t, os.WriteFile(filepath.Join(chunksDir, "0000.pb"), data, 0o600))
	}
	writeChunk(10, 9)
	_, err = os.Stat(filepath.Join(dir, filename+".json.gz"))
	assert.ErrorIs(t, err, os.ErrNotExist)
	_, err = os.Stat(filepath.Join(dir, filename+".json"))
	assert.ErrorIs(t, err, os.ErrNotExist)

	repo, err := server.NewRepoOperation(filepath.Join(dir, "operations.db"))
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, repo.Close()) })
	op := &server.Operation{
		Filename: filename, WorldName: "altis", MissionName: "Historical v1",
		StorageFormat: "protobuf", SchemaVersion: 1, ChunkCount: 1,
		ConversionStatus: server.ConversionStatusCompleted,
	}
	require.NoError(t, repo.Store(ctx, op))
	worker := NewWorker(repo, Config{DataDir: dir})
	worker.BackfillStats(ctx)
	report, err := repo.MissionStatistics(ctx, op.ID)
	require.NoError(t, err)
	assert.True(t, report.PlaybackReady)
	assert.False(t, report.IndexReady)
	assert.Empty(t, report.Players)
	pending, err := repo.SelectPlayerIndexBackfill(ctx)
	require.NoError(t, err)
	assert.Len(t, pending, 1, "the incomplete chunk remains eligible for retry")

	// Restore the final header-declared frame. A normal retry must index this
	// historical archive without a JSON copy to hide a protobuf rejection.
	writeChunk(10, 10)
	worker.BackfillStats(ctx)
	report, err = repo.MissionStatistics(ctx, op.ID)
	require.NoError(t, err)
	assert.True(t, report.IndexReady)
	require.Len(t, report.Players, 1)
	assert.Equal(t, "Walker", report.Players[0].Name)
	require.NotNil(t, report.Players[0].Participation.DistanceTraveledMeters)
	assert.Equal(t, 5.0, *report.Players[0].Participation.DistanceTraveledMeters)
	pending, err = repo.SelectPlayerIndexBackfill(ctx)
	require.NoError(t, err)
	assert.Empty(t, pending)
}
