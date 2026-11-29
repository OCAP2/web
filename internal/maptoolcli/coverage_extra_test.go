package maptoolcli

import (
	"archive/zip"
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/OCAP2/web/internal/maptool"
	"github.com/OCAP2/web/internal/server"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestDoctor_ExtraBranches(t *testing.T) {
	// probeVersion: stderr output and multi-line stdout
	binDir := t.TempDir()
	batMulti := filepath.Join(binDir, "multi.bat")
	require.NoError(t, os.WriteFile(batMulti, []byte("@echo off\r\necho v1.0\r\necho v2.0\r\n"), 0755))
	assert.Contains(t, probeVersion("pmtiles", batMulti), "v1.0")

	batErr := filepath.Join(binDir, "err.bat")
	require.NoError(t, os.WriteFile(batErr, []byte("@echo off\r\necho errline 1>&2\r\n"), 0755))
	assert.Equal(t, "errline", probeVersion("pmtiles", batErr))

	// diagnoseGotchas: go-pmtiles on PATH
	require.NoError(t, os.WriteFile(filepath.Join(binDir, "go-pmtiles.bat"), []byte("@echo off\n"), 0755))
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	warns := diagnoseGotchas(maptool.Tool{Name: "pmtiles", Found: false}, nil)
	require.Len(t, warns, 1)
	assert.Contains(t, warns[0], "go-pmtiles")

	// fixHint default branch
	assert.Equal(t, "", fixHint("unknown-tool", false))

	// detectOSFor darwin / linux / freebsd + detectLinuxDistroFrom
	assert.Equal(t, "macOS", detectOSFor("darwin", "").Pretty)
	assert.Equal(t, "freebsd", detectOSFor("freebsd", "").Pretty)

	missingLinux := detectOSFor("linux", filepath.Join(t.TempDir(), "missing"))
	assert.Equal(t, "Linux", missingLinux.Pretty)

	osRel := filepath.Join(t.TempDir(), "os-release")
	require.NoError(t, os.WriteFile(osRel, []byte("PRETTY_NAME=\"Ubuntu 24.04\"\nID_LIKE=\"debian\"\n"), 0644))
	d1, p1 := detectLinuxDistroFrom(osRel)
	assert.Equal(t, "debian", d1)
	assert.Equal(t, "Ubuntu 24.04", p1)

	require.NoError(t, os.WriteFile(osRel, []byte("ID=\"fedora\"\nPRETTY_NAME=\"Fedora 40\"\n"), 0644))
	linuxInfo := detectOSFor("linux", osRel)
	assert.Equal(t, "fedora", linuxInfo.Distro)

	// osFamily default
	assert.Equal(t, "other", osFamily(OSInfo{Platform: "plan9"}))

	// printDoctorReport with Linux Distro and tool Version
	var buf bytes.Buffer
	printDoctorReport(&buf, &DoctorReport{
		OS: OSInfo{Platform: "linux", Distro: "fedora", Pretty: "Fedora 40"},
		Tools: []ToolReport{
			{Name: "gdal", Found: true, Path: "/usr/bin/gdal", Version: "3.8.0", Required: true},
		},
	})
	assert.Contains(t, buf.String(), "Distro:   fedora")
	assert.Contains(t, buf.String(), "3.8.0")

	// printInstallHelp fedora
	var helpBuf bytes.Buffer
	printInstallHelp(&helpBuf, OSInfo{Platform: "linux", Distro: "fedora"})
	assert.Contains(t, helpBuf.String(), "dnf")
}

func TestRender_RealRenderAndPublishPartial(t *testing.T) {
	fm := newJSONFormatter(&bytes.Buffer{})
	fn := realRender(maptool.ToolSet{{Name: "gdal_translate", Found: false, Required: true}})

	// 1. Bad zip path
	_, err := fn(context.Background(), filepath.Join(t.TempDir(), "missing.zip"), t.TempDir(), fm)
	assert.ErrorContains(t, err, "extract zip")

	// 2. Zip without grad_meh dir
	zipNoGradMeh := filepath.Join(t.TempDir(), "no_gm.zip")
	f, err := os.Create(zipNoGradMeh)
	require.NoError(t, err)
	zw := zip.NewWriter(f)
	w, err := zw.Create("other/readme.txt")
	require.NoError(t, err)
	_, err = w.Write([]byte("hi"))
	require.NoError(t, err)
	require.NoError(t, zw.Close())
	require.NoError(t, f.Close())

	_, err = fn(context.Background(), zipNoGradMeh, t.TempDir(), fm)
	assert.ErrorContains(t, err, "locate grad_meh dir")

	// 3. Zip with grad_meh dir (meta.json + sat/) but invalid meta.json
	zipNoMeta := filepath.Join(t.TempDir(), "no_meta.zip")
	f2, err := os.Create(zipNoMeta)
	require.NoError(t, err)
	zw2 := zip.NewWriter(f2)
	for _, entry := range []struct{ name, body string }{
		{"altis/meta.json", "{bad"},
		{"altis/sat/0.png", "png"},
	} {
		w2, err := zw2.Create(entry.name)
		require.NoError(t, err)
		_, err = w2.Write([]byte(entry.body))
		require.NoError(t, err)
	}
	require.NoError(t, zw2.Close())
	require.NoError(t, f2.Close())

	_, err = fn(context.Background(), zipNoMeta, t.TempDir(), fm)
	assert.ErrorContains(t, err, "read grad_meh meta")

	// 4. Zip with valid meta.json + sat/ -> pipeline runs and fails due to missing tools (or outDir is a file)
	zipValid := filepath.Join(t.TempDir(), "valid.zip")
	f3, err := os.Create(zipValid)
	require.NoError(t, err)
	zw3 := zip.NewWriter(f3)
	for _, entry := range []struct{ name, body string }{
		{"altis/meta.json", `{"worldName":"altis","worldSize":1024}`},
		{"altis/sat/0.png", "png"},
	} {
		w3, err := zw3.Create(entry.name)
		require.NoError(t, err)
		_, err = w3.Write([]byte(entry.body))
		require.NoError(t, err)
	}
	require.NoError(t, zw3.Close())
	require.NoError(t, f3.Close())

	outFile := filepath.Join(t.TempDir(), "not_a_dir")
	require.NoError(t, os.WriteFile(outFile, []byte("x"), 0644))
	_, err = fn(context.Background(), zipValid, outFile, fm)
	assert.ErrorContains(t, err, "create output dir")

	_, err = fn(context.Background(), zipValid, t.TempDir(), fm)
	assert.ErrorContains(t, err, "pipeline")

	// publishPartial errors: locked file in finalDir, and missing partialDir
	finalDir := filepath.Join(t.TempDir(), "final")
	require.NoError(t, os.MkdirAll(finalDir, 0755))
	lf, err := os.Create(filepath.Join(finalDir, "lock.tmp"))
	require.NoError(t, err)
	err = publishPartial(filepath.Join(t.TempDir(), "partial"), finalDir)
	lf.Close()
	assert.ErrorContains(t, err, "remove existing final dir")

	err = publishPartial(filepath.Join(t.TempDir(), "missing_partial"), filepath.Join(t.TempDir(), "missing_final"))
	assert.ErrorContains(t, err, "rename partial -> final")
}

func TestMaptool_ExtraBranches(t *testing.T) {
	// installSignals in defaultDeps
	ctx, cancel := defaultDeps().installSignals(context.Background())
	cancel()
	<-ctx.Done()

	// render --out is an existing file -> os.MkdirAll fails
	dir := t.TempDir()
	inZip := filepath.Join(dir, "altis.zip")
	require.NoError(t, os.WriteFile(inZip, []byte("zip"), 0644))
	outFile := filepath.Join(dir, "out_file")
	require.NoError(t, os.WriteFile(outFile, []byte("x"), 0644))

	d := deps{
		loadSettings: func() (server.Setting, error) { return server.Setting{}, nil },
		detectTools: func() maptool.ToolSet {
			return maptool.ToolSet{{Name: "gdal_translate", Found: true, Required: true}}
		},
		installSignals: func(c context.Context) (context.Context, context.CancelFunc) { return context.WithCancel(c) },
		render: func(maptool.ToolSet) renderFunc {
			return func(context.Context, string, string, formatter) (string, error) { return "altis", nil }
		},
		stdout: &bytes.Buffer{},
		stderr: &bytes.Buffer{},
	}
	assert.Equal(t, 2, dispatch([]string{"render", "--out", outFile, inZip}, d))

	// Locked partial dir -> os.RemoveAll(partial) fails
	outDir := filepath.Join(dir, "out_dir")
	partialDir := filepath.Join(outDir, ".altis.partial-0")
	require.NoError(t, os.MkdirAll(partialDir, 0755))
	lf, err := os.Create(filepath.Join(partialDir, "lock.tmp"))
	require.NoError(t, err)
	defer lf.Close()
	assert.Equal(t, 1, dispatch([]string{"render", "--out", outDir, inZip}, d))
}

func TestMaptoolCLI_100PercentCoverage(t *testing.T) {
	// format.go:36 (auto resolves to text when stdout is terminal)
	origTerm := isTerminal
	defer func() { isTerminal = origTerm }()
	isTerminal = func(int) bool { return true }
	fm := chooseFormatter("auto", os.Stdout)
	_, isText := fm.(*textFormatter)
	assert.True(t, isText)

	// render.go:79 (statPath non-IsNotExist error)
	origStat := statPath
	defer func() { statPath = origStat }()
	statPath = func(string) (os.FileInfo, error) { return nil, errors.New("io error") }
	assert.ErrorContains(t, publishPartial("a", "b"), "stat final dir")
	statPath = origStat

	// render.go:20, 44, 67
	origMk := mkTempDir
	defer func() { mkTempDir = origMk }()

	mkTempDir = func(string, string) (string, error) { return "", errors.New("mktemp1 fail") }
	_, err := realRender(nil)(context.Background(), "in.zip", t.TempDir(), fm)
	assert.ErrorContains(t, err, "create extract dir")

	// Build a valid gradmeh zip (meta.json + sat/0/0.png + geojson/roads.geojson.gz)
	zipPath := filepath.Join(t.TempDir(), "gradmeh.zip")
	var zBuf bytes.Buffer
	zw := zip.NewWriter(&zBuf)
	addEntry := func(name string, data []byte) {
		w, err := zw.Create(name)
		require.NoError(t, err)
		_, err = w.Write(data)
		require.NoError(t, err)
	}
	addEntry("meta.json", []byte(`{"worldName":"altis","displayName":"Altis","worldSize":1000}`))
	addEntry("sat/0/0.png", []byte{
		0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
		0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
		0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
		0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
		0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54,
		0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01,
		0x0d, 0x0a, 0x2d, 0xb4,
		0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44,
		0xae, 0x42, 0x60, 0x82,
	})
	var gzBuf bytes.Buffer
	gzw := gzip.NewWriter(&gzBuf)
	_, err = gzw.Write([]byte(`[{"type":"Feature","geometry":{"type":"Point","coordinates":[10,10]},"properties":{}}]`))
	require.NoError(t, err)
	require.NoError(t, gzw.Close())
	addEntry("geojson/roads.geojson.gz", gzBuf.Bytes())
	require.NoError(t, zw.Close())
	require.NoError(t, os.WriteFile(zipPath, zBuf.Bytes(), 0644))

	// Fail on second mkTempDir call (work tempDir)
	calls := 0
	mkTempDir = func(dir, pat string) (string, error) {
		calls++
		if calls == 2 {
			return "", errors.New("mktemp2 fail")
		}
		return os.MkdirTemp(dir, pat)
	}
	_, err = realRender(nil)(context.Background(), zipPath, t.TempDir(), fm)
	assert.ErrorContains(t, err, "create temp dir")
	mkTempDir = origMk

	// Full realRender success with stub .bat binaries
	stubBat := filepath.Join(t.TempDir(), "ok.bat")
	require.NoError(t, os.WriteFile(stubBat, []byte("@echo off\r\nexit /b 0\r\n"), 0755))
	tools := maptool.ToolSet{
		{Name: "gdal_translate", Found: true, Path: stubBat, Required: true},
		{Name: "pmtiles", Found: true, Path: stubBat, Required: true},
		{Name: "tippecanoe", Found: true, Path: stubBat, Required: true},
		{Name: "tile-join", Found: true, Path: stubBat, Required: true},
	}
	world, err := realRender(tools)(context.Background(), zipPath, t.TempDir(), chooseFormatter("json", &bytes.Buffer{}))
	require.NoError(t, err)
	assert.Equal(t, "altis", world)
}
