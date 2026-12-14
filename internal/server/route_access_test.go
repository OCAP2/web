package server

import (
	"compress/gzip"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"github.com/OCAP2/extension/v5/pkg/core"
	"github.com/OCAP2/web/internal/ingestion"
	"github.com/OCAP2/web/internal/storage"
	pbv1 "github.com/OCAP2/web/pkg/schemas/protobuf/v1"
	"github.com/go-fuego/fuego"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/proto"
)

func TestRecordingRouteAccess(t *testing.T) {
	dir := t.TempDir()
	dataDir := filepath.Join(dir, "data")
	require.NoError(t, os.MkdirAll(dataDir, 0o755))

	repo, err := NewRepoOperation(filepath.Join(dir, "operations.db"))
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, repo.db.Close()) })

	op := &Operation{
		WorldName: "altis", MissionName: "Synthetic recording", Filename: "synthetic",
		Date: "2026-01-01", Tag: "coop",
	}
	require.NoError(t, repo.Store(t.Context(), op))
	recordingPath := filepath.Join(dataDir, "synthetic.json.gz")
	writeTestGzippedJSON(t, recordingPath, map[string]string{"missionName": "Synthetic recording"})

	require.NoError(t, os.MkdirAll(filepath.Join(dir, "markers"), 0o755))
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "ammo"), 0o755))
	repoMarker, err := NewRepoMarker(filepath.Join(dir, "markers"))
	require.NoError(t, err)
	repoAmmo, err := NewRepoAmmo(filepath.Join(dir, "ammo"))
	require.NoError(t, err)

	setting := Setting{
		PrefixURL: "/ocap", Secret: "synthetic-test-secret", Data: dataDir,
		Auth: Auth{Mode: "password", SessionTTL: time.Hour, SessionSecret: testSessionSecret},
		API:  APIConfig{ViewerKeys: []string{testViewerKey}},
	}
	server := fuego.NewServer(fuego.WithoutStartupMessages(), fuego.WithoutAutoGroupTags(), fuego.WithSecurity(OpenAPISecuritySchemes))
	NewHandler(server, repo, repoMarker, repoAmmo, setting)

	jwt := NewJWTManager(setting.Auth.SessionSecret, setting.Auth.SessionTTL)
	viewerToken, err := jwt.Create("synthetic-viewer", WithRole("viewer"))
	require.NoError(t, err)
	dataRoute := "/ocap/data/synthetic.json.gz"
	operationID := strconv.FormatInt(op.ID, 10)
	for _, tc := range []struct {
		name, method, path, token string
		status                    int
	}{
		{"anonymous cannot read", http.MethodGet, dataRoute, "", http.StatusUnauthorized},
		{"viewer can read", http.MethodGet, dataRoute, viewerToken, http.StatusOK},
		{"viewer cannot delete", http.MethodDelete, "/ocap/api/v1/operations/" + operationID, viewerToken, http.StatusUnauthorized},
	} {
		t.Run(tc.name, func(t *testing.T) {
			request := httptest.NewRequest(tc.method, tc.path, nil)
			if tc.token != "" {
				request.Header.Set("Authorization", "Bearer "+tc.token)
			}
			response := httptest.NewRecorder()
			server.Mux.ServeHTTP(response, request)
			assert.Equal(t, tc.status, response.Code)
			if tc.status == http.StatusOK {
				assert.Equal(t, "private, no-store", response.Header().Get("Cache-Control"))
				recording, err := os.ReadFile(recordingPath)
				require.NoError(t, err)
				assert.Equal(t, recording, response.Body.Bytes())
			}
		})
	}

	// A shared cache must not keep a private replay, whichever header carried
	// the credential: the JSON, protobuf manifest, chunk and sidecar paths.
	writeProtectedProtobuf(t, filepath.Join(dataDir, "synthetic"))
	for _, path := range []string{dataRoute, "/ocap/data/synthetic/manifest.pb", "/ocap/data/synthetic/chunks/0000.pb"} {
		for _, header := range [][2]string{
			{"X-API-Key", testViewerKey},
			{"Authorization", "Bearer " + testViewerKey},
			{"Authorization", "Bearer " + viewerToken},
		} {
			for _, encoding := range []string{"", "gzip"} {
				request := httptest.NewRequest(http.MethodGet, path, nil)
				request.Header.Set(header[0], header[1])
				request.Header.Set("Accept-Encoding", encoding)
				response := httptest.NewRecorder()
				server.Mux.ServeHTTP(response, request)
				require.Equal(t, http.StatusOK, response.Code, "%s %s", path, header[0])
				assert.Equal(t, "private, no-store", response.Header().Get("Cache-Control"), "%s %s", path, header[0])
			}
		}
	}

	_, err = repo.GetByID(t.Context(), operationID)
	assert.NoError(t, err, "viewer request must preserve the recording row")
	assert.FileExists(t, recordingPath, "viewer request must preserve the recording file")

	t.Run("native v2 download uses the same viewer route", func(t *testing.T) {
		native := &Operation{
			WorldName: "altis", MissionName: "Native mission", Filename: "native",
			Date: "2026-01-02", StorageFormat: "protobuf", SchemaVersion: uint32(storage.SchemaVersionV2),
			ConversionStatus: ConversionStatusCompleted,
		}
		require.NoError(t, repo.Store(t.Context(), native))
		nativeDir := filepath.Join(dataDir, native.Filename)
		flusher, err := ingestion.NewChunkFlusher(nativeDir, 300)
		require.NoError(t, err)
		session := ingestion.NewSession()
		session.SetMission(&core.Mission{MissionName: native.MissionName, CaptureDelay: 1}, &core.World{WorldName: native.WorldName})
		session.SetChunkFlusher(flusher)
		session.HandleAddSoldier(core.Soldier{ID: 1, UnitName: "Synthetic player", IsPlayer: true})
		session.HandleSoldierState(core.SoldierState{SoldierID: 1, UnitName: "Synthetic player", IsPlayer: true})
		session.SetManifestJSON(false) // stored as with streaming.protobufOnly: no v1 copy
		require.NoError(t, session.Finalize(nativeDir))

		path := "/ocap/data/native.json.gz"
		fakeNetwork := httptest.NewTestServer(t, server.Mux)
		client := fakeNetwork.Client()
		request := func(method string, token string) *httptest.ResponseRecorder {
			req := httptest.NewRequest(method, path, nil)
			if token != "" {
				req.Header.Set("Authorization", "Bearer "+token)
			}
			rec := httptest.NewRecorder()
			server.Mux.ServeHTTP(rec, req)
			return rec
		}
		require.Equal(t, http.StatusUnauthorized, request(http.MethodGet, "").Code)
		head := request(http.MethodHead, viewerToken)
		require.Equal(t, http.StatusOK, head.Code)
		require.Empty(t, head.Body.Bytes())
		req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, fakeNetwork.URL+path, nil)
		require.NoError(t, err)
		req.Header.Set("Authorization", "Bearer "+viewerToken)
		req.Header.Set("Accept-Encoding", "gzip")
		response, err := client.Do(req)
		require.NoError(t, err)
		defer response.Body.Close()
		require.Equal(t, http.StatusOK, response.StatusCode)
		require.Equal(t, "private, no-store", response.Header.Get("Cache-Control"), "the converted download is private too")
		require.Equal(t, "gzip", response.Header.Get("Content-Encoding"))
		gz, err := gzip.NewReader(response.Body)
		require.NoError(t, err)
		defer gz.Close()
		var legacy struct {
			MissionName string `json:"missionName"`
			Entities    []struct {
				ID   int    `json:"id"`
				Name string `json:"name"`
			} `json:"entities"`
		}
		require.NoError(t, json.NewDecoder(gz).Decode(&legacy))
		require.Equal(t, native.MissionName, legacy.MissionName)
		require.Len(t, legacy.Entities, 2)
		require.Equal(t, 1, legacy.Entities[1].ID)
		require.Equal(t, "Synthetic player", legacy.Entities[1].Name)
		require.NoFileExists(t, filepath.Join(dataDir, "native.json.gz"))
		require.NoFileExists(t, filepath.Join(nativeDir, "manifest.json"))
		require.NoError(t, os.Remove(filepath.Join(nativeDir, "chunks", "0000.pb")))
		require.Equal(t, http.StatusInternalServerError, request(http.MethodGet, viewerToken).Code)
		require.NoError(t, os.WriteFile(filepath.Join(nativeDir, "manifest.pb"), []byte{0xff}, 0o644))
		require.Equal(t, http.StatusInternalServerError, request(http.MethodGet, viewerToken).Code)
		require.NoError(t, os.Remove(filepath.Join(nativeDir, "manifest.pb")))
		require.Equal(t, http.StatusNotFound, request(http.MethodGet, viewerToken).Code)
		require.NoError(t, repo.UpdateConversionStatus(t.Context(), native.ID, ConversionStatusStreaming))
		require.Equal(t, http.StatusNotFound, request(http.MethodGet, viewerToken).Code)
	})
}

// writeProtectedProtobuf stores a synthetic converted recording beside the
// JSON one, so the protobuf paths are served too.
func writeProtectedProtobuf(t *testing.T, dir string) {
	t.Helper()
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "chunks"), 0o755))
	manifest, err := proto.Marshal(&pbv1.Manifest{Version: 1, WorldName: "altis", ChunkCount: 1})
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(dir, "manifest.pb"), manifest, 0o644))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "chunks", "0000.pb"), []byte("synthetic chunk"), 0o644))
}
