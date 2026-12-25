package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/OCAP2/web/internal/munitions"
	"github.com/go-fuego/fuego"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestMunitionsRouteAccessAndSync(t *testing.T) {
	dir := t.TempDir()
	catDir := filepath.Join(dir, "munitions-catalogs")
	require.NoError(t, os.MkdirAll(catDir, 0o755))

	// Drop two separate modpack files to verify automatic globbing & deduplication.
	require.NoError(t, os.WriteFile(filepath.Join(catDir, "pack1.rpt"), []byte(
		`A3DUMP|{"record_type":"entry","source_config":"CfgAmmo","classname":"G_40mm_HE","display_name":"G_40mm_HE","ammo_sim":"shotShell","ammo_indirect_hit":8,"ammo_indirect_range":6,"ammo_explosive":1}`+"\n",
	), 0o644))
	require.NoError(t, os.WriteFile(filepath.Join(catDir, "pack2.json"), []byte(
		`{"schemaVersion":1,"munitions":[{"ammo":"G_40mm_HE","displayName":"40mm HE Round","magazines":["1Rnd_HE_Grenade_shell"]},{"ammo":"DemoCharge_Remote_Ammo","displayName":"M112 Block","simulation":"shotMine","indirectHit":1000,"indirectHitRange":5,"explosive":1}]}`,
	), 0o644))

	repo, err := NewRepoOperation(filepath.Join(dir, "operations.db"))
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, repo.db.Close()) })

	require.NoError(t, os.MkdirAll(filepath.Join(dir, "markers"), 0o755))
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "ammo"), 0o755))
	repoMarker, err := NewRepoMarker(filepath.Join(dir, "markers"))
	require.NoError(t, err)
	repoAmmo, err := NewRepoAmmo(filepath.Join(dir, "ammo"))
	require.NoError(t, err)

	setting := Setting{
		PrefixURL: "/ocap",
		Secret:    "synthetic-test-secret",
		Data:      filepath.Join(dir, "data"),
		Munitions: MunitionsConfig{Dir: catDir, Explosives: true, Ballistics: true},
		Auth:      Auth{Mode: "password", SessionTTL: time.Hour, SessionSecret: testSessionSecret},
		API:       APIConfig{ViewerKeys: []string{testViewerKey}},
	}
	srv := fuego.NewServer(fuego.WithoutStartupMessages(), fuego.WithoutAutoGroupTags(), fuego.WithSecurity(OpenAPISecuritySchemes))
	NewHandler(srv, repo, repoMarker, repoAmmo, setting)

	// Startup sync must have written the deduplicated merged catalog into the directory.
	require.FileExists(t, filepath.Join(catDir, munitions.MergedCatalogFilename))

	// Anonymous viewer is rejected under password auth on non-root prefix.
	anonReq := httptest.NewRequest(http.MethodGet, "/ocap/api/v1/munitions", nil)
	anonRec := httptest.NewRecorder()
	srv.Mux.ServeHTTP(anonRec, anonReq)
	assert.Equal(t, http.StatusUnauthorized, anonRec.Code)

	// Authenticated viewer receives the deduplicated catalog.
	jwt := NewJWTManager(setting.Auth.SessionSecret, setting.Auth.SessionTTL)
	viewerToken, err := jwt.Create("synthetic-viewer", WithRole("viewer"))
	require.NoError(t, err)

	viewerReq := httptest.NewRequest(http.MethodGet, "/ocap/api/v1/munitions", nil)
	viewerReq.Header.Set("Authorization", "Bearer "+viewerToken)
	viewerRec := httptest.NewRecorder()
	srv.Mux.ServeHTTP(viewerRec, viewerReq)
	require.Equal(t, http.StatusOK, viewerRec.Code)

	var got munitions.Catalog
	require.NoError(t, json.Unmarshal(viewerRec.Body.Bytes(), &got))
	assert.Equal(t, munitions.SchemaVersion, got.SchemaVersion)
	assert.Equal(t, 2, got.MunitionCount)
	assert.Equal(t, 2, got.SourceCount)

	entry, ok := got.Resolve("g_40mm_he", "", "")
	require.True(t, ok)
	assert.Equal(t, "40mm HE Round", entry.DisplayName)
	assert.Equal(t, 6.0, entry.CoreRadius)
	assert.Greater(t, entry.BlastRadius, 6.0)
}

func TestMunitionsOptionalAndFallback(t *testing.T) {
	// Nonexistent directory yields an empty catalog with no error.
	cat := loadMunitionsCatalog(MunitionsConfig{Dir: filepath.Join(t.TempDir(), "missing"), Explosives: true, Ballistics: true})
	assert.Equal(t, 0, cat.MunitionCount)
	assert.True(t, cat.Features.Explosives)
	assert.True(t, cat.Features.Ballistics)

	// Corrupt pre-merged file logs a warning and falls back to empty catalog.
	badDir := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(badDir, munitions.MergedCatalogFilename), []byte("bad"), 0o644))
	cat = loadMunitionsCatalog(MunitionsConfig{Dir: badDir, Explosives: true, Ballistics: true})
	assert.Equal(t, 0, cat.MunitionCount)

	// Read-only / unwritable merged cache path still serves the merged catalog in memory.
	roDir := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(roDir, "pack.json"), []byte(
		`{"schemaVersion":1,"munitions":[{"ammo":"G_40mm_HE","displayName":"40mm HE","indirectHitRange":6,"indirectHit":8,"explosive":1}]}`,
	), 0o644))
	// Occupy catalog.merged.json with a directory so writing the cache fails cross-platform.
	require.NoError(t, os.MkdirAll(filepath.Join(roDir, munitions.MergedCatalogFilename), 0o755))
	cat = loadMunitionsCatalog(MunitionsConfig{Dir: roDir, Explosives: true, Ballistics: true})
	assert.Equal(t, 1, cat.MunitionCount)
	_, ok := cat.Resolve("G_40mm_HE", "", "")
	assert.True(t, ok)

	// Handler with nil catalog still returns an empty catalog.
	h := &Handler{}
	got, err := h.GetMunitions(nil)
	require.NoError(t, err)
	assert.Equal(t, 0, got.MunitionCount)

	// WithMunitionsCatalog option overrides directory loading.
	injected := munitions.EmptyCatalog()
	WithMunitionsCatalog(injected)(h)
	assert.Same(t, injected, h.munitionsCatalog)
}
