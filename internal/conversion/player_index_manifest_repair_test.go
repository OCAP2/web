package conversion

import (
	"bytes"
	"database/sql"
	"os"
	"path/filepath"
	"strconv"
	"testing"

	"github.com/OCAP2/extension/v5/pkg/core"
	"github.com/OCAP2/web/internal/ingestion"
	"github.com/OCAP2/web/internal/server"
	"github.com/OCAP2/web/internal/storage"
	pbv1 "github.com/OCAP2/web/pkg/schemas/protobuf/v1"
	pbv2 "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/encoding/protowire"
	"google.golang.org/protobuf/proto"
)

// First backfill can see a valid manifest prefix while a recording restore is
// still in progress. Once the full manifest returns, later sweeps must repair
// the index even though the row was already marked ready.
func TestFirstBackfillRepairsRestoredManifestAfterRestart(t *testing.T) {
	t.Run("native v2 manifest with chunk digests", func(t *testing.T) {
		ctx := t.Context()
		dir := t.TempDir()
		const filename = "restored-native-manifest"
		output := filepath.Join(dir, filename)
		flusher, err := ingestion.NewChunkFlusher(output, 300)
		require.NoError(t, err)
		session := ingestion.NewSession()
		session.SetMission(&core.Mission{MissionName: "Restored combat", CaptureDelay: 1}, &core.World{WorldName: "altis"})
		session.SetChunkFlusher(flusher)
		session.HandleAddSoldier(core.Soldier{ID: 1, UnitName: "Pat", Side: "WEST", IsPlayer: true, PlayerUID: "76561190000000121"})
		session.HandleAddSoldier(core.Soldier{ID: 2, UnitName: "Target", Side: "EAST"})
		session.HandleProjectileEvent(core.ProjectileEvent{
			FirerObjectID: 1, CaptureFrame: 1, WeaponDisplay: "Rifle", MagazineDisplay: "Magazine", SimulationType: "shotBullet",
			Trajectory: []core.TrajectoryPoint{{FrameNum: 1}, {FrameNum: 3, Position: core.Position3D{X: 9}}},
			Hits:       []core.ProjectileHit{{CaptureFrame: 2, Position: core.Position3D{X: 9}, SoldierID: new(uint16(2))}},
		})
		session.HandleKillEvent(core.KillEvent{CaptureFrame: 3, KillerSoldierID: new(uint(1)), VictimSoldierID: new(uint(2)), WeaponName: "Rifle"})
		require.NoError(t, session.Finalize(output))
		manifestPath := filepath.Join(output, "manifest.pb")
		complete, err := os.ReadFile(manifestPath)
		require.NoError(t, err)
		var manifest pbv2.Manifest
		require.NoError(t, proto.Unmarshal(complete, &manifest))
		require.NotEmpty(t, manifest.Events)
		require.Len(t, manifest.ChunkSha256, int(manifest.ChunkCount))
		partial := truncateManifestBeforeEvents(t, complete, 12)
		require.True(t, bytes.HasPrefix(complete, partial), "the cut leaves a valid protobuf prefix before hit events and the trailing digest table")
		require.Less(t, len(partial), len(complete))
		require.NoError(t, os.WriteFile(manifestPath, partial, 0o600))

		op := server.Operation{Filename: filename, WorldName: "altis", MissionName: "Restored combat", StorageFormat: "protobuf",
			SchemaVersion: uint32(storage.SchemaVersionV2), ConversionStatus: server.ConversionStatusCompleted}
		repo := openRepairTestRepo(t, dir)
		require.NoError(t, repo.Store(ctx, &op))
		worker := NewWorker(repo, Config{DataDir: dir})
		worker.BackfillStats(ctx)
		before, err := repo.MissionStatistics(ctx, op.ID)
		require.NoError(t, err)
		require.True(t, before.IndexReady)
		require.Empty(t, before.Weapons, "the incomplete valid prefix has no hit event")
		require.Zero(t, getRepairTestOperation(t, repo, op.ID).KillCount)
		require.NoError(t, repo.Close())

		repo = openRepairTestRepo(t, dir)
		worker = NewWorker(repo, Config{DataDir: dir})
		require.NoError(t, os.Remove(manifestPath))
		worker.BackfillStats(ctx)
		pending, err := repo.MissionStatistics(ctx, op.ID)
		require.NoError(t, err)
		require.False(t, pending.IndexReady)

		require.NoError(t, os.WriteFile(manifestPath, complete, 0o600))
		db, err := sql.Open("sqlite3", filepath.Join(dir, "operations.db"))
		require.NoError(t, err)
		t.Cleanup(func() { require.NoError(t, db.Close()) })
		_, err = db.ExecContext(ctx, `CREATE TRIGGER reject_totals BEFORE UPDATE OF kill_count ON operations
			BEGIN SELECT RAISE(ABORT, 'rejected mission totals'); END`)
		require.NoError(t, err)
		worker.BackfillStats(ctx)
		afterFailure, err := repo.MissionStatistics(ctx, op.ID)
		require.NoError(t, err)
		require.Equal(t, pending, afterFailure, "a totals write failure rolls back the report update")
		require.Zero(t, getRepairTestOperation(t, repo, op.ID).KillCount)

		_, err = db.ExecContext(ctx, `DROP TRIGGER reject_totals`)
		require.NoError(t, err)
		worker.BackfillStats(ctx)
		after, err := repo.MissionStatistics(ctx, op.ID)
		require.NoError(t, err)
		require.True(t, after.IndexReady)
		require.Len(t, after.Weapons, 1)
		require.Equal(t, 1, after.Weapons[0].Hits)
		require.Equal(t, 1, after.Players[0].Kills)
		require.Equal(t, 1, getRepairTestOperation(t, repo, op.ID).KillCount)

		require.NoError(t, os.WriteFile(manifestPath, partial, 0o600))
		require.ErrorIs(t, NewWorker(repo, Config{DataDir: dir}).IndexPlayersFor(ctx, op), server.ErrPlayerIndexKept)
		duringPartialReplacement, err := repo.MissionStatistics(ctx, op.ID)
		require.NoError(t, err)
		require.False(t, duringPartialReplacement.IndexReady)
		require.Equal(t, after.Players, duringPartialReplacement.Players, "a partial replacement retains verified measurements")
		require.Equal(t, after.Weapons, duringPartialReplacement.Weapons, "a partial replacement retains verified weapon attribution")
		require.NoError(t, os.WriteFile(manifestPath, complete, 0o600))
		NewWorker(repo, Config{DataDir: dir}).BackfillStats(ctx)
		recovered, err := repo.MissionStatistics(ctx, op.ID)
		require.NoError(t, err)
		require.Equal(t, after, recovered, "restoring the verified manifest re-enables its unchanged measurements")
	})

	t.Run("converted schema v1 manifest without source JSON", func(t *testing.T) {
		ctx := t.Context()
		dir := t.TempDir()
		const filename = "restored-v1-manifest"
		writeRecording(t, dir, filename, `{"worldName":"altis","missionName":"Restored hit","captureDelay":1,"endFrame":1,
			"entities":[
			{"id":1,"type":"unit","name":"Walker","side":"WEST","isPlayer":1,"positions":[[[0,0],0,1,0,"Walker",1],[[0,0],0,1,0,"Walker",1]]},
			{"id":2,"type":"unit","name":"Target","side":"EAST","isPlayer":0,"positions":[[[9,0],0,1,0,"Target",0],[[9,0],0,1,0,"Target",0]]}],
			"events":[[1,"hit",2,[1,"Rifle"],9]]}`)
		jsonPath := filepath.Join(dir, filename+".json.gz")
		manifestPath := filepath.Join(dir, filename, "manifest.pb")
		require.NoError(t, storage.NewProtobufEngine(dir).Convert(ctx, jsonPath, filepath.Join(dir, filename)))
		require.NoError(t, os.Remove(jsonPath))
		complete, err := os.ReadFile(manifestPath)
		require.NoError(t, err)
		var manifest pbv1.Manifest
		require.NoError(t, proto.Unmarshal(complete, &manifest))
		require.Len(t, manifest.Events, 1)
		manifest.Events, manifest.ExtensionVersion, manifest.AddonVersion = nil, "", ""
		partial, err := proto.Marshal(&manifest)
		require.NoError(t, err)
		require.True(t, bytes.HasPrefix(complete, partial), "the cut leaves a valid protobuf prefix before the final hit event")
		require.Less(t, len(partial), len(complete))
		require.NoError(t, os.WriteFile(manifestPath, partial, 0o600))

		op := server.Operation{Filename: filename, WorldName: "altis", MissionName: "Restored hit", StorageFormat: "protobuf",
			SchemaVersion: 1, ConversionStatus: server.ConversionStatusCompleted}
		repo := openRepairTestRepo(t, dir)
		require.NoError(t, repo.Store(ctx, &op))
		NewWorker(repo, Config{DataDir: dir}).BackfillStats(ctx)
		before, err := repo.MissionStatistics(ctx, op.ID)
		require.NoError(t, err)
		require.True(t, before.IndexReady)
		require.Empty(t, before.Weapons, "the incomplete valid prefix has no hit event")
		require.NoError(t, repo.Close())

		repo = openRepairTestRepo(t, dir)
		require.NoError(t, os.WriteFile(manifestPath, complete, 0o600))
		NewWorker(repo, Config{DataDir: dir}).BackfillStats(ctx)
		after, err := repo.MissionStatistics(ctx, op.ID)
		require.NoError(t, err)
		require.True(t, after.IndexReady)
		require.Len(t, after.Weapons, 1)
		require.Equal(t, 1, after.Weapons[0].Hits)
	})
}

func getRepairTestOperation(t *testing.T, repo *server.RepoOperation, id int64) *server.Operation {
	t.Helper()
	op, err := repo.GetByID(t.Context(), strconv.FormatInt(id, 10))
	require.NoError(t, err)
	return op
}

func TestBackfillRepairsNativeCompletionWithLivePlayerCount(t *testing.T) {
	dir := t.TempDir()
	const filename = "completed-with-live-count"
	output := filepath.Join(dir, filename)
	flusher, err := ingestion.NewChunkFlusher(output, 300)
	require.NoError(t, err)
	session := ingestion.NewSession()
	session.SetMission(&core.Mission{MissionName: "Recovered stream", CaptureDelay: 1}, &core.World{WorldName: "altis"})
	session.SetChunkFlusher(flusher)
	session.HandleAddSoldier(core.Soldier{ID: 1, UnitName: "Pat", IsPlayer: true, PlayerUID: "76561190000000303"})
	require.NoError(t, session.Finalize(output))

	ctx := t.Context()
	repo := openRepairTestRepo(t, dir)
	op := server.Operation{Filename: filename, WorldName: "altis", MissionName: "Recovered stream", StorageFormat: "protobuf",
		SchemaVersion: uint32(storage.SchemaVersionV2), ConversionStatus: server.ConversionStatusStreaming}
	require.NoError(t, repo.Store(ctx, &op))
	require.NoError(t, repo.UpdateStreamingMeta(ctx, op.ID, 1, 2))
	// Older servers wrote this status before saving the final counts.
	require.NoError(t, repo.UpdateConversionStatus(ctx, op.ID, server.ConversionStatusCompleted))
	stale := getRepairTestOperation(t, repo, op.ID)
	require.Equal(t, 2, stale.PlayerCount)
	require.Zero(t, stale.StatsRevision)
	require.NoError(t, repo.Close())

	repo = openRepairTestRepo(t, dir)
	worker := NewWorker(repo, Config{DataDir: dir})
	worker.BackfillStats(ctx)
	worker.BackfillStats(ctx)
	report, err := repo.MissionStatistics(ctx, op.ID)
	require.NoError(t, err)
	require.True(t, report.IndexReady)
	require.Len(t, report.Players, 1)
	require.Equal(t, "Pat", report.Players[0].Name)
	recovered := getRepairTestOperation(t, repo, op.ID)
	require.Equal(t, 1, recovered.PlayerCount)
	require.Equal(t, server.CurrentStatsRevision, recovered.StatsRevision)
}

func truncateManifestBeforeEvents(t *testing.T, data []byte, eventField protowire.Number) []byte {
	t.Helper()
	for offset := 0; offset < len(data); {
		number, wireType, tagSize := protowire.ConsumeTag(data[offset:])
		require.Greater(t, tagSize, 0, "valid protobuf field tag at offset %d", offset)
		if number == eventField {
			prefix := data[:offset]
			var manifest pbv2.Manifest
			require.NoError(t, proto.Unmarshal(prefix, &manifest), "the event cut remains a valid manifest")
			return prefix
		}
		valueSize := protowire.ConsumeFieldValue(number, wireType, data[offset+tagSize:])
		require.GreaterOrEqual(t, valueSize, 0, "valid protobuf field value at offset %d", offset)
		offset += tagSize + valueSize
	}
	t.Fatalf("manifest does not contain event field %d", eventField)
	return nil
}
