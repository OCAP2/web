import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import L from "leaflet";
import { EntityCanvasLayer, type EntityCanvasConfig } from "../entityCanvasLayer";
import { CanvasLeafletRenderer } from "../canvasLeafletRenderer";
import { LeafletRenderer } from "../leafletRenderer";
import { CanvasIconCache, type CanvasIconCache as CanvasIconCacheType } from "../canvasIcons";
import type { Map3DControllerCallbacks } from "../../map3d.types";
import type { Map3DDiagnostics } from "../../renderer.types";

class MockOffscreenCanvas {
  width: number;
  height: number;
  constructor(w: number, h: number) {
    this.width = w;
    this.height = h;
  }
  getContext() {
    return {
      clearRect: vi.fn(),
      drawImage: vi.fn(),
      fillRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      globalCompositeOperation: "source-over",
      fillStyle: "",
      globalAlpha: 1,
    };
  }
}

const map3dInstances: MockMap3D[] = [];

class MockMap3D {
  constructor(
    public container: HTMLElement,
    public world: unknown,
    public iconCache: unknown,
    public styleUrl: string,
    public center: [number, number],
    public zoom: number,
    public options: unknown,
    public callbacks: Map3DControllerCallbacks,
  ) {
    map3dInstances.push(this);
  }
  dispose = vi.fn();
  getCenter = vi.fn(() => [100, 200] as [number, number]);
  getZoom = vi.fn(() => 14);
  getPixelsPerMeter = vi.fn(() => 1);
  setView = vi.fn();
  fitBounds = vi.fn();
  resetCamera = vi.fn();
  adjustPitch = vi.fn();
  setOptions = vi.fn();
  setStyleUrl = vi.fn();
  setSelectedGrid = vi.fn();
  setMeasurementPath = vi.fn();
  setMissionStructures = vi.fn();
  setTerrainHideZones = vi.fn();
  invalidateBriefing = vi.fn();
  syncLayerVisibility = vi.fn();
  getDiagnostics = vi.fn<() => Map3DDiagnostics>(() => ({
    engine: "cesium",
    preset: "cesium-models",
    mapProfile: "high",
    demResolutionM: 4,
    terrainPatches: 1,
    unitModels: 0,
    unitBillboards: 0,
    unitFallbacks: 0,
    buildingCount: 0,
    buildingMode: "catalog",
    frameTimeMs: 4,
    fps: 60,
  }));
  gridCamera = vi.fn((style: number) => ({
    x: 100, y: 200, zoom: 14, bearing: 0, pitch: 45, style,
  }));
  restoreCamera = vi.fn();
}

vi.mock("../../cesium/cesium3dController", () => ({
  Cesium3DController: vi.fn().mockImplementation(function (
    container: HTMLElement,
    world: unknown,
    iconCache: unknown,
    styleUrl: string,
    center: [number, number],
    zoom: number,
    options: unknown,
    callbacks: Map3DControllerCallbacks,
  ) {
    return new MockMap3D(container, world, iconCache, styleUrl, center, zoom, options, callbacks);
  }),
}));

vi.mock("../../cesium/cesiumLoader", () => ({
  loadCesium: vi.fn().mockResolvedValue({}),
}));

describe("EntityCanvasLayer hiddenIn3D and renderLasers edge paths", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("OffscreenCanvas", MockOffscreenCanvas);
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      disconnect() {}
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function makeLayer() {
    const container = document.createElement("div");
    Object.defineProperty(container, "clientWidth", { value: 800, configurable: true });
    Object.defineProperty(container, "clientHeight", { value: 600, configurable: true });

    const ctx = {
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      fill: vi.fn(),
      arc: vi.fn(),
      roundRect: vi.fn(),
      setLineDash: vi.fn(),
      fillText: vi.fn(),
      strokeText: vi.fn(),
      measureText: () => ({ width: 20 }),
      drawImage: vi.fn(),
      globalAlpha: 1,
      strokeStyle: "",
      fillStyle: "",
      lineWidth: 1,
      font: "",
      textAlign: "center",
      textBaseline: "middle",
    } as unknown as CanvasRenderingContext2D;

    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
      if (tag === "canvas") {
        const c = origCreate("canvas");
        c.getContext = (() => ctx) as unknown as HTMLCanvasElement["getContext"];
        return c;
      }
      return origCreate(tag);
    }) as typeof document.createElement);

    const map = {
      getContainer: () => container,
      latLngToContainerPoint: () => ({ x: 100, y: 100 }),
      getZoomScale: () => 1,
      getZoom: () => 14,
      getCenter: () => L.latLng(0, 0),
      getBounds: () => L.latLngBounds([0, 0], [100, 100]),
      on: vi.fn(),
      off: vi.fn(),
    } as unknown as L.Map;

    const cfg: EntityCanvasConfig = {
      armaToLatLng: (c) => L.latLng(c[1], c[0]),
      iconCache: {
        version: 1,
        resolveType: (t: string) => t,
        get: () => null,
        getOrLoad: () => null,
        getSize: () => [24, 24] as [number, number],
        preloadAll: () => Promise.resolve(),
      } as unknown as CanvasIconCacheType,
      getZoom: () => 14,
      isMapLibreMode: false,
      nameDisplayMode: () => "all",
      layerVisible: () => true,
      projectileLayerVisible: () => true,
      projectileLabelsVisible: () => true,
      worldSize: 8192,
      latLngToArma: (ll) => [ll.lng, ll.lat] as [number, number],
    };

    return { layer: new EntityCanvasLayer(map, cfg), ctx };
  }

  it("skips 2D draws when hiddenIn3D while still advancing smoothing interpolation", () => {
    const { layer, ctx } = makeLayer();
    const priv = layer as unknown as {
      render: (dt: number) => void;
      renderLasers: (cs: number, w: number, h: number) => void;
      entities: Map<number, { interpProgress: number }>;
      projectiles: Map<number, { interpProgress: number }>;
      fireLines: Array<{ animated?: boolean; elapsedSec?: number; started?: boolean }>;
      dirty: boolean;
    };

    layer.addEntity(1, {
      position: [100, 100],
      direction: 0,
      iconType: "man",
      side: "WEST",
      name: "U1",
      isPlayer: true,
    });
    layer.addProjectile(1, { iconUrl: "/p.png", iconSize: [16, 16] });
    layer.setSmoothingEnabled(true, 1.0);
    layer.updateEntity(1, {
      position: [105, 100],
      direction: 0,
      alive: 1,
      side: "WEST",
      name: "U1",
      iconType: "man",
      isPlayer: true,
      isInVehicle: false,
    });
    layer.updateProjectile(1, {
      position: [10, 10],
      direction: 0,
      alpha: 1,
    });
    // Force projectile interpProgress < 1 so the hiddenIn3D loop advances it
    priv.projectiles.get(1)!.interpProgress = 0.25;
    layer.setFireLines([
      {
        fromX: 0, fromY: 0, toX: 100, toY: 0,
        color: "#fff", weight: 1, opacity: 1,
        cachedFromPx: 0, cachedFromPy: 0, cachedToPx: 0, cachedToPy: 0,
        animated: true, captureDelaySec: 2, elapsedSec: 0,
      },
      {
        fromX: 0, fromY: 0, toX: 100, toY: 0,
        color: "#fff", weight: 1, opacity: 1,
        cachedFromPx: 0, cachedFromPy: 0, cachedToPx: 0, cachedToPy: 0,
        animated: false,
      },
    ]);

    layer.setHiddenIn3D(true);
    layer.setHiddenIn3D(true); // idempotent no-op
    priv.render(0.5);

    expect(ctx.clearRect).not.toHaveBeenCalled();
    expect(priv.fireLines[0].started).toBe(true);
    expect(priv.fireLines[0].elapsedSec).toBeCloseTo(1.0, 5);
    expect(priv.entities.get(1)!.interpProgress).toBeCloseTo(0.5, 5);
    expect(priv.projectiles.get(1)!.interpProgress).toBeCloseTo(0.75, 5);

    // Also cover hiddenIn3D with smoothing disabled
    layer.setSmoothingEnabled(false);
    priv.render(0.5);
    expect(ctx.clearRect).not.toHaveBeenCalled();

    // Unhiding marks layer dirty
    priv.dirty = false;
    layer.setHiddenIn3D(false);
    expect(priv.dirty).toBe(true);

    // Calling renderLasers with empty lasers array does not draw any lasers
    layer.setLasers([
      { id: 1, sourcePos: [0, 0, 0], targetPos: [50, 50, 0], label: "1688" },
    ]);
    priv.renderLasers(1, 800, 600);
    expect(ctx.stroke).toHaveBeenCalled();
    expect(ctx.fillText).toHaveBeenCalledWith("1688", expect.any(Number), expect.any(Number));

    vi.mocked(ctx.stroke).mockClear();
    vi.mocked(ctx.arc).mockClear();
    vi.mocked(ctx.fillText).mockClear();
    layer.setLasers([]);
    expect(layer.get3DLasers()).toEqual([]);
    priv.renderLasers(1, 800, 600);
    expect(ctx.stroke).not.toHaveBeenCalled();
    expect(ctx.arc).not.toHaveBeenCalled();
    expect(ctx.fillText).not.toHaveBeenCalled();

    // Cover hitActive expired/active, fromZ/toZ defaults, animated fireline defaults, and laser frustum culling
    // Advance fake clock past 0 so hitStartTime > 0 (performance.now() starts at 0 under fake timers)
    vi.advanceTimersByTime(100);
    layer.updateEntity(1, {
      position: [105, 100],
      direction: 0,
      alive: 1,
      side: "WEST",
      name: "U1",
      iconType: "man",
      isPlayer: true,
      isInVehicle: false,
      hit: true,
    });
    expect(layer.get3DEntities()[0].hitActive).toBe(true);
    vi.advanceTimersByTime(400);
    expect(layer.get3DEntities()[0].hitActive).toBe(false);

    layer.setFireLines([
      {
        fromX: 0, fromY: 0, toX: 100, toY: 0,
        color: "#fff", weight: 1, opacity: 1,
        cachedFromPx: 0, cachedFromPy: 0, cachedToPx: 0, cachedToPy: 0,
        animated: true, captureDelaySec: 0, started: true,
      },
    ]);
    const flSnap = layer.get3DFireLines()[0];
    expect(flSnap.fromZ).toBe(0);
    expect(flSnap.toZ).toBe(0);

    // hiddenIn3D smoothing with interpDurationSec = 0 and missing elapsedSec
    const layerPriv = priv as unknown as { interpDurationSec: number };
    layerPriv.interpDurationSec = 0;
    layer.setSmoothingEnabled(true);
    layer.setHiddenIn3D(true);
    priv.render(0.1);
    expect(priv.fireLines[0].elapsedSec).toBeGreaterThan(0);

    // Non-hidden render with missing elapsedSec and animated fireline in-flight (fade = 1)
    layer.setHiddenIn3D(false);
    priv.fireLines[0].elapsedSec = undefined;
    priv.render(0.1);
    expect(priv.fireLines[0].elapsedSec).toBeGreaterThan(0);

    // Laser frustum culling off right, top, and bottom edges
    const projPriv = priv as unknown as {
      projAx: number; projBx: number; projCx: number;
      projAy: number; projBy: number; projCy: number;
    };
    projPriv.projAx = 1; projPriv.projBx = 0; projPriv.projCx = 0;
    projPriv.projAy = 0; projPriv.projBy = 1; projPriv.projCy = 0;
    layer.setLasers([
      { id: 10, sourcePos: [1000, 100, 0], targetPos: [1100, 100, 0], label: "R" },
      { id: 11, sourcePos: [100, -200, 0], targetPos: [100, -300, 0], label: "T" },
      { id: 12, sourcePos: [100, 900, 0], targetPos: [100, 1000, 0], label: "B" },
    ]);
    vi.mocked(ctx.stroke).mockClear();
    priv.renderLasers(1, 800, 600);
    expect(ctx.stroke).not.toHaveBeenCalled();

    layer.dispose();
  });
});

describe("CanvasLeafletRenderer remaining 3D branches", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    map3dInstances.length = 0;
    container = document.createElement("div");
    Object.defineProperty(container, "clientWidth", { value: 800, configurable: true });
    Object.defineProperty(container, "clientHeight", { value: 600, configurable: true });
    document.body.appendChild(container);
    vi.useFakeTimers();
    vi.stubGlobal("OffscreenCanvas", MockOffscreenCanvas);
    vi.stubGlobal("WebGLRenderingContext", function () {});
  });

  afterEach(() => {
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("covers diagnostics, warm Cesium import, activeLasers pre-init, mount3DController guards, restoreCam, and missionStructures3D", async () => {
    vi.spyOn(LeafletRenderer.prototype, "init").mockImplementation(function (this: unknown, c: HTMLElement, w: unknown) {
      const self = this as Record<string, unknown>;
      self.world = w;
      self.useMapLibreMode = true;
      self.map = {
        getContainer: () => c,
        getZoom: () => 14,
        getCenter: () => L.latLng(0, 0),
        getBounds: () => L.latLngBounds([0, 0], [100, 100]),
        latLngToContainerPoint: () => ({ x: 100, y: 100 }),
        on: vi.fn(),
        off: vi.fn(),
        remove: vi.fn(),
      };
      self.scaleControl = { addTo: vi.fn().mockReturnThis(), remove: vi.fn() };
    });
    vi.spyOn(LeafletRenderer.prototype, "getCenter").mockReturnValue([0, 0]);
    vi.spyOn(LeafletRenderer.prototype, "getZoom").mockReturnValue(14);
    vi.spyOn(LeafletRenderer.prototype, "setView").mockImplementation(() => {});
    vi.spyOn(LeafletRenderer.prototype, "dispose").mockImplementation(() => {});

    const renderer = new CanvasLeafletRenderer();
    expect(renderer.get3DDiagnostics()).toBeNull();

    const mockCanvasCtx = {
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      fill: vi.fn(),
      arc: vi.fn(),
      roundRect: vi.fn(),
      setLineDash: vi.fn(),
      fillText: vi.fn(),
      strokeText: vi.fn(),
      measureText: () => ({ width: 20 }),
      drawImage: vi.fn(),
      globalAlpha: 1,
      strokeStyle: "",
      fillStyle: "",
      lineWidth: 1,
      font: "",
      textAlign: "center",
      textBaseline: "middle",
    } as unknown as CanvasRenderingContext2D;
    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
      if (tag === "canvas") {
        const c = origCreate("canvas");
        c.getContext = (() => mockCanvasCtx) as unknown as HTMLCanvasElement["getContext"];
        return c;
      }
      return origCreate(tag);
    }) as typeof document.createElement);
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      disconnect() {}
    });

    // Calling setLasers with empty when already empty is a no-op
    renderer.setLasers([]);
    // Set non-empty lasers & mission structures before init()
    renderer.setLasers([
      {
        id: 1,
        sourcePos: [0, 0, 10],
        targetPos: [100, 100, 0],
        label: "1688",
      },
    ]);
    const structures = [
      {
        id: 1,
        className: "Land_House",
        model: "house.p3d",
        positionASL: [10, 20, 0] as [number, number, number],
        vectorDir: [0, 1, 0] as [number, number, number],
        vectorUp: [0, 0, 1] as [number, number, number],
        scale: 1,
        startFrame: 0,
        endFrame: -1,
      },
    ];
    renderer.setMissionStructures3D(structures);
    renderer.setTerrainHideZones3D([
      { frameNum: 0, pos: [100, 200], a: 5, b: 5, angle: 0, rect: false, filter: 15, hide: true },
    ]);

    // Calling private mount3DController before init returns null
    const priv = renderer as unknown as {
      mount3DController: (s: string, c: [number, number], z: number, r?: unknown) => unknown;
    };
    expect(priv.mount3DController("http://x/topo.json", [0, 0], 14)).toBeNull();

    renderer.init(container, {
      worldName: "test",
      worldSize: 4000,
      minZoom: 8,
      maxZoom: 18,
      maplibre: true,
      tileBaseUrl: "http://tiles.test/map",
    });

    // Advance idle timer to trigger warm CesiumJS import (including rejected promise catch path)
    const { loadCesium } = await import("../../cesium/cesiumLoader");
    vi.mocked(loadCesium).mockRejectedValueOnce(new Error("offline"));
    await vi.advanceTimersByTimeAsync(1300);
    expect(loadCesium).toHaveBeenCalled();

    // Animated addLine with explicit Z, speedMps, and airFriction covers remaining addLine branches
    const lineHandle = renderer.addLine([0, 0, 10], [500, 0, 20], {
      color: "#ff0000",
      weight: 2,
      opacity: 0.7,
      animated: true,
      speedMps: 900,
      airFriction: -0.001,
      launchOffsetSec: 0.1,
      captureDelaySec: 1.0,
      initialElapsedSec: 0.2,
    });
    const canvasLayerPriv = (renderer as unknown as {
      canvasLayer: EntityCanvasLayer;
      map3d: MockMap3D | null;
      world: { tileBaseUrl?: string; worldSize: number };
    });
    expect(canvasLayerPriv.canvasLayer.get3DFireLines()).toHaveLength(1);
    expect(canvasLayerPriv.canvasLayer.get3DFireLines()[0]).toMatchObject({
      fromZ: 10,
      toZ: 20,
      color: "#ff0000",
      speedMps: 900,
      airFriction: -0.001,
      elapsedSec: 0.2,
    });
    renderer.removeLine(lineHandle);
    expect(canvasLayerPriv.canvasLayer.get3DFireLines()).toHaveLength(0);

    // Cover layerVisible/projectileLayerVisible defaults when layerVisibility omits keys
    const origVisDesc = Object.getOwnPropertyDescriptor(renderer, "layerVisibility");
    Object.defineProperty(renderer, "layerVisibility", {
      configurable: true,
      get: () => () => ({}),
    });
    const clCfg = (canvasLayerPriv.canvasLayer as unknown as { config: EntityCanvasConfig }).config;
    expect(clCfg.layerVisible()).toBe(true);
    expect(clCfg.projectileLayerVisible()).toBe(true);
    if (origVisDesc) {
      Object.defineProperty(renderer, "layerVisibility", origVisDesc);
    } else {
      delete (renderer as unknown as { layerVisibility?: unknown }).layerVisibility;
    }

    // Enter 3D mode -> forwards missionStructures3D and exposes diagnostics
    renderer.set3DMode(true);
    const m3d = map3dInstances[0];
    expect(m3d.setMissionStructures).toHaveBeenCalledWith(structures);
    expect(renderer.get3DDiagnostics()?.engine).toBe("cesium");

    // Verify getLasers, onDiagnosticsChange, and out-of-bounds grid contextmenu
    expect(m3d.callbacks.getLasers?.()).toHaveLength(1);
    m3d.callbacks.onContextMenu([-500, -500], 10, 10);
    // Low pixelsPerMeter triggers minor ?? major fallback on contextmenu
    m3d.getPixelsPerMeter.mockReturnValueOnce(0.001);
    m3d.callbacks.onContextMenu([100, 100], 10, 10);
    // Missing map3d triggers pixelsPerMeter ?? 1 fallback and safe set3DMode(false)
    const savedM3d = canvasLayerPriv.map3d;
    canvasLayerPriv.map3d = null;
    m3d.callbacks.onContextMenu([100, 100], 10, 10);
    // Missing canvasLayer triggers ?? [] fallbacks on 3D snapshot callbacks
    const savedCl = canvasLayerPriv.canvasLayer;
    (canvasLayerPriv as unknown as { canvasLayer: undefined }).canvasLayer = undefined;
    expect(m3d.callbacks.getEntities?.()).toEqual([]);
    expect(m3d.callbacks.getProjectiles?.()).toEqual([]);
    expect(m3d.callbacks.getFireLines?.()).toEqual([]);
    expect(m3d.callbacks.getLasers?.()).toEqual([]);
    canvasLayerPriv.canvasLayer = savedCl;
    renderer.set3DMode(false);
    expect(renderer.is3DMode()).toBe(false);
    canvasLayerPriv.map3d = savedM3d;
    // Re-enter 3D with tileBaseUrl=undefined to cover rawBase ?? ""
    const savedBase = canvasLayerPriv.world.tileBaseUrl;
    canvasLayerPriv.world.tileBaseUrl = undefined;
    renderer.set3DMode(true);
    canvasLayerPriv.world.tileBaseUrl = savedBase;

    const m3dActive = map3dInstances[map3dInstances.length - 1];
    const updatedDiag: Map3DDiagnostics = {
      engine: "cesium",
      preset: "cesium-models",
      mapProfile: "low",
      demResolutionM: 8,
      terrainPatches: 4,
      unitModels: 0,
      unitBillboards: 0,
      unitFallbacks: 0,
      buildingCount: 2,
      buildingMode: "roofed",
      frameTimeMs: 6,
      fps: 55,
    };
    m3dActive.callbacks.onDiagnosticsChange?.(updatedDiag);
    expect(renderer.get3DDiagnostics()?.terrainPatches).toBe(4);

    // Calling setLasers / setMissionStructures3D while 3D is active forwards immediately
    renderer.setLasers([]);
    expect(m3dActive.invalidateBriefing).toHaveBeenCalled();
    renderer.setMissionStructures3D([]);
    expect(m3dActive.setMissionStructures).toHaveBeenLastCalledWith([]);
    renderer.setTerrainHideZones3D([]);
    expect(m3dActive.setTerrainHideZones).toHaveBeenLastCalledWith([]);

    // mount3DController with restoreCam calls restoreCamera
    const cam = { x: 1, y: 2, zoom: 12, bearing: 10, pitch: 45, style: 0 };
    priv.mount3DController("http://tiles.test/map/styles/topo.json", [0, 0], 14, cam);
    const m3dRestored = map3dInstances[map3dInstances.length - 1];
    expect(m3dRestored.restoreCamera).toHaveBeenCalledWith(cam);

    // Restore camera on same style skips setMapStyle
    renderer.restoreGridCamera(cam);
    expect(m3dRestored.restoreCamera).toHaveBeenCalledTimes(2);
    expect(m3dRestored.callbacks.isPlaying?.()).toBe(false);
    expect(m3dRestored.callbacks.hasActiveMotion?.()).toBe(false);

    // Dispose triggers cleanup with active map3d and resets renderer state
    const superDisposeSpy = vi.mocked(LeafletRenderer.prototype.dispose);
    renderer.dispose();
    expect(m3dRestored.dispose).toHaveBeenCalledTimes(1);
    expect(renderer.is3DMode()).toBe(false);
    expect(renderer.get3DDiagnostics()).toBeNull();
    expect(m3dRestored.callbacks.getBriefingMarkers?.()).toEqual([]);
    expect(m3dRestored.callbacks.getLasers?.()).toEqual([]);
    expect(m3dRestored.callbacks.isPlaying?.()).toBe(false);
    expect(m3dRestored.callbacks.hasActiveMotion?.()).toBe(false);
    expect(superDisposeSpy).toHaveBeenCalled();
  });
});

describe("CanvasIconCache remaining rasterizeIcon branches", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("handles undefined document, undefined window, zero devicePixelRatio, and oversized PNG height", async () => {
    const imgs: Array<{
      onload: (() => void) | null;
      onerror: (() => void) | null;
      src: string;
      naturalWidth: number;
      naturalHeight: number;
    }> = [];
    vi.stubGlobal("Image", class {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      src = "";
      naturalWidth = 100;
      naturalHeight = 16;
      constructor() {
        imgs.push(this);
      }
    });

    const cache = new CanvasIconCache();
    // Request a PNG with naturalWidth > size[0]*3 (hits rasterize branch with dpr=0 -> || 1)
    vi.stubGlobal("window", { devicePixelRatio: 0 });
    expect(cache.getOrLoad("/wide.png", [16, 16])).toBeNull();
    imgs[0].naturalWidth = 100;
    imgs[0].naturalHeight = 16;
    imgs[0].onload?.();
    await Promise.resolve();

    // Request a PNG with naturalHeight > size[1]*3 while window is undefined (hits : 2 fallback)
    vi.stubGlobal("window", undefined);
    expect(cache.getOrLoad("/tall.png", [16, 16])).toBeNull();
    imgs[1].naturalWidth = 16;
    imgs[1].naturalHeight = 100;
    imgs[1].onload?.();
    await Promise.resolve();

    // Request an SVG while document is undefined (hits typeof document === "undefined" guard)
    const savedDoc = globalThis.document;
    vi.stubGlobal("document", undefined);
    expect(cache.getOrLoad("/icon.svg", [16, 16])).toBeNull();
    imgs[2].onload?.();
    await Promise.resolve();
    vi.stubGlobal("document", savedDoc);

    expect(cache.version).toBeGreaterThanOrEqual(3);
  });
});
