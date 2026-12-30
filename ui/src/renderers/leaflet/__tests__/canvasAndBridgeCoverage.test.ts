import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import L from "leaflet";
import { EntityCanvasLayer, type EntityCanvasConfig } from "../entityCanvasLayer";
import { CanvasLeafletRenderer } from "../canvasLeafletRenderer";
import { LeafletRenderer } from "../leafletRenderer";
import type { CanvasIconCache } from "../canvasIcons";
import type { Map3DControllerCallbacks } from "../../map3d.types";
import type { Map3DDiagnostics } from "../../renderer.types";

if (typeof globalThis.OffscreenCanvas === "undefined") {
  (globalThis as unknown as Record<string, unknown>).OffscreenCanvas = class {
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
  };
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
      } as unknown as CanvasIconCache,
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

    // Calling renderLasers with empty lasers array returns immediately
    priv.renderLasers(1, 800, 600);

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
    renderer.removeLine(lineHandle);

    // Enter 3D mode -> forwards missionStructures3D and exposes diagnostics
    renderer.set3DMode(true);
    const m3d = map3dInstances[0];
    expect(m3d.setMissionStructures).toHaveBeenCalledWith(structures);
    expect(renderer.get3DDiagnostics()?.engine).toBe("cesium");

    // Verify getLasers, onDiagnosticsChange, and out-of-bounds grid contextmenu
    expect(m3d.callbacks.getLasers?.()).toHaveLength(1);
    m3d.callbacks.onContextMenu([-500, -500], 10, 10);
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
    m3d.callbacks.onDiagnosticsChange?.(updatedDiag);
    expect(renderer.get3DDiagnostics()?.terrainPatches).toBe(4);

    // Calling setLasers / setMissionStructures3D while 3D is active forwards immediately
    renderer.setLasers([]);
    expect(m3d.invalidateBriefing).toHaveBeenCalled();
    renderer.setMissionStructures3D([]);
    expect(m3d.setMissionStructures).toHaveBeenLastCalledWith([]);

    // mount3DController with restoreCam calls restoreCamera
    const cam = { x: 1, y: 2, zoom: 12, bearing: 10, pitch: 45, style: 0 };
    priv.mount3DController("http://tiles.test/map/styles/topo.json", [0, 0], 14, cam);
    expect(map3dInstances[1].restoreCamera).toHaveBeenCalledWith(cam);

    // Restore camera on same style skips setMapStyle
    renderer.restoreGridCamera(cam);
    expect(map3dInstances[1].restoreCamera).toHaveBeenCalledTimes(2);

    // Dispose triggers cleanup with active map3d
    renderer.dispose();
  });
});
