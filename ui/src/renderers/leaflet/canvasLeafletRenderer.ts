import { briefingIcon } from "./briefingIcon";
import { createSignal, type Accessor, type Setter } from "solid-js";
import type { WorldConfig } from "../../data/types";
import type { ArmaCoord } from "../../utils/coordinates";
import { getGridLevelsForScale, gridCellAt, type GridCell } from "./gridUtils";
import type {
  MarkerHandle,
  LineHandle,
  LaserOverlay,
  BriefingMarkerHandle,
  BriefingMarkerDef,
  BriefingMarkerState,
  EntityMarkerOpts,
  EntityMarkerState,
  LineOpts,
  GridCamera,
  Map3DDiagnostics,
  Map3DOptions,
  RenderLayer,
} from "../renderer.types";
import type {
  Briefing3DRecord,
  Entity3DSnapshot,
  FireLine3DSnapshot,
  Laser3DSnapshot,
  Map3DControllerInterface,
  Projectile3DSnapshot,
} from "../map3d.types";
import { basePath } from "../../data/basePath";
import { LeafletRenderer } from "./leafletRenderer";
import { EntityCanvasLayer, type FireLine } from "./entityCanvasLayer";
import { CanvasIconCache } from "./canvasIcons";
import { Cesium3DController } from "../cesium/cesium3dController";
import {
  DEFAULT_AIR_FRICTION,
  DEFAULT_BULLET_SPEED_MPS,
  ballisticFlightTime,
} from "../../playback/ballistics";

// --------------- Handle wrapping ---------------

interface CanvasMarkerInternal {
  canvasEntityId: number;
}

function wrapHandle(id: number): MarkerHandle {
  return {
    _brand: undefined as any,
    _internal: { canvasEntityId: id } as CanvasMarkerInternal,
  } as unknown as MarkerHandle;
}

function unwrapHandle(handle: MarkerHandle): number {
  return ((handle as any)._internal as CanvasMarkerInternal).canvasEntityId;
}

function wrapLineHandle(index: number): LineHandle {
  return { _brand: undefined as any, _internal: index } as unknown as LineHandle;
}

const PROJECTILE_MARKER = Symbol("canvasProjectile");

function wrapProjectileHandle(id: number): BriefingMarkerHandle {
  return {
    _brand: undefined as any,
    _internal: { [PROJECTILE_MARKER]: true, canvasProjectileId: id } as any,
  } as unknown as BriefingMarkerHandle;
}

function isCanvasProjectile(handle: BriefingMarkerHandle): boolean {
  return !!(handle as any)?._internal?.[PROJECTILE_MARKER];
}

function unwrapProjectileHandle(handle: BriefingMarkerHandle): number {
  return (handle as any)._internal.canvasProjectileId;
}

// --------------- Canvas-backed Leaflet renderer ---------------

/**
 * Extends LeafletRenderer, replacing only entity marker rendering with a
 * canvas overlay. Fire lines and the coordinate grid are also drawn on canvas.
 * Everything else (map tiles, briefing markers, styles, events) is inherited unchanged.
 */
export class CanvasLeafletRenderer extends LeafletRenderer {
  readonly supportsAnimatedLines = true;
  protected override usesCanvasGrid = true;
  private canvasLayer!: EntityCanvasLayer;
  private iconCache = new CanvasIconCache();
  private pendingFireLines: FireLine[] = [];
  private activeLasers: readonly LaserOverlay[] = [];
  private nextProjectileId = 1;
  private nextBriefing3DId = 1;
  private briefing3DRecords = new Map<BriefingMarkerHandle, Briefing3DRecord>();
  private map3d: Map3DControllerInterface | null = null;
  private selectedGrid3D: GridCell | null = null;
  private measurementPoints3D: readonly ArmaCoord[] = [];
  private missionStructures3D: readonly import("../../data/types").MissionStructureDef[] = [];
  private terrainHideZones3D: readonly import("../../data/types").TerrainHideZoneDef[] = [];
  private options3D: Map3DOptions = {
    terrain: true,
    terrainExaggeration: 1,
    buildings: true,
    sky: true,
    altitude: true,
    firelines: true,
    engine: "cesium",
    unitModels: true,
    buildingModels: true,
    vegetationModels: true,
    labels: true,
    terrainWireframe: false,
    terrainOnlyPicking: false,
    modelYard: false,
  };

  private readonly _supports3D: Accessor<boolean>;
  private readonly _setSupports3D: Setter<boolean>;
  private readonly _is3DMode: Accessor<boolean>;
  private readonly _setIs3DMode: Setter<boolean>;
  private readonly _bearing3D: Accessor<number>;
  private readonly _setBearing3D: Setter<number>;
  private readonly _diagnostics3D: Accessor<Map3DDiagnostics | null>;
  private readonly _setDiagnostics3D: Setter<Map3DDiagnostics | null>;

  constructor() {
    super();
    const [s3d, setS3d] = createSignal(false);
    this._supports3D = s3d;
    this._setSupports3D = setS3d;

    const [m3d, setM3d] = createSignal(false);
    this._is3DMode = m3d;
    this._setIs3DMode = setM3d;

    const [b3d, setB3d] = createSignal(0);
    this._bearing3D = b3d;
    this._setBearing3D = setB3d;

    const [d3d, setD3d] = createSignal<Map3DDiagnostics | null>(null);
    this._diagnostics3D = d3d;
    this._setDiagnostics3D = setD3d;
  }

  supports3D = (): boolean => this._supports3D();
  is3DMode = (): boolean => this._is3DMode();
  get3DBearing = (): number => this._bearing3D();
  get3DDiagnostics = (): Map3DDiagnostics | null => this._diagnostics3D();

  override init(container: HTMLElement, world: WorldConfig): void {
    super.init(container, world);
    this._setSupports3D(Boolean(world.maplibre));
    if (world.maplibre && typeof window !== "undefined" && typeof WebGLRenderingContext !== "undefined") {
      // Warm-import CesiumJS during idle time after 2D loads so clicking 3D is near-instant.
      window.setTimeout(() => {
        if (this.map) {
          void import("../cesium/cesiumLoader").then((m) => m.loadCesium()).catch(() => {});
        }
      }, 1200);
    }

    this.canvasLayer = new EntityCanvasLayer(this.map, {
      armaToLatLng: (c) => this.armaToLatLng(c),
      iconCache: this.iconCache,
      getZoom: () => this.map.getZoom(),
      isMapLibreMode: this.useMapLibreMode,
      nameDisplayMode: () => this.nameDisplayMode(),
      layerVisible: () => this.layerVisibility().entities ?? true,
      projectileLayerVisible: () => this.layerVisibility().projectileMarkers ?? true,
      projectileLabelsVisible: () => this.projectileLabelsVisible(),
      worldSize: world.worldSize,
      latLngToArma: (ll) => this.latLngToArma(ll),
    });
    this.canvasLayer.setGridVisible(this.layerVisibility().grid);
    if (this.activeLasers.length > 0) {
      this.canvasLayer.setLasers(this.activeLasers);
    }

    void this.iconCache.preloadAll().then(() => {
      console.log("[CanvasRenderer] Icon cache loaded");
    });

    console.log(
      "[CanvasRenderer] init: canvas entity layer active, mode=%s",
      this.useMapLibreMode ? "maplibre" : "legacy",
    );
  }

  override createEntityMarker(
    id: number,
    opts: EntityMarkerOpts,
  ): MarkerHandle {
    this.canvasLayer.addEntity(id, opts);
    return wrapHandle(id);
  }

  override updateEntityMarker(
    handle: MarkerHandle,
    state: EntityMarkerState,
  ): void {
    this.canvasLayer.updateEntity(unwrapHandle(handle), state);
  }

  override removeEntityMarker(handle: MarkerHandle): void {
    this.canvasLayer.removeEntity(unwrapHandle(handle));
  }

  override setSmoothingEnabled(enabled: boolean, frameIntervalSec?: number): void {
    // Guard: SolidJS effects may fire before init()
    this.canvasLayer?.setSmoothingEnabled(enabled, frameIntervalSec);
  }

  override dispose(): void {
    this.map3d?.dispose();
    this.map3d = null;
    this._setIs3DMode?.(false);
    this._setDiagnostics3D?.(null);
    this.briefing3DRecords?.clear();
    this.activeLasers = [];
    this.canvasLayer?.dispose();
    super.dispose();
  }

  private mount3DController(
    styleUrl: string,
    center: ArmaCoord,
    zoom: number,
    restoreCam?: GridCamera,
  ): Map3DControllerInterface | null {
    if (!this.map || !this.world) return null;
    const absBase = new URL(basePath, window.location.origin).href;
    const isAbs = (u: string) => /^(\w+:)?\/\/|^data:/.test(u);
    const makeAbs = (u: string) =>
      isAbs(u) ? u : absBase + u.replace(/^\//, "");
    const transformRequest =
      this.maplibreTransformRequest ?? ((url: string) => ({ url: makeAbs(url) }));
    const fetchStyle =
      this.maplibreFetchStyle ??
      (async (url: string) => {
        const resp = await fetch(url);
        const style = (await resp.json()) as Record<string, unknown>;
        if (typeof style.sprite === "string") {
          style.sprite = makeAbs(style.sprite);
        }
        if (typeof style.glyphs === "string") {
          style.glyphs = makeAbs(style.glyphs);
        }
        return style;
      });

    const callbacks = {
      getEntities: (): Entity3DSnapshot[] => this.canvasLayer?.get3DEntities() ?? [],
      getProjectiles: (): Projectile3DSnapshot[] => this.canvasLayer?.get3DProjectiles() ?? [],
      getFireLines: (): FireLine3DSnapshot[] => this.canvasLayer?.get3DFireLines() ?? [],
      getLasers: (): Laser3DSnapshot[] => this.canvasLayer?.get3DLasers() ?? [],
      getBriefingMarkers: () => Array.from(this.briefing3DRecords.values()),
      getNameDisplayMode: () => this.nameDisplayMode(),
      getMarkerDisplayMode: () => this.markerDisplayMode(),
      getProjectileLabelsVisible: () => this.projectileLabelsVisible(),
      getLayerVisibility: () => this.layerVisibility(),
      isPlaying: () => this.canvasLayer?.isSmoothing() ?? false,
      hasActiveMotion: () => this.canvasLayer?.hasActiveMotion() ?? false,
      fetchStyle,
      transformRequest,
      onInitFailure: () => {
        this.map3d?.dispose();
        this.map3d = null;
        this.canvasLayer?.setHiddenIn3D?.(false);
        this._setIs3DMode(false);
        this._setBearing3D(0);
        this._setDiagnostics3D(null);
        this.scaleControl?.addTo(this.map);
      },
      onBearingChange: (b: number) => this._setBearing3D(b),
      onDragStart: () => this.fireEvent("dragstart"),
      onZoom: () => this.fireEvent("zoom"),
      onClick: (armaPos: ArmaCoord) => this.fireEvent("click", armaPos),
      onContextMenu: (armaPos: ArmaCoord, clientX: number, clientY: number) => {
        if (!this.layerVisibility().grid || this.map.getContainer().classList.contains("ocap-measuring")) {
          return;
        }
        const pixelsPerMeter = this.map3d?.getPixelsPerMeter() ?? 1;
        const { major, minor } = getGridLevelsForScale(pixelsPerMeter);
        const cell = gridCellAt(armaPos[0], armaPos[1], minor ?? major, this.world.worldSize);
        if (cell) this.fireEvent("gridcontext", cell, clientX, clientY);
      },
      onDiagnosticsChange: (diag: Map3DDiagnostics) => this._setDiagnostics3D(diag),
    };

    const ctrl = new Cesium3DController(
      this.map.getContainer(),
      this.world,
      this.iconCache,
      styleUrl,
      center,
      zoom,
      this.options3D,
      callbacks,
    );
    this.map3d = ctrl;

    if (restoreCam) {
      ctrl.restoreCamera(restoreCam);
    }
    if (this.selectedGrid3D) {
      ctrl.setSelectedGrid(this.selectedGrid3D, false);
    }
    if (this.measurementPoints3D.length > 0) {
      ctrl.setMeasurementPath(this.measurementPoints3D);
    }
    if (this.missionStructures3D.length > 0) {
      ctrl.setMissionStructures?.(this.missionStructures3D);
    }
    if (this.terrainHideZones3D.length > 0) {
      ctrl.setTerrainHideZones?.(this.terrainHideZones3D);
    }
    this._setDiagnostics3D(ctrl.getDiagnostics?.() ?? null);
    return ctrl;
  }

  set3DMode(enabled: boolean): void {
    if (!this.useMapLibreMode || !this.map || !this.world) return;
    if (enabled === this._is3DMode()) return;

    if (enabled) {
      const center = super.getCenter();
      const zoom = super.getZoom();
      const activeIdx = this.activeStyleIndex();
      const rawBase = this.world.tileBaseUrl ?? "";
      const tileBase = rawBase.startsWith("http")
        ? rawBase
        : new URL(rawBase, window.location.origin).href;
      const styleUrl =
        this.maplibreStyleUrls[activeIdx] ?? `${tileBase}/styles/topo.json`;

      const currentBuildings = this.layerVisibility().buildings3D !== false;
      this.options3D = { ...this.options3D, buildings: currentBuildings };

      this.mount3DController(styleUrl, center, zoom);
      this.canvasLayer?.setHiddenIn3D?.(true);
      this.scaleControl?.remove();
      this._setBearing3D(0);
      this._setIs3DMode(true);
    } else {
      const center = this.map3d?.getCenter();
      const zoom = this.map3d ? Math.round(this.map3d.getZoom()) : undefined;
      this.map3d?.dispose();
      this.map3d = null;
      this.canvasLayer?.setHiddenIn3D?.(false);
      this._setIs3DMode(false);
      this._setBearing3D(0);
      this._setDiagnostics3D(null);
      if (center) {
        super.setView(center, zoom, false);
      }
      this.scaleControl?.addTo(this.map);
    }
  }

  reset3DCamera(): void {
    this.map3d?.resetCamera();
  }

  adjust3DPitch(deltaDeg: number): void {
    this.map3d?.adjustPitch(deltaDeg);
  }

  set3DOptions(opts: Partial<Map3DOptions>): void {
    this.options3D = { ...this.options3D, ...opts, engine: "cesium" };
    this.map3d?.setOptions(this.options3D);
    if (this.map3d) {
      this._setDiagnostics3D(this.map3d.getDiagnostics?.() ?? null);
    }
  }

  override getZoom(): number {
    if (this.map3d) return this.map3d.getZoom();
    return super.getZoom();
  }

  override getCenter(): ArmaCoord {
    if (this.map3d) return this.map3d.getCenter();
    return super.getCenter();
  }

  override setView(armaPos: ArmaCoord, zoom?: number, animate?: boolean): void {
    if (this.map3d) {
      this.map3d.setView(armaPos, zoom, animate);
      return;
    }
    super.setView(armaPos, zoom, animate);
  }

  override fitBounds(sw: ArmaCoord, ne: ArmaCoord): void {
    if (this.map3d) {
      this.map3d.fitBounds(sw, ne);
      return;
    }
    super.fitBounds(sw, ne);
  }

  getGridCamera(): GridCamera | undefined {
    return this.map3d?.gridCamera(this.activeStyleIndex());
  }

  restoreGridCamera(camera: GridCamera): void {
    if (camera.style !== this.activeStyleIndex() && camera.style < this.mapStyles().length) {
      this.setMapStyle(camera.style, false);
    }
    this.set3DMode(true);
    this.map3d?.restoreCamera(camera);
  }

  protected override onMapLibreStyleChange(url: string): void {
    this.map3d?.setStyleUrl(url);
  }

  override setSelectedGrid(cell: GridCell | null, fit = false): void {
    this.selectedGrid3D = cell;
    super.setSelectedGrid(cell, fit && !this.map3d);
    this.map3d?.setSelectedGrid(cell, fit);
  }

  override setMeasurementPath(points: readonly ArmaCoord[], drawing: boolean): void {
    this.measurementPoints3D = points;
    super.setMeasurementPath(points, drawing);
    this.map3d?.setMeasurementPath(points);
  }

  setMissionStructures3D(
    structures: readonly import("../../data/types").MissionStructureDef[],
  ): void {
    this.missionStructures3D = structures;
    this.map3d?.setMissionStructures?.(structures);
  }

  setTerrainHideZones3D(
    zones: readonly import("../../data/types").TerrainHideZoneDef[],
  ): void {
    this.terrainHideZones3D = zones;
    this.map3d?.setTerrainHideZones?.(zones);
  }

  setLasers(lasers: readonly LaserOverlay[]): void {
    if (this.activeLasers.length === 0 && lasers.length === 0) return;
    this.activeLasers = lasers;
    this.canvasLayer?.setLasers(lasers);
    this.map3d?.invalidateBriefing();
  }

  override setMarkerDisplayMode(mode: "all" | "noLabels" | "none"): void {
    super.setMarkerDisplayMode(mode);
    this.map3d?.invalidateBriefing();
  }

  override addLine(from: ArmaCoord, to: ArmaCoord, opts: LineOpts): LineHandle {
    const idx = this.pendingFireLines.length;
    const distanceMeters = opts.animated
      ? Math.hypot(to[0] - from[0], to[1] - from[1])
      : undefined;
    const speedMps = opts.speedMps ?? DEFAULT_BULLET_SPEED_MPS;
    const airFriction = opts.airFriction ?? DEFAULT_AIR_FRICTION;
    this.pendingFireLines.push({
      fromX: from[0], fromY: from[1], fromZ: from[2] ?? 0,
      toX: to[0], toY: to[1], toZ: to[2] ?? 0,
      color: opts.color, weight: opts.weight, opacity: opts.opacity,
      cachedFromPx: 0, cachedFromPy: 0,
      cachedToPx: 0, cachedToPy: 0,
      animated: opts.animated,
      speedMps: opts.animated ? speedMps : undefined,
      airFriction: opts.animated ? airFriction : undefined,
      launchOffsetSec: opts.launchOffsetSec,
      captureDelaySec: opts.captureDelaySec,
      distanceMeters,
      flightTimeSec:
        distanceMeters !== undefined
          ? ballisticFlightTime(distanceMeters, speedMps, airFriction)
          : undefined,
      elapsedSec: opts.initialElapsedSec ?? 0,
    });
    // Push to canvas layer immediately — useRenderBridge calls removeLine
    // for all old handles first, then addLine for new ones.
    this.canvasLayer?.setFireLines(this.pendingFireLines);
    return wrapLineHandle(idx);
  }

  override removeLine(_handle: LineHandle): void {
    // useRenderBridge removes all old handles then adds new ones.
    // Clear on first removeLine call; subsequent calls are no-ops.
    if (this.pendingFireLines.length > 0) {
      this.pendingFireLines = [];
      this.canvasLayer?.clearFireLines();
    }
  }

  override createBriefingMarker(def: BriefingMarkerDef): BriefingMarkerHandle {
    if (def.layer === "projectileMarkers" && def.shape === "ICON") {
      const { iconUrl, iconSize } = briefingIcon(def);
      const id = this.nextProjectileId++;
      this.canvasLayer.addProjectile(id, { iconUrl, iconSize, text: def.text });
      return wrapProjectileHandle(id);
    }
    const handle = super.createBriefingMarker(def);
    this.briefing3DRecords?.set(handle, {
      id: this.nextBriefing3DId++,
      def,
      state: null,
    });
    return handle;
  }

  override updateBriefingMarker(
    handle: BriefingMarkerHandle,
    state: BriefingMarkerState,
  ): void {
    if (isCanvasProjectile(handle)) {
      const id = unwrapProjectileHandle(handle);
      this.canvasLayer.updateProjectile(id, {
        position: state.position,
        direction: state.direction,
        alpha: state.alpha,
      });
      return;
    }
    super.updateBriefingMarker(handle, state);
    const rec = this.briefing3DRecords?.get(handle);
    if (rec) {
      rec.state = state;
      this.map3d?.invalidateBriefing();
    }
  }

  override removeBriefingMarker(handle: BriefingMarkerHandle): void {
    if (isCanvasProjectile(handle)) {
      const id = unwrapProjectileHandle(handle);
      this.canvasLayer.removeProjectile(id);
      return;
    }
    this.briefing3DRecords?.delete(handle);
    this.map3d?.invalidateBriefing();
    super.removeBriefingMarker(handle);
  }

  override setLayerVisible(layer: RenderLayer, visible: boolean): void {
    if (layer === "grid") {
      this.canvasLayer?.setGridVisible(visible);
    }
    if (layer === "buildings3D") {
      this.options3D = { ...this.options3D, buildings: visible };
    }
    // Both renderers use the same edge labels.
    super.setLayerVisible(layer, visible);
    this.map3d?.syncLayerVisibility();
  }
}
