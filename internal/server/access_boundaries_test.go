package server

import (
	"encoding/json"
	"errors"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/OCAP2/web/internal/storage"
	"github.com/go-fuego/fuego"
	"github.com/spf13/viper"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestSettingsKeepSQLiteOutsideServedDirectories(t *testing.T) {
	dir := t.TempDir()
	dataDir := filepath.Join(dir, "recordings")
	mapsDir := filepath.Join(dir, "maps")
	staticDir := filepath.Join(dir, "static")
	fontsDir := filepath.Join(dir, "fonts")
	ammoDir := filepath.Join(dir, "ammo")
	markersDir := filepath.Join(dir, "markers")
	t.Setenv("OCAP_SECRET", "synthetic-producer")
	t.Setenv("OCAP_DATA", dataDir)
	t.Setenv("OCAP_MAPS", mapsDir)
	t.Setenv("OCAP_STATIC", staticDir)
	t.Setenv("OCAP_FONTS", fontsDir)
	t.Setenv("OCAP_MARKERS", markersDir)
	t.Setenv("OCAP_AMMO", ammoDir)
	uriPath := filepath.ToSlash(filepath.Join(mapsDir, "sqlite store.db"))
	uri := "file:" + (&url.URL{Path: uriPath}).EscapedPath()

	for _, test := range []struct {
		name, dsn, root string
	}{
		{"data", filepath.Join(dataDir, "store.db"), "data"},
		{"maps", filepath.Join(mapsDir, "store.db") + "?_busy_timeout=1000", "maps"},
		{"static", filepath.Join(staticDir, "store.db"), "static"},
		{"fonts", filepath.Join(fontsDir, "store.db"), "fonts"},
		{"markers", filepath.Join(markersDir, "store.svg"), "markers"},
		{"ammo", filepath.Join(ammoDir, "store.db"), "ammo"},
		{"URI", uri + "?_busy_timeout=1000", "maps"},
		{"URI duplicate mode", uri + "?mode=memory&mode=rwc", "maps"},
		{"URI query in fragment", uri + "#ignored?mode=memory", "maps"},
		{"data directory prefix", filepath.Join(dir, "recordings-db", "store.db"), ""},
		{"memory", uri + "?mode=memory", ""},
	} {
		t.Run(test.name, func(t *testing.T) {
			t.Setenv("OCAP_DB", test.dsn)
			viper.Reset()
			defer viper.Reset()
			_, err := NewSetting()
			if test.root == "" {
				require.NoError(t, err)
			} else {
				require.ErrorContains(t, err, "outside the served "+test.root+" directory")
			}
		})
	}
	t.Run("malformed URI", func(t *testing.T) {
		t.Setenv("OCAP_DB", "file:archive.db?mode=%zz")
		viper.Reset()
		defer viper.Reset()
		_, err := NewSetting()
		require.ErrorContains(t, err, "db: invalid SQLite URI query")
	})
}

func TestSettingsRejectSQLitePathAliases(t *testing.T) {
	dir := t.TempDir()
	visible := filepath.Join(dir, "visible")
	private := filepath.Join(dir, "private")
	require.NoError(t, os.Mkdir(visible, 0o755))
	require.NoError(t, os.Mkdir(private, 0o755))
	t.Setenv("OCAP_SECRET", "synthetic-producer")
	t.Setenv("OCAP_MAPS", filepath.Join(dir, "maps"))
	t.Setenv("OCAP_DATA", visible)
	db := filepath.Join(private, "store.db")

	t.Run("linked parent", func(t *testing.T) {
		alias := filepath.Join(dir, "alias")
		symlinkOrSkip(t, visible, alias)
		t.Setenv("OCAP_DB", filepath.Join(alias, "new.db"))
		viper.Reset()
		defer viper.Reset()
		_, err := NewSetting()
		require.ErrorContains(t, err, "outside the served data directory")
	})
	t.Run("linked served directory", func(t *testing.T) {
		alias := filepath.Join(dir, "served-alias")
		symlinkOrSkip(t, private, alias)
		t.Setenv("OCAP_MAPS", alias)
		t.Setenv("OCAP_DB", db)
		viper.Reset()
		defer viper.Reset()
		_, err := NewSetting()
		require.ErrorContains(t, err, "outside the served maps directory")
	})
	t.Run("linked database", func(t *testing.T) {
		target := filepath.Join(visible, "store.db")
		require.NoError(t, os.WriteFile(target, []byte("synthetic"), 0o600))
		symlinkOrSkip(t, target, db)
		t.Setenv("OCAP_DB", db)
		viper.Reset()
		defer viper.Reset()
		_, err := NewSetting()
		require.ErrorContains(t, err, "outside the served data directory")
	})
	t.Run("dangling link to a new database", func(t *testing.T) {
		dsn := filepath.Join(private, "dangling.db")
		relative := filepath.Join("..", "visible", "new.db")
		symlinkOrSkip(t, relative, dsn)
		t.Setenv("OCAP_DB", dsn)
		viper.Reset()
		defer viper.Reset()
		_, err := NewSetting()
		require.ErrorContains(t, err, "outside the served data directory")
	})
	t.Run("linked sidecar", func(t *testing.T) {
		target := filepath.Join(visible, "wal-bytes")
		require.NoError(t, os.WriteFile(target, []byte("synthetic"), 0o600))
		dsn := filepath.Join(private, "sidecar.db")
		symlinkOrSkip(t, target, dsn+"-wal")
		t.Setenv("OCAP_DB", dsn)
		viper.Reset()
		defer viper.Reset()
		_, err := NewSetting()
		require.ErrorContains(t, err, "outside the served data directory")
	})
}

func TestSQLiteFilenameFollowsDriverPathRules(t *testing.T) {
	for _, test := range []struct{ dsn, want, err string }{
		{"", "", ""},
		{":memory:", "", ""},
		{"file::memory:?cache=shared", "", ""},
		{"file://localhost", "", ""},
		{"file://localhost/archive.db", filepath.FromSlash("/archive.db"), ""},
		{"legacy filename #1.db?_busy_timeout=1000", "legacy filename #1.db", ""},
		{"file:legacy%20filename%20%231.db", "legacy filename #1.db", ""},
		{"file://unexpected.test/archive.db", "", "URI host"},
		{"file:invalid%zz.db", "", "URI path"},
		{"file:archive.db?mode=%zz", "", "URI query"},
		{"file:archive.db%00.tmp", "", "NUL byte"},
	} {
		t.Run(test.dsn, func(t *testing.T) {
			path, err := sqliteFilePath(test.dsn)
			if test.err != "" {
				require.ErrorContains(t, err, test.err)
			} else {
				require.NoError(t, err)
				assert.Equal(t, test.want, path)
			}
		})
	}
	if runtime.GOOS == "windows" {
		path, err := sqliteFilePath("file:///C:/synthetic/archive.db")
		require.NoError(t, err)
		assert.Equal(t, filepath.FromSlash("C:/synthetic/archive.db"), path)
	}
}

func TestSQLiteUnresolvableLocations(t *testing.T) {
	dir := t.TempDir()
	data := filepath.Join(dir, "data")
	db := filepath.Join(dir, "store.db")
	for _, test := range []struct {
		name, path, errorText string
		setting               Setting
	}{
		{"database", db, "resolve database path", Setting{}},
		{"sidecar", db + "-wal", "resolve database file", Setting{}},
		{"served directory", data, "resolve data directory", Setting{Data: data}},
	} {
		t.Run(test.name, func(t *testing.T) {
			symlinkOrSkip(t, test.path, test.path)
			t.Cleanup(func() { assert.NoError(t, os.Remove(test.path)) })
			require.ErrorContains(t, test.setting.validateDatabaseLocation(db), test.errorText)
			if db == test.path {
				assert.Equal(t, databaseFiles{db, db + "-journal", db + "-wal", db + "-shm", db + sessionKeySuffix}, protectedDatabaseFiles(db))
			}
		})
	}
}

func TestSQLiteMissingRelativePathResolution(t *testing.T) {
	working := t.TempDir()
	t.Chdir(working)
	paths, err := pathAliases("store.db")
	require.NoError(t, err)
	absolute, err := filepath.Abs("store.db")
	require.NoError(t, err)
	assert.Equal(t, []string{absolute}, paths)
}

func TestSQLitePathAliasesReturnsAbsolutePathError(t *testing.T) {
	name := filepath.Join(t.TempDir(), "store.db")
	want := errors.New("absolute path unavailable")
	original := settingAbs
	t.Cleanup(func() { settingAbs = original })
	settingAbs = func(path string) (string, error) {
		assert.Equal(t, name, path)
		return "", want
	}
	paths, err := pathAliases(name)
	assert.ErrorIs(t, err, want)
	assert.Nil(t, paths)
}

func TestSQLiteRelativeLocationWithoutWorkingDirectory(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("requires Linux to remove the current working directory")
	}
	working := t.TempDir()
	t.Chdir(working)
	require.NoError(t, os.Remove(working))
	_, err := pathAliases("store.db")
	require.Error(t, err)
}

func symlinkOrSkip(t *testing.T, target, name string) {
	t.Helper()
	if err := os.Symlink(target, name); err != nil {
		if runtime.GOOS == "windows" {
			t.Skipf("symlinks unavailable: %v", err)
		}
		require.NoError(t, err)
	}
}

func TestSessionSecretCannotReuseViewerCredentials(t *testing.T) {
	for _, test := range []struct{ field, config string }{
		{"auth.password", `"auth":{"mode":"password","password":"synthetic-viewer-credential","sessionSecret":"synthetic-viewer-credential"}`},
		{"api.viewerKeys", `"auth":{"sessionSecret":"synthetic-viewer-credential"},"api":{"viewerKeys":["synthetic-viewer-credential"]}`},
	} {
		t.Run(test.field, func(t *testing.T) {
			dir := t.TempDir()
			t.Setenv("OCAP_SECRET", "synthetic-producer")
			t.Setenv("OCAP_DATA", filepath.Join(dir, "data"))
			t.Setenv("OCAP_MAPS", filepath.Join(dir, "maps"))
			t.Setenv("OCAP_DB", filepath.Join(dir, "store.db"))
			config := filepath.Join(dir, "setting.json")
			require.NoError(t, os.WriteFile(config, []byte("{"+test.config+"}"), 0o600))
			viper.Reset()
			defer viper.Reset()
			viper.AddConfigPath(dir)
			_, err := NewSetting()
			require.ErrorContains(t, err, "auth.sessionSecret must differ from "+test.field)
			assert.NotContains(t, err.Error(), "synthetic-viewer-credential")
		})
	}
}

func TestViewerPasswordCannotBeTheProducerSecret(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("OCAP_SECRET", "synthetic-shared-credential")
	t.Setenv("OCAP_AUTH_PASSWORD", "synthetic-shared-credential")
	t.Setenv("OCAP_DATA", filepath.Join(dir, "data"))
	t.Setenv("OCAP_MAPS", filepath.Join(dir, "maps"))
	t.Setenv("OCAP_DB", filepath.Join(dir, "store.db"))
	viper.Reset()
	defer viper.Reset()
	t.Setenv("OCAP_AUTH_MODE", "password")
	_, err := NewSetting()
	require.ErrorContains(t, err, "auth.password must differ from secret")
	assert.NotContains(t, err.Error(), "synthetic-shared-credential")

	t.Setenv("OCAP_AUTH_MODE", "public")
	_, err = NewSetting()
	require.NoError(t, err, "a password no login accepts grants nothing")
}

func TestDatabaseFilesUnavailableThroughRegisteredRoutes(t *testing.T) {
	dir := t.TempDir()
	filename := "operations.db"
	db := filepath.Join(dir, filename)
	uri := "file:" + (&url.URL{Path: filepath.ToSlash(db)}).EscapedPath() + "?_busy_timeout=1000"
	repo, err := NewRepoOperation(uri)
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, repo.Close()) })

	markers := filepath.Join(dir, "markers")
	ammo := filepath.Join(dir, "ammo")
	fonts := filepath.Join(dir, "fonts")
	for _, root := range []string{markers, ammo, filepath.Join(fonts, "regular")} {
		require.NoError(t, os.MkdirAll(root, 0o755))
	}
	require.NoError(t, os.Link(db, filepath.Join(markers, "sensitive.svg")))
	require.NoError(t, os.Link(db, filepath.Join(ammo, "sensitive.png")))
	require.NoError(t, os.Link(db, filepath.Join(fonts, "regular", "0-255.pbf")))
	repoMarkers, err := NewRepoMarker(markers)
	require.NoError(t, err)
	repoAmmo, err := NewRepoAmmo(ammo)
	require.NoError(t, err)

	srv := fuego.NewServer(fuego.WithoutStartupMessages(), fuego.WithoutAutoGroupTags(), fuego.WithSecurity(OpenAPISecuritySchemes))
	setting := Setting{
		PrefixURL: "/ocap", Data: dir, Maps: dir, Static: dir, Fonts: fonts,
		Auth: Auth{Mode: "password", SessionTTL: time.Hour},
		API:  APIConfig{ViewerKeys: []string{testViewerKey}},
	}
	NewHandler(srv, repo, repoMarkers, repoAmmo, setting, WithStaticFS(os.DirFS(dir)))

	get := func(route, encoding string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, route, nil)
		req.Header.Set("Authorization", "Bearer "+testViewerKey)
		req.Header.Set("Accept-Encoding", encoding)
		rec := httptest.NewRecorder()
		srv.Mux.ServeHTTP(rec, req)
		return rec
	}

	// Sidecars may appear after the routes have been registered.
	for _, suffix := range []string{"-journal", "-wal", "-shm"} {
		require.NoError(t, os.WriteFile(db+suffix, []byte("synthetic sidecar "+suffix), 0o600))
	}
	for _, suffix := range []string{"", "-journal", "-wal", "-shm"} {
		for _, prefix := range []string{"/ocap/data/", "/ocap/images/maps/", "/ocap/"} {
			route := prefix + filename + suffix
			require.Equal(t, http.StatusNotFound, get(route, "").Code, route)
		}
	}
	if runtime.GOOS == "windows" {
		require.Equal(t, http.StatusNotFound, get("/ocap/images/maps/"+strings.ToUpper(filename), "").Code)
	}
	for _, route := range []string{"/ocap/images/markers/sensitive/FFFFFFFF", "/ocap/images/markers/magicons/sensitive.png", "/ocap/images/maps/fonts/regular/0-255.pbf"} {
		require.Equal(t, http.StatusNotFound, get(route, "").Code, route)
	}

	require.NoError(t, os.Link(db+"-wal", filepath.Join(dir, "map-tile.pbf")))
	require.Equal(t, http.StatusNotFound, get("/ocap/images/maps/map-tile.pbf", "").Code)
	require.Equal(t, http.StatusNotFound, get("/ocap/data/map-tile.pbf", "").Code)
	require.NoError(t, os.Link(db+"-journal", filepath.Join(dir, "index.html")))
	index := get("/ocap/images/maps/", "")
	require.NotContains(t, index.Body.String(), "synthetic sidecar -journal")

	recording := filepath.Join(dir, "recording")
	require.NoError(t, os.Mkdir(recording, 0o755))
	require.NoError(t, os.Link(db, filepath.Join(recording, "manifest.pb")))
	require.NoError(t, os.Link(db+"-wal", filepath.Join(recording, "snapshot.json.gz")))
	for _, name := range []string{"manifest.pb", "manifest.pb.gz", "snapshot.json.gz"} {
		assert.Equal(t, http.StatusNotFound, get("/ocap/data/recording/"+name, "gzip").Code, name)
	}

	asset := filepath.Join(dir, "metadata.txt")
	require.NoError(t, os.WriteFile(asset, []byte("recording metadata"), 0o644))
	past := time.Now().Add(-time.Hour)
	require.NoError(t, os.Chtimes(asset, past, past))
	require.NoError(t, os.Link(db+"-shm", asset+".gz"))
	rec := get("/ocap/data/metadata.txt", "gzip")
	require.Equal(t, http.StatusOK, rec.Code)
	require.Empty(t, rec.Header().Get("Content-Encoding"))
	require.Equal(t, "recording metadata", rec.Body.String())

	t.Run("file symlink to SQLite", func(t *testing.T) {
		symlinkOrSkip(t, db, filepath.Join(dir, "tile.dat"))
		require.Equal(t, http.StatusNotFound, get("/ocap/images/maps/tile.dat", "").Code)
		require.Equal(t, http.StatusNotFound, get("/ocap/data/tile.dat", "").Code)
	})
}

func TestDatabaseFilesUnavailableAsManifestSidecars(t *testing.T) {
	dir := t.TempDir()
	require.NoError(t, os.Mkdir(filepath.Join(dir, "rec"), 0o755))
	manifest := writeArtifactWithSidecars(t, dir, "rec/manifest.pb", protoPayload())
	// Use the very same gzip bytes as a protected file so the comparison
	// would accept them without checking the file identity.
	protected := filepath.Join(t.TempDir(), "store.db-wal")
	require.NoError(t, os.Link(manifest+".gz", protected))
	h := &Handler{setting: Setting{Data: dir}, databaseFiles: protectedDatabaseFiles(strings.TrimSuffix(protected, "-wal"))}
	negotiated := getData(h, "rec/manifest.pb", storage.EncodingGzip)
	require.Equal(t, http.StatusOK, negotiated.Code)
	assert.Empty(t, negotiated.Header().Get("Content-Encoding"))
	assert.Equal(t, protoPayload(), negotiated.Body.Bytes())
	assert.Equal(t, http.StatusNotFound, getData(h, "rec/manifest.pb.gz", "").Code)
	h = &Handler{setting: Setting{Data: dir}, databaseFiles: databaseFiles{manifest}}
	for _, name := range []string{"rec/manifest.pb", "rec/manifest.pb.gz", "rec/manifest.pb.zst"} {
		assert.Equal(t, http.StatusNotFound, getData(h, name, "").Code, name)
	}
}

func TestDatabaseFilesGuardsConfiguredPathWithoutRepository(t *testing.T) {
	dir := t.TempDir()
	protected := filepath.Join(dir, "store.db")
	require.NoError(t, os.WriteFile(protected, []byte("synthetic database contents"), 0o600))
	srv := fuego.NewServer(fuego.WithoutStartupMessages(), fuego.WithoutAutoGroupTags(), fuego.WithSecurity(OpenAPISecuritySchemes))
	h := NewHandler(srv, nil, nil, nil, Setting{PrefixURL: "/ocap", DB: protected, Maps: dir})
	req := httptest.NewRequest(http.MethodGet, "/ocap/images/maps/store.db", nil)
	rec := httptest.NewRecorder()
	srv.Mux.ServeHTTP(rec, req)
	assert.Equal(t, http.StatusNotFound, rec.Code)

	require.NoError(t, os.Link(protected, filepath.Join(dir, "index.html")))
	req = httptest.NewRequest(http.MethodGet, "/ocap/images/maps/", nil)
	rec = httptest.NewRecorder()
	h.databaseFiles.serve(rec, req, dir+string(filepath.Separator))
	assert.NotContains(t, rec.Body.String(), "synthetic database contents")
}

func TestDatabaseFilesWithoutSQLitePreserveOriginalFilesystem(t *testing.T) {
	fsys := &fstest.MapFS{"asset.txt": {Data: []byte("synthetic asset")}}
	for _, dsn := range []string{":memory:", "file:archive.db?mode=%zz"} {
		assert.Same(t, fsys, protectedDatabaseFiles(dsn).guard(fsys))
	}
	dir := t.TempDir()
	asset, err := fs.ReadFile(protectedDatabaseFiles(filepath.Join(dir, "store.db")).guard(fsys), "asset.txt")
	require.NoError(t, err)
	assert.Equal(t, "synthetic asset", string(asset))

	file := filepath.Join(dir, "asset.txt")
	require.NoError(t, os.WriteFile(file, asset, 0o600))
	var files databaseFiles
	assert.False(t, files.blocks(file))
	req := httptest.NewRequest(http.MethodGet, "/ocap/images/maps/asset.txt", nil)
	rec := httptest.NewRecorder()
	files.serve(rec, req, file)
	assert.Equal(t, http.StatusOK, rec.Code)
	assert.Equal(t, asset, rec.Body.Bytes())
}

func TestMalformedKeyRestrictionsDoNotGrantStoredAuthority(t *testing.T) {
	a := newAgentHarness(t, "password")
	post := func(body string) *httptest.ResponseRecorder {
		return a.serve(http.MethodPost, "/ocap/api/v1/admin/api-keys", testAdminKey, body)
	}
	for _, body := range []string{
		`{"name":"blank","role":"admin","tools":[" ", ""]}`,
		`{"name":"mixed","role":"admin","tools":["whoami", " "]}`,
		`{"name":"nil","role":"admin","tools":null}`,
		`{"name":"typo","role":"admin","tool":["whoami"]}`,
	} {
		assert.Equal(t, http.StatusBadRequest, post(body).Code, body)
	}
	for _, tools := range []any{[]string{" ", ""}, []string{"whoami", " "}, []any{nil}, "", ",", nil} {
		status, env := a.call("create_api_key", testAdminKey, map[string]any{"name": "invalid", "role": "admin", "tools": tools})
		assert.Equal(t, http.StatusBadRequest, status, "%#v: %v", tools, env.Error)
	}
	keys, err := a.repo.ListAPIKeys(t.Context())
	require.NoError(t, err)
	require.Empty(t, keys)

	scoped := post(`{"name":"limited","role":"admin","tools":["whoami"]}`)
	require.Equal(t, http.StatusCreated, scoped.Code, scoped.Body.String())
	var restricted CreatedAPIKey
	require.NoError(t, json.Unmarshal(scoped.Body.Bytes(), &restricted))
	require.Equal(t, http.StatusUnauthorized, a.serve(http.MethodGet, "/ocap/api/v1/operations", restricted.Secret, "").Code)
	status, _ := a.call("whoami", restricted.Secret, nil)
	require.Equal(t, http.StatusOK, status)
	status, _ = a.call("list_api_keys", restricted.Secret, nil)
	require.Equal(t, http.StatusForbidden, status)

	full := post(`{"name":"full","role":"viewer","tools":[]}`)
	require.Equal(t, http.StatusCreated, full.Code, full.Body.String())
	var unrestricted CreatedAPIKey
	require.NoError(t, json.Unmarshal(full.Body.Bytes(), &unrestricted))
	require.Equal(t, http.StatusOK, a.serve(http.MethodGet, "/ocap/api/v1/operations", unrestricted.Secret, "").Code)
	keys, err = a.repo.ListAPIKeys(t.Context())
	require.NoError(t, err)
	require.Len(t, keys, 2)
	assert.Equal(t, unrestricted.Key.ID, keys[0].ID)
	assert.Empty(t, keys[0].Tools)
	assert.Equal(t, restricted.Key.ID, keys[1].ID)
	assert.Equal(t, []string{"whoami"}, keys[1].Tools)
}

func TestScopedDownloadRequiresSeparateCredentialOnPrivateMux(t *testing.T) {
	a := newAgentHarness(t, "password")
	f := a.seedArchive()
	file := filepath.Join(a.data, "alpha.json.gz")
	writeTestGzippedJSON(t, file, map[string]string{"missionName": f.alpha.MissionName})
	want, err := os.ReadFile(file)
	require.NoError(t, err)

	status, env := a.call("create_api_key", testAdminKey, map[string]any{
		"name": "download-link-bot", "role": "viewer", "tools": []string{"download_recording"},
	})
	require.Equal(t, http.StatusOK, status, env.Error)
	key := data[createdKey](t, env)

	catalog := a.serve(http.MethodGet, "/ocap/api/v1/agent/tools", key.Secret, "")
	require.Equal(t, http.StatusOK, catalog.Code)
	require.Contains(t, catalog.Body.String(), "A tool-scoped API key needs a separate credential for downloads")
	status, env = a.get("download_recording", "?id="+idOf(f.alpha), key.Secret)
	require.Equal(t, http.StatusOK, status, env.Error)
	download := data[struct {
		URL                            string `json:"url"`
		Available                      bool   `json:"available"`
		RequiresUnscopedRESTCredential bool   `json:"requiresUnscopedRESTCredential"`
		RequiresSeparateCredential     bool   `json:"requiresSeparateCredential"`
	}](t, env)
	assert.True(t, download.Available)
	assert.True(t, download.RequiresUnscopedRESTCredential)
	assert.True(t, download.RequiresSeparateCredential)
	assert.Contains(t, env.Summary, "Use a separate")
	assert.Equal(t, "http://example.com/ocap/data/alpha.json.gz?id="+idOf(f.alpha), download.URL)

	denied := a.serve(http.MethodGet, download.URL, key.Secret, "")
	require.Equal(t, http.StatusUnauthorized, denied.Code)
	served := a.serve(http.MethodGet, download.URL, testViewerKey, "")
	require.Equal(t, http.StatusOK, served.Code, served.Body.String())
	assert.Equal(t, want, served.Body.Bytes())
}
