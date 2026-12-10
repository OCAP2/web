package storage_test

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/OCAP2/web/internal/ingestion"
	"github.com/OCAP2/web/internal/storage"
	pbv2 "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/proto"
)

func TestReadPlayerPositionSamplesExpandsNativeSparseStatesAcrossChunks(t *testing.T) {
	dir := t.TempDir()
	recordingDir := filepath.Join(dir, "recording")
	flusher, err := ingestion.NewChunkFlusher(recordingDir, 10)
	require.NoError(t, err)

	playerAt := func(x float32) *pbv2.SoldierState {
		return &pbv2.SoldierState{Id: 1, IsPlayer: true, Position: &pbv2.Position3D{X: x}}
	}
	require.NoError(t, flusher.AddSoldierState(0, playerAt(0)))
	require.NoError(t, flusher.AddSoldierState(8, playerAt(10)))
	require.NoError(t, flusher.SeedFrame(10, []*pbv2.SoldierState{playerAt(10)}, nil))
	require.NoError(t, flusher.AddSoldierState(14, playerAt(20)))
	require.NoError(t, flusher.FlushThrough(20))

	manifestData, err := proto.Marshal(&pbv2.Manifest{
		Version: 2, FrameCount: 20, ChunkSize: 10, ChunkCount: 2, CaptureDelayMs: 1000,
		Soldiers: []*pbv2.SoldierDef{{Id: 1, Name: "Walker", IsPlayer: true, StartFrame: 0, EndFrame: 19}},
	})
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(recordingDir, "manifest.pb"), manifestData, 0o600))

	manifest, err := storage.NewProtobufEngine(dir).GetManifest(context.Background(), "recording")
	require.NoError(t, err)
	got, err := storage.NewProtobufEngine(dir).ReadPlayerPositionSamples(context.Background(), "recording", manifest, map[uint32]string{1: "name:walker"})
	require.NoError(t, err)
	require.Equal(t, storage.PlayerPositionStatistics{
		DistanceTraveledMeters: 20, HasDistance: true, PlayTimeSeconds: 20, HasPlayerControlStates: true,
	}, got["name:walker"])
}
