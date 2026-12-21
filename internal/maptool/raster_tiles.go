package maptool

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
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
// the source resolution, so lower zooms have to be built afterwards with
// gdaladdo.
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

// maxZoomFromGDALInfo reads the native MBTiles zoom from gdalinfo -json output.
func maxZoomFromGDALInfo(data []byte) (int, error) {
	var doc any
	if err := json.Unmarshal(data, &doc); err != nil {
		return 0, fmt.Errorf("parse gdalinfo JSON: %w", err)
	}
	if z, ok := findMetadataInt(doc, "maxzoom"); ok {
		return z, nil
	}
	return 0, fmt.Errorf("gdalinfo JSON has no maxzoom")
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

// MBTilesMaxZoom runs gdalinfo and returns the archive's highest zoom.
func MBTilesMaxZoom(ctx context.Context, gdalInfo, mbtiles string) (int, error) {
	out, err := runCmdOutput(ctx, gdalInfo, "-json", mbtiles)
	if err != nil {
		return 0, err
	}
	return maxZoomFromGDALInfo(out)
}

// RasterToPMTiles writes a raster PMTiles archive whose zoom pyramid reaches minZoom.
// The translate step stores only the native zoom; gdaladdo then builds every
// coarser power-of-two level down to minZoom.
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
	if err := MBTilesToPMTiles(ctx, pmtilesBin, mbtiles, output); err != nil {
		return err
	}
	os.Remove(mbtiles)
	return nil
}

// runCmdOutput runs a command and returns its combined stdout. The test hook
// stands in for a native gdalinfo by reporting zoom 12 when the command succeeds.
func runCmdOutput(ctx context.Context, name string, args ...string) ([]byte, error) {
	if runCmdHook != nil {
		if err := runCmdHook(ctx, "", name, args...); err != nil {
			return nil, err
		}
		if strings.Contains(filepath.Base(name), "gdalinfo") {
			return []byte(`{"metadata":{"":{"maxzoom":"12"}}}`), nil
		}
		return nil, nil
	}
	start := time.Now()
	cmd := exec.CommandContext(ctx, name, args...)
	var buf bytes.Buffer
	cmd.Stdout = &buf
	cmd.Stderr = &buf
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("%w\nOutput:\n%s", err, buf.String())
	}
	log.Printf("%s completed in %s", filepath.Base(name), time.Since(start).Round(time.Millisecond))
	return buf.Bytes(), nil
}

// MBTilesToPMTiles converts MBTiles to PMTiles using the pmtiles CLI.
func MBTilesToPMTiles(ctx context.Context, pmtilesBin, input, output string) error {
	log.Printf("pmtiles convert → %s", output)
	return runCmd(ctx, pmtilesBin, "convert", input, output)
}
