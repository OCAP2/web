package maptool

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// runCmdHook is an optional test hook that intercepts external command execution.
var runCmdHook func(ctx context.Context, dir, name string, args ...string) error

// runCmd executes a command, capturing output silently. On success it logs the
// duration; on error the captured output is included in the error message.
// Output is not streamed to stdout/stderr to avoid garbled progress bars when
// multiple commands run in parallel.
func runCmd(ctx context.Context, name string, args ...string) error {
	if runCmdHook != nil {
		return runCmdHook(ctx, "", name, args...)
	}
	start := time.Now()
	var buf bytes.Buffer
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Stdout = &buf
	cmd.Stderr = &buf
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("%w\nOutput:\n%s", err, buf.String())
	}
	log.Printf("%s completed in %s", filepath.Base(name), time.Since(start).Round(time.Millisecond))
	return nil
}

// runCmdDir is like runCmd but sets the working directory for the command.
// Use this when a tool writes temp files to CWD (e.g. gdal_fillnodata.py).
func runCmdDir(ctx context.Context, dir, name string, args ...string) error {
	if runCmdHook != nil {
		return runCmdHook(ctx, dir, name, args...)
	}
	start := time.Now()
	var buf bytes.Buffer
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Dir = dir
	cmd.Stdout = &buf
	cmd.Stderr = &buf
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("%w\nOutput:\n%s", err, buf.String())
	}
	log.Printf("%s completed in %s", filepath.Base(name), time.Since(start).Round(time.Millisecond))
	return nil
}

// RasterToMBTiles converts a raster image to MBTiles at its native zoom.
//
// The MBTiles driver's MINZOOM and MAXZOOM creation options apply only when
// writing vector tiles. A raster CreateCopy stores the one zoom that matches
// the source resolution. gdaladdo fills coarser power-of-two levels, but it
// silently stops once the overview is smaller than a tile; RasterToPMTiles
// writes those missing XYZ levels itself.
func RasterToMBTiles(ctx context.Context, gdalTranslate, input, output, name string,
	tileFormat, resampling string) error {

	// Remove stale output to avoid "readonly database" errors on re-runs
	os.Remove(output)

	args := []string{
		"--config", "GDAL_NUM_THREADS", "ALL_CPUS",
		"-of", "MBTILES",
		"-co", "TYPE=baselayer",
		"-co", "QUALITY=80",
		"-co", fmt.Sprintf("NAME=%s", name),
		"-co", fmt.Sprintf("TILE_FORMAT=%s", tileFormat),
		"-co", "ZLEVEL=9",
		"-co", fmt.Sprintf("RESAMPLING=%s", resampling),
		"-co", "BLOCKSIZE=256",
		input,
		output,
	}

	log.Printf("gdal_translate → %s (native zoom, %s, %s)", output, tileFormat, resampling)
	return runCmd(ctx, gdalTranslate, args...)
}

// OverviewFactors lists the power-of-two gdaladdo factors that fill every zoom
// from baseZoom-1 down to minZoom. Factors past the available range are ignored
// by the MBTiles driver, but stopping at the floor avoids empty zoom levels.
func OverviewFactors(baseZoom, minZoom int) []int {
	if minZoom < 0 || baseZoom <= minZoom {
		return nil
	}
	var factors []int
	for shift := 1; baseZoom-shift >= minZoom; shift++ {
		factors = append(factors, 1<<shift)
	}
	return factors
}

// gdalOverviewResampling maps a gdal_translate RESAMPLING name to gdaladdo's -r.
func gdalOverviewResampling(name string) string {
	switch strings.ToUpper(name) {
	case "CUBIC":
		return "cubic"
	case "LANCZOS":
		return "lanczos"
	case "NEAREST":
		return "nearest"
	case "BILINEAR":
		return "bilinear"
	default:
		return "average"
	}
}

// AddOverviews builds the zoom levels factors describes into an MBTiles file.
func AddOverviews(ctx context.Context, gdalAddo, mbtiles, resampling string, factors []int) error {
	if len(factors) == 0 {
		return nil
	}
	args := []string{
		"--config", "GDAL_NUM_THREADS", "ALL_CPUS",
		"-r", gdalOverviewResampling(resampling),
		mbtiles,
	}
	for _, factor := range factors {
		args = append(args, strconv.Itoa(factor))
	}
	log.Printf("gdaladdo %s factors %v", mbtiles, factors)
	return runCmd(ctx, gdalAddo, args...)
}

// zoomRangeFromGDALInfo reads MBTiles zoom metadata from gdalinfo -json.
// A database that has not had overviews built records only maxzoom; that
// native zoom is then also the minimum.
func zoomRangeFromGDALInfo(data []byte) (minZoom, maxZoom int, err error) {
	var doc any
	if err = json.Unmarshal(data, &doc); err != nil {
		return 0, 0, fmt.Errorf("parse gdalinfo JSON: %w", err)
	}
	var ok bool
	if maxZoom, ok = findMetadataInt(doc, "maxzoom"); !ok {
		return 0, 0, fmt.Errorf("gdalinfo JSON has no maxzoom")
	}
	minZoom = maxZoom
	if z, found := findMetadataInt(doc, "minzoom"); found {
		minZoom = z
	}
	return minZoom, maxZoom, nil
}

// maxZoomFromGDALInfo reads the native MBTiles zoom from gdalinfo -json output.
func maxZoomFromGDALInfo(data []byte) (int, error) {
	_, maxZoom, err := zoomRangeFromGDALInfo(data)
	return maxZoom, err
}

func findMetadataInt(v any, key string) (int, bool) {
	switch t := v.(type) {
	case map[string]any:
		for k, child := range t {
			if strings.EqualFold(k, key) {
				if z, ok := asInt(child); ok {
					return z, true
				}
			}
			if z, ok := findMetadataInt(child, key); ok {
				return z, true
			}
		}
	case []any:
		for _, child := range t {
			if z, ok := findMetadataInt(child, key); ok {
				return z, true
			}
		}
	}
	return 0, false
}

func asInt(v any) (int, bool) {
	switch t := v.(type) {
	case string:
		z, err := strconv.Atoi(strings.TrimSpace(t))
		if err != nil {
			return 0, false
		}
		return z, true
	case float64:
		return int(t), true
	default:
		return 0, false
	}
}

// gdalinfoJSON, when set, is the stdout a stubbed gdalinfo returns. The default
// reports a finished pyramid so unit tests that stub every binary do not try
// to synthesize overview tiles.
var gdalinfoJSON []byte

func stubGDALInfo() []byte {
	if gdalinfoJSON != nil {
		return gdalinfoJSON
	}
	return []byte(`{"size":[1,1],"geoTransform":[0,1,0,1,0,-1],"metadata":{"":{"maxzoom":"12","minzoom":"0"}}}`)
}

// MBTilesMaxZoom runs gdalinfo and returns the archive's highest zoom.
func MBTilesMaxZoom(ctx context.Context, gdalInfo, mbtiles string) (int, error) {
	_, maxZoom, err := mbtilesZoomRange(ctx, gdalInfo, mbtiles)
	return maxZoom, err
}

// MBTilesMinZoom runs gdalinfo and returns the archive's lowest zoom.
func MBTilesMinZoom(ctx context.Context, gdalInfo, mbtiles string) (int, error) {
	minZoom, _, err := mbtilesZoomRange(ctx, gdalInfo, mbtiles)
	return minZoom, err
}

func mbtilesZoomRange(ctx context.Context, gdalInfo, mbtiles string) (int, int, error) {
	out, err := runCmdOutput(ctx, gdalInfo, "-json", mbtiles)
	if err != nil {
		return 0, 0, err
	}
	return zoomRangeFromGDALInfo(out)
}

// RasterToPMTiles writes a raster PMTiles archive whose zoom pyramid reaches minZoom.
//
// gdal_translate stores only the native zoom. gdaladdo is asked for every coarser
// power-of-two level, but a successful exit does not mean those levels exist:
// GDAL drops any overview that would shrink the raster below one tile. The
// missing XYZ tiles are resampled from the source and inserted, and the
// published PMTiles header is refused when its minimum is still above minZoom.
func RasterToPMTiles(ctx context.Context, gdalTranslate, gdalInfo, gdalAddo, pmtilesBin, input, mbtiles, output, name, tileFormat, resampling string, minZoom int) error {
	if gdalAddo == "" || gdalInfo == "" {
		return fmt.Errorf("gdaladdo and gdalinfo are required to build raster overviews")
	}
	if err := RasterToMBTiles(ctx, gdalTranslate, input, mbtiles, name, tileFormat, resampling); err != nil {
		return err
	}
	base, err := MBTilesMaxZoom(ctx, gdalInfo, mbtiles)
	if err != nil {
		return fmt.Errorf("read native mbtiles zoom: %w", err)
	}
	factors := OverviewFactors(base, minZoom)
	if err := AddOverviews(ctx, gdalAddo, mbtiles, resampling, factors); err != nil {
		return fmt.Errorf("build raster overviews down to z%d: %w", minZoom, err)
	}
	currentMin, err := MBTilesMinZoom(ctx, gdalInfo, mbtiles)
	if err != nil {
		return fmt.Errorf("read mbtiles min zoom: %w", err)
	}
	if currentMin > minZoom {
		info, err := runCmdOutput(ctx, gdalInfo, "-json", input)
		if err != nil {
			return fmt.Errorf("read source raster bounds: %w", err)
		}
		bounds, err := rasterBounds(info)
		if err != nil {
			return fmt.Errorf("read source raster bounds: %w", err)
		}
		if err := writeCoarseOverviews(ctx, gdalTranslate, input, mbtiles, tileFormat, resampling, bounds, currentMin-1, minZoom); err != nil {
			return fmt.Errorf("write coarse raster zooms down to z%d: %w", minZoom, err)
		}
	}
	if err := MBTilesToPMTiles(ctx, pmtilesBin, mbtiles, output); err != nil {
		return err
	}
	if err := verifyPublishedRaster(output, minZoom); err != nil {
		os.Remove(output)
		return err
	}
	os.Remove(mbtiles)
	return nil
}

// pmtilesHeaderSize is the fixed length of a PMTiles v3 header.
const pmtilesHeaderSize = 127

// verifyPublishedRaster refuses an archive whose header minimum is above the
// zoom map.json will advertise. Stubbed tests never produce a file; a real
// convert that exits 0 without one is still a failed publish. Only the header is
// read: archives can be larger than the memory of the server hosting playback.
func verifyPublishedRaster(path string, floor int) error {
	f, err := os.Open(path)
	if err != nil {
		if runCmdHook != nil && os.IsNotExist(err) {
			return nil
		}
		return fmt.Errorf("read published raster archive: %w", err)
	}
	defer f.Close()
	var header [pmtilesHeaderSize]byte
	if _, err := io.ReadFull(f, header[:]); err != nil {
		return fmt.Errorf("published raster archive is not a PMTiles v3 file: read header: %w", err)
	}
	if string(header[:7]) != "PMTiles" || header[7] != 3 {
		return fmt.Errorf("published raster archive is not a PMTiles v3 file")
	}
	if int(header[100]) > floor {
		return fmt.Errorf("published raster archive min zoom z%d is above advertised floor z%d", header[100], floor)
	}
	return nil
}

// runCmdOutput runs a command and returns its stdout. GDAL can write diagnostics
// to stderr and still succeed, so stderr only goes into the error. The test hook
// stands in for a native gdalinfo by reporting zoom metadata when the command succeeds.
func runCmdOutput(ctx context.Context, name string, args ...string) ([]byte, error) {
	if runCmdHook != nil {
		if err := runCmdHook(ctx, "", name, args...); err != nil {
			return nil, err
		}
		if strings.Contains(filepath.Base(name), "gdalinfo") {
			return stubGDALInfo(), nil
		}
		return nil, nil
	}
	start := time.Now()
	cmd := exec.CommandContext(ctx, name, args...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("%w\nOutput:\n%s%s", err, stdout.String(), stderr.String())
	}
	log.Printf("%s completed in %s", filepath.Base(name), time.Since(start).Round(time.Millisecond))
	return stdout.Bytes(), nil
}

// MBTilesToPMTiles converts MBTiles to PMTiles using the pmtiles CLI.
func MBTilesToPMTiles(ctx context.Context, pmtilesBin, input, output string) error {
	log.Printf("pmtiles convert → %s", output)
	return runCmd(ctx, pmtilesBin, "convert", input, output)
}
