package server

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/OCAP2/web/internal/storage"
	pbv1 "github.com/OCAP2/web/pkg/schemas/protobuf/v1"
	"github.com/go-fuego/fuego"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/proto"
)

// TestIntegration_ConversionAndStaticServing tests the complete flow:
// 1. Store JSON recording
// 2. Convert to protobuf
// 3. Serve manifest via static /data/ path
// 4. Serve chunks via static /data/ path
func TestIntegration_ConversionAndStaticServing(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "test.db")
	dataDir := filepath.Join(dir, "data")

	err := os.MkdirAll(dataDir, 0755)
	require.NoError(t, err)

	// Create repository
	repo, err := NewRepoOperation(dbPath)
	require.NoError(t, err)
	defer repo.db.Close()

	// Create test JSON recording
	testRecording := map[string]interface{}{
		"worldName":    "altis",
		"missionName":  "Integration Test Mission",
		"captureDelay": 1.0,
		"endFrame":     9,
		"entities": []map[string]interface{}{
			{
				"id":            1,
				"type":          "unit",
				"startFrameNum": 0,
				"name":          "Player1",
				"group":         "Alpha",
				"side":          "WEST",
				"isPlayer":      1,
				"positions": [][]interface{}{
					{[]float64{100, 200}, 45.0, 1.0, 0.0, "Player1", 1.0},
					{[]float64{101, 201}, 46.0, 1.0, 0.0, "Player1", 1.0},
					{[]float64{102, 202}, 47.0, 1.0, 0.0, "Player1", 1.0},
					{[]float64{103, 203}, 48.0, 1.0, 0.0, "Player1", 1.0},
					{[]float64{104, 204}, 49.0, 1.0, 0.0, "Player1", 1.0},
					{[]float64{105, 205}, 50.0, 1.0, 0.0, "Player1", 1.0},
					{[]float64{106, 206}, 51.0, 1.0, 0.0, "Player1", 1.0},
					{[]float64{107, 207}, 52.0, 1.0, 0.0, "Player1", 1.0},
					{[]float64{108, 208}, 53.0, 1.0, 0.0, "Player1", 1.0},
					{[]float64{109, 209}, 54.0, 0.0, 0.0, "Player1", 1.0}, // Dead at frame 9
				},
				"framesFired": []interface{}{},
			},
			{
				"id":            2,
				"type":          "vehicle",
				"startFrameNum": 0,
				"name":          "Hunter",
				"class":         "B_MRAP_01_F",
				"positions": [][]interface{}{
					{[]float64{500, 600}, 0.0, 1.0, []interface{}{1}},
					{[]float64{501, 601}, 1.0, 1.0, []interface{}{1}},
					{[]float64{502, 602}, 2.0, 1.0, []interface{}{}},
					{[]float64{503, 603}, 3.0, 1.0, []interface{}{}},
					{[]float64{504, 604}, 4.0, 1.0, []interface{}{}},
					{[]float64{505, 605}, 5.0, 1.0, []interface{}{}},
					{[]float64{506, 606}, 6.0, 1.0, []interface{}{}},
					{[]float64{507, 607}, 7.0, 1.0, []interface{}{}},
					{[]float64{508, 608}, 8.0, 1.0, []interface{}{}},
					{[]float64{509, 609}, 9.0, 0.0, []interface{}{}}, // Destroyed
				},
			},
		},
		"events": [][]interface{}{
			{9, "killed", 1, []interface{}{0}, 0},
		},
		"times":   []interface{}{},
		"Markers": []interface{}{},
	}

	// Write gzipped JSON file
	jsonPath := filepath.Join(dataDir, "test_integration.json.gz")
	writeTestGzippedJSON(t, jsonPath, testRecording)

	// Store operation in database
	ctx := context.Background()
	op := &Operation{
		WorldName:        "altis",
		MissionName:      "Integration Test Mission",
		MissionDuration:  10,
		Filename:         "test_integration",
		Date:             "2026-01-30",
		Tag:              "coop",
		StorageFormat:    "json",
		ConversionStatus: "completed",
	}
	err = repo.Store(ctx, op)
	require.NoError(t, err)

	// Create handler
	hdlr := Handler{
		repoOperation: repo,
		setting:       Setting{Data: dataDir},
	}

	// Test 1: Serve legacy JSON via GetData
	t.Run("GetDataJSON", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/data/test_integration.json.gz", nil)
		req.SetPathValue("path", "test_integration.json.gz")
		rec := httptest.NewRecorder()

		hdlr.GetData(rec, req)
		assert.Equal(t, http.StatusOK, rec.Code)
		assert.Equal(t, "gzip", rec.Header().Get("Content-Encoding"))
		assert.Equal(t, "application/json", rec.Header().Get("Content-Type"))
	})

	// Test 2: Convert to protobuf
	t.Run("ConvertToProtobuf", func(t *testing.T) {
		converter := storage.NewConverter(5) // 5 frames per chunk for testing
		outputPath := filepath.Join(dataDir, "test_integration")
		err := converter.Convert(ctx, jsonPath, outputPath)
		require.NoError(t, err)

		// Update database
		err = repo.UpdateStorageFormat(ctx, 1, "protobuf")
		require.NoError(t, err)
		err = repo.UpdateConversionStatus(ctx, 1, "completed")
		require.NoError(t, err)
		err = repo.UpdateChunkCount(ctx, 1, 2) // endFrame 9 = 10 frames / 5 per chunk = 2 chunks
		require.NoError(t, err)
	})

	// Test 3: Serve manifest via static path
	t.Run("GetDataManifest", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/data/test_integration/manifest.pb", nil)
		req.SetPathValue("path", "test_integration/manifest.pb")
		rec := httptest.NewRecorder()

		hdlr.GetData(rec, req)
		assert.Equal(t, http.StatusOK, rec.Code)

		data := rec.Body.Bytes()

		var manifest pbv1.Manifest
		err = proto.Unmarshal(data, &manifest)
		assert.NoError(t, err)
		assert.Equal(t, "altis", manifest.WorldName)
		assert.Equal(t, "Integration Test Mission", manifest.MissionName)
		assert.Len(t, manifest.Entities, 2)
		assert.Equal(t, uint32(5), manifest.ChunkSize)
		assert.Equal(t, uint32(2), manifest.ChunkCount)
	})

	// Test 4: Serve chunk 0
	t.Run("GetDataChunk0", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/data/test_integration/chunks/0000.pb", nil)
		req.SetPathValue("path", "test_integration/chunks/0000.pb")
		rec := httptest.NewRecorder()

		hdlr.GetData(rec, req)
		assert.Equal(t, http.StatusOK, rec.Code)

		data := rec.Body.Bytes()

		var chunk pbv1.Chunk
		err = proto.Unmarshal(data, &chunk)
		assert.NoError(t, err)
		assert.Equal(t, uint32(0), chunk.Index)
		assert.Equal(t, uint32(0), chunk.StartFrame)
		assert.Equal(t, uint32(5), chunk.FrameCount)
		assert.Len(t, chunk.Frames, 5)

		// Verify first frame has both entities
		firstFrame := chunk.Frames[0]
		assert.Len(t, firstFrame.Entities, 2)
	})

	// Test 5: Serve chunk 1
	t.Run("GetDataChunk1", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/data/test_integration/chunks/0001.pb", nil)
		req.SetPathValue("path", "test_integration/chunks/0001.pb")
		rec := httptest.NewRecorder()

		hdlr.GetData(rec, req)
		assert.Equal(t, http.StatusOK, rec.Code)

		data := rec.Body.Bytes()

		var chunk pbv1.Chunk
		err = proto.Unmarshal(data, &chunk)
		assert.NoError(t, err)
		assert.Equal(t, uint32(1), chunk.Index)
		assert.Equal(t, uint32(5), chunk.StartFrame)
		assert.Equal(t, uint32(5), chunk.FrameCount) // Remaining 5 frames
	})

	// Test 6: Nonexistent chunk returns 404
	t.Run("GetDataChunkNotFound", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/data/test_integration/chunks/9999.pb", nil)
		req.SetPathValue("path", "test_integration/chunks/9999.pb")
		rec := httptest.NewRecorder()

		hdlr.GetData(rec, req)
		assert.Equal(t, http.StatusNotFound, rec.Code)
	})
}

// TestIntegration_PendingConversion tests the conversion status workflow
func TestIntegration_PendingConversion(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "test.db")

	repo, err := NewRepoOperation(dbPath)
	require.NoError(t, err)
	defer repo.db.Close()

	ctx := context.Background()

	// Store operation as pending
	op := &Operation{
		WorldName:        "altis",
		MissionName:      "Pending Test",
		MissionDuration:  100,
		Filename:         "pending_test",
		Date:             "2026-01-30",
		Tag:              "coop",
		StorageFormat:    "json",
		ConversionStatus: "pending",
	}
	err = repo.Store(ctx, op)
	require.NoError(t, err)

	// Verify pending operations can be selected
	pending, err := repo.SelectPending(ctx, 10)
	require.NoError(t, err)
	assert.Len(t, pending, 1)
	assert.Equal(t, "pending_test", pending[0].Filename)

	// Update status to converting
	err = repo.UpdateConversionStatus(ctx, 1, "converting")
	require.NoError(t, err)

	// Verify no longer in pending list
	pending, err = repo.SelectPending(ctx, 10)
	require.NoError(t, err)
	assert.Len(t, pending, 0)

	// Update to completed with protobuf format
	err = repo.UpdateConversionStatus(ctx, 1, "completed")
	require.NoError(t, err)
	err = repo.UpdateStorageFormat(ctx, 1, "protobuf")
	require.NoError(t, err)

	// Verify final state
	updated, err := repo.GetByID(ctx, "1")
	require.NoError(t, err)
	assert.Equal(t, "protobuf", updated.StorageFormat)
	assert.Equal(t, "completed", updated.ConversionStatus)
}

// TestIntegration_UploadWithoutConversion tests the full round-trip when
// conversion is disabled: upload an operation, verify it is immediately
// marked as completed and queryable via the operations API.
func TestIntegration_UploadWithoutConversion(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "test.db")
	dataDir := filepath.Join(dir, "data")
	require.NoError(t, os.MkdirAll(dataDir, 0755))

	repo, err := NewRepoOperation(dbPath)
	require.NoError(t, err)
	defer func() { require.NoError(t, repo.db.Close()) }()

	// Handler without conversion trigger (conversion disabled)
	hdlr := Handler{
		repoOperation: repo,
		setting:       Setting{Data: dataDir, Secret: "test-secret"},
	}

	// Build upload request
	recording := map[string]interface{}{
		"worldName":   "altis",
		"missionName": "No Conversion Upload",
		"endFrame":    5,
		"entities":    []interface{}{},
		"events":      []interface{}{},
	}
	var gzBuf bytes.Buffer
	gw := gzip.NewWriter(&gzBuf)
	require.NoError(t, json.NewEncoder(gw).Encode(recording))
	require.NoError(t, gw.Close())

	body := new(bytes.Buffer)
	writer := multipart.NewWriter(body)
	writer.WriteField("secret", "test-secret")
	writer.WriteField("filename", "no_conv_upload")
	writer.WriteField("worldName", "altis")
	writer.WriteField("missionName", "No Conversion Upload")
	writer.WriteField("missionDuration", "300")
	writer.WriteField("tag", "coop")
	part, err := writer.CreateFormFile("file", "no_conv_upload.json.gz")
	require.NoError(t, err)
	_, err = io.Copy(part, &gzBuf)
	require.NoError(t, err)
	require.NoError(t, writer.Close())

	// Step 1: Upload
	t.Run("Upload", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "/api/v1/operations/add", body)
		req.Header.Set("Content-Type", writer.FormDataContentType())
		rec := httptest.NewRecorder()

		hdlr.StoreOperation(rec, req)
		assert.Equal(t, http.StatusOK, rec.Code)
	})

	// Step 2: Query operations API and verify the operation is completed
	t.Run("QueryShowsCompleted", func(t *testing.T) {
		mockCtx := fuego.NewMockContext[any](nil, Filter{})

		ops, err := hdlr.GetOperations(mockCtx)
		require.NoError(t, err)
		require.Len(t, ops, 1)
		assert.Equal(t, "No Conversion Upload", ops[0].MissionName)
		assert.Equal(t, ConversionStatusCompleted, ops[0].ConversionStatus)
		assert.Equal(t, "json", ops[0].StorageFormat)
	})

	// Step 3: Verify no pending operations exist
	t.Run("NoPendingOperations", func(t *testing.T) {
		ctx := context.Background()
		pending, err := repo.SelectPending(ctx, 10)
		require.NoError(t, err)
		assert.Empty(t, pending)
	})
}

// TestIntegration_UploadAndServeGzippedJSON tests the full round-trip:
// upload a gzipped JSON file via StoreOperation, then fetch it via GetData
// and verify the response can be decompressed to valid JSON.
func TestIntegration_UploadAndServeGzippedJSON(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "test.db")
	dataDir := filepath.Join(dir, "data")
	require.NoError(t, os.MkdirAll(dataDir, 0755))

	repo, err := NewRepoOperation(dbPath)
	require.NoError(t, err)
	defer repo.db.Close()

	hdlr := Handler{
		repoOperation: repo,
		setting:       Setting{Data: dataDir, Secret: "test-secret"},
	}

	// Prepare gzipped JSON payload
	recording := map[string]interface{}{
		"worldName":   "stratis",
		"missionName": "Upload Test GZ",
		"endFrame":    5,
		"entities":    []interface{}{},
		"events":      []interface{}{},
	}
	var gzBuf bytes.Buffer
	gw := gzip.NewWriter(&gzBuf)
	require.NoError(t, json.NewEncoder(gw).Encode(recording))
	require.NoError(t, gw.Close())

	// Build multipart upload request
	body := new(bytes.Buffer)
	writer := multipart.NewWriter(body)
	writer.WriteField("secret", "test-secret")
	writer.WriteField("filename", "upload_gz_test")
	writer.WriteField("worldName", "stratis")
	writer.WriteField("missionName", "Upload Test GZ")
	writer.WriteField("missionDuration", "300")
	part, err := writer.CreateFormFile("file", "upload_gz_test.json.gz")
	require.NoError(t, err)
	_, err = io.Copy(part, &gzBuf)
	require.NoError(t, err)
	require.NoError(t, writer.Close())

	// Upload
	t.Run("Upload", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "/api/v1/operations/add", body)
		req.Header.Set("Content-Type", writer.FormDataContentType())
		rec := httptest.NewRecorder()

		hdlr.StoreOperation(rec, req)
		assert.Equal(t, http.StatusOK, rec.Code)
	})

	// Fetch and verify
	t.Run("Fetch", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/data/upload_gz_test.json.gz", nil)
		req.SetPathValue("path", "upload_gz_test.json.gz")
		rec := httptest.NewRecorder()

		hdlr.GetData(rec, req)
		assert.Equal(t, http.StatusOK, rec.Code)
		assert.Equal(t, "gzip", rec.Header().Get("Content-Encoding"))
		assert.Equal(t, "application/json", rec.Header().Get("Content-Type"))

		// The response body is gzipped — decompress and verify valid JSON
		gr, err := gzip.NewReader(rec.Body)
		require.NoError(t, err, "response body must be valid gzip")
		defer gr.Close()

		var result map[string]interface{}
		require.NoError(t, json.NewDecoder(gr).Decode(&result))
		assert.Equal(t, "stratis", result["worldName"])
		assert.Equal(t, "Upload Test GZ", result["missionName"])
	})
}

// uploadJSONRecording builds and executes a multipart upload of a gzipped JSON
// recording with the given filename via StoreOperation.
func uploadJSONRecording(t *testing.T, hdlr *Handler, filename, missionName string) *httptest.ResponseRecorder {
	t.Helper()
	recording := map[string]interface{}{
		"worldName":   "altis",
		"missionName": missionName,
		"endFrame":    5,
		"entities":    []interface{}{},
		"events":      []interface{}{},
	}
	var gzBuf bytes.Buffer
	gw := gzip.NewWriter(&gzBuf)
	require.NoError(t, json.NewEncoder(gw).Encode(recording))
	require.NoError(t, gw.Close())

	body := new(bytes.Buffer)
	writer := multipart.NewWriter(body)
	writer.WriteField("secret", "test-secret")
	writer.WriteField("filename", filename)
	writer.WriteField("worldName", "altis")
	writer.WriteField("missionName", missionName)
	writer.WriteField("missionDuration", "300")
	part, err := writer.CreateFormFile("file", filename+".json.gz")
	require.NoError(t, err)
	_, err = io.Copy(part, &gzBuf)
	require.NoError(t, err)
	require.NoError(t, writer.Close())

	req := httptest.NewRequest(http.MethodPost, "/api/v1/operations/add", body)
	req.Header.Set("Content-Type", writer.FormDataContentType())
	rec := httptest.NewRecorder()
	hdlr.StoreOperation(rec, req)
	return rec
}

// TestIntegration_UploadSameFilenameReplaces verifies that re-uploading a
// recording with an existing filename replaces the old one instead of creating
// a duplicate row that shares (and corrupts) the same on-disk files. It also
// asserts the stale protobuf directory from a prior conversion is removed, and
// a plain .json of the old recording, which the player would fall back to.
func TestIntegration_UploadSameFilenameReplaces(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "test.db")
	dataDir := filepath.Join(dir, "data")
	require.NoError(t, os.MkdirAll(dataDir, 0755))

	repo, err := NewRepoOperation(dbPath)
	require.NoError(t, err)
	defer func() { assert.NoError(t, repo.db.Close()) }()

	hdlr := &Handler{
		repoOperation: repo,
		setting:       Setting{Data: dataDir, Secret: "test-secret"},
	}

	const filename = "shared_name"

	// First upload.
	require.Equal(t, http.StatusOK, uploadJSONRecording(t, hdlr, filename, "First").Code)

	// Simulate a prior conversion having produced a protobuf directory with a
	// stale chunk that must not survive the replacement.
	chunksDir := filepath.Join(dataDir, filename, "chunks")
	require.NoError(t, os.MkdirAll(chunksDir, 0755))
	staleChunk := filepath.Join(chunksDir, "0099.pb")
	require.NoError(t, os.WriteFile(staleChunk, []byte("stale"), 0644))
	stalePlain := filepath.Join(dataDir, filename+".json")
	require.NoError(t, os.WriteFile(stalePlain, []byte(`{"missionName":"First"}`), 0644))

	// Second upload with the SAME filename.
	require.Equal(t, http.StatusOK, uploadJSONRecording(t, hdlr, filename, "Second").Code)

	ctx := context.Background()
	ops, err := repo.Select(ctx, Filter{Older: "2099-12-31", Newer: "2000-01-01"})
	require.NoError(t, err)
	require.Len(t, ops, 1, "re-upload must replace, not duplicate")
	assert.Equal(t, "Second", ops[0].MissionName)

	// The stale protobuf directory must have been removed by the replacement.
	_, err = os.Stat(staleChunk)
	assert.True(t, os.IsNotExist(err), "stale protobuf chunk must be removed on replace")
	assert.NoFileExists(t, stalePlain, "the old recording's plain .json must be removed on replace")
	assert.FileExists(t, filepath.Join(dataDir, filename+".json.gz"))
}

// TestIntegration_FailedReuploadPreservesExisting verifies that a re-upload
// which fails (here: the multipart "file" part is omitted) does NOT destroy the
// existing recording. Replacement must not delete the old row/files until the
// new upload is safely written.
func TestIntegration_FailedReuploadPreservesExisting(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "test.db")
	dataDir := filepath.Join(dir, "data")
	require.NoError(t, os.MkdirAll(dataDir, 0755))

	repo, err := NewRepoOperation(dbPath)
	require.NoError(t, err)
	defer func() { assert.NoError(t, repo.db.Close()) }()

	hdlr := &Handler{
		repoOperation: repo,
		setting:       Setting{Data: dataDir, Secret: "test-secret"},
	}

	const filename = "keep_me"

	// First, a valid upload that succeeds.
	require.Equal(t, http.StatusOK, uploadJSONRecording(t, hdlr, filename, "Original").Code)
	jsonGzPath := filepath.Join(dataDir, filename+".json.gz")
	require.FileExists(t, jsonGzPath)

	// Now re-upload the SAME filename but omit the "file" part → must fail.
	body := new(bytes.Buffer)
	writer := multipart.NewWriter(body)
	writer.WriteField("secret", "test-secret")
	writer.WriteField("filename", filename)
	writer.WriteField("worldName", "altis")
	writer.WriteField("missionName", "Botched")
	writer.WriteField("missionDuration", "300")
	require.NoError(t, writer.Close())

	req := httptest.NewRequest(http.MethodPost, "/api/v1/operations/add", body)
	req.Header.Set("Content-Type", writer.FormDataContentType())
	rec := httptest.NewRecorder()
	hdlr.StoreOperation(rec, req)
	require.NotEqual(t, http.StatusOK, rec.Code, "upload without a file part must fail")

	// The original recording must still exist — both the DB row and its file.
	ctx := context.Background()
	ops, err := repo.Select(ctx, Filter{Older: "2099-12-31", Newer: "2000-01-01"})
	require.NoError(t, err)
	require.Len(t, ops, 1, "original recording must survive a botched re-upload")
	assert.Equal(t, "Original", ops[0].MissionName)
	assert.FileExists(t, jsonGzPath, "original data file must survive a botched re-upload")
}

// TestIntegration_UploadWriteFailureLeavesNoRow verifies that when the upload
// file cannot be written (here: a read-only data directory), the request fails
// and no operation row is created — the file is written before any DB mutation.
func TestIntegration_UploadWriteFailureLeavesNoRow(t *testing.T) {
	dir := t.TempDir()
	dataDir := filepath.Join(dir, "data")
	require.NoError(t, os.MkdirAll(dataDir, 0755))

	repo, err := NewRepoOperation(filepath.Join(dir, "test.db"))
	require.NoError(t, err)
	defer func() { assert.NoError(t, repo.db.Close()) }()

	hdlr := &Handler{
		repoOperation: repo,
		setting:       Setting{Data: dataDir, Secret: "test-secret"},
	}

	// A file where the upload staging area belongs makes creating it fail on
	// every OS, unlike permission bits.
	require.NoError(t, os.WriteFile(filepath.Join(dataDir, uploadStagingDir), nil, 0o644))

	rec := uploadJSONRecording(t, hdlr, "write_fail", "Write Fail")
	assert.Equal(t, http.StatusInternalServerError, rec.Code)

	ctx := context.Background()
	ops, err := repo.Select(ctx, Filter{Older: "2099-12-31", Newer: "2000-01-01"})
	require.NoError(t, err)
	assert.Empty(t, ops, "a failed write must not create a DB row")
}

// TestIntegration_UploadRejectsUnsafeFilename verifies that a filename which
// would resolve to the data directory itself (e.g. empty or ".") or to the
// upload staging area is rejected, rather than letting the stale-directory
// cleanup os.RemoveAll the whole data dir or the uploads staged in it. A
// marker file in the data dir and a staged upload must survive.
func TestIntegration_UploadRejectsUnsafeFilename(t *testing.T) {
	for _, name := range []string{"", ".", "..", "/", "...", ". .", uploadStagingDir, ".Upload-Staging.", uploadStagingDir + " "} {
		t.Run("name="+name, func(t *testing.T) {
			dir := t.TempDir()
			dbPath := filepath.Join(dir, "test.db")
			dataDir := filepath.Join(dir, "data")
			require.NoError(t, os.MkdirAll(dataDir, 0755))

			repo, err := NewRepoOperation(dbPath)
			require.NoError(t, err)
			defer func() { assert.NoError(t, repo.db.Close()) }()

			hdlr := &Handler{
				repoOperation: repo,
				setting:       Setting{Data: dataDir, Secret: "test-secret"},
			}

			// A pre-existing file in the data directory that must not be wiped,
			// and an upload staged by another request.
			canary := filepath.Join(dataDir, "canary.txt")
			require.NoError(t, os.WriteFile(canary, []byte("keep"), 0644))
			stage, err := makeUploadStage(dataDir)
			require.NoError(t, err)
			staged := filepath.Join(stage, "recording.json.gz")
			require.NoError(t, os.WriteFile(staged, []byte("in flight"), 0644))

			rec := uploadJSONRecording(t, hdlr, name, "Bad Name")
			assert.Equal(t, http.StatusBadRequest, rec.Code)
			assert.FileExists(t, canary, "data directory must survive a rejected upload")
			assert.FileExists(t, staged, "the staging area must survive a rejected upload")
		})
	}
}

// TestIntegration_UploadAndServeRawJSON tests uploading a raw (non-gzipped) JSON file.
// StoreOperation detects the missing gzip header and compresses it before saving as .json.gz.
// GetData then serves it with Content-Encoding: gzip and the browser can decompress it.
func TestIntegration_UploadAndServeRawJSON(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "test.db")
	dataDir := filepath.Join(dir, "data")
	require.NoError(t, os.MkdirAll(dataDir, 0755))

	repo, err := NewRepoOperation(dbPath)
	require.NoError(t, err)
	defer repo.db.Close()

	hdlr := Handler{
		repoOperation: repo,
		setting:       Setting{Data: dataDir, Secret: "test-secret"},
	}

	// Prepare raw (uncompressed) JSON payload
	recording := map[string]interface{}{
		"worldName":   "altis",
		"missionName": "Upload Test Raw",
		"endFrame":    5,
		"entities":    []interface{}{},
		"events":      []interface{}{},
	}
	rawJSON, err := json.Marshal(recording)
	require.NoError(t, err)

	// Build multipart upload request
	body := new(bytes.Buffer)
	writer := multipart.NewWriter(body)
	writer.WriteField("secret", "test-secret")
	writer.WriteField("filename", "upload_raw_test")
	writer.WriteField("worldName", "altis")
	writer.WriteField("missionName", "Upload Test Raw")
	writer.WriteField("missionDuration", "300")
	part, err := writer.CreateFormFile("file", "upload_raw_test.json")
	require.NoError(t, err)
	_, err = part.Write(rawJSON)
	require.NoError(t, err)
	require.NoError(t, writer.Close())

	// Upload
	t.Run("Upload", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "/api/v1/operations/add", body)
		req.Header.Set("Content-Type", writer.FormDataContentType())
		rec := httptest.NewRecorder()

		hdlr.StoreOperation(rec, req)
		assert.Equal(t, http.StatusOK, rec.Code)
	})

	// Fetch — raw JSON was gzip-compressed during upload, so it decompresses correctly
	t.Run("Fetch", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/data/upload_raw_test.json.gz", nil)
		req.SetPathValue("path", "upload_raw_test.json.gz")
		rec := httptest.NewRecorder()

		hdlr.GetData(rec, req)
		assert.Equal(t, http.StatusOK, rec.Code)
		assert.Equal(t, "gzip", rec.Header().Get("Content-Encoding"))
		assert.Equal(t, "application/json", rec.Header().Get("Content-Type"))

		// Decompress and verify valid JSON
		gr, err := gzip.NewReader(rec.Body)
		require.NoError(t, err, "response body must be valid gzip")
		defer gr.Close()

		var result map[string]interface{}
		require.NoError(t, json.NewDecoder(gr).Decode(&result))
		assert.Equal(t, "altis", result["worldName"])
		assert.Equal(t, "Upload Test Raw", result["missionName"])
	})
}

// TestIntegration_ServeLegacyRawJSONAsGz tests serving a legacy file that was
// uploaded as raw JSON but stored with a .json.gz extension (pre-fix behavior).
// GetData detects the content isn't gzipped and omits Content-Encoding: gzip,
// so the browser receives plain JSON.
func TestIntegration_ServeLegacyRawJSONAsGz(t *testing.T) {
	dir := t.TempDir()
	dataDir := filepath.Join(dir, "data")
	require.NoError(t, os.MkdirAll(dataDir, 0755))

	// Simulate legacy behavior: raw JSON stored with .json.gz extension
	recording := map[string]interface{}{
		"worldName":   "tanoa",
		"missionName": "Legacy Raw Mission",
		"endFrame":    5,
		"entities":    []interface{}{},
		"events":      []interface{}{},
	}
	rawJSON, err := json.Marshal(recording)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(dataDir, "legacy_raw.json.gz"), rawJSON, 0644))

	hdlr := Handler{
		setting: Setting{Data: dataDir},
	}

	req := httptest.NewRequest(http.MethodGet, "/data/legacy_raw.json.gz", nil)
	req.SetPathValue("path", "legacy_raw.json.gz")
	rec := httptest.NewRecorder()

	hdlr.GetData(rec, req)
	assert.Equal(t, http.StatusOK, rec.Code)
	assert.Equal(t, "application/json", rec.Header().Get("Content-Type"))
	assert.Empty(t, rec.Header().Get("Content-Encoding"), "must not claim gzip for raw JSON content")

	// Body is plain JSON — parse directly
	var result map[string]interface{}
	require.NoError(t, json.NewDecoder(rec.Body).Decode(&result))
	assert.Equal(t, "tanoa", result["worldName"])
	assert.Equal(t, "Legacy Raw Mission", result["missionName"])
}

func writeTestGzippedJSON(t *testing.T, path string, data interface{}) {
	t.Helper()

	f, err := os.Create(path)
	require.NoError(t, err)
	defer f.Close()

	gw := gzip.NewWriter(f)
	defer gw.Close()

	err = json.NewEncoder(gw).Encode(data)
	require.NoError(t, err)
}

// TestIntegration_MarkerServing tests full HTTP flow for marker requests
func TestIntegration_MarkerServing(t *testing.T) {
	dir := t.TempDir()
	markerDir := filepath.Join(dir, "markers")
	err := os.MkdirAll(markerDir, 0755)
	require.NoError(t, err)

	// Create SVG marker
	svgContent := `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
  <circle cx="50" cy="50" r="40" fill="#{{.}}"/>
</svg>`
	err = os.WriteFile(filepath.Join(markerDir, "man.svg"), []byte(svgContent), 0644)
	require.NoError(t, err)

	// Create PNG marker as fallback "unknown"
	unknownPath := filepath.Join(markerDir, "unknown.png")
	createIntegrationTestPNG(t, unknownPath)

	// Create marker repository
	repoMarker, err := NewRepoMarker(markerDir)
	require.NoError(t, err)

	// Create handler
	hdlr := Handler{
		repoMarker: repoMarker,
		setting:    Setting{Markers: markerDir},
	}

	t.Run("GET SVG marker with named color", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/images/markers/man/blufor", nil)
		req.SetPathValue("name", "man")
		req.SetPathValue("color", "blufor")
		rec := httptest.NewRecorder()

		hdlr.GetMarker(rec, req)
		assert.Equal(t, http.StatusOK, rec.Code)
		assert.Equal(t, "image/svg+xml", rec.Header().Get("Content-Type"))

		// Verify color substitution (blufor = 004c99)
		body := rec.Body.String()
		assert.Contains(t, body, "004c99ff")
	})

	t.Run("GET SVG marker with hex color", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/images/markers/man/ff0000", nil)
		req.SetPathValue("name", "man")
		req.SetPathValue("color", "ff0000")
		rec := httptest.NewRecorder()

		hdlr.GetMarker(rec, req)
		assert.Equal(t, http.StatusOK, rec.Code)

		body := rec.Body.String()
		assert.Contains(t, body, "ff0000ff")
	})

	t.Run("GET PNG marker (unknown fallback)", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/images/markers/unknown/dead", nil)
		req.SetPathValue("name", "unknown")
		req.SetPathValue("color", "dead")
		rec := httptest.NewRecorder()

		hdlr.GetMarker(rec, req)
		assert.Equal(t, http.StatusOK, rec.Code)
		assert.Equal(t, "image/png", rec.Header().Get("Content-Type"))

		// Verify it's valid PNG data
		img, err := png.Decode(rec.Body)
		assert.NoError(t, err)
		assert.NotNil(t, img)
	})

	t.Run("GET nonexistent marker falls back to unknown", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/images/markers/nonexistent/blufor", nil)
		req.SetPathValue("name", "nonexistent")
		req.SetPathValue("color", "blufor")
		rec := httptest.NewRecorder()

		hdlr.GetMarker(rec, req)
		assert.Equal(t, http.StatusOK, rec.Code)
		// Falls back to unknown.png
		assert.Equal(t, "image/png", rec.Header().Get("Content-Type"))
	})

	t.Run("GET marker with invalid color", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/images/markers/man/invalidcolor", nil)
		req.SetPathValue("name", "man")
		req.SetPathValue("color", "invalidcolor")
		rec := httptest.NewRecorder()

		hdlr.GetMarker(rec, req)
		assert.Equal(t, http.StatusNotFound, rec.Code)
	})

	t.Run("GET marker with color extension stripped", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/images/markers/man/blufor.png", nil)
		req.SetPathValue("name", "man")
		req.SetPathValue("color", "blufor.png")
		rec := httptest.NewRecorder()

		hdlr.GetMarker(rec, req)
		assert.Equal(t, http.StatusOK, rec.Code)
		// Should work after stripping .png
	})

	t.Run("GET marker case insensitive", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/images/markers/MAN/BLUFOR", nil)
		req.SetPathValue("name", "MAN")
		req.SetPathValue("color", "BLUFOR")
		rec := httptest.NewRecorder()

		hdlr.GetMarker(rec, req)
		assert.Equal(t, http.StatusOK, rec.Code)
	})
}

// TestIntegration_AmmoServing tests full HTTP flow for ammo icon requests
func TestIntegration_AmmoServing(t *testing.T) {
	dir := t.TempDir()
	ammoDir := filepath.Join(dir, "ammo")
	err := os.MkdirAll(ammoDir, 0755)
	require.NoError(t, err)

	// Create subdirectory for mod-specific ammo
	aceDir := filepath.Join(ammoDir, "ace")
	err = os.MkdirAll(aceDir, 0755)
	require.NoError(t, err)

	// Create test ammo icons
	createIntegrationTestPNG(t, filepath.Join(ammoDir, "grenade.png"))
	createIntegrationTestPNG(t, filepath.Join(aceDir, "ace_m84_x_ca.png"))

	// Create ammo repository
	repoAmmo, err := NewRepoAmmo(ammoDir)
	require.NoError(t, err)

	// Create handler
	hdlr := Handler{
		repoAmmo: repoAmmo,
		setting:  Setting{Ammo: ammoDir},
	}

	t.Run("GET ammo icon", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/images/markers/magicons/grenade", nil)
		req.SetPathValue("name", "grenade")
		rec := httptest.NewRecorder()

		hdlr.GetAmmo(rec, req)
		assert.Equal(t, http.StatusOK, rec.Code)
	})

	t.Run("GET ammo from subdirectory", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/images/markers/magicons/ace_m84_x_ca", nil)
		req.SetPathValue("name", "ace_m84_x_ca")
		rec := httptest.NewRecorder()

		hdlr.GetAmmo(rec, req)
		assert.Equal(t, http.StatusOK, rec.Code)
	})

	t.Run("GET ammo case insensitive", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/images/markers/magicons/GRENADE", nil)
		req.SetPathValue("name", "GRENADE")
		rec := httptest.NewRecorder()

		hdlr.GetAmmo(rec, req)
		assert.Equal(t, http.StatusOK, rec.Code)
	})

	t.Run("GET ammo with extension stripped", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/images/markers/magicons/grenade.png", nil)
		req.SetPathValue("name", "grenade.png")
		rec := httptest.NewRecorder()

		hdlr.GetAmmo(rec, req)
		assert.Equal(t, http.StatusOK, rec.Code)
	})

	t.Run("GET ammo with .paa.png format", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/images/markers/magicons/grenade.paa.png", nil)
		req.SetPathValue("name", "grenade.paa.png")
		rec := httptest.NewRecorder()

		hdlr.GetAmmo(rec, req)
		assert.Equal(t, http.StatusOK, rec.Code)
	})

	t.Run("GET nonexistent ammo", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/images/markers/magicons/nonexistent", nil)
		req.SetPathValue("name", "nonexistent")
		rec := httptest.NewRecorder()

		hdlr.GetAmmo(rec, req)
		assert.Equal(t, http.StatusNotFound, rec.Code)
	})
}

// TestIntegration_MarkerColorVariants tests all named color variants
func TestIntegration_MarkerColorVariants(t *testing.T) {
	dir := t.TempDir()
	markerDir := filepath.Join(dir, "markers")
	err := os.MkdirAll(markerDir, 0755)
	require.NoError(t, err)

	// Create SVG marker
	svgContent := `<svg xmlns="http://www.w3.org/2000/svg"><rect fill="#{{.}}"/></svg>`
	err = os.WriteFile(filepath.Join(markerDir, "test.svg"), []byte(svgContent), 0644)
	require.NoError(t, err)

	repoMarker, err := NewRepoMarker(markerDir)
	require.NoError(t, err)

	hdlr := Handler{
		repoMarker: repoMarker,
		setting:    Setting{Markers: markerDir},
	}

	// All named colors that should work
	colors := []string{
		"follow", "hit", "dead", "default", "black", "grey", "red", "brown",
		"orange", "yellow", "khaki", "green", "blue", "pink", "white", "unknown",
		"blufor", "west", "opfor", "east", "ind", "independent", "guer",
		"civ", "civilian", "unconscious",
	}

	for _, colorName := range colors {
		t.Run("color_"+colorName, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "/images/markers/test/"+colorName, nil)
			req.SetPathValue("name", "test")
			req.SetPathValue("color", colorName)
			rec := httptest.NewRecorder()

			hdlr.GetMarker(rec, req)
			assert.Equal(t, http.StatusOK, rec.Code, "color %s should be valid", colorName)
		})
	}
}

// TestIntegration_FullMarkerFlow tests complete marker workflow with real assets structure
func TestIntegration_FullMarkerFlow(t *testing.T) {
	dir := t.TempDir()

	// Create directory structure similar to production
	markerDir := filepath.Join(dir, "assets", "markers")
	a3Dir := filepath.Join(markerDir, "a3")
	modDir := filepath.Join(markerDir, "custom_mod")

	for _, d := range []string{a3Dir, modDir} {
		err := os.MkdirAll(d, 0755)
		require.NoError(t, err)
	}

	// Create markers in different directories
	svgContent := `<svg><circle fill="#{{.}}"/></svg>`
	err := os.WriteFile(filepath.Join(a3Dir, "infantry.svg"), []byte(svgContent), 0644)
	require.NoError(t, err)

	createIntegrationTestPNG(t, filepath.Join(modDir, "special_unit.png"))
	createIntegrationTestPNG(t, filepath.Join(markerDir, "unknown.png"))

	repoMarker, err := NewRepoMarker(markerDir)
	require.NoError(t, err)

	hdlr := Handler{
		repoMarker: repoMarker,
		setting:    Setting{Markers: markerDir},
	}

	t.Run("access marker from subdirectory", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/images/markers/infantry/blufor", nil)
		req.SetPathValue("name", "infantry")
		req.SetPathValue("color", "blufor")
		rec := httptest.NewRecorder()

		hdlr.GetMarker(rec, req)
		assert.Equal(t, http.StatusOK, rec.Code)
		assert.Equal(t, "image/svg+xml", rec.Header().Get("Content-Type"))
	})

	t.Run("access mod marker", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/images/markers/special_unit/opfor", nil)
		req.SetPathValue("name", "special_unit")
		req.SetPathValue("color", "opfor")
		rec := httptest.NewRecorder()

		hdlr.GetMarker(rec, req)
		assert.Equal(t, http.StatusOK, rec.Code)
		assert.Equal(t, "image/png", rec.Header().Get("Content-Type"))
	})

	t.Run("fallback to unknown for missing marker", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/images/markers/does_not_exist/blufor", nil)
		req.SetPathValue("name", "does_not_exist")
		req.SetPathValue("color", "blufor")
		rec := httptest.NewRecorder()

		hdlr.GetMarker(rec, req)
		assert.Equal(t, http.StatusOK, rec.Code)
		// Falls back to unknown.png at root level
		assert.Equal(t, "image/png", rec.Header().Get("Content-Type"))
	})
}

// createIntegrationTestPNG creates a valid 4x4 PNG file for integration tests
func createIntegrationTestPNG(t *testing.T, path string) {
	t.Helper()

	// Ensure parent directory exists
	dir := filepath.Dir(path)
	if !strings.HasSuffix(dir, string(filepath.Separator)) {
		err := os.MkdirAll(dir, 0755)
		require.NoError(t, err)
	}

	img := image.NewNRGBA(image.Rect(0, 0, 4, 4))
	for x := 0; x < 4; x++ {
		for y := 0; y < 4; y++ {
			img.Set(x, y, color.NRGBA{255, 255, 255, 128})
		}
	}

	f, err := os.Create(path)
	require.NoError(t, err)
	defer f.Close()

	err = png.Encode(f, img)
	require.NoError(t, err)
}
