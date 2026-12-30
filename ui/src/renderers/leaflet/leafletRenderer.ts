import { briefingIcon } from "./briefingIcon";
import L from "leaflet";
import "leaflet-rotatedmarker";
import { createSignal, type Accessor, type Setter } from "solid-js";
import type { ArmaCoord } from "../../utils/coordinates";
import { METERS_PER_DEGREE } from "../../utils/coordinates";
import { closestEquivalentAngle, distance2D } from "../../utils/math";
import { formatMeasurementDistance } from "../../utils/measurement";
import type { WorldConfig } from "../../data/types";
import type { MapRenderer } from "../renderer.interface";
import type {
  MarkerHandle,
  EntityMarkerOpts,
  EntityMarkerState,
  BriefingMarkerHandle,
  BriefingMarkerDef,
  BriefingMarkerState,
  LineHandle,
  LineOpts,
  RenderLayer,
  RendererEvent,
  RendererControls,
} from "../renderer.types";
import { entityIcon, hitIcon } from "./leafletIcons";
import { createScaleControl } from "./leafletControls";
import { basePath } from "../../data/basePath";
import type { StyleCandidate } from "./leafletControls";
import { FallbackTileLayer } from "./fallbackTileLayer";
import { topoReader, type TopoStyle } from "./tilePixels";
import { createGridLayer } from "./leafletGrid";
import { getGridLevelsForScale, gridCellAt, type GridCell } from "./gridUtils";
import { loadMaplibre } from "./maplibreLoader";
import {
  leafletMinZoomForVisibleGround,
  mapLibreLeafletZoomRange,
  zoomRangeForArchiveFloor,
  type LeafletZoomRange,
} from "./mapLibreZoom";
import {
  ensureDefs,
  nextPatternId,
  createStripePattern,
  createGridPattern,
  removePattern,
  patchSVGUpdateStyle,
} from "./svgPatterns";

import { formatPopupContent } from "./popupFormat";

// --------------- Internal handle wrapper ---------------

interface InternalMarkerHandle {
  marker: L.Marker;
  id: number;
  lastDirection: number;
  /** Track current icon key to avoid unnecessary setIcon calls (which rebind the popup). */
  iconKey: string;
  /** Track current popup name to avoid unnecessary setContent calls (which retrigger layout). */
  popupName: string;
  /** Per-entity state for popup visibility — kept in sync by updateEntityMarker. */
  isPlayer: boolean;
  isInVehicle: boolean;
  isVehicle: boolean;
  /** True when this vehicle has at least one player aboard (used for "players only" labels). */
  crewHasPlayer: boolean;
}

interface InternalBriefingHandle {
  layer: L.Layer;
  shape: "ICON" | "ELLIPSE" | "RECTANGLE" | "POLYLINE" | "POLYGON";
  layerKey: "briefingMarkers" | "systemMarkers" | "projectileMarkers";
  size?: [number, number];
  patternId?: string;
  shapeOpts?: { stroke: boolean; fill: boolean; fillOpacity: number };
  dashArray?: string;
}

interface ShapeResult {
  opts: L.PolylineOptions;
  patternType?: "stripe" | "grid";
  patternParams?: {
    angle?: number;
    weight: number;
    spaceWeight: number;
    opacity: number;
    bgOpacity?: number;
  };
}

interface InternalLineHandle {
  line: L.Polyline;
}

function wrapMarker(data: InternalMarkerHandle): MarkerHandle {
  return { _brand: undefined as any, _internal: data } as unknown as MarkerHandle;
}

function unwrapMarker(handle: MarkerHandle): InternalMarkerHandle {
  return (handle as any)._internal as InternalMarkerHandle;
}

function wrapBriefing(data: InternalBriefingHandle): BriefingMarkerHandle {
  return { _brand: undefined as any, _internal: data } as unknown as BriefingMarkerHandle;
}

function unwrapBriefing(handle: BriefingMarkerHandle): InternalBriefingHandle {
  return (handle as any)._internal as InternalBriefingHandle;
}

function wrapLine(data: InternalLineHandle): LineHandle {
  return { _brand: undefined as any, _internal: data } as unknown as LineHandle;
}

function unwrapLine(handle: LineHandle): InternalLineHandle {
  return (handle as any)._internal as InternalLineHandle;
}

// --------------- Layer group keys ---------------

type LayerGroupKey = "entities" | "briefingMarkers" | "systemMarkers" | "projectileMarkers";

// --------------- Coordinate conversion (pure functions for testing) ---------------

/**
 * Convert Arma [x,y] to Leaflet LatLng in EPSG:3857 (MapLibre) mode.
 * Arma Y = north (lat), X = east (lng). Meters to degrees at equator.
 */
export function armaToLatLngMapLibre(coords: ArmaCoord): L.LatLng {
  return L.latLng(coords[1] / METERS_PER_DEGREE, coords[0] / METERS_PER_DEGREE);
}

/**
 * Convert Leaflet LatLng back to Arma [x,y] in EPSG:3857 (MapLibre) mode.
 */
export function latLngToArmaMapLibre(latlng: L.LatLng): ArmaCoord {
  return [latlng.lng * METERS_PER_DEGREE, latlng.lat * METERS_PER_DEGREE];
}

// --------------- Renderer ---------------

/** Marker names come from the recording, so they are never parsed as HTML. */
function textLabel(text: string): HTMLSpanElement {
  const span = document.createElement("span");
  span.textContent = text;
  return span;
}

function isTransparent(marker: L.Marker): boolean {
  return marker.options.opacity === 0;
}

export class LeafletRenderer implements MapRenderer {
  protected map!: L.Map;
  protected world!: WorldConfig;
  protected useMapLibreMode = false;
  protected maplibreStyleUrls: string[] = [];
  protected maplibreFetchStyle: ((url: string) => Promise<Record<string, unknown>>) | null = null;
  protected maplibreTransformRequest: ((url: string) => { url: string }) | null = null;

  // Signal-backed display mode state
  private readonly _nameDisplayMode: Accessor<"players" | "all" | "none">;
  private readonly _setNameDisplayMode: Setter<"players" | "all" | "none">;
  private readonly _markerDisplayMode: Accessor<"all" | "noLabels" | "none">;
  private readonly _setMarkerDisplayMode: Setter<"all" | "noLabels" | "none">;
  private readonly _projectileLabels: Accessor<boolean>;
  private readonly _setProjectileLabels: Setter<boolean>;
  private readonly _mapStylesSig: Accessor<import("../renderer.types").MapStyleInfo[]>;
  private readonly _setMapStylesSig: Setter<import("../renderer.types").MapStyleInfo[]>;
  private readonly _activeStyleIndexSig: Accessor<number>;
  private readonly _setActiveStyleIndexSig: Setter<number>;
  private readonly _layerVisibility: Accessor<Record<string, boolean>>;
  private readonly _setLayerVisibility: Setter<Record<string, boolean>>;
  private hideMarkerPopups = false;

  private layers: Record<LayerGroupKey, L.LayerGroup> = {
    entities: L.layerGroup(),
    briefingMarkers: L.layerGroup(),
    systemMarkers: L.layerGroup(),
    projectileMarkers: L.layerGroup(),
  };

  private listeners = new Map<RendererEvent, Set<(...args: any[]) => void>>();
  private measurementLayer: L.LayerGroup | null = null;
  private measurementSvg?: L.SVG;
  private restoreMeasurementZoom = false;

  // SVG renderer for briefing marker shapes (avoids canvas zoom-animation scaling)
  private svgRenderer!: L.SVG;
  private svgDefs!: SVGDefsElement;
  private maplibreLayer: any = null;
  private mapLibreResyncFrame = 0;
  /** Leaflet zoom limits from map.json, before a style's archives adjust them. */
  private configuredZoomRange: LeafletZoomRange = { minZoom: 0, maxZoom: 0 };

  // Grid and MapLibre toggle layers for overlay control
  protected gridLayer: L.LayerGroup | null = null;
  protected scaleControl: L.Control | null = null;
  protected usesCanvasGrid = false;
  private selectedGridLayer: L.Rectangle | null = null;
  private mapIconsLayer: L.LayerGroup | null = null;
  private buildings3DLayer: L.LayerGroup | null = null;

  // Map style state
  private _styleSwitchFn: ((index: number, persist?: boolean) => void) | null = null;

  // Legacy-mode state
  private imageSize = 0;
  private multiplier = 1;
  private maxNativeZoom = 0;

  constructor() {
    const [ndm, setNdm] = createSignal<"players" | "all" | "none">("players");
    this._nameDisplayMode = ndm;
    this._setNameDisplayMode = setNdm;

    const [mdm, setMdm] = createSignal<"all" | "noLabels" | "none">("all");
    this._markerDisplayMode = mdm;
    this._setMarkerDisplayMode = setMdm;

    const [pl, setPl] = createSignal<boolean>(true);
    this._projectileLabels = pl;
    this._setProjectileLabels = setPl;

    const [ms, setMs] = createSignal<import("../renderer.types").MapStyleInfo[]>([]);
    this._mapStylesSig = ms;
    this._setMapStylesSig = setMs;

    const [asi, setAsi] = createSignal(0);
    this._activeStyleIndexSig = asi;
    this._setActiveStyleIndexSig = setAsi;

    const [lv, setLv] = createSignal<Record<string, boolean>>({
      entities: true,
      systemMarkers: true,
      projectileMarkers: true,
      grid: true,
      mapIcons: true,
      buildings3D: true,
    });
    this._layerVisibility = lv;
    this._setLayerVisibility = setLv;
  }

  // ==================== Lifecycle ====================

  init(container: HTMLElement, world: WorldConfig): void {
    this.world = world;
    this.maxNativeZoom = world.maxZoom;
    this.imageSize = world.imageSize ?? world.worldSize;
    this.multiplier = world.multiplier ?? 1;
    this.useMapLibreMode = Boolean(world.maplibre);
    console.debug(`[LeafletRenderer] init: mode=${this.useMapLibreMode ? "maplibre" : "legacy"}, maplibre=${world.maplibre}, maxZoom=${world.maxZoom}, tileBaseUrl=${world.tileBaseUrl}`);

    // Allow zooming past the deepest tile level. Leaflet upscales the last
    // native tile, so this only costs sharpness — +4 gives 16x over native.
    const maxZoom = this.maxNativeZoom + 4;

    if (this.useMapLibreMode) {
      this.initMapLibreMode(container, world);
    } else {
      this.initLegacyMode(container, world, maxZoom);
    }

    // Scale bar in Arma metres (Leaflet's own scale uses CRS units, not metres).
    this.scaleControl = createScaleControl((ll) => this.latLngToArma(ll)).addTo(this.map);

    // SVG renderer for briefing marker shapes — avoids canvas bitmap scaling
    // during zoom animation (the old frontend does the same: window.svgRenderer = L.svg())
    this.svgRenderer = L.svg();
    this.svgRenderer.addTo(this.map);
    this.svgDefs = ensureDefs(this.svgRenderer);
    patchSVGUpdateStyle();

    this.gridLayer = createGridLayer({
      worldSize: world.worldSize,
      renderer: this.usesCanvasGrid ? undefined : this.svgRenderer,
      armaToLatLng: (c) => this.armaToLatLng(c),
      latLngToArma: (ll) => this.latLngToArma(ll),
    });
    if (this.layerVisibility().grid) this.gridLayer.addTo(this.map);

    // Add layer groups to map
    for (const group of Object.values(this.layers)) {
      group.addTo(this.map);
    }

    // Set initial popup visibility based on starting zoom
    const hideThreshold = this.useMapLibreMode ? 14 : 4;
    this.hideMarkerPopups = this.map.getZoom() <= hideThreshold;

    // Forward Leaflet events
    this.map.on("zoomend", () => {
      const hideThreshold = this.useMapLibreMode ? 14 : 4;
      this.hideMarkerPopups = this.map.getZoom() <= hideThreshold;
      this.refreshPopupVisibility();
      this.refreshBriefingLabelVisibility();
      this.fireEvent("zoom", this.map.getZoom());
      this.scheduleMapLibreResync();
    });
    this.map.on("moveend", () => {
      this.scheduleMapLibreResync();
    });
    this.map.on("dragstart", () => {
      this.fireEvent("dragstart");
    });
    this.map.on("click", (e: L.LeafletMouseEvent) => {
      this.fireEvent("click", this.latLngToArma(e.latlng));
    });
    this.map.on("contextmenu", (e: L.LeafletMouseEvent) => {
      if (!this.layerVisibility().grid || container.classList.contains("ocap-measuring")) return;
      const pixelsPerMeter = Math.abs(this.map.latLngToContainerPoint(this.armaToLatLng([10000, 0])).x - this.map.latLngToContainerPoint(this.armaToLatLng([0, 0])).x) / 10000;
      const { major, minor } = getGridLevelsForScale(pixelsPerMeter);
      const [x, y] = this.latLngToArma(e.latlng);
      const cell = gridCellAt(x, y, minor ?? major, world.worldSize);
      if (cell) this.fireEvent("gridcontext", cell, e.originalEvent.clientX, e.originalEvent.clientY);
    });
  }

  private initMapLibreMode(container: HTMLElement, world: WorldConfig): void {
    const worldSizeDeg = world.worldSize / METERS_PER_DEGREE;
    // Below a source's minimum MapLibre paints nothing, and its camera zoom
    // is one below Leaflet's, so the limits come from the tile pyramid.
    const zoomRange = mapLibreLeafletZoomRange(world);
    this.configuredZoomRange = zoomRange;

    this.map = L.map(container, {
      center: [worldSizeDeg / 2, worldSizeDeg / 2],
      zoom: zoomRange.minZoom,
      maxZoom: zoomRange.maxZoom,
      minZoom: zoomRange.minZoom,
      zoomControl: false,
      keyboard: false,
      scrollWheelZoom: true,
      // The GL overlay scales its canvas during Leaflet's zoom animation and
      // that scale can stick, leaving the basemap shifted or blank while the
      // markers stay put. The camera is jumped to the settled view instead.
      zoomAnimation: false,
      fadeAnimation: true,
      crs: L.CRS.EPSG3857,
      attributionControl: false,
      zoomSnap: 1,
      zoomDelta: 1,
      closePopupOnClick: false,
      preferCanvas: true,
    });

    // Add MapLibre GL basemap layer — style URL constructed from tileBaseUrl
    const styleUrl = world.tileBaseUrl
      ? `${world.tileBaseUrl}/styles/topo.json`
      : null;
    if (styleUrl) {
      // Register PMTiles protocol and add the layer — must happen in order
      void (async () => {
        // Absolute base for resolving relative paths in MapLibre style
        // documents. Style JSON contains root-relative paths like
        // "images/maps/altis/tiles/features.pmtiles" that must resolve
        // against the app base, not the current page route (e.g. /recording/:id).
        const absBase = new URL(
          basePath,
          window.location.origin,
        ).href; // e.g. "http://localhost:5173/" or "http://host/sub/"

        // 1. Register PMTiles protocol with URL rewriting (idempotent)
        if (!(window as any)._pmtilesRegistered) {
          try {
            const { Protocol } = await import("pmtiles");
            const maplibregl = await loadMaplibre();
            const protocol = new Protocol();
            // Wrap PMTiles handler to resolve relative paths against app base
            maplibregl.addProtocol(
              "pmtiles",
              (params: any, ac: AbortController) => {
                const rest = params.url.slice("pmtiles://".length);
                if (!rest.startsWith("http") && !rest.startsWith("/")) {
                  return protocol.tile(
                    { ...params, url: "pmtiles://" + absBase + rest },
                    ac,
                  );
                }
                return protocol.tile(params, ac);
              },
            );
            (window as any)._pmtilesRegistered = true;
          } catch {
            // PMTiles not available — MapLibre may still work without PMTiles
          }
        }

        // 2. transformRequest resolves relative tile/sprite/glyph fetch URLs.
        // URLs with any protocol (http:, https:, pmtiles:, data:) or
        // protocol-relative (//) are left unchanged.
        const isAbsoluteUrl = (u: string) => /^(\w+:)?\/\/|^data:/.test(u);
        const makeAbsolute = (u: string) =>
          isAbsoluteUrl(u) ? u : absBase + u.replace(/^\//, "");
        const transformRequest = (url: string) => ({
          url: makeAbsolute(url),
        });

        // fetchStyle fetches a style JSON and patches relative sprite/glyphs
        // URLs to absolute before MapLibre sees them. MapLibre 5.x validates
        // sprite URLs with `new URL()` which rejects relative paths.
        // leaflet-maplibre-gl doesn't forward `transformStyle` to the
        // underlying Map constructor, so we must resolve URLs ourselves.
        const fetchStyle = async (url: string) => {
          const resp = await fetch(url);
          if (!resp.ok) throw new Error(`Map style request failed (${resp.status}): ${url}`);
          const style = await resp.json();
          if (typeof style.sprite === "string") {
            style.sprite = makeAbsolute(style.sprite);
          } else if (Array.isArray(style.sprite)) {
            style.sprite = style.sprite.map((s: any) => ({
              ...s,
              url: makeAbsolute(s.url),
            }));
          }
          if (typeof style.glyphs === "string") {
            style.glyphs = makeAbsolute(style.glyphs);
          }
          return style;
        };

        // 3. Build style candidates
        const raw = world.tileBaseUrl ?? "";
        const tileBase = raw.startsWith("http")
          ? raw
          : new URL(raw, window.location.origin).href;
        const styleBase = tileBase + "/styles/";
        const styleCandidates: StyleCandidate[] = [
          { label: "Topographic", url: styleBase + "topo.json" },
          { label: "Topographic Dark", url: styleBase + "topo-dark.json" },
          { label: "Color Relief", url: styleBase + "color-relief.json" },
          { label: "Topographic Relief", url: styleBase + "topo-relief.json" },
          { label: "Satellite", url: styleBase + "satellite.json" },
        ];
        this.maplibreStyleUrls = styleCandidates.map((c) => c.url);
        this.maplibreFetchStyle = fetchStyle;
        this.maplibreTransformRequest = transformRequest;
        const savedIdx =
          parseInt(
            localStorage.getItem("ocap-maplibre-style") ?? "0",
            10,
          ) || 0;
        let activeIdx = savedIdx >= 0 && savedIdx < styleCandidates.length ? savedIdx : 0;
        let initialStyle;
        try {
          initialStyle = await fetchStyle(styleCandidates[activeIdx].url);
        } catch (preferredError) {
          let fallback;
          for (const [index, candidate] of styleCandidates.entries()) {
            if (index === activeIdx) continue;
            try {
              fallback = { index, style: await fetchStyle(candidate.url) };
              break;
            } catch {
              // Try the next style in display order.
            }
          }
          if (!fallback) throw preferredError;
          activeIdx = fallback.index;
          initialStyle = fallback.style;
        }

        // Set the worker URL even if PMTiles registration above failed.
        await loadMaplibre();
        await import("@maplibre/maplibre-gl-leaflet");
        const mlLayer = (L as any).maplibreGL({
          style: initialStyle,
          interactive: false,
          renderWorldCopies: false,
          transformRequest,
        });
        mlLayer.addTo(this.map);
        this.maplibreLayer = mlLayer;
        const glMapForZoom = mlLayer.getMaplibreMap?.();
        if (glMapForZoom) {
          const syncZoomRange = () => this.syncBasemapZoomRange(glMapForZoom);
          glMapForZoom.on?.("sourcedata", syncZoomRange);
          glMapForZoom.on?.("load", syncZoomRange);
          glMapForZoom.on?.("styledata", syncZoomRange);
        }
        this.scheduleMapLibreResync();

        // Overlay control (added before style switcher so switcher appears
        // above in Leaflet's bottom corner, which prepends new controls)
        this.addOverlayControl();

        // Add MapLibre pseudo-layers to map by default (checked in overlay control)
        if (this.mapIconsLayer) this.mapIconsLayer.addTo(this.map);
        if (this.buildings3DLayer) this.buildings3DLayer.addTo(this.map);

        // Reapply toggle states after style switch (setStyle resets all GL layers)
        const glMap = mlLayer.getMaplibreMap?.();
        if (glMap) {
          glMap.on("styledata", () => {
            if (this.mapIconsLayer && !this.map.hasLayer(this.mapIconsLayer)) {
              this.setMapLibreIconVisibility("none");
            }
            if (
              this.buildings3DLayer &&
              !this.map.hasLayer(this.buildings3DLayer)
            ) {
              this.setBuildings3DVisibility("none");
            }
          });
        }

        // Probe style availability and generate previews for the UI
        const previewCenter: [number, number] = [
          worldSizeDeg / 2,
          worldSizeDeg / 2,
        ];
        const styleLabels = ["Topo", "Topo Dark", "Color Relief", "Topo Relief", "Satellite"];
        const probes = styleCandidates.map((c, i) => {
          const ctrl = new AbortController();
          return fetch(c.url, { method: "HEAD", signal: ctrl.signal })
            .then((res) => { ctrl.abort(); return { index: i, ok: res.ok }; })
            .catch(() => ({ index: i, ok: false }));
        });
        this._setActiveStyleIndexSig(activeIdx);
        let styleRequest = 0;
        this._styleSwitchFn = (index: number, persist = true) => {
          const glMap2 = mlLayer.getMaplibreMap?.();
          if (!glMap2 || index < 0 || index >= styleCandidates.length) return;
          const seq = ++styleRequest;
          const url = styleCandidates[index].url;
          void fetchStyle(url).then((style) => {
            if (seq !== styleRequest || this.maplibreLayer !== mlLayer) return;
            glMap2.setStyle(style);
            this._setActiveStyleIndexSig(index);
            this.onMapLibreStyleChange(url);
            if (!persist) return;
            try { localStorage.setItem("ocap-maplibre-style", String(index)); } catch { /* noop */ }
          }).catch((err) => {
            if (seq === styleRequest && this.maplibreLayer === mlLayer) {
              console.warn("[LeafletRenderer] Failed to switch map style:", err);
            }
          });
        };
        this._setMapStylesSig(styleCandidates.map((c, i) => ({
          label: styleLabels[i] ?? c.label,
          available: false, // updated after probes
        })));
        Promise.all(probes).then((results) => {
          this._setMapStylesSig((prev) => {
            const updated = [...prev];
            for (const r of results) {
              updated[r.index] = { ...updated[r.index], available: r.ok };
            }
            return updated;
          });
          // Generate preview thumbnails
          for (const r of results) {
            if (!r.ok) continue;
            this._renderStylePreview(
              styleCandidates[r.index].url,
              [previewCenter[1], previewCenter[0]],
              12,
              transformRequest,
              fetchStyle,
              (dataUrl) => {
                if (dataUrl) {
                  this._setMapStylesSig((prev) => {
                    const updated = [...prev];
                    updated[r.index] = { ...updated[r.index], previewUrl: dataUrl };
                    return updated;
                  });
                }
              },
            );
          }
        });
      })();
    } else {
      // No style URL — add overlay control immediately
      this.addOverlayControl();
    }

    // Fit map to world bounds synchronously so initial zoom is settled immediately
    this.map.fitBounds(
      L.latLngBounds(L.latLng(0, 0), L.latLng(worldSizeDeg, worldSizeDeg)),
      { animate: false },
    );
  }

  private initLegacyMode(
    container: HTMLElement,
    world: WorldConfig,
    maxZoom: number,
  ): void {
    const factorx = this.multiplier;
    const factory = this.multiplier;

    // Create custom CRS for legacy raster tiles
    const OCAP_CRS = L.extend({}, L.CRS.Simple, {
      projection: L.Projection.LonLat,
      transformation: new L.Transformation(factorx, 0, -factory, 0),
      scale(zoom: number) {
        return Math.pow(2, zoom);
      },
      zoom(scale: number) {
        return Math.log(scale) / Math.LN2;
      },
      distance(latlng1: L.LatLng, latlng2: L.LatLng) {
        const dx = latlng2.lng - latlng1.lng;
        const dy = latlng2.lat - latlng1.lat;
        return Math.sqrt(dx * dx + dy * dy);
      },
      infinite: true,
    });

    this.map = L.map(container, {
      center: [0, 0],
      zoom: 0,
      maxZoom,
      minZoom: 0,
      zoomControl: false,
      keyboard: false,
      scrollWheelZoom: true,
      zoomAnimation: true,
      fadeAnimation: true,
      crs: OCAP_CRS,
      attributionControl: false,
      zoomSnap: 1,
      zoomDelta: 1,
      closePopupOnClick: false,
      preferCanvas: true,
    });

    // Compute tile layer bounds (same as legacy getMapImageBounds)
    const imgSize = this.imageSize;
    const nz = this.maxNativeZoom;
    const mapBounds = new L.LatLngBounds(
      this.map.unproject([0, imgSize], nz),
      this.map.unproject([imgSize, 0], nz),
    );

    // Build tile layers based on available styles in map.json
    const rawTile = world.tileBaseUrl ?? "";
    const tileUrl = rawTile;
    const baseLayers: FallbackTileLayer[] = [];
    const tileOpts: L.GridLayerOptions = {
      maxNativeZoom: world.maxZoom,
      minNativeZoom: world.minZoom,
      bounds: mapBounds,
      noWrap: true,
      keepBuffer: 4,
    };
    const attr = world.attribution
      ? `Map Data &copy; ${world.attribution}`
      : undefined;

    if (tileUrl) {
      const topo = { label: "Topographic", url: `${tileUrl}/{z}/{x}/{y}.png` };
      const topoDark = { label: "Topographic Dark", url: `${tileUrl}/topoDark/{z}/{x}/{y}.png` };
      const topoRelief = { label: "Topographic Relief", url: `${tileUrl}/topoRelief/{z}/{x}/{y}.png` };
      const colorRelief = { label: "Color Relief", url: `${tileUrl}/colorRelief/{z}/{x}/{y}.png` };
      const styles = [
        ...(world.hasTopo !== false ? [topo] : []),
        ...(world.hasTopoDark ? [topoDark] : []),
        ...(world.hasTopoRelief ? [topoRelief] : []),
        ...(world.hasColorRelief ? [colorRelief] : []),
      ];
      // Fallback: if no flags set at all, add default topo layer
      if (styles.length === 0) styles.push(topo);

      // Styles that can stand in for a missing tile, closest look first.
      const standIns = [topoRelief, topo, colorRelief, topoDark].filter((style) => styles.includes(style));
      const looks = new Map<unknown, TopoStyle>(
        world.worldNameOriginal === undefined ? [[topo, "light"], [topoDark, "dark"], [topoRelief, "relief"]] : [],
      );
      for (const style of styles) {
        const to = looks.get(style);
        baseLayers.push(
          new FallbackTileLayer(style.url, {
            ...tileOpts,
            label: style.label,
            attribution: attr,
            reader: to && topoReader(to, to),
            standIns: standIns.filter((other) => other !== style).map((other) => {
              const from = looks.get(other);
              return {
                url: other.url,
                convert: from && to && topoReader(from, to),
                // Relief two zooms out is redrawn, which looks better than dark one zoom out.
                handicap: from === "dark" ? 1.1 : 0,
              };
            }),
          }),
        );
      }
    }

    this.addOverlayControl();

    // Populate map style info for UI, in the order of baseLayers
    const styleLabels = ["Topo", "Topo Dark", "Topo Relief", "Color Relief"];
    const styleFlags = [
      world.hasTopo !== false,
      !!world.hasTopoDark,
      !!world.hasTopoRelief,
      !!world.hasColorRelief,
    ];
    {
      const initialStyles: import("../renderer.types").MapStyleInfo[] = styleLabels.map((label, i) => ({
        label,
        available: styleFlags[i] && baseLayers.length > 0,
      }));

      // Generate preview thumbnails from tile URLs
      if (baseLayers.length > 0) {
        const tileZ = 4;
        const tileX = 2;
        const tileY = 6;
        let layerIdx = 0;
        for (let i = 0; i < styleFlags.length; i++) {
          if (!styleFlags[i]) continue;
          if (layerIdx >= baseLayers.length) break;
          const layer = baseLayers[layerIdx];
          const url = L.Util.template(layer._url, { x: tileX, y: tileY, z: tileZ });
          initialStyles[i] = { ...initialStyles[i], previewUrl: url };
          layerIdx++;
        }
      }

      this._setMapStylesSig(initialStyles);
    }

    // Add first layer and set up switching
    let activeLayer: FallbackTileLayer | null = null;
    if (baseLayers.length > 0) {
      baseLayers[0].addTo(this.map);
      activeLayer = baseLayers[0];
      this._setActiveStyleIndexSig(0);
    }

    // Map style indices (0=Topo, 1=Dark, 2=Topo Relief, 3=Color Relief) to baseLayers array indices
    const indexToLayer = new Map<number, FallbackTileLayer>();
    {
      let layerIdx = 0;
      for (let i = 0; i < styleFlags.length; i++) {
        if (!styleFlags[i]) continue;
        if (layerIdx >= baseLayers.length) break;
        indexToLayer.set(i, baseLayers[layerIdx]);
        layerIdx++;
      }
    }

    this._styleSwitchFn = (index: number) => {
      const layer = indexToLayer.get(index);
      if (!layer || layer === activeLayer) return;
      if (activeLayer) this.map.removeLayer(activeLayer);
      layer.addTo(this.map);
      layer.bringToBack();
      activeLayer = layer;
      this._setActiveStyleIndexSig(index);
    };

    // Fit to tile bounds synchronously so initial zoom does not defer to a rAF animation
    this.map.fitBounds(mapBounds, { animate: false });
  }

  dispose(): void {
    if (this.mapLibreResyncFrame) {
      cancelAnimationFrame(this.mapLibreResyncFrame);
      this.mapLibreResyncFrame = 0;
    }
    if (!this.map) return;

    if (this.measurementLayer) {
      this.setMeasurementPath([], false);
      this.measurementLayer.remove();
      this.measurementLayer = null;
      this.measurementSvg?.remove();
      this.measurementSvg = undefined;
    }

    // Remove all layer groups
    for (const group of Object.values(this.layers)) {
      group.clearLayers();
      this.map.removeLayer(group);
    }

    if (this.gridLayer && this.map.hasLayer(this.gridLayer)) {
      this.map.removeLayer(this.gridLayer);
    }
    this.gridLayer = null;
    this.setSelectedGrid(null);

    if (this.mapIconsLayer && this.map.hasLayer(this.mapIconsLayer)) {
      this.map.removeLayer(this.mapIconsLayer);
    }
    this.mapIconsLayer = null;

    if (this.buildings3DLayer && this.map.hasLayer(this.buildings3DLayer)) {
      this.map.removeLayer(this.buildings3DLayer);
    }
    this.buildings3DLayer = null;

    if (this.maplibreLayer) {
      this.map.removeLayer(this.maplibreLayer);
      this.maplibreLayer = null;
    }

    if (this.svgRenderer) {
      this.map.removeLayer(this.svgRenderer);
    }

    this.listeners.clear();
    this.scaleControl = null;
    this.map.remove();
  }

  /**
   * Match the camera limits to the ground layers of the active style.
   * The floor can fall when a style change no longer needs the previous
   * archive, otherwise a hidden satellite header would leave the view stuck
   * too close in after switching back to Topo. The maximum follows a floor
   * that rises past it, so there is always room to zoom in.
   */
  private syncBasemapZoomRange(glMap: Parameters<typeof leafletMinZoomForVisibleGround>[0]): void {
    if (!this.map) return;
    const { minZoom, maxZoom } = zoomRangeForArchiveFloor(
      this.configuredZoomRange,
      leafletMinZoomForVisibleGround(glMap),
    );
    // Minimum first: Leaflet clamps to it last, so the view cannot settle
    // outside the new range whichever way the limits move.
    this.map.setMinZoom(minZoom);
    this.map.setMaxZoom(maxZoom);
  }

  private scheduleMapLibreResync(): void {
    if (!this.useMapLibreMode) return;
    if (this.mapLibreResyncFrame) cancelAnimationFrame(this.mapLibreResyncFrame);
    this.mapLibreResyncFrame = requestAnimationFrame(() => {
      this.mapLibreResyncFrame = 0;
      this.resyncMapLibreBasemap();
    });
  }

  /** Put the GL camera back on the Leaflet view and drop a stuck zoom-animation scale. */
  private resyncMapLibreBasemap(): void {
    if (!this.useMapLibreMode || !this.map || !this.maplibreLayer) return;
    const gl = this.maplibreLayer.getMaplibreMap?.();
    if (!gl?.jumpTo) return;
    try {
      gl.resize?.();
    } catch {
      return;
    }
    let canvas: HTMLElement | undefined;
    try {
      canvas = gl.getCanvas?.();
    } catch {
      canvas = undefined;
    }
    if (canvas) L.DomUtil.setTransform(canvas, L.point(0, 0), 1);
    const center = this.map.getCenter();
    gl.jumpTo({
      center: [center.lng, center.lat],
      zoom: this.map.getZoom() - 1,
    });
  }

  // ==================== Coordinate conversion ====================

  protected armaToLatLng(coords: ArmaCoord): L.LatLng {
    if (this.useMapLibreMode) {
      return armaToLatLngMapLibre(coords);
    }
    // Legacy mode: pixel-based projection
    const pixelCoords: [number, number] = [
      coords[0] * this.multiplier,
      this.imageSize - coords[1] * this.multiplier,
    ];
    return this.map.unproject(pixelCoords, this.maxNativeZoom);
  }

  protected latLngToArma(latlng: L.LatLng): ArmaCoord {
    if (this.useMapLibreMode) {
      return latLngToArmaMapLibre(latlng);
    }
    // Legacy mode: reverse pixel projection
    const point = this.map.project(latlng, this.maxNativeZoom);
    const x = point.x / this.multiplier;
    const y = (this.imageSize - point.y) / this.multiplier;
    return [x, y];
  }

  // ==================== Camera ====================

  getZoom(): number {
    return this.map.getZoom();
  }

  setView(armaPos: ArmaCoord, zoom?: number, animate?: boolean): void {
    const latlng = this.armaToLatLng(armaPos);
    this.map.setView(latlng, zoom ?? this.map.getZoom(), {
      animate: animate ?? true,
    });
  }

  fitBounds(sw: ArmaCoord, ne: ArmaCoord): void {
    const bounds = L.latLngBounds(
      this.armaToLatLng(sw),
      this.armaToLatLng(ne),
    );
    this.map.fitBounds(bounds);
  }

  getCenter(): ArmaCoord {
    return this.latLngToArma(this.map.getCenter());
  }

  setSelectedGrid(cell: GridCell | null, fit = false): void {
    if (!this.map) return;
    this.selectedGridLayer?.remove();
    this.selectedGridLayer = null;
    if (!cell) return;
    const sw: ArmaCoord = [cell.x, cell.y];
    const ne: ArmaCoord = [Math.min(this.world.worldSize, cell.x + cell.size), Math.min(this.world.worldSize, cell.y + cell.size)];
    const bounds = L.latLngBounds(this.armaToLatLng(sw), this.armaToLatLng(ne));
    this.selectedGridLayer = L.rectangle(bounds, {
      renderer: this.svgRenderer, color: "#ffbd50", weight: 5, fillOpacity: 0.12, interactive: false,
    }).addTo(this.map);
    if (fit) {
      const size = this.map.getSize();
      const leftControls = this.map.getContainer().querySelector(".leaflet-left");
      const left = leftControls ? parseFloat(getComputedStyle(leftControls).left) || 0 : 0;
      this.map.fitBounds(bounds, {
        paddingTopLeft: [Math.min(left + 28, size.x * 2 / 3), Math.min(80, size.y / 4)],
        paddingBottomRight: [Math.min(60, size.x / 6), Math.min(110, size.y / 4)],
        animate: false,
      });
    }
  }

  setMeasurementPath(points: readonly ArmaCoord[], drawing: boolean): void {
    if (!this.map || (!drawing && !this.measurementLayer)) return;

    if (!this.measurementLayer) {
      const pane = this.map.createPane("measurement");
      pane.style.zIndex = "660";
      pane.style.pointerEvents = "none";
      this.measurementLayer = L.layerGroup().addTo(this.map);
      this.measurementSvg = L.svg({ pane: "measurement" });
    }

    const container = this.map.getContainer();
    if (drawing !== container.classList.contains("ocap-measuring")) {
      container.classList.toggle("ocap-measuring", drawing);
      if (drawing) {
        this.restoreMeasurementZoom = this.map.doubleClickZoom.enabled();
        this.map.doubleClickZoom.disable();
      } else if (this.restoreMeasurementZoom) {
        this.map.doubleClickZoom.enable();
      }
    }

    const layer = this.measurementLayer;
    layer.clearLayers();
    const positions = points.map((point) => this.armaToLatLng(point));
    const options = { pane: "measurement", interactive: false };
    const pathOptions = { ...options, renderer: this.measurementSvg };
    if (positions.length > 1) {
      L.polyline(positions, { ...pathOptions, color: "#18212c", weight: 5, opacity: 0.9 }).addTo(layer);
      L.polyline(positions, { ...pathOptions, color: "#ffd36a", weight: 3, opacity: 1 }).addTo(layer);
    }
    for (const [index, position] of positions.entries()) {
      L.circleMarker(position, {
        ...pathOptions, radius: 5, color: "#18212c", weight: 2,
        fillColor: "#ffd36a", fillOpacity: 1,
      }).addTo(layer);
      if (index === 0) continue;

      const from = points[index - 1];
      const to = points[index];
      const midpoint = this.armaToLatLng([(from[0] + to[0]) / 2, (from[1] + to[1]) / 2]);
      L.tooltip({ ...options, permanent: true, direction: "center", className: "ocap-measurement-label", opacity: 1 })
        .setLatLng(midpoint)
        .setContent(formatMeasurementDistance(distance2D(from, to)))
        .addTo(layer);
    }
  }

  // ==================== Entity markers ====================

  createEntityMarker(id: number, opts: EntityMarkerOpts): MarkerHandle {
    const { icon, opacity } = entityIcon(opts.iconType, opts.side, 1);
    const latlng = this.armaToLatLng(opts.position);

    const marker = L.marker(latlng, {
      icon,
      rotationOrigin: opts.iconType === "man" ? "50% 60%" : "50% 50%",
    } as any);

    marker.setOpacity(opacity);

    // Add to map, then bind and open popup (matching old frontend order)
    marker.addTo(this.layers.entities);

    const popup = L.popup({
      autoPan: false,
      autoClose: false,
      closeButton: false,
      className: opts.iconType === "man" ? "leaflet-popup-unit" : "leaflet-popup-vehicle",
    });
    const popupContent = formatPopupContent(opts.name, opts.crew);
    popup.setContent(popupContent);
    marker.bindPopup(popup).openPopup();

    const iconKey = `${opts.iconType}:${opts.side}:1`;
    const internal: InternalMarkerHandle = {
      marker,
      id,
      lastDirection: 0,
      iconKey,
      popupName: popupContent,
      isPlayer: opts.isPlayer,
      isInVehicle: false,
      isVehicle: opts.crew !== undefined,
      crewHasPlayer: !!opts.crew && opts.crew.names.length > 0,
    };
    (marker as any)._ocapInternal = internal;
    return wrapMarker(internal);
  }

  updateEntityMarker(handle: MarkerHandle, state: EntityMarkerState): void {
    const internal = unwrapMarker(handle);
    const marker = internal.marker;

    // Keep per-entity state in sync for refreshPopupVisibility
    internal.isPlayer = state.isPlayer;
    internal.isInVehicle = state.isInVehicle;
    internal.isVehicle = state.crew !== undefined;
    internal.crewHasPlayer = !!state.crew && state.crew.names.length > 0;

    // Update position
    const latlng = this.armaToLatLng(state.position);
    marker.setLatLng(latlng);

    // Update rotation using closest equivalent angle
    const newAngle = closestEquivalentAngle(internal.lastDirection, state.direction);
    (marker as any).setRotationAngle(newAngle);
    internal.lastDirection = newAngle;

    // Only call setIcon when icon actually changes (avoids popup rebind)
    const isHit = state.hit && state.alive !== 0;
    const newIconKey = isHit
      ? `${state.iconType}:hit`
      : `${state.iconType}:${state.side}:${state.alive}`;
    const { icon, opacity } = isHit
      ? { icon: hitIcon(state.iconType), opacity: 1 }
      : entityIcon(state.iconType, state.side, state.alive);
    if (newIconKey !== internal.iconKey) {
      marker.setIcon(icon);
      internal.iconKey = newIconKey;
    }
    marker.setOpacity(opacity);

    // Update popup text and visibility via CSS display (matching old hideMarkerPopup).
    const popup = marker.getPopup();
    if (popup) {
      const popupContent = formatPopupContent(state.name, state.crew);
      if (popupContent !== internal.popupName) {
        popup.setContent(popupContent);
        internal.popupName = popupContent;
      }

      const popupEl = popup.getElement();
      if (popupEl) {
        let display = "";
        if (state.isInVehicle) {
          display = "none";
        } else if (this.hideMarkerPopups) {
          display = "none";
        } else if (this._nameDisplayMode() === "none") {
          display = "none";
        } else if (
          this._nameDisplayMode() === "players" &&
          !state.isPlayer &&
          !internal.crewHasPlayer
        ) {
          display = "none";
        }
        popupEl.style.display = display;
      }
    }

    // Handle marker visibility: hide if in vehicle
    if (state.isInVehicle) {
      marker.setOpacity(0);
    }
  }

  removeEntityMarker(handle: MarkerHandle): void {
    const internal = unwrapMarker(handle);
    this.layers.entities.removeLayer(internal.marker);
  }

  // ==================== Briefing markers ====================

  createBriefingMarker(def: BriefingMarkerDef): BriefingMarkerHandle {
    let layer: L.Layer;
    const cssColor = `#${def.color}`;
    let shapeOpts: InternalBriefingHandle["shapeOpts"];

    if (def.shape === "POLYLINE") {
      layer = L.polyline([], {
        color: cssColor,
        opacity: 1,
        noClip: true,
        interactive: false,
        renderer: this.svgRenderer,
      } as any);
    } else if (def.shape === "ELLIPSE" || def.shape === "RECTANGLE" || def.shape === "POLYGON") {
      // Build polygon options from brush type; use SVG renderer to avoid
      // canvas bitmap scaling during zoom animation
      const result = this.buildShapeOptions(cssColor, def.brush);
      const polygonOpts: any = { ...result.opts, noClip: false, interactive: false, renderer: this.svgRenderer };
      if (def.dashArray) polygonOpts.dashArray = def.dashArray;

      shapeOpts = {
        stroke: !!result.opts.stroke,
        fill: !!result.opts.fill,
        fillOpacity: result.opts.fillOpacity ?? 0.3,
      };

      let patternId: string | undefined;
      if (result.patternType && result.patternParams) {
        patternId = nextPatternId();
        const p = result.patternParams;
        if (result.patternType === "stripe") {
          createStripePattern(this.svgDefs, patternId, cssColor, p.angle ?? 0, p.weight, p.spaceWeight, p.opacity);
        } else {
          createGridPattern(this.svgDefs, patternId, cssColor, p.weight, p.spaceWeight, p.opacity, p.bgOpacity ?? 0);
        }
        polygonOpts._fillPatternId = patternId;
      }

      layer = L.polygon([], polygonOpts);

      if (patternId) {
        const layerKey = def.layer ?? "briefingMarkers";
        layer.addTo(this.layers[layerKey]);
        return wrapBriefing({ layer, shape: def.shape, layerKey, size: def.size, patternId, shapeOpts, dashArray: def.dashArray });
      }
    } else if (def.type.includes("Empty") && def.text) {
      // Empty markers are text-only labels (e.g. sector names).
      // Offset to the right of the marker position, matching Arma 3 in-game rendering.
      layer = L.marker([0, 0], {
        icon: L.divIcon({
          className: def.textClass
            ? `marker-text-label ${def.textClass}`
            : "marker-text-label",
          html: textLabel(def.text),
          iconSize: [0, 0],
          iconAnchor: [-30, 0],
        }),
        interactive: false,
        zIndexOffset: 1000,
      });
    } else {
      // ICON shape — load actual marker image from server
      const { iconUrl, iconSize } = briefingIcon(def);
      layer = L.marker([0, 0], {
        icon: L.icon({ iconUrl, iconSize }),
        interactive: false,
        rotationOrigin: "50% 50%",
      } as any);

      // Add popup with marker text (matching old frontend's marker popup behaviour)
      if (def.text) {
        const popup = L.popup({
          autoPan: false,
          autoClose: false,
          closeButton: false,
          className: "leaflet-popup-unit",
        });
        popup.setContent(textLabel(def.text));
        (layer as L.Marker).bindPopup(popup);
      }
    }

    const layerKey = def.layer ?? "briefingMarkers";
    layer.addTo(this.layers[layerKey]);

    // Open popup after adding to map so the DOM element exists.
    if (def.text && layer instanceof L.Marker) {
      this.syncMarkerPopup(layer, this.layerLabelsVisible(layerKey));
    }
    // Hide text labels when in "noLabels" mode or below the label zoom
    if (def.type.includes("Empty") && def.text && !this.briefingLabelsVisible()) {
      const el = (layer as L.Marker).getElement?.();
      if (el) el.style.display = "none";
    }
    return wrapBriefing({ layer, shape: def.shape, layerKey, size: def.size, shapeOpts, dashArray: def.dashArray });
  }

  updateBriefingMarker(
    handle: BriefingMarkerHandle,
    state: BriefingMarkerState,
  ): void {
    const internal = unwrapBriefing(handle);
    const layer = internal.layer;

    if (internal.shape === "ICON") {
      const marker = layer as L.Marker;
      marker.setLatLng(this.armaToLatLng(state.position));
      const wasHidden = isTransparent(marker);
      marker.setOpacity(state.alpha);
      if (marker.getPopup() && isTransparent(marker) !== wasHidden) {
        this.syncMarkerPopup(marker, this.layerLabelsVisible(internal.layerKey));
      }
      (marker as any).setRotationAngle?.(state.direction);
    } else if (internal.shape === "ELLIPSE") {
      const polygon = layer as L.Polygon;
      const [cx, cy] = state.position;
      const rx = internal.size?.[0] ?? 100;
      const ry = internal.size?.[1] ?? 100;
      // Negate angle: Arma directions are clockwise from north,
      // standard rotation matrix is counter-clockwise
      const rad = -state.direction * (Math.PI / 180);
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);

      // Calculate 36 ellipse perimeter points, rotated in Arma coordinate space
      const latlngs: L.LatLng[] = [];
      for (let i = 0; i < 36; i++) {
        const angle = (i / 36) * 2 * Math.PI;
        const dx = rx * Math.cos(angle);
        const dy = ry * Math.sin(angle);
        // Rotate around center in Arma coords (zoom-independent)
        latlngs.push(this.armaToLatLng([
          cx + cos * dx - sin * dy,
          cy + sin * dx + cos * dy,
        ]));
      }

      polygon.setLatLngs(latlngs);
      this.applyPolygonOpacity(polygon, internal, state.alpha);
    } else if (internal.shape === "RECTANGLE") {
      const polygon = layer as L.Polygon;
      const [cx, cy] = state.position;
      const sx = internal.size?.[0] ?? 100;
      const sy = internal.size?.[1] ?? 100;
      // Negate angle: Arma directions are clockwise from north,
      // standard rotation matrix is counter-clockwise
      const rad = -state.direction * (Math.PI / 180);
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);

      // Calculate 4 corner points, rotated in Arma coordinate space
      const corners: [number, number][] = [
        [-sx, +sy], [+sx, +sy], [+sx, -sy], [-sx, -sy],
      ];
      const latlngs = corners.map(([dx, dy]) =>
        this.armaToLatLng([
          cx + cos * dx - sin * dy,
          cy + sin * dx + cos * dy,
        ]),
      );

      polygon.setLatLngs(latlngs);
      this.applyPolygonOpacity(polygon, internal, state.alpha);
    } else if (internal.shape === "POLYGON" && state.points) {
      const polygon = layer as L.Polygon;
      polygon.setLatLngs(state.points.map((p) => this.armaToLatLng(p)));
      this.applyPolygonOpacity(polygon, internal, state.alpha);
    } else if (internal.shape === "POLYLINE" && state.points) {
      const polyline = layer as L.Polyline;
      const latlngs = state.points.map((p) => this.armaToLatLng(p));
      polyline.setLatLngs(latlngs);
      polyline.setStyle({ opacity: state.alpha });
    }
  }

  removeBriefingMarker(handle: BriefingMarkerHandle): void {
    const internal = unwrapBriefing(handle);
    this.layers[internal.layerKey].removeLayer(internal.layer);
    if (internal.patternId) {
      removePattern(this.svgDefs, internal.patternId);
    }
  }

  // ==================== Briefing marker helpers ====================

  /** Apply opacity to polygon matching old frontend setMarkerOpacity logic. */
  private applyPolygonOpacity(
    polygon: L.Polygon,
    internal: InternalBriefingHandle,
    alpha: number,
  ): void {
    const so = internal.shapeOpts;
    if (!so) return;

    let strokeOpacity: number;
    let fillOpacity: number;

    if (alpha > 0) {
      strokeOpacity = so.stroke ? 1 : 0;
      fillOpacity = so.fill ? Math.min(so.fillOpacity, alpha) : 0;
    } else {
      strokeOpacity = 0;
      fillOpacity = 0;
    }

    polygon.setStyle({
      opacity: strokeOpacity,
      fillOpacity,
      ...(internal.dashArray ? { dashArray: internal.dashArray } : {}),
    });
  }

  private buildShapeOptions(
    color: string,
    brush?: string,
  ): ShapeResult {
    switch (brush?.toLowerCase()) {
      case "solidfull":
        return { opts: { color, stroke: false, fill: true, fillOpacity: 0.8 } };
      case "border":
        return { opts: { color, stroke: true, fill: false, fillOpacity: 0 } };
      case "solidborder":
        return { opts: { color, stroke: true, fill: true, fillOpacity: 0.3 } };
      case "horizontal":
        return {
          opts: { color, stroke: false, fill: true, fillOpacity: 0.2 },
          patternType: "stripe",
          patternParams: { angle: 0, weight: 2, spaceWeight: 4, opacity: 1 },
        };
      case "vertical":
        return {
          opts: { color, stroke: false, fill: true, fillOpacity: 0.2 },
          patternType: "stripe",
          patternParams: { angle: 90, weight: 2, spaceWeight: 4, opacity: 1 },
        };
      case "fdiagonal":
        return {
          opts: { color, stroke: false, fill: true, fillOpacity: 0.2 },
          patternType: "stripe",
          patternParams: { angle: 315, weight: 2, spaceWeight: 6, opacity: 1 },
        };
      case "bdiagonal":
        return {
          opts: { color, stroke: false, fill: true, fillOpacity: 0.2 },
          patternType: "stripe",
          patternParams: { angle: 45, weight: 2, spaceWeight: 6, opacity: 1 },
        };
      case "diaggrid":
        return {
          opts: { color, stroke: false, fill: true, fillOpacity: 0.2 },
          patternType: "stripe",
          patternParams: { angle: 45, weight: 1, spaceWeight: 3, opacity: 0.8 },
        };
      case "grid":
        return {
          opts: { color, stroke: false, fill: true, fillOpacity: 1.0 },
          patternType: "grid",
          patternParams: { weight: 2, spaceWeight: 6, opacity: 0.5, bgOpacity: 0.3 },
        };
      case "cross":
        return {
          opts: { color, stroke: false, fill: true, fillOpacity: 1.0 },
          patternType: "grid",
          patternParams: { weight: 2, spaceWeight: 6, opacity: 0.5, bgOpacity: 0.3 },
        };
      case "solid":
      default:
        return { opts: { color, stroke: false, fill: true, fillOpacity: 0.3 } };
    }
  }

  // ==================== Lines ====================

  addLine(from: ArmaCoord, to: ArmaCoord, opts: LineOpts): LineHandle {
    const line = L.polyline(
      [this.armaToLatLng(from), this.armaToLatLng(to)],
      {
        color: opts.color,
        weight: opts.weight,
        opacity: opts.opacity,
      },
    );
    line.addTo(this.layers.projectileMarkers);
    return wrapLine({ line });
  }

  removeLine(handle: LineHandle): void {
    const internal = unwrapLine(handle);
    this.layers.projectileMarkers.removeLayer(internal.line);
  }


  // ==================== Layer visibility ====================

  // Signal accessors exposed to UI components
  get layerVisibility() { return this._layerVisibility; }
  get nameDisplayMode() { return this._nameDisplayMode; }
  get markerDisplayMode() { return this._markerDisplayMode; }
  get projectileLabelsVisible() { return this._projectileLabels; }
  get mapStyles() { return this._mapStylesSig; }
  get activeStyleIndex() { return this._activeStyleIndexSig; }

  setLayerVisible(layer: RenderLayer, visible: boolean): void {
    this._setLayerVisibility((prev) => ({ ...prev, [layer]: visible }));

    if (layer === "grid") {
      if (!this.gridLayer) return;
      if (visible) {
        if (!this.map.hasLayer(this.gridLayer)) {
          this.gridLayer.addTo(this.map);
        }
      } else {
        if (this.map.hasLayer(this.gridLayer)) {
          this.map.removeLayer(this.gridLayer);
        }
      }
      return;
    }

    if (layer === "mapIcons") {
      if (!this.mapIconsLayer) return;
      if (visible) {
        if (!this.map.hasLayer(this.mapIconsLayer)) {
          this.mapIconsLayer.addTo(this.map);
        }
      } else {
        if (this.map.hasLayer(this.mapIconsLayer)) {
          this.map.removeLayer(this.mapIconsLayer);
        }
      }
      return;
    }

    if (layer === "buildings3D") {
      if (!this.buildings3DLayer) return;
      if (visible) {
        if (!this.map.hasLayer(this.buildings3DLayer)) {
          this.buildings3DLayer.addTo(this.map);
        }
      } else {
        if (this.map.hasLayer(this.buildings3DLayer)) {
          this.map.removeLayer(this.buildings3DLayer);
        }
      }
      return;
    }

    const group = this.layers[layer as LayerGroupKey];
    if (!group) return;

    if (visible) {
      if (!this.map.hasLayer(group)) {
        group.addTo(this.map);
        // Reopen briefing marker popups that Leaflet closed on removeLayer
        if (layer !== "entities") {
          this.reopenBriefingMarkerPopups(group);
        }
      }
    } else {
      if (this.map.hasLayer(group)) {
        this.map.removeLayer(group);
      }
    }
  }

  // ==================== Settings ====================

  setSmoothingEnabled(_enabled: boolean, _frameIntervalSec?: number): void {
    // no-op: CSS marker transitions removed
  }

  setNameDisplayMode(mode: "players" | "all" | "none"): void {
    this._setNameDisplayMode(mode);
    this.refreshPopupVisibility();
  }

  /**
   * Re-evaluate popup visibility on all entity markers.
   * Called when zoom or nameDisplayMode changes.
   */
  private refreshPopupVisibility(): void {
    this.layers.entities.eachLayer((layer) => {
      const marker = layer as L.Marker;
      const popup = marker.getPopup();
      if (!popup) return;
      const popupEl = popup.getElement();
      if (!popupEl) return;

      const internal = (marker as any)._ocapInternal as InternalMarkerHandle | undefined;
      let display = "";
      if (internal?.isInVehicle) {
        display = "none";
      } else if (this.hideMarkerPopups) {
        display = "none";
      } else if (this._nameDisplayMode() === "none") {
        display = "none";
      } else if (
        this._nameDisplayMode() === "players" &&
        internal &&
        !internal.isPlayer &&
        !internal.crewHasPlayer
      ) {
        display = "none";
      }
      popupEl.style.display = display;
    });
  }

  // ==================== Briefing marker display mode ====================

  setMarkerDisplayMode(mode: "all" | "noLabels" | "none"): void {
    this._setMarkerDisplayMode(mode);
    const group = this.layers.briefingMarkers;

    if (mode === "none") {
      if (this.map.hasLayer(group)) {
        this.map.removeLayer(group);
      }
    } else {
      if (!this.map.hasLayer(group)) {
        group.addTo(this.map);
      }
      this.refreshBriefingLabelVisibility();
    }
  }

  /**
   * Whether briefing-marker labels (trench captions, marker text, sector
   * names) should be drawn right now. They follow markerDisplayMode and the
   * same zoom threshold as entity name popups: zoomed out, a map full of
   * captions hides the map itself, so labels only appear once player names do.
   */
  private briefingLabelsVisible(): boolean {
    return this._markerDisplayMode() === "all" && !this.hideMarkerPopups;
  }

  /**
   * Whether labels in a layer are switched on. Projectile labels have their own
   * setting (see setProjectileLabelsVisible); the rest follow markerDisplayMode.
   */
  private layerLabelsVisible(layerKey: LayerGroupKey): boolean {
    return layerKey === "projectileMarkers" ? this._projectileLabels() : this.briefingLabelsVisible();
  }

  /**
   * Open or close a marker's label. The popup is a separate element, so the
   * marker's opacity does not reach it: a marker recorded with alpha 0 must
   * keep its label closed too, or the label gives its position away.
   */
  private syncMarkerPopup(marker: L.Marker, visible: boolean): void {
    if (visible && !isTransparent(marker)) marker.openPopup();
    else marker.closePopup();
  }

  /** Refresh briefing and system labels; projectile labels have their own setting. */
  private refreshBriefingLabelVisibility(): void {
    const visible = this.briefingLabelsVisible();

    for (const group of [this.layers.briefingMarkers, this.layers.systemMarkers]) {
      if (!this.map.hasLayer(group)) continue;
      group.eachLayer((layer) => {
        if (!(layer instanceof L.Marker)) return;
        // Text-label markers (e.g. sector names) — toggle element visibility
        if (this.isTextLabelMarker(layer)) {
          const el = layer.getElement?.();
          if (el) el.style.display = visible ? "" : "none";
          return;
        }
        // ICON markers with popups — toggle popup
        if (!layer.getPopup()) return;
        this.syncMarkerPopup(layer, visible);
      });
    }
  }

  /**
   * Reopen popups on briefing-type markers after a layer group is re-added
   * to the map. Leaflet closes popups when layers are removed.
   * Also restores text label visibility based on current marker display mode.
   */
  private reopenBriefingMarkerPopups(group: L.LayerGroup): void {
    const isBriefing = group === this.layers.briefingMarkers;
    const briefingVisible = this.briefingLabelsVisible();
    group.eachLayer((layer) => {
      if (!(layer instanceof L.Marker)) return;
      // Restore text label visibility when briefing group is re-added
      if (isBriefing && this.isTextLabelMarker(layer)) {
        const el = layer.getElement?.();
        if (el) el.style.display = briefingVisible ? "" : "none";
        return;
      }
      if (isBriefing && !briefingVisible) return;
      if (layer.getPopup()) {
        this.syncMarkerPopup(layer, true);
      }
    });
  }

  /** Check whether a marker is a text-only label (e.g. sector name). */
  private isTextLabelMarker(marker: L.Marker): boolean {
    const icon = marker.options.icon;
    if (!(icon instanceof L.DivIcon)) return false;
    const className = icon.options.className ?? "";
    return className.split(" ")[0] === "marker-text-label";
  }

  /**
   * Toggle projectile labels on/off without removing their icons.
   * When disabled, only the projectile icons remain visible (canvas renderer)
   * or the popups are closed (DOM/Leaflet renderer).
   */
  setProjectileLabelsVisible(visible: boolean): void {
    this._setProjectileLabels(visible);

    // DOM renderer: open/close popups on projectile markers.
    // (The canvas renderer reads the signal directly while drawing.)
    const group = this.layers.projectileMarkers;
    group.eachLayer((layer) => {
      if (!(layer instanceof L.Marker)) return;
      if (!layer.getPopup()) return;
      this.syncMarkerPopup(layer, visible);
    });
  }

  // ==================== Map styles ====================

  protected onMapLibreStyleChange(_url: string): void {}

  setMapStyle(index: number, persist = true): void {
    if (this._styleSwitchFn) {
      this._styleSwitchFn(index, persist);
    }
  }

  /**
   * Render a 128x128 MapLibre preview thumbnail off-screen.
   */
  private _renderStylePreview(
    styleUrl: string,
    center: [number, number],
    zoom: number,
    transformRequest: ((url: string, resourceType: string) => any) | undefined,
    fetchStyleFn: (url: string) => Promise<any>,
    callback: (dataUrl: string | null) => void,
  ): void {
    const div = document.createElement("div");
    div.style.cssText =
      "width:128px;height:128px;position:absolute;left:-9999px;top:-9999px;visibility:hidden";
    document.body.appendChild(div);

    fetchStyleFn(styleUrl)
      .then((style) => loadMaplibre().then((maplibregl) => ({ style, maplibregl })))
      .then(({ style, maplibregl }) => {
        const mapOpts: any = {
          container: div,
          style,
          center,
          zoom,
          interactive: false,
          attributionControl: false,
          canvasContextAttributes: { preserveDrawingBuffer: true },
        };
        if (transformRequest) {
          mapOpts.transformRequest = transformRequest;
        }
        const miniMap = new maplibregl.Map(mapOpts);

        const timeoutId = setTimeout(() => {
          if (div.parentNode) {
            try { miniMap.remove(); } catch { /* noop */ }
            document.body.removeChild(div);
          }
        }, 10_000);

        miniMap.once("idle", () => {
          clearTimeout(timeoutId);
          if (!div.parentNode) return;
          try {
            callback(miniMap.getCanvas().toDataURL());
          } catch {
            callback(null);
          }
          miniMap.remove();
          document.body.removeChild(div);
        });
      })
      .catch(() => {
        callback(null);
        if (div.parentNode) document.body.removeChild(div);
      });
  }

  // ==================== Overlay control ====================

  private addOverlayControl(): void {
    // Layer visibility is now controlled by the TopBar UI component
    // via setLayerVisible(). Create MapLibre toggle layers if needed
    // so setLayerVisible("mapIcons"/"buildings3D") works.
    if (this.maplibreLayer) {
      this.mapIconsLayer = this.createMapLibreToggleLayer((vis) =>
        this.setMapLibreIconVisibility(vis),
      );
      this.buildings3DLayer = this.createMapLibreToggleLayer((vis) =>
        this.setBuildings3DVisibility(vis),
      );
      this.mapIconsLayer.addTo(this.map);
      this.buildings3DLayer.addTo(this.map);
    }
  }

  private createMapLibreToggleLayer(
    toggleFn: (vis: "visible" | "none") => void,
  ): L.LayerGroup {
    const layer = L.layerGroup([]);
    const origOnAdd = L.LayerGroup.prototype.onAdd;
    const origOnRemove = L.LayerGroup.prototype.onRemove;

    layer.onAdd = function (map: L.Map) {
      origOnAdd.call(this, map);
      toggleFn("visible");
      return this;
    };
    layer.onRemove = function (map: L.Map) {
      origOnRemove.call(this, map);
      toggleFn("none");
      return this;
    };

    return layer;
  }

  private setMapLibreIconVisibility(vis: "visible" | "none"): void {
    if (!this.maplibreLayer) return;
    const glMap = this.maplibreLayer.getMaplibreMap?.();
    if (!glMap?.getStyle()) return;
    for (const layer of glMap.getStyle().layers) {
      if (
        layer.type === "symbol" &&
        layer.layout &&
        layer.layout["icon-image"]
      ) {
        glMap.setLayoutProperty(layer.id, "visibility", vis);
      }
    }
  }

  private setBuildings3DVisibility(vis: "visible" | "none"): void {
    if (!this.maplibreLayer) return;
    const glMap = this.maplibreLayer.getMaplibreMap?.();
    if (!glMap?.getStyle()) return;
    for (const layer of glMap.getStyle().layers) {
      if (layer.type === "fill-extrusion" && !layer.id.includes("bridge")) {
        glMap.setLayoutProperty(layer.id, "visibility", vis);
      }
    }
  }

  // ==================== Events ====================

  on(event: RendererEvent, cb: (...args: any[]) => void): void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(cb);
  }

  off(event: RendererEvent, cb: (...args: any[]) => void): void {
    this.listeners.get(event)?.delete(cb);
  }

  protected fireEvent(event: RendererEvent, ...args: any[]): void {
    const set = this.listeners.get(event);
    if (set) {
      for (const cb of set) {
        cb(...args);
      }
    }
  }

  // ==================== Controls ====================

  getControls(): RendererControls {
    return {
      container: this.map?.getContainer(),
    };
  }
}
