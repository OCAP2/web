package main

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"github.com/OCAP2/web/internal/maptool"
	"github.com/OCAP2/web/internal/server"
	"github.com/go-fuego/fuego"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func testAppDeps(t *testing.T, dir string, setting server.Setting) appDeps {
	t.Helper()
	d := defaultAppDeps()
	d.newSetting = func() (server.Setting, error) { return setting, nil }
	d.newRepoOp = func(db, data string) (*server.RepoOperation, error) {
		return server.NewRepoOperationWithDataDir(db, data)
	}
	d.newRepoMarker = server.NewRepoMarker
	d.newRepoAmmo = server.NewRepoAmmo
	d.failInterrupted = func(context.Context, *server.RepoOperation) (int64, error) { return 0, nil }
	d.detectTools = func() maptool.ToolSet {
		return maptool.ToolSet{{Name: "gdal", Found: false, Required: true}}
	}
	d.buildPipeline = defaultAppDeps().buildPipeline
	d.notifySignal = func(c chan<- os.Signal, _ ...os.Signal) {
		go func() {
			time.Sleep(10 * time.Millisecond)
			c <- syscall.SIGTERM
		}()
	}
	d.runServer = func(s *fuego.Server) error {
		time.Sleep(30 * time.Millisecond)
		return nil
	}
	return d
}

func baseTestSetting(t *testing.T, dir string) server.Setting {
	t.Helper()
	markersDir := filepath.Join(dir, "markers")
	ammoDir := filepath.Join(dir, "ammo")
	dataDir := filepath.Join(dir, "data")
	mapsDir := filepath.Join(dir, "maps")
	for _, p := range []string{markersDir, ammoDir, dataDir, mapsDir} {
		require.NoError(t, os.MkdirAll(p, 0755))
	}
	return server.Setting{
		Listen:    "127.0.0.1:0",
		PrefixURL: "/",
		DB:        filepath.Join(dir, "data.db"),
		Data:      dataDir,
		Markers:   markersDir,
		Ammo:      ammoDir,
		Maps:      mapsDir,
		LogLevel:  "info",
		Conversion: server.Conversion{
			Enabled:  true,
			Interval: "1m",
		},
	}
}

func TestMain_InvokesRunRootAndExit(t *testing.T) {
	origExit := osExit
	origApp := appFunc
	origArgs := os.Args
	t.Cleanup(func() {
		osExit = origExit
		appFunc = origApp
		os.Args = origArgs
	})

	var gotCode int
	osExit = func(code int) { gotCode = code }
	os.Args = []string{"ocap-webserver"}

	appFunc = func() error { return nil }
	main()
	assert.Equal(t, 0, gotCode)

	appFunc = func() error { return errors.New("boom") }
	main()
	assert.Equal(t, 1, gotCode)
}

func TestApp_DefaultWrapperReturnsSettingOrRunError(t *testing.T) {
	dir := t.TempDir()
	t.Chdir(dir)
	s := baseTestSetting(t, dir)
	t.Setenv("OCAP_LISTEN", "127.0.0.1:99999")
	t.Setenv("OCAP_DB", s.DB)
	t.Setenv("OCAP_DATA", s.Data)
	t.Setenv("OCAP_MARKERS", s.Markers)
	t.Setenv("OCAP_AMMO", s.Ammo)
	t.Setenv("OCAP_MAPS", s.Maps)
	t.Setenv("OCAP_LOGGER", "false")
	err := app()
	assert.Error(t, err)

	d := defaultAppDeps()
	assert.NotNil(t, d.buildPipeline(nil)())
	assert.Error(t, d.runServer(fuego.NewServer(fuego.WithAddr("127.0.0.1:99999"))))
}

func TestRunApp_EarlyErrors(t *testing.T) {
	dir := t.TempDir()
	t.Chdir(dir)

	// 1. newSetting error
	d := testAppDeps(t, dir, baseTestSetting(t, dir))
	d.newSetting = func() (server.Setting, error) { return server.Setting{}, errors.New("bad setting") }
	assert.ErrorContains(t, runApp(d), "setting:")

	// 2. Logger open error (ocap.log is a directory)
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "ocap.log"), 0755))
	sLogErr := baseTestSetting(t, dir)
	sLogErr.Logger = true
	d = testAppDeps(t, dir, sLogErr)
	assert.ErrorContains(t, runApp(d), "open logger file:")
	require.NoError(t, os.RemoveAll(filepath.Join(dir, "ocap.log")))

	// 3. Invalid SlogLevel
	sLevelErr := baseTestSetting(t, dir)
	sLevelErr.LogLevel = "invalid"
	d = testAppDeps(t, dir, sLevelErr)
	assert.Error(t, runApp(d))

	// 4. Invalid TrustedProxies
	sProxyErr := baseTestSetting(t, dir)
	sProxyErr.TrustedProxies = []string{"not-a-cidr"}
	d = testAppDeps(t, dir, sProxyErr)
	assert.Error(t, runApp(d))

	// 5. newRepoOp error
	d = testAppDeps(t, dir, baseTestSetting(t, dir))
	d.newRepoOp = func(_, _ string) (*server.RepoOperation, error) { return nil, errors.New("db fail") }
	assert.ErrorContains(t, runApp(d), "operation:")

	// 6. newRepoMarker error
	d = testAppDeps(t, dir, baseTestSetting(t, dir))
	d.newRepoMarker = func(string) (*server.RepoMarker, error) { return nil, errors.New("marker fail") }
	assert.ErrorContains(t, runApp(d), "marker:")

	// 7. newRepoAmmo error
	d = testAppDeps(t, dir, baseTestSetting(t, dir))
	d.newRepoAmmo = func(string) (*server.RepoAmmo, error) { return nil, errors.New("ammo fail") }
	assert.ErrorContains(t, runApp(d), "ammo:")

	// 8. subFS error
	d = testAppDeps(t, dir, baseTestSetting(t, dir))
	d.subFS = func(fs.FS, string) (fs.FS, error) { return nil, errors.New("subfs fail") }
	assert.ErrorContains(t, runApp(d), "embedded frontend:")
}

func TestRunApp_FullPaths(t *testing.T) {
	for _, interval := range []string{"not-a-duration", "0s", "-1s"} {
		t.Run(interval, func(t *testing.T) {
			dir := t.TempDir()
			t.Chdir(dir)
			setting := baseTestSetting(t, dir)
			setting.Logger = true
			setting.Static = filepath.Join(dir, "static")
			require.NoError(t, os.MkdirAll(setting.Static, 0755))
			setting.Conversion.Enabled = false
			setting.Conversion.Interval = interval
			deps := testAppDeps(t, dir, setting)
			deps.failInterrupted = func(context.Context, *server.RepoOperation) (int64, error) { return 2, nil }
			deps.detectTools = func() maptool.ToolSet {
				return maptool.ToolSet{
					{Name: "gdal", Found: true, Path: "/usr/bin/gdal", Required: true},
					{Name: "opt", Found: false, Required: false},
				}
			}
			require.NoError(t, runApp(deps))
		})
	}

	// Embedded frontend, conversion enabled and graceful shutdown of the real server.
	dirB := t.TempDir()
	t.Chdir(dirB)
	sB := baseTestSetting(t, dirB)
	dB := testAppDeps(t, dirB, sB)
	dB.failInterrupted = func(context.Context, *server.RepoOperation) (int64, error) { return 0, errors.New("stream err") }
	// Exercise real s.Run() by letting notifySignal trigger shutdown
	dB.runServer = func(s *fuego.Server) error { return s.Run() }
	err := runApp(dB)
	// fuego/http returns http.ErrServerClosed or nil on graceful shutdown
	if err != nil {
		assert.Contains(t, err.Error(), "Server closed")
	}
}

// With automatic conversion off, a conversion the agent API started and a
// shutdown interrupted is pending again after the restart, with its partial
// output removed, so it can be converted again.
func TestRunApp_RecoversInterruptedConversionWithoutTheLoop(t *testing.T) {
	dir := t.TempDir()
	t.Chdir(dir)
	setting := baseTestSetting(t, dir)
	setting.Conversion.Enabled = false

	repo, err := server.NewRepoOperationWithDataDir(setting.DB, setting.Data)
	require.NoError(t, err)
	op := &server.Operation{WorldName: "altis", MissionName: "Synthetic", Filename: "interrupted", Date: "2026-01-01",
		StorageFormat: "json", ConversionStatus: server.ConversionStatusConverting}
	require.NoError(t, repo.Store(context.Background(), op))
	require.NoError(t, repo.Close())
	require.NoError(t, os.WriteFile(filepath.Join(setting.Data, "interrupted.json.gz"), []byte("synthetic"), 0o644))
	require.NoError(t, os.MkdirAll(filepath.Join(setting.Data, "interrupted", "chunks"), 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(setting.Data, "interrupted", "chunks", "0000.pb"), []byte("partial"), 0o644))

	require.NoError(t, runApp(testAppDeps(t, dir, setting)))

	reopened, err := server.NewRepoOperationWithDataDir(setting.DB, setting.Data)
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, reopened.Close()) })
	got, err := reopened.GetByID(context.Background(), "1")
	require.NoError(t, err)
	assert.Equal(t, server.ConversionStatusPending, got.ConversionStatus, "the row can be converted again")
	assert.NoDirExists(t, filepath.Join(setting.Data, "interrupted"), "the partial output is gone")
	assert.FileExists(t, filepath.Join(setting.Data, "interrupted.json.gz"), "the source is kept")
}
