package maptool

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"log"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"golang.org/x/image/draw"
	_ "modernc.org/sqlite"
)

const (
	tilePixels = 256
	// Web Mercator is only defined between these latitudes. Rasters larger than
	// the planet still have to land on a real tile instead of producing NaN.
	maxMercatorLat = 85.05112878
)

// encodeOverviewTile is the tile encoder. Tests replace it to exercise the
// failure path; bytes.Buffer never returns a write error on its own.
var encodeOverviewTile = defaultEncodeOverviewTile

// writeCoarseOverviews fills zoom levels fromZoom down to toZoom in an existing
// MBTiles file. gdaladdo will not emit these once the source is smaller than a
// tile, so each level is resampled from the original raster into full XYZ
// tiles at the raster's own bounds and inserted directly.
func writeCoarseOverviews(ctx context.Context, gdalTranslate, input, mbtiles, tileFormat, resampling string, bounds geoBounds, fromZoom, toZoom int) error {
	db, err := openMBTiles(mbtiles)
	if err != nil {
		return err
	}
	defer db.Close()

	for zoom := fromZoom; zoom >= toZoom; zoom-- {
		img, err := renderOverview(ctx, gdalTranslate, input, resampling, bounds, zoom)
		if err != nil {
			return fmt.Errorf("render coarse zoom z%d: %w", zoom, err)
		}
		if err := storeOverviewTiles(db, img, bounds, zoom, tileFormat); err != nil {
			return err
		}
	}
	if err := setMinZoom(db, toZoom); err != nil {
		return err
	}
	// Confirm before the caller converts and publishes. The PMTiles header is
	// checked again after convert, against the archive playback will open.
	return confirmOverviewDB(db, bounds, toZoom)
}

func renderOverview(ctx context.Context, gdalTranslate, input, resampling string, bounds geoBounds, zoom int) (image.Image, error) {
	width, height := overviewSampleSize(bounds, zoom)
	// The render stages run concurrently in one process and reach the same
	// zooms, so a shared name would let one layer read another layer's pixels.
	scratch, err := os.MkdirTemp("", "ocap-coarse-")
	if err != nil {
		return nil, fmt.Errorf("create coarse overview scratch: %w", err)
	}
	defer os.RemoveAll(scratch)
	pngPath := filepath.Join(scratch, fmt.Sprintf("z%d.png", zoom))
	log.Printf("resample raster to %dx%d for coarse z%d", width, height, zoom)
	err = runCmd(ctx, gdalTranslate,
		"-q",
		"-outsize", strconv.Itoa(width), strconv.Itoa(height),
		"-r", gdalOverviewResampling(resampling),
		"-of", "PNG",
		input, pngPath,
	)
	if err != nil {
		return nil, err
	}
	data, err := os.ReadFile(pngPath)
	if err != nil {
		return nil, fmt.Errorf("read coarse overview: %w", err)
	}
	img, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, fmt.Errorf("decode coarse overview: %w", err)
	}
	return img, nil
}

func overviewSampleSize(bounds geoBounds, zoom int) (int, int) {
	x0, y0, x1, y1 := bounds.pixelRect(zoom)
	return sampleSpan(x1 - x0), sampleSpan(y1 - y0)
}

func sampleSpan(span float64) int {
	n := int(math.Round(span))
	if n < 1 {
		return 1
	}
	if n > 1024 {
		return 1024
	}
	return n
}

type xyzTile struct {
	z, x, y int
	img     *image.NRGBA
}

func storeOverviewTiles(db *sql.DB, src image.Image, bounds geoBounds, zoom int, format string) error {
	tiles := composeTiles(src, bounds, zoom)
	for _, tile := range tiles {
		data, err := encodeOverviewTile(tile.img, format)
		if err != nil {
			return fmt.Errorf("encode coarse tile z%d/%d/%d: %w", tile.z, tile.x, tile.y, err)
		}
		if err := upsertTile(db, tile.z, tile.x, tile.y, data); err != nil {
			return err
		}
	}
	log.Printf("wrote %d coarse tile(s) at z%d", len(tiles), zoom)
	return nil
}

// composeTiles paints the raster into every XYZ tile it covers. Tiles that stay
// empty are left out, except the one at the center: a raster smaller than one
// pixel still stamps a sample there so the advertised overview zoom exists.
func composeTiles(src image.Image, bounds geoBounds, zoom int) []xyzTile {
	x0, y0, x1, y1 := bounds.pixelRect(zoom)
	centerX, centerY := bounds.centerPixel(zoom)
	centerTX, centerTY := bounds.centerTile(zoom)
	if x1-x0 < 1 {
		x1 = x0 + 1
	}
	if y1-y0 < 1 {
		y1 = y0 + 1
	}
	minTX := int(math.Floor(x0 / tilePixels))
	maxTX := int(math.Floor((x1 - 1e-9) / tilePixels))
	minTY := int(math.Floor(y0 / tilePixels))
	maxTY := int(math.Floor((y1 - 1e-9) / tilePixels))

	var tiles []xyzTile
	for tx := minTX; tx <= maxTX; tx++ {
		for ty := minTY; ty <= maxTY; ty++ {
			dst := image.NewNRGBA(image.Rect(0, 0, tilePixels, tilePixels))
			scaleInto(dst, src,
				x0-float64(tx*tilePixels), y0-float64(ty*tilePixels),
				x1-float64(tx*tilePixels), y1-float64(ty*tilePixels))
			if !hasOpaque(dst) {
				if tx != centerTX || ty != centerTY {
					continue
				}
				stampOpaque(dst, src, centerX-float64(tx*tilePixels), centerY-float64(ty*tilePixels))
			}
			tiles = append(tiles, xyzTile{z: zoom, x: tx, y: ty, img: dst})
		}
	}
	return tiles
}

// scaleInto draws all of src into the given rectangle, which may reach past
// dst. Scale clips the drawing itself: shrinking the rectangle to dst first
// would squeeze the whole raster into every tile it spans.
func scaleInto(dst *image.NRGBA, src image.Image, x0, y0, x1, y1 float64) {
	if src == nil {
		return
	}
	dr := image.Rect(int(math.Round(x0)), int(math.Round(y0)), int(math.Round(x1)), int(math.Round(y1)))
	draw.ApproxBiLinear.Scale(dst, dr, src, src.Bounds(), draw.Over, nil)
}

func hasOpaque(img *image.NRGBA) bool {
	b := img.Bounds()
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			if img.NRGBAAt(x, y).A > 0 {
				return true
			}
		}
	}
	return false
}

func stampOpaque(dst *image.NRGBA, src image.Image, x, y float64) {
	dst.SetNRGBA(int(math.Floor(x)), int(math.Floor(y)), opaqueColor(src))
}

func opaqueColor(src image.Image) color.NRGBA {
	if src != nil {
		b := src.Bounds()
		for y := b.Min.Y; y < b.Max.Y; y++ {
			for x := b.Min.X; x < b.Max.X; x++ {
				r, g, bl, a := src.At(x, y).RGBA()
				if a > 0 {
					return color.NRGBA{R: uint8(r >> 8), G: uint8(g >> 8), B: uint8(bl >> 8), A: 255}
				}
			}
		}
	}
	return color.NRGBA{R: 80, G: 80, B: 80, A: 255}
}

// geoBounds is where a raster lies, in EPSG:4326 degrees. A DEM grid need not
// start at the world's origin, so this comes from the raster itself.
type geoBounds struct {
	west, south, east, north float64
}

// rasterBounds reads a north-up raster's bounds from gdalinfo -json output.
func rasterBounds(data []byte) (geoBounds, error) {
	var doc struct {
		Size         [2]float64 `json:"size"`
		GeoTransform [6]float64 `json:"geoTransform"`
	}
	if err := json.Unmarshal(data, &doc); err != nil {
		return geoBounds{}, fmt.Errorf("parse gdalinfo JSON: %w", err)
	}
	gt := doc.GeoTransform
	b := geoBounds{west: gt[0], north: gt[3], east: gt[0] + doc.Size[0]*gt[1], south: gt[3] + doc.Size[1]*gt[5]}
	if b.east <= b.west || b.north <= b.south {
		return geoBounds{}, fmt.Errorf("gdalinfo JSON has no north-up georeference")
	}
	return b, nil
}

func (b geoBounds) pixelRect(zoom int) (x0, y0, x1, y1 float64) {
	// North-up: the north edge is the smaller mercator Y.
	x0, y0 = globalMercatorPixel(b.west, b.north, zoom)
	x1, y1 = globalMercatorPixel(b.east, b.south, zoom)
	return x0, y0, x1, y1
}

func (b geoBounds) centerPixel(zoom int) (float64, float64) {
	return globalMercatorPixel((b.west+b.east)/2, (b.south+b.north)/2, zoom)
}

// centerTile is the XYZ tile containing the center of the raster.
func (b geoBounds) centerTile(zoom int) (int, int) {
	x, y := b.centerPixel(zoom)
	return int(math.Floor(x / tilePixels)), int(math.Floor(y / tilePixels))
}

func globalMercatorPixel(lon, lat float64, zoom int) (float64, float64) {
	scale := float64(tilePixels) * math.Exp2(float64(zoom))
	x := (lon + 180) / 360 * scale
	lat = clampMercatorLat(lat)
	latRad := lat * math.Pi / 180
	merc := math.Log(math.Tan(math.Pi/4 + latRad/2))
	y := (1 - merc/math.Pi) / 2 * scale
	return x, y
}

func clampMercatorLat(lat float64) float64 {
	if lat > maxMercatorLat {
		return maxMercatorLat
	}
	if lat < -maxMercatorLat {
		return -maxMercatorLat
	}
	return lat
}

func defaultEncodeOverviewTile(img image.Image, format string) ([]byte, error) {
	if img == nil || img.Bounds().Empty() {
		return nil, fmt.Errorf("empty raster tile")
	}
	buf := &bytes.Buffer{}
	err := writeRasterImage(buf, img, format)
	return buf.Bytes(), err
}

func writeRasterImage(w interface{ Write([]byte) (int, error) }, img image.Image, format string) error {
	switch strings.ToUpper(format) {
	case "JPEG", "JPG":
		return jpeg.Encode(w, img, &jpeg.Options{Quality: 80})
	default:
		return png.Encode(w, img)
	}
}

func isRasterImage(b []byte) bool {
	if bytes.HasPrefix(b, []byte{0x89, 'P', 'N', 'G'}) {
		return true
	}
	return len(b) >= 2 && b[0] == 0xff && b[1] == 0xd8
}

// tmsRow converts an XYZ Y to the MBTiles tile row. Playback asks for XYZ;
// the MBTiles table stores TMS, so a missing flip publishes the tile on the
// opposite side of the world.
func tmsRow(zoom, xyzY int) int {
	return (1 << zoom) - 1 - xyzY
}

func upsertTile(db *sql.DB, zoom, x, y int, data []byte) error {
	_, err := db.Exec(
		`INSERT OR REPLACE INTO tiles (zoom_level, tile_column, tile_row, tile_data) VALUES (?, ?, ?, ?)`,
		zoom, x, tmsRow(zoom, y), data,
	)
	return err
}

func setMinZoom(db *sql.DB, zoom int) error {
	value := strconv.Itoa(zoom)
	res, err := db.Exec(`UPDATE metadata SET value = ? WHERE name = 'minzoom'`, value)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n > 0 {
		return nil
	}
	_, err = db.Exec(`INSERT INTO metadata (name, value) VALUES ('minzoom', ?)`, value)
	return err
}

func confirmOverviewDB(db *sql.DB, bounds geoBounds, floor int) error {
	x, y := bounds.centerTile(floor)
	var data []byte
	err := db.QueryRow(
		`SELECT tile_data FROM tiles WHERE zoom_level = ? AND tile_column = ? AND tile_row = ?`,
		floor, x, tmsRow(floor, y),
	).Scan(&data)
	if err == sql.ErrNoRows {
		return fmt.Errorf("missing tile z%d/%d/%d", floor, x, y)
	}
	if err != nil {
		return err
	}
	if !isRasterImage(data) {
		return fmt.Errorf("tile z%d/%d/%d is not a PNG or JPEG", floor, x, y)
	}
	return nil
}

var mbtilesSchema = []string{
	`CREATE TABLE IF NOT EXISTS metadata (name TEXT, value TEXT)`,
	`CREATE TABLE IF NOT EXISTS tiles (
		zoom_level INTEGER,
		tile_column INTEGER,
		tile_row INTEGER,
		tile_data BLOB
	)`,
	`CREATE UNIQUE INDEX IF NOT EXISTS tile_index ON tiles (zoom_level, tile_column, tile_row)`,
}

// mbtilesTableCountSQL detects an existing tiles table. Tests point it at
// invalid SQL to exercise the probe failure.
var mbtilesTableCountSQL = `SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='tiles'`

func openMBTiles(path string) (*sql.DB, error) {
	db, err := openSQLite(path)
	if err != nil {
		return nil, err
	}
	var n int
	if err := db.QueryRow(mbtilesTableCountSQL).Scan(&n); err != nil {
		db.Close()
		return nil, err
	}
	if n == 0 {
		for _, stmt := range mbtilesSchema {
			if _, err := db.Exec(stmt); err != nil {
				db.Close()
				return nil, err
			}
		}
	}
	return db, nil
}

// sqliteDriverName is the database/sql driver. Tests point it at a missing
// name to exercise the open failure, which a registered driver will not return.
var sqliteDriverName = "sqlite"

func openSQLite(path string) (*sql.DB, error) {
	db, err := sql.Open(sqliteDriverName, sqliteDSN(path))
	if err != nil {
		return nil, err
	}
	if err := db.Ping(); err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}

func sqliteDSN(path string) string {
	abs, _ := filepath.Abs(path)
	return sqliteURI(filepath.ToSlash(abs))
}

func sqliteURI(absSlash string) string {
	if !strings.HasPrefix(absSlash, "/") {
		absSlash = "/" + absSlash
	}
	u := url.URL{Scheme: "file", Path: absSlash}
	return u.String() + "?mode=rwc"
}
