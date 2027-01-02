import L from "leaflet";
import type { CesiumWidget, PerspectiveFrustum } from "cesium";
import type { ArmaCoord } from "../../utils/coordinates";
import type { MissionStructureDef, TerrainHideZoneDef, WorldConfig } from "../../data/types";
import type { GridCamera, Map3DDiagnostics, Map3DOptions } from "../renderer.types";
import type {
  Map3DControllerCallbacks,
  Map3DControllerInterface,
} from "../map3d.types";
import type { GridCell } from "../leaflet/gridUtils";
import type { CanvasIconCache } from "../leaflet/canvasIcons";
import { loadCesium, type CesiumModule } from "./cesiumLoader";
import { LocalWorldFrame } from "./coordinates";
import { PMTilesImagerySource, resolveImageryConfig } from "./imagery";
import {
  CesiumTerrainManager,
  loadTerrainDemForProfile,
} from "./terrain";
import { LocalOrbitCamera } from "./camera";
import { pickEntityAtPixel, pickTerrainAtPixel } from "./picking";
import { buildModelYardEntities, CesiumUnitManager } from "./units";
import { CesiumBuildingManager, type BuildingRenderMode } from "./structures";
import { CesiumVegetationManager } from "./vegetation";
import { CesiumOverlayManager } from "./overlays";
import { destroySurfaceMaterials } from "./surfaceAppearance";

/**
 * Interactive CesiumJS 3D view controller.
 *
 * Uses a globe-free `CesiumWidget` with a single fixed flat-world ENU frame,
 * explicit rendering when paused/idle, chunked quadtree terrain with PMTiles
 * satellite imagery, pooled faction-tinted GLB unit silhouettes, procedural
 * roofed buildings, and full OCAP tactical overlays and ruler picking.
 */
export class Cesium3DController implements Map3DControllerInterface {
  private readonly wrapper: HTMLDivElement;
  private readonly widgetDiv: HTMLDivElement;
  private readonly creditDiv: HTMLDivElement;
  private readonly world: WorldConfig;
  private readonly iconCache: CanvasIconCache;
  private readonly callbacks: Map3DControllerCallbacks;

  private options: Map3DOptions;
  private activeStyleUrl: string;
  private selectedGrid: GridCell | null = null;
  private measurementPoints: readonly ArmaCoord[] = [];
  private missionStructures: readonly MissionStructureDef[] = [];
  private terrainHideZones: readonly TerrainHideZoneDef[] = [];
  private pendingCamera?: GridCamera;
  private pendingFitBounds?: [ArmaCoord, ArmaCoord];

  private Cesium: CesiumModule | null = null;
  private widget: CesiumWidget | null = null;
  private frame: LocalWorldFrame | null = null;
  private imagery: PMTilesImagerySource | null = null;
  private terrain: CesiumTerrainManager | null = null;
  private orbitCamera: LocalOrbitCamera | null = null;
  private units: CesiumUnitManager | null = null;
  private buildings: CesiumBuildingManager | null = null;
  private vegetation: CesiumVegetationManager | null = null;
  private overlays: CesiumOverlayManager | null = null;

  private resizeObserver: ResizeObserver | null = null;
  private syncTimerId: number | null = null;
  private syncRafId: number | null = null;
  private lastPlaybackChangeMs = 0;
  private cameraLodRafId: number | null = null;
  private cameraSyncTimerId: number | null = null;
  private assetDirtyRafId: number | null = null;
  private unitSyncRafId: number | null = null;
  private lastSceneHash = "";
  private lastRenderMs = 0;
  private smoothedFrameMs = 16.7;
  private lastDiagEmitMs = 0;
  private terrainLoadGen = 0;
  private initError: string | null = null;
  private readonly handlePageHide = () => {
    this.dispose();
  };
  private disposed = false;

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
    this.wrapper.className = "ocap-3d-wrapper ocap-cesium-wrapper";
    this.wrapper.style.cssText =
      "position:absolute;inset:0;z-index:640;background:#101b29;overflow:hidden;touch-action:none;";

    this.widgetDiv = document.createElement("div");
    this.widgetDiv.style.cssText = "position:absolute;inset:0;";
    this.wrapper.appendChild(this.widgetDiv);

    this.creditDiv = document.createElement("div");
    this.creditDiv.style.display = "none";
    this.wrapper.appendChild(this.creditDiv);

    L.DomEvent.disableClickPropagation(this.wrapper);
    L.DomEvent.disableScrollPropagation(this.wrapper);
    parentContainer.appendChild(this.wrapper);

    this.resizeObserver = new ResizeObserver(() => {
      if (this.disposed || !this.widget) return;
      this.widget.resize();
      this.orbitCamera?.applyToCesium();
      this.requestRender();
    });
    this.resizeObserver.observe(this.wrapper);
    window.addEventListener("pagehide", this.handlePageHide);

    void this.initCesium(initialCenter, initialLeafletZoom);
  }

  private async initCesium(
    initialCenter: ArmaCoord,
    initialLeafletZoom: number,
  ): Promise<void> {
    try {
      const Cesium = await loadCesium();
      if (this.disposed) return;
      this.Cesium = Cesium;

      const widget = new Cesium.CesiumWidget(this.widgetDiv, {
        scene3DOnly: true,
        globe: false,
        skyBox: false,
        skyAtmosphere: false,
        shadows: false,
        orderIndependentTranslucency: false,
        useBrowserRecommendedResolution: true,
        creditContainer: this.creditDiv,
        requestRenderMode: true,
        maximumRenderTimeChange: Number.POSITIVE_INFINITY,
        msaaSamples: 2,
        contextOptions: {
          webgl: {
            alpha: false,
            antialias: true,
            powerPreference: "high-performance",
          },
        },
      });
      widget.resolutionScale = 1.0;
      // Ensure Cesium's internal container and canvas fill the full viewport
      // without relying on external widgets.css stylesheets.
      const widgetEl = this.widgetDiv.querySelector(".cesium-widget") as HTMLElement | null;
      if (widgetEl) {
        widgetEl.style.cssText = "position:absolute;inset:0;width:100%;height:100%;overflow:hidden;";
      }
      widget.canvas.style.cssText = "display:block;width:100%;height:100%;touch-action:none;";
      widget.resize();
      widget.clock.shouldAnimate = false;
      this.widget = widget;
      const scene = widget.scene;
      scene.requestRenderMode = true;
      scene.maximumRenderTimeChange = Number.POSITIVE_INFINITY;
      scene.screenSpaceCameraController.enableInputs = false;
      scene.fog.enabled = false;
      scene.highDynamicRange = false;

      // Measure real interactive/playback frame time via postRender (ignore idle pause gaps).
      scene.postRender.addEventListener(() => {
        const now = performance.now();
        if (this.lastRenderMs > 0) {
          const dt = now - this.lastRenderMs;
          if (dt > 0.5 && dt < 90) {
            this.smoothedFrameMs = this.smoothedFrameMs * 0.85 + dt * 0.15;
          }
        }
        this.lastRenderMs = now;
      });

      // Handle WebGL context loss cleanly.
      widget.canvas.addEventListener("webglcontextlost", (ev) => {
        ev.preventDefault();
        if (!this.disposed) {
          this.initError = "WebGL context lost in CesiumJS";
          this.callbacks.onInitFailure(this.initError);
        }
      });

      const frame = new LocalWorldFrame(Cesium, this.world.worldSize);
      this.frame = frame;

      // Fixed local directional sun light for consistent face shading comparisons.
      scene.light = new Cesium.DirectionalLight({
        direction: frame.localDirectionToFixed(-0.45, -0.35, -0.82),
        intensity: 1.65,
      });

      this.applySkyBackground();

      const imagery = new PMTilesImagerySource(360, 220);
      this.imagery = imagery;

      const terrain = new CesiumTerrainManager(
        Cesium,
        scene,
        frame,
        imagery,
        () => this.onAssetLoaded(),
      );
      this.terrain = terrain;

      const orbitCamera = new LocalOrbitCamera(
        Cesium,
        scene.camera,
        frame,
        widget.canvas,
        initialCenter,
        initialLeafletZoom,
        {
          sampleGroundZ: (x, y) => terrain.sampleRenderedHeight(x, y),
          getViewportSize: () => ({
            width: Math.max(1, this.wrapper.clientWidth),
            height: Math.max(1, this.wrapper.clientHeight),
          }),
          onChanged: () => this.onCameraMoved(),
          onBearingChange: (b) => this.callbacks.onBearingChange(b),
          onDragStart: () => this.callbacks.onDragStart(),
          onZoom: () => this.callbacks.onZoom(),
          onClick: (clientX, clientY, detail) => this.handleClick(clientX, clientY, detail),
          onContextMenu: (clientX, clientY) => this.handleContextMenu(clientX, clientY),
        },
      );
      this.orbitCamera = orbitCamera;

      this.units = new CesiumUnitManager(
        Cesium,
        scene,
        frame,
        terrain,
        this.iconCache,
        () => this.onSceneMutated(),
      );
      this.buildings = new CesiumBuildingManager(
        Cesium,
        scene,
        frame,
        terrain,
        () => this.onAssetLoaded(),
      );
      this.vegetation = new CesiumVegetationManager(
        Cesium,
        scene,
        frame,
        terrain,
        () => this.onAssetLoaded(),
      );
      this.overlays = new CesiumOverlayManager(
        Cesium,
        scene,
        frame,
        terrain,
        this.iconCache,
      );

      // Load imagery and terrain DEM first so terrain renders immediately; stream buildings in background.
      const quality = this.resolvedRequestedQuality();
      const imageryCfg = resolveImageryConfig(
        this.world.tileBaseUrl,
        this.activeStyleUrl,
        quality,
        this.world.terrainQualities,
        this.world.terrainTileSizes,
      );

      const [, demResult] = await Promise.all([
        imagery.setConfig(imageryCfg),
        loadTerrainDemForProfile(this.world, quality, this.options.terrain),
      ]);
      if (this.disposed) return;

      terrain.setTerrainData(
        demResult.grid,
        demResult.info,
        this.options.terrain ? this.options.terrainExaggeration : 1,
        quality,
      );
      terrain.setWireframe(Boolean(this.options.terrainWireframe));
      const texturesOn = this.options.textures3D !== false;
      this.units.setTexturesEnabled(texturesOn);
      this.buildings.setTexturesEnabled(texturesOn);
      this.buildings.setMode(this.resolvedBuildingMode());
      if (this.missionStructures.length > 0) {
        this.buildings.setMissionStructures(this.missionStructures);
      }
      if (this.terrainHideZones.length > 0) {
        this.buildings.setTerrainHideZones(this.terrainHideZones);
      }
      void this.buildings.loadForWorld(this.world);
      this.vegetation.setTexturesEnabled(texturesOn);
      this.vegetation.setEnabled(this.options.vegetationModels !== false);
      if (this.terrainHideZones.length > 0) {
        this.vegetation.setTerrainHideZones(this.terrainHideZones);
      }
      void this.vegetation.loadForWorld(this.world);

      if (this.pendingCamera) {
        orbitCamera.restoreCamera(this.pendingCamera);
        this.pendingCamera = undefined;
      } else if (this.options.modelYard) {
        const originX = this.world.worldSize >= 4000 ? 1785 : this.world.worldSize * 0.45;
        const originY = this.world.worldSize >= 4000 ? 5560 : this.world.worldSize * 0.5;
        orbitCamera.restoreCamera({
          x: originX,
          y: originY,
          zoom: 17.5,
          bearing: 85,
          pitch: 56,
          style: 0,
        });
      } else if (this.pendingFitBounds) {
        orbitCamera.fitBounds(this.pendingFitBounds[0], this.pendingFitBounds[1]);
        this.pendingFitBounds = undefined;
      } else {
        orbitCamera.applyToCesium();
      }

      this.syncFrame(true);
      this.startSyncWatcher();
    } catch (err) {
      if (this.disposed) return;
      const reason = err instanceof Error ? err.message : String(err);
      this.initError = `CesiumJS init failed: ${reason}`;
      console.error("[Cesium3DController]", err);
      this.callbacks.onInitFailure(this.initError);
    }
  }

  private resolvedRequestedQuality(): "low" | "high" {
    return this.options.terrainQuality === "low" ? "low" : "high";
  }

  private resolvedBuildingMode(): BuildingRenderMode {
    const vis = this.callbacks.getLayerVisibility();
    const buildingsOn = this.options.buildings && vis.buildings3D !== false;
    if (!buildingsOn) return "none";
    return this.options.buildingModels ? "roofed" : "extrusion";
  }

  private applySkyBackground(): void {
    if (!this.Cesium || !this.widget) return;
    const isDark = this.activeStyleUrl.toLowerCase().includes("topo-dark");
    const hex = !this.options.sky
      ? "#0d131a"
      : isDark
        ? "#101a28"
        : "#6889ab";
    this.widget.scene.backgroundColor = this.Cesium.Color.fromCssColorString(hex);
  }

  private handleClick(clientX: number, clientY: number, detail: number): void {
    if (this.disposed || !this.Cesium || !this.widget || !this.frame || !this.terrain) return;
    if (detail > 1 && this.wrapper.parentElement?.classList.contains("ocap-measuring")) return;

    const rect = this.widget.canvas.getBoundingClientRect();
    const px = clientX - rect.left;
    const py = clientY - rect.top;

    // Terrain-only picking ignores roofs/units/labels, required for ruler & map clicks.
    const isMeasuring = Boolean(this.wrapper.parentElement?.classList.contains("ocap-measuring"));
    const terrainOnly = isMeasuring || Boolean(this.options.terrainOnlyPicking);

    if (!terrainOnly) {
      const ray = this.widget.scene.camera.getPickRay(new this.Cesium.Cartesian2(px, py));
      const rayHitId = ray
        ? this.units?.pickAtRay(
            this.frame.fixedToArma(ray.origin),
            this.frame.fixedDirectionToLocal(ray.direction),
          )
        : null;
      const entityId =
        rayHitId ?? pickEntityAtPixel(this.Cesium, this.widget.scene, px, py, false)?.entityId ?? null;
      if (entityId !== null) {
        const entities = this.activeEntities();
        const found = entities.find((e) => e.id === entityId);
        if (found) {
          this.callbacks.onClick([found.x, found.y]);
          return;
        }
      }
    }

    const hit = pickTerrainAtPixel(
      this.Cesium,
      this.widget.scene,
      this.frame,
      this.terrain,
      px,
      py,
    );
    if (hit) {
      this.callbacks.onClick(hit.arma);
    }
  }

  private handleContextMenu(clientX: number, clientY: number): void {
    if (this.disposed || !this.Cesium || !this.widget || !this.frame || !this.terrain) return;
    const rect = this.widget.canvas.getBoundingClientRect();
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    const hit = pickTerrainAtPixel(
      this.Cesium,
      this.widget.scene,
      this.frame,
      this.terrain,
      px,
      py,
    );
    if (hit) {
      this.callbacks.onContextMenu(hit.arma, clientX, clientY);
    }
  }

  private activeEntities() {
    const live = this.callbacks.getEntities();
    if (!this.options.modelYard) return live;
    return [...live, ...buildModelYardEntities(this.world.worldSize)];
  }

  /**
   * Sync OCAP playback snapshots at full display refresh (rAF) while playback is
   * actively running or changing, and automatically drop to a low-cost 100 ms
   * idle check when paused so GPU usage stays at zero redraws!
   */
  private startSyncWatcher(): void {
    const check = () => {
      if (this.disposed) return;
      this.syncTimerId = null;
      this.syncRafId = null;
      const now = performance.now();
      const playing = this.callbacks.isPlaying?.() ?? false;
      const activeMotion = playing && (this.callbacks.hasActiveMotion?.() ?? false);
      const animating = playing && Boolean(this.options.unitModels && this.units?.hasActiveAnimations());
      if (activeMotion || animating) {
        this.lastSceneHash = "";
        this.lastPlaybackChangeMs = now;
        this.syncFrame(false);
      } else {
        const hash = this.computeSnapshotHash();
        if (hash !== this.lastSceneHash) {
          this.lastSceneHash = hash;
          this.lastPlaybackChangeMs = now;
          this.syncFrame(false);
        }
      }
      this.emitDiagnosticsIfDue();
      if (playing || now - this.lastPlaybackChangeMs < 450) {
        this.syncRafId = requestAnimationFrame(check);
      } else {
        this.syncTimerId = window.setTimeout(check, 100);
      }
    };
    this.syncTimerId = window.setTimeout(check, 100);
  }

  private computeSnapshotHash(): string {
    const ents = this.activeEntities();
    const fls = this.callbacks.getFireLines();
    const projs = this.callbacks.getProjectiles();
    const lasers = this.callbacks.getLasers();
    const brs = this.callbacks.getBriefingMarkers();
    let acc = `${ents.length}|${fls.length}|${projs.length}|${lasers.length}|${brs.length}|${this.callbacks.getNameDisplayMode()}|${this.callbacks.getMarkerDisplayMode()}|${this.options.modelYard ? 1 : 0}`;
    // Check every entity with centimetre precision so seeks, slow movement, and
    // unsampled entities are never missed when falling back to hash detection.
    for (let i = 0; i < ents.length; i++) {
      const e = ents[i];
      acc += `;${e.id}:${Math.round(e.x * 100)}:${Math.round(e.y * 100)}:${Math.round(e.z * 100)}:${Math.round(e.direction * 10)}:${e.alive}:${e.hitActive ? 1 : 0}:${e.stance ?? ""}:${e.weaponKind ?? ""}:${e.firedSeq ?? 0}:${e.grenadeSeq ?? 0}:${e.launcherSeq ?? 0}:${e.engineOn ? 1 : 0}:${Math.round((e.turretAzimuth ?? 0) * 10)}:${Math.round((e.turretElevation ?? 0) * 10)}`;
    }
    for (let i = 0; i < projs.length; i++) {
      const p = projs[i];
      acc += `|pr:${Math.round(p.x * 100)}:${Math.round(p.y * 100)}:${Math.round(p.z * 100)}:${Math.round(p.opacity * 100)}`;
    }
    if (fls.length > 0) {
      const fl = fls[0];
      acc += `|fl:${Math.round((fl.elapsedSec ?? 0) * 20)}`;
    }
    for (let i = 0; i < lasers.length; i++) {
      const l = lasers[i];
      acc += `|ls:${l.id}:${l.code ?? 0}:${Math.round(l.sourcePos[0])},${Math.round(l.sourcePos[1])},${Math.round(l.targetPos[0])},${Math.round(l.targetPos[1])}:${l.label}`;
    }
    return acc;
  }

  private onCameraMoved(): void {
    if (this.disposed) return;
    // Render camera motion immediately and coalesce LOD/visibility decisions to one rAF per frame.
    this.requestRender();
    if (this.cameraLodRafId === null) {
      this.cameraLodRafId = requestAnimationFrame(() => {
        this.cameraLodRafId = null;
        if (!this.disposed) {
          this.syncFrame(true);
        }
      });
    }
    if (this.cameraSyncTimerId !== null) {
      clearTimeout(this.cameraSyncTimerId);
    }
    this.cameraSyncTimerId = window.setTimeout(() => {
      this.cameraSyncTimerId = null;
      if (!this.disposed) {
        this.syncFrame(true);
        this.emitDiagnosticsIfDue(true);
      }
    }, 120);
  }

  /**
   * Coalesced LOD + redraw callback for asynchronous terrain patch and building GLB
   * completions. Re-syncs overlays/units only when visible terrain leaves actually changed.
   */
  private onAssetLoaded(): void {
    if (this.disposed || this.assetDirtyRafId !== null) return;
    this.assetDirtyRafId = requestAnimationFrame(() => {
      this.assetDirtyRafId = null;
      if (this.disposed || !this.terrain || !this.orbitCamera) return;
      const prevRev = this.terrain.getVisibleRevision();
      const eye = this.orbitCamera.getEyeArma();
      const bRad = (this.orbitCamera.getBearing() * Math.PI) / 180;
      this.terrain.updateLOD(eye[0], eye[1], eye[2], Math.sin(bRad), Math.cos(bRad));
      if (this.terrain.getVisibleRevision() !== prevRev) {
        this.syncFrame(false);
      } else {
        this.requestRender();
      }
      this.emitDiagnosticsIfDue();
    });
  }

  private onSceneMutated(): void {
    if (this.disposed || this.unitSyncRafId !== null) return;
    this.unitSyncRafId = requestAnimationFrame(() => {
      this.unitSyncRafId = null;
      if (!this.disposed) this.syncFrame(false);
    });
  }

  private syncFrame(updateLod: boolean): void {
    if (
      this.disposed ||
      !this.widget ||
      !this.terrain ||
      !this.orbitCamera ||
      !this.units ||
      !this.overlays
    ) {
      return;
    }

    const eye = this.orbitCamera.getEyeArma();
    const target = this.orbitCamera.getCenter();
    const bRad = (this.orbitCamera.getBearing() * Math.PI) / 180;
    const fwdX = Math.sin(bRad);
    const fwdY = Math.cos(bRad);
    if (updateLod) {
      const camDist = this.orbitCamera.getDistance();
      this.terrain.updateLOD(eye[0], eye[1], eye[2], fwdX, fwdY);
      this.buildings?.updateCamera(
        target[0],
        target[1],
        false,
        eye[0],
        eye[1],
        fwdX,
        fwdY,
        camDist,
      );
      this.vegetation?.updateCamera(target[0], target[1], eye[0], eye[1], camDist);
    }

    const frustum = this.widget.scene.camera.frustum as PerspectiveFrustum;
    const fovy = typeof frustum?.fovy === "number" && frustum.fovy > 0 ? frustum.fovy : Math.PI / 3;
    const vis = this.callbacks.getLayerVisibility();

    const dropLines = this.units.sync(this.activeEntities(), {
      visible: vis.entities !== false,
      unitModelsEnabled: Boolean(this.options.unitModels),
      altitudeEnabled: this.options.altitude,
      labelsEnabled: this.options.labels !== false,
      occludeIcons: Boolean(this.options.occludeIcons),
      nameDisplayMode: this.callbacks.getNameDisplayMode(),
      cameraEyeArma: eye,
      cameraBearingDeg: this.orbitCamera.getBearing(),
      cameraFwd: [fwdX, fwdY],
      viewportHeight: Math.max(1, this.wrapper.clientHeight),
      fovy,
      isPlaying: Boolean(this.callbacks.isPlaying?.()),
    });

    const briefingMarkers = this.callbacks.getBriefingMarkers();
    this.buildings?.syncTrenches(briefingMarkers);

    this.overlays.sync({
      fireLines: this.callbacks.getFireLines(),
      dropLines,
      projectiles: this.callbacks.getProjectiles(),
      lasers: this.callbacks.getLasers(),
      briefingMarkers,
      selectedGrid: this.selectedGrid,
      measurementPoints: this.measurementPoints,
      layerVisibility: vis,
      markerDisplayMode: this.callbacks.getMarkerDisplayMode(),
      projectileLabelsVisible: this.callbacks.getProjectileLabelsVisible(),
      firelinesEnabled: this.options.firelines,
      altitudeEnabled: this.options.altitude,
      labelsEnabled: this.options.labels !== false,
      occludeIcons: Boolean(this.options.occludeIcons),
      cameraBearingDeg: this.orbitCamera.getBearing(),
      worldSize: this.world.worldSize,
    });

    this.requestRender();
  }

  private requestRender(): void {
    if (!this.disposed && this.widget) {
      this.widget.scene.requestRender();
    }
  }

  private emitDiagnosticsIfDue(force = false): void {
    if (!this.callbacks.onDiagnosticsChange) return;
    const now = performance.now();
    if (!force && now - this.lastDiagEmitMs < 400) return;
    this.lastDiagEmitMs = now;
    this.callbacks.onDiagnosticsChange(this.getDiagnostics());
  }

  getDiagnostics(): Map3DDiagnostics {
    const info = this.terrain?.getLoadInfo() ?? {
      profile: "flat" as const,
      demResolutionM: null,
    };
    const unitCounts = this.units?.getCounts() ?? {
      models: 0,
      billboards: 0,
      fallbacks: 0,
    };
    const preset =
      this.options.unitModels || this.options.buildingModels
        ? "cesium-models"
        : "cesium-base";
    const frameTimeMs = Math.round(this.smoothedFrameMs * 10) / 10;
    return {
      engine: "cesium",
      preset,
      mapProfile: info.profile,
      demResolutionM: info.demResolutionM,
      terrainPatches: this.terrain?.getActivePatchCount() ?? 0,
      unitModels: unitCounts.models,
      unitBillboards: unitCounts.billboards,
      unitFallbacks: unitCounts.fallbacks,
      buildingCount: this.buildings?.getCount() ?? 0,
      buildingCatalogModels: this.buildings?.getActiveCatalogCount() ?? 0,
      buildingMode: this.buildings?.getMode() ?? "none",
      frameTimeMs,
      fps: frameTimeMs > 0 ? Math.round(1000 / frameTimeMs) : 0,
      fallbackReason: this.initError ?? info.fallbackReason,
    };
  }

  // ==================== Style & Options ====================

  setStyleUrl(styleUrl: string): void {
    this.activeStyleUrl = styleUrl;
    this.applySkyBackground();
    const imageryCfg = resolveImageryConfig(
      this.world.tileBaseUrl,
      styleUrl,
      this.resolvedRequestedQuality(),
      this.world.terrainQualities,
      this.world.terrainTileSizes,
    );
    if (this.imagery) {
      void this.imagery.setConfig(imageryCfg).then(() => {
        if (!this.disposed) {
          this.terrain?.invalidateImagery();
          this.syncFrame(true);
        }
      });
    }
  }

  setOptions(partial: Partial<Map3DOptions>): void {
    const prev = this.options;
    this.options = { ...this.options, ...partial };

    if (prev.sky !== this.options.sky) {
      this.applySkyBackground();
    }
    if (prev.terrainWireframe !== this.options.terrainWireframe) {
      this.terrain?.setWireframe(Boolean(this.options.terrainWireframe));
    }

    const terrainChanged =
      prev.terrain !== this.options.terrain ||
      prev.terrainQuality !== this.options.terrainQuality;

    if (terrainChanged && this.terrain) {
      const loadGen = ++this.terrainLoadGen;
      const quality = this.resolvedRequestedQuality();
      const imageryCfg = resolveImageryConfig(
        this.world.tileBaseUrl,
        this.activeStyleUrl,
        quality,
        this.world.terrainQualities,
        this.world.terrainTileSizes,
      );
      void Promise.all([
        this.imagery ? this.imagery.setConfig(imageryCfg) : Promise.resolve(false),
        loadTerrainDemForProfile(this.world, quality, this.options.terrain),
      ]).then(([, demResult]) => {
        if (this.disposed || !this.terrain || loadGen !== this.terrainLoadGen) return;
        this.terrain.setTerrainData(
          demResult.grid,
          demResult.info,
          this.options.terrain ? this.options.terrainExaggeration : 1,
          quality,
        );
        this.buildings?.invalidateTerrain();
        this.vegetation?.invalidateTerrain();
        this.orbitCamera?.applyToCesium();
        this.syncFrame(true);
        this.emitDiagnosticsIfDue(true);
      });
    } else if (prev.terrainExaggeration !== this.options.terrainExaggeration && this.terrain) {
      this.terrain.setExaggeration(
        this.options.terrain ? this.options.terrainExaggeration : 1,
      );
      this.buildings?.invalidateTerrain();
      this.vegetation?.invalidateTerrain();
      this.orbitCamera?.applyToCesium();
    }

    this.buildings?.setMode(this.resolvedBuildingMode());
    const texturesOn = this.options.textures3D !== false;
    this.units?.setTexturesEnabled(texturesOn);
    this.buildings?.setTexturesEnabled(texturesOn);
    this.vegetation?.setTexturesEnabled(texturesOn);
    this.vegetation?.setEnabled(this.options.vegetationModels !== false);

    // Jump cleanly to the Air Base showcase when toggling Model Yard on.
    if (!prev.modelYard && this.options.modelYard && this.orbitCamera) {
      const originX = this.world.worldSize >= 4000 ? 1785 : this.world.worldSize * 0.45;
      const originY = this.world.worldSize >= 4000 ? 5560 : this.world.worldSize * 0.5;
      this.orbitCamera.restoreCamera({
        x: originX,
        y: originY,
        zoom: 17.5,
        bearing: 85,
        pitch: 56,
        style: 0,
      });
    }

    this.lastSceneHash = "";
    this.syncFrame(true);
    this.emitDiagnosticsIfDue(true);
  }

  syncLayerVisibility(): void {
    this.buildings?.setMode(this.resolvedBuildingMode());
    this.lastSceneHash = "";
    this.syncFrame(false);
    this.emitDiagnosticsIfDue(true);
  }

  invalidateBriefing(): void {
    this.lastSceneHash = "";
    this.syncFrame(false);
  }

  // ==================== Grid, Measurement, Camera ====================

  setSelectedGrid(cell: GridCell | null, fit = false): void {
    this.selectedGrid = cell;
    if (cell && fit) {
      this.fitBounds(
        [cell.x, cell.y],
        [
          Math.min(this.world.worldSize, cell.x + cell.size),
          Math.min(this.world.worldSize, cell.y + cell.size),
        ],
      );
    }
    this.syncFrame(false);
  }

  setMeasurementPath(points: readonly ArmaCoord[]): void {
    this.measurementPoints = points;
    this.syncFrame(false);
  }

  setMissionStructures(structures: readonly MissionStructureDef[]): void {
    this.missionStructures = structures;
    this.buildings?.setMissionStructures(structures);
  }

  setTerrainHideZones(zones: readonly TerrainHideZoneDef[]): void {
    this.terrainHideZones = zones;
    this.buildings?.setTerrainHideZones(zones);
    this.vegetation?.setTerrainHideZones(zones);
  }

  gridCamera(style: number): GridCamera | undefined {
    if (!this.orbitCamera) return this.pendingCamera;
    return this.orbitCamera.gridCamera(style);
  }

  restoreCamera(camera: GridCamera): void {
    if (!this.orbitCamera) {
      this.pendingCamera = camera;
      return;
    }
    this.pendingCamera = undefined;
    this.orbitCamera.restoreCamera(camera);
  }

  getCenter(): ArmaCoord {
    return this.orbitCamera?.getCenter() ?? [this.world.worldSize / 2, this.world.worldSize / 2];
  }

  getZoom(): number {
    return this.orbitCamera?.getZoom() ?? 12;
  }

  getPixelsPerMeter(): number {
    return this.orbitCamera?.getPixelsPerMeter() ?? 1;
  }

  getBearing(): number {
    return this.orbitCamera?.getBearing() ?? 0;
  }

  setView(armaPos: ArmaCoord, leafletZoom?: number): void {
    this.orbitCamera?.setView(armaPos, leafletZoom);
  }

  fitBounds(sw: ArmaCoord, ne: ArmaCoord): void {
    if (!this.orbitCamera) {
      this.pendingFitBounds = [sw, ne];
      return;
    }
    this.orbitCamera.fitBounds(sw, ne);
  }

  resetCamera(): void {
    this.orbitCamera?.resetCamera();
  }

  adjustPitch(deltaDeg: number): void {
    this.orbitCamera?.adjustPitch(deltaDeg);
  }

  dispose(): void {
    this.disposed = true;
    window.removeEventListener("pagehide", this.handlePageHide);
    if (this.syncTimerId !== null) {
      clearTimeout(this.syncTimerId);
      this.syncTimerId = null;
    }
    if (this.syncRafId !== null) {
      cancelAnimationFrame(this.syncRafId);
      this.syncRafId = null;
    }
    if (this.cameraLodRafId !== null) {
      cancelAnimationFrame(this.cameraLodRafId);
      this.cameraLodRafId = null;
    }
    if (this.cameraSyncTimerId !== null) {
      clearTimeout(this.cameraSyncTimerId);
      this.cameraSyncTimerId = null;
    }
    if (this.assetDirtyRafId !== null) {
      cancelAnimationFrame(this.assetDirtyRafId);
      this.assetDirtyRafId = null;
    }
    if (this.unitSyncRafId !== null) {
      cancelAnimationFrame(this.unitSyncRafId);
      this.unitSyncRafId = null;
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.orbitCamera?.dispose();
    this.orbitCamera = null;
    this.units?.dispose();
    this.units = null;
    this.buildings?.dispose();
    this.buildings = null;
    this.vegetation?.dispose();
    this.vegetation = null;
    this.overlays?.dispose();
    this.overlays = null;
    this.terrain?.dispose();
    this.terrain = null;
    this.imagery?.dispose();
    this.imagery = null;
    if (this.widget) {
      try {
        destroySurfaceMaterials(this.widget.scene);
      } catch {
        // Ignore teardown errors during context loss.
      }
      const canvas = this.widget.canvas;
      let loseCtx: WEBGL_lose_context | null = null;
      try {
        const gl =
          (canvas.getContext("webgl2") as WebGL2RenderingContext | null) ??
          (canvas.getContext("webgl") as WebGLRenderingContext | null);
        loseCtx = gl?.getExtension("WEBGL_lose_context") ?? null;
      } catch {
        // Ignore if context is already unavailable.
      }
      try {
        this.widget.destroy();
      } catch {
        // Ignore teardown errors during rapid switch.
      }
      try {
        loseCtx?.loseContext();
      } catch {
        // Ignore context-loss teardown errors.
      }
      this.widget = null;
    }
    L.DomEvent.off(this.wrapper);
    this.wrapper.remove();
  }
}
