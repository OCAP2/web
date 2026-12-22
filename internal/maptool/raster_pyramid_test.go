package maptool

import (
	"context"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestOverviewFactors(t *testing.T) {
	assert.Nil(t, OverviewFactors(8, 8))
	assert.Nil(t, OverviewFactors(7, 8))
	assert.Nil(t, OverviewFactors(12, -1))
	assert.Equal(t, []int{2}, OverviewFactors(9, 8))
	assert.Equal(t, []int{2, 4, 8, 16}, OverviewFactors(12, 8))
}

func TestGdalOverviewResampling(t *testing.T) {
	assert.Equal(t, "cubic", gdalOverviewResampling("CUBIC"))
	assert.Equal(t, "lanczos", gdalOverviewResampling("lanczos"))
	assert.Equal(t, "nearest", gdalOverviewResampling("NEAREST"))
	assert.Equal(t, "bilinear", gdalOverviewResampling("BILINEAR"))
	assert.Equal(t, "average", gdalOverviewResampling("AVERAGE"))
	assert.Equal(t, "average", gdalOverviewResampling("nope"))
}

func TestMaxZoomFromGDALInfo(t *testing.T) {
	z, err := maxZoomFromGDALInfo([]byte(`{"metadata":{"":{"maxzoom":"17"}}}`))
	require.NoError(t, err)
	assert.Equal(t, 17, z)

	z, err = maxZoomFromGDALInfo([]byte(`{"metadata":{"IMAGE_STRUCTURE":{"MAXZOOM":12}}}`))
	require.NoError(t, err)
	assert.Equal(t, 12, z)

	z, err = maxZoomFromGDALInfo([]byte(`[{"maxzoom":" 9 "}]`))
	require.NoError(t, err)
	assert.Equal(t, 9, z)

	_, err = maxZoomFromGDALInfo([]byte(`{"maxzoom":true,"nested":{"maxzoom":"4"}}`))
	require.NoError(t, err)

	_, err = maxZoomFromGDALInfo([]byte(`{"metadata":{}}`))
	require.Error(t, err)

	_, err = maxZoomFromGDALInfo([]byte(`{`))
	require.Error(t, err)

	_, err = maxZoomFromGDALInfo([]byte(`{"maxzoom":"nope"}`))
	require.Error(t, err)
}

func TestMBTilesMaxZoom_Hook(t *testing.T) {
	orig := runCmdHook
	t.Cleanup(func() { runCmdHook = orig })

	runCmdHook = func(context.Context, string, string, ...string) error { return nil }
	z, err := MBTilesMaxZoom(context.Background(), "gdalinfo", "file.mbtiles")
	require.NoError(t, err)
	assert.Equal(t, 12, z)

	runCmdHook = func(context.Context, string, string, ...string) error { return assert.AnError }
	_, err = MBTilesMaxZoom(context.Background(), "gdalinfo", "file.mbtiles")
	require.Error(t, err)
}

func TestRunCmdOutput(t *testing.T) {
	orig := runCmdHook
	t.Cleanup(func() { runCmdHook = orig })
	runCmdHook = nil

	out, err := runCmdOutput(context.Background(), "go", "version")
	require.NoError(t, err)
	assert.Contains(t, string(out), "go version")

	_, err = runCmdOutput(context.Background(), "ocap-missing-gdalinfo")
	require.Error(t, err)

	runCmdHook = func(context.Context, string, string, ...string) error { return nil }
	out, err = runCmdOutput(context.Background(), "other", "arg")
	require.NoError(t, err)
	assert.Empty(t, out)

	runCmdHook = func(context.Context, string, string, ...string) error { return assert.AnError }
	_, err = runCmdOutput(context.Background(), "gdalinfo")
	require.Error(t, err)
}

func TestRasterToPMTiles_ReadZoomFailure(t *testing.T) {
	orig := runCmdHook
	t.Cleanup(func() { runCmdHook = orig })
	runCmdHook = func(_ context.Context, _ string, name string, _ ...string) error {
		if strings.Contains(name, "gdalinfo") {
			return assert.AnError
		}
		return nil
	}
	err := RasterToPMTiles(context.Background(), "gt", "gdalinfo", "gdaladdo", "pm", "in", "mb", "out", "name", "PNG", "AVERAGE", 256, 8)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "read native mbtiles zoom")
}

func TestRasterStages_MissingGdaladdo(t *testing.T) {
	ctx := context.Background()
	job := &Job{
		DEMPath:   "dem.tif",
		DEMGrid:   &DEMGrid{Cols: 1, Rows: 1, CellSize: 1, Data: []float32{1}},
		TempDir:   t.TempDir(),
		OutputDir: t.TempDir(),
		SatImage:  "sat.vrt",
	}
	withInfo := ToolSet{
		{Name: "gdaldem", Found: true, Path: "gd"},
		{Name: "gdal_translate", Found: true, Path: "gt"},
		{Name: "gdalinfo", Found: true, Path: "gi"},
		{Name: "pmtiles", Found: true, Path: "pm"},
	}
	for _, stage := range []Stage{
		NewGenerateColorReliefStage(withInfo),
		NewGenerateHeightmapStage(withInfo),
		NewGenerateSatellitePMTilesStage(withInfo),
	} {
		err := stage.Run(ctx, job)
		require.Error(t, err)
		assert.Contains(t, err.Error(), "gdaladdo not found")
	}
}

func TestRasterToPMTilesRequiresOverviewTools(t *testing.T) {
	err := RasterToPMTiles(context.Background(), "gt", "", "ga", "pm", "in", "mb", "out", "name", "PNG", "AVERAGE", 256, 8)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "gdaladdo and gdalinfo")
}

func TestAddOverviewsEmpty(t *testing.T) {
	require.NoError(t, AddOverviews(context.Background(), "gdaladdo", "file.mbtiles", "AVERAGE", nil))
}
