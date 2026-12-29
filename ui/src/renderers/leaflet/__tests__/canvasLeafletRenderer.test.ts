import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import L from "leaflet";
import { CanvasLeafletRenderer } from "../canvasLeafletRenderer";
import { LeafletRenderer } from "../leafletRenderer";
import type { Map3DControllerCallbacks } from "../../map3d.types";
import type {
  EntityMarkerOpts,
  EntityMarkerState,
} from "../../renderer.types";
import type { ArmaCoord } from "../../../utils/coordinates";

const map3dInstances: MockMap3D[] = [];

class MockMap3D {
  constructor(
    public container: HTMLElement,
    public world: any,
    public iconCache: any,
    public styleUrl: string,
    public center: ArmaCoord,
    public zoom: number,
    public options: any,
    public callbacks: Map3DControllerCallbacks,
  ) {
    map3dInstances.push(this);
  }
  dispose = vi.fn();
  getCenter = vi.fn<() => ArmaCoord>(() => [1200, 3400]);
  getZoom = vi.fn(() => 14.6);
  getPixelsPerMeter = vi.fn(() => 2);
  setView = vi.fn();
  fitBounds = vi.fn();
  resetCamera = vi.fn();
  adjustPitch = vi.fn();
  setOptions = vi.fn();
  setStyleUrl = vi.fn();
  setSelectedGrid = vi.fn();
  setMeasurementPath = vi.fn();
  invalidateBriefing = vi.fn();
  syncLayerVisibility = vi.fn();
  gridCamera = vi.fn((style: number) => ({ x: 1200, y: 3400, zoom: 13.6, bearing: 20, pitch: 55, style }));
  restoreCamera = vi.fn();
}

vi.mock("../../cesium/cesium3dController", () => ({
  Cesium3DController: vi.fn().mockImplementation(function (
    container: HTMLElement,
    world: any,
    iconCache: any,
    styleUrl: string,
    center: ArmaCoord,
    zoom: number,
    options: any,
    callbacks: Map3DControllerCallbacks,
  ) {
    return new MockMap3D(container, world, iconCache, styleUrl, center, zoom, options, callbacks);
  }),
}));

vi.mock("../entityCanvasLayer", () => ({
  EntityCanvasLayer: vi.fn().mockImplementation(function () {
    return {
      addEntity: vi.fn(),
      updateEntity: vi.fn(),
      removeEntity: vi.fn(),
      setSmoothingEnabled: vi.fn(),
      dispose: vi.fn(),
      setFireLines: vi.fn(),
      clearFireLines: vi.fn(),
      setGridVisible: vi.fn(),
      addProjectile: vi.fn(),
      updateProjectile: vi.fn(),
      removeProjectile: vi.fn(),
      get3DEntities: vi.fn(() => []),
      get3DProjectiles: vi.fn(() => []),
      get3DFireLines: vi.fn(() => []),
    };
  }),
}));

vi.mock("../canvasIcons", () => ({
  CanvasIconCache: vi.fn().mockImplementation(function () {
    return {
      preloadAll: vi.fn().mockResolvedValue(undefined),
    };
  }),
}));

// --------------- Helpers ---------------

function makeMockCanvasLayer() {
  return {
    addEntity: vi.fn(),
    updateEntity: vi.fn(),
    removeEntity: vi.fn(),
    setSmoothingEnabled: vi.fn(),
    dispose: vi.fn(),
    setFireLines: vi.fn(),
    clearFireLines: vi.fn(),
    setGridVisible: vi.fn(),
    addProjectile: vi.fn(),
    updateProjectile: vi.fn(),
    removeProjectile: vi.fn(),
  };
}

function makeRenderer(mockCanvasLayer: ReturnType<typeof makeMockCanvasLayer>) {
  // Bypass the constructor (which calls super() and creates SolidJS signals)
  // by using Object.create to get just the prototype chain.
  const renderer = Object.create(
    CanvasLeafletRenderer.prototype,
  ) as any;
  renderer.canvasLayer = mockCanvasLayer;
  renderer.pendingFireLines = [];
  return renderer as CanvasLeafletRenderer;
}

function makeOpts(overrides?: Partial<EntityMarkerOpts>): EntityMarkerOpts {
  return {
    position: [100, 200] as ArmaCoord,
    direction: 90,
    iconType: "man",
    side: "WEST",
    name: "Unit1",
    isPlayer: true,
    ...overrides,
  };
}

function makeState(overrides?: Partial<EntityMarkerState>): EntityMarkerState {
  return {
    position: [150, 250] as ArmaCoord,
    direction: 180,
    alive: 1,
    side: "WEST",
    name: "Unit1",
    iconType: "man",
    isPlayer: true,
    isInVehicle: false,
    ...overrides,
  };
}

// --------------- Tests ---------------

describe("CanvasLeafletRenderer", () => {
  let mockCanvasLayer: ReturnType<typeof makeMockCanvasLayer>;
  let renderer: CanvasLeafletRenderer;

  beforeEach(() => {
    mockCanvasLayer = makeMockCanvasLayer();
    renderer = makeRenderer(mockCanvasLayer);
  });

  // ---- Handle wrapping / round-trip ----

  describe("handle wrapping (round-trip via create + update)", () => {
    it("createEntityMarker returns a handle that updateEntityMarker can use", () => {
      const handle = renderer.createEntityMarker(42, makeOpts());
      expect(handle).toBeDefined();
      expect(mockCanvasLayer.addEntity).toHaveBeenCalledWith(42, expect.any(Object));

      const state = makeState();
      renderer.updateEntityMarker(handle, state);
      expect(mockCanvasLayer.updateEntity).toHaveBeenCalledWith(42, state);
    });

    it("preserves different entity IDs through handles", () => {
      const h1 = renderer.createEntityMarker(1, makeOpts());
      const h2 = renderer.createEntityMarker(2, makeOpts());
      const h3 = renderer.createEntityMarker(99, makeOpts());

      renderer.updateEntityMarker(h1, makeState());
      renderer.updateEntityMarker(h2, makeState());
      renderer.updateEntityMarker(h3, makeState());

      expect(mockCanvasLayer.updateEntity).toHaveBeenCalledTimes(3);
      expect(mockCanvasLayer.updateEntity.mock.calls[0][0]).toBe(1);
      expect(mockCanvasLayer.updateEntity.mock.calls[1][0]).toBe(2);
      expect(mockCanvasLayer.updateEntity.mock.calls[2][0]).toBe(99);
    });
  });

  // ---- createEntityMarker ----

  describe("createEntityMarker", () => {
    it("delegates to canvasLayer.addEntity with the correct id and opts", () => {
      const opts = makeOpts({ name: "Alpha", side: "EAST" });
      renderer.createEntityMarker(7, opts);

      expect(mockCanvasLayer.addEntity).toHaveBeenCalledOnce();
      expect(mockCanvasLayer.addEntity).toHaveBeenCalledWith(7, opts);
    });
  });

  // ---- updateEntityMarker ----

  describe("updateEntityMarker", () => {
    it("delegates to canvasLayer.updateEntity with the unwrapped id", () => {
      const handle = renderer.createEntityMarker(55, makeOpts());
      const state = makeState({ direction: 270, alive: 0 });

      renderer.updateEntityMarker(handle, state);

      expect(mockCanvasLayer.updateEntity).toHaveBeenCalledOnce();
      expect(mockCanvasLayer.updateEntity).toHaveBeenCalledWith(55, state);
    });
  });

  // ---- removeEntityMarker ----

  describe("removeEntityMarker", () => {
    it("delegates to canvasLayer.removeEntity with the unwrapped id", () => {
      const handle = renderer.createEntityMarker(10, makeOpts());
      renderer.removeEntityMarker(handle);

      expect(mockCanvasLayer.removeEntity).toHaveBeenCalledOnce();
      expect(mockCanvasLayer.removeEntity).toHaveBeenCalledWith(10);
    });
  });

  // ---- setSmoothingEnabled ----

  describe("setSmoothingEnabled", () => {
    it("delegates to canvasLayer.setSmoothingEnabled", () => {
      renderer.setSmoothingEnabled(true, 2.0);
      expect(mockCanvasLayer.setSmoothingEnabled).toHaveBeenCalledWith(true, 2.0);
    });

    it("passes false correctly", () => {
      renderer.setSmoothingEnabled(false);
      expect(mockCanvasLayer.setSmoothingEnabled).toHaveBeenCalledWith(false, undefined);
    });

    it("guards against null canvasLayer (pre-init)", () => {
      (renderer as any).canvasLayer = null;
      // Should not throw
      expect(() => renderer.setSmoothingEnabled(true)).not.toThrow();
    });
  });

  // ---- dispose ----

  describe("dispose", () => {
    it("calls canvasLayer.dispose", () => {
      // Mock super.dispose to avoid accessing real Leaflet map state
      const superDispose = vi.fn();
      Object.getPrototypeOf(CanvasLeafletRenderer.prototype).dispose = superDispose;

      renderer.dispose();
      expect(mockCanvasLayer.dispose).toHaveBeenCalledOnce();
    });

    it("calls super.dispose after canvasLayer.dispose", () => {
      const callOrder: string[] = [];
      mockCanvasLayer.dispose.mockImplementation(() => callOrder.push("canvas"));
      const superDispose = vi.fn(() => callOrder.push("super"));
      Object.getPrototypeOf(CanvasLeafletRenderer.prototype).dispose = superDispose;

      renderer.dispose();

      expect(callOrder).toEqual(["canvas", "super"]);
    });

    it("guards against null canvasLayer", () => {
      (renderer as any).canvasLayer = null;
      const superDispose = vi.fn();
      Object.getPrototypeOf(CanvasLeafletRenderer.prototype).dispose = superDispose;

      expect(() => renderer.dispose()).not.toThrow();
    });
  });

  // ---- addLine ----

  describe("addLine", () => {
    it("creates a fire line and delegates to canvasLayer.setFireLines", () => {
      const from: ArmaCoord = [100, 200] as ArmaCoord;
      const to: ArmaCoord = [300, 400] as ArmaCoord;
      const opts = { color: "#ff0000", weight: 2, opacity: 0.8 };

      const handle = renderer.addLine(from, to, opts);

      expect(handle).toBeDefined();
      expect(mockCanvasLayer.setFireLines).toHaveBeenCalledOnce();

      const lines = mockCanvasLayer.setFireLines.mock.calls[0][0];
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        fromX: 100,
        fromY: 200,
        toX: 300,
        toY: 400,
        color: "#ff0000",
        weight: 2,
        opacity: 0.8,
      });
    });

    it("accumulates multiple fire lines", () => {
      renderer.addLine([0, 0] as ArmaCoord, [10, 10] as ArmaCoord, {
        color: "red",
        weight: 1,
        opacity: 1,
      });
      renderer.addLine([20, 20] as ArmaCoord, [30, 30] as ArmaCoord, {
        color: "blue",
        weight: 2,
        opacity: 0.5,
      });

      expect(mockCanvasLayer.setFireLines).toHaveBeenCalledTimes(2);

      // Second call should include both lines
      const linesOnSecondCall = mockCanvasLayer.setFireLines.mock.calls[1][0];
      expect(linesOnSecondCall).toHaveLength(2);
      expect(linesOnSecondCall[0].color).toBe("red");
      expect(linesOnSecondCall[1].color).toBe("blue");
    });

    it("guards against null canvasLayer", () => {
      (renderer as any).canvasLayer = null;
      // Should not throw — the ?. operator guards the call
      expect(() =>
        renderer.addLine([0, 0] as ArmaCoord, [1, 1] as ArmaCoord, {
          color: "red",
          weight: 1,
          opacity: 1,
        }),
      ).not.toThrow();
    });
  });

  // ---- removeLine ----

  describe("removeLine", () => {
    it("clears fire lines and calls canvasLayer.clearFireLines on first call", () => {
      // Add two lines first
      const h1 = renderer.addLine([0, 0] as ArmaCoord, [1, 1] as ArmaCoord, {
        color: "red",
        weight: 1,
        opacity: 1,
      });
      renderer.addLine([2, 2] as ArmaCoord, [3, 3] as ArmaCoord, {
        color: "blue",
        weight: 1,
        opacity: 1,
      });

      mockCanvasLayer.setFireLines.mockClear();
      mockCanvasLayer.clearFireLines.mockClear();

      // First removeLine clears everything
      renderer.removeLine(h1);
      expect(mockCanvasLayer.clearFireLines).toHaveBeenCalledOnce();
      expect((renderer as any).pendingFireLines).toHaveLength(0);
    });

    it("subsequent removeLine calls are no-ops", () => {
      const h1 = renderer.addLine([0, 0] as ArmaCoord, [1, 1] as ArmaCoord, {
        color: "red",
        weight: 1,
        opacity: 1,
      });
      const h2 = renderer.addLine([2, 2] as ArmaCoord, [3, 3] as ArmaCoord, {
        color: "blue",
        weight: 1,
        opacity: 1,
      });

      mockCanvasLayer.clearFireLines.mockClear();

      renderer.removeLine(h1);
      renderer.removeLine(h2);

      // Only called once — second call is a no-op because pendingFireLines is already empty
      expect(mockCanvasLayer.clearFireLines).toHaveBeenCalledOnce();
    });

    it("guards against null canvasLayer", () => {
      // Add a line so pendingFireLines is non-empty
      (renderer as any).pendingFireLines.push({
        fromX: 0, fromY: 0, toX: 1, toY: 1,
        color: "red", weight: 1, opacity: 1,
        cachedFromPx: 0, cachedFromPy: 0, cachedToPx: 0, cachedToPy: 0,
      });
      (renderer as any).canvasLayer = null;
      expect(() => renderer.removeLine({} as any)).not.toThrow();
    });
  });

  // ---- setLayerVisible (grid) ----

  describe("setLayerVisible", () => {
    it("delegates grid visibility to canvasLayer.setGridVisible", () => {
      // Mock super.setLayerVisible to avoid accessing SolidJS signals
      const superSetLayerVisible = vi.fn();
      Object.getPrototypeOf(CanvasLeafletRenderer.prototype).setLayerVisible =
        superSetLayerVisible;

      renderer.setLayerVisible("grid", true);
      expect(mockCanvasLayer.setGridVisible).toHaveBeenCalledWith(true);

      renderer.setLayerVisible("grid", false);
      expect(mockCanvasLayer.setGridVisible).toHaveBeenCalledWith(false);
    });

    it("calls super.setLayerVisible for all layers including grid", () => {
      const superSetLayerVisible = vi.fn();
      Object.getPrototypeOf(CanvasLeafletRenderer.prototype).setLayerVisible =
        superSetLayerVisible;

      renderer.setLayerVisible("grid", true);
      expect(superSetLayerVisible).toHaveBeenCalledWith("grid", true);
    });

    it("does not call canvasLayer.setGridVisible for non-grid layers", () => {
      const superSetLayerVisible = vi.fn();
      Object.getPrototypeOf(CanvasLeafletRenderer.prototype).setLayerVisible =
        superSetLayerVisible;

      renderer.setLayerVisible("entities", true);
      renderer.setLayerVisible("briefingMarkers", false);

      expect(mockCanvasLayer.setGridVisible).not.toHaveBeenCalled();
    });

    it("guards against null canvasLayer for grid", () => {
      const superSetLayerVisible = vi.fn();
      Object.getPrototypeOf(CanvasLeafletRenderer.prototype).setLayerVisible =
        superSetLayerVisible;

      (renderer as any).canvasLayer = null;
      expect(() => renderer.setLayerVisible("grid", true)).not.toThrow();
    });
  });

  // ---- Projectile briefing markers ----

  describe("createBriefingMarker (projectile routing)", () => {
    let superCreate: ReturnType<typeof vi.fn>;
    let superUpdate: ReturnType<typeof vi.fn>;
    let superRemove: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      superCreate = vi.fn(() => ({
        _brand: undefined,
        _internal: { layer: {}, shape: "ICON", layerKey: "projectileMarkers" },
      }));
      superUpdate = vi.fn();
      superRemove = vi.fn();
      Object.getPrototypeOf(CanvasLeafletRenderer.prototype).createBriefingMarker = superCreate;
      Object.getPrototypeOf(CanvasLeafletRenderer.prototype).updateBriefingMarker = superUpdate;
      Object.getPrototypeOf(CanvasLeafletRenderer.prototype).removeBriefingMarker = superRemove;
      (renderer as any).nextProjectileId = 1;
    });

    it("routes projectile ICON markers to canvas", () => {
      const handle = renderer.createBriefingMarker({
        shape: "ICON",
        type: "magIcons/gear_M67.paa",
        color: "FF0000",
        side: "GLOBAL",
        layer: "projectileMarkers",
      });
      expect(mockCanvasLayer.addProjectile).toHaveBeenCalledOnce();
      expect(superCreate).not.toHaveBeenCalled();
      expect(handle).toBeDefined();
    });

    it("falls through to super for non-projectile briefing markers", () => {
      renderer.createBriefingMarker({
        shape: "ICON",
        type: "mil_dot",
        color: "0000FF",
        side: "WEST",
        layer: "briefingMarkers",
      });
      expect(mockCanvasLayer.addProjectile).not.toHaveBeenCalled();
      expect(superCreate).toHaveBeenCalledOnce();
    });

    it("falls through to super for non-ICON projectile shapes", () => {
      renderer.createBriefingMarker({
        shape: "ELLIPSE",
        type: "something",
        color: "FF0000",
        side: "GLOBAL",
        layer: "projectileMarkers",
      });
      expect(mockCanvasLayer.addProjectile).not.toHaveBeenCalled();
      expect(superCreate).toHaveBeenCalledOnce();
    });

    it("builds correct icon URL for magIcons type", () => {
      renderer.createBriefingMarker({
        shape: "ICON",
        type: "magIcons/gear_M67.paa",
        color: "FF0000",
        side: "GLOBAL",
        layer: "projectileMarkers",
      });
      const call = mockCanvasLayer.addProjectile.mock.calls[0];
      expect(call[1].iconUrl).toContain("images/markers/magicons/gear_m67.paa.png");
    });

    it("builds correct icon URL for non-magIcons type", () => {
      renderer.createBriefingMarker({
        shape: "ICON",
        type: "mil_triangle",
        color: "FF0000",
        side: "GLOBAL",
        layer: "projectileMarkers",
      });
      const call = mockCanvasLayer.addProjectile.mock.calls[0];
      expect(call[1].iconUrl).toContain("images/markers/mil_triangle/FF0000.png");
    });

    it("uses default icon size [35, 35] when size not specified", () => {
      renderer.createBriefingMarker({
        shape: "ICON",
        type: "magIcons/gear_M67.paa",
        color: "FF0000",
        side: "GLOBAL",
        layer: "projectileMarkers",
      });
      const call = mockCanvasLayer.addProjectile.mock.calls[0];
      expect(call[1].iconSize).toEqual([35, 35]);
    });

    it("scales icon size by 35 when size is specified", () => {
      renderer.createBriefingMarker({
        shape: "ICON",
        type: "magIcons/gear_M67.paa",
        color: "FF0000",
        side: "GLOBAL",
        layer: "projectileMarkers",
        size: [2, 2],
      });
      const call = mockCanvasLayer.addProjectile.mock.calls[0];
      expect(call[1].iconSize).toEqual([70, 70]);
    });

    it("passes text to addProjectile when provided", () => {
      renderer.createBriefingMarker({
        shape: "ICON",
        type: "magIcons/gear_mine_AP_bouncing_CA.paa",
        color: "D96600",
        side: "GLOBAL",
        layer: "projectileMarkers",
        text: "APERS Bounding Mine",
      });
      const call = mockCanvasLayer.addProjectile.mock.calls[0];
      expect(call[1].text).toBe("APERS Bounding Mine");
    });

    it("passes undefined text when no text provided", () => {
      renderer.createBriefingMarker({
        shape: "ICON",
        type: "magIcons/gear_M67.paa",
        color: "FF0000",
        side: "GLOBAL",
        layer: "projectileMarkers",
      });
      const call = mockCanvasLayer.addProjectile.mock.calls[0];
      expect(call[1].text).toBeUndefined();
    });
  });

  describe("updateBriefingMarker (projectile routing)", () => {
    let superUpdate: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      superUpdate = vi.fn();
      Object.getPrototypeOf(CanvasLeafletRenderer.prototype).createBriefingMarker = vi.fn();
      Object.getPrototypeOf(CanvasLeafletRenderer.prototype).updateBriefingMarker = superUpdate;
      Object.getPrototypeOf(CanvasLeafletRenderer.prototype).removeBriefingMarker = vi.fn();
      (renderer as any).nextProjectileId = 1;
    });

    it("routes canvas projectile updates to canvasLayer", () => {
      const handle = renderer.createBriefingMarker({
        shape: "ICON",
        type: "magIcons/gear_M67.paa",
        color: "FF0000",
        side: "GLOBAL",
        layer: "projectileMarkers",
      });
      renderer.updateBriefingMarker(handle, {
        position: [100, 200] as ArmaCoord,
        direction: 45,
        alpha: 0.8,
      });
      expect(mockCanvasLayer.updateProjectile).toHaveBeenCalledOnce();
      expect(mockCanvasLayer.updateProjectile).toHaveBeenCalledWith(
        expect.any(Number),
        { position: [100, 200], direction: 45, alpha: 0.8 },
      );
      expect(superUpdate).not.toHaveBeenCalled();
    });

    it("falls through to super for non-canvas handles", () => {
      const fakeHandle = { _brand: undefined, _internal: {} } as any;
      renderer.updateBriefingMarker(fakeHandle, {
        position: [0, 0] as ArmaCoord,
        direction: 0,
        alpha: 1,
      });
      expect(mockCanvasLayer.updateProjectile).not.toHaveBeenCalled();
      expect(superUpdate).toHaveBeenCalledOnce();
    });
  });

  describe("removeBriefingMarker (projectile routing)", () => {
    let superRemove: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      superRemove = vi.fn();
      Object.getPrototypeOf(CanvasLeafletRenderer.prototype).createBriefingMarker = vi.fn();
      Object.getPrototypeOf(CanvasLeafletRenderer.prototype).updateBriefingMarker = vi.fn();
      Object.getPrototypeOf(CanvasLeafletRenderer.prototype).removeBriefingMarker = superRemove;
      (renderer as any).nextProjectileId = 1;
    });

    it("routes canvas projectile removal to canvasLayer", () => {
      const handle = renderer.createBriefingMarker({
        shape: "ICON",
        type: "magIcons/gear_M67.paa",
        color: "FF0000",
        side: "GLOBAL",
        layer: "projectileMarkers",
      });
      renderer.removeBriefingMarker(handle);
      expect(mockCanvasLayer.removeProjectile).toHaveBeenCalledOnce();
      expect(superRemove).not.toHaveBeenCalled();
    });

    it("falls through to super for non-canvas handles", () => {
      const fakeHandle = { _brand: undefined, _internal: {} } as any;
      renderer.removeBriefingMarker(fakeHandle);
      expect(mockCanvasLayer.removeProjectile).not.toHaveBeenCalled();
      expect(superRemove).toHaveBeenCalledOnce();
    });
  });
});

describe("CanvasLeafletRenderer 3D lifecycle and scale bar", () => {
  let container: HTMLDivElement;
  let realRenderer: CanvasLeafletRenderer;
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    map3dInstances.length = 0;
    container = document.createElement("div");
    Object.defineProperty(container, "clientWidth", { value: 800, configurable: true });
    Object.defineProperty(container, "clientHeight", { value: 600, configurable: true });
    document.body.appendChild(container);
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ sprite: "sprites/sprite", glyphs: "https://fonts.test/{fontstack}/{range}.pbf" }),
    }) as any;
    realRenderer = new CanvasLeafletRenderer();
  });

  afterEach(() => {
    realRenderer.dispose();
    container.remove();
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
    // Restore prototype methods mutated by the earlier describe block if any
    delete (CanvasLeafletRenderer.prototype as any)._mutated;
  });

  it("initializes in MapLibre mode, hides the 2D scale bar in 3D, restores it on exit and init failure, and forwards 3D callbacks", async () => {
    // Use real LeafletRenderer lifecycle methods for this test suite.
    const r = Object.create(CanvasLeafletRenderer.prototype) as CanvasLeafletRenderer;
    const superInit = vi.spyOn(LeafletRenderer.prototype, "init").mockImplementation(function (this: any, c: HTMLElement, w: any) {
      this.world = w;
      this.useMapLibreMode = Boolean(w.maplibre);
      this.map = {
        getContainer: () => c,
        getZoom: () => 14,
        on: vi.fn(),
        off: vi.fn(),
        remove: vi.fn(),
      } as unknown as L.Map;
      this.scaleControl = { addTo: vi.fn().mockReturnThis(), remove: vi.fn() };
    });
    const superSetView = vi.spyOn(LeafletRenderer.prototype, "setView").mockImplementation(() => {});
    const superFitBounds = vi.spyOn(LeafletRenderer.prototype, "fitBounds").mockImplementation(() => {});
    const superGetCenter = vi.spyOn(LeafletRenderer.prototype, "getCenter").mockReturnValue([500, 600]);
    const superGetZoom = vi.spyOn(LeafletRenderer.prototype, "getZoom").mockReturnValue(14);
    const superSetSelectedGrid = vi.spyOn(LeafletRenderer.prototype, "setSelectedGrid").mockImplementation(() => {});
    const superSetMeasurementPath = vi.spyOn(LeafletRenderer.prototype, "setMeasurementPath").mockImplementation(() => {});
    const superSetMarkerDisplayMode = vi.spyOn(LeafletRenderer.prototype, "setMarkerDisplayMode").mockImplementation(function (this: any, mode: "all" | "noLabels" | "none") {
      this._setMarkerDisplayMode(mode);
    });
    const superSetLayerVisible = vi.spyOn(LeafletRenderer.prototype, "setLayerVisible").mockImplementation(() => {});
    const superCreateBriefing = vi.spyOn(LeafletRenderer.prototype, "createBriefingMarker").mockImplementation(() => ({ _brand: undefined, _internal: {} } as any));
    const superUpdateBriefing = vi.spyOn(LeafletRenderer.prototype, "updateBriefingMarker").mockImplementation(() => {});
    const superRemoveBriefing = vi.spyOn(LeafletRenderer.prototype, "removeBriefingMarker").mockImplementation(() => {});
    const superDispose = vi.spyOn(LeafletRenderer.prototype, "dispose").mockImplementation(() => {});
    superDispose.mockClear();
    const superSetMapStyle = vi.spyOn(LeafletRenderer.prototype, "setMapStyle").mockImplementation(() => {});
    void r;

    realRenderer = new CanvasLeafletRenderer();
    realRenderer.init(container, {
      worldName: "synthetic",
      worldSize: 4000,
      minZoom: 8,
      maxZoom: 18,
      maplibre: true,
      tileBaseUrl: "/maps/synthetic",
    });
    expect(superInit).toHaveBeenCalledOnce();
    expect(realRenderer.supports3D()).toBe(true);
    expect(realRenderer.is3DMode()).toBe(false);
    expect(realRenderer.get3DBearing()).toBe(0);
    expect(realRenderer.getZoom()).toBe(14);
    expect(realRenderer.getCenter()).toEqual([500, 600]);
    expect(realRenderer.getGridCamera()).toBeUndefined();

    // Test canvasLayer callback wrappers passed to EntityCanvasLayer
    const { EntityCanvasLayer } = await import("../entityCanvasLayer");
    const ecConfig = vi.mocked(EntityCanvasLayer).mock.lastCall![1];
    expect(ecConfig.getZoom()).toBe(14);
    expect(ecConfig.nameDisplayMode()).toBe("players");
    expect(ecConfig.layerVisible()).toBe(true);
    expect(ecConfig.projectileLayerVisible()).toBe(true);
    expect(ecConfig.projectileLabelsVisible()).toBe(true);
    const superArmaToLatLng = vi.spyOn(LeafletRenderer.prototype as any, "armaToLatLng").mockReturnValue(L.latLng(1, 2));
    const superLatLngToArma = vi.spyOn(LeafletRenderer.prototype as any, "latLngToArma").mockReturnValue([1, 2]);
    expect(ecConfig.armaToLatLng([1, 2])).toEqual(L.latLng(1, 2));
    expect(ecConfig.latLngToArma(L.latLng(1, 2))).toEqual([1, 2]);
    expect(superArmaToLatLng).toHaveBeenCalledOnce();
    expect(superLatLngToArma).toHaveBeenCalledOnce();

    // Pre-select grid and measurement path before entering 3D
    const preCell = { x: 1000, y: 2000, size: 1000 };
    realRenderer.setSelectedGrid(preCell, true);
    expect(superSetSelectedGrid).toHaveBeenCalledWith(preCell, true);
    realRenderer.setMeasurementPath([[0, 0], [100, 0]], true);
    expect(superSetMeasurementPath).toHaveBeenCalledWith([[0, 0], [100, 0]], true);
    realRenderer.setLayerVisible("buildings3D", false);
    expect(superSetLayerVisible).toHaveBeenCalledWith("buildings3D", false);
    realRenderer.setView([10, 20], 13, false);
    expect(superSetView).toHaveBeenCalledWith([10, 20], 13, false);
    realRenderer.fitBounds([0, 0], [100, 100]);
    expect(superFitBounds).toHaveBeenCalledWith([0, 0], [100, 100]);

    // Briefing records created before and updated/removed during 3D
    const handle = realRenderer.createBriefingMarker({
      shape: "ELLIPSE", type: "ell", color: "ff0000", side: "WEST",
    });
    expect(superCreateBriefing).toHaveBeenCalledOnce();
    realRenderer.updateBriefingMarker(handle, { position: [50, 60], direction: 0, alpha: 1 });
    expect(superUpdateBriefing).toHaveBeenCalledOnce();

    // Enter 3D mode: scale control must be hidden
    const scaleCtrl = (realRenderer as any).scaleControl;
    realRenderer.set3DMode(true);
    realRenderer.set3DMode(true); // idempotent no-op
    expect(realRenderer.is3DMode()).toBe(true);
    expect(scaleCtrl.remove).toHaveBeenCalledOnce();
    const m3d = map3dInstances[0];
    expect(m3d.setSelectedGrid).toHaveBeenCalledWith(preCell, false);
    expect(m3d.setMeasurementPath).toHaveBeenCalledWith([[0, 0], [100, 0]]);
    expect(m3d.styleUrl).toContain("/maps/synthetic/styles/topo.json");

    // Fallback fetchStyle and transformRequest resolve relative paths
    const fetched = await m3d.callbacks.fetchStyle("http://tiles.test/styles/topo.json");
    expect(String(fetched.sprite)).toMatch(/^http:\/\/.+\/sprites\/sprite$/);
    expect(fetched.glyphs).toBe("https://fonts.test/{fontstack}/{range}.pbf");
    expect(m3d.callbacks.transformRequest("tiles/a.pmtiles").url).toMatch(/^http:\/\/.+\/tiles\/a\.pmtiles$/);

    // 3D delegations and getters
    expect(realRenderer.getZoom()).toBe(14.6);
    expect(realRenderer.getCenter()).toEqual([1200, 3400]);
    realRenderer.setView([100, 200], 15, true);
    expect(m3d.setView).toHaveBeenCalledWith([100, 200], 15, true);
    realRenderer.fitBounds([0, 0], [200, 200]);
    expect(m3d.fitBounds).toHaveBeenCalledWith([0, 0], [200, 200]);
    realRenderer.reset3DCamera();
    expect(m3d.resetCamera).toHaveBeenCalledOnce();
    realRenderer.adjust3DPitch(15);
    expect(m3d.adjustPitch).toHaveBeenCalledWith(15);
    realRenderer.set3DOptions({ sky: false });
    expect(m3d.setOptions).toHaveBeenCalledWith(expect.objectContaining({ sky: false }));
    expect(realRenderer.getGridCamera()).toEqual({ x: 1200, y: 3400, zoom: 13.6, bearing: 20, pitch: 55, style: 0 });
    realRenderer.setSelectedGrid(preCell, true);
    expect(superSetSelectedGrid).toHaveBeenLastCalledWith(preCell, false);
    realRenderer.setMeasurementPath([[1, 2]], false);
    expect(m3d.setMeasurementPath).toHaveBeenLastCalledWith([[1, 2]]);
    realRenderer.setMarkerDisplayMode("noLabels");
    expect(superSetMarkerDisplayMode).toHaveBeenCalledWith("noLabels");
    expect(m3d.invalidateBriefing).toHaveBeenCalled();
    realRenderer.updateBriefingMarker(handle, { position: [70, 80], direction: 10, alpha: 0.5 });
    expect(m3d.callbacks.getBriefingMarkers()).toHaveLength(1);
    realRenderer.removeBriefingMarker(handle);
    expect(superRemoveBriefing).toHaveBeenCalledWith(handle);
    expect(m3d.callbacks.getBriefingMarkers()).toHaveLength(0);
    (realRenderer as any).onMapLibreStyleChange("http://tiles.test/styles/satellite.json");
    expect(m3d.setStyleUrl).toHaveBeenCalledWith("http://tiles.test/styles/satellite.json");
    realRenderer.setLayerVisible("buildings3D", true);
    expect(m3d.syncLayerVisibility).toHaveBeenCalledOnce();

    // 3D callbacks
    expect(m3d.callbacks.getEntities()).toEqual([]);
    expect(m3d.callbacks.getProjectiles()).toEqual([]);
    expect(m3d.callbacks.getFireLines()).toEqual([]);
    expect(m3d.callbacks.getNameDisplayMode()).toBe("players");
    expect(m3d.callbacks.getMarkerDisplayMode()).toBe("noLabels");
    expect(m3d.callbacks.getProjectileLabelsVisible()).toBe(true);
    expect(m3d.callbacks.getLayerVisibility()).toBeDefined();
    const onDrag = vi.fn();
    const onZoom = vi.fn();
    const onClick = vi.fn();
    const onGridCtx = vi.fn();
    realRenderer.on("dragstart", onDrag);
    realRenderer.on("zoom", onZoom);
    realRenderer.on("click", onClick);
    realRenderer.on("gridcontext", onGridCtx);
    m3d.callbacks.onBearingChange(42);
    expect(realRenderer.get3DBearing()).toBe(42);
    m3d.callbacks.onDragStart();
    m3d.callbacks.onZoom();
    m3d.callbacks.onClick([111, 222]);
    expect(onDrag).toHaveBeenCalledOnce();
    expect(onZoom).toHaveBeenCalledOnce();
    expect(onClick).toHaveBeenCalledWith([111, 222]);

    // Right-click fires gridcontext when grid visible and not measuring; skipped while measuring or grid hidden
    m3d.callbacks.onContextMenu([1000, 2000], 300, 400);
    expect(onGridCtx).toHaveBeenCalledOnce();
    container.classList.add("ocap-measuring");
    m3d.callbacks.onContextMenu([1000, 2000], 300, 400);
    expect(onGridCtx).toHaveBeenCalledOnce();
    container.classList.remove("ocap-measuring");
    (realRenderer as any)._setLayerVisibility({ ...(realRenderer as any).layerVisibility(), grid: false });
    m3d.callbacks.onContextMenu([1000, 2000], 300, 400);
    expect(onGridCtx).toHaveBeenCalledOnce();
    (realRenderer as any)._setLayerVisibility({ ...(realRenderer as any).layerVisibility(), grid: true });

    // Exit 3D: restores 2D camera and re-adds scale control
    realRenderer.set3DMode(false);
    expect(realRenderer.is3DMode()).toBe(false);
    expect(realRenderer.get3DBearing()).toBe(0);
    expect(m3d.dispose).toHaveBeenCalledOnce();
    expect(superSetView).toHaveBeenLastCalledWith([1200, 3400], 15, false);
    expect(scaleCtrl.addTo).toHaveBeenCalledOnce();

    // restoreGridCamera switches style when available and enters 3D
    (realRenderer as any)._setMapStylesSig([{ label: "Topo", available: true }, { label: "Sat", available: true }]);
    realRenderer.restoreGridCamera({ x: 500, y: 600, zoom: 13, bearing: 10, pitch: 50, style: 1 });
    expect(superSetMapStyle).toHaveBeenCalledWith(1, false);
    expect(realRenderer.is3DMode()).toBe(true);
    const m3d2 = map3dInstances[1];
    expect(m3d2.restoreCamera).toHaveBeenCalledOnce();

    // Init failure exits 3D and restores the 2D scale control
    scaleCtrl.addTo.mockClear();
    m3d2.callbacks.onInitFailure();
    expect(realRenderer.is3DMode()).toBe(false);
    expect(m3d2.dispose).toHaveBeenCalledOnce();
    expect(scaleCtrl.addTo).toHaveBeenCalledOnce();

    realRenderer.dispose();
    expect(superDispose).toHaveBeenCalledOnce();
    expect(superGetCenter).toHaveBeenCalled();
    expect(superGetZoom).toHaveBeenCalled();
  });

  it("uses absolute tileBaseUrl and skips missing scaleControl without throwing", () => {
    vi.spyOn(LeafletRenderer.prototype, "init").mockImplementation(function (this: any, c: HTMLElement, w: any) {
      this.world = w;
      this.useMapLibreMode = true;
      this.map = { getContainer: () => c, getZoom: () => 14, on: vi.fn(), off: vi.fn(), remove: vi.fn() } as unknown as L.Map;
      this.maplibreStyleUrls = [];
    });
    vi.spyOn(LeafletRenderer.prototype, "getCenter").mockReturnValue([0, 0]);
    vi.spyOn(LeafletRenderer.prototype, "getZoom").mockReturnValue(14);
    vi.spyOn(LeafletRenderer.prototype, "setView").mockImplementation(() => {});
    vi.spyOn(LeafletRenderer.prototype, "dispose").mockImplementation(() => {});
    realRenderer = new CanvasLeafletRenderer();
    realRenderer.init(container, {
      worldName: "synthetic",
      worldSize: 4000,
      minZoom: 8,
      maxZoom: 18,
      maplibre: true,
      tileBaseUrl: "http://tiles.test/map",
    });
    realRenderer.set3DMode(true);
    expect(map3dInstances[0].styleUrl).toBe("http://tiles.test/map/styles/topo.json");
    realRenderer.set3DMode(false);
  });

  it("ignores set3DMode when not in MapLibre mode", () => {
    vi.spyOn(LeafletRenderer.prototype, "init").mockImplementation(function (this: any, c: HTMLElement, w: any) {
      this.world = w;
      this.useMapLibreMode = false;
      this.map = { getContainer: () => c, getZoom: () => 4, on: vi.fn(), off: vi.fn(), remove: vi.fn() } as unknown as L.Map;
    });
    vi.spyOn(LeafletRenderer.prototype, "dispose").mockImplementation(() => {});
    realRenderer = new CanvasLeafletRenderer();
    realRenderer.init(container, { worldName: "legacy", worldSize: 4000, minZoom: 0, maxZoom: 6 });
    realRenderer.set3DMode(true);
    expect(realRenderer.supports3D()).toBe(false);
    expect(realRenderer.is3DMode()).toBe(false);
    expect(map3dInstances).toHaveLength(0);
  });
});
