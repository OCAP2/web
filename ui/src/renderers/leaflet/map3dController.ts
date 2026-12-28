import { briefingIcon } from "./briefingIcon";
import type { CustomRenderMethodInput, MapMouseEvent } from "maplibre-gl";
import L from "leaflet";
import { distance2D } from "../../utils/math";
import { formatMeasurementDistance } from "../../utils/measurement";
import type { ArmaCoord } from "../../utils/coordinates";
import { METERS_PER_DEGREE } from "../../utils/coordinates";
import type { WorldConfig, AliveState, Side } from "../../data/types";
import type {
  BriefingMarkerDef,
  BriefingMarkerState,
  CrewInfo,
  GridCamera,
  Map3DOptions,
} from "../renderer.types";
import type { GridCell } from "./gridUtils";
import type { CanvasIconCache } from "./canvasIcons";
import { resolveVariant } from "./canvasIcons";
import { ballisticProgress } from "../../playback/ballistics";
import { loadMaplibre } from "./maplibreLoader";

const SIDE_COLORS: Record<Side, string> = {
  WEST: "#00a8ff",
  EAST: "#ff0000",
  GUER: "#00cc00",
  CIV: "#c900ff",
  VIRTUAL: "#c9a227",
};

const HIT_FLASH_DURATION_MS = 300;
const AIRBORNE_TYPES = new Set(["heli", "plane", "parachute"]);
const DEFAULT_PITCH = 55;
const MAX_PITCH = 80;

export interface Entity3DSnapshot {
  id: number;
  x: number;
  y: number;
  z: number;
  direction: number;
  iconType: string;
  iconVariant: string;
  iconSize: [number, number];
  opacity: number;
  name: string;
  side: Side | null;
  crew?: CrewInfo;
  isPlayer: boolean;
  isInVehicle: boolean;
  alive: AliveState;
  hitActive: boolean;
}

export interface Projectile3DSnapshot {
  x: number;
  y: number;
  z: number;
  direction: number;
  iconUrl: string;
  iconSize: [number, number];
  opacity: number;
  text: string;
}

export interface FireLine3DSnapshot {
  fromX: number;
  fromY: number;
  fromZ: number;
  toX: number;
  toY: number;
  toZ: number;
  color: string;
  weight: number;
  opacity: number;
  animated?: boolean;
  speedMps?: number;
  airFriction?: number;
  launchOffsetSec?: number;
  distanceMeters?: number;
  flightTimeSec?: number;
  elapsedSec?: number;
  started?: boolean;
  captureDelaySec?: number;
}

export interface Briefing3DRecord {
  id: number;
  def: BriefingMarkerDef;
  state: BriefingMarkerState | null;
}

export interface Map3DControllerCallbacks {
  getEntities: () => Entity3DSnapshot[];
  getProjectiles: () => Projectile3DSnapshot[];
  getFireLines: () => FireLine3DSnapshot[];
  getBriefingMarkers: () => Briefing3DRecord[];
  getNameDisplayMode: () => "players" | "all" | "none";
  getMarkerDisplayMode: () => "all" | "noLabels" | "none";
  getProjectileLabelsVisible: () => boolean;
  getLayerVisibility: () => Record<string, boolean>;
  fetchStyle: (url: string) => Promise<Record<string, unknown>>;
  transformRequest: (url: string) => { url: string };
  onBearingChange: (bearing: number) => void;
  onDragStart: () => void;
  onZoom: () => void;
  onClick: (armaPos: ArmaCoord) => void;
  onInitFailure: () => void;
  onContextMenu: (armaPos: ArmaCoord, clientX: number, clientY: number) => void;
}

interface ProjectedPoint {
  x: number;
  y: number;
}

interface MapLibreRuntime {
  Map: new (opts: Record<string, unknown>) => MapLibreMapLike;
  MercatorCoordinate: {
    fromLngLat: (
      lngLat: [number, number],
      altitude?: number,
    ) => { x: number; y: number; z: number };
  };
}

interface MapLibreMapLike {
  getCanvas: () => HTMLCanvasElement;
  getCenter: () => { lng: number; lat: number };
  getZoom: () => number;
  getPitch: () => number;
  getBearing: () => number;
  setStyle: (style: Record<string, unknown>, options?: { diff: boolean }) => void;
  getStyle: () => { layers?: Array<Record<string, unknown>> } | undefined;
  getSource: (id: string) => { setData?: (data: unknown) => void } | undefined;
  addSource: (id: string, source: Record<string, unknown>) => void;
  getLayer: (id: string) => Record<string, unknown> | undefined;
  addLayer: (layer: Record<string, unknown>) => void;
  setLayoutProperty: (layerId: string, name: string, value: unknown) => void;
  setLayerZoomRange: (layerId: string, minzoom: number, maxzoom: number) => void;
  setTerrain: (terrain: { source: string; exaggeration: number } | null) => void;
  setSky?: (sky: Record<string, unknown> | undefined) => void;
  queryTerrainElevation?: (lngLat: [number, number]) => number | null;
  project: (lngLat: [number, number]) => { x: number; y: number };
  jumpTo: (opts: Record<string, unknown>) => void;
  easeTo: (opts: Record<string, unknown>) => void;
  fitBounds: (bounds: [[number, number], [number, number]], opts?: Record<string, unknown>) => void;
  resize: () => void;
  remove: () => void;
  on: (event: string, cb: (...args: unknown[]) => void) => void;
}

function armaToLngLat(x: number, y: number): [number, number] {
  return [x / METERS_PER_DEGREE, y / METERS_PER_DEGREE];
}

function lngLatToArma(lng: number, lat: number): ArmaCoord {
  return [lng * METERS_PER_DEGREE, lat * METERS_PER_DEGREE];
}

/**
 * Compute ellipse or rectangle polygon ring in [lng, lat] for draping on 3D terrain.
 */
function buildBriefingPolygonRing(
  def: BriefingMarkerDef,
  state: BriefingMarkerState,
): [number, number][] | null {
  if (def.shape === "POLYGON") {
    if (!state.points || state.points.length < 3) return null;
    const ring = state.points.map((p) => armaToLngLat(p[0], p[1]));
    ring.push(ring[0]);
    return ring;
  }

  const [cx, cy] = state.position;
  const rx = def.size?.[0] ?? 100;
  const ry = def.size?.[1] ?? 100;
  const rad = (-state.direction * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  const rotatePoint = (dx: number, dy: number): [number, number] => {
    const px = cx + dx * cos - dy * sin;
    const py = cy + dx * sin + dy * cos;
    return armaToLngLat(px, py);
  };

  if (def.shape === "RECTANGLE") {
    const p1 = rotatePoint(-rx, -ry);
    const p2 = rotatePoint(rx, -ry);
    const p3 = rotatePoint(rx, ry);
    const p4 = rotatePoint(-rx, ry);
    return [p1, p2, p3, p4, p1];
  }

  if (def.shape === "ELLIPSE") {
    const segments = 32;
    const ring: [number, number][] = [];
    for (let i = 0; i <= segments; i++) {
      const theta = (i / segments) * Math.PI * 2;
      ring.push(rotatePoint(Math.cos(theta) * rx, Math.sin(theta) * ry));
    }
    return ring;
  }

  return null;
}

/**
 * Interactive native MapLibre 3D view controller.
 *
 * Mounted on top of the 2D Leaflet container only while 3D mode is active.
 * Renders 3D DEM terrain, extruded buildings/bridges, atmospheric sky, draped
 * tactical briefing shapes, and a synchronized 60 FPS 3D-projected overlay for
 * units, vehicles, airborne drop-lines, projectiles, and firelines.
 */
export class Map3DController {
  private wrapper: HTMLDivElement;
  private mapDiv: HTMLDivElement;
  private overlayCanvas: HTMLCanvasElement;
  private overlayCtx: CanvasRenderingContext2D;
  private resizeObserver: ResizeObserver | null = null;
  private glMap: MapLibreMapLike | null = null;
  private maplibregl: MapLibreRuntime | null = null;
  private disposed = false;
  private styleLoaded = false;
  private projectionMatrix: ArrayLike<number> | null = null;
  private animFrameId: number | null = null;
  private dpr = 1;
  private width = 1;
  private height = 1;
  private lastBearing = 0;
  private pendingCamera?: GridCamera;

  private world: WorldConfig;
  private iconCache: CanvasIconCache;
  private callbacks: Map3DControllerCallbacks;
  private options: Map3DOptions;
  private selectedGrid: GridCell | null = null;
  private measurementPoints: readonly ArmaCoord[] = [];
  private measurementLabels: string[] = [];
  private activeStyleUrl: string;
  private styleLoadSeq = 0;
  private rightDown: {
    x: number;
    y: number;
    bearing: number;
    pitch: number;
    moved: boolean;
  } | null = null;
  private readonly onMouseDownCapture = (ev: MouseEvent): void => {
    if (ev.button !== 2 || !this.glMap) {
      this.rightDown = null;
      return;
    }
    this.rightDown = {
      x: ev.clientX,
      y: ev.clientY,
      bearing: this.glMap.getBearing(),
      pitch: this.glMap.getPitch(),
      moved: false,
    };
  };
  private readonly onMouseMoveCapture = (ev: MouseEvent): void => {
    if (!this.rightDown || this.rightDown.moved) return;
    if (Math.hypot(ev.clientX - this.rightDown.x, ev.clientY - this.rightDown.y) > 4) {
      this.rightDown.moved = true;
    }
  };
  private onContextMenu(event: MapMouseEvent): void {
    const down = this.rightDown;
    this.rightDown = null;
    if (!this.glMap || this.disposed) return;
    if (down && (
      down.moved ||
      Math.abs(this.glMap.getBearing() - down.bearing) > 0.1 ||
      Math.abs(this.glMap.getPitch() - down.pitch) > 0.1
    )) return;

    const { lngLat, originalEvent } = event;
    if (Number.isFinite(lngLat.lng) && Number.isFinite(lngLat.lat)) {
      this.callbacks.onContextMenu(
        lngLatToArma(lngLat.lng, lngLat.lat),
        originalEvent.clientX,
        originalEvent.clientY,
      );
    }
  }

  constructor(
    parentContainer: HTMLElement,
    world: WorldConfig,
    iconCache: CanvasIconCache,
    initialStyleUrl: string,
    initialCenter: ArmaCoord,
    initialLeafletZoom: number,
    options: Map3DOptions,
    callbacks: Map3DControllerCallbacks,
  ) {
    this.world = world;
    this.iconCache = iconCache;
    this.activeStyleUrl = initialStyleUrl;
    this.options = { ...options };
    this.callbacks = callbacks;

    this.wrapper = document.createElement("div");
    this.wrapper.className = "ocap-3d-wrapper";
    this.wrapper.style.cssText =
      "position:absolute;inset:0;z-index:640;background:#0d131a;overflow:hidden;";

    this.mapDiv = document.createElement("div");
    this.mapDiv.style.cssText = "position:absolute;inset:0;";
    this.wrapper.appendChild(this.mapDiv);

    this.overlayCanvas = document.createElement("canvas");
    this.overlayCanvas.style.cssText =
      "position:absolute;inset:0;pointer-events:none;z-index:2;";
    this.overlayCtx = this.overlayCanvas.getContext("2d")!;
    this.wrapper.appendChild(this.overlayCanvas);

    // Leaflet would otherwise emit a second click using the hidden 2D camera.
    L.DomEvent.disableClickPropagation(this.wrapper);
    L.DomEvent.disableScrollPropagation(this.wrapper);
    parentContainer.appendChild(this.wrapper);
    this.resizeCanvas();

    this.wrapper.addEventListener("mousedown", this.onMouseDownCapture, true);
    this.wrapper.addEventListener("mousemove", this.onMouseMoveCapture, true);

    this.resizeObserver = new ResizeObserver(() => {
      this.resizeCanvas();
      this.glMap?.resize();
    });
    this.resizeObserver.observe(this.wrapper);

    void this.initMap(initialStyleUrl, initialCenter, initialLeafletZoom);
  }

  private resizeCanvas(): void {
    const rect = this.wrapper.getBoundingClientRect();
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.width = Math.max(1, Math.round(rect.width));
    this.height = Math.max(1, Math.round(rect.height));
    this.overlayCanvas.width = Math.round(this.width * this.dpr);
    this.overlayCanvas.height = Math.round(this.height * this.dpr);
    this.overlayCanvas.style.width = `${this.width}px`;
    this.overlayCanvas.style.height = `${this.height}px`;
  }

  private patchStyleFor3D(style: Record<string, unknown>): Record<string, unknown> {
    const cloned = structuredClone(style) as {
      sources?: Record<string, Record<string, unknown>>;
      layers?: Array<Record<string, unknown>>;
    };
    if (!cloned.sources) cloned.sources = {};

    // Inject raster-dem heightmap source dynamically so any map with
    // heightmap.pmtiles supports 3D terrain even if styles/*.json pruned it.
    if (this.world.hasHeightmap && !cloned.sources.heightmap && this.world.tileBaseUrl) {
      const raw = this.world.tileBaseUrl;
      const tileBase = raw.startsWith("http")
        ? raw
        : new URL(raw, window.location.origin).href;
      cloned.sources.heightmap = {
        type: "raster-dem",
        url: `pmtiles://${tileBase}/tiles/heightmap.pmtiles`,
        tileSize: 256,
        encoding: "mapbox",
      };
    }

    const quality = this.options.terrainQuality;
    if (quality && this.world.terrainQualities?.includes(quality)) {
      for (const id of ["heightmap", "satellite"] as const) {
        const source = cloned.sources[id];
        const pixels = this.world.terrainTileSizes?.[quality]?.[id];
        if (source && pixels) source.tileSize = pixels;
        if (quality === "high" && typeof source?.url === "string") {
          source.url = source.url.replace(/\.pmtiles(?=\?|$)/, `-${quality}.pmtiles`);
        }
      }
      if (cloned.sources.satellite) {
        cloned.layers = cloned.layers?.filter((layer) => layer.id !== "rock");
      }
    }

    // Make extruded buildings visible earlier in tilted 3D camera views and
    // coalesce null height properties so MapLibre logs zero paint warnings.
    if (Array.isArray(cloned.layers)) {
      for (const layer of cloned.layers) {
        if (layer.type === "fill-extrusion") {
          if (layer.id === "house-extrusion") {
            layer.minzoom = 12;
          }
          const paint = layer.paint as Record<string, unknown> | undefined;
          if (paint && Array.isArray(paint["fill-extrusion-height"]) && paint["fill-extrusion-height"][0] === "get") {
            paint["fill-extrusion-height"] = ["coalesce", ["to-number", paint["fill-extrusion-height"]], 0];
          }
        }
      }
    }

    return cloned;
  }

  private async initMap(
    styleUrl: string,
    center: ArmaCoord,
    leafletZoom: number,
  ): Promise<void> {
    const seq = ++this.styleLoadSeq;
    try {
      const [maplibregl, rawStyle] = await Promise.all([
        loadMaplibre(),
        this.callbacks.fetchStyle(styleUrl),
      ]);
      if (this.disposed || seq !== this.styleLoadSeq) return;

      if (styleUrl !== this.activeStyleUrl) {
        return this.initMap(this.activeStyleUrl, center, leafletZoom);
      }

      this.maplibregl = maplibregl as unknown as MapLibreRuntime;
      const style = this.patchStyleFor3D(rawStyle);
      const glZoom = Math.max(8, leafletZoom - 1);

      const glMap = new this.maplibregl.Map({
        container: this.mapDiv,
        style,
        center: armaToLngLat(center[0], center[1]),
        zoom: glZoom,
        pitch: DEFAULT_PITCH,
        bearing: 0,
        maxPitch: MAX_PITCH,
        dragRotate: { around: "center", movement: "linear" },
        renderWorldCopies: false,
        attributionControl: false,
        antialias: true,
        transformRequest: this.callbacks.transformRequest,
      });

      this.glMap = glMap;
      if (this.pendingCamera) this.restoreCamera(this.pendingCamera);

      glMap.on("style.load", () => {
        if (this.disposed) return;
        glMap.addLayer({
          id: "ocap-3d-projection",
          type: "custom",
          renderingMode: "3d",
          render: (_gl: WebGL2RenderingContext, args: CustomRenderMethodInput) => {
            this.projectionMatrix = args.defaultProjectionData.mainMatrix;
          },
        });
        this.styleLoaded = true;
        this.ensureOverlayGeoJsonLayers();
        this.applyAllOptions();
        this.syncBriefingGeoJson();
        this.syncGridGeoJson();
        this.syncMeasurementGeoJson();
        this.drawOverlay();
      });

      glMap.on("contextmenu", (ev) => this.onContextMenu(ev as MapMouseEvent));

      glMap.on("render", () => {
        if (!this.disposed) this.drawOverlay();
      });

      glMap.on("move", () => {
        if (this.disposed) return;
        const b = glMap.getBearing();
        if (Math.abs(b - this.lastBearing) > 0.25) {
          this.lastBearing = b;
          this.callbacks.onBearingChange(b);
        }
      });

      glMap.on("dragstart", () => {
        if (!this.disposed) this.callbacks.onDragStart();
      });

      glMap.on("zoom", () => {
        if (!this.disposed) this.callbacks.onZoom();
      });

      glMap.on("dblclick", (ev: unknown) => {
        if (this.wrapper.parentElement?.classList.contains("ocap-measuring")) {
          (ev as { preventDefault(): void }).preventDefault();
        }
      });

      glMap.on("click", (ev: unknown) => {
        if (this.disposed) return;
        const { originalEvent, lngLat } = ev as { originalEvent: MouseEvent; lngLat: { lng: number; lat: number } };
        if (originalEvent.detail > 1 && this.wrapper.parentElement?.classList.contains("ocap-measuring")) return;
        this.callbacks.onClick(lngLatToArma(lngLat.lng, lngLat.lat));
      });

      this.startLoop();
    } catch (err) {
      if (this.disposed || seq !== this.styleLoadSeq) return;
      console.error("[Map3DController] Failed to initialize 3D map:", err);
      this.callbacks.onInitFailure();
    }
  }

  private briefingDirty = false;

  invalidateBriefing(): void {
    this.briefingDirty = true;
  }

  private startLoop(): void {
    const tick = () => {
      if (this.disposed) return;
      if (this.briefingDirty) this.syncBriefingGeoJson();
      this.drawOverlay();
      this.animFrameId = requestAnimationFrame(tick);
    };
    this.animFrameId = requestAnimationFrame(tick);
  }

  // ==================== Style & Options ====================

  setStyleUrl(styleUrl: string): void {
    this.activeStyleUrl = styleUrl;
    if (!this.glMap) return;
    const seq = ++this.styleLoadSeq;
    void this.callbacks.fetchStyle(styleUrl).then((rawStyle) => {
      if (this.disposed || !this.glMap || seq !== this.styleLoadSeq) return;
      this.styleLoaded = false;
      this.projectionMatrix = null;
      this.glMap.setTerrain(null);
      this.glMap.setStyle(this.patchStyleFor3D(rawStyle), { diff: false });
    }).catch((err) => {
      console.error("[Map3DController] Failed to switch style:", err);
    });
  }

  setOptions(partial: Partial<Map3DOptions>): void {
    const previousQuality = this.options.terrainQuality;
    this.options = { ...this.options, ...partial };
    if (previousQuality !== this.options.terrainQuality && this.glMap) {
      this.setStyleUrl(this.activeStyleUrl);
      return;
    }
    this.applyAllOptions();
  }

  syncLayerVisibility(): void {
    this.applyLayerVisibility();
    this.syncBriefingGeoJson();
  }

  private applyAllOptions(): void {
    if (!this.glMap || !this.styleLoaded) return;

    // 1. 3D Terrain DEM
    if (this.options.terrain && this.world.hasHeightmap && this.glMap.getSource("heightmap")) {
      this.glMap.setTerrain({
        source: "heightmap",
        exaggeration: this.options.terrainExaggeration,
      });
    } else {
      this.glMap.setTerrain(null);
    }

    // 2. Sky & horizon atmosphere
    if (typeof this.glMap.setSky === "function") {
      if (this.options.sky) {
        const isDark = this.activeStyleUrl.includes("topo-dark");
        this.glMap.setSky(
          isDark
            ? {
                "sky-color": "#0c131d",
                "sky-horizon-blend": 0.45,
                "horizon-color": "#263649",
                "horizon-fog-blend": 0.35,
                "fog-color": "#1a2430",
                "fog-ground-blend": 0.25,
              }
            : {
                "sky-color": "#24436b",
                "sky-horizon-blend": 0.45,
                "horizon-color": "#9db4c9",
                "horizon-fog-blend": 0.35,
                "fog-color": "#6f8599",
                "fog-ground-blend": 0.22,
              },
        );
      } else {
        this.glMap.setSky(undefined);
      }
    }

    // 3. Buildings & Map Icons
    this.applyLayerVisibility();
  }

  private applyLayerVisibility(): void {
    if (!this.glMap || !this.styleLoaded) return;
    const style = this.glMap.getStyle();
    if (!style?.layers) return;

    const visMap = this.callbacks.getLayerVisibility();
    const showIcons = visMap.mapIcons !== false ? "visible" : "none";
    const showBuildings = this.options.buildings && visMap.buildings3D !== false ? "visible" : "none";

    for (const layer of style.layers) {
      const id = String(layer.id ?? "");
      const type = String(layer.type ?? "");
      if (type === "fill-extrusion" && !id.includes("bridge")) {
        this.glMap.setLayoutProperty(id, "visibility", showBuildings);
        if (id === "house-extrusion") {
          this.glMap.setLayerZoomRange(id, 12, 24);
        }
      } else if (
        type === "symbol" &&
        layer.layout &&
        typeof layer.layout === "object" &&
        "icon-image" in (layer.layout as Record<string, unknown>)
      ) {
        this.glMap.setLayoutProperty(id, "visibility", showIcons);
      }
    }
  }

  // ==================== Camera ====================

  gridCamera(style: number): GridCamera | undefined {
    if (!this.glMap) return this.pendingCamera;
    const [x, y] = this.getCenter();
    return { x, y, zoom: this.glMap.getZoom(), bearing: this.glMap.getBearing(), pitch: this.glMap.getPitch(), style };
  }

  restoreCamera(camera: GridCamera): void {
    if (!this.glMap) {
      this.pendingCamera = camera;
      return;
    }
    this.pendingCamera = undefined;
    const { x, y, zoom, bearing, pitch } = camera;
    this.glMap.jumpTo({ center: armaToLngLat(x, y), zoom, bearing, pitch });
  }

  getCenter(): ArmaCoord {
    if (!this.glMap) {
      return [this.world.worldSize / 2, this.world.worldSize / 2];
    }
    const c = this.glMap.getCenter();
    return lngLatToArma(c.lng, c.lat);
  }

  getZoom(): number {
    if (!this.glMap) return 12;
    return this.glMap.getZoom() + 1;
  }

  getPixelsPerMeter(): number {
    if (!this.glMap) return 1;
    const c = this.glMap.getCenter();
    const p0 = this.glMap.project([c.lng, c.lat]);
    const p1 = this.glMap.project([c.lng + 100 / METERS_PER_DEGREE, c.lat]);
    const px = Math.hypot(p1.x - p0.x, p1.y - p0.y) / 100;
    return Number.isFinite(px) && px > 0 ? px : 1;
  }

  getBearing(): number {
    return this.glMap?.getBearing() ?? 0;
  }

  setView(armaPos: ArmaCoord, leafletZoom?: number, animate = true): void {
    if (!this.glMap) return;
    const opts: Record<string, unknown> = {
      center: armaToLngLat(armaPos[0], armaPos[1]),
    };
    if (leafletZoom !== undefined) {
      opts.zoom = Math.max(8, leafletZoom - 1);
    }
    if (animate) {
      this.glMap.easeTo({ ...opts, duration: 250 });
    } else {
      this.glMap.jumpTo(opts);
    }
  }

  fitBounds(sw: ArmaCoord, ne: ArmaCoord): void {
    if (!this.glMap) return;
    this.glMap.fitBounds(
      [armaToLngLat(sw[0], sw[1]), armaToLngLat(ne[0], ne[1])],
      { padding: 60, duration: 300 },
    );
  }

  resetCamera(): void {
    if (!this.glMap) return;
    this.glMap.easeTo({ bearing: 0, pitch: DEFAULT_PITCH, duration: 350 });
  }

  adjustPitch(deltaDeg: number): void {
    if (!this.glMap) return;
    const next = Math.max(0, Math.min(MAX_PITCH, this.glMap.getPitch() + deltaDeg));
    this.glMap.easeTo({ pitch: next, duration: 200 });
  }

  // ==================== Draped GeoJSON Overlays ====================

  private ensureOverlayGeoJsonLayers(): void {
    if (!this.glMap) return;
    const emptyFC = { type: "FeatureCollection", features: [] };

    if (!this.glMap.getSource("ocap-3d-briefing")) {
      this.glMap.addSource("ocap-3d-briefing", { type: "geojson", data: emptyFC });
      this.glMap.addLayer({
        id: "ocap-3d-briefing-fill",
        type: "fill",
        source: "ocap-3d-briefing",
        filter: ["==", ["geometry-type"], "Polygon"],
        paint: {
          "fill-color": ["get", "color"],
          "fill-opacity": ["get", "fillOpacity"],
        },
      });
      this.glMap.addLayer({
        id: "ocap-3d-briefing-outline",
        type: "line",
        source: "ocap-3d-briefing",
        filter: ["==", ["geometry-type"], "Polygon"],
        paint: {
          "line-color": ["get", "color"],
          "line-width": 2,
          "line-opacity": ["get", "strokeOpacity"],
        },
      });
      this.glMap.addLayer({
        id: "ocap-3d-briefing-line",
        type: "line",
        source: "ocap-3d-briefing",
        filter: ["==", ["geometry-type"], "LineString"],
        paint: {
          "line-color": ["get", "color"],
          "line-width": 2.5,
          "line-opacity": ["get", "strokeOpacity"],
        },
      });
    }

    if (!this.glMap.getSource("ocap-3d-grid")) {
      this.glMap.addSource("ocap-3d-grid", { type: "geojson", data: emptyFC });
      this.glMap.addLayer({
        id: "ocap-3d-grid-fill",
        type: "fill",
        source: "ocap-3d-grid",
        paint: { "fill-color": "#ffbd50", "fill-opacity": 0.14 },
      });
      this.glMap.addLayer({
        id: "ocap-3d-grid-outline",
        type: "line",
        source: "ocap-3d-grid",
        paint: { "line-color": "#ffbd50", "line-width": 3 },
      });
    }

    if (!this.glMap.getSource("ocap-3d-measurement")) {
      this.glMap.addSource("ocap-3d-measurement", { type: "geojson", data: emptyFC });
      this.glMap.addLayer({
        id: "ocap-3d-measurement-casing",
        type: "line",
        source: "ocap-3d-measurement",
        paint: { "line-color": "#18212c", "line-width": 5, "line-opacity": 0.9 },
      });
      this.glMap.addLayer({
        id: "ocap-3d-measurement-line",
        type: "line",
        source: "ocap-3d-measurement",
        paint: { "line-color": "#ffd36a", "line-width": 3, "line-opacity": 1 },
      });
    }
  }

  private syncBriefingGeoJson(): void {
    this.briefingDirty = false;
    if (!this.glMap || !this.styleLoaded) return;
    const src = this.glMap.getSource("ocap-3d-briefing");
    if (!src?.setData) return;

    const vis = this.callbacks.getLayerVisibility();
    const markerMode = this.callbacks.getMarkerDisplayMode();
    const features: Array<Record<string, unknown>> = [];

    for (const rec of this.callbacks.getBriefingMarkers()) {
      const st = rec.state;
      if (!st || st.alpha <= 0) continue;

      const layerKey = rec.def.layer ?? "briefingMarkers";
      if (layerKey === "briefingMarkers" && markerMode === "none") continue;
      if (layerKey === "systemMarkers" && vis.systemMarkers === false) continue;
      if (layerKey === "projectileMarkers" && vis.projectileMarkers === false) continue;

      const color = `#${rec.def.color.replace(/^#/, "")}`;

      if (rec.def.shape === "POLYLINE" && st.points && st.points.length >= 2) {
        features.push({
          type: "Feature",
          properties: { color, strokeOpacity: Math.min(1, st.alpha) },
          geometry: {
            type: "LineString",
            coordinates: st.points.map((p) => armaToLngLat(p[0], p[1])),
          },
        });
      } else if (
        rec.def.shape === "ELLIPSE" ||
        rec.def.shape === "RECTANGLE" ||
        rec.def.shape === "POLYGON"
      ) {
        const ring = buildBriefingPolygonRing(rec.def, st);
        if (ring) {
          const isBorder = (rec.def.brush ?? "").toLowerCase() === "border";
          features.push({
            type: "Feature",
            properties: {
              color,
              fillOpacity: isBorder ? 0 : Math.min(0.45, st.alpha * 0.35),
              strokeOpacity: Math.min(1, st.alpha),
            },
            geometry: {
              type: "Polygon",
              coordinates: [ring],
            },
          });
        }
      }
    }

    src.setData({ type: "FeatureCollection", features });
  }

  setSelectedGrid(cell: GridCell | null, fit = false): void {
    this.selectedGrid = cell;
    this.syncGridGeoJson();
    if (cell && fit) {
      const sw: ArmaCoord = [cell.x, cell.y];
      const ne: ArmaCoord = [
        Math.min(this.world.worldSize, cell.x + cell.size),
        Math.min(this.world.worldSize, cell.y + cell.size),
      ];
      this.fitBounds(sw, ne);
    }
  }

  private syncGridGeoJson(): void {
    if (!this.glMap || !this.styleLoaded) return;
    const src = this.glMap.getSource("ocap-3d-grid");
    if (!src?.setData) return;
    if (!this.selectedGrid) {
      src.setData({ type: "FeatureCollection", features: [] });
      return;
    }
    const { x, y, size } = this.selectedGrid;
    const maxX = Math.min(this.world.worldSize, x + size);
    const maxY = Math.min(this.world.worldSize, y + size);
    const p1 = armaToLngLat(x, y);
    const p2 = armaToLngLat(maxX, y);
    const p3 = armaToLngLat(maxX, maxY);
    const p4 = armaToLngLat(x, maxY);
    src.setData({
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: {},
          geometry: { type: "Polygon", coordinates: [[p1, p2, p3, p4, p1]] },
        },
      ],
    });
  }

  setMeasurementPath(points: readonly ArmaCoord[]): void {
    this.measurementPoints = points;
    this.measurementLabels = points.slice(1).map((to, i) => formatMeasurementDistance(distance2D(points[i], to)));
    this.syncMeasurementGeoJson();
  }

  private syncMeasurementGeoJson(): void {
    if (!this.glMap || !this.styleLoaded) return;
    const src = this.glMap.getSource("ocap-3d-measurement");
    if (!src?.setData) return;
    if (this.measurementPoints.length < 2) {
      src.setData({ type: "FeatureCollection", features: [] });
      return;
    }
    src.setData({
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: {},
          geometry: {
            type: "LineString",
            coordinates: this.measurementPoints.map((p) => armaToLngLat(p[0], p[1])),
          },
        },
      ],
    });
  }

  // ==================== 3D Projection & Canvas Overlay ====================

  private projectGround(armaX: number, armaY: number): ProjectedPoint | null {
    if (!this.glMap) return null;
    const pt = this.glMap.project(armaToLngLat(armaX, armaY));
    if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return null;
    return { x: pt.x, y: pt.y };
  }

  private projectAltitude(
    armaX: number,
    armaY: number,
    altitudeMeters: number,
  ): ProjectedPoint | null {
    if (!this.glMap || !this.maplibregl) return null;
    const matrix = this.projectionMatrix;
    if (!matrix || matrix.length < 16) {
      return this.projectGround(armaX, armaY);
    }

    const lngLat = armaToLngLat(armaX, armaY);
    const merc = this.maplibregl.MercatorCoordinate.fromLngLat(lngLat, altitudeMeters);
    const x = merc.x;
    const y = merc.y;
    const z = merc.z;

    const cx = matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12];
    const cy = matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13];
    const cz = matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14];
    const cw = matrix[3] * x + matrix[7] * y + matrix[11] * z + matrix[15];

    if (cw <= 0) return null;
    const ndcX = cx / cw;
    const ndcY = cy / cw;
    const ndcZ = cz / cw;
    if (ndcZ < -1 || ndcZ > 1.02) return null;

    return {
      x: (ndcX + 1) * 0.5 * this.width,
      y: (1 - ndcY) * 0.5 * this.height,
    };
  }

  private queryGroundElevation(armaX: number, armaY: number): number | null {
    if (!this.glMap || !this.options.terrain || !this.world.hasHeightmap) {
      return null;
    }
    const elev = this.glMap.queryTerrainElevation?.(armaToLngLat(armaX, armaY));
    return typeof elev === "number" && Number.isFinite(elev) ? elev : null;
  }

  private drawOverlay(): void {
    const ctx = this.overlayCtx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);

    if (!this.glMap || !this.styleLoaded) return;

    const margin = 80;
    const inBounds = (p: ProjectedPoint | null): p is ProjectedPoint =>
      p !== null &&
      p.x >= -margin &&
      p.x <= this.width + margin &&
      p.y >= -margin &&
      p.y <= this.height + margin;

    const vis = this.callbacks.getLayerVisibility();
    const bearing = this.glMap.getBearing();
    const bearingRad = (bearing * Math.PI) / 180;
    const exag = this.options.terrain ? this.options.terrainExaggeration : 1;

    // 1. Firelines / 3D tracers
    if (this.options.firelines && vis.entities !== false) {
      const fireLines = this.callbacks.getFireLines();
      for (const fl of fireLines) {
        const fromGround = this.queryGroundElevation(fl.fromX, fl.fromY);
        const toGround = this.queryGroundElevation(fl.toX, fl.toY);
        const pFrom = fromGround === null
          ? this.projectGround(fl.fromX, fl.fromY)
          : this.projectAltitude(fl.fromX, fl.fromY, Math.max(
            this.options.altitude && fl.fromZ !== 0 ? fl.fromZ * exag : fromGround, fromGround + 1.5,
          ));
        const pTo = toGround === null
          ? this.projectGround(fl.toX, fl.toY)
          : this.projectAltitude(fl.toX, fl.toY, Math.max(
            this.options.altitude && fl.toZ !== 0 ? fl.toZ * exag : toGround, toGround + 1.5,
          ));

        if (!pFrom || !pTo) continue;
        if (!inBounds(pFrom) && !inBounds(pTo)) continue;

        ctx.save();
        ctx.strokeStyle = fl.color;
        ctx.lineWidth = Math.max(1.5, fl.weight);
        ctx.globalAlpha = Math.min(1, fl.opacity + 0.25);

        if (fl.animated && fl.distanceMeters && fl.flightTimeSec && (fl.started || (fl.elapsedSec ?? 0) > 0)) {
          const elapsed = (fl.elapsedSec ?? 0) - (fl.launchOffsetSec ?? 0);
          const settleSec = Math.max(0.25, (fl.captureDelaySec ?? 1) * 0.45);
          const postImpact = elapsed - fl.flightTimeSec;
          if (elapsed <= 0 || postImpact >= settleSec) {
            ctx.restore();
            continue;
          }
          const headT = ballisticProgress(
            elapsed,
            fl.distanceMeters,
            fl.speedMps ?? 800,
            fl.airFriction ?? -0.0005,
          );
          if (postImpact > 0) ctx.globalAlpha *= 1 - postImpact / settleSec;
          const tailT = Math.max(0, headT - 0.22);
          const hx = pFrom.x + (pTo.x - pFrom.x) * headT;
          const hy = pFrom.y + (pTo.y - pFrom.y) * headT;
          const tx = pFrom.x + (pTo.x - pFrom.x) * tailT;
          const ty = pFrom.y + (pTo.y - pFrom.y) * tailT;
          ctx.beginPath();
          ctx.moveTo(tx, ty);
          ctx.lineTo(hx, hy);
          ctx.stroke();
        } else {
          ctx.beginPath();
          ctx.moveTo(pFrom.x, pFrom.y);
          ctx.lineTo(pTo.x, pTo.y);
          ctx.stroke();
        }
        ctx.restore();
      }
    }

    // 2. Briefing ICON markers (text-only and icon markers)
    const markerMode = this.callbacks.getMarkerDisplayMode();
    for (const rec of this.callbacks.getBriefingMarkers()) {
      const st = rec.state;
      if (!st || st.alpha <= 0 || rec.def.shape !== "ICON") continue;
      const layerKey = rec.def.layer ?? "briefingMarkers";
      if (layerKey === "briefingMarkers" && markerMode === "none") continue;
      if (layerKey === "systemMarkers" && vis.systemMarkers === false) continue;
      if (layerKey === "projectileMarkers") continue;

      const pt = this.projectGround(st.position[0], st.position[1]);
      if (!inBounds(pt)) continue;

      ctx.save();
      ctx.globalAlpha = Math.min(1, st.alpha);
      if (rec.def.type.includes("Empty") && rec.def.text) {
        if (markerMode !== "noLabels") {
          ctx.font = "600 11px ui-monospace, SFMono-Regular, Menlo, monospace";
          ctx.fillStyle = `#${rec.def.color.replace(/^#/, "")}`;
          ctx.strokeStyle = "rgba(10, 14, 20, 0.85)";
          ctx.lineWidth = 3;
          ctx.strokeText(rec.def.text, pt.x + 8, pt.y + 4);
          ctx.fillText(rec.def.text, pt.x + 8, pt.y + 4);
        }
      } else {
        const { iconUrl, iconSize } = briefingIcon(rec.def);
        const image = this.iconCache.getOrLoad(iconUrl, iconSize);
        if (image) {
          const [w, h] = iconSize;
          ctx.save();
          ctx.translate(pt.x, pt.y);
          ctx.rotate((st.direction * Math.PI) / 180 - bearingRad);
          ctx.drawImage(image, -w / 2, -h / 2, w, h);
          ctx.restore();
        } else {
          ctx.fillStyle = `#${rec.def.color.replace(/^#/, "")}`;
          ctx.strokeStyle = "rgba(10, 14, 20, 0.9)";
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, 4.5, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
        if (rec.def.text && markerMode !== "noLabels") {
          ctx.font = "500 11px ui-monospace, SFMono-Regular, Menlo, monospace";
          ctx.fillStyle = "#e6edf3";
          ctx.strokeText(rec.def.text, pt.x + 8, pt.y + 4);
          ctx.fillText(rec.def.text, pt.x + 8, pt.y + 4);
        }
      }
      ctx.restore();
    }

    // 3. Projectiles
    if (vis.projectileMarkers !== false) {
      const showProjLabels = this.callbacks.getProjectileLabelsVisible();
      for (const proj of this.callbacks.getProjectiles()) {
        if (proj.opacity <= 0) continue;
        const groundElev = this.queryGroundElevation(proj.x, proj.y);
        const alt =
          this.options.altitude && groundElev !== null && proj.z !== 0
            ? Math.max(proj.z * exag, groundElev + 1)
            : null;
        const pt =
          alt !== null
            ? this.projectAltitude(proj.x, proj.y, alt)
            : this.projectGround(proj.x, proj.y);
        if (!inBounds(pt)) continue;

        const img = this.iconCache.getOrLoad(proj.iconUrl, proj.iconSize);
        ctx.save();
        ctx.globalAlpha = proj.opacity;
        if (img) {
          const [w, h] = proj.iconSize;
          ctx.translate(pt.x, pt.y);
          ctx.rotate((proj.direction * Math.PI) / 180 - bearingRad);
          ctx.drawImage(img, -w / 2, -h / 2, w, h);
        }
        ctx.restore();

        if (showProjLabels && proj.text) {
          ctx.save();
          ctx.font = "500 10px ui-monospace, SFMono-Regular, Menlo, monospace";
          ctx.fillStyle = "#ffd36a";
          ctx.strokeStyle = "rgba(10, 14, 20, 0.9)";
          ctx.lineWidth = 2.5;
          ctx.strokeText(proj.text, pt.x + 12, pt.y + 3);
          ctx.fillText(proj.text, pt.x + 12, pt.y + 3);
          ctx.restore();
        }
      }
    }

    // 4. Entities (units & vehicles)
    if (vis.entities === false) return this.drawMeasurementAnnotations(ctx);
    const nameMode = this.callbacks.getNameDisplayMode();
    const entities = this.callbacks.getEntities();

    const labels: Array<{
      x: number;
      y: number;
      text: string;
      color: string;
      altText?: string;
    }> = [];

    for (const e of entities) {
      if (e.isInVehicle || e.opacity <= 0) continue;

      const groundPt = this.projectGround(e.x, e.y);
      const groundElev = this.queryGroundElevation(e.x, e.y);
      const scaledZ = e.z * exag;
      const agl = groundElev === null ? null : e.z - groundElev / exag;
      const isElevated =
        this.options.altitude &&
        groundElev !== null && agl !== null && e.z !== 0 &&
        (AIRBORNE_TYPES.has(e.iconType) || agl > 8) &&
        scaledZ > groundElev + 4;

      let drawPt = groundPt;
      if (isElevated) {
        const elevPt = this.projectAltitude(e.x, e.y, scaledZ);
        if (elevPt) {
          drawPt = elevPt;
          if (groundPt && (inBounds(elevPt) || inBounds(groundPt))) {
            // Vertical drop-line from elevated unit/aircraft to terrain ground
            ctx.save();
            ctx.strokeStyle = e.side ? SIDE_COLORS[e.side] : "#c9d1d9";
            ctx.globalAlpha = 0.65;
            ctx.lineWidth = 1.25;
            ctx.setLineDash([4, 3]);
            ctx.beginPath();
            ctx.moveTo(elevPt.x, elevPt.y);
            ctx.lineTo(groundPt.x, groundPt.y);
            ctx.stroke();
            ctx.setLineDash([]);
            ctx.fillStyle = "rgba(0, 0, 0, 0.55)";
            ctx.beginPath();
            ctx.ellipse(groundPt.x, groundPt.y, 4.5, 2.5, 0, 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
          }
        }
      }

      if (!inBounds(drawPt)) continue;

      const variant = e.hitActive
        ? resolveVariant(e.alive, e.side, true)
        : e.iconVariant;
      const icon = this.iconCache.get(e.iconType, variant);

      ctx.save();
      ctx.globalAlpha = e.opacity;
      if (icon) {
        const [w, h] = e.iconSize;
        ctx.translate(drawPt.x, drawPt.y);
        ctx.rotate((e.direction * Math.PI) / 180 - bearingRad);
        ctx.drawImage(icon, -w / 2, -h / 2, w, h);
      } else {
        ctx.fillStyle = e.side ? SIDE_COLORS[e.side] : "#999999";
        ctx.beginPath();
        ctx.arc(drawPt.x, drawPt.y, 5, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();

      const showLabel =
        nameMode === "all" ||
        (nameMode === "players" &&
          (e.isPlayer || (e.crew !== undefined && e.crew.names.length > 0)));
      if (showLabel && e.name) {
        const crewSuffix =
          e.crew && e.crew.count > 0
            ? ` (${e.crew.names.length > 0 ? e.crew.names.join(", ") : e.crew.count})`
            : "";
        labels.push({
          x: drawPt.x + e.iconSize[0] / 2 + 5,
          y: drawPt.y + 4,
          text: `${e.name}${crewSuffix}`,
          color: e.alive === 0 ? "#8b949e" : e.side ? SIDE_COLORS[e.side] : "#e6edf3",
          altText: isElevated && agl !== null && agl > 5 ? `${Math.round(agl)}m` : undefined,
        });
      }
    }

    // Draw labels above icons for readability
    ctx.save();
    ctx.font = "600 11px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.lineWidth = 3;
    ctx.strokeStyle = "rgba(8, 12, 18, 0.88)";
    for (const lbl of labels) {
      const full = lbl.altText ? `${lbl.text} [${lbl.altText}]` : lbl.text;
      ctx.strokeText(full, lbl.x, lbl.y);
      ctx.fillStyle = lbl.color;
      ctx.fillText(full, lbl.x, lbl.y);
    }
    ctx.restore();
    this.drawMeasurementAnnotations(ctx);
  }

  private drawMeasurementAnnotations(ctx: CanvasRenderingContext2D): void {
    if (!this.measurementPoints.length) return;
    ctx.save();
    ctx.font = "600 12px ui-monospace, monospace";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.strokeStyle = "#18212c";
    ctx.fillStyle = "#ffd36a";
    ctx.lineJoin = "round";
    for (const [i, point] of this.measurementPoints.entries()) {
      const pos = this.projectGround(point[0], point[1]);
      if (pos) {
        ctx.beginPath();
        ctx.arc(pos.x, pos.y, 5, 0, Math.PI * 2);
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.stroke();
      }
      if (!i) continue;
      const from = this.measurementPoints[i - 1];
      const mid = this.projectGround((from[0] + point[0]) / 2, (from[1] + point[1]) / 2);
      if (!mid) continue;
      const label = this.measurementLabels[i - 1];
      ctx.lineWidth = 4;
      ctx.strokeText(label, mid.x, mid.y - 12);
      ctx.fillText(label, mid.x, mid.y - 12);
    }
    ctx.restore();
  }

  dispose(): void {
    this.disposed = true;
    if (this.animFrameId !== null) {
      cancelAnimationFrame(this.animFrameId);
      this.animFrameId = null;
    }
    this.wrapper.removeEventListener("mousedown", this.onMouseDownCapture, true);
    this.wrapper.removeEventListener("mousemove", this.onMouseMoveCapture, true);
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    if (this.glMap) {
      try {
        this.glMap.remove();
      } catch {
        // Ignore teardown errors during rapid switch
      }
      this.glMap = null;
    }
    L.DomEvent.off(this.wrapper);
    this.wrapper.remove();
  }
}

export { HIT_FLASH_DURATION_MS };
