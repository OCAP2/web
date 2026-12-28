package maptool

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestCategorizeLayer(t *testing.T) {
	tests := []struct {
		name     string
		expected string
	}{
		{"sea", "sea"},
		{"forest", "forest"},
		{"rocks", "rocks"},
		{"house", "buildings"},
		{"trail", "trail"},
		{"track", "track"},
		{"road", "road"},
		{"main_road", "main_road"},
		{"runway", "runway"},
		{"road-bridge", "bridges"},
		{"main_road-bridge", "bridges"},
		{"track-bridge", "bridges"},
		{"trail-bridge", "bridges"},
		{"railway", "railway"},
		{"powerline", "powerline"},
		{"contours", "contours"},
		{"contours05", "contours"},
		{"contours10", "contours"},
		{"contours50", "contours"},
		{"contours100", "contours"},
		{"tree", "vegetation"},
		{"hill", "labels"},
		{"namemarine", "labels"},
		{"namelocal", "labels"},
		{"namevillage", "labels"},
		{"namecity", "labels"},
		{"namecitycapital", "labels"},
		{"citycenter", "labels"},
		// Icon objects
		{"church", "icons"},
		{"lighthouse", "icons"},
		{"hospital", "icons"},
		{"fuelstation", "icons"},
		{"bunker", "icons"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			assert.Equal(t, tt.expected, categorizeLayer(tt.name))
		})
	}
}

func TestCategorizeLayer_UnknownReturnsOther(t *testing.T) {
	assert.Equal(t, "other", categorizeLayer("unknown_layer"))
}

func TestIsLayerVisible(t *testing.T) {
	allVisible := layerVisibility{
		seaLand: true, seaWater: true,
		forest: true, rocks: true, roads: true, buildings: true,
		contours: true, labels: true, icons: true,
		bridges: true, railway: true, powerline: true, vegetation: true,
	}
	noneVisible := layerVisibility{}

	// All visible
	assert.True(t, isLayerVisible("sea", allVisible))
	assert.True(t, isLayerVisible("forest", allVisible))
	assert.True(t, isLayerVisible("road", allVisible))
	assert.True(t, isLayerVisible("trail", allVisible))
	assert.True(t, isLayerVisible("main_road", allVisible))
	assert.True(t, isLayerVisible("namecity", allVisible))
	assert.True(t, isLayerVisible("church", allVisible))
	assert.True(t, isLayerVisible("tree", allVisible))

	// None visible
	assert.False(t, isLayerVisible("forest", noneVisible))
	assert.False(t, isLayerVisible("road", noneVisible))
	assert.False(t, isLayerVisible("namecity", noneVisible))
	assert.False(t, isLayerVisible("church", noneVisible))

	// Unknown layers are always visible
	assert.True(t, isLayerVisible("unknown_layer", noneVisible))
}

func TestIsLayerVisible_SeaPartial(t *testing.T) {
	// Sea visible if either seaLand or seaWater is true
	landOnly := layerVisibility{seaLand: true}
	waterOnly := layerVisibility{seaWater: true}
	neither := layerVisibility{}

	assert.True(t, isLayerVisible("sea", landOnly))
	assert.True(t, isLayerVisible("sea", waterOnly))
	assert.False(t, isLayerVisible("sea", neither))
}

func TestGetLayerStyles_Known(t *testing.T) {
	styles := GetLayerStyles("road")
	require.Len(t, styles, 2, "road should have outline + fill")
	assert.Equal(t, "road-outline", styles[0].ID)
	assert.Equal(t, "road", styles[1].ID)
	assert.Equal(t, "line", styles[0].Type)
}

func TestGetLayerStyles_Fallback(t *testing.T) {
	styles := GetLayerStyles("unknown_layer")
	require.Len(t, styles, 1)
	assert.Equal(t, "unknown_layer", styles[0].ID)
	assert.Equal(t, "circle", styles[0].Type)
}

func TestBuildVectorFeatureLayers_SortsCorrectly(t *testing.T) {
	// Input in wrong order: labels before roads
	layers := []string{"namecity", "road", "sea", "forest", "contours"}
	result := buildVectorFeatureLayers(layers, layerVisStandard)

	// Extract layer IDs in order
	var ids []string
	for _, l := range result {
		m := l.(map[string]interface{})
		ids = append(ids, m["id"].(string))
	}

	// Verify order: sea < contours < forest < road < namecity
	idxSea := indexOf(ids, "land")
	idxContours := indexOf(ids, "contours")
	idxForest := indexOf(ids, "forest")
	idxRoad := indexOf(ids, "road-outline")
	idxCity := indexOf(ids, "namecity")

	assert.Greater(t, idxContours, idxSea, "contours should be above sea")
	assert.Greater(t, idxForest, idxContours, "forest should be above contours")
	assert.Greater(t, idxRoad, idxForest, "road should be above forest")
	assert.Greater(t, idxCity, idxRoad, "namecity should be above road")
}

func TestBuildVectorFeatureLayers_RoadSubOrder(t *testing.T) {
	layers := []string{"main_road", "trail", "road", "track"}
	result := buildVectorFeatureLayers(layers, layerVisStandard)

	var ids []string
	for _, l := range result {
		m := l.(map[string]interface{})
		ids = append(ids, m["id"].(string))
	}

	// trail < track < road < main_road (each has outline + fill)
	idxTrail := indexOf(ids, "trail")
	idxTrack := indexOf(ids, "track")
	idxRoad := indexOf(ids, "road")
	idxMain := indexOf(ids, "main_road")

	assert.Greater(t, idxTrack, idxTrail, "track should be above trail")
	assert.Greater(t, idxRoad, idxTrack, "road should be above track")
	assert.Greater(t, idxMain, idxRoad, "main_road should be above road")
}

func TestBuildVectorFeatureLayers_FiltersInvisible(t *testing.T) {
	layers := []string{"forest", "road", "namecity"}
	vis := layerVisibility{roads: true, labels: true} // forest disabled
	result := buildVectorFeatureLayers(layers, vis)

	var ids []string
	for _, l := range result {
		m := l.(map[string]interface{})
		ids = append(ids, m["id"].(string))
	}

	assert.Equal(t, -1, indexOf(ids, "forest"), "forest should be filtered out")
	assert.NotEqual(t, -1, indexOf(ids, "namecity"), "namecity should be present")
}

func TestBuildVectorFeatureLayers_DoesNotMutateInput(t *testing.T) {
	layers := []string{"namecity", "road", "sea"}
	original := make([]string, len(layers))
	copy(original, layers)

	buildVectorFeatureLayers(layers, layerVisStandard)

	assert.Equal(t, original, layers, "input slice should not be mutated")
}

func TestCopyMap(t *testing.T) {
	original := map[string]interface{}{"a": 1, "b": "two"}
	copied := copyMap(original)

	assert.Equal(t, original, copied)

	// Mutating copy should not affect original
	copied["c"] = 3
	assert.NotContains(t, original, "c")
}

func TestCopyMap_Nil(t *testing.T) {
	assert.Nil(t, copyMap(nil))
}

func TestGenerateStyleDocument_Structure(t *testing.T) {
	cfg := StyleConfig{
		WorldName:    "altis",
		URLPrefix:    "images/maps/altis/tiles",
		VectorLayers: []string{"sea", "road", "namecity"},
		HasSatellite: true,
		GlyphsURL:    "images/maps/fonts/{fontstack}/{range}.pbf",
	}

	doc := GenerateStyleDocument(cfg, StyleColorRelief)

	assert.Equal(t, 8, doc["version"])
	assert.Equal(t, "altis-color-relief", doc["name"])
	assert.NotNil(t, doc["sources"])
	assert.NotNil(t, doc["layers"])
	assert.Equal(t, "images/maps/sprites/sprite", doc["sprite"])
	assert.Equal(t, "images/maps/fonts/{fontstack}/{range}.pbf", doc["glyphs"])
}

func TestGenerateStyleDocument_Variants(t *testing.T) {
	cfg := StyleConfig{
		WorldName:    "stratis",
		URLPrefix:    "images/maps/stratis",
		VectorLayers: []string{"sea"},
		HasSatellite: true,
		HasHeightmap: true,
		HasHillshade: true,
	}

	for _, variant := range []StyleVariant{StyleColorRelief, StyleTopo, StyleTopoDark, StyleTopoRelief} {
		t.Run(string(variant), func(t *testing.T) {
			doc := GenerateStyleDocument(cfg, variant)
			assert.Equal(t, "stratis-"+string(variant), doc["name"])
			layers := doc["layers"].([]interface{})
			assert.NotEmpty(t, layers)
			// First layer is always background
			first := layers[0].(map[string]interface{})
			assert.Equal(t, "background", first["id"])
		})
	}
}

func TestGenerateStyleDocument_Sources(t *testing.T) {
	cfg := StyleConfig{
		WorldName:      "altis",
		URLPrefix:      "images/maps/altis",
		VectorLayers:   []string{"sea"},
		HasSatellite:   true,
		HasHeightmap:   true,
		HasHillshade:   true,
		HasBathymetry:  true,
		HasColorRelief: true,
	}

	// Color-relief references: features, color-relief, hillshade, satellite — but NOT heightmap or bathymetry
	doc := GenerateStyleDocument(cfg, StyleColorRelief)
	sources := doc["sources"].(map[string]interface{})

	assert.Contains(t, sources, "features")
	assert.Contains(t, sources, "satellite")
	assert.Contains(t, sources, "hillshade")
	assert.Contains(t, sources, "color-relief")
	assert.NotContains(t, sources, "heightmap", "heightmap not referenced by color-relief layers")
	assert.NotContains(t, sources, "bathymetry", "bathymetry not referenced by color-relief layers")
}

func TestGenerateStyleDocument_NoOptionalSources(t *testing.T) {
	cfg := StyleConfig{
		WorldName:    "test",
		URLPrefix:    "images/maps/test",
		VectorLayers: []string{"sea"},
	}

	doc := GenerateStyleDocument(cfg, StyleColorRelief)
	sources := doc["sources"].(map[string]interface{})

	assert.Contains(t, sources, "features")
	assert.NotContains(t, sources, "satellite")
	assert.NotContains(t, sources, "heightmap")
	assert.NotContains(t, sources, "hillshade")
	assert.NotContains(t, sources, "bathymetry")
	assert.NotContains(t, sources, "color-relief")
}

func TestGenerateStyleDocument_SourcesPerVariant(t *testing.T) {
	cfg := StyleConfig{
		WorldName:      "test",
		URLPrefix:      "images/maps/test",
		VectorLayers:   []string{"sea", "road"},
		HasSatellite:   true,
		HasHeightmap:   true,
		HasHillshade:   true,
		HasBathymetry:  true,
		HasColorRelief: true,
	}

	getSources := func(variant StyleVariant) map[string]interface{} {
		doc := GenerateStyleDocument(cfg, variant)
		return doc["sources"].(map[string]interface{})
	}

	tests := []struct {
		variant  StyleVariant
		expected []string
		banned   []string
	}{
		{StyleTopo, []string{"features"}, []string{"color-relief", "bathymetry", "heightmap", "satellite"}},
		{StyleTopoDark, []string{"features"}, []string{"color-relief", "bathymetry", "heightmap", "satellite"}},
		{StyleTopoRelief, []string{"features", "bathymetry"}, []string{"satellite", "color-relief"}},
		{StyleColorRelief, []string{"features", "color-relief", "hillshade", "satellite"}, []string{"heightmap", "bathymetry"}},
		{StyleSatellite, []string{"features", "satellite", "hillshade"}, []string{"color-relief", "heightmap", "bathymetry"}},
	}

	for _, tt := range tests {
		t.Run(string(tt.variant), func(t *testing.T) {
			sources := getSources(tt.variant)
			for _, s := range tt.expected {
				assert.Contains(t, sources, s)
			}
			for _, s := range tt.banned {
				assert.NotContains(t, sources, s)
			}
		})
	}
}

func TestTopoLabelMinZoom(t *testing.T) {
	// Known labels should have configured min zoom
	assert.Equal(t, 10, topoLabelMinZoom("namecitycapital"))
	assert.Equal(t, 12, topoLabelMinZoom("namecity"))
	assert.Equal(t, 14, topoLabelMinZoom("namevillage"))
	assert.Equal(t, 14, topoLabelMinZoom("namelocal"))
	assert.Equal(t, 14, topoLabelMinZoom("citycenter"))

	// Unknown label returns 0
	assert.Equal(t, 0, topoLabelMinZoom("unknown_layer"))
	assert.Equal(t, 0, topoLabelMinZoom("hill"))
}

func TestTopoTextLayoutZoomed_Known(t *testing.T) {
	layout := topoTextLayoutZoomed("namecity")
	assert.NotNil(t, layout["text-field"])
	assert.NotNil(t, layout["text-size"])
	// text-size should be an interpolation expression (array)
	textSize, ok := layout["text-size"].([]interface{})
	assert.True(t, ok)
	assert.Equal(t, "interpolate", textSize[0])
}

func TestTopoTextLayoutZoomed_Unknown(t *testing.T) {
	layout := topoTextLayoutZoomed("unknown_layer")
	// Should fall back to topoTextLayout (non-zoomed)
	assert.NotNil(t, layout["text-field"])
}

func TestIsLayerVisible_Runway(t *testing.T) {
	vis := layerVisibility{roads: true}
	assert.True(t, isLayerVisible("runway", vis))

	vis2 := layerVisibility{roads: false}
	assert.False(t, isLayerVisible("runway", vis2))
}

func TestIsLayerVisible_Railway(t *testing.T) {
	vis := layerVisibility{railway: true}
	assert.True(t, isLayerVisible("railway", vis))
	vis2 := layerVisibility{railway: false}
	assert.False(t, isLayerVisible("railway", vis2))
}

func TestIsLayerVisible_Powerline(t *testing.T) {
	vis := layerVisibility{powerline: true}
	assert.True(t, isLayerVisible("powerline", vis))
	vis2 := layerVisibility{powerline: false}
	assert.False(t, isLayerVisible("powerline", vis2))
}

func TestIsLayerVisible_Contours(t *testing.T) {
	vis := layerVisibility{contours: true}
	assert.True(t, isLayerVisible("contours", vis))
	assert.True(t, isLayerVisible("contours05", vis))
	assert.True(t, isLayerVisible("contours50", vis))
	vis2 := layerVisibility{contours: false}
	assert.False(t, isLayerVisible("contours", vis2))
}

func TestIsLayerVisible_Rocks(t *testing.T) {
	vis := layerVisibility{rocks: true}
	assert.True(t, isLayerVisible("rocks", vis))
	vis2 := layerVisibility{rocks: false}
	assert.False(t, isLayerVisible("rocks", vis2))
}

func TestIsLayerVisible_Vegetation(t *testing.T) {
	vis := layerVisibility{vegetation: true}
	assert.True(t, isLayerVisible("tree", vis))
	vis2 := layerVisibility{vegetation: false}
	assert.False(t, isLayerVisible("tree", vis2))
}

func TestIsLayerVisible_Icons(t *testing.T) {
	vis := layerVisibility{icons: true}
	assert.True(t, isLayerVisible("church", vis))
	vis2 := layerVisibility{icons: false}
	assert.False(t, isLayerVisible("church", vis2))
}

func TestIsLayerVisible_Labels(t *testing.T) {
	vis := layerVisibility{labels: true}
	assert.True(t, isLayerVisible("namecity", vis))
	vis2 := layerVisibility{labels: false}
	assert.False(t, isLayerVisible("namecity", vis2))
}

func TestIsLayerVisible_Buildings(t *testing.T) {
	vis := layerVisibility{buildings: true}
	assert.True(t, isLayerVisible("house", vis))
	vis2 := layerVisibility{buildings: false}
	assert.False(t, isLayerVisible("house", vis2))
}

func TestBuildVectorFeatureLayers_SeaOpacity(t *testing.T) {
	layers := []string{"sea"}
	vis := layerVisibility{seaLand: true, seaWater: true, seaOpacity: 0.5}
	result := buildVectorFeatureLayers(layers, vis)

	// Find the "sea" layer and check paint opacity
	for _, l := range result {
		m := l.(map[string]interface{})
		if m["id"] == "sea" {
			paint := m["paint"].(map[string]interface{})
			assert.Equal(t, 0.5, paint["fill-opacity"])
		}
	}
}

func TestBuildVectorFeatureLayers_SeaLandHidden(t *testing.T) {
	layers := []string{"sea"}
	vis := layerVisibility{seaLand: false, seaWater: true}
	result := buildVectorFeatureLayers(layers, vis)

	var ids []string
	for _, l := range result {
		m := l.(map[string]interface{})
		ids = append(ids, m["id"].(string))
	}
	assert.Equal(t, -1, indexOf(ids, "land"), "land should be filtered when seaLand=false")
	assert.NotEqual(t, -1, indexOf(ids, "sea"), "sea should still be present")
}

func TestBuildVectorFeatureLayers_SeaWaterHidden(t *testing.T) {
	layers := []string{"sea"}
	vis := layerVisibility{seaLand: true, seaWater: false}
	result := buildVectorFeatureLayers(layers, vis)

	var ids []string
	for _, l := range result {
		m := l.(map[string]interface{})
		ids = append(ids, m["id"].(string))
	}
	assert.NotEqual(t, -1, indexOf(ids, "land"), "land should be present")
	assert.Equal(t, -1, indexOf(ids, "sea"), "sea should be filtered when seaWater=false")
}

func TestGetLayerStyles_BridgeLayer(t *testing.T) {
	styles := GetLayerStyles("road-bridge")
	require.NotEmpty(t, styles)
	assert.Equal(t, "bridges", categorizeLayer("road-bridge"))
}

func TestGetLayerStyles_ContourIntervals(t *testing.T) {
	// contours05 should get contour-specific styles
	styles := GetLayerStyles("contours05")
	require.NotEmpty(t, styles)
}

func TestIsLayerVisible_Bridges(t *testing.T) {
	vis := layerVisibility{bridges: true}
	assert.True(t, isLayerVisible("road-bridge", vis))
	vis2 := layerVisibility{bridges: false}
	assert.False(t, isLayerVisible("road-bridge", vis2))
}

func TestBuildVectorFeatureLayers_FallbackLayer(t *testing.T) {
	// "custom_unknown" categorizes as "other" which is not in topoRenderOrder
	// so it hits the fallback code path
	layers := []string{"sea", "custom_unknown"}
	result := buildVectorFeatureLayers(layers, layerVisStandard)

	var ids []string
	for _, l := range result {
		m := l.(map[string]interface{})
		ids = append(ids, m["id"].(string))
	}
	// "custom_unknown" should be present via fallback with a circle style
	assert.NotEqual(t, -1, indexOf(ids, "custom_unknown"), "unknown layer should be included via fallback")
}

func TestBuildTopoVectorFeatureLayers_Fallback(t *testing.T) {
	// "hill" is a valid known layer but NOT in topoLayerOrder → hits fallback
	layers := []string{"sea", "hill"}
	result := buildTopoVectorFeatureLayers(layers)

	var ids []string
	for _, l := range result {
		m := l.(map[string]interface{})
		ids = append(ids, m["id"].(string))
	}
	assert.NotEqual(t, -1, indexOf(ids, "hill"), "hill should be present via fallback in topo layer order")
}

func TestLayerStyleToMap_WithFilter(t *testing.T) {
	style := LayerStyle{
		ID:          "test",
		Type:        "fill",
		SourceLayer: "test-src",
		MinZoom:     10,
		MaxZoom:     16,
		Filter:      []interface{}{"==", "type", "major"},
		Paint:       map[string]interface{}{"fill-color": "#000"},
		Layout:      map[string]interface{}{"visibility": "visible"},
	}
	m := layerStyleToMap(style)
	assert.Equal(t, "test", m["id"])
	assert.Equal(t, 10, m["minzoom"])
	assert.Equal(t, 16, m["maxzoom"])
	assert.NotNil(t, m["filter"])
	assert.NotNil(t, m["paint"])
	assert.NotNil(t, m["layout"])
}

func indexOf(slice []string, val string) int {
	for i, s := range slice {
		if s == val {
			return i
		}
	}
	return -1
}
