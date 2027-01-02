package server

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/OCAP2/web/internal/buildings"
	"github.com/OCAP2/web/internal/sqm"
	"github.com/OCAP2/web/internal/storage"
	pbv1 "github.com/OCAP2/web/pkg/schemas/protobuf/v1"
	pbv2 "github.com/OCAP2/web/pkg/schemas/protobuf/v2"
	"github.com/go-fuego/fuego"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/proto"
)

const testSampleSQM = `version=54;
class Mission
{
	class Entities
	{
		items=3;
		class Item0
		{
			dataType="Object";
			class PositionInfo
			{
				position[]={1000.5, 42.25, 2000.75};
				angles[]={0, 1.5707963, 0};
			};
			side="Empty";
			type="Land_BagBunker_Tower_F";
		};
		class Item1
		{
			dataType="Object";
			class PositionInfo
			{
				position[]={1010.0, 42.0, 2010.0};
			};
			side="Empty";
			type="Land_HBarrier_Big_F";
		};
		class Item2
		{
			dataType="Object";
			class PositionInfo
			{
				position[]={1020.0, 42.0, 2020.0};
			};
			side="Empty";
			type="B_MRAP_01_F";
		};
	};
};
`

func testStructuresCatalog() *buildings.Catalog {
	cat := buildings.EmptyCatalog()
	cat.Models["a3/structures_f/mil/bagbunker/bagbunker_tower_f.p3d"] = buildings.PublicModel{
		Key:     "a3/structures_f/mil/bagbunker/bagbunker_tower_f.p3d",
		GlbHash: strings.Repeat("a", 64),
		SizeM:   [3]float64{6.4, 9.8, 5.6},
		Pivot:   "model-origin",
	}
	cat.ModelCount = 1
	return cat
}

func setupStructuresMux(t *testing.T) (*fuego.Server, *Handler, *RepoOperation, string, string, string) {
	t.Helper()
	dir := t.TempDir()
	dataDir := filepath.Join(dir, "data")
	require.NoError(t, os.MkdirAll(dataDir, 0o755))
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "markers"), 0o755))
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "ammo"), 0o755))

	repo, err := NewRepoOperation(filepath.Join(dir, "operations.db"))
	require.NoError(t, err)
	t.Cleanup(func() { _ = repo.Close() })

	repoMarker, err := NewRepoMarker(filepath.Join(dir, "markers"))
	require.NoError(t, err)
	repoAmmo, err := NewRepoAmmo(filepath.Join(dir, "ammo"))
	require.NoError(t, err)

	setting := Setting{
		PrefixURL: "/ocap",
		Secret:    "synthetic-secret",
		Data:      dataDir,
		Auth:      Auth{Mode: "password", SessionTTL: time.Hour, SessionSecret: testSessionSecret},
	}
	srv := fuego.NewServer(fuego.WithoutStartupMessages(), fuego.WithoutAutoGroupTags(), fuego.WithSecurity(OpenAPISecuritySchemes))
	hdlr := NewHandler(srv, repo, repoMarker, repoAmmo, setting, WithBuildingsCatalog(testStructuresCatalog()))

	jwt := NewJWTManager(setting.Auth.SessionSecret, setting.Auth.SessionTTL)
	adminToken, err := jwt.Create("admin-user", WithRole("admin"))
	require.NoError(t, err)
	viewerToken, err := jwt.Create("viewer-user", WithRole("viewer"))
	require.NoError(t, err)
	return srv, hdlr, repo, dataDir, adminToken, viewerToken
}

func TestImportOperationStructures_AuthAndV1ProtobufAndJSONGz(t *testing.T) {
	origVer, origCommit := BuildVersion, BuildCommit
	BuildVersion, BuildCommit = "v2.3.0", "deadbeef1234"
	t.Cleanup(func() { BuildVersion, BuildCommit = origVer, origCommit })

	srv, _, repo, dataDir, adminToken, viewerToken := setupStructuresMux(t)

	op := &Operation{
		WorldName: "altis", MissionName: "Test Op", MissionDuration: 60,
		Filename: "op_v1", Date: "2026-06-01",
		StorageFormat: "protobuf", ConversionStatus: ConversionStatusCompleted, SchemaVersion: 1,
	}
	require.NoError(t, repo.Store(t.Context(), op))

	// Create v1 manifest.pb with a pre-existing structure and a non-structure event.
	pbDir := filepath.Join(dataDir, op.Filename)
	require.NoError(t, os.MkdirAll(pbDir, 0o755))
	pbManifest := &pbv1.Manifest{
		Version: 1, WorldName: "altis", MissionName: "Test Op", EndFrame: 59,
		ChunkSize: 300, CaptureDelayMs: 1000, ChunkCount: 1,
		Events: []*pbv1.Event{
			{FrameNum: 0, Type: "missionStructure", Message: `{"id":7,"class":"Old_Wall"}`},
			{FrameNum: 5, Type: "generalEvent", Message: "keep me"},
		},
	}
	rawPB, err := proto.Marshal(pbManifest)
	require.NoError(t, err)
	require.NoError(t, storage.WriteArtifact(filepath.Join(pbDir, "manifest.pb"), rawPB))

	// Also create a .json.gz copy.
	jsonGzPath := filepath.Join(dataDir, op.Filename+".json.gz")
	writeTestGzippedJSON(t, jsonGzPath, map[string]any{
		"worldName":   "altis",
		"missionName": "Test Op",
		"endFrame":    59,
		"events": []any{
			[]any{0, "missionStructure", map[string]any{"id": 7, "class": "Old_Wall"}},
			[]any{5, "generalEvent", "keep me"},
		},
	})

	endpoint := fmt.Sprintf("/ocap/api/v1/operations/%d/structures", op.ID)

	// Anonymous & viewer are rejected.
	for _, tc := range []struct {
		name  string
		token string
	}{
		{"anonymous", ""},
		{"viewer", viewerToken},
	} {
		req := httptest.NewRequest(http.MethodPost, endpoint, strings.NewReader(testSampleSQM))
		if tc.token != "" {
			req.Header.Set("Authorization", "Bearer "+tc.token)
		}
		rec := httptest.NewRecorder()
		srv.Mux.ServeHTTP(rec, req)
		assert.Equal(t, http.StatusUnauthorized, rec.Code, tc.name)
	}

	// Dry run returns counts without modifying files.
	reqDry := httptest.NewRequest(http.MethodPost, endpoint+"?dryRun=true", strings.NewReader(testSampleSQM))
	reqDry.Header.Set("Authorization", "Bearer "+adminToken)
	recDry := httptest.NewRecorder()
	srv.Mux.ServeHTTP(recDry, reqDry)
	require.Equal(t, http.StatusOK, recDry.Code)
	var dryResp ImportStructuresResponse
	require.NoError(t, json.Unmarshal(recDry.Body.Bytes(), &dryResp))
	assert.True(t, dryResp.DryRun)
	assert.Equal(t, 2, dryResp.StructuresAdded)
	assert.Equal(t, 1, dryResp.CatalogMatched)
	assert.Empty(t, dryResp.UpdatedArtifacts)

	// Multipart upload with mode=merge and classModels override.
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	require.NoError(t, mw.WriteField("mode", "merge"))
	require.NoError(t, mw.WriteField("dryRun", "false"))
	require.NoError(t, mw.WriteField("includeAll", "false"))
	require.NoError(t, mw.WriteField("catalogOnly", "false"))
	require.NoError(t, mw.WriteField("classModels", `{"Land_HBarrier_Big_F":"a3/structures_f/walls/hbarrier_big_f.p3d"}`))
	part, err := mw.CreateFormFile("file", "mission.sqm")
	require.NoError(t, err)
	_, err = part.Write([]byte(testSampleSQM))
	require.NoError(t, err)
	require.NoError(t, mw.Close())

	reqMerge := httptest.NewRequest(http.MethodPost, endpoint, &body)
	reqMerge.Header.Set("Authorization", "Bearer "+adminToken)
	reqMerge.Header.Set("Content-Type", mw.FormDataContentType())
	recMerge := httptest.NewRecorder()
	srv.Mux.ServeHTTP(recMerge, reqMerge)
	require.Equal(t, http.StatusOK, recMerge.Code)

	var mergeResp ImportStructuresResponse
	require.NoError(t, json.Unmarshal(recMerge.Body.Bytes(), &mergeResp))
	assert.Equal(t, "merge", mergeResp.Mode)
	assert.Equal(t, 2, mergeResp.StructuresAdded)
	assert.Equal(t, []string{"manifest.pb", "json.gz"}, mergeResp.UpdatedArtifacts)
	assert.Equal(t, "v2.3.0", mergeResp.ServerVersion)
	assert.Equal(t, "deadbeef1234", mergeResp.ServerCommit)

	// Verify manifest.pb kept id=7 + added id=8,9 and stamped server metadata.
	m, err := storage.NewProtobufEngine(dataDir).GetManifest(t.Context(), op.Filename)
	require.NoError(t, err)
	assert.Equal(t, "v2.3.0", m.ServerVersion)
	assert.Equal(t, "deadbeef1234", m.ServerCommit)
	assert.Len(t, m.Events, 4) // old id=7 + generalEvent + 2 merged

	// Verify DB row updated server build metadata.
	dbOp, err := repo.GetByID(t.Context(), strconv.FormatInt(op.ID, 10))
	require.NoError(t, err)
	assert.Equal(t, "v2.3.0", dbOp.ServerVersion)
	assert.Equal(t, "deadbeef1234", dbOp.ServerCommit)

	// Verify mode=replace replaces old structure events while keeping generalEvent.
	reqRep := httptest.NewRequest(http.MethodPost, endpoint+"?mode=replace", strings.NewReader(testSampleSQM))
	reqRep.Header.Set("Authorization", "Bearer "+adminToken)
	recRep := httptest.NewRecorder()
	srv.Mux.ServeHTTP(recRep, reqRep)
	require.Equal(t, http.StatusOK, recRep.Code)

	m2, err := storage.NewProtobufEngine(dataDir).GetManifest(t.Context(), op.Filename)
	require.NoError(t, err)
	assert.Len(t, m2.Events, 3) // generalEvent + 2 replaced

	// Verify json.gz was updated too.
	gzf, err := os.Open(jsonGzPath)
	require.NoError(t, err)
	gr, err := gzip.NewReader(gzf)
	require.NoError(t, err)
	var doc map[string]any
	require.NoError(t, json.NewDecoder(gr).Decode(&doc))
	_ = gr.Close()
	_ = gzf.Close()
	assert.Equal(t, "v2.3.0", doc["serverVersion"])
	assert.Equal(t, "deadbeef1234", doc["serverCommit"])
	assert.Len(t, doc["events"].([]any), 3)
}

func TestImportOperationStructures_V2ProtobufAndPlainJSON(t *testing.T) {
	origVer, origCommit := BuildVersion, BuildCommit
	BuildVersion, BuildCommit = "v2.4.0", "cafebabe"
	t.Cleanup(func() { BuildVersion, BuildCommit = origVer, origCommit })

	srv, _, repo, dataDir, adminToken, _ := setupStructuresMux(t)

	op := &Operation{
		WorldName: "altis", MissionName: "Native V2 Op", MissionDuration: 60,
		Filename: "op_v2", Date: "2026-06-02",
		StorageFormat: "protobuf", ConversionStatus: ConversionStatusCompleted, SchemaVersion: 2,
	}
	require.NoError(t, repo.Store(t.Context(), op))

	pbDir := filepath.Join(dataDir, op.Filename)
	require.NoError(t, os.MkdirAll(pbDir, 0o755))
	pbV2 := &pbv2.Manifest{
		Version: 2, FrameCount: 60, ChunkSize: 300, CaptureDelayMs: 1000, ChunkCount: 1,
		World: &pbv2.WorldMeta{WorldName: "altis"},
		Vehicles: []*pbv2.VehicleDef{
			{Id: 1, ClassName: "B_MRAP_01_F"},
		},
		Events: []*pbv2.Event{
			{FrameNum: 1, Event: &pbv2.Event_General{General: &pbv2.GeneralEvent{Name: "missionStructure", Message: `{"id":3,"class":"Old"}`}}},
			{FrameNum: 2, Event: &pbv2.Event_General{General: &pbv2.GeneralEvent{Name: "generalEvent", Message: "keep"}}},
		},
	}
	rawPB, err := proto.Marshal(pbV2)
	require.NoError(t, err)
	require.NoError(t, storage.WriteArtifact(filepath.Join(pbDir, "manifest.pb"), rawPB))

	// Plain .json file without events array.
	jsonPlain := filepath.Join(dataDir, op.Filename+".json")
	require.NoError(t, os.WriteFile(jsonPlain, []byte(`{"worldName":"altis","missionName":"Native V2 Op","endFrame":59}`), 0o644))

	endpoint := fmt.Sprintf("/ocap/api/v1/operations/%d/structures?includeAll=true", op.ID)
	req := httptest.NewRequest(http.MethodPost, endpoint, strings.NewReader(testSampleSQM))
	req.Header.Set("Authorization", "Bearer "+adminToken)
	rec := httptest.NewRecorder()
	srv.Mux.ServeHTTP(rec, req)
	require.Equal(t, http.StatusOK, rec.Code)

	var resp ImportStructuresResponse
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &resp))
	// B_MRAP_01_F was excluded automatically because it is in pbV2.Vehicles!
	assert.Equal(t, 2, resp.StructuresAdded)
	assert.Equal(t, []string{"manifest.pb", "json"}, resp.UpdatedArtifacts)

	m, err := storage.NewProtobufEngine(dataDir).GetManifest(t.Context(), op.Filename)
	require.NoError(t, err)
	assert.Equal(t, "v2.4.0", m.ServerVersion)
	assert.Equal(t, "cafebabe", m.ServerCommit)
	assert.Len(t, m.Events, 3) // generalEvent + 2 replaced structures
}

func TestImportOperationStructures_ErrorsAndConflicts(t *testing.T) {
	srv, _, repo, dataDir, adminToken, _ := setupStructuresMux(t)

	doReq := func(path string, body []byte, ct string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+adminToken)
		if ct != "" {
			req.Header.Set("Content-Type", ct)
		}
		rec := httptest.NewRecorder()
		srv.Mux.ServeHTTP(rec, req)
		return rec
	}

	// Bad ID, missing ID, empty body, bad mode, binarized SQM.
	assert.Equal(t, http.StatusBadRequest, doReq("/ocap/api/v1/operations/notanint/structures", []byte(testSampleSQM), "").Code)
	assert.Equal(t, http.StatusNotFound, doReq("/ocap/api/v1/operations/99999/structures", []byte(testSampleSQM), "").Code)

	op := &Operation{
		WorldName: "altis", MissionName: "Conflict Op", MissionDuration: 60,
		Filename: "conflict_op", Date: "2026-06-03",
		StorageFormat: "json", ConversionStatus: ConversionStatusCompleted,
	}
	require.NoError(t, repo.Store(t.Context(), op))
	ep := fmt.Sprintf("/ocap/api/v1/operations/%d/structures", op.ID)

	assert.Equal(t, http.StatusBadRequest, doReq(ep, nil, "").Code)
	assert.Equal(t, http.StatusBadRequest, doReq(ep+"?mode=invalid", []byte(testSampleSQM), "").Code)
	assert.Equal(t, http.StatusBadRequest, doReq(ep, []byte("bad"), "multipart/form-data; boundary=xyz").Code)

	// Missing file field in multipart.
	var noFile bytes.Buffer
	mw1 := multipart.NewWriter(&noFile)
	require.NoError(t, mw1.WriteField("mode", "replace"))
	require.NoError(t, mw1.Close())
	assert.Equal(t, http.StatusBadRequest, doReq(ep, noFile.Bytes(), mw1.FormDataContentType()).Code)

	// Invalid classModels JSON in multipart.
	var badMap bytes.Buffer
	mw2 := multipart.NewWriter(&badMap)
	require.NoError(t, mw2.WriteField("classModels", "{not-json"))
	require.NoError(t, mw2.Close())
	assert.Equal(t, http.StatusBadRequest, doReq(ep, badMap.Bytes(), mw2.FormDataContentType()).Code)

	// Missing recording files on disk -> 404.
	assert.Equal(t, http.StatusNotFound, doReq(ep, []byte(testSampleSQM), "").Code)

	// Streaming status -> 409 Conflict.
	require.NoError(t, repo.UpdateConversionStatus(t.Context(), op.ID, ConversionStatusStreaming))
	assert.Equal(t, http.StatusConflict, doReq(ep, []byte(testSampleSQM), "").Code)
	require.NoError(t, repo.UpdateConversionStatus(t.Context(), op.ID, ConversionStatusCompleted))

	// Pending upload swap -> 409 Conflict.
	_, err := repo.db.ExecContext(t.Context(), `INSERT INTO upload_swaps (filename, stage) VALUES (?, ?)`, op.Filename, "stage-1")
	require.NoError(t, err)
	assert.Equal(t, http.StatusConflict, doReq(ep, []byte(testSampleSQM), "").Code)
	_, err = repo.db.ExecContext(t.Context(), `DELETE FROM upload_swaps WHERE filename = ?`, op.Filename)
	require.NoError(t, err)

	// Create JSON copy, then test binarized SQM -> 400.
	jsonPath := filepath.Join(dataDir, op.Filename+".json")
	require.NoError(t, os.WriteFile(jsonPath, []byte(`{"worldName":"altis","missionName":"Conflict Op","endFrame":10,"events":[]}`), 0o644))
	assert.Equal(t, http.StatusBadRequest, doReq(ep, []byte{0, 'r', 'a', 'P', 1, 2}, "").Code)

	// Corrupt JSON copy -> 500.
	require.NoError(t, os.WriteFile(jsonPath, []byte("{corrupt"), 0o644))
	assert.Equal(t, http.StatusInternalServerError, doReq(ep, []byte(testSampleSQM), "").Code)
	_ = os.Remove(jsonPath)

	// Corrupt protobuf manifest -> 500.
	pbDir := filepath.Join(dataDir, op.Filename)
	require.NoError(t, os.MkdirAll(pbDir, 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(pbDir, "manifest.pb"), []byte{0x08, 0x09}, 0o644)) // unsupported version 9
	assert.Equal(t, http.StatusInternalServerError, doReq(ep, []byte(testSampleSQM), "").Code)

	// Invalid storage filename in DB -> 400.
	opBad := &Operation{
		WorldName: "altis", MissionName: "Bad", MissionDuration: 10,
		Filename: "../escape", Date: "2026-06-03",
		StorageFormat: "json", ConversionStatus: ConversionStatusCompleted,
	}
	require.NoError(t, repo.Store(t.Context(), opBad))
	assert.Equal(t, http.StatusBadRequest, doReq(fmt.Sprintf("/ocap/api/v1/operations/%d/structures", opBad.ID), []byte(testSampleSQM), "").Code)
}

func TestStructuresHelpers(t *testing.T) {
	assert.Equal(t, uint32(0), maxStructureIDFromJSON(nil))
	assert.Equal(t, uint32(0), maxStructureIDFromJSON([]byte("{bad")))
	assert.Equal(t, uint32(15), maxStructureIDFromJSON([]byte(`{"structures":[{"id":5},{"id":15}]}`)))

	assert.Error(t, patchProtobufManifestStructures(filepath.Join(t.TempDir(), "missing.pb"), nil, "replace", "", ""))
	assert.Error(t, patchJSONRecordingStructures(filepath.Join(t.TempDir(), "missing.json"), false, nil, "replace", "", ""))

	badGz := filepath.Join(t.TempDir(), "bad.json.gz")
	require.NoError(t, os.WriteFile(badGz, []byte("not-gzip"), 0o644))
	assert.Error(t, patchJSONRecordingStructures(badGz, true, nil, "replace", "", ""))

	// Merge mode on JSON keeps existing events and appends new ones.
	plain := filepath.Join(t.TempDir(), "merge.json")
	require.NoError(t, os.WriteFile(plain, []byte(`{"events":[[0,"missionStructure",{"id":1}]]}`), 0o644))
	require.NoError(t, patchJSONRecordingStructures(plain, false, []sqm.Structure{{ID: 2, Class: "Land_Wall_F"}}, "merge", "v1", "c1"))
	raw, err := os.ReadFile(plain)
	require.NoError(t, err)
	assert.Contains(t, string(raw), `"Land_Wall_F"`)
	assert.Contains(t, string(raw), `"serverCommit":"c1"`)

	// Corrupt v1 and v2 protobuf payloads return unmarshal errors.
	badPB1 := filepath.Join(t.TempDir(), "bad1.pb")
	require.NoError(t, os.WriteFile(badPB1, []byte{0x08, 0x01, 0x12, 0x7f}, 0o644))
	assert.Error(t, patchProtobufManifestStructures(badPB1, nil, "replace", "", ""))

	badPB2 := filepath.Join(t.TempDir(), "bad2.pb")
	require.NoError(t, os.WriteFile(badPB2, []byte{0x08, 0x02, 0x12, 0x7f}, 0o644))
	assert.Error(t, patchProtobufManifestStructures(badPB2, nil, "replace", "", ""))

	// Write atomic fails when target directory does not exist.
	assert.Error(t, writeJSONRecordingAtomic(filepath.Join(t.TempDir(), "nonexistent", "out.json"), false, map[string]any{}))

	// Oversized raw and multipart uploads return 413 Request Entity Too Large.
	srv, _, repo, dataDir, adminToken, _ := setupStructuresMux(t)
	op := &Operation{
		WorldName: "altis", MissionName: "Size Limit Op", MissionDuration: 10,
		Filename: "size_limit", Date: "2026-06-04",
		StorageFormat: "json", ConversionStatus: ConversionStatusCompleted,
	}
	require.NoError(t, repo.Store(t.Context(), op))
	jsonGz := filepath.Join(dataDir, op.Filename+".json.gz")
	require.NoError(t, os.WriteFile(jsonGz, []byte("not-gzip"), 0o644))
	ep := fmt.Sprintf("/ocap/api/v1/operations/%d/structures", op.ID)

	// Corrupt json.gz -> 500.
	reqBadGz := httptest.NewRequest(http.MethodPost, ep, strings.NewReader(testSampleSQM))
	reqBadGz.Header.Set("Authorization", "Bearer "+adminToken)
	recBadGz := httptest.NewRecorder()
	srv.Mux.ServeHTTP(recBadGz, reqBadGz)
	assert.Equal(t, http.StatusInternalServerError, recBadGz.Code)

	// Oversized raw & multipart -> 413.
	origLimit := maxSQMUploadBytes
	maxSQMUploadBytes = 16
	t.Cleanup(func() { maxSQMUploadBytes = origLimit })

	reqBig := httptest.NewRequest(http.MethodPost, ep, strings.NewReader(testSampleSQM))
	reqBig.Header.Set("Authorization", "Bearer "+adminToken)
	recBig := httptest.NewRecorder()
	srv.Mux.ServeHTTP(recBig, reqBig)
	assert.Equal(t, http.StatusRequestEntityTooLarge, recBig.Code)

	var bigMP bytes.Buffer
	mw := multipart.NewWriter(&bigMP)
	part, err := mw.CreateFormFile("file", "mission.sqm")
	require.NoError(t, err)
	_, err = part.Write([]byte(testSampleSQM))
	require.NoError(t, err)
	require.NoError(t, mw.Close())
	reqBigMP := httptest.NewRequest(http.MethodPost, ep, &bigMP)
	reqBigMP.Header.Set("Authorization", "Bearer "+adminToken)
	reqBigMP.Header.Set("Content-Type", mw.FormDataContentType())
	recBigMP := httptest.NewRecorder()
	srv.Mux.ServeHTTP(recBigMP, reqBigMP)
	assert.Equal(t, http.StatusRequestEntityTooLarge, recBigMP.Code)
}
