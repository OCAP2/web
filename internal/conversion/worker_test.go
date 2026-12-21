package conversion

import (
	"bytes"
	"compress/gzip"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"testing/synctest"
	"time"

	"github.com/OCAP2/web/internal/server"
	"github.com/OCAP2/web/internal/storage"
	"github.com/OCAP2/web/internal/testfs"
	"github.com/go-fuego/fuego"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// mockRepo implements OperationRepo for testing
type mockRepo struct {
	pending       []server.Operation
	status        map[int64]string
	format        map[int64]string
	duration      map[int64]float64
	schemaVersion map[int64]uint32
	chunkCount    map[int64]int
	byStatus      map[string][]server.Operation
	stats         map[int64][3]string // playerCount, killCount, sideComposition
	players       map[int64][]server.OperationPlayer
}

func newMockRepo() *mockRepo {
	return &mockRepo{
		pending:       []server.Operation{},
		status:        make(map[int64]string),
		format:        make(map[int64]string),
		duration:      make(map[int64]float64),
		schemaVersion: make(map[int64]uint32),
		chunkCount:    make(map[int64]int),
		byStatus:      make(map[string][]server.Operation),
		stats:         make(map[int64][3]string),
		players:       make(map[int64][]server.OperationPlayer),
	}
}

func (m *mockRepo) SelectPending(ctx context.Context, limit int) ([]server.Operation, error) {
	if len(m.pending) <= limit {
		return m.pending, nil
	}
	return m.pending[:limit], nil
}

func (m *mockRepo) UpdateConversionStatus(ctx context.Context, id int64, status string) error {
	m.status[id] = status
	return nil
}

func (m *mockRepo) MarkConverting(ctx context.Context, id int64) error {
	return m.UpdateConversionStatus(ctx, id, server.ConversionStatusConverting)
}

func (m *mockRepo) UpdateStorageFormat(ctx context.Context, id int64, format string) error {
	m.format[id] = format
	return nil
}

func (m *mockRepo) UpdateMissionDuration(ctx context.Context, id int64, duration float64) error {
	m.duration[id] = duration
	return nil
}

func (m *mockRepo) UpdateSchemaVersion(ctx context.Context, id int64, version uint32) error {
	m.schemaVersion[id] = version
	return nil
}

func (m *mockRepo) SelectByStatus(ctx context.Context, status string) ([]server.Operation, error) {
	return m.byStatus[status], nil
}

func (m *mockRepo) UpdateChunkCount(ctx context.Context, id int64, count int) error {
	m.chunkCount[id] = count
	return nil
}

func (m *mockRepo) UpdateOperationStats(ctx context.Context, id int64, playerCount, killCount, playerKillCount int, sideComposition server.SideComposition) error {
	m.stats[id] = [3]string{fmt.Sprintf("%d", playerCount), fmt.Sprintf("%d", killCount), fmt.Sprintf("%v", sideComposition)}
	return nil
}

func (m *mockRepo) SelectStatsBackfill(ctx context.Context) ([]server.Operation, error) {
	return nil, nil
}

func (m *mockRepo) ReplaceOperationPlayers(ctx context.Context, id int64, missionAuthor string, options server.PlayerIndexOptions, statistics server.IndexedMissionStatistics, players []server.OperationPlayer) error {
	m.players[id] = players
	if !options.Fallback && m.duration[id] <= 0 {
		m.duration[id] = options.MissionDuration
	}
	if totals := options.Totals; totals != nil && !options.Fallback && !options.Incomplete {
		return m.UpdateOperationStats(ctx, id, totals.PlayerCount, totals.KillCount, totals.PlayerKillCount, totals.SideComposition)
	}
	return nil
}

func (m *mockRepo) MarkPlayerIndexIncomplete(ctx context.Context, id int64) error {
	return nil
}

func (m *mockRepo) SelectPlayerIndexBackfill(ctx context.Context) ([]server.Operation, error) {
	return nil, nil
}

func (m *mockRepo) PlayerIndexArtifacts(ctx context.Context, id int64) (server.PlayerIndexBaseline, error) {
	return server.PlayerIndexBaseline{}, nil
}

func (*mockRepo) SelectReadyPlayerIndexesForRepair(context.Context) ([]server.Operation, error) {
	return nil, nil
}

func (m *mockRepo) GetByID(ctx context.Context, id string) (*server.Operation, error) {
	for status, ops := range m.byStatus {
		for _, op := range ops {
			if fmt.Sprint(op.ID) == id {
				op.ConversionStatus = status
				return &op, nil
			}
		}
	}
	return nil, sql.ErrNoRows
}

func (m *mockRepo) TransitionConversionStatus(ctx context.Context, id int64, fromStatus, toStatus string) error {
	for index, op := range m.byStatus[fromStatus] {
		if op.ID == id {
			m.byStatus[fromStatus] = append(m.byStatus[fromStatus][:index], m.byStatus[fromStatus][index+1:]...)
			m.byStatus[toStatus] = append(m.byStatus[toStatus], op)
			return m.UpdateConversionStatus(ctx, id, toStatus)
		}
	}
	if m.status[id] == fromStatus {
		return m.UpdateConversionStatus(ctx, id, toStatus)
	}
	return nil
}

func (m *mockRepo) PublishConversion(ctx context.Context, dataDir string, id int64, filename string, write func(string) error) error {
	return publishMockConversion(ctx, m, dataDir, id, filename, write)
}

func publishMockConversion(ctx context.Context, repo OperationRepo, dataDir string, id int64, filename string, write func(string) error) error {
	if err := write(filepath.Join(dataDir, filename)); err != nil {
		return err
	}
	manifest, err := storage.NewProtobufEngine(dataDir).GetManifest(ctx, filename)
	if err != nil {
		return err
	}
	if err := repo.UpdateMissionDuration(ctx, id, recordingDuration(manifest)); err != nil {
		return err
	}
	if err := repo.UpdateChunkCount(ctx, id, int(manifest.ChunkCount)); err != nil {
		return err
	}
	if err := repo.UpdateSchemaVersion(ctx, id, manifest.Version); err != nil {
		return err
	}
	if err := repo.UpdateStorageFormat(ctx, id, "protobuf"); err != nil {
		return err
	}
	return repo.UpdateConversionStatus(ctx, id, server.ConversionStatusCompleted)
}

func TestWorker_ConvertOne(t *testing.T) {
	dir := t.TempDir()

	// Create test JSON data
	testData := `{
		"worldName": "altis",
		"missionName": "Test Mission",
		"captureDelay": 1,
		"endFrame": 10,
		"entities": [
			{
				"id": 1,
				"type": "unit",
				"startFrameNum": 0,
				"positions": [
					[[100, 200], 45, 1, 0, "Player1", 1],
					[[101, 201], 46, 1, 0, "Player1", 1]
				],
				"framesFired": [],
				"name": "Player1",
				"group": "Alpha",
				"side": "WEST",
				"isPlayer": 1
			}
		],
		"events": [],
		"times": []
	}`

	// Write gzipped JSON file
	jsonPath := filepath.Join(dir, "test_mission.json.gz")
	f, err := os.Create(jsonPath)
	assert.NoError(t, err)
	gw := gzip.NewWriter(f)
	_, err = gw.Write([]byte(testData))
	assert.NoError(t, err)
	assert.NoError(t, gw.Close())
	assert.NoError(t, f.Close())

	// Create mock repo and worker
	repo := newMockRepo()
	worker := NewWorker(repo, Config{
		DataDir:   dir,
		ChunkSize: 5,
	})

	// Convert
	ctx := context.Background()
	err = worker.ConvertOne(ctx, 1, "test_mission")
	assert.NoError(t, err)

	// Verify status updates
	assert.Equal(t, "completed", repo.status[1])
	assert.Equal(t, "protobuf", repo.format[1])

	// Verify output files exist
	outputDir := filepath.Join(dir, "test_mission")
	_, err = os.Stat(filepath.Join(outputDir, "manifest.pb"))
	assert.NoError(t, err)
	_, err = os.Stat(filepath.Join(outputDir, "chunks", "0000.pb"))
	assert.NoError(t, err)
}

func TestWorker_ProcessOnce(t *testing.T) {
	dir := t.TempDir()

	// Create test JSON data for two operations
	testData := `{
		"worldName": "altis",
		"missionName": "Test",
		"captureDelay": 1,
		"endFrame": 5,
		"entities": [],
		"events": [],
		"times": []
	}`

	// Write gzipped JSON files
	for _, name := range []string{"mission1", "mission2"} {
		jsonPath := filepath.Join(dir, name+".json.gz")
		f, err := os.Create(jsonPath)
		assert.NoError(t, err)
		gw := gzip.NewWriter(f)
		_, err = gw.Write([]byte(testData))
		assert.NoError(t, err)
		assert.NoError(t, gw.Close())
		assert.NoError(t, f.Close())
	}

	// Create mock repo with pending operations
	repo := newMockRepo()
	repo.pending = []server.Operation{
		{ID: 1, Filename: "mission1"},
		{ID: 2, Filename: "mission2"},
	}

	// Create worker with batch size 1
	worker := NewWorker(repo, Config{
		DataDir:   dir,
		BatchSize: 1,
	})

	// Process once (should only process 1 due to batch size)
	ctx := context.Background()
	worker.processOnce(ctx)

	// Only first operation should be completed
	assert.Equal(t, "completed", repo.status[1])
	assert.Equal(t, "protobuf", repo.format[1])
}

func TestWorker_StartStop(t *testing.T) {
	dir := t.TempDir()
	repo := newMockRepo()

	worker := NewWorker(repo, Config{
		DataDir:  dir,
		Interval: 50 * time.Millisecond,
	})

	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()

	// Start should run and exit when context is cancelled
	done := make(chan struct{})
	go func() {
		worker.Start(ctx)
		close(done)
	}()

	select {
	case <-done:
		// Worker stopped as expected
	case <-time.After(500 * time.Millisecond):
		t.Fatal("Worker did not stop in time")
	}
}

func TestWorker_MissingFile(t *testing.T) {
	dir := t.TempDir()
	repo := newMockRepo()

	worker := NewWorker(repo, Config{
		DataDir: dir,
	})

	ctx := context.Background()
	err := worker.ConvertOne(ctx, 1, "nonexistent")

	// Should fail with file not found
	assert.Error(t, err)
	assert.Contains(t, err.Error(), "not found")

	assert.Equal(t, server.ConversionStatusFailed, repo.status[1])
}

func TestDefaultConfig(t *testing.T) {
	cfg := DefaultConfig()

	assert.Equal(t, 5*time.Minute, cfg.Interval)
	assert.Equal(t, 1, cfg.BatchSize)
	assert.Equal(t, uint32(storage.DefaultChunkSize), cfg.ChunkSize)
	assert.Empty(t, cfg.DataDir)
}

func TestNewWorker_Defaults(t *testing.T) {
	dir := t.TempDir()
	repo := newMockRepo()

	t.Run("applies default interval", func(t *testing.T) {
		worker := NewWorker(repo, Config{
			DataDir:  dir,
			Interval: 0, // Zero should be replaced with default
		})
		assert.Equal(t, 5*time.Minute, worker.interval)
	})

	t.Run("applies default batch size", func(t *testing.T) {
		worker := NewWorker(repo, Config{
			DataDir:   dir,
			BatchSize: 0, // Zero should be replaced with default
		})
		assert.Equal(t, 1, worker.batchSize)
	})

	t.Run("respects custom values", func(t *testing.T) {
		worker := NewWorker(repo, Config{
			DataDir:   dir,
			Interval:  10 * time.Minute,
			BatchSize: 5,
		})
		assert.Equal(t, 10*time.Minute, worker.interval)
		assert.Equal(t, 5, worker.batchSize)
	})
}

func TestTriggerConversion(t *testing.T) {
	dir := t.TempDir()

	// Create test JSON data
	testData := `{
		"worldName": "altis",
		"missionName": "Trigger Test",
		"captureDelay": 1,
		"endFrame": 5,
		"entities": [],
		"events": [],
		"times": []
	}`

	// Write gzipped JSON file
	jsonPath := filepath.Join(dir, "trigger_mission.json.gz")
	f, err := os.Create(jsonPath)
	assert.NoError(t, err)
	gw := gzip.NewWriter(f)
	_, err = gw.Write([]byte(testData))
	assert.NoError(t, err)
	assert.NoError(t, gw.Close())
	assert.NoError(t, f.Close())

	repo := newMockRepo()
	worker := NewWorker(repo, Config{
		DataDir:   dir,
		ChunkSize: 10,
	})

	synctest.Test(t, func(t *testing.T) {
		worker.TriggerConversion(1, "trigger_mission")
		synctest.Wait()
		assert.Equal(t, server.ConversionStatusCompleted, repo.status[1])
		assert.Equal(t, "protobuf", repo.format[1])
	})
}

func TestTriggerConversion_Failure(t *testing.T) {
	dir := t.TempDir()
	repo := newMockRepo()

	worker := NewWorker(repo, Config{
		DataDir: dir,
	})

	synctest.Test(t, func(t *testing.T) {
		worker.TriggerConversion(99, "nonexistent_file")
		synctest.Wait()
		assert.Equal(t, server.ConversionStatusFailed, repo.status[99])
	})
}

func TestWorker_ContextCancellation(t *testing.T) {
	dir := t.TempDir()

	// Create test JSON data for multiple operations
	testData := `{
		"worldName": "altis",
		"missionName": "Cancel Test",
		"captureDelay": 1,
		"endFrame": 5,
		"entities": [],
		"events": [],
		"times": []
	}`

	// Write multiple gzipped JSON files
	for i := 1; i <= 3; i++ {
		jsonPath := filepath.Join(dir, fmt.Sprintf("cancel_%d.json.gz", i))
		f, err := os.Create(jsonPath)
		assert.NoError(t, err)
		gw := gzip.NewWriter(f)
		_, err = gw.Write([]byte(testData))
		assert.NoError(t, err)
		assert.NoError(t, gw.Close())
		assert.NoError(t, f.Close())
	}

	repo := newMockRepo()
	repo.pending = []server.Operation{
		{ID: 1, Filename: "cancel_1"},
		{ID: 2, Filename: "cancel_2"},
		{ID: 3, Filename: "cancel_3"},
	}

	worker := NewWorker(repo, Config{
		DataDir:   dir,
		BatchSize: 10, // Allow all operations
	})

	// Create a cancelled context
	ctx, cancel := context.WithCancel(context.Background())
	cancel() // Cancel immediately

	// processOnce should exit early due to cancelled context
	worker.processOnce(ctx)

	// Not all operations should be completed
	completedCount := 0
	for _, status := range repo.status {
		if status == "completed" {
			completedCount++
		}
	}
	// At most 1 should complete (the one that started before cancel was checked)
	assert.LessOrEqual(t, completedCount, 1)
}

// errorMockRepo is a mock that can return errors for testing error paths
type errorMockRepo struct {
	pending                      []server.Operation
	byStatus                     map[string][]server.Operation
	status                       map[int64]string
	format                       map[int64]string
	duration                     map[int64]float64
	schemaVersion                map[int64]uint32
	chunkCount                   map[int64]int
	selectPendingErr             error
	selectByStatusErr            error
	resetConversionStatusErr     error
	updateStatusErr              error
	updateFormatErr              error
	updateDurationErr            error
	updateChunkCountErr          error
	updateOperationStatsErr      error
	replacePlayersErr            error
	markPlayerIndexIncompleteErr error
	statsBackfill                []server.Operation
	failStatusUpdateOnID         int64  // only fail for this ID
	failStatusUpdateAfter        string // only fail when setting this status
}

func newErrorMockRepo() *errorMockRepo {
	return &errorMockRepo{
		pending:       []server.Operation{},
		byStatus:      make(map[string][]server.Operation),
		status:        make(map[int64]string),
		format:        make(map[int64]string),
		duration:      make(map[int64]float64),
		schemaVersion: make(map[int64]uint32),
		chunkCount:    make(map[int64]int),
	}
}

func (m *errorMockRepo) SelectPending(ctx context.Context, limit int) ([]server.Operation, error) {
	if m.selectPendingErr != nil {
		return nil, m.selectPendingErr
	}
	if len(m.pending) <= limit {
		return m.pending, nil
	}
	return m.pending[:limit], nil
}

func (m *errorMockRepo) UpdateConversionStatus(ctx context.Context, id int64, status string) error {
	if m.updateStatusErr != nil {
		if m.failStatusUpdateOnID == 0 || m.failStatusUpdateOnID == id {
			if m.failStatusUpdateAfter == "" || m.failStatusUpdateAfter == status {
				return m.updateStatusErr
			}
		}
	}
	m.status[id] = status
	return nil
}

func (m *errorMockRepo) MarkConverting(ctx context.Context, id int64) error {
	return m.UpdateConversionStatus(ctx, id, server.ConversionStatusConverting)
}

func (m *errorMockRepo) UpdateStorageFormat(ctx context.Context, id int64, format string) error {
	if m.updateFormatErr != nil {
		return m.updateFormatErr
	}
	m.format[id] = format
	return nil
}

func (m *errorMockRepo) UpdateMissionDuration(ctx context.Context, id int64, duration float64) error {
	if m.updateDurationErr != nil {
		return m.updateDurationErr
	}
	m.duration[id] = duration
	return nil
}

func (m *errorMockRepo) UpdateSchemaVersion(ctx context.Context, id int64, version uint32) error {
	m.schemaVersion[id] = version
	return nil
}

func (m *errorMockRepo) UpdateChunkCount(ctx context.Context, id int64, count int) error {
	if m.updateChunkCountErr != nil {
		return m.updateChunkCountErr
	}
	m.chunkCount[id] = count
	return nil
}

func (m *errorMockRepo) SelectByStatus(ctx context.Context, status string) ([]server.Operation, error) {
	if m.selectByStatusErr != nil {
		return nil, m.selectByStatusErr
	}
	return m.byStatus[status], nil
}

func (m *errorMockRepo) UpdateOperationStats(ctx context.Context, id int64, playerCount, killCount, playerKillCount int, sideComposition server.SideComposition) error {
	return m.updateOperationStatsErr
}

func (m *errorMockRepo) SelectStatsBackfill(ctx context.Context) ([]server.Operation, error) {
	return m.statsBackfill, nil
}

func (m *errorMockRepo) ReplaceOperationPlayers(ctx context.Context, id int64, missionAuthor string, options server.PlayerIndexOptions, statistics server.IndexedMissionStatistics, players []server.OperationPlayer) error {
	return m.replacePlayersErr
}

func (m *errorMockRepo) MarkPlayerIndexIncomplete(ctx context.Context, id int64) error {
	return m.markPlayerIndexIncompleteErr
}

func (m *errorMockRepo) SelectPlayerIndexBackfill(ctx context.Context) ([]server.Operation, error) {
	return nil, nil
}

func (m *errorMockRepo) PlayerIndexArtifacts(ctx context.Context, id int64) (server.PlayerIndexBaseline, error) {
	return server.PlayerIndexBaseline{}, nil
}

func (*errorMockRepo) SelectReadyPlayerIndexesForRepair(context.Context) ([]server.Operation, error) {
	return nil, nil
}

func (m *errorMockRepo) GetByID(ctx context.Context, id string) (*server.Operation, error) {
	return (&mockRepo{byStatus: m.byStatus}).GetByID(ctx, id)
}

func (m *errorMockRepo) TransitionConversionStatus(ctx context.Context, id int64, fromStatus, toStatus string) error {
	if m.resetConversionStatusErr != nil {
		return m.resetConversionStatusErr
	}
	return m.UpdateConversionStatus(ctx, id, toStatus)
}

func (m *errorMockRepo) PublishConversion(ctx context.Context, dataDir string, id int64, filename string, write func(string) error) error {
	return publishMockConversion(ctx, m, dataDir, id, filename, write)
}

func TestProcessOnce_SelectPendingError(t *testing.T) {
	dir := t.TempDir()
	repo := newErrorMockRepo()
	repo.selectPendingErr = fmt.Errorf("database connection failed")

	worker := NewWorker(repo, Config{
		DataDir: dir,
	})

	ctx := context.Background()
	// Should not panic, just log error and return
	worker.processOnce(ctx)

	// No operations should be processed
	assert.Empty(t, repo.status)
}

func TestProcessOnce_ConversionFailureStatusUpdateError(t *testing.T) {
	dir := t.TempDir()
	repo := newErrorMockRepo()
	repo.pending = []server.Operation{
		{ID: 1, Filename: "nonexistent"},
	}
	// Fail the "failed" status update after conversion error
	repo.updateStatusErr = fmt.Errorf("status update failed")
	repo.failStatusUpdateAfter = "failed"

	worker := NewWorker(repo, Config{
		DataDir: dir,
	})

	ctx := context.Background()
	// Should not panic, conversion fails and then status update fails
	worker.processOnce(ctx)

	// Status for "converting" should be set (before the failure)
	assert.Equal(t, "converting", repo.status[1])
}

func TestConvertOperation_UpdateConvertingStatusError(t *testing.T) {
	dir := t.TempDir()

	// Create test JSON file
	testData := `{"worldName": "test", "missionName": "Test", "endFrame": 5, "captureDelay": 1, "entities": [], "events": [], "times": []}`
	jsonPath := filepath.Join(dir, "test.json.gz")
	f, err := os.Create(jsonPath)
	assert.NoError(t, err)
	gw := gzip.NewWriter(f)
	_, err = gw.Write([]byte(testData))
	assert.NoError(t, err)
	assert.NoError(t, gw.Close())
	assert.NoError(t, f.Close())

	repo := newErrorMockRepo()
	repo.updateStatusErr = fmt.Errorf("cannot update to converting")
	repo.failStatusUpdateAfter = "converting"

	worker := NewWorker(repo, Config{
		DataDir: dir,
	})

	ctx := context.Background()
	err = worker.ConvertOne(ctx, 1, "test")

	assert.Error(t, err)
	assert.Contains(t, err.Error(), "update status to converting")
}

func TestConvertOperation_UpdateStorageFormatError(t *testing.T) {
	dir := t.TempDir()

	// Create test JSON file
	testData := `{"worldName": "test", "missionName": "Test", "endFrame": 5, "captureDelay": 1, "entities": [], "events": [], "times": []}`
	jsonPath := filepath.Join(dir, "test.json.gz")
	f, err := os.Create(jsonPath)
	assert.NoError(t, err)
	gw := gzip.NewWriter(f)
	_, err = gw.Write([]byte(testData))
	assert.NoError(t, err)
	assert.NoError(t, gw.Close())
	assert.NoError(t, f.Close())

	repo := newErrorMockRepo()
	repo.updateFormatErr = fmt.Errorf("cannot update format")

	worker := NewWorker(repo, Config{
		DataDir: dir,
	})

	ctx := context.Background()
	err = worker.ConvertOne(ctx, 1, "test")

	assert.Error(t, err)
	assert.Contains(t, err.Error(), "cannot update format")
}

func TestConvertOperation_UpdateCompletedStatusError(t *testing.T) {
	dir := t.TempDir()

	// Create test JSON file
	testData := `{"worldName": "test", "missionName": "Test", "endFrame": 5, "captureDelay": 1, "entities": [], "events": [], "times": []}`
	jsonPath := filepath.Join(dir, "test.json.gz")
	f, err := os.Create(jsonPath)
	assert.NoError(t, err)
	gw := gzip.NewWriter(f)
	_, err = gw.Write([]byte(testData))
	assert.NoError(t, err)
	assert.NoError(t, gw.Close())
	assert.NoError(t, f.Close())

	repo := newErrorMockRepo()
	repo.updateStatusErr = fmt.Errorf("cannot update to completed")
	repo.failStatusUpdateAfter = "completed"

	worker := NewWorker(repo, Config{
		DataDir: dir,
	})

	ctx := context.Background()
	err = worker.ConvertOne(ctx, 1, "test")

	assert.Error(t, err)
	assert.Contains(t, err.Error(), "cannot update to completed")
}

func TestConvertOperation_UpdateDurationError(t *testing.T) {
	dir := t.TempDir()

	// Create test JSON file
	testData := `{"worldName": "test", "missionName": "Test", "endFrame": 5, "captureDelay": 1, "entities": [], "events": [], "times": []}`
	jsonPath := filepath.Join(dir, "test.json.gz")
	f, err := os.Create(jsonPath)
	assert.NoError(t, err)
	gw := gzip.NewWriter(f)
	_, err = gw.Write([]byte(testData))
	assert.NoError(t, err)
	assert.NoError(t, gw.Close())
	assert.NoError(t, f.Close())

	repo := newErrorMockRepo()
	repo.updateDurationErr = fmt.Errorf("cannot update duration")

	worker := NewWorker(repo, Config{
		DataDir: dir,
	})

	ctx := context.Background()
	// Duration is part of the playback metadata committed during publication.
	err = worker.ConvertOne(ctx, 1, "test")

	assert.ErrorContains(t, err, "cannot update duration")
	assert.Equal(t, "failed", repo.status[1])
}

func TestConvertOperation_JSONFileNotFound(t *testing.T) {
	dir := t.TempDir()
	// Don't create the JSON file - test the "file not found" error path

	repo := newErrorMockRepo()
	worker := NewWorker(repo, Config{
		DataDir: dir,
	})

	ctx := context.Background()
	err := worker.ConvertOne(ctx, 1, "nonexistent")

	assert.Error(t, err)
	assert.Contains(t, err.Error(), "JSON file not found")
}

func TestTriggerConversion_FailedStatusUpdateError(t *testing.T) {
	dir := t.TempDir()
	// Don't create the JSON file - will fail and try to update status to "failed"

	repo := newErrorMockRepo()
	// Make status updates fail after the initial "converting" update
	repo.updateStatusErr = fmt.Errorf("status update failed")

	worker := NewWorker(repo, Config{
		DataDir: dir,
	})

	synctest.Test(t, func(t *testing.T) {
		worker.TriggerConversion(1, "nonexistent")
		synctest.Wait()
	})
}

func TestComputeStats_DeduplicatesPlayersByName(t *testing.T) {
	manifest := &storage.Manifest{
		Entities: []storage.EntityDef{
			// "Hioshi" respawns 3 times in same group/side — should count as 1 player
			{ID: 10, Type: "unit", Name: "Hioshi", Side: "GUER", IsPlayer: true},
			{ID: 20, Type: "unit", Name: "Hioshi", Side: "GUER", IsPlayer: true},
			{ID: 30, Type: "unit", Name: "Hioshi", Side: "GUER", IsPlayer: true},
			// Different player
			{ID: 40, Type: "unit", Name: "Nika", Side: "GUER", IsPlayer: true},
			// AI unit (not a player)
			{ID: 50, Type: "unit", Name: "AI Rifleman", Side: "GUER", IsPlayer: false},
			// Vehicle (should be ignored for player count)
			{ID: 60, Type: "vehicle", Name: "Truck", Side: "GUER"},
		},
		Events: []storage.Event{
			// Hioshi(10) kills AI(50)
			{Type: "killed", SourceID: 10, TargetID: 50},
			// Nika(40) kills Hioshi(20)
			{Type: "killed", SourceID: 40, TargetID: 20},
		},
	}

	playerCount, killCount, playerKillCount, sides := computeStats(manifest)

	assert.Equal(t, 2, playerCount, "should count unique player names, not entities")
	assert.Equal(t, 2, killCount)
	assert.Equal(t, 2, playerKillCount, "both kills by players")
	assert.Equal(t, 2, sides["GUER"].Players, "unique players on GUER side")
	assert.Equal(t, 5, sides["GUER"].Units, "all unit entities count")
	assert.Equal(t, 2, sides["GUER"].Kills, "both kills sourced from GUER")
	assert.Equal(t, 2, sides["GUER"].Dead)
}

func TestComputeStats_EmptyNameNotDeduplicated(t *testing.T) {
	manifest := &storage.Manifest{
		Entities: []storage.EntityDef{
			// Two distinct unnamed player entities — should each count
			{ID: 1, Type: "unit", Name: "", Side: "WEST", IsPlayer: true},
			{ID: 2, Type: "unit", Name: "", Side: "WEST", IsPlayer: true},
			// Named player with respawn — should count once
			{ID: 3, Type: "unit", Name: "Alice", Side: "WEST", IsPlayer: true},
			{ID: 4, Type: "unit", Name: "Alice", Side: "WEST", IsPlayer: true},
		},
	}

	playerCount, _, _, sides := computeStats(manifest)

	assert.Equal(t, 3, playerCount, "2 unnamed + 1 Alice")
	assert.Equal(t, 3, sides["WEST"].Players, "2 unnamed + 1 Alice on WEST")
	assert.Equal(t, 4, sides["WEST"].Units, "all 4 unit entities")
}

func TestComputeStats_IgnoresNonPlayerSides(t *testing.T) {
	manifest := &storage.Manifest{
		Entities: []storage.EntityDef{
			{ID: 1, Type: "unit", Name: "A", Side: "UNKNOWN", IsPlayer: true},
			{ID: 2, Type: "unit", Name: "B", Side: "GLOBAL", IsPlayer: true},
			{ID: 3, Type: "unit", Name: "C", Side: "", IsPlayer: true},
			{ID: 4, Type: "unit", Name: "D", Side: "WEST", IsPlayer: true},
		},
	}

	playerCount, _, _, sides := computeStats(manifest)

	assert.Equal(t, 4, playerCount, "all are unique players")
	assert.Equal(t, 1, sides["WEST"].Players, "only WEST counted in sides")
	_, hasUnknown := sides["UNKNOWN"]
	assert.False(t, hasUnknown)
}

func TestComputeStats_CountsVirtualZeus(t *testing.T) {
	manifest := &storage.Manifest{
		Entities: []storage.EntityDef{
			{ID: 10, Type: "unit", Name: "Rifleman", Side: "EAST", IsPlayer: true},
		},
		Events: []storage.Event{
			{Type: "zeusEntity", Message: `{"curatorId":53,"name":"Bořek","playerUid":"7656","bodyUnitId":-1}`},
			{Type: "zeusEntity", Message: `{"curatorId":90,"name":"dominik2253","playerUid":"7657","bodyUnitId":-1}`},
			// Duplicate curator must not inflate the VIRTUAL card.
			{Type: "zeusEntity", Message: `{"curatorId":53,"name":"Bořek","playerUid":"7656","bodyUnitId":-1}`},
			{Type: "killed", SourceID: 10, TargetID: 99},
		},
	}

	playerCount, killCount, _, sides := computeStats(manifest)

	assert.Equal(t, 3, playerCount, "EAST player plus two unique Zeus operators")
	assert.Equal(t, 1, killCount)
	assert.Equal(t, 1, sides["EAST"].Players)
	assert.Equal(t, 1, sides["EAST"].Units)
	assert.Equal(t, 2, sides["VIRTUAL"].Units)
	assert.Equal(t, 2, sides["VIRTUAL"].Players)
	assert.Equal(t, 0, sides["VIRTUAL"].Dead)
	assert.Equal(t, 0, sides["VIRTUAL"].Kills)
}

func TestComputeStats_ZeusNameAlreadyCounted(t *testing.T) {
	manifest := &storage.Manifest{
		Entities: []storage.EntityDef{
			{ID: 10, Type: "unit", Name: "Danny", Side: "WEST", IsPlayer: true},
		},
		Events: []storage.Event{
			{Type: "zeusEntity", Message: `{"curatorId":0,"name":"Danny","bodyUnitId":-1}`},
		},
	}

	playerCount, _, _, sides := computeStats(manifest)

	assert.Equal(t, 1, playerCount, "same name must not inflate the global player count")
	assert.Equal(t, 1, sides["WEST"].Players)
	assert.Equal(t, 1, sides["VIRTUAL"].Players)
	assert.Equal(t, 1, sides["VIRTUAL"].Units)
}

func TestComputeStats_IgnoresMalformedZeus(t *testing.T) {
	manifest := &storage.Manifest{
		Events: []storage.Event{
			{Type: "zeusEntity", Message: `not json`},
			{Type: "zeusEntity", Message: ""},
		},
	}

	playerCount, _, _, sides := computeStats(manifest)

	assert.Equal(t, 0, playerCount)
	_, hasVirtual := sides["VIRTUAL"]
	assert.False(t, hasVirtual)
}

func TestWorker_CleanupInterrupted(t *testing.T) {
	dir := t.TempDir()

	// Create partial output directories
	partial1 := filepath.Join(dir, "mission1")
	partial2 := filepath.Join(dir, "mission2")
	assert.NoError(t, os.MkdirAll(filepath.Join(partial1, "chunks"), 0755))
	assert.NoError(t, os.MkdirAll(filepath.Join(partial2, "chunks"), 0755))

	// Create mock repo with converting operations
	repo := newMockRepo()
	repo.byStatus["converting"] = []server.Operation{
		{ID: 1, Filename: "mission1"},
		{ID: 2, Filename: "mission2"},
	}
	repo.byStatus["failed"] = []server.Operation{
		{ID: 3, Filename: "mission3"},
	}

	worker := NewWorker(repo, Config{
		DataDir:     dir,
		RetryFailed: false,
	})

	ctx := context.Background()
	worker.RecoverInterrupted(ctx)

	assert.DirExists(t, partial1)
	assert.DirExists(t, partial2)

	// Verify converting reset to pending
	assert.Len(t, repo.byStatus["pending"], 2)
	assert.Len(t, repo.byStatus["converting"], 0)

	// Verify failed NOT reset (retryFailed=false)
	assert.Len(t, repo.byStatus["failed"], 1)
}

func TestWorker_CleanupInterrupted_RetryFailed(t *testing.T) {
	dir := t.TempDir()

	repo := newMockRepo()
	repo.byStatus["converting"] = []server.Operation{
		{ID: 1, Filename: "mission1"},
	}
	repo.byStatus["failed"] = []server.Operation{
		{ID: 2, Filename: "mission2"},
		{ID: 3, Filename: "mission3"},
	}

	worker := NewWorker(repo, Config{
		DataDir:     dir,
		RetryFailed: true, // Enable retry of failed
	})

	ctx := context.Background()
	worker.RecoverInterrupted(ctx)

	// Verify both converting and failed reset to pending
	assert.Len(t, repo.byStatus["pending"], 3)
	assert.Len(t, repo.byStatus["converting"], 0)
	assert.Len(t, repo.byStatus["failed"], 0)
}

func TestWorker_CleanupInterrupted_SelectByStatusError(t *testing.T) {
	dir := t.TempDir()

	repo := newErrorMockRepo()
	repo.selectByStatusErr = fmt.Errorf("database error")

	worker := NewWorker(repo, Config{
		DataDir: dir,
	})

	ctx := context.Background()
	// Should not panic, just log the error
	worker.RecoverInterrupted(ctx)
}

func TestWorker_CleanupInterrupted_ResetStatusError(t *testing.T) {
	dir := t.TempDir()

	repo := newErrorMockRepo()
	repo.byStatus["converting"] = []server.Operation{
		{ID: 1, Filename: "mission1"},
	}
	repo.resetConversionStatusErr = fmt.Errorf("database error")

	worker := NewWorker(repo, Config{
		DataDir: dir,
	})

	ctx := context.Background()
	// Should not panic, just log the error
	worker.RecoverInterrupted(ctx)
}

func TestWorker_CleanupInterrupted_LeavesStreaming(t *testing.T) {
	dir := t.TempDir()

	repo := newMockRepo()
	repo.byStatus["streaming"] = []server.Operation{
		{ID: 1, Filename: "live_mission1"},
		{ID: 2, Filename: "live_mission2"},
	}
	repo.byStatus["converting"] = []server.Operation{
		{ID: 3, Filename: "mission3"},
	}

	worker := NewWorker(repo, Config{
		DataDir: dir,
	})

	ctx := context.Background()
	worker.RecoverInterrupted(ctx)

	// Converting resets to pending. Interrupted streaming sessions have no
	// JSON to convert; server.FailInterruptedStreams handles them.
	assert.Len(t, repo.byStatus["pending"], 1)
	assert.Len(t, repo.byStatus["streaming"], 2)
	assert.Len(t, repo.byStatus["converting"], 0)
}

// backfillMockRepo extends mockRepo to return operations from SelectStatsBackfill
type backfillMockRepo struct {
	*mockRepo
	backfillOps []server.Operation
}

func (m *backfillMockRepo) SelectStatsBackfill(ctx context.Context) ([]server.Operation, error) {
	return m.backfillOps, nil
}

func TestBackfillStats(t *testing.T) {
	dir := t.TempDir()

	// Create a gzipped JSON file with entities and events that computeStats will parse
	testData := `{
		"worldName": "altis",
		"missionName": "Backfill Test",
		"captureDelay": 1,
		"endFrame": 100,
		"entities": [
			{"id": 1, "type": "unit", "name": "Player1", "side": "WEST", "isPlayer": 1, "startFrameNum": 0, "positions": [], "framesFired": []},
			{"id": 2, "type": "unit", "name": "Player2", "side": "EAST", "isPlayer": 1, "startFrameNum": 0, "positions": [], "framesFired": []},
			{"id": 3, "type": "unit", "name": "AI1", "side": "WEST", "isPlayer": 0, "startFrameNum": 0, "positions": [], "framesFired": []}
		],
		"events": [
			[10, "killed", 3, 1, "rifle", 50]
		],
		"times": []
	}`

	jsonPath := filepath.Join(dir, "backfill_op.json.gz")
	f, err := os.Create(jsonPath)
	assert.NoError(t, err)
	gw := gzip.NewWriter(f)
	_, err = gw.Write([]byte(testData))
	assert.NoError(t, err)
	assert.NoError(t, gw.Close())
	assert.NoError(t, f.Close())

	base := newMockRepo()
	repo := &backfillMockRepo{
		mockRepo: base,
		backfillOps: []server.Operation{
			{ID: 10, Filename: "backfill_op"},
		},
	}

	worker := NewWorker(repo, Config{
		DataDir: dir,
	})

	ctx := context.Background()
	worker.BackfillStats(ctx)

	// Verify the player-index commit included the mission-list counters.
	stats, ok := base.stats[10]
	assert.True(t, ok, "stats should be set for operation 10")
	assert.Equal(t, "2", stats[0], "playerCount should be 2")
	assert.Equal(t, "1", stats[1], "killCount should be 1")
}

func TestBackfillStats_WritesZeroStats(t *testing.T) {
	dir := t.TempDir()

	// Create a gzipped JSON file with no players and no events
	testData := `{
		"worldName": "altis",
		"missionName": "Empty",
		"captureDelay": 1,
		"endFrame": 10,
		"entities": [],
		"events": [],
		"times": []
	}`

	jsonPath := filepath.Join(dir, "empty_op.json.gz")
	f, err := os.Create(jsonPath)
	assert.NoError(t, err)
	gw := gzip.NewWriter(f)
	_, err = gw.Write([]byte(testData))
	assert.NoError(t, err)
	assert.NoError(t, gw.Close())
	assert.NoError(t, f.Close())

	base := newMockRepo()
	repo := &backfillMockRepo{
		mockRepo: base,
		backfillOps: []server.Operation{
			{ID: 20, Filename: "empty_op"},
		},
	}

	worker := NewWorker(repo, Config{
		DataDir: dir,
	})

	ctx := context.Background()
	worker.BackfillStats(ctx)

	// Empty recordings still get a stats write so stats_revision advances
	// and the worker does not re-parse them on every startup.
	stats, ok := base.stats[20]
	assert.True(t, ok, "stats should be written even when counts are zero")
	assert.Equal(t, "0", stats[0], "playerCount should be 0")
	assert.Equal(t, "0", stats[1], "killCount should be 0")
}

func TestBackfillStats_MissingFile(t *testing.T) {
	dir := t.TempDir()

	base := newMockRepo()
	repo := &backfillMockRepo{
		mockRepo: base,
		backfillOps: []server.Operation{
			{ID: 30, Filename: "nonexistent"},
		},
	}

	worker := NewWorker(repo, Config{
		DataDir: dir,
	})

	ctx := context.Background()
	// Should not panic, just skip the operation
	worker.BackfillStats(ctx)

	_, ok := base.stats[30]
	assert.False(t, ok, "stats should not be set for missing file")
}

// backfillErrorMockRepo returns an error from SelectStatsBackfill.
type backfillErrorMockRepo struct {
	*mockRepo
}

func (m *backfillErrorMockRepo) SelectStatsBackfill(ctx context.Context) ([]server.Operation, error) {
	return nil, fmt.Errorf("db error")
}

func TestBackfillStats_SelectError(t *testing.T) {
	dir := t.TempDir()

	base := newMockRepo()
	repo := &backfillErrorMockRepo{mockRepo: base}

	worker := NewWorker(repo, Config{DataDir: dir})

	ctx := context.Background()
	// Should not panic, just log the error and return
	worker.BackfillStats(ctx)

	// No stats should be set
	assert.Empty(t, base.stats)
}

func TestWorker_CleanupInterrupted_ResetFailedError(t *testing.T) {
	dir := t.TempDir()

	repo := newErrorMockRepo()
	repo.byStatus["failed"] = []server.Operation{
		{ID: 1, Filename: "mission1"},
	}
	repo.resetConversionStatusErr = fmt.Errorf("database error")

	worker := NewWorker(repo, Config{
		DataDir:     dir,
		RetryFailed: true,
	})

	ctx := context.Background()
	// Should not panic, just log the error
	worker.RecoverInterrupted(ctx)
}

// ComputeStatsFor is the path an upload takes when conversion is switched off.
//
// The regression it guards: with conversion disabled the upload handler marked a
// recording "completed" and nothing ever derived its stats, so the recording
// played back perfectly while the dashboard showed no force composition, no kill
// counts and a dash for the player count. Nothing here converts anything -- the
// recording stays a plain .json.gz throughout.
func TestComputeStatsFor_UnconvertedJSONRecording(t *testing.T) {
	dir := t.TempDir()

	testData := `{
		"worldName": "altis",
		"missionName": "No Conversion",
		"captureDelay": 1,
		"endFrame": 100,
		"entities": [
			{"id": 1, "type": "unit", "name": "Player1", "side": "WEST", "isPlayer": 1, "startFrameNum": 0, "positions": [], "framesFired": []},
			{"id": 2, "type": "unit", "name": "Player2", "side": "EAST", "isPlayer": 1, "startFrameNum": 0, "positions": [], "framesFired": []},
			{"id": 3, "type": "unit", "name": "AI1", "side": "WEST", "isPlayer": 0, "startFrameNum": 0, "positions": [], "framesFired": []}
		],
		"events": [
			[10, "killed", 3, 1, "rifle", 50]
		],
		"times": []
	}`

	jsonPath := filepath.Join(dir, "unconverted.json.gz")
	f, err := os.Create(jsonPath)
	assert.NoError(t, err)
	gw := gzip.NewWriter(f)
	_, err = gw.Write([]byte(testData))
	assert.NoError(t, err)
	assert.NoError(t, gw.Close())
	assert.NoError(t, f.Close())

	repo := newMockRepo()
	worker := NewWorker(repo, Config{DataDir: dir})

	// No protobuf directory exists, so this only passes via the JSON fallback.
	assert.NoError(t, worker.ComputeStatsFor(context.Background(), server.Operation{ID: 42, Filename: "unconverted", StorageFormat: "json"}))
	assert.Equal(t, 101.0, repo.duration[42])

	stats, ok := repo.stats[42]
	assert.True(t, ok, "stats should be stored for an unconverted recording")
	assert.Equal(t, "2", stats[0], "playerCount")
	assert.Equal(t, "1", stats[1], "killCount")
	// Force composition is the part the dashboard renders as the side cards.
	assert.Contains(t, stats[2], "WEST")
	assert.Contains(t, stats[2], "EAST")
}

// A missing recording is reported rather than silently storing zeroes, which
// would mark the operation as "stats computed" and hide it from the backfill
// forever.
func TestComputeStatsFor_MissingFileReturnsError(t *testing.T) {
	repo := newMockRepo()
	worker := NewWorker(repo, Config{DataDir: t.TempDir()})

	err := worker.ComputeStatsFor(context.Background(), server.Operation{ID: 7, Filename: "does_not_exist"})

	assert.Error(t, err)
	_, ok := repo.stats[7]
	assert.False(t, ok, "no stats should be stored when the manifest cannot be read")
}

func TestJSONUploadAndBackfillRepairMissingMissionDuration(t *testing.T) {
	ctx := t.Context()
	dir := t.TempDir()
	dataDir := filepath.Join(dir, "data")
	for _, path := range []string{dataDir, filepath.Join(dir, "markers"), filepath.Join(dir, "ammo")} {
		require.NoError(t, os.Mkdir(path, 0o755))
	}
	repo, err := server.NewRepoOperation(filepath.Join(dir, "operations.db"))
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, repo.Close()) })
	markers, err := server.NewRepoMarker(filepath.Join(dir, "markers"))
	require.NoError(t, err)
	ammo, err := server.NewRepoAmmo(filepath.Join(dir, "ammo"))
	require.NoError(t, err)
	worker := NewWorker(repo, Config{DataDir: dataDir})
	const secret = "synthetic-test-secret"
	srv := fuego.NewServer(fuego.WithoutStartupMessages(), fuego.WithoutAutoGroupTags(), fuego.WithSecurity(server.OpenAPISecuritySchemes))
	setting := server.Setting{PrefixURL: "/archive", Secret: secret, Data: dataDir}
	server.NewHandler(srv, repo, markers, ammo, setting, server.WithStatsComputer(worker))

	const oneHour = `{"missionName":"One hour","captureDelay":1,"endFrame":3599,"entities":[],"events":[]}`
	var body bytes.Buffer
	form := multipart.NewWriter(&body)
	for key, value := range map[string]string{
		"secret": secret, "filename": "uploaded.json", "worldName": "altis",
		"missionName": "One hour", "missionDuration": "0",
	} {
		require.NoError(t, form.WriteField(key, value))
	}
	part, err := form.CreateFormFile("file", "uploaded.json")
	require.NoError(t, err)
	_, err = io.WriteString(part, oneHour)
	require.NoError(t, err)
	require.NoError(t, form.Close())
	req := httptest.NewRequest(http.MethodPost, "/archive/api/v1/operations/add", &body)
	req.Header.Set("Content-Type", form.FormDataContentType())
	res := httptest.NewRecorder()
	srv.Mux.ServeHTTP(res, req)
	require.Equal(t, http.StatusOK, res.Code, res.Body.String())
	uploaded, err := repo.Select(ctx, server.Filter{})
	require.NoError(t, err)
	require.Len(t, uploaded, 1)
	require.Equal(t, "json", uploaded[0].StorageFormat)
	require.EventuallyWithT(t, func(c *assert.CollectT) {
		mission, err := repo.MissionStatistics(ctx, uploaded[0].ID)
		if assert.NoError(c, err) {
			assert.True(c, mission.IndexReady)
			assert.Equal(c, 3600.0, mission.MissionDuration)
		}
	}, 2*time.Second, 10*time.Millisecond)

	// Older rows can already have dashboard stats. The index sweep still repairs
	// their duration, while a positive duration supplied on upload is preserved.
	for name, duration := range map[string]float64{"old": 0, "supplied": 42.5} {
		writeRecording(t, dataDir, name, oneHour)
		op := server.Operation{
			WorldName: "altis", MissionName: "One hour", MissionDuration: duration, Filename: name,
			Date: "2026-01-01", StorageFormat: "json", ConversionStatus: server.ConversionStatusCompleted,
		}
		require.NoError(t, repo.Store(ctx, &op))
		require.NoError(t, repo.UpdateOperationStats(ctx, op.ID, 0, 0, 0, nil))
	}
	worker.BackfillStats(ctx)
	archive, err := repo.ArchiveStatistics(ctx)
	require.NoError(t, err)
	require.Equal(t, 3, archive.IndexedRecordings)
	assert.Equal(t, 7242.5, archive.DurationSeconds)

	// A stale job that saw a missing duration must also preserve the value.
	writeRecording(t, dataDir, uploaded[0].Filename, `{"missionName":"One hour","captureDelay":1,"endFrame":98,"entities":[],"events":[]}`)
	stale := uploaded[0]
	stale.MissionDuration = 0
	require.NoError(t, worker.IndexPlayersFor(ctx, stale))
	mission, err := repo.MissionStatistics(ctx, uploaded[0].ID)
	require.NoError(t, err)
	assert.Equal(t, 3600.0, mission.MissionDuration)
}

type stubEngine struct {
	storage.Engine
	convertErr     error
	getManifestErr error
	manifest       *storage.Manifest
}

func (s *stubEngine) Convert(ctx context.Context, jsonPath, outputPath string) error {
	if s.convertErr != nil {
		return s.convertErr
	}
	return s.Engine.Convert(ctx, jsonPath, outputPath)
}

func (s *stubEngine) GetManifest(ctx context.Context, filename string) (*storage.Manifest, error) {
	if s.getManifestErr != nil {
		return nil, s.getManifestErr
	}
	if s.manifest != nil {
		return s.manifest, nil
	}
	return s.Engine.GetManifest(ctx, filename)
}

func TestWorker_CleanupInterrupted_SkipsV2AndHandlesRemoveError(t *testing.T) {
	dir := t.TempDir()
	v2Dir := filepath.Join(dir, "v2_mission")
	if err := os.Mkdir(v2Dir, 0755); err != nil {
		t.Fatal(err)
	}
	repo := newMockRepo()
	repo.byStatus[server.ConversionStatusConverting] = []server.Operation{
		{ID: 1, Filename: "v2_mission"},
		{ID: 2, Filename: filepath.Base(testfs.InvalidPath(t))},
	}

	worker := NewWorker(repo, Config{DataDir: dir})
	worker.engine = &perOpManifestEngine{
		Engine: storage.NewProtobufEngine(dir),
		manifests: map[string]*storage.Manifest{
			"v2_mission": {Version: 2},
		},
	}

	worker.RecoverInterrupted(context.Background())
	assert.DirExists(t, v2Dir)
	assert.Equal(t, server.ConversionStatusPending, repo.status[1])
	assert.Equal(t, server.ConversionStatusPending, repo.status[2])
}

type perOpManifestEngine struct {
	storage.Engine
	manifests map[string]*storage.Manifest
}

func (p *perOpManifestEngine) GetManifest(ctx context.Context, filename string) (*storage.Manifest, error) {
	if m, ok := p.manifests[filename]; ok {
		return m, nil
	}
	return nil, os.ErrNotExist
}

func TestWorker_ConvertOperation_ErrorsAndWarnings(t *testing.T) {
	dir := t.TempDir()
	jsonPath := filepath.Join(dir, "m1.json.gz")
	f, err := os.Create(jsonPath)
	assert.NoError(t, err)
	gw := gzip.NewWriter(f)
	_, err = gw.Write([]byte(`{"worldName":"altis","missionName":"M1","captureDelay":1,"endFrame":1,"entities":[],"events":[]}`))
	assert.NoError(t, err)
	assert.NoError(t, gw.Close())
	assert.NoError(t, f.Close())

	// 1. Engine Convert error
	repo1 := newMockRepo()
	w1 := NewWorker(repo1, Config{DataDir: dir})
	w1.engine = &stubEngine{
		Engine:         storage.NewProtobufEngine(dir),
		convertErr:     fmt.Errorf("convert boom"),
		getManifestErr: os.ErrNotExist,
	}
	err = w1.convertOperation(context.Background(), server.Operation{ID: 1, Filename: "m1"})
	assert.ErrorContains(t, err, "conversion failed")

	// 2. GetManifest error after successful Convert
	repo2 := newMockRepo()
	w2 := NewWorker(repo2, Config{DataDir: dir})
	w2.engine = &stubEngine{
		Engine:         storage.NewProtobufEngine(dir),
		getManifestErr: fmt.Errorf("manifest boom"),
	}
	err = w2.convertOperation(context.Background(), server.Operation{ID: 2, Filename: "m1"})
	assert.NoError(t, err)
	assert.Equal(t, server.ConversionStatusCompleted, repo2.status[2])

	// 3. Chunk count is required publication metadata.
	repo3 := newErrorMockRepo()
	repo3.updateChunkCountErr = fmt.Errorf("chunk count boom")
	w3 := NewWorker(repo3, Config{DataDir: dir})
	err = w3.convertOperation(context.Background(), server.Operation{ID: 3, Filename: "m1"})
	assert.ErrorContains(t, err, "chunk count boom")
	assert.Equal(t, server.ConversionStatusFailed, repo3.status[3])

	// 4. Stats are rebuilt separately from publication.
	repo4 := newErrorMockRepo()
	repo4.updateOperationStatsErr = fmt.Errorf("stats boom")
	w4 := NewWorker(repo4, Config{DataDir: dir})
	err = w4.convertOperation(context.Background(), server.Operation{ID: 4, Filename: "m1"})
	assert.NoError(t, err)
	assert.Equal(t, server.ConversionStatusCompleted, repo4.status[4])
}

func TestWorker_BackfillStats_CancelledContext(t *testing.T) {
	repo := newErrorMockRepo()
	repo.statsBackfill = []server.Operation{{ID: 1, Filename: "m1"}}
	w := NewWorker(repo, Config{DataDir: t.TempDir()})

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	w.BackfillStats(ctx)
}

// Uploading a recording keyed "debrief.json" with conversion enabled must not
// let the converter (or interrupted-conversion cleanup) overwrite a neighboring
// recording's plain "debrief.json" file. Conversion refuses the collision and
// the upload is listed as a completed JSON recording, which the recording list
// launches, with its stats and players read from that JSON.
func TestUploadWithConverterPreservesNeighboringPlainJSON(t *testing.T) {
	dir := t.TempDir()
	dataDir := filepath.Join(dir, "data")
	require.NoError(t, os.MkdirAll(dataDir, 0o755))
	for _, sub := range []string{"markers", "ammo"} {
		require.NoError(t, os.MkdirAll(filepath.Join(dir, sub), 0o755))
	}

	repo, err := server.NewRepoOperation(filepath.Join(dir, "operations.db"))
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, repo.Close()) })
	repoMarker, err := server.NewRepoMarker(filepath.Join(dir, "markers"))
	require.NoError(t, err)
	repoAmmo, err := server.NewRepoAmmo(filepath.Join(dir, "ammo"))
	require.NoError(t, err)

	worker := NewWorker(repo, Config{DataDir: dataDir, ChunkSize: 300})
	const secret = "synthetic-test-secret"
	setting := server.Setting{
		PrefixURL: "/ocap",
		Secret:    secret,
		Data:      dataDir,
		Auth:      server.Auth{Mode: "password", SessionTTL: time.Hour, SessionSecret: "synthetic-session-secret"},
	}
	srv := fuego.NewServer(fuego.WithoutStartupMessages(), fuego.WithoutAutoGroupTags(), fuego.WithSecurity(server.OpenAPISecuritySchemes))
	server.NewHandler(srv, repo, repoMarker, repoAmmo, setting, server.WithConversionTrigger(worker))

	viewer, err := server.NewJWTManager(setting.Auth.SessionSecret, time.Hour).Create("synthetic-viewer", server.WithRole("viewer"))
	require.NoError(t, err)
	getData := func(p string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, p, nil)
		req.Header.Set("Authorization", "Bearer "+viewer)
		rec := httptest.NewRecorder()
		srv.Mux.ServeHTTP(rec, req)
		return rec
	}

	// Neighboring recording "debrief" whose only copy is a plain debrief.json.
	neighborPlain := filepath.Join(dataDir, "debrief.json")
	require.NoError(t, os.WriteFile(neighborPlain, []byte(`{"missionName":"Neighbor Plain","events":[]}`), 0o644))
	require.NoError(t, repo.Store(t.Context(), &server.Operation{
		WorldName: "altis", MissionName: "Neighbor Plain", Filename: "debrief",
		Date: "2026-01-01", StorageFormat: "json", ConversionStatus: server.ConversionStatusCompleted,
	}))

	before := getData("/ocap/data/debrief.json")
	require.Equal(t, http.StatusOK, before.Code)
	assert.Contains(t, before.Body.String(), "Neighbor Plain")

	// Upload a separate recording whose normalized key is "debrief.json".
	var body bytes.Buffer
	form := multipart.NewWriter(&body)
	for k, v := range map[string]string{
		"secret": secret, "filename": "debrief.json.json", "worldName": "altis",
		"missionName": "DotJSON Upload", "missionDuration": "60",
	} {
		require.NoError(t, form.WriteField(k, v))
	}
	part, err := form.CreateFormFile("file", "debrief.json.json")
	require.NoError(t, err)
	_, err = part.Write([]byte(uidRecording))
	require.NoError(t, err)
	require.NoError(t, form.Close())

	uploadReq := httptest.NewRequest(http.MethodPost, "/ocap/api/v1/operations/add", &body)
	uploadReq.Header.Set("Content-Type", form.FormDataContentType())
	uploadRec := httptest.NewRecorder()
	srv.Mux.ServeHTTP(uploadRec, uploadReq)
	require.Equal(t, http.StatusOK, uploadRec.Code)

	// The recording list launches only completed rows. Wait for the async
	// converter to refuse the collision and keep the upload as JSON.
	listed := func() server.Operation {
		t.Helper()
		var ops []server.Operation
		require.EventuallyWithT(t, func(c *assert.CollectT) {
			rec := getData("/ocap/api/v1/operations")
			if !assert.Equal(c, http.StatusOK, rec.Code) {
				return
			}
			ops = nil
			if !assert.NoError(c, json.Unmarshal(rec.Body.Bytes(), &ops)) {
				return
			}
			for _, op := range ops {
				if op.Filename == "debrief.json" {
					assert.Equal(c, server.ConversionStatusCompleted, op.ConversionStatus)
					return
				}
			}
			assert.Fail(c, "uploaded recording is not listed")
		}, 5*time.Second, 10*time.Millisecond)
		for _, op := range ops {
			if op.Filename == "debrief.json" {
				return op
			}
		}
		return server.Operation{}
	}
	dotJSONOp := listed()
	assert.Equal(t, "DotJSON Upload", dotJSONOp.MissionName)
	assert.Equal(t, "json", dotJSONOp.StorageFormat, "the list must launch the upload from its JSON")
	assert.Equal(t, 2, dotJSONOp.PlayerCount, "stats must be read from the kept JSON")
	profile, err := repo.GetPlayerProfile(t.Context(), "76561190000000001", "")
	require.NoError(t, err)
	assert.Equal(t, "Nosey", profile.Name, "players must be indexed from the kept JSON")

	info, err := os.Lstat(neighborPlain)
	require.NoError(t, err)
	assert.True(t, info.Mode().IsRegular(), "neighboring plain .json must remain a regular file")

	after := getData("/ocap/data/debrief.json")
	require.Equal(t, http.StatusOK, after.Code, "neighboring plain .json must survive triggered conversion")
	assert.Contains(t, after.Body.String(), "Neighbor Plain")

	gotUpload := getData("/ocap/data/debrief.json.json.gz")
	require.Equal(t, http.StatusOK, gotUpload.Code, "uploaded recording must remain playable as JSON")
	gr, err := gzip.NewReader(bytes.NewReader(gotUpload.Body.Bytes()))
	require.NoError(t, err)
	rawUpload, err := io.ReadAll(gr)
	require.NoError(t, err)
	require.NoError(t, gr.Close())
	assert.Contains(t, string(rawUpload), "Synthetic UIDs")

	// Interrupted-conversion cleanup must also leave the regular file untouched,
	// and the conversion it requeues must end with the upload listed as ready.
	require.NoError(t, repo.UpdateConversionStatus(t.Context(), dotJSONOp.ID, server.ConversionStatusConverting))
	worker.RecoverInterrupted(t.Context())

	afterCleanup := getData("/ocap/data/debrief.json")
	require.Equal(t, http.StatusOK, afterCleanup.Code, "neighboring plain .json must survive interrupted-conversion cleanup")
	assert.Contains(t, afterCleanup.Body.String(), "Neighbor Plain")

	worker.processOnce(t.Context())
	requeued := listed()
	assert.Equal(t, "json", requeued.StorageFormat)
	afterRetry := getData("/ocap/data/debrief.json")
	require.Equal(t, http.StatusOK, afterRetry.Code, "neighboring plain .json must survive the requeued conversion")
	assert.Contains(t, afterRetry.Body.String(), "Neighbor Plain")
}

func TestQueuedConversionSkipsReplacedRecording(t *testing.T) {
	dir := t.TempDir()
	repo, err := server.NewRepoOperation(filepath.Join(dir, "operations.db"))
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, repo.Close()) })
	op := server.Operation{Filename: "debrief", MissionName: "Earlier"}
	require.NoError(t, repo.Store(t.Context(), &op))
	replacement := server.Operation{Filename: op.Filename, MissionName: "Replacement"}
	require.NoError(t, repo.StoreReplacingByFilename(t.Context(), &replacement))
	writeRecording(t, dir, op.Filename, uidRecording)

	w := NewWorker(repo, Config{DataDir: dir})
	canceled, cancel := context.WithCancel(t.Context())
	cancel()
	require.ErrorIs(t, w.convertOperation(canceled, replacement), context.Canceled)
	require.ErrorIs(t, w.convertOperation(t.Context(), op), server.ErrRecordingUnavailable)
	assert.NoDirExists(t, filepath.Join(dir, op.Filename))
	require.NoError(t, w.convertOperation(t.Context(), replacement))
	assert.FileExists(t, filepath.Join(dir, op.Filename, "manifest.pb"))
}

// A refused conversion keeps the recording as JSON only when that JSON reads
// to the end; the bookkeeping around it fails or warns like a conversion.
func TestConvertOperation_RefusedOutputPathKeepsReadableJSON(t *testing.T) {
	setup := func(t *testing.T, recording string) string {
		t.Helper()
		dir := t.TempDir()
		writeRecording(t, dir, "debrief.json", recording)
		require.NoError(t, os.WriteFile(filepath.Join(dir, "debrief.json"), []byte(`{"keep":true}`), 0o644))
		return dir
	}
	assertNeighborKept := func(t *testing.T, dir string) {
		t.Helper()
		kept, err := os.ReadFile(filepath.Join(dir, "debrief.json"))
		require.NoError(t, err)
		assert.Equal(t, `{"keep":true}`, string(kept))
	}
	op := server.Operation{ID: 1, Filename: "debrief.json"}

	t.Run("kept as completed JSON", func(t *testing.T) {
		dir := setup(t, uidRecording)
		repo := newMockRepo()
		repo.format[1] = "protobuf"
		require.NoError(t, NewWorker(repo, Config{DataDir: dir}).convertOperation(t.Context(), op))
		assert.Equal(t, server.ConversionStatusCompleted, repo.status[1])
		assert.Equal(t, "json", repo.format[1])
		assert.Equal(t, "2", repo.stats[1][0])
		assertNeighborKept(t, dir)
	})

	t.Run("unreadable JSON fails", func(t *testing.T) {
		dir := setup(t, `{"worldName":"altis","entities":[`)
		repo := newMockRepo()
		w := NewWorker(repo, Config{DataDir: dir})
		repo.pending = []server.Operation{op}
		w.processOnce(t.Context())
		assert.Equal(t, server.ConversionStatusFailed, repo.status[1])
		err := w.convertOperation(t.Context(), op)
		assert.ErrorIs(t, err, storage.ErrOutputNotDirectory)
		assert.ErrorContains(t, err, "JSON copy unreadable")
		assertNeighborKept(t, dir)
	})

	t.Run("storage format error", func(t *testing.T) {
		repo := newErrorMockRepo()
		repo.updateFormatErr = fmt.Errorf("format boom")
		err := NewWorker(repo, Config{DataDir: setup(t, uidRecording)}).convertOperation(t.Context(), op)
		assert.ErrorContains(t, err, "update storage format: format boom")
		assert.Equal(t, server.ConversionStatusFailed, repo.status[1])
	})

	t.Run("stats error only warns", func(t *testing.T) {
		repo := newErrorMockRepo()
		repo.replacePlayersErr = fmt.Errorf("stats and index commit failed")
		require.NoError(t, NewWorker(repo, Config{DataDir: setup(t, uidRecording)}).convertOperation(t.Context(), op))
		assert.Equal(t, server.ConversionStatusCompleted, repo.status[1])
		assert.Equal(t, "json", repo.format[1])
	})

	t.Run("completed status error", func(t *testing.T) {
		repo := newErrorMockRepo()
		repo.updateStatusErr = fmt.Errorf("status boom")
		repo.failStatusUpdateAfter = server.ConversionStatusCompleted
		err := NewWorker(repo, Config{DataDir: setup(t, uidRecording)}).convertOperation(t.Context(), op)
		assert.ErrorContains(t, err, "update status to completed: status boom")
	})
}
