/**
 * Zoom limits that keep the MapLibre basemap on screen.
 *
 * MapLibre's camera zoom is one below Leaflet's, because Leaflet addresses
 * 256px tiles and MapLibre's world is 512px at zoom 0. A 256px raster is
 * therefore fetched at the Leaflet zoom, and a 512px vector tile at
 * Leaflet zoom − 1. Below a source's own minimum MapLibre draws nothing
 * (it does not scale that zoom up), which is the empty gray map.
 */

/** MapLibre refuses camera zooms above this. */
export const MAPLIBRE_MAX_CAMERA_ZOOM = 22;

/**
 * Tippecanoe writes vector tiles from this zoom up. Archives imported before
 * the overview step still start here, so the camera must not go lower.
 */
export const VECTOR_TILE_MIN_ZOOM = 8;

/** Highest Leaflet zoom the MapLibre camera can follow. */
const LEAFLET_ZOOM_LIMIT = MAPLIBRE_MAX_CAMERA_ZOOM + 1;

/** Zoom steps allowed past the sharpest known tiles, which are scaled up. */
const OVERZOOM_STEPS = 4;

export interface LeafletZoomRange {
  minZoom: number;
  maxZoom: number;
}

export interface BasemapSourceZoom {
  type?: string;
  minzoom?: number;
  tileSize?: number;
}

export interface GroundLayer {
  type?: string;
  source?: string;
  layout?: { visibility?: string };
}

function positiveZoom(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.round(value);
}

/**
 * Leaflet zoom limits for a world whose map.json describes the raster pyramid.
 * The widest zoom still has vector tiles, and zooming past the native raster
 * stops at MapLibre's own camera limit rather than requesting missing tiles.
 */
export function mapLibreLeafletZoomRange(world: {
  minZoom?: number;
  maxZoom?: number;
}): LeafletZoomRange {
  const overview = positiveZoom(world.minZoom, VECTOR_TILE_MIN_ZOOM);
  const minZoom = Math.max(overview, VECTOR_TILE_MIN_ZOOM + 1);
  // A maximum below the overview is not from this pyramid: the world loader
  // fills in the legacy raster default when map.json leaves it out. MapLibre
  // scales the sharpest tiles up, so an unknown maximum only needs its limit.
  const nativeMax = positiveZoom(world.maxZoom, 0);
  if (nativeMax < overview) return { minZoom, maxZoom: LEAFLET_ZOOM_LIMIT };
  const maxZoom = Math.min(
    LEAFLET_ZOOM_LIMIT,
    Math.max(minZoom, nativeMax + OVERZOOM_STEPS),
  );
  return { minZoom, maxZoom };
}

/**
 * Limits once the loaded archives report their floor. An incomplete map.json
 * can put the configured maximum below that floor, so the maximum moves up
 * with it; otherwise the view would be stuck at a single zoom.
 */
export function zoomRangeForArchiveFloor(
  configured: LeafletZoomRange,
  archiveFloor: number,
): LeafletZoomRange {
  if (archiveFloor <= configured.minZoom) return configured;
  const minZoom = Math.min(LEAFLET_ZOOM_LIMIT, archiveFloor);
  const maxZoom = Math.min(
    LEAFLET_ZOOM_LIMIT,
    Math.max(configured.maxZoom, minZoom + OVERZOOM_STEPS),
  );
  return { minZoom, maxZoom };
}

/**
 * Source ids of raster and fill layers that are actually drawn. A hidden
 * satellite layer still has metadata, but it must not decide the camera floor.
 */
export function visibleGroundSourceIDs(layers: readonly GroundLayer[] | undefined): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const layer of layers ?? []) {
    if (layer.layout?.visibility === "none") continue;
    if (layer.type !== "raster" && layer.type !== "fill") continue;
    if (!layer.source || seen.has(layer.source)) continue;
    seen.add(layer.source);
    ids.push(layer.source);
  }
  return ids;
}

/**
 * Leaflet zoom at which every ground source in the loaded style can draw.
 * Raster-DEM (the heightmap) is not the painted basemap, so its narrower
 * pyramid must not hide the color relief underneath it.
 */
export function leafletMinZoomForBasemapSources(
  sources: readonly BasemapSourceZoom[],
): number {
  let earliestRaster = Number.POSITIVE_INFINITY;
  let earliestVector = Number.POSITIVE_INFINITY;
  for (const source of sources) {
    if (source.type !== "raster" && source.type !== "vector") continue;
    const sourceMin = source.minzoom ?? 0;
    if (!Number.isFinite(sourceMin) || sourceMin <= 0) continue;
    const tileSize = source.tileSize ?? (source.type === "raster" ? 256 : 512);
    if (!Number.isFinite(tileSize) || tileSize <= 0) continue;
    const extra = Math.round(Math.log2(512 / tileSize));
    const leafletMin = sourceMin - extra + 1;
    if (source.type === "raster") earliestRaster = Math.min(earliestRaster, leafletMin);
    else earliestVector = Math.min(earliestVector, leafletMin);
  }
  const floors = [earliestRaster, earliestVector].filter((zoom) => Number.isFinite(zoom));
  if (floors.length === 0) return 0;
  return Math.max(0, ...floors);
}

export interface BasemapZoomMap {
  getStyle?: () => {
    layers?: GroundLayer[];
    sources?: Record<string, BasemapSourceZoom>;
  } | undefined;
  getSource?: (id: string) => BasemapSourceZoom | undefined;
}

/**
 * Floor for the layers the active style paints. Sources that are hidden or
 * not loaded yet are left out, so a satellite header cannot pin the camera
 * before the relief archive, and switching to Topo can lower the floor again.
 */
export function leafletMinZoomForVisibleGround(glMap: BasemapZoomMap): number {
  const style = glMap.getStyle?.();
  const ids = visibleGroundSourceIDs(style?.layers);
  if (ids.length === 0) return 0;
  const sources = ids.map((id) => {
    const runtime = glMap.getSource?.(id);
    const declared = style?.sources?.[id];
    return {
      type: runtime?.type ?? declared?.type,
      minzoom: runtime?.minzoom ?? declared?.minzoom,
      tileSize: runtime?.tileSize ?? declared?.tileSize,
    };
  });
  return leafletMinZoomForBasemapSources(sources);
}
