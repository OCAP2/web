package maptool

import (
	"bytes"
	"context"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sync"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestSampleSpan(t *testing.T) {
	assert.Equal(t, 1, sampleSpan(0))
	assert.Equal(t, 1, sampleSpan(0.4))
	assert.Equal(t, 10, sampleSpan(10.2))
	assert.Equal(t, 1024, sampleSpan(5000))
}

func TestClampMercatorLat(t *testing.T) {
	assert.Equal(t, maxMercatorLat, clampMercatorLat(90))
	assert.Equal(t, -maxMercatorLat, clampMercatorLat(-90))
	assert.Equal(t, 12.0, clampMercatorLat(12))
}

func TestSQLiteURI(t *testing.T) {
	assert.Contains(t, sqliteURI("C:/tmp/a.mbtiles"), "file:///C:/tmp/a.mbtiles")
	assert.Contains(t, sqliteURI("/tmp/a.mbtiles"), "file:///tmp/a.mbtiles")
	assert.Contains(t, sqliteDSN("relative.mbtiles"), "mode=rwc")
}

func TestWorldOverviewTiles(t *testing.T) {
	red := solid(t, 4, 4, color.NRGBA{R: 220, G: 10, B: 10, A: 255})
	tiles := composeTiles(red, worldAt(256), 8)
	cx, cy := worldAt(256).centerTile(8)
	tile := findTile(t, tiles, cx, cy)
	assert.True(t, hasOpaque(tile.img))
	_, _, _, a := tile.img.At(tileOpaquePoint(tile.img)).RGBA()
	assert.NotZero(t, a)

	// 18 degrees at z6 is wider than one 5.6-degree tile, and the world starts
	// on a tile boundary, so the overview has to cover more than one tile.
	wide := composeTiles(red, worldAt(2_000_000), 6)
	assert.Greater(t, len(wide), 1)
	wx, wy := worldAt(2_000_000).centerTile(6)
	findTile(t, wide, wx, wy)

	huge := composeTiles(red, worldAt(50_000_000), 0)
	assert.NotEmpty(t, huge)

	clear := solid(t, 2, 2, color.NRGBA{})
	stamped := composeTiles(clear, worldAt(256), 8)
	center := findTile(t, stamped, cx, cy)
	assert.True(t, hasOpaque(center.img), "a sub-pixel world still has to emit a visible sample")

	fromNil := composeTiles(nil, worldAt(256), 8)
	assert.True(t, hasOpaque(findTile(t, fromNil, cx, cy).img))
}

func TestRasterBounds(t *testing.T) {
	b, err := rasterBounds([]byte(`{"size":[4,2],"geoTransform":[-1,0.5,0,3,0,-0.25]}`))
	require.NoError(t, err)
	assert.Equal(t, geoBounds{west: -1, south: 2.5, east: 1, north: 3}, b)

	_, err = rasterBounds([]byte(`{`))
	require.ErrorContains(t, err, "parse gdalinfo JSON")
	_, err = rasterBounds([]byte(`{"size":[4,2]}`))
	require.ErrorContains(t, err, "no north-up georeference")
}

// A DEM grid may start west and south of the world's origin, which is also a
// tile corner at every zoom. Each quarter has to stay where it is on the ground
// whichever tiles the raster is split into.
func TestCoarseTilesKeepRasterPlacement(t *testing.T) {
	const west, south, size = -1000.0, -500.0, 12000.0
	bounds := geoBounds{
		west: west / metersPerDegree, south: south / metersPerDegree,
		east: (west + size) / metersPerDegree, north: (south + size) / metersPerDegree,
	}
	src := image.NewNRGBA(image.Rect(0, 0, 64, 64))
	quarter := func(east, north bool) color.NRGBA {
		c := color.NRGBA{R: 40, G: 40, B: 200, A: 255}
		if east {
			c.R = 240
		}
		if north {
			c.G = 240
		}
		return c
	}
	for y := range 64 {
		for x := range 64 {
			src.SetNRGBA(x, y, quarter(x >= 32, y < 32))
		}
	}

	for _, zoom := range []int{12, 11, 10, 9} {
		tiles := composeTiles(src, bounds, zoom)
		at := func(east, north float64) color.NRGBA {
			px, py := globalMercatorPixel(east/metersPerDegree, north/metersPerDegree, zoom)
			tx, ty := int(px)/tilePixels, int(py)/tilePixels
			return findTile(t, tiles, tx, ty).img.NRGBAAt(int(px)%tilePixels, int(py)%tilePixels)
		}
		for _, east := range []float64{-700, 3000, 7000, 10500} {
			for _, north := range []float64{-200, 3500, 7500, 11000} {
				want := quarter(east > west+size/2, north > south+size/2)
				assert.Equal(t, want, at(east, north), "z%d at %.0f m east, %.0f m north", zoom, east, north)
			}
		}
		// Nothing is painted past the raster's own edge.
		assert.Zero(t, at(-1700, 3500).A, "z%d west of the raster", zoom)
		assert.Zero(t, at(3000, 12500).A, "z%d north of the raster", zoom)
	}
}

func TestComposeTilesSkipsEmptySlivers(t *testing.T) {
	// 2 m west of the origin is far less than a pixel at z8, so the tile across
	// the boundary has nothing to show.
	bounds := geoBounds{west: -2.0 / metersPerDegree, south: 0, east: 0.1, north: 0.1}
	tiles := composeTiles(solid(t, 4, 4, color.NRGBA{R: 1, A: 255}), bounds, 8)
	require.Len(t, tiles, 1)
	assert.Equal(t, 128, tiles[0].x)
}

func TestScaleAndStampEdges(t *testing.T) {
	dst := image.NewNRGBA(image.Rect(0, 0, 4, 4))
	// image.Rect normalizes inverted corners, so the empty case is a rect that
	// misses the destination entirely.
	scaleInto(dst, solid(t, 2, 2, color.NRGBA{R: 1, A: 255}), 10, 10, 12, 12)
	assert.False(t, hasOpaque(dst))

	stampOpaque(dst, nil, 0, 0)
	assert.Equal(t, color.NRGBA{R: 80, G: 80, B: 80, A: 255}, dst.NRGBAAt(0, 0))
	stampOpaque(dst, solid(t, 1, 1, color.NRGBA{G: 40, A: 255}), 1, 1)
	assert.Equal(t, uint8(40), dst.NRGBAAt(1, 1).G)
}

func TestEncodeOverviewTiles(t *testing.T) {
	img := solid(t, 2, 2, color.NRGBA{B: 255, A: 255})
	pngBytes, err := defaultEncodeOverviewTile(img, "PNG")
	require.NoError(t, err)
	assert.True(t, isRasterImage(pngBytes))

	jpgBytes, err := defaultEncodeOverviewTile(img, "jpeg")
	require.NoError(t, err)
	assert.True(t, isRasterImage(jpgBytes))
	assert.Equal(t, byte(0xff), jpgBytes[0])

	_, err = defaultEncodeOverviewTile(nil, "PNG")
	require.Error(t, err)
	_, err = defaultEncodeOverviewTile(image.NewNRGBA(image.Rect(0, 0, 0, 0)), "PNG")
	require.Error(t, err)

	require.Error(t, writeRasterImage(failWriter{}, img, "PNG"))
	require.Error(t, writeRasterImage(failWriter{}, img, "JPG"))
	assert.False(t, isRasterImage(nil))
	assert.False(t, isRasterImage([]byte{0xff}))
	assert.False(t, isRasterImage([]byte("nope")))
}

func TestOpenMBTiles(t *testing.T) {
	dir := t.TempDir()
	_, err := openMBTiles(dir)
	require.Error(t, err)

	orig := sqliteDriverName
	sqliteDriverName = "ocap-not-a-sqlite-driver"
	t.Cleanup(func() { sqliteDriverName = orig })
	_, err = openSQLite(filepath.Join(dir, "missing-driver.mbtiles"))
	require.Error(t, err)
	sqliteDriverName = orig

	viewPath := filepath.Join(dir, "view.mbtiles")
	db, err := openSQLite(viewPath)
	require.NoError(t, err)
	_, err = db.Exec(`CREATE VIEW tiles AS SELECT 1 AS zoom_level`)
	require.NoError(t, err)
	require.NoError(t, db.Close())
	_, err = openMBTiles(viewPath)
	require.Error(t, err)

	probePath := filepath.Join(dir, "probe.mbtiles")
	db, err = openSQLite(probePath)
	require.NoError(t, err)
	require.NoError(t, db.Close())
	prevSQL := mbtilesTableCountSQL
	mbtilesTableCountSQL = `SELECT missing_column FROM sqlite_master`
	t.Cleanup(func() { mbtilesTableCountSQL = prevSQL })
	_, err = openMBTiles(probePath)
	require.Error(t, err)
	mbtilesTableCountSQL = prevSQL

	okPath := filepath.Join(dir, "ok.mbtiles")
	db, err = openMBTiles(okPath)
	require.NoError(t, err)
	require.NoError(t, db.Close())
	db, err = openMBTiles(okPath)
	require.NoError(t, err)
	require.NoError(t, db.Close())
}

func TestMBTilesZoomBookkeeping(t *testing.T) {
	path := filepath.Join(t.TempDir(), "zoom.mbtiles")
	db, err := openMBTiles(path)
	require.NoError(t, err)
	t.Cleanup(func() { db.Close() })

	require.NoError(t, setMinZoom(db, 8))
	var got string
	require.NoError(t, db.QueryRow(`SELECT value FROM metadata WHERE name='minzoom'`).Scan(&got))
	assert.Equal(t, "8", got)
	require.NoError(t, setMinZoom(db, 7))
	require.NoError(t, db.QueryRow(`SELECT value FROM metadata WHERE name='minzoom'`).Scan(&got))
	assert.Equal(t, "7", got)

	require.NoError(t, db.Close())
	require.Error(t, setMinZoom(db, 6))

	err = confirmOverviewDB(db, worldAt(256), 8)
	require.Error(t, err)
	assert.NotContains(t, err.Error(), "not a PNG")
}

func TestConfirmOverviewDB(t *testing.T) {
	path := filepath.Join(t.TempDir(), "confirm.mbtiles")
	db, err := openMBTiles(path)
	require.NoError(t, err)
	t.Cleanup(func() { db.Close() })

	err = confirmOverviewDB(db, worldAt(256), 8)
	require.ErrorContains(t, err, "missing tile")

	x, y := worldAt(256).centerTile(8)
	_, err = db.Exec(
		`INSERT INTO tiles (zoom_level, tile_column, tile_row, tile_data) VALUES (?, ?, ?, ?)`,
		8, x, tmsRow(8, y), []byte("nope"),
	)
	require.NoError(t, err)
	require.ErrorContains(t, confirmOverviewDB(db, worldAt(256), 8), "not a PNG or JPEG")

	pngBytes, err := defaultEncodeOverviewTile(solid(t, 1, 1, color.NRGBA{A: 255}), "PNG")
	require.NoError(t, err)
	require.NoError(t, upsertTile(db, 8, x, y, pngBytes))
	require.NoError(t, confirmOverviewDB(db, worldAt(256), 8))

	var row int
	require.NoError(t, db.QueryRow(`SELECT tile_row FROM tiles WHERE zoom_level=8 AND tile_column=?`, x).Scan(&row))
	assert.Equal(t, tmsRow(8, y), row)

	bare, err := openSQLite(filepath.Join(t.TempDir(), "bare.mbtiles"))
	require.NoError(t, err)
	t.Cleanup(func() { bare.Close() })
	require.Error(t, confirmOverviewDB(bare, worldAt(256), 8))
}

func TestStoreOverviewTiles(t *testing.T) {
	img := solid(t, 4, 4, color.NRGBA{R: 9, A: 255})
	orig := encodeOverviewTile
	encodeOverviewTile = func(image.Image, string) ([]byte, error) { return nil, assert.AnError }
	t.Cleanup(func() { encodeOverviewTile = orig })
	require.ErrorContains(t, storeOverviewTiles(nil, img, worldAt(256), 8, "PNG"), "encode coarse tile")
	encodeOverviewTile = orig

	path := filepath.Join(t.TempDir(), "bad.mbtiles")
	db, err := openSQLite(path)
	require.NoError(t, err)
	_, err = db.Exec(`CREATE TABLE tiles (zoom_level INTEGER); CREATE TABLE metadata (name TEXT, value TEXT)`)
	require.NoError(t, err)
	require.Error(t, storeOverviewTiles(db, img, worldAt(256), 8, "PNG"))
	require.NoError(t, db.Close())

	okPath := filepath.Join(t.TempDir(), "tiles.mbtiles")
	db, err = openMBTiles(okPath)
	require.NoError(t, err)
	require.NoError(t, storeOverviewTiles(db, img, worldAt(256), 8, "JPEG"))
	require.NoError(t, confirmOverviewDB(db, worldAt(256), 8))
	require.NoError(t, db.Close())
}

func TestRenderOverview(t *testing.T) {
	useCmdHook(t, func(_ context.Context, _ string, _ string, args ...string) error {
		if slices.Contains(args, "-outsize") {
			return assert.AnError
		}
		return nil
	})
	_, err := renderOverview(context.Background(), "gdal_translate", "in.png", "AVERAGE", worldAt(256), 8)
	require.Error(t, err)

	useCmdHook(t, func(_ context.Context, _ string, _ string, _ ...string) error { return nil })
	_, err = renderOverview(context.Background(), "gdal_translate", "in.png", "AVERAGE", worldAt(256), 8)
	require.ErrorContains(t, err, "read coarse overview")

	useCmdHook(t, func(_ context.Context, _ string, _ string, args ...string) error {
		return os.WriteFile(args[len(args)-1], []byte("not a png"), 0644)
	})
	_, err = renderOverview(context.Background(), "gdal_translate", "in.png", "AVERAGE", worldAt(256), 8)
	require.ErrorContains(t, err, "decode coarse overview")

	useCmdHook(t, func(_ context.Context, _ string, _ string, args ...string) error {
		return writeSolidPNG(args[len(args)-1])
	})
	scratch := t.TempDir()
	setTempDir(t, scratch)
	img, err := renderOverview(context.Background(), "gdal_translate", "in.png", "CUBIC", worldAt(256), 8)
	require.NoError(t, err)
	assert.NotNil(t, img)
	left, err := os.ReadDir(scratch)
	require.NoError(t, err)
	assert.Empty(t, left, "scratch files must not outlive the resample")

	setTempDir(t, filepath.Join(scratch, "missing"))
	_, err = renderOverview(context.Background(), "gdal_translate", "in.png", "CUBIC", worldAt(256), 8)
	require.ErrorContains(t, err, "create coarse overview scratch")
	w, h := overviewSampleSize(worldAt(256), 8)
	assert.Equal(t, 1, w)
	assert.Equal(t, 1, h)
}

// The render stages run in parallel in one process and reach the same zooms, so
// each archive must end up with the pixels of its own source.
func TestWriteCoarseOverviews_Concurrent(t *testing.T) {
	const worldSize, zoom = 256, 8
	sources := map[string]color.NRGBA{
		"satellite.png": {R: 255, A: 255},
		"relief.png":    {B: 255, A: 255},
	}

	// Hold every resample until all of them have written their output, so that
	// a shared scratch file would always be overwritten before it is read.
	var written sync.WaitGroup
	written.Add(len(sources))
	useCmdHook(t, func(_ context.Context, _ string, _ string, args ...string) error {
		defer written.Wait()
		defer written.Done()
		return writeColorPNG(args[len(args)-1], sources[args[len(args)-2]])
	})

	dir := t.TempDir()
	errs := make(map[string]error)
	var mu sync.Mutex
	var stages sync.WaitGroup
	for source := range sources {
		stages.Add(1)
		go func() {
			defer stages.Done()
			err := writeCoarseOverviews(context.Background(), "gt", source, filepath.Join(dir, source+".mbtiles"),
				"PNG", "AVERAGE", worldAt(worldSize), zoom, zoom)
			mu.Lock()
			defer mu.Unlock()
			errs[source] = err
		}()
	}
	stages.Wait()

	x, y := worldAt(worldSize).centerTile(zoom)
	for source, want := range sources {
		require.NoError(t, errs[source], source)
		db, err := openMBTiles(filepath.Join(dir, source+".mbtiles"))
		require.NoError(t, err)
		var blob []byte
		err = db.QueryRow(
			`SELECT tile_data FROM tiles WHERE zoom_level=? AND tile_column=? AND tile_row=?`,
			zoom, x, tmsRow(zoom, y),
		).Scan(&blob)
		require.NoError(t, db.Close())
		require.NoError(t, err)
		img, err := png.Decode(bytes.NewReader(blob))
		require.NoError(t, err)
		tile, ok := img.(*image.NRGBA)
		require.True(t, ok, "%s tile decoded as %T", source, img)
		assert.Equal(t, want, tile.NRGBAAt(tileOpaquePoint(tile)), source)
	}
}

func TestWriteCoarseOverviews(t *testing.T) {
	err := writeCoarseOverviews(context.Background(), "gt", "in", t.TempDir(), "PNG", "AVERAGE", worldAt(256), 8, 8)
	require.Error(t, err)

	useCmdHook(t, func(_ context.Context, _ string, _ string, args ...string) error {
		if slices.Contains(args, "-outsize") {
			return assert.AnError
		}
		return nil
	})
	path := filepath.Join(t.TempDir(), "render.mbtiles")
	err = writeCoarseOverviews(context.Background(), "gt", "in", path, "PNG", "AVERAGE", worldAt(256), 8, 8)
	require.ErrorContains(t, err, "render coarse zoom z8")

	useCmdHook(t, func(_ context.Context, _ string, _ string, args ...string) error {
		if slices.Contains(args, "-outsize") {
			return writeSolidPNG(args[len(args)-1])
		}
		return nil
	})
	blocked := filepath.Join(t.TempDir(), "blocked.mbtiles")
	db, err := openMBTiles(blocked)
	require.NoError(t, err)
	_, err = db.Exec(`CREATE TRIGGER block_meta BEFORE INSERT ON metadata BEGIN SELECT RAISE(ABORT, 'no'); END`)
	require.NoError(t, err)
	require.NoError(t, db.Close())
	err = writeCoarseOverviews(context.Background(), "gt", "in", blocked, "PNG", "AVERAGE", worldAt(256), 8, 8)
	require.Error(t, err)

	bad := filepath.Join(t.TempDir(), "badcols.mbtiles")
	db, err = openSQLite(bad)
	require.NoError(t, err)
	_, err = db.Exec(`CREATE TABLE tiles (zoom_level INTEGER); CREATE TABLE metadata (name TEXT, value TEXT)`)
	require.NoError(t, err)
	require.NoError(t, db.Close())
	err = writeCoarseOverviews(context.Background(), "gt", "in", bad, "PNG", "AVERAGE", worldAt(256), 8, 8)
	require.Error(t, err)

	okPath := filepath.Join(t.TempDir(), "coarse.mbtiles")
	require.NoError(t, writeCoarseOverviews(context.Background(), "gt", "in", okPath, "JPEG", "AVERAGE", worldAt(256), 9, 8))
	db, err = openMBTiles(okPath)
	require.NoError(t, err)
	defer db.Close()
	require.NoError(t, confirmOverviewDB(db, worldAt(256), 8))
	require.NoError(t, confirmOverviewDB(db, worldAt(256), 9))
	var minZoom string
	require.NoError(t, db.QueryRow(`SELECT value FROM metadata WHERE name='minzoom'`).Scan(&minZoom))
	assert.Equal(t, "8", minZoom)
	var blob []byte
	x, y := worldAt(256).centerTile(8)
	require.NoError(t, db.QueryRow(
		`SELECT tile_data FROM tiles WHERE zoom_level=8 AND tile_column=? AND tile_row=?`,
		x, tmsRow(8, y),
	).Scan(&blob))
	assert.True(t, isRasterImage(blob))
	assert.Equal(t, byte(0xff), blob[0])
}

func TestVerifyPublishedRaster(t *testing.T) {
	err := verifyPublishedRaster(filepath.Join(t.TempDir(), "missing.pmtiles"), 8)
	require.ErrorContains(t, err, "read published raster archive")

	prev := runCmdHook
	runCmdHook = func(context.Context, string, string, ...string) error { return nil }
	t.Cleanup(func() { runCmdHook = prev })
	require.NoError(t, verifyPublishedRaster(filepath.Join(t.TempDir(), "stub-missing.pmtiles"), 8))
	runCmdHook = prev

	dir := t.TempDir()
	short := filepath.Join(dir, "short.pmtiles")
	require.NoError(t, os.WriteFile(short, []byte("PMTiles"), 0644))
	require.ErrorContains(t, verifyPublishedRaster(short, 8), "not a PMTiles v3 file")

	bad := filepath.Join(dir, "bad.pmtiles")
	header := pmtilesHeader(8, 18)
	header[0] = 'X'
	require.NoError(t, os.WriteFile(bad, header, 0644))
	require.ErrorContains(t, verifyPublishedRaster(bad, 8), "not a PMTiles v3 file")

	high := filepath.Join(dir, "high.pmtiles")
	require.NoError(t, os.WriteFile(high, pmtilesHeader(16, 18), 0644))
	require.ErrorContains(t, verifyPublishedRaster(high, 8), "above advertised floor")

	ok := filepath.Join(dir, "ok.pmtiles")
	require.NoError(t, os.WriteFile(ok, pmtilesHeader(8, 18), 0644))
	require.NoError(t, verifyPublishedRaster(ok, 8))
	require.NoError(t, os.WriteFile(ok, pmtilesHeader(0, 18), 0644))
	require.NoError(t, verifyPublishedRaster(ok, 8))
}

func TestVerifyPublishedRaster_ReadsOnlyHeader(t *testing.T) {
	const archiveSize = 64 << 20
	path := filepath.Join(t.TempDir(), "large.pmtiles")
	require.NoError(t, os.WriteFile(path, pmtilesHeader(8, 18), 0644))
	require.NoError(t, os.Truncate(path, archiveSize))

	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	err := verifyPublishedRaster(path, 8)
	runtime.ReadMemStats(&after)
	require.NoError(t, err)
	assert.Less(t, after.TotalAlloc-before.TotalAlloc, uint64(1<<20),
		"validating the header must not load the archive")
}

func TestRasterToPMTiles_CoarsePublish(t *testing.T) {
	useGDALInfo(t, `{"metadata":{"":{"maxzoom":"12","minzoom":"12"}}}`)
	useCmdHook(t, func(context.Context, string, string, ...string) error { return nil })
	err := RasterToPMTiles(context.Background(), "gt", "gdalinfo", "gdaladdo", "pm", "in",
		filepath.Join(t.TempDir(), "none.mbtiles"), filepath.Join(t.TempDir(), "none.pmtiles"),
		"name", "PNG", "AVERAGE", 8)
	require.ErrorContains(t, err, "read source raster bounds")
	require.ErrorContains(t, err, "no north-up georeference")

	useCmdHook(t, func(_ context.Context, _ string, name string, args ...string) error {
		if filepath.Base(name) == "gdalinfo" && args[len(args)-1] == "in" {
			return assert.AnError
		}
		return nil
	})
	err = RasterToPMTiles(context.Background(), "gt", "gdalinfo", "gdaladdo", "pm", "in", "mb", "out", "name", "PNG", "AVERAGE", 8)
	require.ErrorIs(t, err, assert.AnError)
	require.ErrorContains(t, err, "read source raster bounds")

	useGDALInfo(t, `{"size":[256,256],"geoTransform":[0,1e-5,0,0.00256,0,-1e-5],"metadata":{"":{"maxzoom":"12","minzoom":"12"}}}`)
	useCmdHook(t, func(context.Context, string, string, ...string) error { return nil })
	err = RasterToPMTiles(context.Background(), "gt", "gdalinfo", "gdaladdo", "pm", "in",
		filepath.Join(t.TempDir(), "none.mbtiles"), "out", "name", "PNG", "AVERAGE", 8)
	require.ErrorContains(t, err, "write coarse raster zooms")

	calls := 0
	useCmdHook(t, func(_ context.Context, _ string, name string, _ ...string) error {
		if filepath.Base(name) == "gdalinfo" {
			calls++
			if calls > 1 {
				return assert.AnError
			}
		}
		return nil
	})
	err = RasterToPMTiles(context.Background(), "gt", "gdalinfo", "gdaladdo", "pm", "in", "mb", "out", "name", "PNG", "AVERAGE", 8)
	require.ErrorContains(t, err, "read mbtiles min zoom")

	dir := t.TempDir()
	out := filepath.Join(dir, "sat.pmtiles")
	useGDALInfo(t, `{"metadata":{"":{"maxzoom":"12","minzoom":"0"}}}`)
	useCmdHook(t, func(_ context.Context, _ string, _ string, args ...string) error {
		if len(args) > 0 && args[0] == "convert" {
			return os.WriteFile(args[len(args)-1], pmtilesHeader(16, 18), 0644)
		}
		return nil
	})
	err = RasterToPMTiles(context.Background(), "gt", "gdalinfo", "gdaladdo", "pm", "in",
		filepath.Join(dir, "sat.mbtiles"), out, "name", "PNG", "AVERAGE", 8)
	require.ErrorContains(t, err, "above advertised floor")
	_, statErr := os.Stat(out)
	assert.True(t, os.IsNotExist(statErr))

	useGDALInfo(t, `{"size":[256,256],"geoTransform":[0,1e-5,0,0.00256,0,-1e-5],"metadata":{"":{"maxzoom":"9","minzoom":"9"}}}`)
	mb := filepath.Join(dir, "filled.mbtiles")
	filled := filepath.Join(dir, "filled.pmtiles")
	useCmdHook(t, func(_ context.Context, _ string, _ string, args ...string) error {
		if slices.Contains(args, "-outsize") {
			return writeSolidPNG(args[len(args)-1])
		}
		if len(args) > 0 && args[0] == "convert" {
			return os.WriteFile(args[len(args)-1], pmtilesHeader(8, 18), 0644)
		}
		return nil
	})
	require.NoError(t, RasterToPMTiles(context.Background(), "gt", "gdalinfo", "gdaladdo", "pm", "in",
		mb, filled, "satellite", "JPEG", "CUBIC", 8))
	_, err = os.Stat(mb)
	assert.True(t, os.IsNotExist(err))
	data, err := os.ReadFile(filled)
	require.NoError(t, err)
	assert.Equal(t, byte(8), data[100])
}

func TestMBTilesMinZoom(t *testing.T) {
	useCmdHook(t, func(context.Context, string, string, ...string) error { return nil })
	z, err := MBTilesMinZoom(context.Background(), "gdalinfo", "file.mbtiles")
	require.NoError(t, err)
	assert.Equal(t, 0, z)

	useGDALInfo(t, `{"metadata":{"":{"maxzoom":"16"}}}`)
	z, err = MBTilesMinZoom(context.Background(), "gdalinfo", "file.mbtiles")
	require.NoError(t, err)
	assert.Equal(t, 16, z)

	useGDALInfo(t, `{"metadata":{"":{"maxzoom":"17","minzoom":"11"}}}`)
	minZ, maxZ, err := zoomRangeFromGDALInfo(stubGDALInfo())
	require.NoError(t, err)
	assert.Equal(t, 11, minZ)
	assert.Equal(t, 17, maxZ)

	useCmdHook(t, func(context.Context, string, string, ...string) error { return assert.AnError })
	_, err = MBTilesMinZoom(context.Background(), "gdalinfo", "file.mbtiles")
	require.Error(t, err)
}

// worldAt is a square world of the given size in meters with its south-west
// corner at the origin, where the importer places every world.
func worldAt(size int) geoBounds {
	deg := float64(size) / metersPerDegree
	return geoBounds{east: deg, north: deg}
}

func useCmdHook(t *testing.T, hook func(context.Context, string, string, ...string) error) {
	t.Helper()
	prev := runCmdHook
	runCmdHook = hook
	t.Cleanup(func() { runCmdHook = prev })
}

func useGDALInfo(t *testing.T, payload string) {
	t.Helper()
	prev := gdalinfoJSON
	gdalinfoJSON = []byte(payload)
	t.Cleanup(func() { gdalinfoJSON = prev })
}

func pmtilesHeader(minZ, maxZ byte) []byte {
	b := make([]byte, 127)
	copy(b, "PMTiles")
	b[7] = 3
	b[100] = minZ
	b[101] = maxZ
	return b
}

func solid(t *testing.T, w, h int, c color.NRGBA) *image.NRGBA {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.SetNRGBA(x, y, c)
		}
	}
	return img
}

// setTempDir points os.TempDir at dir on every platform.
func setTempDir(t *testing.T, dir string) {
	t.Helper()
	for _, key := range []string{"TMPDIR", "TMP", "TEMP"} {
		t.Setenv(key, dir)
	}
}

func writeSolidPNG(path string) error {
	return writeColorPNG(path, color.NRGBA{R: 200, G: 20, B: 20, A: 255})
}

func writeColorPNG(path string, c color.NRGBA) error {
	img := image.NewNRGBA(image.Rect(0, 0, 4, 4))
	for y := 0; y < 4; y++ {
		for x := 0; x < 4; x++ {
			img.SetNRGBA(x, y, c)
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		return err
	}
	return os.WriteFile(path, buf.Bytes(), 0644)
}

func findTile(t *testing.T, tiles []xyzTile, x, y int) xyzTile {
	t.Helper()
	for _, tile := range tiles {
		if tile.x == x && tile.y == y {
			return tile
		}
	}
	t.Fatalf("tile %d/%d not in %d overview tiles", x, y, len(tiles))
	return xyzTile{}
}

func tileOpaquePoint(img *image.NRGBA) (int, int) {
	b := img.Bounds()
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			if img.NRGBAAt(x, y).A > 0 {
				return x, y
			}
		}
	}
	return 0, 0
}

type failWriter struct{}

func (failWriter) Write([]byte) (int, error) { return 0, assert.AnError }
