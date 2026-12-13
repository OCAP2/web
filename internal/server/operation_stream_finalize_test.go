package server

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/OCAP2/web/internal/storage"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestSaveFinalizedStreamPublishesCountersAtomically(t *testing.T) {
	dir := t.TempDir()
	repo, err := NewRepoOperation(filepath.Join(dir, "test.db"))
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, repo.db.Close()) })
	ctx := t.Context()
	op := &Operation{
		WorldName: "altis", MissionName: "Streamed",
		Filename: "streamed", Date: "2026-01-01",
		ConversionStatus: ConversionStatusStreaming,
	}
	require.NoError(t, repo.Store(ctx, op))
	require.NoError(t, repo.UpdateStreamingMeta(ctx, op.ID, 15, 2))
	_, err = repo.db.Exec(`CREATE TRIGGER reject_final_stream_counters
		BEFORE UPDATE OF stats_revision ON operations
		BEGIN SELECT RAISE(ABORT, 'final counters rejected'); END`)
	require.NoError(t, err)

	finalized := *op
	finalized.ConversionStatus = ConversionStatusCompleted
	finalized.StorageFormat = "protobuf"
	finalized.SchemaVersion = uint32(storage.SchemaVersionV2)
	finalized.MissionDuration = 10
	err = repo.SaveFinalizedStream(ctx, &finalized, 1, 0, 0, nil)
	require.ErrorContains(t, err, "final counters rejected")

	stored, err := repo.GetByFilename(ctx, op.Filename)
	require.NoError(t, err)
	assert.Equal(t, ConversionStatusStreaming, stored.ConversionStatus)
	assert.Equal(t, 2, stored.PlayerCount, "a failed completion leaves its provisional live count in place")
	assert.Equal(t, 0, stored.StatsRevision, "a failed completion does not certify its counters")

	_, err = repo.db.Exec(`DROP TRIGGER reject_final_stream_counters`)
	require.NoError(t, err)
	require.NoError(t, repo.SaveFinalizedStream(ctx, &finalized, 1, 0, 0, nil))
	// Late telemetry must not overwrite the final count once completion commits.
	require.NoError(t, repo.UpdateStreamingMeta(ctx, op.ID, 20, 2))
	stored, err = repo.GetByFilename(ctx, op.Filename)
	require.NoError(t, err)
	assert.Equal(t, ConversionStatusCompleted, stored.ConversionStatus)
	assert.Equal(t, 1, stored.PlayerCount)
	assert.Equal(t, 10.0, stored.MissionDuration)
	assert.Equal(t, CurrentStatsRevision, stored.StatsRevision)
	missing := finalized
	missing.ID++
	require.ErrorIs(t, repo.SaveFinalizedStream(ctx, &missing, 1, 0, 0, nil), ErrNotFound)
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	require.ErrorIs(t, repo.SaveFinalizedStream(cancelled, &finalized, 1, 0, 0, nil), context.Canceled)
}
