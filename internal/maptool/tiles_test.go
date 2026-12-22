package maptool

import (
	"testing"

	"github.com/stretchr/testify/assert"
)

func TestMercatorZoomForWorld(t *testing.T) {
	tests := []struct {
		worldSize int
		imageSize int
		wantMin   int
		wantMax   int
	}{
		{30720, 30720, 10, 18}, // Altis: 0.276° → min z10, native z18
		{8192, 4096, 12, 17},   // Stratis: 0.074° → min z12, native z17
	}
	for _, tt := range tests {
		minZ, maxZ := MercatorZoomForWorld(tt.worldSize, tt.imageSize)
		assert.Equal(t, tt.wantMin, minZ, "MercatorZoomForWorld(%d, %d) minZoom", tt.worldSize, tt.imageSize)
		assert.Equal(t, tt.wantMax, maxZ, "MercatorZoomForWorld(%d, %d) maxZoom", tt.worldSize, tt.imageSize)
	}
}

func TestRasterZoomRange(t *testing.T) {
	// Unknown size keeps the historical z8–z18 pyramid.
	minZ, maxZ := RasterZoomRange(0, 0)
	assert.Equal(t, 8, minZ)
	assert.Equal(t, 18, maxZ)

	// Altis's mercator minimum is 10; overviews still start at 8.
	minZ, maxZ = RasterZoomRange(30720, 0)
	assert.Equal(t, 8, minZ)
	assert.Equal(t, 18, maxZ)

	// Stratis native resolution is z17, not a hardcoded z18.
	minZ, maxZ = RasterZoomRange(8192, 4096)
	assert.Equal(t, 8, minZ)
	assert.Equal(t, 17, maxZ)

	// A world larger than one z8 tile must include that coarser overview.
	minZ, maxZ = RasterZoomRange(500000, 500000)
	assert.Equal(t, 6, minZ)
	assert.Equal(t, 18, maxZ)

	// Native zoom is capped at MapLibre's own maximum.
	minZ, maxZ = RasterZoomRange(30720, 30720*64)
	assert.Equal(t, 8, minZ)
	assert.Equal(t, 22, maxZ)

	// Wider than 360°: the mercator overview would be negative.
	minZ, maxZ = RasterZoomRange(50_000_000, 50_000_000)
	assert.Equal(t, 0, minZ)
	assert.Equal(t, 18, maxZ)

	// One-pixel source on a 1° world: native zoom is coarser than the overview.
	minZ, maxZ = RasterZoomRange(111320, 1)
	assert.Equal(t, 8, minZ)
	assert.Equal(t, 8, maxZ)
}

func TestVectorTileZoom(t *testing.T) {
	minZ, maxZ := VectorTileZoom(0)
	assert.Equal(t, 8, minZ)
	assert.Equal(t, 17, maxZ)

	// One step below the raster overview, so the widest Leaflet zoom still
	// has vector tiles at MapLibre's camera zoom.
	minZ, maxZ = VectorTileZoom(8)
	assert.Equal(t, 7, minZ)
	assert.Equal(t, 17, maxZ)

	minZ, maxZ = VectorTileZoom(1)
	assert.Equal(t, 0, minZ)
	assert.Equal(t, 17, maxZ)

	minZ, maxZ = VectorTileZoom(30)
	assert.Equal(t, 17, minZ)
	assert.Equal(t, 17, maxZ)
}
