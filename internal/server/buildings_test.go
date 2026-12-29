package server

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/OCAP2/web/internal/buildings"
	"github.com/go-fuego/fuego"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func setupBuildingsTestServer(t *testing.T, authMode string, cat *buildings.Catalog) (*fuego.Server, Setting) {
	t.Helper()
	dir := t.TempDir()
	dataDir := filepath.Join(dir, "data")
	require.NoError(t, os.MkdirAll(dataDir, 0o755))
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "markers"), 0o755))
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "ammo"), 0o755))

	repo, err := NewRepoOperation(filepath.Join(dir, "operations.db"))
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, repo.db.Close()) })
	repoMarker, err := NewRepoMarker(filepath.Join(dir, "markers"))
	require.NoError(t, err)
	repoAmmo, err := NewRepoAmmo(filepath.Join(dir, "ammo"))
	require.NoError(t, err)

	setting := Setting{
		PrefixURL: "/ocap",
		Secret:    "synthetic-test-secret",
		Data:      dataDir,
		Auth: Auth{
			Mode:          authMode,
			SessionTTL:    time.Hour,
			SessionSecret: testSessionSecret,
		},
		API: APIConfig{ViewerKeys: []string{testViewerKey}},
	}
	srv := fuego.NewServer(
		fuego.WithoutStartupMessages(),
		fuego.WithoutAutoGroupTags(),
		fuego.WithSecurity(OpenAPISecuritySchemes),
	)
	var opts []HandlerOption
	if cat != nil {
		opts = append(opts, WithBuildingsCatalog(cat))
	}
	NewHandler(srv, repo, repoMarker, repoAmmo, setting, opts...)
	return srv, setting
}

func writeSyntheticBuildingPack(t *testing.T, dir string) (string, []byte) {
	t.Helper()
	glb := make([]byte, 24)
	copy(glb[0:4], "glTF")
	glb[4] = 2
	glb[8] = 24
	glb[20] = 42
	sum := sha256.Sum256(glb)
	hash := hex.EncodeToString(sum[:])

	packDir := filepath.Join(dir, "synthetic-pack")
	assetsDir := filepath.Join(packDir, "assets")
	require.NoError(t, os.MkdirAll(assetsDir, 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(assetsDir, hash+".glb"), glb, 0o644))

	catJSON := map[string]any{
		"schemaVersion": 1,
		"pack":          "synthetic-pack",
		"models": []map[string]any{
			{
				"key":       "a3/structures_f/house_test.p3d",
				"glbHash":   hash,
				"triangles": 42,
				"sizeM":     []float64{10, 8, 6},
				"pivot":     "model-origin",
			},
		},
	}
	raw, err := json.Marshal(catJSON)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(packDir, "catalog.json"), raw, 0o644))
	return hash, glb
}

func TestLoadBuildingsCatalog(t *testing.T) {
	// Missing dir falls back cleanly to empty catalog.
	emptyCat := loadBuildingsCatalog(BuildingsConfig{Dir: filepath.Join(t.TempDir(), "missing")})
	require.NotNil(t, emptyCat)
	assert.Equal(t, 0, emptyCat.ModelCount)

	// Valid dir with a pack loads models.
	root := t.TempDir()
	hash, _ := writeSyntheticBuildingPack(t, root)
	loaded := loadBuildingsCatalog(BuildingsConfig{Dir: root})
	require.NotNil(t, loaded)
	assert.Equal(t, 1, loaded.PackCount)
	assert.Equal(t, 1, loaded.ModelCount)
	_, ok := loaded.AssetPath(hash)
	assert.True(t, ok)

	// Non-directory path triggers error path and falls back to empty catalog.
	notADir := filepath.Join(t.TempDir(), "file.txt")
	require.NoError(t, os.WriteFile(notADir, []byte("x"), 0o644))
	fallback := loadBuildingsCatalog(BuildingsConfig{Dir: notADir})
	require.NotNil(t, fallback)
	assert.Equal(t, 0, fallback.ModelCount)
}

func TestBuildingsRoutes_PublicMode(t *testing.T) {
	root := t.TempDir()
	hash, glb := writeSyntheticBuildingPack(t, root)
	cat, err := buildings.LoadDir(root)
	require.NoError(t, err)

	srv, _ := setupBuildingsTestServer(t, "public", cat)

	// Catalog endpoint
	req := httptest.NewRequest(http.MethodGet, "/ocap/api/v1/buildings/catalog", nil)
	rec := httptest.NewRecorder()
	srv.Mux.ServeHTTP(rec, req)
	require.Equal(t, http.StatusOK, rec.Code)
	assert.Equal(t, "public, max-age=300", rec.Header().Get("Cache-Control"))
	assert.NotEmpty(t, rec.Header().Get("ETag"))

	var body struct {
		SchemaVersion int `json:"schemaVersion"`
		ModelCount    int `json:"modelCount"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	assert.Equal(t, 1, body.SchemaVersion)
	assert.Equal(t, 1, body.ModelCount)

	// Asset endpoint with .glb suffix
	assetReq := httptest.NewRequest(http.MethodGet, "/ocap/api/v1/buildings/assets/"+hash+".glb", nil)
	assetRec := httptest.NewRecorder()
	srv.Mux.ServeHTTP(assetRec, assetReq)
	require.Equal(t, http.StatusOK, assetRec.Code)
	assert.Equal(t, "model/gltf-binary", assetRec.Header().Get("Content-Type"))
	assert.Equal(t, "public, max-age=604800, immutable", assetRec.Header().Get("Cache-Control"))
	assert.Equal(t, glb, assetRec.Body.Bytes())

	// Unknown / invalid hash returns 404
	missReq := httptest.NewRequest(http.MethodGet, "/ocap/api/v1/buildings/assets/not-a-valid-hash.glb", nil)
	missRec := httptest.NewRecorder()
	srv.Mux.ServeHTTP(missRec, missReq)
	assert.Equal(t, http.StatusNotFound, missRec.Code)
}

func TestBuildingsRoutes_AuthenticatedModePreservesPrivateNoStore(t *testing.T) {
	root := t.TempDir()
	hash, glb := writeSyntheticBuildingPack(t, root)
	cat, err := buildings.LoadDir(root)
	require.NoError(t, err)

	srv, setting := setupBuildingsTestServer(t, "password", cat)
	jwt := NewJWTManager(setting.Auth.SessionSecret, setting.Auth.SessionTTL)
	viewerToken, err := jwt.Create("synthetic-viewer", WithRole("viewer"))
	require.NoError(t, err)

	catalogPath := "/ocap/api/v1/buildings/catalog"
	assetPath := "/ocap/api/v1/buildings/assets/" + hash + ".glb"

	// Anonymous requests are rejected with 401 and private, no-store.
	for _, p := range []string{catalogPath, assetPath} {
		req := httptest.NewRequest(http.MethodGet, p, nil)
		rec := httptest.NewRecorder()
		srv.Mux.ServeHTTP(rec, req)
		assert.Equal(t, http.StatusUnauthorized, rec.Code, p)
		assert.Equal(t, "private, no-store", rec.Header().Get("Cache-Control"), p)
	}

	// Authenticated requests via JWT or API key succeed and NEVER emit Cache-Control: public.
	authHeaders := [][2]string{
		{"Authorization", "Bearer " + viewerToken},
		{"Authorization", "Bearer " + testViewerKey},
		{"X-API-Key", testViewerKey},
	}
	for _, hdr := range authHeaders {
		catReq := httptest.NewRequest(http.MethodGet, catalogPath, nil)
		catReq.Header.Set(hdr[0], hdr[1])
		catRec := httptest.NewRecorder()
		srv.Mux.ServeHTTP(catRec, catReq)
		require.Equal(t, http.StatusOK, catRec.Code, hdr[0])
		assert.Equal(t, "private, no-store", catRec.Header().Get("Cache-Control"), hdr[0])

		assetReq := httptest.NewRequest(http.MethodGet, assetPath, nil)
		assetReq.Header.Set(hdr[0], hdr[1])
		assetRec := httptest.NewRecorder()
		srv.Mux.ServeHTTP(assetRec, assetReq)
		require.Equal(t, http.StatusOK, assetRec.Code, hdr[0])
		assert.Equal(t, "private, no-store", assetRec.Header().Get("Cache-Control"), hdr[0])
		assert.Equal(t, glb, assetRec.Body.Bytes())
	}
}

func TestBuildingsHandler_NilCatalogFallback(t *testing.T) {
	h := &Handler{setting: Setting{Auth: Auth{Mode: "public"}}}
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/buildings/assets/abcd.glb", nil)
	h.ServeBuildingAsset(rec, req)
	assert.Equal(t, http.StatusNotFound, rec.Code)

	// Explicitly inject a nil catalog to verify the defensive EmptyCatalog fallback.
	srv, _ := setupBuildingsTestServer(t, "public", nil)
	dir := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "markers"), 0o755))
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "ammo"), 0o755))
	repo, err := NewRepoOperation(filepath.Join(dir, "operations.db"))
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, repo.db.Close()) })
	repoMarker, err := NewRepoMarker(filepath.Join(dir, "markers"))
	require.NoError(t, err)
	repoAmmo, err := NewRepoAmmo(filepath.Join(dir, "ammo"))
	require.NoError(t, err)
	nilSrv := fuego.NewServer(fuego.WithoutStartupMessages(), fuego.WithoutAutoGroupTags(), fuego.WithSecurity(OpenAPISecuritySchemes))
	NewHandler(nilSrv, repo, repoMarker, repoAmmo, Setting{
		PrefixURL: "/ocap", Data: dir, Auth: Auth{Mode: "public", SessionTTL: time.Hour, SessionSecret: testSessionSecret},
	}, WithBuildingsCatalog(nil))

	for _, s := range []*fuego.Server{srv, nilSrv} {
		req2 := httptest.NewRequest(http.MethodGet, "/ocap/api/v1/buildings/catalog", nil)
		rec2 := httptest.NewRecorder()
		s.Mux.ServeHTTP(rec2, req2)
		require.Equal(t, http.StatusOK, rec2.Code)
	}
}
