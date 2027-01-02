package server

import (
	"bytes"
	"compress/gzip"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"testing/iotest"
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
		class Item3
		{
			dataType="Logic";
			class PositionInfo
			{
				position[]={1000.5, 42.0, 2000.75};
			};
			areaSize[]={5, -1, 5};
			type="ModuleHideTerrainObjects_F";
		};
	};
};
`

const testEmptySQM = `version=54;
class Mission
{
	class Entities
	{
		items=0;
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

	// Also create a .json.gz copy with a higher existing structure ID (11) and a recorded vehicle.
	jsonGzPath := filepath.Join(dataDir, op.Filename+".json.gz")
	writeTestGzippedJSON(t, jsonGzPath, map[string]any{
		"worldName":   "altis",
		"missionName": "Test Op",
		"endFrame":    59,
		"entities": []any{
			map[string]any{"id": 1, "type": "vehicle", "className": "B_MRAP_01_F"},
		},
		"events": []any{
			[]any{0, "missionStructure", map[string]any{"id": 11, "class": "Old_Wall"}},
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

	// Multipart upload with mode=merge, includeAll=true (B_MRAP_01_F excluded via v1 JSON entity), and classModels override.
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	require.NoError(t, mw.WriteField("mode", "merge"))
	require.NoError(t, mw.WriteField("dryRun", "false"))
	require.NoError(t, mw.WriteField("includeAll", "true"))
	require.NoError(t, mw.WriteField("catalogOnly", "false"))
	require.NoError(t, mw.WriteField("allowEmpty", "false"))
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
	assert.Equal(t, 2, mergeResp.StructuresAdded) // B_MRAP_01_F excluded via v1 JSON entities
	assert.Equal(t, 1, mergeResp.HideZonesAdded)
	assert.Equal(t, []string{"manifest.pb", "json.gz"}, mergeResp.UpdatedArtifacts)
	assert.Equal(t, "v2.3.0", mergeResp.ServerVersion)
	assert.Equal(t, "deadbeef1234", mergeResp.ServerCommit)

	// Verify manifest.pb kept id=7 + added id=12,13 (past JSON maxID=11) + 1 terrainHideZone and stamped server metadata.
	m, err := storage.NewProtobufEngine(dataDir).GetManifest(t.Context(), op.Filename)
	require.NoError(t, err)
	assert.Equal(t, "v2.3.0", m.ServerVersion)
	assert.Equal(t, "deadbeef1234", m.ServerCommit)
	assert.Len(t, m.Events, 5) // old id=7 + generalEvent + 2 merged + 1 hideZone
	assert.Contains(t, m.Events[2].Message, `"id":12`)

	// Verify DB row updated server build metadata.
	dbOp, err := repo.GetByID(t.Context(), strconv.FormatInt(op.ID, 10))
	require.NoError(t, err)
	assert.Equal(t, "v2.3.0", dbOp.ServerVersion)
	assert.Equal(t, "deadbeef1234", dbOp.ServerCommit)

	// Verify mode=replace replaces old structure/hideZone events while keeping generalEvent.
	reqRep := httptest.NewRequest(http.MethodPost, endpoint+"?mode=replace", strings.NewReader(testSampleSQM))
	reqRep.Header.Set("Authorization", "Bearer "+adminToken)
	recRep := httptest.NewRecorder()
	srv.Mux.ServeHTTP(recRep, reqRep)
	require.Equal(t, http.StatusOK, recRep.Code)

	m2, err := storage.NewProtobufEngine(dataDir).GetManifest(t.Context(), op.Filename)
	require.NoError(t, err)
	assert.Len(t, m2.Events, 4) // generalEvent + 2 replaced + 1 hideZone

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
	assert.Len(t, doc["events"].([]any), 4)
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
	// B_MRAP_01_F was excluded automatically because it is in pbV2.Vehicles.
	assert.Equal(t, 2, resp.StructuresAdded)
	assert.Equal(t, []string{"manifest.pb", "json"}, resp.UpdatedArtifacts)

	m, err := storage.NewProtobufEngine(dataDir).GetManifest(t.Context(), op.Filename)
	require.NoError(t, err)
	assert.Equal(t, "v2.4.0", m.ServerVersion)
	assert.Equal(t, "cafebabe", m.ServerCommit)
	assert.Len(t, m.Events, 4) // generalEvent + 2 replaced structures + 1 hideZone
}

func TestImportOperationStructures_RefusesEmptyReplaceAndPreservesFiles(t *testing.T) {
	srv, _, repo, dataDir, adminToken, _ := setupStructuresMux(t)

	op := &Operation{
		WorldName: "altis", MissionName: "Existing Structures Op", MissionDuration: 60,
		Filename: "op_keep_existing", Date: "2026-06-05",
		StorageFormat: "protobuf", ConversionStatus: ConversionStatusCompleted, SchemaVersion: 1,
	}
	require.NoError(t, repo.Store(t.Context(), op))

	pbDir := filepath.Join(dataDir, op.Filename)
	require.NoError(t, os.MkdirAll(pbDir, 0o755))
	manifestPath := filepath.Join(pbDir, "manifest.pb")
	pbManifest := &pbv1.Manifest{
		Version: 1, WorldName: "altis", MissionName: "Existing Structures Op", EndFrame: 59,
		ChunkSize: 300, CaptureDelayMs: 1000, ChunkCount: 1,
		Events: []*pbv1.Event{
			{FrameNum: 0, Type: "missionStructure", Message: `{"id":1,"class":"Land_BagBunker_Tower_F"}`},
			{FrameNum: 5, Type: "generalEvent", Message: "keep"},
		},
	}
	origPB, err := proto.Marshal(pbManifest)
	require.NoError(t, err)
	require.NoError(t, storage.WriteArtifact(manifestPath, origPB))

	jsonPath := filepath.Join(dataDir, op.Filename+".json")
	origJSON := []byte(`{"worldName":"altis","events":[[0,"missionStructure",{"id":1,"class":"Land_BagBunker_Tower_F"}],[5,"generalEvent","keep"]]}`)
	require.NoError(t, os.WriteFile(jsonPath, origJSON, 0o644))

	endpoint := fmt.Sprintf("/ocap/api/v1/operations/%d/structures", op.ID)

	// Dry run with empty SQM is still allowed (returns 200 with 0 structures).
	reqDry := httptest.NewRequest(http.MethodPost, endpoint+"?dryRun=true", strings.NewReader(testEmptySQM))
	reqDry.Header.Set("Authorization", "Bearer "+adminToken)
	recDry := httptest.NewRecorder()
	srv.Mux.ServeHTTP(recDry, reqDry)
	require.Equal(t, http.StatusOK, recDry.Code)

	// Non-dryRun replace with 0 parsed structures and 0 hide zones is refused and leaves all files untouched.
	reqEmpty := httptest.NewRequest(http.MethodPost, endpoint+"?mode=replace", strings.NewReader(testEmptySQM))
	reqEmpty.Header.Set("Authorization", "Bearer "+adminToken)
	recEmpty := httptest.NewRecorder()
	srv.Mux.ServeHTTP(recEmpty, reqEmpty)
	require.Equal(t, http.StatusBadRequest, recEmpty.Code)
	assert.Contains(t, recEmpty.Body.String(), "allowEmpty=true")

	gotPB, err := os.ReadFile(manifestPath)
	require.NoError(t, err)
	assert.Equal(t, origPB, gotPB, "manifest.pb must remain byte-for-byte unchanged")
	gotJSON, err := os.ReadFile(jsonPath)
	require.NoError(t, err)
	assert.Equal(t, origJSON, gotJSON, "json file must remain byte-for-byte unchanged")

	// Hide-zone-only SQM (including catalogOnly=true with an unmatched object) in replace mode
	// replaces only terrainHideZone events and preserves existing recorded structures.
	zoneOnlySQM := `version=54;
	class Mission {
		class Entities {
			items=2;
			class Item0 {
				dataType="Object";
				class PositionInfo { position[]={1010.0, 42.0, 2010.0}; };
				side="Empty";
				type="Land_HBarrier_Big_F";
			};
			class Item1 {
				dataType="Logic";
				class PositionInfo { position[]={1000.5, 42.0, 2000.75}; };
				areaSize[]={5, -1, 5};
				type="ModuleHideTerrainObjects_F";
			};
		};
	};`
	reqZoneOnly := httptest.NewRequest(http.MethodPost, endpoint+"?mode=replace&catalogOnly=true", strings.NewReader(zoneOnlySQM))
	reqZoneOnly.Header.Set("Authorization", "Bearer "+adminToken)
	recZoneOnly := httptest.NewRecorder()
	srv.Mux.ServeHTTP(recZoneOnly, reqZoneOnly)
	require.Equal(t, http.StatusOK, recZoneOnly.Code)
	var zoneResp ImportStructuresResponse
	require.NoError(t, json.Unmarshal(recZoneOnly.Body.Bytes(), &zoneResp))
	assert.Equal(t, 0, zoneResp.StructuresAdded)
	assert.Equal(t, 1, zoneResp.HideZonesAdded)

	mPreserved, err := storage.NewProtobufEngine(dataDir).GetManifest(t.Context(), op.Filename)
	require.NoError(t, err)
	require.Len(t, mPreserved.Events, 3) // existing missionStructure + generalEvent + 1 terrainHideZone
	assert.Equal(t, "missionStructure", mPreserved.Events[0].Type)
	assert.Equal(t, "generalEvent", mPreserved.Events[1].Type)
	assert.Equal(t, "terrainHideZone", mPreserved.Events[2].Type)

	// Re-uploading the zone-only SQM replaces the old terrainHideZone without duplicating it or dropping structures.
	reqZoneOnly2 := httptest.NewRequest(http.MethodPost, endpoint+"?mode=replace&catalogOnly=true", strings.NewReader(zoneOnlySQM))
	reqZoneOnly2.Header.Set("Authorization", "Bearer "+adminToken)
	recZoneOnly2 := httptest.NewRecorder()
	srv.Mux.ServeHTTP(recZoneOnly2, reqZoneOnly2)
	require.Equal(t, http.StatusOK, recZoneOnly2.Code)
	mPreserved2, err := storage.NewProtobufEngine(dataDir).GetManifest(t.Context(), op.Filename)
	require.NoError(t, err)
	require.Len(t, mPreserved2.Events, 3)

	// With allowEmpty=true, replace explicitly clears existing structures and hide zones while keeping other events.
	reqClear := httptest.NewRequest(http.MethodPost, endpoint+"?mode=replace&allowEmpty=true", strings.NewReader(testEmptySQM))
	reqClear.Header.Set("Authorization", "Bearer "+adminToken)
	recClear := httptest.NewRecorder()
	srv.Mux.ServeHTTP(recClear, reqClear)
	require.Equal(t, http.StatusOK, recClear.Code)

	m, err := storage.NewProtobufEngine(dataDir).GetManifest(t.Context(), op.Filename)
	require.NoError(t, err)
	assert.Len(t, m.Events, 1)
	assert.Equal(t, "generalEvent", m.Events[0].Type)
}

func TestImportOperationStructures_CancellationSlotAndBaselineProtection(t *testing.T) {
	srv, _, repo, dataDir, adminToken, _ := setupStructuresMux(t)

	op := &Operation{
		WorldName: "altis", MissionName: "Cancel Op", MissionDuration: 60,
		Filename: "cancel_op", Date: "2026-06-08",
		StorageFormat: "protobuf", ConversionStatus: ConversionStatusCompleted, SchemaVersion: 1,
	}
	require.NoError(t, repo.Store(t.Context(), op))

	pbDir := filepath.Join(dataDir, op.Filename)
	require.NoError(t, os.MkdirAll(pbDir, 0o755))
	manifestPath := filepath.Join(pbDir, "manifest.pb")
	origPB, err := proto.Marshal(&pbv1.Manifest{
		Version: 1, WorldName: "altis", MissionName: "Cancel Op", EndFrame: 59,
		ChunkSize: 300, CaptureDelayMs: 1000, ChunkCount: 1,
		Events: []*pbv1.Event{{FrameNum: 1, Type: "generalEvent", Message: "keep"}},
	})
	require.NoError(t, err)
	require.NoError(t, storage.WriteArtifact(manifestPath, origPB))
	jsonPath := filepath.Join(dataDir, op.Filename+".json")
	origJSON := []byte(`{"worldName":"altis","events":[[1,"generalEvent","keep"]]}`)
	require.NoError(t, os.WriteFile(jsonPath, origJSON, 0o644))

	// Seed a matching player_index_artifacts baseline for manifest.pb.
	origArt, err := storage.ManifestArtifact(origPB)
	require.NoError(t, err)
	_, err = repo.db.ExecContext(t.Context(),
		`INSERT INTO player_index_artifacts(operation_id, path, disk_path, disk_length, disk_sha256, byte_length, sha256)
		 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		op.ID, origArt.Path, origArt.DiskPath, origArt.DiskLength, origArt.DiskSHA256, origArt.ByteLength, origArt.SHA256)
	require.NoError(t, err)

	ep := fmt.Sprintf("/ocap/api/v1/operations/%d/structures", op.ID)

	// 1. Cancelled context while waiting for structureImportSlots -> 408 and files untouched.
	structureImportSlots <- struct{}{}
	ctxSlot, cancelSlot := context.WithTimeout(t.Context(), 60*time.Millisecond)
	defer cancelSlot()
	reqSlot := httptest.NewRequest(http.MethodPost, ep, strings.NewReader(testSampleSQM)).WithContext(ctxSlot)
	reqSlot.Header.Set("Authorization", "Bearer "+adminToken)
	recSlot := httptest.NewRecorder()
	srv.Mux.ServeHTTP(recSlot, reqSlot)
	<-structureImportSlots
	assert.Equal(t, http.StatusRequestTimeout, recSlot.Code)
	gotPB1, err := os.ReadFile(manifestPath)
	require.NoError(t, err)
	assert.Equal(t, origPB, gotPB1)

	// 2. Cancelled context during staging -> aborts before replacing manifest.pb, files untouched.
	ctxStage, cancelStage := context.WithCancel(t.Context())
	origCreate := createStructureTemp
	createStructureTemp = func(dir, pattern string) (structureTempFile, error) {
		cancelStage()
		return origCreate(dir, pattern)
	}
	reqStage := httptest.NewRequest(http.MethodPost, ep, strings.NewReader(testSampleSQM)).WithContext(ctxStage)
	reqStage.Header.Set("Authorization", "Bearer "+adminToken)
	recStage := httptest.NewRecorder()
	srv.Mux.ServeHTTP(recStage, reqStage)
	createStructureTemp = origCreate
	assert.Equal(t, http.StatusRequestTimeout, recStage.Code)
	gotPB2, err := os.ReadFile(manifestPath)
	require.NoError(t, err)
	assert.Equal(t, origPB, gotPB2, "manifest.pb must remain untouched when cancelled during staging")
	gotJSON2, err := os.ReadFile(jsonPath)
	require.NoError(t, err)
	assert.Equal(t, origJSON, gotJSON2)

	// 3. Cancelled context right after manifest.pb is replaced -> baseline STILL updates via WithoutCancel.
	ctxCommit, cancelCommit := context.WithCancel(t.Context())
	origReplace := replaceStructureArtifact
	replaceStructureArtifact = func(path string, data []byte) error {
		if err := origReplace(path, data); err != nil {
			return err
		}
		cancelCommit()
		return nil
	}
	reqCommit := httptest.NewRequest(http.MethodPost, ep, strings.NewReader(testSampleSQM)).WithContext(ctxCommit)
	reqCommit.Header.Set("Authorization", "Bearer "+adminToken)
	recCommit := httptest.NewRecorder()
	srv.Mux.ServeHTTP(recCommit, reqCommit)
	replaceStructureArtifact = origReplace
	assert.Equal(t, http.StatusOK, recCommit.Code)

	updatedPB, err := os.ReadFile(manifestPath)
	require.NoError(t, err)
	updatedArt, err := storage.ManifestArtifact(updatedPB)
	require.NoError(t, err)
	baseline, err := repo.PlayerIndexArtifacts(t.Context(), op.ID)
	require.NoError(t, err)
	require.Len(t, baseline.Artifacts, 1)
	assert.Equal(t, updatedArt.SHA256, baseline.Artifacts[0].SHA256, "baseline must update even if request context is cancelled after manifest replacement")

	// 4. Even if JSON rename fails after manifest.pb replacement, the manifest baseline is still updated.
	origRename := renameStructureFile
	renameStructureFile = func(string, string) error { return errors.New("rename failed") }
	reqRen := httptest.NewRequest(http.MethodPost, ep+"?mode=merge", strings.NewReader(testSampleSQM))
	reqRen.Header.Set("Authorization", "Bearer "+adminToken)
	recRen := httptest.NewRecorder()
	srv.Mux.ServeHTTP(recRen, reqRen)
	renameStructureFile = origRename
	assert.Equal(t, http.StatusInternalServerError, recRen.Code)

	mergedPB, err := os.ReadFile(manifestPath)
	require.NoError(t, err)
	mergedArt, err := storage.ManifestArtifact(mergedPB)
	require.NoError(t, err)
	baselineAfterRen, err := repo.PlayerIndexArtifacts(t.Context(), op.ID)
	require.NoError(t, err)
	require.Len(t, baselineAfterRen.Artifacts, 1)
	assert.Equal(t, mergedArt.SHA256, baselineAfterRen.Artifacts[0].SHA256, "baseline must align with replaced manifest even when a later JSON rename fails")

	// 5. Deliberately kept baseline (pre-import manifest does not match saved baseline) is NOT overwritten.
	staleHash := bytes.Repeat([]byte{0x42}, 32)
	_, err = repo.db.ExecContext(t.Context(),
		`UPDATE player_index_artifacts SET byte_length = 999999, sha256 = ? WHERE operation_id = ? AND path = 'manifest.pb'`,
		staleHash, op.ID)
	require.NoError(t, err)
	reqStale := httptest.NewRequest(http.MethodPost, ep+"?mode=merge", strings.NewReader(testSampleSQM))
	reqStale.Header.Set("Authorization", "Bearer "+adminToken)
	recStale := httptest.NewRecorder()
	srv.Mux.ServeHTTP(recStale, reqStale)
	assert.Equal(t, http.StatusOK, recStale.Code)
	baselineProtected, err := repo.PlayerIndexArtifacts(t.Context(), op.ID)
	require.NoError(t, err)
	require.Len(t, baselineProtected.Artifacts, 1)
	assert.Equal(t, staleHash, baselineProtected.Artifacts[0].SHA256, "a mismatched saved baseline must not be overwritten")
}

func TestImportOperationStructures_PlainJSONUnderGzAndAtomicFailure(t *testing.T) {
	srv, _, repo, dataDir, adminToken, _ := setupStructuresMux(t)

	// 1. Legacy plain JSON stored under .json.gz succeeds and preserves plain JSON encoding.
	opPlainGz := &Operation{
		WorldName: "altis", MissionName: "Plain Under Gz", MissionDuration: 60,
		Filename: "plain_under_gz", Date: "2026-06-06",
		StorageFormat: "json", ConversionStatus: ConversionStatusCompleted,
	}
	require.NoError(t, repo.Store(t.Context(), opPlainGz))
	plainGzPath := filepath.Join(dataDir, opPlainGz.Filename+".json.gz")
	require.NoError(t, os.WriteFile(plainGzPath, []byte(`{"worldName":"altis","events":[]}`), 0o644))

	ep1 := fmt.Sprintf("/ocap/api/v1/operations/%d/structures", opPlainGz.ID)
	req1 := httptest.NewRequest(http.MethodPost, ep1, strings.NewReader(testSampleSQM))
	req1.Header.Set("Authorization", "Bearer "+adminToken)
	rec1 := httptest.NewRecorder()
	srv.Mux.ServeHTTP(rec1, req1)
	require.Equal(t, http.StatusOK, rec1.Code)

	rawAfter, err := os.ReadFile(plainGzPath)
	require.NoError(t, err)
	var decoded map[string]any
	require.NoError(t, json.Unmarshal(rawAfter, &decoded), "plain JSON under .json.gz must remain valid plain JSON")
	assert.Len(t, decoded["events"].([]any), 3) // 2 structures + 1 hideZone

	// 2. Valid manifest.pb + corrupt .json.gz returns 500 and leaves manifest.pb byte-for-byte unchanged.
	opPartial := &Operation{
		WorldName: "altis", MissionName: "Atomic Failure Op", MissionDuration: 60,
		Filename: "atomic_fail", Date: "2026-06-06",
		StorageFormat: "protobuf", ConversionStatus: ConversionStatusCompleted, SchemaVersion: 1,
	}
	require.NoError(t, repo.Store(t.Context(), opPartial))
	pbDir := filepath.Join(dataDir, opPartial.Filename)
	require.NoError(t, os.MkdirAll(pbDir, 0o755))
	manifestPath := filepath.Join(pbDir, "manifest.pb")
	origPB, err := proto.Marshal(&pbv1.Manifest{
		Version: 1, WorldName: "altis", MissionName: "Atomic Failure Op", EndFrame: 59,
		ChunkSize: 300, CaptureDelayMs: 1000, ChunkCount: 1,
		Events: []*pbv1.Event{{FrameNum: 1, Type: "generalEvent", Message: "original"}},
	})
	require.NoError(t, err)
	require.NoError(t, storage.WriteArtifact(manifestPath, origPB))
	// Corrupt .json.gz with gzip magic bytes followed by invalid payload.
	require.NoError(t, os.WriteFile(filepath.Join(dataDir, opPartial.Filename+".json.gz"), []byte{0x1f, 0x8b, 0x00, 0xff}, 0o644))

	ep2 := fmt.Sprintf("/ocap/api/v1/operations/%d/structures", opPartial.ID)
	req2 := httptest.NewRequest(http.MethodPost, ep2, strings.NewReader(testSampleSQM))
	req2.Header.Set("Authorization", "Bearer "+adminToken)
	rec2 := httptest.NewRecorder()
	srv.Mux.ServeHTTP(rec2, req2)
	require.Equal(t, http.StatusInternalServerError, rec2.Code)

	gotPB, err := os.ReadFile(manifestPath)
	require.NoError(t, err)
	assert.Equal(t, origPB, gotPB, "manifest.pb must not be mutated when json.gz patching fails")

	// Also verify valid .json.gz + corrupt .json cleans up staged .json.gz temp file and leaves .json.gz untouched.
	validGz := filepath.Join(dataDir, opPartial.Filename+".json.gz")
	writeTestGzippedJSON(t, validGz, map[string]any{"worldName": "altis", "events": []any{}})
	origGzBytes, err := os.ReadFile(validGz)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(dataDir, opPartial.Filename+".json"), []byte("null"), 0o644))

	req3 := httptest.NewRequest(http.MethodPost, ep2, strings.NewReader(testSampleSQM))
	req3.Header.Set("Authorization", "Bearer "+adminToken)
	rec3 := httptest.NewRecorder()
	srv.Mux.ServeHTTP(rec3, req3)
	require.Equal(t, http.StatusInternalServerError, rec3.Code)

	gotPB3, err := os.ReadFile(manifestPath)
	require.NoError(t, err)
	assert.Equal(t, origPB, gotPB3)
	gotGz3, err := os.ReadFile(validGz)
	require.NoError(t, err)
	assert.Equal(t, origGzBytes, gotGz3)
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

	// Bad ID, missing ID, empty body, bad mode, invalid multipart.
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

	// Raw body read error -> 400.
	reqErrBody := httptest.NewRequest(http.MethodPost, ep, iotest.ErrReader(errors.New("boom")))
	reqErrBody.Header.Set("Authorization", "Bearer "+adminToken)
	recErrBody := httptest.NewRecorder()
	srv.Mux.ServeHTTP(recErrBody, reqErrBody)
	assert.Equal(t, http.StatusBadRequest, recErrBody.Code)

	// Multipart file read error -> 400.
	var validMP bytes.Buffer
	mwErr := multipart.NewWriter(&validMP)
	partErr, err := mwErr.CreateFormFile("file", "mission.sqm")
	require.NoError(t, err)
	_, err = partErr.Write([]byte(testSampleSQM))
	require.NoError(t, err)
	require.NoError(t, mwErr.Close())
	origReadAll := readAllStructure
	readAllStructure = func(io.Reader) ([]byte, error) { return nil, errors.New("read failed") }
	assert.Equal(t, http.StatusBadRequest, doReq(ep, validMP.Bytes(), mwErr.FormDataContentType()).Code)
	readAllStructure = origReadAll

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
	_, err = repo.db.ExecContext(t.Context(), `INSERT INTO upload_swaps (filename, stage) VALUES (?, ?)`, op.Filename, "stage-1")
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
	manifestPath := filepath.Join(pbDir, "manifest.pb")
	require.NoError(t, os.WriteFile(manifestPath, []byte{0x08, 0x09}, 0o644)) // unsupported version 9
	assert.Equal(t, http.StatusInternalServerError, doReq(ep, []byte(testSampleSQM), "").Code)

	// ReplaceArtifact and rename failure paths during commit phase -> 500 + cleanup.
	validPB, err := proto.Marshal(&pbv1.Manifest{Version: 1, WorldName: "altis", EndFrame: 10})
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(manifestPath, validPB, 0o644))
	require.NoError(t, os.WriteFile(jsonPath, []byte(`{"worldName":"altis","events":[]}`), 0o644))

	origReplace := replaceStructureArtifact
	replaceStructureArtifact = func(string, []byte) error { return errors.New("replace failed") }
	assert.Equal(t, http.StatusInternalServerError, doReq(ep, []byte(testSampleSQM), "").Code)
	replaceStructureArtifact = origReplace

	origRename := renameStructureFile
	renameStructureFile = func(string, string) error { return errors.New("rename failed") }
	assert.Equal(t, http.StatusInternalServerError, doReq(ep, []byte(testSampleSQM), "").Code)
	renameStructureFile = origRename

	// Invalid storage filename in DB -> 400.
	opBad := &Operation{
		WorldName: "altis", MissionName: "Bad", MissionDuration: 10,
		Filename: "../escape", Date: "2026-06-03",
		StorageFormat: "json", ConversionStatus: ConversionStatusCompleted,
	}
	require.NoError(t, repo.Store(t.Context(), opBad))
	assert.Equal(t, http.StatusBadRequest, doReq(fmt.Sprintf("/ocap/api/v1/operations/%d/structures", opBad.ID), []byte(testSampleSQM), "").Code)
}

func TestImportOperationStructures_LockRacesAndDBErrors(t *testing.T) {
	// 1. Filename changed while waiting for publication lock -> 409 Conflict.
	t.Run("filename changed while waiting", func(t *testing.T) {
		srv, _, repo, _, adminToken, _ := setupStructuresMux(t)
		op := &Operation{
			WorldName: "altis", MissionName: "Race Rename", MissionDuration: 10,
			Filename: "race_rename", Date: "2026-06-07",
			StorageFormat: "json", ConversionStatus: ConversionStatusCompleted,
		}
		require.NoError(t, repo.Store(t.Context(), op))

		release := repo.holdPublication(op.Filename)
		done := make(chan int, 1)
		go func() {
			req := httptest.NewRequest(http.MethodPost, fmt.Sprintf("/ocap/api/v1/operations/%d/structures", op.ID), strings.NewReader(testSampleSQM))
			req.Header.Set("Authorization", "Bearer "+adminToken)
			rec := httptest.NewRecorder()
			srv.Mux.ServeHTTP(rec, req)
			done <- rec.Code
		}()
		time.Sleep(25 * time.Millisecond)
		_, err := repo.db.ExecContext(t.Context(), `UPDATE operations SET filename = ? WHERE id = ?`, "other_name", op.ID)
		require.NoError(t, err)
		release()
		assert.Equal(t, http.StatusConflict, <-done)
	})

	// 2. Operation deleted while waiting for publication lock -> 404 Not Found.
	t.Run("deleted while waiting", func(t *testing.T) {
		srv, _, repo, _, adminToken, _ := setupStructuresMux(t)
		op := &Operation{
			WorldName: "altis", MissionName: "Race Delete", MissionDuration: 10,
			Filename: "race_delete", Date: "2026-06-07",
			StorageFormat: "json", ConversionStatus: ConversionStatusCompleted,
		}
		require.NoError(t, repo.Store(t.Context(), op))

		release := repo.holdPublication(op.Filename)
		done := make(chan int, 1)
		go func() {
			req := httptest.NewRequest(http.MethodPost, fmt.Sprintf("/ocap/api/v1/operations/%d/structures", op.ID), strings.NewReader(testSampleSQM))
			req.Header.Set("Authorization", "Bearer "+adminToken)
			rec := httptest.NewRecorder()
			srv.Mux.ServeHTTP(rec, req)
			done <- rec.Code
		}()
		time.Sleep(25 * time.Millisecond)
		_, err := repo.db.ExecContext(t.Context(), `DELETE FROM operations WHERE id = ?`, op.ID)
		require.NoError(t, err)
		release()
		assert.Equal(t, http.StatusNotFound, <-done)
	})

	// 3. DB error on second GetByID after lock acquired -> 500.
	t.Run("second GetByID DB error", func(t *testing.T) {
		srv, _, repo, _, adminToken, _ := setupStructuresMux(t)
		op := &Operation{
			WorldName: "altis", MissionName: "Race DB Err", MissionDuration: 10,
			Filename: "race_db_err", Date: "2026-06-07",
			StorageFormat: "json", ConversionStatus: ConversionStatusCompleted,
		}
		require.NoError(t, repo.Store(t.Context(), op))

		release := repo.holdPublication(op.Filename)
		done := make(chan int, 1)
		go func() {
			req := httptest.NewRequest(http.MethodPost, fmt.Sprintf("/ocap/api/v1/operations/%d/structures", op.ID), strings.NewReader(testSampleSQM))
			req.Header.Set("Authorization", "Bearer "+adminToken)
			rec := httptest.NewRecorder()
			srv.Mux.ServeHTTP(rec, req)
			done <- rec.Code
		}()
		time.Sleep(25 * time.Millisecond)
		_, err := repo.db.ExecContext(t.Context(), `DROP TABLE operations`)
		require.NoError(t, err)
		release()
		assert.Equal(t, http.StatusInternalServerError, <-done)
	})

	// 4. uploadSwapPending DB error -> 500.
	t.Run("uploadSwapPending DB error", func(t *testing.T) {
		srv, _, repo, _, adminToken, _ := setupStructuresMux(t)
		op := &Operation{
			WorldName: "altis", MissionName: "Swap Err", MissionDuration: 10,
			Filename: "swap_err", Date: "2026-06-07",
			StorageFormat: "json", ConversionStatus: ConversionStatusCompleted,
		}
		require.NoError(t, repo.Store(t.Context(), op))
		_, err := repo.db.ExecContext(t.Context(), `DROP TABLE upload_swaps`)
		require.NoError(t, err)

		req := httptest.NewRequest(http.MethodPost, fmt.Sprintf("/ocap/api/v1/operations/%d/structures", op.ID), strings.NewReader(testSampleSQM))
		req.Header.Set("Authorization", "Bearer "+adminToken)
		rec := httptest.NewRecorder()
		srv.Mux.ServeHTTP(rec, req)
		assert.Equal(t, http.StatusInternalServerError, rec.Code)
	})

	// 5. Initial GetByID DB error -> 500.
	t.Run("initial GetByID DB error", func(t *testing.T) {
		srv, _, repo, _, adminToken, _ := setupStructuresMux(t)
		_, err := repo.db.ExecContext(t.Context(), `DROP TABLE operations`)
		require.NoError(t, err)

		req := httptest.NewRequest(http.MethodPost, "/ocap/api/v1/operations/1/structures", strings.NewReader(testSampleSQM))
		req.Header.Set("Authorization", "Bearer "+adminToken)
		rec := httptest.NewRecorder()
		srv.Mux.ServeHTTP(rec, req)
		assert.Equal(t, http.StatusInternalServerError, rec.Code)
	})

	// 6. RecordStructureImport error paths -> 500 + repo unit tests.
	t.Run("RecordStructureImport errors", func(t *testing.T) {
		srv, _, repo, dataDir, adminToken, _ := setupStructuresMux(t)
		op := &Operation{
			WorldName: "altis", MissionName: "Meta Err", MissionDuration: 10,
			Filename: "meta_err", Date: "2026-06-07",
			StorageFormat: "json", ConversionStatus: ConversionStatusCompleted,
		}
		require.NoError(t, repo.Store(t.Context(), op))
		require.NoError(t, os.WriteFile(filepath.Join(dataDir, op.Filename+".json"), []byte(`{"worldName":"altis","events":[]}`), 0o644))
		_, err := repo.db.ExecContext(t.Context(), `CREATE TRIGGER reject_server_version BEFORE UPDATE OF server_version ON operations BEGIN SELECT RAISE(ABORT, 'blocked'); END`)
		require.NoError(t, err)

		req := httptest.NewRequest(http.MethodPost, fmt.Sprintf("/ocap/api/v1/operations/%d/structures", op.ID), strings.NewReader(testSampleSQM))
		req.Header.Set("Authorization", "Bearer "+adminToken)
		rec := httptest.NewRecorder()
		srv.Mux.ServeHTTP(rec, req)
		assert.Equal(t, http.StatusInternalServerError, rec.Code)

		// Direct RecordStructureImport error branches: dbBegin error & player_index_artifacts error.
		origBegin := dbBegin
		dbBegin = func(*sql.DB) (*sql.Tx, error) { return nil, errors.New("begin failed") }
		assert.Error(t, repo.RecordStructureImport(t.Context(), op.ID, "v1", "c1", nil, nil))
		dbBegin = origBegin

		_, err = repo.db.ExecContext(t.Context(), `DROP TRIGGER reject_server_version`)
		require.NoError(t, err)
		_, err = repo.db.ExecContext(t.Context(), `DROP TABLE player_index_artifacts`)
		require.NoError(t, err)
		art := &storage.PlayerIndexArtifact{Path: "manifest.pb", DiskPath: "manifest.pb"}
		assert.Error(t, repo.RecordStructureImport(t.Context(), op.ID, "v1", "c1", art, art))
	})
}

type failingTempFile struct {
	name     string
	writeErr error
	closeErr error
}

func (f *failingTempFile) Write([]byte) (int, error) { return 0, f.writeErr }
func (f *failingTempFile) Close() error              { return f.closeErr }
func (f *failingTempFile) Name() string              { return f.name }

func TestStructuresHelpers(t *testing.T) {
	assert.Equal(t, uint32(0), maxStructureIDFromJSON(nil))
	assert.Equal(t, uint32(0), maxStructureIDFromJSON([]byte("{bad")))
	assert.Equal(t, uint32(15), maxStructureIDFromJSON([]byte(`{"structures":[{"id":5},{"id":15}]}`)))

	_, _, _, err := prepareProtobufManifestStructures(filepath.Join(t.TempDir(), "missing.pb"), nil, nil, structureReplacePolicy{replaceStructures: true}, "", "")
	assert.Error(t, err)
	_, err = stageJSONRecordingStructures(filepath.Join(t.TempDir(), "missing.json"), nil, nil, structureReplacePolicy{replaceStructures: true}, "", "")
	assert.Error(t, err)

	// Invalid gzip stream with gzip magic bytes returns error.
	badGz := filepath.Join(t.TempDir(), "bad.json.gz")
	require.NoError(t, os.WriteFile(badGz, []byte{0x1f, 0x8b, 0x08, 0xff}, 0o644))
	_, err = stageJSONRecordingStructures(badGz, nil, nil, structureReplacePolicy{replaceStructures: true}, "", "")
	assert.Error(t, err)

	// Merge mode on JSON keeps existing events and appends new ones.
	plain := filepath.Join(t.TempDir(), "merge.json")
	require.NoError(t, os.WriteFile(plain, []byte(`{"events":[[0,"missionStructure",{"id":1}]]}`), 0o644))
	tmpPath, err := stageJSONRecordingStructures(plain, []sqm.Structure{{ID: 2, Class: "Land_Wall_F"}}, nil, structureReplacePolicy{}, "v1", "c1")
	require.NoError(t, err)
	require.NoError(t, os.Rename(tmpPath, plain))
	raw, err := os.ReadFile(plain)
	require.NoError(t, err)
	assert.Contains(t, string(raw), `"Land_Wall_F"`)
	assert.Contains(t, string(raw), `"serverCommit":"c1"`)

	// Corrupt v1 and v2 protobuf payloads return unmarshal errors.
	badPB1 := filepath.Join(t.TempDir(), "bad1.pb")
	require.NoError(t, os.WriteFile(badPB1, []byte{0x08, 0x01, 0x12, 0x7f}, 0o644))
	_, _, _, err = prepareProtobufManifestStructures(badPB1, nil, nil, structureReplacePolicy{replaceStructures: true}, "", "")
	assert.Error(t, err)

	badPB2 := filepath.Join(t.TempDir(), "bad2.pb")
	require.NoError(t, os.WriteFile(badPB2, []byte{0x08, 0x02, 0x12, 0x7f}, 0o644))
	_, _, _, err = prepareProtobufManifestStructures(badPB2, nil, nil, structureReplacePolicy{replaceStructures: true}, "", "")
	assert.Error(t, err)

	// Write temp fails when target directory does not exist.
	_, err = writeJSONRecordingTemp(filepath.Join(t.TempDir(), "nonexistent", "out.json"), false, map[string]any{})
	assert.Error(t, err)

	// Write temp fails cleanly on encode/close error and chmod error.
	origCreate := createStructureTemp
	createStructureTemp = func(dir, _ string) (structureTempFile, error) {
		return &failingTempFile{name: filepath.Join(dir, "tmp-write-err"), writeErr: errors.New("disk full")}, nil
	}
	_, err = writeJSONRecordingTemp(filepath.Join(t.TempDir(), "out.json.gz"), true, map[string]any{"ok": true})
	assert.Error(t, err)
	_, err = writeJSONRecordingTemp(filepath.Join(t.TempDir(), "out.json"), false, map[string]any{"ok": true})
	assert.Error(t, err)
	createStructureTemp = origCreate

	origChmod := chmodStructureFile
	chmodStructureFile = func(string, os.FileMode) error { return errors.New("chmod failed") }
	_, err = writeJSONRecordingTemp(filepath.Join(t.TempDir(), "out.json"), false, map[string]any{"ok": true})
	assert.Error(t, err)
	chmodStructureFile = origChmod

	// Oversized raw and multipart uploads return 413 Request Entity Too Large.
	srv, _, repo, dataDir, adminToken, _ := setupStructuresMux(t)
	op := &Operation{
		WorldName: "altis", MissionName: "Size Limit Op", MissionDuration: 10,
		Filename: "size_limit", Date: "2026-06-04",
		StorageFormat: "json", ConversionStatus: ConversionStatusCompleted,
	}
	require.NoError(t, repo.Store(t.Context(), op))
	jsonGz := filepath.Join(dataDir, op.Filename+".json.gz")
	require.NoError(t, os.WriteFile(jsonGz, []byte("{corrupt"), 0o644))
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
