package maptool

import (
	"archive/zip"
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"image"
	"io"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type errWriteCloser struct {
	writeErr error
	closeErr error
}

func (e errWriteCloser) Write(p []byte) (int, error) {
	if e.writeErr != nil {
		return 0, e.writeErr
	}
	return len(p), nil
}

func (e errWriteCloser) Close() error { return e.closeErr }

func allFakeTools() ToolSet {
	names := []string{
		"gdal_translate", "gdaldem", "gdal_contour", "gdaladdo", "gdalinfo", "gdalbuildvrt",
		"gdal_calc.py", "gdal_fillnodata.py", "tippecanoe", "tile-join", "pmtiles",
	}
	ts := make(ToolSet, 0, len(names))
	for _, n := range names {
		ts = append(ts, Tool{Name: n, Found: true, Path: "/fake/" + n, Required: true})
	}
	return ts
}

func writeTestTool(t *testing.T, dir, name, posix, batch string) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		name += ".bat"
		posix = "@echo off\r\n" + batch
	} else {
		posix = "#!/bin/sh\n" + posix
	}
	path := filepath.Join(dir, name)
	require.NoError(t, os.WriteFile(path, []byte(posix), 0755))
	return path
}

func TestRunCmd_DirectExecution(t *testing.T) {
	dir := t.TempDir()
	ok := writeTestTool(t, dir, "ok", "echo ok\n", "echo ok\r\n")
	assert.NoError(t, runCmd(context.Background(), ok))
	assert.NoError(t, runCmdDir(context.Background(), dir, ok))

	fail := writeTestTool(t, dir, "fail", "echo failmsg\nexit 1\n", "echo failmsg\r\nexit /b 1\r\n")
	assert.ErrorContains(t, runCmd(context.Background(), fail), "failmsg")
	assert.ErrorContains(t, runCmdDir(context.Background(), dir, fail), "failmsg")
}

func TestStages_WithMockRunCmd(t *testing.T) {
	origHook := runCmdHook
	t.Cleanup(func() { runCmdHook = origHook })

	// Create a valid dem.asc.gz
	inDir := t.TempDir()
	demGz := filepath.Join(inDir, "dem.asc.gz")
	f, err := os.Create(demGz)
	require.NoError(t, err)
	gw := gzip.NewWriter(f)
	_, err = gw.Write([]byte("ncols 4\nnrows 4\nxllcorner 0\nyllcorner 0\ncellsize 10\nNODATA_value -9999\n1 2 3 4\n5 6 7 8\n-1 0 1 2\n3 4 5 6\n"))
	require.NoError(t, err)
	require.NoError(t, gw.Close())
	require.NoError(t, f.Close())

	outDir := t.TempDir()
	tmpDir := t.TempDir()
	job := &Job{
		ID:        "j1",
		WorldName: "altis",
		WorldSize: 40,
		InputPath: inDir,
		OutputDir: outDir,
		TempDir:   tmpDir,
		SubDirs:   true,
	}
	require.NoError(t, os.MkdirAll(job.TilesOutputDir(), 0755))

	// Hook that creates any expected output file path if needed
	runCmdHook = func(_ context.Context, _ string, name string, args ...string) error {
		for _, a := range args {
			if strings.HasSuffix(a, "-filled.tif") {
				_ = os.WriteFile(a, []byte("tif"), 0644)
			}
		}
		return nil
	}

	tools := allFakeTools()
	ctx := context.Background()

	// BuildGradMehPipeline returns a non-nil pipeline
	p := BuildGradMehPipeline(tools)
	require.NotNil(t, p)

	// 1. PrepareDEMStage
	require.NoError(t, NewPrepareDEMStage(tools).Run(ctx, job))
	assert.NotEmpty(t, job.DEMPath)
	require.NotNil(t, job.DEMGrid)

	// 2. WritePlaybackDEMStage (cancelled + success)
	cCtx, cancel := context.WithCancel(ctx)
	cancel()
	assert.Error(t, NewWritePlaybackDEMStage().Run(cCtx, job))
	require.NoError(t, NewWritePlaybackDEMStage().Run(ctx, job))
	assert.True(t, job.HasDem)

	// 3. Satellite tiles stage
	job.SatImage = filepath.Join(tmpDir, "satellite.vrt")
	job.ImageSize = 1024
	require.NoError(t, NewGenerateSatellitePMTilesStage(tools).Run(ctx, job))

	// 4. Heightmap stage
	require.NoError(t, NewGenerateHeightmapStage(tools).Run(ctx, job))
	assert.True(t, job.HasHeightmap)

	// 5. Hillshade + Bathymetry stages
	require.NoError(t, NewGenerateHillshadeStage(tools).Run(ctx, job))
	assert.True(t, job.HasHillshade)
	require.NoError(t, NewGenerateBathymetryStage(tools).Run(ctx, job))
	assert.True(t, job.HasBathymetry)

	// 6. ColorRelief stage
	require.NoError(t, NewGenerateColorReliefStage(tools).Run(ctx, job))
	assert.True(t, job.HasColorRelief)

	// 7. Contours stage
	require.NoError(t, NewGenerateContoursStage(tools).Run(ctx, job))
	assert.NotEmpty(t, job.ContourFiles)
	assert.NotEmpty(t, job.SeaFile)

	// 8. Vector tiles stage (with both icons and non-icons layers)
	job.LayerFiles = []LayerFile{
		{Name: "bush", Path: filepath.Join(tmpDir, "bush.geojson")},
		{Name: "roads", Path: filepath.Join(tmpDir, "roads.geojson")},
	}
	require.NoError(t, NewGradMehVectorTilesStage(tools).Run(ctx, job))
	assert.True(t, job.HasVector)
}

func TestVectorLayerZoomAndTileBudget(t *testing.T) {
	original := runCmdHook
	t.Cleanup(func() { runCmdHook = original })
	var mu sync.Mutex
	calls := make(map[string][]string)
	runCmdHook = func(_ context.Context, _ string, name string, args ...string) error {
		if filepath.Base(name) == "tippecanoe" {
			for _, arg := range args {
				if layer, ok := strings.CutPrefix(arg, "--layer="); ok {
					mu.Lock()
					calls[layer] = slices.Clone(args)
					mu.Unlock()
				}
			}
		}
		return nil
	}

	for _, minZoom := range []int{8, 17} {
		layers := []LayerFile{{Name: "rock"}, {Name: "tree"}, {Name: "contours05"}, {Name: "contours10"}, {Name: "contours50"}, {Name: "house"}}
		job := &Job{WorldName: "synthetic", TempDir: t.TempDir(), OutputDir: t.TempDir(), MinZoom: minZoom, LayerFiles: layers}
		require.NoError(t, NewGradMehVectorTilesStage(allFakeTools()).Run(context.Background(), job))
		vectorMin, _ := VectorTileZoom(minZoom)
		for layer, floor := range map[string]int{"rock": 15, "tree": 15, "contours05": 14, "contours10": 12, "contours50": 10, "house": vectorMin} {
			assert.Contains(t, calls[layer], fmt.Sprintf("--minimum-zoom=%d", max(vectorMin, floor)), "%s", layer)
			if layer == "rock" {
				assert.Contains(t, calls[layer], "--no-tile-size-limit", "%s", layer)
			} else {
				assert.Contains(t, calls[layer], "--maximum-tile-bytes=2000000", "%s", layer)
			}
		}
	}
}

func TestStages_ErrorBranches(t *testing.T) {
	origHook := runCmdHook
	t.Cleanup(func() { runCmdHook = origHook })

	ctx := context.Background()
	emptyTools := ToolSet{}
	allTools := allFakeTools()

	// Empty job (no DEM)
	emptyJob := &Job{TempDir: t.TempDir(), OutputDir: t.TempDir(), WorldName: "w"}
	assert.Error(t, NewPrepareDEMStage(allTools).Run(ctx, emptyJob))
	assert.Error(t, NewWritePlaybackDEMStage().Run(ctx, emptyJob))
	assert.Error(t, NewGenerateHeightmapStage(allTools).Run(ctx, emptyJob))
	assert.Error(t, NewGenerateHillshadeStage(allTools).Run(ctx, emptyJob))
	assert.Error(t, NewGenerateBathymetryStage(allTools).Run(ctx, emptyJob))
	assert.Error(t, NewGenerateColorReliefStage(allTools).Run(ctx, emptyJob))
	assert.Error(t, NewGenerateContoursStage(allTools).Run(ctx, emptyJob))

	// Missing tools
	demJob := &Job{
		DEMPath:   filepath.Join(t.TempDir(), "dem.tif"),
		DEMGrid:   &DEMGrid{Cols: 2, Rows: 2, CellSize: 10, Data: []float32{1, 2, 3, 4}},
		TempDir:   t.TempDir(),
		OutputDir: t.TempDir(),
		WorldName: "w",
		WorldSize: 20,
	}
	assert.Error(t, NewGenerateSatellitePMTilesStage(emptyTools).Run(ctx, demJob))
	assert.Error(t, NewGenerateHeightmapStage(emptyTools).Run(ctx, demJob))
	assert.Error(t, NewGenerateHillshadeStage(emptyTools).Run(ctx, demJob))
	assert.Error(t, NewGenerateBathymetryStage(emptyTools).Run(ctx, demJob))
	assert.Error(t, NewGenerateColorReliefStage(emptyTools).Run(ctx, demJob))
	assert.Error(t, NewGenerateContoursStage(emptyTools).Run(ctx, demJob))
	assert.Error(t, NewGradMehVectorTilesStage(emptyTools).Run(ctx, demJob))

	// runCmdHook returns error for all external commands
	runCmdHook = func(context.Context, string, string, ...string) error {
		return errors.New("cmd boom")
	}
	assert.Error(t, NewGenerateSatellitePMTilesStage(allTools).Run(ctx, demJob))
	assert.Error(t, NewGenerateHeightmapStage(allTools).Run(ctx, demJob))
	assert.Error(t, NewGenerateHillshadeStage(allTools).Run(ctx, demJob))
	assert.Error(t, NewGenerateBathymetryStage(allTools).Run(ctx, demJob))
	assert.Error(t, NewGenerateColorReliefStage(allTools).Run(ctx, demJob))
	assert.Error(t, NewGenerateContoursStage(allTools).Run(ctx, demJob))
	assert.Error(t, NewGradMehVectorTilesStage(allTools).Run(ctx, demJob))

	// A failed overview build must not leave a single-zoom archive behind.
	runCmdHook = func(_ context.Context, _ string, name string, _ ...string) error {
		if strings.Contains(name, "gdaladdo") {
			return errors.New("addo warn")
		}
		return nil
	}
	assert.Error(t, NewGenerateHeightmapStage(allTools).Run(ctx, demJob))
	assert.Error(t, NewGenerateColorReliefStage(allTools).Run(ctx, demJob))
	assert.Error(t, NewGenerateBathymetryStage(allTools).Run(ctx, demJob))
	assert.Error(t, NewGenerateHillshadeStage(allTools).Run(ctx, demJob))
}

type failAfterWriter struct {
	limit int
	n     int
}

func (w *failAfterWriter) Write(p []byte) (int, error) {
	if w.n+len(p) > w.limit {
		return 0, errors.New("write limit")
	}
	w.n += len(p)
	return len(p), nil
}

func TestMaptool_RemainingBranches(t *testing.T) {
	origHook := runCmdHook
	t.Cleanup(func() { runCmdHook = origHook })

	ctx := context.Background()
	allTools := allFakeTools()

	// 1. dem_playback.go: downsampleDEM, clamping, writer errors, writePlaybackDEMJob errors
	big := &DEMGrid{
		Cols:     playbackDEMMaxDim + 5,
		Rows:     playbackDEMMaxDim + 10,
		CellSize: 10,
		Data:     make([]float32, (playbackDEMMaxDim+5)*(playbackDEMMaxDim+10)),
	}
	ds := downsampleDEM(big, playbackDEMMaxDim)
	assert.LessOrEqual(t, ds.Cols, playbackDEMMaxDim)
	assert.LessOrEqual(t, ds.Rows, playbackDEMMaxDim)

	clampGrid := &DEMGrid{Cols: 2, Rows: 1, CellSize: 10, Data: []float32{-5000, 5000}}
	for _, limit := range []int{0, 8, 12, 16, 20, 24, 28, 32} {
		assert.Error(t, encodePlaybackDEM(&failAfterWriter{limit: limit}, clampGrid, 100))
	}

	fileAsDir := filepath.Join(t.TempDir(), "file")
	require.NoError(t, os.WriteFile(fileAsDir, []byte("x"), 0644))
	assert.Error(t, writePlaybackDEMJob(&Job{DEMGrid: clampGrid, OutputDir: fileAsDir, SubDirs: true}))
	demBinAsDir := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(demBinAsDir, "tiles", "dem.bin.gz"), 0755))
	assert.Error(t, writePlaybackDEMJob(&Job{DEMGrid: clampGrid, OutputDir: demBinAsDir, SubDirs: true}))

	// 2. dem_pipeline.go: decompressGz errors, gdal_translate missing, fillnodata warning & rename warning
	assert.Error(t, decompressGz(filepath.Join(t.TempDir(), "missing.gz"), filepath.Join(t.TempDir(), "out")))
	badGz := filepath.Join(t.TempDir(), "bad.gz")
	require.NoError(t, os.WriteFile(badGz, []byte("not-gz"), 0644))
	assert.Error(t, decompressGz(badGz, filepath.Join(t.TempDir(), "out")))

	inDir := t.TempDir()
	demGz := filepath.Join(inDir, "dem.asc.gz")
	f, err := os.Create(demGz)
	require.NoError(t, err)
	gw := gzip.NewWriter(f)
	_, err = gw.Write([]byte("ncols 2\nnrows 2\nxllcorner 0\nyllcorner 0\ncellsize 10\nNODATA_value -9999\n1 2\n3 4\n"))
	require.NoError(t, err)
	require.NoError(t, gw.Close())
	require.NoError(t, f.Close())

	// Missing gdal_translate
	assert.Error(t, NewPrepareDEMStage(ToolSet{}).Run(ctx, &Job{InputPath: inDir, TempDir: t.TempDir()}))
	// fillnodata fails (warning logged), and succeeds without creating -filled.tif (rename warning logged)
	runCmdHook = func(_ context.Context, _ string, name string, _ ...string) error {
		if strings.Contains(name, "gdal_fillnodata") {
			return errors.New("fill warn")
		}
		return nil
	}
	assert.NoError(t, NewPrepareDEMStage(allTools).Run(ctx, &Job{InputPath: inDir, TempDir: t.TempDir()}))
	runCmdHook = func(context.Context, string, string, ...string) error { return nil }
	assert.NoError(t, NewPrepareDEMStage(allTools).Run(ctx, &Job{InputPath: inDir, TempDir: t.TempDir()}))

	// 3. hillshade.go: without gdal_calc, missing tools, and step-by-step failures
	demJob := &Job{
		DEMPath:   filepath.Join(t.TempDir(), "dem.tif"),
		DEMGrid:   clampGrid,
		TempDir:   t.TempDir(),
		OutputDir: t.TempDir(),
		WorldName: "w",
		WorldSize: 20,
		SubDirs:   true,
	}
	require.NoError(t, os.MkdirAll(demJob.TilesOutputDir(), 0755))

	noCalcTools := ToolSet{
		{Name: "gdal_translate", Found: true, Path: "gt"},
		{Name: "gdaldem", Found: true, Path: "gd"},
		{Name: "pmtiles", Found: true, Path: "pm"},
		{Name: "gdalbuildvrt", Found: true, Path: "gv"},
		{Name: "gdaladdo", Found: true, Path: "gdaladdo"},
		{Name: "gdalinfo", Found: true, Path: "gdalinfo"},
	}
	assert.NoError(t, NewGenerateHillshadeStage(noCalcTools).Run(ctx, demJob))

	noBuildVrt := ToolSet{
		{Name: "gdal_translate", Found: true, Path: "gt"},
		{Name: "gdaldem", Found: true, Path: "gd"},
		{Name: "pmtiles", Found: true, Path: "pm"},
	}
	assert.Error(t, NewGenerateHillshadeStage(noBuildVrt).Run(ctx, demJob))

	// Step-by-step runCmd failures in hillshade and rasterToPMTiles
	for _, failTarget := range []string{"hillshade", "255-A", "-separate", "colorinterp_4", "pm"} {
		target := failTarget
		calls := 0
		runCmdHook = func(_ context.Context, _ string, name string, args ...string) error {
			calls++
			joined := name + " " + strings.Join(args, " ")
			if target == "pm" {
				if strings.Contains(name, "pmtiles") {
					return errors.New("step fail")
				}
				return nil
			}
			if strings.Contains(joined, target) {
				return errors.New("step fail")
			}
			return nil
		}
		assert.Error(t, NewGenerateHillshadeStage(allTools).Run(ctx, demJob))
	}

	// 4. colorrelief, heightmap, satellite, contours_gdal, vector error branches
	runCmdHook = func(_ context.Context, _ string, name string, _ ...string) error {
		if name == "pm" || strings.Contains(name, "pmtiles") {
			return errors.New("pmtiles fail")
		}
		return nil
	}
	assert.Error(t, NewGenerateColorReliefStage(allTools).Run(ctx, demJob))
	assert.Error(t, NewGenerateHeightmapStage(allTools).Run(ctx, demJob))
	assert.Error(t, NewGenerateSatellitePMTilesStage(allTools).Run(ctx, demJob))
	assert.Error(t, NewGenerateBathymetryStage(allTools).Run(ctx, demJob))

	// Missing pmtiles / gdal_translate / gdaldem
	onlyTranslate := ToolSet{{Name: "gdal_translate", Found: true, Path: "gt"}}
	assert.Error(t, NewGenerateSatellitePMTilesStage(onlyTranslate).Run(ctx, demJob))
	assert.Error(t, NewGenerateHeightmapStage(onlyTranslate).Run(ctx, demJob))
	assert.Error(t, NewGenerateColorReliefStage(ToolSet{{Name: "gdaldem", Found: true, Path: "gd"}}).Run(ctx, demJob))
	assert.Error(t, NewGenerateColorReliefStage(ToolSet{{Name: "gdaldem", Found: true, Path: "gd"}, {Name: "gdal_translate", Found: true, Path: "gt"}}).Run(ctx, demJob))

	// File blocking TempDir for colorrelief / contours / heightmap / vector / satellite
	assert.Error(t, NewGenerateColorReliefStage(allTools).Run(ctx, &Job{DEMPath: "x", TempDir: fileAsDir}))
	assert.Error(t, NewGenerateContoursStage(allTools).Run(ctx, &Job{DEMPath: "x", TempDir: fileAsDir}))
	assert.Error(t, NewGenerateHeightmapStage(allTools).Run(ctx, &Job{DEMPath: "x", DEMGrid: clampGrid, TempDir: fileAsDir}))
	assert.Error(t, NewGenerateSatellitePMTilesStage(allTools).Run(ctx, &Job{OutputDir: fileAsDir, SubDirs: true, WorldSize: 100, ImageSize: 100}))

	// 5. vector.go: ProcessGeoJSON with ContourFiles, tippecanoe warning + pmtiles error
	vIn := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(vIn, "geojson"), 0755))
	rf, err := os.Create(filepath.Join(vIn, "geojson", "roads.geojson.gz"))
	require.NoError(t, err)
	rgw := gzip.NewWriter(rf)
	_, err = rgw.Write([]byte(`[{"type":"Feature","geometry":{"type":"Point","coordinates":[0,0]},"properties":{}}]`))
	require.NoError(t, err)
	require.NoError(t, rgw.Close())
	require.NoError(t, rf.Close())
	vJob := &Job{
		InputPath:    vIn,
		TempDir:      t.TempDir(),
		OutputDir:    t.TempDir(),
		WorldName:    "altis",
		SubDirs:      true,
		ContourFiles: map[string]string{"10": filepath.Join(t.TempDir(), "c10.geojson")},
	}
	require.NoError(t, os.MkdirAll(vJob.TilesOutputDir(), 0755))
	require.NoError(t, NewProcessGeoJSONStage().Run(ctx, vJob))
	assert.Contains(t, vJob.VectorLayers, "contours10")

	// Missing tools in NewGradMehVectorTilesStage
	assert.Error(t, NewGradMehVectorTilesStage(ToolSet{{Name: "tippecanoe", Found: true, Path: "tp"}}).Run(ctx, vJob))
	assert.Error(t, NewGradMehVectorTilesStage(ToolSet{{Name: "tippecanoe", Found: true, Path: "tp"}, {Name: "pmtiles", Found: true, Path: "pm"}}).Run(ctx, vJob))
	assert.Error(t, NewGradMehVectorTilesStage(allTools).Run(ctx, &Job{TempDir: fileAsDir}))

	// tippecanoe fails for one layer (warning) then pmtiles fails
	vJob.LayerFiles = []LayerFile{{Name: "roads", Path: "roads.geojson"}}
	runCmdHook = func(_ context.Context, _ string, name string, _ ...string) error {
		if strings.Contains(name, "tippecanoe") || strings.Contains(name, "pmtiles") {
			return errors.New("fail")
		}
		return nil
	}
	assert.Error(t, NewGradMehVectorTilesStage(allTools).Run(ctx, vJob))

	// 6. worldmeta.go: unsafe worldName
	assert.False(t, isSafeWorldName(""))
	assert.False(t, isSafeWorldName("."))
	assert.False(t, isSafeWorldName(".."))
	assert.False(t, isSafeWorldName("a/b"))
	assert.False(t, isSafeWorldName("bad!name"))
	badMetaDir := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(badMetaDir, "meta.json"), []byte(`{"worldName":"../evil","worldSize":100}`), 0644))
	_, err = ReadGradMehMeta(badMetaDir)
	assert.ErrorContains(t, err, "not a safe directory name")

	// 7. zip.go: ExtractZip MkdirAll / Create / corrupt deflate errors
	zipFile := filepath.Join(t.TempDir(), "t.zip")
	zf, err := os.Create(zipFile)
	require.NoError(t, err)
	zw := zip.NewWriter(zf)
	w, err := zw.Create("sub/file.txt")
	require.NoError(t, err)
	_, err = w.Write([]byte("hello"))
	require.NoError(t, err)
	require.NoError(t, zw.Close())
	require.NoError(t, zf.Close())

	destBlocked := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(destBlocked, "sub"), []byte("file"), 0644))
	assert.Error(t, ExtractZip(zipFile, destBlocked))

	destBlockedFile := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(destBlockedFile, "sub", "file.txt"), 0755))
	assert.Error(t, ExtractZip(zipFile, destBlockedFile))

	// 8. sprite.go, restyle.go, metadata.go, tools.go, jobmanager.go
	spriteDir := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(spriteDir, "sprite.json"), 0755))
	assert.Error(t, WriteSpriteFiles(spriteDir))
	spriteDir2 := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(spriteDir2, "sprite.png"), 0755))
	assert.Error(t, WriteSpriteFiles(spriteDir2))

	restyleDir := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(restyleDir, "w", "styles", "topo.json"), 0755))
	require.NoError(t, os.WriteFile(filepath.Join(restyleDir, "w", "map.json"), []byte(`{"worldSize":100}`), 0644))
	assert.Error(t, RestyleWorld(restyleDir, "w"))

	// DetectTools with a fake tool on PATH
	binDir := t.TempDir()
	stub := writeTestTool(t, binDir, "pmtiles", "exit 0\n", "exit /b 0\r\n")
	t.Setenv("PATH", binDir)
	detected := DetectTools()
	pm, ok := detected.FindTool("pmtiles")
	require.True(t, ok)
	assert.True(t, pm.Found)
	assert.Equal(t, stub, pm.Path)

	// NewGenerateStylesStage & NewGenerateGradMehMetadataStage write errors
	stylesBlocked := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(stylesBlocked, "styles", "topo.json"), 0755))
	assert.Error(t, NewGenerateStylesStage().Run(ctx, &Job{OutputDir: stylesBlocked, SubDirs: true, WorldSize: 100}))
	metaBlocked := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(metaBlocked, "meta.json"), 0755))
	assert.Error(t, NewGenerateGradMehMetadataStage().Run(ctx, &Job{OutputDir: metaBlocked, WorldName: "w", WorldSize: 100}))

	// JobManager processJob TempDir MkdirAll error
	jm := NewJobManager(t.TempDir(), func() *Pipeline { return &Pipeline{} })
	jm.processJob(ctx, &Job{ID: "j_err", OutputDir: t.TempDir(), TempDir: fileAsDir})
}

func TestMaptool_100PercentCoverage(t *testing.T) {
	ctx := context.Background()
	allTools := allFakeTools()
	origRun := runCmdHook
	defer func() { runCmdHook = origRun }()

	// colorrelief.go:82 (gdal_translate fails after gdaldem succeeds)
	runCmdHook = func(_ context.Context, _ string, name string, _ ...string) error {
		if strings.Contains(name, "gdal_translate") {
			return errors.New("translate fail")
		}
		return nil
	}
	crTmp := t.TempDir()
	crOut := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(crOut, "tiles"), 0755))
	assert.Error(t, NewGenerateColorReliefStage(allTools).Run(ctx, &Job{
		DEMPath: "dem.tif", TempDir: crTmp, OutputDir: crOut, SubDirs: true,
	}))

	// hillshade.go:51 (RasterToMBTiles fails inside rasterToPMTiles after earlier gdal_translate passes)
	runCmdHook = func(_ context.Context, _ string, name string, args ...string) error {
		if strings.Contains(name, "gdal_translate") && strings.Contains(strings.Join(args, " "), "hillshade.mbtiles") {
			return errors.New("translate mbtiles fail")
		}
		return nil
	}
	assert.Error(t, NewGenerateHillshadeStage(allTools).Run(ctx, &Job{
		DEMPath: "dem.tif", TempDir: t.TempDir(), OutputDir: crOut, SubDirs: true,
	}))

	// dem.go:146 (blank line inside grid data)
	grid, err := ParseASCGrid(strings.NewReader("ncols 2\nnrows 2\nxllcorner 0\nyllcorner 0\ncellsize 10\nnodata_value -9999\n1 2\n\n3 4\n"))
	require.NoError(t, err)
	assert.Equal(t, 4, len(grid.Data))

	// dem_pipeline.go:28, 35, 69, 114
	runCmdHook = func(_ context.Context, _ string, name string, _ ...string) error {
		return errors.New("gdal_translate fail")
	}
	demInBadGz := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(demInBadGz, "dem.asc.gz"), []byte("not gz"), 0644))
	assert.Error(t, NewPrepareDEMStage(allTools).Run(ctx, &Job{InputPath: demInBadGz, TempDir: t.TempDir()}))

	demInBadAsc := t.TempDir()
	var badAscBuf bytes.Buffer
	gzw := gzip.NewWriter(&badAscBuf)
	_, err = gzw.Write([]byte("invalid asc"))
	require.NoError(t, err)
	require.NoError(t, gzw.Close())
	require.NoError(t, os.WriteFile(filepath.Join(demInBadAsc, "dem.asc.gz"), badAscBuf.Bytes(), 0644))
	assert.Error(t, NewPrepareDEMStage(allTools).Run(ctx, &Job{InputPath: demInBadAsc, TempDir: t.TempDir()}))

	demInValid := t.TempDir()
	var validAscBuf bytes.Buffer
	gzw2 := gzip.NewWriter(&validAscBuf)
	_, err = gzw2.Write([]byte("ncols 2\nnrows 2\nxllcorner 0\nyllcorner 0\ncellsize 10\nnodata_value -9999\n1 2\n3 4\n"))
	require.NoError(t, err)
	require.NoError(t, gzw2.Close())
	require.NoError(t, os.WriteFile(filepath.Join(demInValid, "dem.asc.gz"), validAscBuf.Bytes(), 0644))
	assert.Error(t, NewPrepareDEMStage(allTools).Run(ctx, &Job{InputPath: demInValid, TempDir: t.TempDir()}))

	// decompressGz truncated body -> io.Copy error
	truncGz := filepath.Join(t.TempDir(), "trunc.gz")
	require.NoError(t, os.WriteFile(truncGz, validAscBuf.Bytes()[:len(validAscBuf.Bytes())-4], 0644))
	assert.Error(t, decompressGz(truncGz, filepath.Join(t.TempDir(), "out.asc")))

	// dem_playback.go:65, 134
	tallGrid := &DEMGrid{Cols: 20, Rows: 40, CellSize: 10, Data: make([]float32, 20*40)}
	tallGrid.Data[0] = 5000 // > 3276.7 -> clamps to 32767
	ds := downsampleDEM(tallGrid, 10)
	assert.Equal(t, 10, ds.Rows)
	assert.Equal(t, 5, ds.Cols)
	require.NoError(t, encodePlaybackDEM(io.Discard, tallGrid, 200))

	// geojson.go:39 (NaN coordinate fails json.Marshal)
	assert.Error(t, WriteGeoJSON(filepath.Join(t.TempDir(), "nan.geojson"), FeatureCollection{
		Type:     "FeatureCollection",
		Features: []Feature{{Type: "Feature", Geometry: Geometry{Type: "Point", Coordinates: math.NaN()}}},
	}))

	// heightmap.go:46, 88
	negGrid := &DEMGrid{Cols: 1, Rows: 1, CellSize: 10, Data: []float32{-20000}}
	assert.NoError(t, encodeTerrainRGB(negGrid, filepath.Join(t.TempDir(), "neg.png")))
	hmTmp := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(hmTmp, "heightmap.vrt"), 0755))
	assert.Error(t, NewGenerateHeightmapStage(allTools).Run(ctx, &Job{
		DEMPath: "dem.tif", DEMGrid: negGrid, TempDir: hmTmp, WorldSize: 100,
	}))

	// restyle.go:78-79
	rsDir := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(rsDir, "w", "styles", "topo.json"), 0755))
	require.NoError(t, os.WriteFile(filepath.Join(rsDir, "w", "meta.json"), []byte(`{"worldName":"w","featureLayers":["roads"]}`), 0644))
	assert.Error(t, RestyleWorld(rsDir, "w"))

	// satellite.go:51, 128, 224, 230
	assert.Error(t, NewGradMehSatelliteStage().Run(ctx, &Job{InputPath: t.TempDir(), TempDir: t.TempDir()}))
	satIn := t.TempDir()
	satTileDir := filepath.Join(satIn, "sat", "0")
	require.NoError(t, os.MkdirAll(satTileDir, 0755))
	require.NoError(t, os.WriteFile(filepath.Join(satTileDir, "0.png"), func() []byte {
		var b bytes.Buffer
		img := image.NewNRGBA(image.Rect(0, 0, 2, 2))
		_ = os.WriteFile(filepath.Join(t.TempDir(), "noop"), nil, 0644)
		_ = img
		// 1x1 valid PNG header via sprite or png.Encode
		return b.Bytes()
	}(), 0644))
	// Write a real 1x1 PNG to sat/0/0.png
	png1x1 := []byte{
		0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
		0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
		0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
		0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
		0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54,
		0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01,
		0x0d, 0x0a, 0x2d, 0xb4,
		0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44,
		0xae, 0x42, 0x60, 0x82,
	}
	require.NoError(t, os.WriteFile(filepath.Join(satTileDir, "0.png"), png1x1, 0644))
	satTmp := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(satTmp, "satellite.vrt"), 0755))
	assert.Error(t, NewGradMehSatelliteStage().Run(ctx, &Job{InputPath: satIn, TempDir: satTmp, WorldSize: 100}))

	origSatReadDir, origSatAbs := satReadDir, satAbsPath
	satReadDir = func(string) ([]os.DirEntry, error) { return nil, errors.New("readdir fail") }
	_, _, err = ScanGradMehSatTiles(filepath.Join(satIn, "sat"))
	assert.Error(t, err)
	satReadDir = origSatReadDir

	satAbsPath = func(string) (string, error) { return "", errors.New("abs fail") }
	require.NoError(t, BuildGradMehVRT(filepath.Join(t.TempDir(), "ok.vrt"), []SatTile{{X: 0, Y: 0, Width: 1, Height: 1, PNGPath: "0.png"}}, 1, 100))
	satAbsPath = origSatAbs

	// sprite.go:84, 88, 114, 149-171, 190, 202, 206
	_, err = loadIcon("does-not-exist.png")
	assert.Error(t, err)

	origReadIcon, origSpriteMarshal, origSpritePNG, origSpriteCreate := readIconFile, spriteMarshalIndent, spritePNGEncode, spriteCreate
	readIconFile = func(string) ([]byte, error) { return []byte("not png"), nil }
	_, err = loadIcon("tree.png")
	assert.Error(t, err)
	_, manifest := GenerateSprite(false)
	assert.Empty(t, manifest)
	readIconFile = origReadIcon

	spBytes, err := GenerateSpriteBytes()
	require.NoError(t, err)
	assert.Len(t, spBytes, 4)

	spriteMarshalIndent = func(any, string, string) ([]byte, error) { return nil, errors.New("marshal fail") }
	_, err = GenerateSpriteBytes()
	assert.Error(t, err)
	assert.Error(t, WriteSpriteFiles(t.TempDir()))
	spriteMarshalIndent = origSpriteMarshal

	spritePNGEncode = func(io.Writer, image.Image) error { return errors.New("png fail") }
	_, err = GenerateSpriteBytes()
	assert.Error(t, err)
	assert.Error(t, WriteSpriteFiles(t.TempDir()))
	spritePNGEncode = origSpritePNG

	spriteCreate = func(string) (io.WriteCloser, error) { return errWriteCloser{closeErr: errors.New("close fail")}, nil }
	assert.Error(t, WriteSpriteFiles(t.TempDir()))
	spriteCreate = origSpriteCreate

	// styles.go:1683 (layer with MaxZoom > 0 in buildVectorFeatureLayers)
	doc := GenerateStyleDocument(StyleConfig{VectorLayers: []string{"contours100"}}, StyleColorRelief)
	assert.NotNil(t, doc)

	// vector.go:134, 231, 287, 297, 345, 365, 400
	origVecCreate, origWalkGeo := vectorCreate, walkGeoJSON
	vIn := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(vIn, "geojson"), 0755))
	rf, err := os.Create(filepath.Join(vIn, "geojson", "roads.geojson.gz"))
	require.NoError(t, err)
	rgw := gzip.NewWriter(rf)
	_, err = rgw.Write([]byte(`[{"type":"Feature","geometry":{"type":"Point","coordinates":[0,0]},"properties":{}}]`))
	require.NoError(t, err)
	require.NoError(t, rgw.Close())
	require.NoError(t, rf.Close())

	vectorCreate = func(string) (io.WriteCloser, error) { return errWriteCloser{writeErr: errors.New("write fail")}, nil }
	assert.Error(t, ProcessGeoJSONGz(filepath.Join(vIn, "geojson", "roads.geojson.gz"), filepath.Join(t.TempDir(), "o.geojson")))
	vectorCreate = origVecCreate

	walkGeoJSON = func(string, filepath.WalkFunc) error { return errors.New("walk fail") }
	assert.Error(t, NewProcessGeoJSONStage().Run(ctx, &Job{InputPath: vIn, TempDir: t.TempDir()}))
	walkGeoJSON = origWalkGeo

	vFallbackBad := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(vFallbackBad, "dem.asc.gz"), []byte("bad"), 0644))
	assert.Error(t, NewProcessGeoJSONStage().Run(ctx, &Job{InputPath: vFallbackBad, TempDir: t.TempDir()}))

	vFallbackDir := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(vFallbackDir, "dem.asc.gz"), func() []byte {
		var b bytes.Buffer
		w := gzip.NewWriter(&b)
		_, _ = w.Write([]byte("ncols 2\nnrows 2\nxllcorner 0\nyllcorner 0\ncellsize 10\nnodata_value -9999\n5 15\n15 5\n"))
		_ = w.Close()
		return b.Bytes()
	}(), 0644))
	vFallbackTmp := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(vFallbackTmp, "vector", "contours.geojson"), 0755))
	assert.Error(t, NewProcessGeoJSONStage().Run(ctx, &Job{InputPath: vFallbackDir, TempDir: vFallbackTmp}))

	// vector/mbtiles blocked by file
	vecTmpBlocked := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(vecTmpBlocked, "vector"), 0755))
	require.NoError(t, os.WriteFile(filepath.Join(vecTmpBlocked, "vector", "mbtiles"), []byte("x"), 0644))
	assert.Error(t, NewGradMehVectorTilesStage(allTools).Run(ctx, &Job{
		TempDir: vecTmpBlocked, LayerFiles: []LayerFile{{Name: "tree", Path: "t.geojson"}},
	}))

	// icons layer + tile-join failure
	runCmdHook = func(_ context.Context, _ string, name string, _ ...string) error {
		if strings.Contains(name, "tile-join") {
			return errors.New("join fail")
		}
		return nil
	}
	assert.Error(t, NewGradMehVectorTilesStage(allTools).Run(ctx, &Job{
		TempDir: t.TempDir(), OutputDir: t.TempDir(), WorldName: "w",
		LayerFiles: []LayerFile{{Name: "chapel", Path: "c.geojson"}},
	}))

	// zip.go:44 (unsupported method), 52 (corrupt CRC), 71 (non-dir file in root)
	badZip := filepath.Join(t.TempDir(), "badmethod.zip")
	var zBuf bytes.Buffer
	zw := zip.NewWriter(&zBuf)
	zw.RegisterCompressor(99, func(w io.Writer) (io.WriteCloser, error) { return errWriteCloser{}, nil })
	fh := &zip.FileHeader{Name: "a.txt", Method: 99}
	ew, err := zw.CreateHeader(fh)
	require.NoError(t, err)
	_, err = ew.Write([]byte("hi"))
	require.NoError(t, err)
	require.NoError(t, zw.Close())
	require.NoError(t, os.WriteFile(badZip, zBuf.Bytes(), 0644))
	assert.Error(t, ExtractZip(badZip, t.TempDir()))

	// Corrupt compressed deflate payload to trigger io.Copy error
	var crcBuf bytes.Buffer
	zw2 := zip.NewWriter(&crcBuf)
	ew2, err := zw2.CreateHeader(&zip.FileHeader{Name: "b.txt", Method: zip.Deflate})
	require.NoError(t, err)
	_, err = ew2.Write([]byte("hello world zip content repeating repeating repeating data"))
	require.NoError(t, err)
	require.NoError(t, zw2.Close())
	rawZip := crcBuf.Bytes()
	idx := bytes.Index(rawZip, []byte("b.txt")) + len("b.txt")
	rawZip[idx] ^= 0xff
	rawZip[idx+1] ^= 0xff
	corruptZip := filepath.Join(t.TempDir(), "corrupt.zip")
	require.NoError(t, os.WriteFile(corruptZip, rawZip, 0644))
	assert.Error(t, ExtractZip(corruptZip, t.TempDir()))

	findDir := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(findDir, "readme.txt"), []byte("x"), 0644))
	_, err = FindGradMehDir(findDir)
	assert.Error(t, err)
}
