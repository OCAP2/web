package conversion

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/OCAP2/extension/v5/pkg/core"
	"github.com/OCAP2/web/internal/ingestion"
	"github.com/OCAP2/web/internal/server"
	"github.com/OCAP2/web/internal/storage"
	pbv1 "github.com/OCAP2/web/pkg/schemas/protobuf/v1"
	pb "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/proto"
)

// Exercise the first backfill after an interrupted artifact restore, including
// reopening the SQLite repository between sweeps as a server restart would.
func TestFirstBackfillRetriesArtifactsAfterRestart(t *testing.T) {
	t.Run("unannotated sparse chunk", func(t *testing.T) {
		ctx := t.Context()
		dir := t.TempDir()
		const filename = "restored-walk"
		output := filepath.Join(dir, filename)
		flusher, err := ingestion.NewChunkFlusher(output, 300)
		require.NoError(t, err)
		session := ingestion.NewSession()
		session.SetMission(&core.Mission{MissionName: "Restored walk", CaptureDelay: 1}, &core.World{WorldName: "altis"})
		session.SetChunkFlusher(flusher)
		session.HandleAddSoldier(core.Soldier{ID: 1, UnitName: "Pat", Side: "WEST", IsPlayer: true, PlayerUID: "76561190000000106"})
		for _, frame := range []core.Frame{0, 5, 10} {
			session.HandleSoldierState(core.SoldierState{CaptureFrame: frame, SoldierID: 1, UnitName: "Pat", Side: "WEST", IsPlayer: true,
				Lifestate: 1, Position: core.Position3D{X: float64(frame)}})
		}
		require.NoError(t, session.Finalize(output))
		manifestPath := filepath.Join(output, "manifest.pb")
		writeUnannotatedNativeManifest(t, manifestPath)
		manifestBytes, err := os.ReadFile(manifestPath)
		require.NoError(t, err)
		var manifest pb.Manifest
		require.NoError(t, proto.Unmarshal(manifestBytes, &manifest))
		chat := &pb.ChatEvent{Message: "synthetic chat"}
		manifest.Events = append(manifest.Events, &pb.Event{Event: &pb.Event_Chat{Chat: chat}})
		writeManifest := func() {
			t.Helper()
			data, err := proto.Marshal(&manifest)
			require.NoError(t, err)
			require.NoError(t, os.WriteFile(manifestPath, data, 0o600))
		}
		writeManifest()
		chunkPath := filepath.Join(output, "chunks", "0000.pb")
		complete, err := os.ReadFile(chunkPath)
		require.NoError(t, err)
		var chunk pb.Chunk
		require.NoError(t, proto.Unmarshal(complete, &chunk))
		require.Greater(t, len(chunk.Frames), 1)
		require.Len(t, chunk.Frames, 3)
		chunk.Frames = chunk.Frames[:2]
		partial, err := proto.Marshal(&chunk)
		require.NoError(t, err)
		require.True(t, bytes.HasPrefix(complete, partial), "the cut remains a valid protobuf prefix")
		require.NoError(t, os.WriteFile(chunkPath, partial, 0o600))

		repo := openRepairTestRepo(t, dir)
		op := server.Operation{Filename: filename, WorldName: "altis", MissionName: "Restored walk", StorageFormat: "protobuf",
			SchemaVersion: uint32(storage.SchemaVersionV2), ConversionStatus: server.ConversionStatusCompleted}
		require.NoError(t, repo.Store(ctx, &op))
		NewWorker(repo, Config{DataDir: dir}).BackfillStats(ctx)
		report, err := repo.MissionStatistics(ctx, op.ID)
		require.NoError(t, err)
		require.True(t, report.IndexReady, "the historical sparse prefix is valid protobuf")
		require.Len(t, report.Players, 1)
		require.NotNil(t, report.Players[0].Participation)
		require.NotNil(t, report.Players[0].Participation.DistanceTraveledMeters)
		require.Equal(t, 5.0, *report.Players[0].Participation.DistanceTraveledMeters)
		require.NoError(t, repo.Close())

		repo = openRepairTestRepo(t, dir)
		chat.Message = "masked chat after a startup rewrite"
		writeManifest()
		require.NoError(t, os.WriteFile(chunkPath, complete, 0o600))
		NewWorker(repo, Config{DataDir: dir}).BackfillStats(ctx)
		report, err = repo.MissionStatistics(ctx, op.ID)
		require.NoError(t, err)
		require.True(t, report.IndexReady)
		require.Len(t, report.Players, 1)
		require.NotNil(t, report.Players[0].Participation)
		require.NotNil(t, report.Players[0].Participation.DistanceTraveledMeters)
		require.Equal(t, 10.0, *report.Players[0].Participation.DistanceTraveledMeters)
	})

	t.Run("declared medical sidecar", func(t *testing.T) {
		ctx := t.Context()
		dir := t.TempDir()
		const filename = "restored-medical"
		output := filepath.Join(dir, filename)
		flusher, err := ingestion.NewChunkFlusher(output, 300)
		require.NoError(t, err)
		session := ingestion.NewSession()
		session.SetMission(&core.Mission{MissionName: "Restored medical", CaptureDelay: 1}, &core.World{WorldName: "altis"})
		session.SetChunkFlusher(flusher)
		session.HandleAddSoldier(core.Soldier{ID: 1, UnitName: "Medic", Side: "WEST", IsPlayer: true, PlayerUID: "76561190000000107"})
		session.HandleSoldierState(core.SoldierState{CaptureFrame: 0, SoldierID: 1, UnitName: "Medic", Side: "WEST", IsPlayer: true, Lifestate: 1})
		session.HandleGeneralEvent(core.GeneralEvent{CaptureFrame: 0, Name: "medicalSnapshot", Message: `{"unitId":1,"vanilla":{"incapacitated":false}}`})
		session.HandleGeneralEvent(core.GeneralEvent{CaptureFrame: 1, Name: "medicalSnapshot", Message: `{"unitId":1,"vanilla":{"incapacitated":true}}`})
		require.NoError(t, session.Finalize(output))
		sidecar := filepath.Join(output, storage.SnapshotsDirName, "1.pb")
		complete, err := os.ReadFile(sidecar)
		require.NoError(t, err)
		// Keep the first complete protobuf event as a valid prefix, as a streaming
		// snapshot writer interrupted between records would.
		var series pbv1.PlayerSnapshotSeries
		require.NoError(t, proto.Unmarshal(complete, &series))
		require.Len(t, series.Events, 2)
		series.Events = series.Events[:1]
		seriesBytes, err := proto.Marshal(&series)
		require.NoError(t, err)
		require.True(t, bytes.HasPrefix(complete, seriesBytes), "the cut remains a valid protobuf prefix")
		require.NoError(t, os.WriteFile(sidecar, seriesBytes, 0o600))

		repo := openRepairTestRepo(t, dir)
		op := server.Operation{Filename: filename, WorldName: "altis", MissionName: "Restored medical", StorageFormat: "protobuf",
			SchemaVersion: uint32(storage.SchemaVersionV2), ConversionStatus: server.ConversionStatusCompleted}
		require.NoError(t, repo.Store(ctx, &op))
		NewWorker(repo, Config{DataDir: dir}).BackfillStats(ctx)
		report, err := repo.MissionStatistics(ctx, op.ID)
		require.NoError(t, err)
		require.True(t, report.IndexReady, "the snapshot prefix is valid protobuf")
		require.Len(t, report.Players, 1)
		require.Equal(t, &server.PlayerMedical{Samples: 1}, report.Players[0].Medical)
		require.NoError(t, repo.Close())

		repo = openRepairTestRepo(t, dir)
		require.NoError(t, os.WriteFile(sidecar, complete, 0o600))
		NewWorker(repo, Config{DataDir: dir}).BackfillStats(ctx)
		report, err = repo.MissionStatistics(ctx, op.ID)
		require.NoError(t, err)
		require.True(t, report.IndexReady)
		require.Len(t, report.Players, 1)
		require.Equal(t, &server.PlayerMedical{Samples: 2, Incapacitations: 1}, report.Players[0].Medical)
	})
}

func openRepairTestRepo(t *testing.T, dir string) *server.RepoOperation {
	t.Helper()
	repo, err := server.NewRepoOperation(filepath.Join(dir, "operations.db"))
	require.NoError(t, err)
	t.Cleanup(func() {
		if repo != nil {
			_ = repo.Close()
		}
	})
	return repo
}

type repairCheckRepo struct {
	*mockRepo
	selectionErr error
	artifactErr  error
	ready        bool
}

func (r *repairCheckRepo) SelectReadyProtobufPlayerIndexes(context.Context) ([]server.Operation, error) {
	return []server.Operation{{ID: 1, Filename: "test-native"}}, r.selectionErr
}

func (r *repairCheckRepo) PlayerIndexArtifacts(context.Context, int64) (server.PlayerIndexBaseline, error) {
	return server.PlayerIndexBaseline{Ready: r.ready}, r.artifactErr
}

func TestNativePlayerIndexRepairCheckErrors(t *testing.T) {
	for _, scenario := range []struct {
		name             string
		selectionFailure bool
		artifactFailure  bool
		cancelled        bool
	}{
		{name: "selection failure", selectionFailure: true},
		{name: "artifact lookup failure", artifactFailure: true},
		{name: "cancelled", cancelled: true},
		{name: "ready state changed"},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			repo := &repairCheckRepo{mockRepo: newMockRepo()}
			if scenario.selectionFailure {
				repo.selectionErr = errors.New("synthetic selection failure")
			}
			if scenario.artifactFailure {
				repo.artifactErr = errors.New("synthetic artifact lookup failure")
			}
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			if scenario.cancelled {
				cancel()
			}
			w := NewWorker(repo, Config{DataDir: t.TempDir()})
			w.refreshProtobufPlayerIndexes(ctx)
			require.Empty(t, repo.players)
		})
	}

	t.Run("index lookup failure", func(t *testing.T) {
		dir := t.TempDir()
		output := filepath.Join(dir, "test-native")
		flusher, err := ingestion.NewChunkFlusher(output, 300)
		require.NoError(t, err)
		session := ingestion.NewSession()
		session.SetMission(&core.Mission{MissionName: "Test", CaptureDelay: 1}, &core.World{WorldName: "altis"})
		session.SetChunkFlusher(flusher)
		require.NoError(t, session.Finalize(output))
		failure := errors.New("synthetic artifact lookup failure")
		repo := &repairCheckRepo{mockRepo: newMockRepo(), artifactErr: failure}
		w := NewWorker(repo, Config{DataDir: dir})
		require.ErrorIs(t, w.IndexPlayersFor(t.Context(), server.Operation{ID: 1, Filename: "test-native"}), failure)
		require.Empty(t, repo.players)
	})
}
