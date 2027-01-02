import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Cesium from "cesium";
import type { MissionStructureDef, WorldConfig } from "../../../data/types";
import type { Map3DOptions } from "../../renderer.types";
import type {
  Entity3DSnapshot,
  FireLine3DSnapshot,
  Laser3DSnapshot,
  Map3DControllerCallbacks,
} from "../../map3d.types";
import type { CanvasIconCache } from "../../leaflet/canvasIcons";

type MockFn = ReturnType<typeof vi.fn<(...args: any[]) => any>>;

interface MockState {
  loadCesiumImpl: () => Promise<unknown>;
  widgetDestroyImpl: () => void;
  getExtensionImpl: () => { loseContext: () => void } | null;
  getContextImpl: (type: string) => unknown;
  includeWidgetEl: boolean;
  postRenderListeners: Array<() => void>;
  canvasListeners: Map<string, Array<(ev: Event) => void>>;
  scene: {
    requestRenderMode: boolean;
    maximumRenderTimeChange: number;
    screenSpaceCameraController: { enableInputs: boolean };
    fog: { enabled: boolean };
    highDynamicRange: boolean;
    light: unknown;
    backgroundColor: unknown;
    requestRender: MockFn;
    postRender: { addEventListener: MockFn };
    camera: {
      frustum: { fovy?: number } | undefined;
      getPickRay: MockFn;
    };
  };
  canvas: HTMLCanvasElement;
  widget: {
    resolutionScale: number;
    canvas: HTMLCanvasElement;
    clock: { shouldAnimate: boolean };
    scene: MockState["scene"];
    resize: MockFn;
    destroy: MockFn;
  } | null;
  imagerySetConfig: MockFn;
  imageryDispose: MockFn;
  loadTerrainDemImpl: (world: WorldConfig, quality: "low" | "high", enabled: boolean) => Promise<{
    grid: object;
    info: { profile: "flat" | "low" | "high"; demResolutionM: number | null; fallbackReason?: string };
  }>;
  terrain: {
    onAssetLoaded?: () => void;
    visibleRev: number;
    setTerrainData: MockFn;
    setWireframe: MockFn;
    setExaggeration: MockFn;
    invalidateImagery: MockFn;
    updateLOD: MockFn;
    sampleRenderedHeight: MockFn;
    getVisibleRevision: MockFn;
    getLoadInfo: MockFn;
    getActivePatchCount: MockFn;
    dispose: MockFn;
  };
  orbitCallbacks?: {
    sampleGroundZ: (x: number, y: number) => number;
    getViewportSize: () => { width: number; height: number };
    onChanged: () => void;
    onBearingChange: (b: number) => void;
    onDragStart: () => void;
    onZoom: () => void;
    onClick: (x: number, y: number, detail: number) => void;
    onContextMenu: (x: number, y: number) => void;
  };
  orbitCamera: {
    getEyeArma: MockFn;
    getCenter: MockFn;
    getBearing: MockFn;
    getDistance: MockFn;
    getZoom: MockFn;
    getPixelsPerMeter: MockFn;
    gridCamera: MockFn;
    restoreCamera: MockFn;
    setView: MockFn;
    fitBounds: MockFn;
    resetCamera: MockFn;
    adjustPitch: MockFn;
    applyToCesium: MockFn;
    dispose: MockFn;
  };
  units: {
    onSceneMutated?: () => void;
    setTexturesEnabled: MockFn;
    pickAtRay: MockFn;
    sync: MockFn;
    getCounts: MockFn;
    hasActiveAnimations: MockFn;
    dispose: MockFn;
  };
  buildings: {
    onAssetLoaded?: () => void;
    setTexturesEnabled: MockFn;
    setMode: MockFn;
    setMissionStructures: MockFn;
    setTerrainHideZones: MockFn;
    loadForWorld: MockFn;
    updateCamera: MockFn;
    syncTrenches: MockFn;
    invalidateTerrain: MockFn;
    getCount: MockFn;
    getActiveCatalogCount: MockFn;
    getMode: MockFn;
    dispose: MockFn;
  };
  vegetation: {
    onAssetLoaded?: () => void;
    setTexturesEnabled: MockFn;
    setEnabled: MockFn;
    setTerrainHideZones: MockFn;
    loadForWorld: MockFn;
    updateCamera: MockFn;
    invalidateTerrain: MockFn;
    dispose: MockFn;
  };
  overlays: {
    sync: MockFn;
    dispose: MockFn;
  };
  pickEntityAtPixel: MockFn;
  pickTerrainAtPixel: MockFn;
  destroySurfaceMaterials: MockFn;
  resolveImageryConfig: MockFn;
  buildModelYardEntities: MockFn;
  resizeCallback?: () => void;
  resizeDisconnect: MockFn;
  rafQueue: Map<number, FrameRequestCallback>;
  nextRafId: number;
}

const state = vi.hoisted(() => ({} as MockState));

function resetMockState(): void {
  state.postRenderListeners = [];
  state.canvasListeners = new Map();
  state.includeWidgetEl = true;
  state.widgetDestroyImpl = () => {};
  state.getExtensionImpl = () => ({ loseContext: vi.fn() });
  state.getContextImpl = (type: string) =>
    type === "webgl2"
      ? { getExtension: () => state.getExtensionImpl() }
      : null;
  state.rafQueue = new Map();
  state.nextRafId = 1;

  const canvas = document.createElement("canvas");
  canvas.getBoundingClientRect = () =>
    ({ left: 10, top: 20, width: 800, height: 600, right: 810, bottom: 620, x: 10, y: 20, toJSON: () => ({}) }) as DOMRect;
  canvas.getContext = vi.fn((type: string) => state.getContextImpl(type)) as unknown as HTMLCanvasElement["getContext"];
  const origAdd = canvas.addEventListener.bind(canvas);
  canvas.addEventListener = ((type: string, cb: EventListenerOrEventListenerObject) => {
    const list = state.canvasListeners.get(type) ?? [];
    if (typeof cb === "function") list.push(cb as (ev: Event) => void);
    state.canvasListeners.set(type, list);
    origAdd(type, cb);
  }) as typeof canvas.addEventListener;
  state.canvas = canvas;

  state.scene = {
    requestRenderMode: false,
    maximumRenderTimeChange: 0,
    screenSpaceCameraController: { enableInputs: true },
    fog: { enabled: true },
    highDynamicRange: true,
    light: null,
    backgroundColor: null,
    requestRender: vi.fn(),
    postRender: {
      addEventListener: vi.fn((cb: () => void) => {
        state.postRenderListeners.push(cb);
      }),
    },
    camera: {
      frustum: { fovy: Math.PI / 3 },
      getPickRay: vi.fn(() => ({ origin: new Cesium.Cartesian3(1, 2, 3), direction: new Cesium.Cartesian3(0, 0, -1) })),
    },
  };
  state.widget = null;

  state.imagerySetConfig = vi.fn(async () => true);
  state.imageryDispose = vi.fn();
  state.loadTerrainDemImpl = async () => ({
    grid: {},
    info: { profile: "high", demResolutionM: 8 },
  });

  state.terrain = {
    visibleRev: 1,
    setTerrainData: vi.fn(),
    setWireframe: vi.fn(),
    setExaggeration: vi.fn(),
    invalidateImagery: vi.fn(),
    updateLOD: vi.fn(),
    sampleRenderedHeight: vi.fn(() => 15),
    getVisibleRevision: vi.fn(() => state.terrain.visibleRev),
    getLoadInfo: vi.fn(() => ({ profile: "high" as const, demResolutionM: 8 })),
    getActivePatchCount: vi.fn(() => 12),
    dispose: vi.fn(),
  };

  state.orbitCallbacks = undefined;
  state.orbitCamera = {
    getEyeArma: vi.fn(() => [1000, 2000, 300] as [number, number, number]),
    getCenter: vi.fn(() => [1000, 2100] as [number, number]),
    getBearing: vi.fn(() => 30),
    getDistance: vi.fn(() => 500),
    getZoom: vi.fn(() => 15),
    getPixelsPerMeter: vi.fn(() => 2.5),
    gridCamera: vi.fn((style: number) => ({ x: 1000, y: 2100, zoom: 14, bearing: 30, pitch: 55, style })),
    restoreCamera: vi.fn(),
    setView: vi.fn(),
    fitBounds: vi.fn(),
    resetCamera: vi.fn(),
    adjustPitch: vi.fn(),
    applyToCesium: vi.fn(),
    dispose: vi.fn(),
  };

  state.units = {
    setTexturesEnabled: vi.fn(),
    pickAtRay: vi.fn(() => null),
    sync: vi.fn(() => []),
    getCounts: vi.fn(() => ({ models: 3, billboards: 4, fallbacks: 1 })),
    hasActiveAnimations: vi.fn(() => false),
    dispose: vi.fn(),
  };

  state.buildings = {
    setTexturesEnabled: vi.fn(),
    setMode: vi.fn(),
    setMissionStructures: vi.fn(),
    setTerrainHideZones: vi.fn(),
    loadForWorld: vi.fn(async () => {}),
    updateCamera: vi.fn(),
    syncTrenches: vi.fn(),
    invalidateTerrain: vi.fn(),
    getCount: vi.fn(() => 20),
    getActiveCatalogCount: vi.fn(() => 5),
    getMode: vi.fn(() => "roofed"),
    dispose: vi.fn(),
  };

  state.vegetation = {
    setTexturesEnabled: vi.fn(),
    setEnabled: vi.fn(),
    setTerrainHideZones: vi.fn(),
    loadForWorld: vi.fn(async () => {}),
    updateCamera: vi.fn(),
    invalidateTerrain: vi.fn(),
    dispose: vi.fn(),
  };

  state.overlays = {
    sync: vi.fn(),
    dispose: vi.fn(),
  };

  state.pickEntityAtPixel = vi.fn(() => null);
  state.pickTerrainAtPixel = vi.fn(() => ({ arma: [111, 222], elevation: 12 }));
  state.destroySurfaceMaterials = vi.fn();
  state.resolveImageryConfig = vi.fn(() => ({ mode: "satellite", rasterUrl: "test.pmtiles" }));
  state.buildModelYardEntities = vi.fn(() => [
    {
      id: 9001,
      name: "YardUnit",
      side: "WEST",
      iconType: "man",
      iconVariant: "blufor",
      iconSize: [16, 16],
      x: 1785,
      y: 5560,
      z: 10,
      direction: 0,
      alive: 1,
      isPlayer: false,
      isInVehicle: false,
      hitActive: false,
      opacity: 1,
    },
  ]);
  state.resizeCallback = undefined;
  state.resizeDisconnect = vi.fn();

  state.loadCesiumImpl = async () => ({
    ...Cesium,
    CesiumWidget: class {
      resolutionScale = 1;
      canvas = state.canvas;
      clock = { shouldAnimate: true };
      scene = state.scene;
      resize = vi.fn();
      destroy = vi.fn(() => state.widgetDestroyImpl());
      constructor(container: HTMLElement) {
        if (state.includeWidgetEl) {
          const inner = document.createElement("div");
          inner.className = "cesium-widget";
          container.appendChild(inner);
        }
        state.widget = this;
      }
    },
    DirectionalLight: class {
      constructor(public opts: unknown) {}
    },
  });
}

vi.mock("../cesiumLoader", () => ({
  loadCesium: () => state.loadCesiumImpl(),
}));
vi.mock("../imagery", () => ({
  PMTilesImagerySource: class {
    setConfig = (...args: unknown[]) => state.imagerySetConfig(...args);
    dispose = () => state.imageryDispose();
  },
  resolveImageryConfig: (...args: unknown[]) => state.resolveImageryConfig(...args),
}));
vi.mock("../terrain", () => ({
  CesiumTerrainManager: class {
    constructor(_c: unknown, _s: unknown, _f: unknown, _i: unknown, onAssetLoaded: () => void) {
      state.terrain.onAssetLoaded = onAssetLoaded;
    }
    setTerrainData = (...a: unknown[]) => state.terrain.setTerrainData(...a);
    setWireframe = (...a: unknown[]) => state.terrain.setWireframe(...a);
    setExaggeration = (...a: unknown[]) => state.terrain.setExaggeration(...a);
    invalidateImagery = (...a: unknown[]) => state.terrain.invalidateImagery(...a);
    updateLOD = (...a: unknown[]) => state.terrain.updateLOD(...a);
    sampleRenderedHeight = (...a: unknown[]) => state.terrain.sampleRenderedHeight(...a);
    getVisibleRevision = () => state.terrain.getVisibleRevision();
    getLoadInfo = () => state.terrain.getLoadInfo();
    getActivePatchCount = () => state.terrain.getActivePatchCount();
    dispose = () => state.terrain.dispose();
  },
  loadTerrainDemForProfile: (w: WorldConfig, q: "low" | "high", t: boolean) =>
    state.loadTerrainDemImpl(w, q, t),
}));
vi.mock("../camera", () => ({
  LocalOrbitCamera: class {
    constructor(
      _c: unknown,
      _cam: unknown,
      _f: unknown,
      _el: unknown,
      _center: unknown,
      _zoom: unknown,
      callbacks: NonNullable<MockState["orbitCallbacks"]>,
    ) {
      state.orbitCallbacks = callbacks;
    }
    getEyeArma = () => state.orbitCamera.getEyeArma();
    getCenter = () => state.orbitCamera.getCenter();
    getBearing = () => state.orbitCamera.getBearing();
    getDistance = () => state.orbitCamera.getDistance();
    getZoom = () => state.orbitCamera.getZoom();
    getPixelsPerMeter = () => state.orbitCamera.getPixelsPerMeter();
    gridCamera = (s: number) => state.orbitCamera.gridCamera(s);
    restoreCamera = (c: unknown) => state.orbitCamera.restoreCamera(c);
    setView = (...a: unknown[]) => state.orbitCamera.setView(...a);
    fitBounds = (...a: unknown[]) => state.orbitCamera.fitBounds(...a);
    resetCamera = () => state.orbitCamera.resetCamera();
    adjustPitch = (d: number) => state.orbitCamera.adjustPitch(d);
    applyToCesium = () => state.orbitCamera.applyToCesium();
    dispose = () => state.orbitCamera.dispose();
  },
}));
vi.mock("../picking", () => ({
  pickEntityAtPixel: (...a: unknown[]) => state.pickEntityAtPixel(...a),
  pickTerrainAtPixel: (...a: unknown[]) => state.pickTerrainAtPixel(...a),
}));
vi.mock("../units", () => ({
  CesiumUnitManager: class {
    constructor(_c: unknown, _s: unknown, _f: unknown, _t: unknown, _i: unknown, onMutated: () => void) {
      state.units.onSceneMutated = onMutated;
    }
    setTexturesEnabled = (...a: unknown[]) => state.units.setTexturesEnabled(...a);
    pickAtRay = (...a: unknown[]) => state.units.pickAtRay(...a);
    sync = (...a: unknown[]) => state.units.sync(...a);
    getCounts = () => state.units.getCounts();
    hasActiveAnimations = () => state.units.hasActiveAnimations();
    dispose = () => state.units.dispose();
  },
  buildModelYardEntities: (...a: unknown[]) => state.buildModelYardEntities(...a),
}));
vi.mock("../structures", () => ({
  CesiumBuildingManager: class {
    constructor(_c: unknown, _s: unknown, _f: unknown, _t: unknown, onAssetLoaded: () => void) {
      state.buildings.onAssetLoaded = onAssetLoaded;
    }
    setTexturesEnabled = (...a: unknown[]) => state.buildings.setTexturesEnabled(...a);
    setMode = (...a: unknown[]) => state.buildings.setMode(...a);
    setMissionStructures = (...a: unknown[]) => state.buildings.setMissionStructures(...a);
    setTerrainHideZones = (...a: unknown[]) => state.buildings.setTerrainHideZones(...a);
    loadForWorld = (...a: unknown[]) => state.buildings.loadForWorld(...a);
    updateCamera = (...a: unknown[]) => state.buildings.updateCamera(...a);
    syncTrenches = (...a: unknown[]) => state.buildings.syncTrenches(...a);
    invalidateTerrain = () => state.buildings.invalidateTerrain();
    getCount = () => state.buildings.getCount();
    getActiveCatalogCount = () => state.buildings.getActiveCatalogCount();
    getMode = () => state.buildings.getMode();
    dispose = () => state.buildings.dispose();
  },
}));
vi.mock("../vegetation", () => ({
  CesiumVegetationManager: class {
    constructor(_c: unknown, _s: unknown, _f: unknown, _t: unknown, onAssetLoaded: () => void) {
      state.vegetation.onAssetLoaded = onAssetLoaded;
    }
    setTexturesEnabled = (...a: unknown[]) => state.vegetation.setTexturesEnabled(...a);
    setEnabled = (...a: unknown[]) => state.vegetation.setEnabled(...a);
    setTerrainHideZones = (...a: unknown[]) => state.vegetation.setTerrainHideZones(...a);
    loadForWorld = (...a: unknown[]) => state.vegetation.loadForWorld(...a);
    updateCamera = (...a: unknown[]) => state.vegetation.updateCamera(...a);
    invalidateTerrain = () => state.vegetation.invalidateTerrain();
    dispose = () => state.vegetation.dispose();
  },
}));
vi.mock("../overlays", () => ({
  CesiumOverlayManager: class {
    sync = (...a: unknown[]) => state.overlays.sync(...a);
    dispose = () => state.overlays.dispose();
  },
}));
vi.mock("../surfaceAppearance", () => ({
  destroySurfaceMaterials: (...a: unknown[]) => state.destroySurfaceMaterials(...a),
}));

import { Cesium3DController } from "../cesium3dController";

const baseWorld: WorldConfig = {
  worldName: "test_island",
  worldSize: 8192,
  imageSize: 8192,
  multiplier: 1,
  maxZoom: 6,
  minZoom: 0,
  maplibre: false,
  tileBaseUrl: "/maps/test",
  terrainQualities: ["low", "high"],
};

const baseOptions: Map3DOptions = {
  terrain: true,
  terrainQuality: "high",
  terrainExaggeration: 1,
  sky: true,
  altitude: true,
  firelines: true,
  buildings: true,
  unitModels: true,
  buildingModels: true,
  vegetationModels: true,
  textures3D: true,
  labels: true,
  terrainWireframe: false,
  terrainOnlyPicking: false,
  occludeIcons: false,
  modelYard: false,
};

function makeEntity(overrides: Partial<Entity3DSnapshot> = {}): Entity3DSnapshot {
  return {
    id: 1,
    x: 1000,
    y: 2000,
    z: 10,
    direction: 90,
    iconType: "man",
    iconVariant: "blufor",
    iconSize: [16, 16],
    opacity: 1,
    name: "Alpha-1",
    side: "WEST",
    isPlayer: true,
    isInVehicle: false,
    alive: 1,
    hitActive: false,
    stance: "stand",
    weaponKind: "rifle",
    ...overrides,
  };
}

function makeCallbacks(overrides: Partial<Map3DControllerCallbacks> = {}): Map3DControllerCallbacks {
  return {
    getEntities: vi.fn(() => [makeEntity()]),
    getProjectiles: vi.fn(() => []),
    getFireLines: vi.fn(() => []),
    getLasers: vi.fn(() => []),
    getBriefingMarkers: vi.fn(() => []),
    getNameDisplayMode: vi.fn(() => "all" as const),
    getMarkerDisplayMode: vi.fn(() => "all" as const),
    getProjectileLabelsVisible: vi.fn(() => true),
    getLayerVisibility: vi.fn(() => ({ entities: true, buildings3D: true })),
    fetchStyle: vi.fn(async () => ({})),
    transformRequest: vi.fn((url: string) => ({ url })),
    onBearingChange: vi.fn(),
    onDragStart: vi.fn(),
    onZoom: vi.fn(),
    onClick: vi.fn(),
    onInitFailure: vi.fn(),
    onContextMenu: vi.fn(),
    onDiagnosticsChange: vi.fn(),
    ...overrides,
  };
}

async function flushPromises(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

function flushRafs(): void {
  const entries = Array.from(state.rafQueue.entries());
  state.rafQueue.clear();
  for (const [, cb] of entries) {
    cb(performance.now());
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  resetMockState();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(cb: () => void) {
        state.resizeCallback = cb;
      }
      observe() {}
      disconnect() {
        state.resizeDisconnect();
      }
    },
  );
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    const id = state.nextRafId++;
    state.rafQueue.set(id, cb);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    state.rafQueue.delete(id);
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("Cesium3DController", () => {
  it("handles pre-init fallbacks, pending camera/bounds/structures, and resize/pagehide", async () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const callbacks = makeCallbacks();
    let resolveLoad!: (mod: unknown) => void;
    state.loadCesiumImpl = () =>
      new Promise((r) => {
        resolveLoad = r;
      });

    const ctrl = new Cesium3DController(
      parent,
      baseWorld,
      {} as CanvasIconCache,
      "/styles/satellite.json",
      [2000, 3000],
      14,
      baseOptions,
      callbacks,
    );

    // Pre-init getters return safe defaults.
    expect(ctrl.getCenter()).toEqual([4096, 4096]);
    expect(ctrl.getZoom()).toBe(12);
    expect(ctrl.getPixelsPerMeter()).toBe(1);
    expect(ctrl.getBearing()).toBe(0);
    expect(ctrl.gridCamera(2)).toBeUndefined();

    // Diagnostics before init use default zeroed stats.
    const preDiag = ctrl.getDiagnostics();
    expect(preDiag.mapProfile).toBe("flat");
    expect(preDiag.terrainPatches).toBe(0);
    expect(preDiag.buildingMode).toBe("none");

    // Pre-init calls queue pendingCamera, missionStructures, and are safe no-ops for camera actions.
    const pendingCam = { x: 500, y: 600, zoom: 16, bearing: 10, pitch: 50, style: 0 };
    ctrl.restoreCamera(pendingCam);
    expect(ctrl.gridCamera(2)).toEqual(pendingCam);
    ctrl.fitBounds([100, 100], [500, 500]);
    const structure: MissionStructureDef = {
      id: 1,
      className: "Land_Box",
      model: "box.p3d",
      positionASL: [100, 200, 5],
      vectorDir: [0, 1, 0],
      vectorUp: [0, 0, 1],
      scale: 1,
      startFrame: 0,
      endFrame: -1,
    };
    ctrl.setMissionStructures([structure]);
    const hideZone = { frameNum: 0, pos: [100, 200] as [number, number], a: 5, b: 5, angle: 0, rect: false, filter: 15, hide: true };
    ctrl.setTerrainHideZones([hideZone]);
    ctrl.setView([300, 400], 15);
    ctrl.resetCamera();
    ctrl.adjustPitch(5);
    ctrl.syncLayerVisibility();
    ctrl.invalidateBriefing();
    // Pre-init style/sky calls hit applySkyBackground and setStyleUrl null-imagery guards cleanly.
    ctrl.setStyleUrl("/styles/topo-dark.json");
    ctrl.setOptions({ sky: false });
    state.resizeCallback?.();

    // Finish async init: pendingCamera and missionStructures apply.
    resolveLoad({
      ...Cesium,
      CesiumWidget: class {
        resolutionScale = 1;
        canvas = state.canvas;
        clock = { shouldAnimate: true };
        scene = state.scene;
        resize = vi.fn();
        destroy = vi.fn(() => state.widgetDestroyImpl());
        constructor() {
          state.widget = this;
        }
      },
      DirectionalLight: class {
        constructor(public opts: unknown) {}
      },
    });
    await flushPromises();

    expect(state.buildings.setMissionStructures).toHaveBeenCalledWith([structure]);
    expect(state.buildings.setTerrainHideZones).toHaveBeenCalledWith([hideZone]);
    expect(state.vegetation.setTerrainHideZones).toHaveBeenCalledWith([hideZone]);
    ctrl.setTerrainHideZones([]);
    expect(state.buildings.setTerrainHideZones).toHaveBeenLastCalledWith([]);
    expect(state.vegetation.setTerrainHideZones).toHaveBeenLastCalledWith([]);
    expect(state.orbitCamera.restoreCamera).toHaveBeenCalledWith(pendingCam);

    // Resize triggers widget resize and camera re-apply.
    state.resizeCallback?.();
    expect(state.widget?.resize).toHaveBeenCalled();

    // pagehide disposes controller cleanly.
    const destroyedWidget = state.widget;
    window.dispatchEvent(new Event("pagehide"));
    expect(state.resizeDisconnect).toHaveBeenCalled();
    expect(destroyedWidget?.destroy).toHaveBeenCalledTimes(1);
  });

  it("applies pendingFitBounds when no pendingCamera and handles init error and dispose-during-init", async () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const callbacks = makeCallbacks();
    const ctrl = new Cesium3DController(
      parent,
      baseWorld,
      {} as CanvasIconCache,
      "/styles/topo-dark.json",
      [2000, 3000],
      14,
      { ...baseOptions, terrain: false, sky: true, textures3D: false, vegetationModels: false, buildingModels: false },
      callbacks,
    );
    ctrl.fitBounds([100, 200], [900, 800]);
    await flushPromises();
    expect(state.orbitCamera.fitBounds).toHaveBeenCalledWith([100, 200], [900, 800]);
    expect(state.terrain.setTerrainData).toHaveBeenCalledWith(expect.anything(), expect.anything(), 1, "high");
    expect(state.buildings.setMode).toHaveBeenCalledWith("extrusion");
    ctrl.dispose();

    // Init failure invokes onInitFailure and populates fallbackReason.
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    state.loadCesiumImpl = async () => {
      throw new Error("boom");
    };
    const failCb = makeCallbacks();
    const failCtrl = new Cesium3DController(
      parent,
      baseWorld,
      {} as CanvasIconCache,
      "/styles/satellite.json",
      [100, 100],
      12,
      baseOptions,
      failCb,
    );
    await flushPromises();
    expect(failCb.onInitFailure).toHaveBeenCalledWith("CesiumJS init failed: boom");
    expect(failCtrl.getDiagnostics().fallbackReason).toBe("CesiumJS init failed: boom");
    expect(errSpy).toHaveBeenCalled();
    failCtrl.dispose();

    // Non-Error string rejection during init converts via String(err).
    state.loadCesiumImpl = async () => {
      throw "string boom";
    };
    const strFailCb = makeCallbacks();
    const strFailCtrl = new Cesium3DController(
      parent,
      baseWorld,
      {} as CanvasIconCache,
      "/styles/satellite.json",
      [100, 100],
      12,
      baseOptions,
      strFailCb,
    );
    await flushPromises();
    expect(strFailCb.onInitFailure).toHaveBeenCalledWith("CesiumJS init failed: string boom");
    expect(strFailCtrl.getDiagnostics().fallbackReason).toBe("CesiumJS init failed: string boom");
    strFailCtrl.dispose();

    // Init failure after dispose is ignored without invoking onInitFailure.
    let rejectLate!: (err: Error) => void;
    state.loadCesiumImpl = () =>
      new Promise((_res, rej) => {
        rejectLate = rej;
      });
    const lateFailCb = makeCallbacks();
    const lateFailCtrl = new Cesium3DController(
      parent,
      baseWorld,
      {} as CanvasIconCache,
      "/styles/satellite.json",
      [100, 100],
      12,
      baseOptions,
      lateFailCb,
    );
    lateFailCtrl.dispose();
    rejectLate(new Error("late boom"));
    await flushPromises();
    expect(lateFailCb.onInitFailure).not.toHaveBeenCalled();

    // Dispose while loadCesium is pending skips widget creation.
    state.widget = null;
    let resolveLate!: (mod: unknown) => void;
    state.loadCesiumImpl = () =>
      new Promise((r) => {
        resolveLate = r;
      });
    const earlyDispose = new Cesium3DController(
      parent,
      baseWorld,
      {} as CanvasIconCache,
      "/styles/satellite.json",
      [100, 100],
      12,
      baseOptions,
      makeCallbacks(),
    );
    earlyDispose.dispose();
    resolveLate({ ...Cesium });
    await flushPromises();
    expect(state.widget).toBeNull();
  });

  it("handles modelYard startup, sky options, webglcontextlost, postRender timing, and dispose-during-dem-load", async () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const callbacks = makeCallbacks();

    const ctrl = new Cesium3DController(
      parent,
      baseWorld,
      {} as CanvasIconCache,
      "/styles/satellite.json",
      [2000, 3000],
      14,
      { ...baseOptions, modelYard: true, sky: false, buildings: false },
      callbacks,
    );
    await flushPromises();

    // Model yard camera jumps to airfield coordinates for >=4000m world.
    expect(state.orbitCamera.restoreCamera).toHaveBeenCalledWith({
      x: 1785,
      y: 5560,
      zoom: 17.5,
      bearing: 85,
      pitch: 56,
      style: 0,
    });
    expect(state.buildings.setMode).toHaveBeenCalledWith("none");
    expect(state.buildModelYardEntities).toHaveBeenCalled();

    // postRender listener updates smoothed frame time (advance first so lastRenderMs > 0).
    vi.advanceTimersByTime(10);
    state.postRenderListeners[0]();
    vi.advanceTimersByTime(20);
    state.postRenderListeners[0]();
    vi.advanceTimersByTime(500);
    state.postRenderListeners[0]();
    expect(ctrl.getDiagnostics().fps).toBeGreaterThan(0);

    // webglcontextlost prevents default and calls onInitFailure while active, ignored after dispose.
    const lossEv = new Event("webglcontextlost", { cancelable: true });
    state.canvas.dispatchEvent(lossEv);
    expect(lossEv.defaultPrevented).toBe(true);
    expect(callbacks.onInitFailure).toHaveBeenCalledWith("WebGL context lost in CesiumJS");

    // Small-world modelYard startup jumps relative to worldSize*0.45 / 0.5 once DEM load finishes.
    const smallCtrl = new Cesium3DController(
      parent,
      { ...baseWorld, worldSize: 2048 },
      {} as CanvasIconCache,
      "/styles/satellite.json",
      [500, 500],
      12,
      { ...baseOptions, modelYard: true },
      makeCallbacks(),
    );
    await flushPromises();
    expect(state.orbitCamera.restoreCamera).toHaveBeenLastCalledWith({
      x: 2048 * 0.45,
      y: 2048 * 0.5,
      zoom: 17.5,
      bearing: 85,
      pitch: 56,
      style: 0,
    });
    smallCtrl.dispose();

    // Dispose during DEM load skips terrain.setTerrainData.
    let resolveDem!: (val: { grid: object; info: { profile: "high"; demResolutionM: number } }) => void;
    state.loadTerrainDemImpl = () =>
      new Promise((r) => {
        resolveDem = r;
      });
    const prevCalls = state.terrain.setTerrainData.mock.calls.length;
    const ctrl2 = new Cesium3DController(
      parent,
      { ...baseWorld, worldSize: 2048 },
      {} as CanvasIconCache,
      "/styles/satellite.json",
      [500, 500],
      12,
      { ...baseOptions, modelYard: true },
      makeCallbacks(),
    );
    await flushPromises();
    ctrl2.dispose();
    resolveDem({ grid: {}, info: { profile: "high", demResolutionM: 8 } });
    await flushPromises();
    expect(state.terrain.setTerrainData.mock.calls.length).toBe(prevCalls);

    ctrl.dispose();
    const failCountAfterDispose = (callbacks.onInitFailure as MockFn).mock.calls.length;
    state.canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
    expect((callbacks.onInitFailure as MockFn).mock.calls.length).toBe(failCountAfterDispose);
  });

  it("handles picking (ray hit, scene pick, terrain only, measuring), context menu, and orbit callbacks", async () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const callbacks = makeCallbacks({
      getEntities: vi.fn(() => [makeEntity({ id: 7, x: 777, y: 888 })]),
    });
    const ctrl = new Cesium3DController(
      parent,
      baseWorld,
      {} as CanvasIconCache,
      "/styles/satellite.json",
      [1000, 1000],
      14,
      baseOptions,
      callbacks,
    );
    await flushPromises();

    // Forwarded orbit callbacks.
    expect(state.orbitCallbacks?.sampleGroundZ(10, 20)).toBe(15);
    const vp = state.orbitCallbacks?.getViewportSize();
    expect(vp?.width).toBeGreaterThanOrEqual(1);
    expect(vp?.height).toBeGreaterThanOrEqual(1);
    state.orbitCallbacks?.onBearingChange(42);
    expect(callbacks.onBearingChange).toHaveBeenCalledWith(42);
    state.orbitCallbacks?.onDragStart();
    expect(callbacks.onDragStart).toHaveBeenCalledTimes(1);
    state.orbitCallbacks?.onZoom();
    expect(callbacks.onZoom).toHaveBeenCalledTimes(1);

    // Camera moved coalesces rapid moves into one rAF sync and resets the 120ms debounce timer.
    // Pause just before 100ms idle syncWatcher tick interferes with the debounce boundary assertions.
    const syncBeforeCam = state.units.sync.mock.calls.length;
    const diagBeforeCam = (callbacks.onDiagnosticsChange as MockFn).mock.calls.length;
    state.orbitCallbacks?.onChanged();
    state.orbitCallbacks?.onChanged();
    expect(state.rafQueue.size).toBe(1);
    flushRafs();
    expect(state.units.sync.mock.calls.length).toBe(syncBeforeCam + 1);
    vi.advanceTimersByTime(80);
    expect((callbacks.onDiagnosticsChange as MockFn).mock.calls.length).toBe(diagBeforeCam);
    // Moving again resets the 120ms debounce timer (diagnostics must NOT fire at +80ms, only at +120ms).
    state.orbitCallbacks?.onChanged();
    flushRafs();
    const syncBeforeDebounce = state.units.sync.mock.calls.length;
    vi.advanceTimersByTime(80);
    expect((callbacks.onDiagnosticsChange as MockFn).mock.calls.length).toBe(diagBeforeCam);
    vi.advanceTimersByTime(40);
    expect((callbacks.onDiagnosticsChange as MockFn).mock.calls.length).toBe(diagBeforeCam + 1);
    expect(state.units.sync.mock.calls.length).toBeGreaterThanOrEqual(syncBeforeDebounce + 1);

    // Ray hit entity.
    state.units.pickAtRay.mockReturnValue(7);
    state.orbitCallbacks?.onClick(100, 100, 1);
    expect(callbacks.onClick).toHaveBeenLastCalledWith([777, 888]);

    // Fallback to scene.pick entity when ray misses.
    state.units.pickAtRay.mockReturnValue(null);
    state.pickEntityAtPixel.mockReturnValue({ entityId: 7 });
    state.orbitCallbacks?.onClick(100, 100, 1);
    expect(callbacks.onClick).toHaveBeenLastCalledWith([777, 888]);

    // Missing entity falls through to terrain pick.
    state.pickEntityAtPixel.mockReturnValue({ entityId: 999 });
    state.orbitCallbacks?.onClick(100, 100, 1);
    expect(callbacks.onClick).toHaveBeenLastCalledWith([111, 222]);

    // When getPickRay returns undefined, falls back to scene.pick then terrain.
    state.scene.camera.getPickRay.mockReturnValue(undefined);
    state.pickEntityAtPixel.mockReturnValue(null);
    state.orbitCallbacks?.onClick(100, 100, 1);
    expect(callbacks.onClick).toHaveBeenLastCalledWith([111, 222]);

    // Measuring mode ignores double click and forces terrain-only pick.
    parent.classList.add("ocap-measuring");
    const callsBefore = (callbacks.onClick as MockFn).mock.calls.length;
    state.orbitCallbacks?.onClick(100, 100, 2);
    expect((callbacks.onClick as MockFn).mock.calls.length).toBe(callsBefore);
    state.units.pickAtRay.mockReturnValue(7);
    state.orbitCallbacks?.onClick(100, 100, 1);
    expect(callbacks.onClick).toHaveBeenLastCalledWith([111, 222]);
    parent.classList.remove("ocap-measuring");

    // Context menu calls terrain pick.
    state.orbitCallbacks?.onContextMenu(50, 60);
    expect(callbacks.onContextMenu).toHaveBeenCalledWith([111, 222], 50, 60);

    // Terrain miss does not invoke context menu or click.
    state.pickTerrainAtPixel.mockReturnValue(null);
    const ctxCalls = (callbacks.onContextMenu as MockFn).mock.calls.length;
    state.orbitCallbacks?.onContextMenu(50, 60);
    expect((callbacks.onContextMenu as MockFn).mock.calls.length).toBe(ctxCalls);
    const clickCalls = (callbacks.onClick as MockFn).mock.calls.length;
    state.pickEntityAtPixel.mockReturnValue(null);
    state.orbitCallbacks?.onClick(50, 60, 1);
    expect((callbacks.onClick as MockFn).mock.calls.length).toBe(clickCalls);

    ctrl.dispose();
  });

  it("handles assetLoaded, sceneMutated, syncWatcher rAF/timer transitions, style/options/camera/grid methods", async () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    let fireLines: FireLine3DSnapshot[] = [{ fromX: 0, fromY: 0, fromZ: 0, toX: 1, toY: 1, toZ: 1, color: "#fff", weight: 1, opacity: 1, elapsedSec: 1 }];
    let lasers: Laser3DSnapshot[] = [{ id: 1, sourcePos: [0, 0, 0], targetPos: [1, 1, 1], code: 1688, label: "L1" }];
    let entities = [makeEntity({ hitActive: true, stance: undefined, weaponKind: undefined })];
    const callbacks = makeCallbacks({
      getEntities: vi.fn(() => entities),
      getFireLines: vi.fn(() => fireLines),
      getLasers: vi.fn(() => lasers),
    });
    state.scene.camera.frustum = undefined;

    const ctrl = new Cesium3DController(
      parent,
      baseWorld,
      {} as CanvasIconCache,
      "/styles/satellite.json",
      [1000, 1000],
      14,
      baseOptions,
      callbacks,
    );
    await flushPromises();

    // Asset loaded with unchanged visible revision -> requestRender only.
    const syncBefore = state.overlays.sync.mock.calls.length;
    state.terrain.onAssetLoaded?.();
    state.terrain.onAssetLoaded?.(); // coalesced duplicate
    flushRafs();
    expect(state.overlays.sync.mock.calls.length).toBe(syncBefore);

    // Asset loaded with changed visible revision -> syncFrame.
    state.terrain.getVisibleRevision.mockImplementationOnce(() => 1).mockImplementationOnce(() => 2);
    state.buildings.onAssetLoaded?.();
    flushRafs();
    expect(state.overlays.sync.mock.calls.length).toBeGreaterThan(syncBefore);

    // Vegetation assetLoaded callback also routes through coalesced onAssetLoaded.
    state.vegetation.onAssetLoaded?.();
    flushRafs();

    // Scene mutated triggers coalesced rAF sync.
    state.units.onSceneMutated?.();
    state.units.onSceneMutated?.();
    flushRafs();

    // Sync watcher: first tick sees changed hash -> schedules rAF;
    // unchanged rAF after 500ms switches back to window.setTimeout idle polling.
    vi.advanceTimersByTime(100);
    expect(state.rafQueue.size).toBeGreaterThan(0);
    vi.advanceTimersByTime(500);
    flushRafs();
    vi.advanceTimersByTime(100);
    fireLines = [{ fromX: 0, fromY: 0, fromZ: 0, toX: 1, toY: 1, toZ: 1, color: "#fff", weight: 1, opacity: 1 }];
    lasers = [{ id: 2, sourcePos: [0, 0, 0] as [number, number, number], targetPos: [1, 1, 1] as [number, number, number], label: "L2" }];
    entities = [makeEntity({ hitActive: false })];
    vi.advanceTimersByTime(100);
    flushRafs();
    fireLines = [];
    lasers = [];
    vi.advanceTimersByTime(100);
    flushRafs();

    // Style switch invalidates imagery and re-syncs; also exercise terrainOnlyPicking option.
    ctrl.setStyleUrl("/styles/topo-dark.json");
    await flushPromises();
    expect(state.terrain.invalidateImagery).toHaveBeenCalled();

    ctrl.setOptions({ terrainOnlyPicking: true });
    state.units.pickAtRay.mockReturnValue(7);
    state.orbitCallbacks?.onClick(100, 100, 1);
    expect(callbacks.onClick).toHaveBeenCalledWith([111, 222]);

    // Terrain reload with terrain: true exercises exaggeration passthrough.
    ctrl.setOptions({ terrain: true, terrainQuality: "low", terrainExaggeration: 1.5 });
    await flushPromises();
    expect(state.terrain.setTerrainData).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      1.5,
      "low",
    );

    // Exaggeration change while terrain is enabled calls setExaggeration(2) directly.
    state.orbitCallbacks?.onChanged();
    ctrl.setOptions({ sky: false, terrainWireframe: true, terrainExaggeration: 2, modelYard: true });
    expect(state.terrain.setWireframe).toHaveBeenCalledWith(true);
    expect(state.terrain.setExaggeration).toHaveBeenCalledWith(2);
    expect(state.buildings.invalidateTerrain).toHaveBeenCalled();
    expect(state.vegetation.invalidateTerrain).toHaveBeenCalled();

    // Exaggeration change while terrain is disabled passes 1 (flat).
    ctrl.setOptions({ terrain: false, terrainExaggeration: 2.5 });
    await flushPromises();
    ctrl.setOptions({ terrainExaggeration: 3.0 });
    expect(state.terrain.setExaggeration).toHaveBeenLastCalledWith(1);

    // setOptions: terrain quality change with stale generation race (first promise discarded).
    let resolveFirst!: (val: { grid: object; info: { profile: "low"; demResolutionM: number } }) => void;
    let resolveSecond!: (val: { grid: object; info: { profile: "high"; demResolutionM: number } }) => void;
    state.loadTerrainDemImpl = vi
      .fn()
      .mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }))
      .mockImplementationOnce(() => new Promise((r) => { resolveSecond = r; }));

    ctrl.setOptions({ terrainQuality: "high", terrain: true });
    ctrl.setOptions({ terrainQuality: "low", terrain: false });
    const tdBefore = state.terrain.setTerrainData.mock.calls.length;
    resolveSecond({ grid: { v: 2 }, info: { profile: "high", demResolutionM: 8 } });
    await flushPromises();
    resolveFirst({ grid: { v: 1 }, info: { profile: "low", demResolutionM: 16 } });
    await flushPromises();
    expect(state.terrain.setTerrainData.mock.calls.length).toBe(tdBefore + 1);
    expect(state.terrain.setTerrainData).toHaveBeenLastCalledWith(
      { v: 2 },
      { profile: "high", demResolutionM: 8 },
      1,
      "low",
    );

    // Public methods.
    ctrl.syncLayerVisibility();
    ctrl.invalidateBriefing();
    ctrl.setSelectedGrid({ x: 100, y: 200, size: 500 }, true);
    expect(state.orbitCamera.fitBounds).toHaveBeenCalledWith([100, 200], [600, 700]);
    ctrl.setSelectedGrid(null, false);
    ctrl.setMeasurementPath([[1, 2], [3, 4]]);
    expect(ctrl.gridCamera(1)).toEqual({ x: 1000, y: 2100, zoom: 14, bearing: 30, pitch: 55, style: 1 });
    ctrl.restoreCamera({ x: 1, y: 2, zoom: 12, bearing: 0, pitch: 45, style: 0 });
    expect(ctrl.getCenter()).toEqual([1000, 2100]);
    expect(ctrl.getZoom()).toBe(15);
    expect(ctrl.getPixelsPerMeter()).toBe(2.5);
    expect(ctrl.getBearing()).toBe(30);
    ctrl.setView([500, 600], 14);
    ctrl.resetCamera();
    ctrl.adjustPitch(-10);

    // Diagnostics preset switches to cesium-base when unitModels and buildingModels are false.
    ctrl.setOptions({ unitModels: false, buildingModels: false });
    expect(ctrl.getDiagnostics().preset).toBe("cesium-base");

    // Dispose cleans up all pending timers/rAFs and tolerates teardown exceptions.
    state.orbitCallbacks?.onChanged();
    state.terrain.onAssetLoaded?.();
    state.units.onSceneMutated?.();
    let resolveLateStyle!: (val: boolean) => void;
    state.imagerySetConfig.mockImplementationOnce(() => new Promise<boolean>((r) => { resolveLateStyle = r; }));
    ctrl.setStyleUrl("/styles/satellite.json");
    state.destroySurfaceMaterials.mockImplementation(() => {
      throw new Error("materials boom");
    });
    state.getContextImpl = () => {
      throw new Error("ctx boom");
    };
    state.widgetDestroyImpl = () => {
      throw new Error("destroy boom");
    };
    expect(() => ctrl.dispose()).not.toThrow();
    const invBeforeLateStyle = state.terrain.invalidateImagery.mock.calls.length;
    resolveLateStyle(true);
    await flushPromises();
    expect(state.terrain.invalidateImagery.mock.calls.length).toBe(invBeforeLateStyle);
  });

  it("covers small-world modelYard jump and webgl fallback context with missing lose-context extension", async () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const callbacks = makeCallbacks({ onDiagnosticsChange: undefined });
    const smallWorld: WorldConfig = { ...baseWorld, worldSize: 2048 };
    const loseContext = vi.fn(() => {
      throw new Error("lose boom");
    });
    state.getContextImpl = (type: string) =>
      type === "webgl" ? { getExtension: () => ({ loseContext }) } : null;

    const ctrl = new Cesium3DController(
      parent,
      smallWorld,
      {} as CanvasIconCache,
      "/styles/satellite.json",
      [500, 500],
      12,
      baseOptions,
      callbacks,
    );
    await flushPromises();

    ctrl.setOptions({ modelYard: true });
    expect(state.orbitCamera.restoreCamera).toHaveBeenLastCalledWith({
      x: 2048 * 0.45,
      y: 2048 * 0.5,
      zoom: 17.5,
      bearing: 85,
      pitch: 56,
      style: 0,
    });

    ctrl.dispose();
    expect(loseContext).toHaveBeenCalledTimes(1);

    // WebGL2 context returning null from getExtension("WEBGL_lose_context") disposes cleanly.
    state.getExtensionImpl = () => null;
    state.getContextImpl = (type: string) =>
      type === "webgl2" ? { getExtension: () => null } : null;
    const ctrlNoExt = new Cesium3DController(
      parent,
      smallWorld,
      {} as CanvasIconCache,
      "/styles/satellite.json",
      [500, 500],
      12,
      baseOptions,
      callbacks,
    );
    await flushPromises();
    expect(() => ctrlNoExt.dispose()).not.toThrow();
  });

  it("syncs continuously on rAF when playing with active motion and hashes projectiles and turret state", async () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    let playing = true;
    let activeMotion = true;
    const callbacks = makeCallbacks({
      isPlaying: () => playing,
      hasActiveMotion: () => activeMotion,
      getEntities: () => [
        {
          id: 1,
          x: 100.25,
          y: 200.5,
          z: 5,
          direction: 45.5,
          iconType: "tank",
          iconVariant: "west",
          iconSize: [24, 24],
          opacity: 1,
          name: "T1",
          side: "WEST",
          isPlayer: true,
          isInVehicle: false,
          alive: 1,
          hitActive: false,
          engineOn: true,
          turretAzimuth: 90,
          turretElevation: 12,
        },
      ],
      getProjectiles: () => [
        {
          x: 120.1,
          y: 220.2,
          z: 10.3,
          direction: 45,
          iconUrl: "/p.png",
          iconSize: [16, 16],
          opacity: 1,
          text: "",
        },
      ],
    });

    const ctrl = new Cesium3DController(
      parent,
      baseWorld,
      {} as CanvasIconCache,
      "/styles/satellite.json",
      [500, 500],
      12,
      baseOptions,
      callbacks,
    );
    await flushPromises();
    state.units.sync.mockClear();

    // Trigger sync watcher timer while playing with activeMotion=true -> syncs and schedules rAF
    vi.advanceTimersByTime(110);
    expect(state.units.sync).toHaveBeenCalledTimes(1);
    expect(state.rafQueue.size).toBeGreaterThan(0);

    // With activeMotion=false while paused -> falls back to fine hash (covers projectiles & turret fields)
    activeMotion = false;
    playing = false;
    flushRafs();
    expect(state.units.sync).toHaveBeenCalledTimes(2);

    ctrl.dispose();
  });
});
