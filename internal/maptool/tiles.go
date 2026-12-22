package maptool

import "math"

// MercatorZoomForWorld calculates appropriate min and max web-mercator zoom levels
// for a georeferenced world placed at the equator in EPSG:4326.
//
// At zoom z, one 256px tile covers 360/2^z degrees.
// The world covers worldSize/metersPerDegree degrees.
//
// minZoom: smallest z where the world fills at least one tile.
// maxZoom: smallest z where tile resolution is at least as fine as the source image.
func MercatorZoomForWorld(worldSize, imageSize int) (minZoom, maxZoom int) {
	worldDeg := float64(worldSize) / metersPerDegree
	// minZoom: 360/2^z ≤ worldDeg → z = floor(log2(360/worldDeg))
	minZoom = int(math.Floor(math.Log2(360.0 / worldDeg)))
	// maxZoom: tile pixel size ≤ source pixel size
	// 360/(2^z * 256) ≤ worldDeg/imageSize → z = ceil(log2(360*imageSize/(256*worldDeg)))
	maxZoom = int(math.Ceil(math.Log2(360.0 * float64(imageSize) / (256.0 * worldDeg))))
	return minZoom, maxZoom
}

// RasterZoomRange is the XYZ zoom span written into raster PMTiles.
//
// MapLibre leaves a zoom blank when it is below a source's minimum, so small
// worlds still get overviews down to z8 and worlds larger than one z8 tile
// start at the mercator overview instead. The upper end stays at the native
// source resolution and never past the zoom MapLibre will actually draw.
func RasterZoomRange(worldSize, imageSize int) (minZoom, maxZoom int) {
	if worldSize <= 0 {
		return 8, 18
	}
	if imageSize <= 0 {
		imageSize = worldSize
	}
	mercatorMin, maxZoom := MercatorZoomForWorld(worldSize, imageSize)
	// A world wider than 360° would ask for a negative overview zoom.
	if mercatorMin < 0 {
		mercatorMin = 0
	}
	// A tiny source image is coarser than the overview tile, so the native
	// zoom would otherwise sit below the minimum.
	if maxZoom < mercatorMin {
		maxZoom = mercatorMin
	}
	if maxZoom > 22 {
		maxZoom = 22
	}
	minZoom = mercatorMin
	if minZoom > 8 {
		minZoom = 8
	}
	return minZoom, maxZoom
}

// VectorTileZoom is the tippecanoe span for the vector PMTiles.
//
// The playback camera's MapLibre zoom is one below the Leaflet zoom that
// requests the matching raster tile, so vectors need an overview one step
// below the raster minimum. Without it the widest zoom has a raster (or
// nothing) and the topographic styles draw an empty background.
func VectorTileZoom(rasterMin int) (minZoom, maxZoom int) {
	maxZoom = 17
	if rasterMin <= 0 {
		return 8, maxZoom
	}
	minZoom = rasterMin - 1
	if minZoom > maxZoom {
		minZoom = maxZoom
	}
	return minZoom, maxZoom
}
