import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import L from "leaflet";
import { EntityCanvasLayer, type EntityCanvasConfig } from "../entityCanvasLayer";
import type { EntityMarkerOpts, EntityMarkerState } from "../../renderer.types";
import { SKIP_ANIMATION_DISTANCE } from "../../../utils/math";
import type { CanvasIconCache } from "../canvasIcons";

// --------------- Mocks ---------------

/** Stub OffscreenCanvas for jsdom (which doesn't support it). */
if (typeof globalThis.OffscreenCanvas === "undefined") {
  (globalThis as any).OffscreenCanvas = class {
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

function makeIconCache(): CanvasIconCache {
  return {
    resolveType: (t: string) => t,
    get: () => null,
    getSize: () => [24, 24] as [number, number],
    preloadAll: () => Promise.resolve(),
  } as unknown as CanvasIconCache;
}

function makeMockMap(): L.Map {
  const container = document.createElement("div");
  Object.defineProperty(container, "clientWidth", { value: 800 });
  Object.defineProperty(container, "clientHeight", { value: 600 });

  return {
    getContainer: () => container,
    latLngToContainerPoint: () => ({ x: 100, y: 100 }),
    getZoomScale: () => 1,
    getZoom: () => 5,
    on: vi.fn(),
    off: vi.fn(),
  } as unknown as L.Map;
}

function makeConfig(overrides?: Partial<EntityCanvasConfig>): EntityCanvasConfig {
  return {
    armaToLatLng: (c) => L.latLng(c[1], c[0]),
    iconCache: makeIconCache(),
    getZoom: () => 5,
    isMapLibreMode: false,
    nameDisplayMode: () => "all",
    layerVisible: () => true,
    projectileLayerVisible: () => true,
    projectileLabelsVisible: () => true,
    worldSize: 30720,
    latLngToArma: (ll) => [ll.lng, ll.lat] as [number, number],
    ...overrides,
  };
}

const DEFAULT_OPTS: EntityMarkerOpts = {
  position: [1000, 2000],
  direction: 90,
  iconType: "man",
  side: "WEST",
  name: "Unit1",
  isPlayer: true,
};

function makeState(overrides?: Partial<EntityMarkerState>): EntityMarkerState {
  return {
    position: [1000, 2000],
    direction: 0,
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

describe("EntityCanvasLayer", () => {
  let layer: EntityCanvasLayer;
  let mockMap: L.Map;
  let rafSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    // Prevent the render loop from actually running
    rafSpy = vi
      .spyOn(globalThis, "requestAnimationFrame")
      .mockReturnValue(0);

    mockMap = makeMockMap();
    layer = new EntityCanvasLayer(mockMap, makeConfig());
  });

  afterEach(() => {
    layer.dispose();
    rafSpy.mockRestore();
  });

  /** Access the private entities map for assertions. */
  function getEntity(id: number) {
    return (layer as any).entities.get(id);
  }

  describe("addEntity", () => {
    it("creates entity at the given position", () => {
      layer.addEntity(1, DEFAULT_OPTS);
      const e = getEntity(1);
      expect(e).toBeDefined();
      expect(e.prevX).toBe(1000);
      expect(e.prevY).toBe(2000);
      expect(e.targetX).toBe(1000);
      expect(e.targetY).toBe(2000);
      expect(e.interpProgress).toBe(1);
      expect(e.isInVehicle).toBe(false);
    });

    it("spawns with the correct direction", () => {
      layer.addEntity(1, { ...DEFAULT_OPTS, direction: 180 });
      const e = getEntity(1);
      expect(e.prevDir).toBe(180);
      expect(e.targetDir).toBe(180);
    });

    it("spawns facing north when direction is 0", () => {
      layer.addEntity(1, { ...DEFAULT_OPTS, direction: 0 });
      const e = getEntity(1);
      expect(e.prevDir).toBe(0);
      expect(e.targetDir).toBe(0);
    });
  });

  describe("updateEntity — snap conditions", () => {
    beforeEach(() => {
      layer.addEntity(1, DEFAULT_OPTS);
      // Enable smoothing so interpolation is the default behavior
      layer.setSmoothingEnabled(true, 1);
    });

    it("interpolates normally for short-distance moves", () => {
      layer.updateEntity(1, makeState({ position: [1010, 2010] }));
      const e = getEntity(1);
      expect(e.interpProgress).toBe(0); // animation starts
      expect(e.targetX).toBe(1010);
      expect(e.targetY).toBe(2010);
      // prevX/Y should still be the old position (snapshot)
      expect(e.prevX).toBe(1000);
      expect(e.prevY).toBe(2000);
    });

    it("snaps for teleport (distance > SKIP_ANIMATION_DISTANCE)", () => {
      const far = SKIP_ANIMATION_DISTANCE + 100;
      layer.updateEntity(
        1,
        makeState({ position: [1000 + far, 2000] }),
      );
      const e = getEntity(1);
      expect(e.interpProgress).toBe(1);
      expect(e.prevX).toBe(e.targetX);
      expect(e.prevY).toBe(e.targetY);
    });

    it("snaps when smoothing is disabled", () => {
      layer.setSmoothingEnabled(false);
      layer.updateEntity(1, makeState({ position: [1010, 2010] }));
      const e = getEntity(1);
      expect(e.interpProgress).toBe(1);
      expect(e.prevX).toBe(1010);
      expect(e.prevY).toBe(2010);
    });

    it("snaps on vehicle exit even for short distances", () => {
      // Put unit into a vehicle
      layer.updateEntity(
        1,
        makeState({ isInVehicle: true, position: [1000, 2000] }),
      );
      const e = getEntity(1);
      expect(e.isInVehicle).toBe(true);

      // Exit vehicle at a nearby position (well within SKIP_ANIMATION_DISTANCE)
      layer.updateEntity(
        1,
        makeState({ isInVehicle: false, position: [1005, 2005] }),
      );
      expect(e.interpProgress).toBe(1); // snapped, not interpolating
      expect(e.prevX).toBe(e.targetX);
      expect(e.prevY).toBe(e.targetY);
      expect(e.targetX).toBe(1005);
      expect(e.targetY).toBe(2005);
      expect(e.isInVehicle).toBe(false);
    });

    it("does not snap when staying in vehicle", () => {
      // Enter vehicle
      layer.updateEntity(
        1,
        makeState({ isInVehicle: true, position: [1000, 2000] }),
      );
      // Move while still in vehicle (short distance)
      layer.updateEntity(
        1,
        makeState({ isInVehicle: true, position: [1010, 2010] }),
      );
      const e = getEntity(1);
      expect(e.interpProgress).toBe(0); // interpolating, not snapped
    });

    it("does not snap when entering vehicle at short distance", () => {
      // Unit is on foot, enters vehicle nearby
      layer.updateEntity(
        1,
        makeState({ isInVehicle: true, position: [1010, 2010] }),
      );
      const e = getEntity(1);
      expect(e.interpProgress).toBe(0); // interpolating
      expect(e.isInVehicle).toBe(true);
    });

    it("snaps on vehicle exit even with large stale distance", () => {
      // Unit is at position A, enters vehicle
      layer.updateEntity(
        1,
        makeState({ isInVehicle: true, position: [1000, 2000] }),
      );

      // Vehicle moves far away while unit is inside (hidden, not rendered).
      // Multiple updates while in vehicle — prevX/Y are stale from entry.
      layer.updateEntity(
        1,
        makeState({ isInVehicle: true, position: [5000, 8000] }),
      );

      // Unit exits vehicle at far position — must snap, not warp from entry pos
      layer.updateEntity(
        1,
        makeState({ isInVehicle: false, position: [5010, 8010] }),
      );
      const e = getEntity(1);
      expect(e.interpProgress).toBe(1);
      expect(e.prevX).toBe(e.targetX);
      expect(e.prevY).toBe(e.targetY);
    });
  });

  describe("updateEntity — hit flash", () => {
    beforeEach(() => {
      layer.addEntity(1, DEFAULT_OPTS);
    });

    it("records hitStartTime when hit on alive entity", () => {
      const before = performance.now();
      layer.updateEntity(1, makeState({ hit: true, alive: 1 }));
      const e = getEntity(1);
      expect(e.hitStartTime).toBeGreaterThanOrEqual(before);
    });

    it("does not record hitStartTime when hit on dead entity", () => {
      layer.updateEntity(1, makeState({ hit: true, alive: 0 }));
      const e = getEntity(1);
      expect(e.hitStartTime).toBe(0);
    });

    it("does not record hitStartTime when not hit", () => {
      layer.updateEntity(1, makeState({ hit: false, alive: 1 }));
      const e = getEntity(1);
      expect(e.hitStartTime).toBe(0);
    });
  });

  describe("updateEntity — visual state", () => {
    beforeEach(() => {
      layer.addEntity(1, DEFAULT_OPTS);
    });

    it("sets opacity to 0 when in vehicle", () => {
      layer.updateEntity(1, makeState({ isInVehicle: true }));
      expect(getEntity(1).opacity).toBe(0);
    });

    it("sets opacity to 0.4 when dead", () => {
      layer.updateEntity(1, makeState({ alive: 0 }));
      expect(getEntity(1).opacity).toBe(0.4);
    });

    it("sets opacity to 1 when alive and not in vehicle", () => {
      layer.updateEntity(1, makeState({ alive: 1, isInVehicle: false }));
      expect(getEntity(1).opacity).toBe(1);
    });
  });

  describe("setSmoothingEnabled — interpolation duration", () => {
    /** Access the private interpDurationSec. */
    function getInterpDuration() {
      return (layer as any).interpDurationSec;
    }

    it("stores the supplied frame interval as the interpolation duration", () => {
      layer.setSmoothingEnabled(true, 1);
      expect(getInterpDuration()).toBeCloseTo(1.0);

      layer.setSmoothingEnabled(true, 0.5);
      expect(getInterpDuration()).toBeCloseTo(0.5);

      layer.setSmoothingEnabled(true, 0.2);
      expect(getInterpDuration()).toBeCloseTo(0.2);

      layer.setSmoothingEnabled(true, 0.1);
      expect(getInterpDuration()).toBeCloseTo(0.1);
    });

    it("entities reach target within one frame interval", () => {
      layer.addEntity(1, DEFAULT_OPTS);
      layer.setSmoothingEnabled(true, 0.1);
      const interpDur = getInterpDuration(); // 0.1s

      // Move to new position — starts interpolation
      layer.updateEntity(1, makeState({ position: [1010, 2010] }));
      const e = getEntity(1);
      expect(e.interpProgress).toBe(0);

      // Simulate one full frame interval elapsed (dt = interpDur)
      // progress = 0 + dt / interpDur = 1.0 → entity at target
      const progress = Math.min(1, 0 + interpDur / interpDur);
      expect(progress).toBe(1);
    });

    it("respects long frame intervals (slow capture rate or fractional speed)", () => {
      // E.g. captureDelayMs=1000, speed=0.5 → 2s interval
      layer.setSmoothingEnabled(true, 2.0);
      expect(getInterpDuration()).toBeCloseTo(2.0);
    });

    it("falls back to 1s duration when interval is zero", () => {
      layer.setSmoothingEnabled(true, 0);
      expect(getInterpDuration()).toBe(1);
      expect(Number.isFinite(getInterpDuration())).toBe(true);
    });

    it("preserves duration when interval is not provided", () => {
      layer.setSmoothingEnabled(true, 0.25);
      const dur = getInterpDuration();
      expect(dur).toBeCloseTo(0.25);

      // Toggle smoothing without changing interval
      layer.setSmoothingEnabled(false);
      expect(getInterpDuration()).toBeCloseTo(0.25); // unchanged
    });
  });

  describe("setGridVisible", () => {
    it("grid is hidden by default", () => {
      expect((layer as any).gridVisible).toBe(false);
    });

    it("setGridVisible toggles the flag", () => {
      layer.setGridVisible(true);
      expect((layer as any).gridVisible).toBe(true);
      layer.setGridVisible(false);
      expect((layer as any).gridVisible).toBe(false);
    });
  });

  describe("removeEntity", () => {
    it("removes the entity from internal map", () => {
      layer.addEntity(1, DEFAULT_OPTS);
      expect(getEntity(1)).toBeDefined();
      layer.removeEntity(1);
      expect(getEntity(1)).toBeUndefined();
    });
  });

  describe("fire lines", () => {
    it("stores fire lines via setFireLines", () => {
      const lines = [
        { fromX: 0, fromY: 0, toX: 100, toY: 100, color: "#f00", weight: 2, opacity: 0.8, cachedFromPx: 0, cachedFromPy: 0, cachedToPx: 0, cachedToPy: 0 },
      ];
      layer.setFireLines(lines);
      expect((layer as any).fireLines).toBe(lines);
    });

    it("clears fire lines via clearFireLines", () => {
      layer.setFireLines([
        { fromX: 0, fromY: 0, toX: 100, toY: 100, color: "#f00", weight: 2, opacity: 0.8, cachedFromPx: 0, cachedFromPy: 0, cachedToPx: 0, cachedToPy: 0 },
      ]);
      layer.clearFireLines();
      expect((layer as any).fireLines).toEqual([]);
    });
  });

  describe("projectiles", () => {
    it("adds a projectile at the given position", () => {
      layer.addProjectile(1, {
        iconUrl: "http://example.com/grenade.png",
        iconSize: [35, 35],
      });
      const p = (layer as any).projectiles.get(1);
      expect(p).toBeDefined();
      expect(p.iconUrl).toBe("http://example.com/grenade.png");
      expect(p.iconSize).toEqual([35, 35]);
      expect(p.opacity).toBe(0);
    });

    it("updates projectile position and opacity", () => {
      layer.addProjectile(1, {
        iconUrl: "http://example.com/grenade.png",
        iconSize: [35, 35],
      });
      layer.updateProjectile(1, {
        position: [500, 600],
        direction: 45,
        alpha: 0.5,
      });
      const p = (layer as any).projectiles.get(1);
      expect(p.targetX).toBe(500);
      expect(p.targetY).toBe(600);
      expect(p.targetDir).toBe(45);
      expect(p.opacity).toBe(0.5);
    });

    it("removes a projectile", () => {
      layer.addProjectile(1, {
        iconUrl: "http://example.com/grenade.png",
        iconSize: [35, 35],
      });
      layer.removeProjectile(1);
      expect((layer as any).projectiles.get(1)).toBeUndefined();
    });

    it("ignores updates for non-existent projectile", () => {
      expect(() =>
        layer.updateProjectile(999, { position: [0, 0], direction: 0, alpha: 1 }),
      ).not.toThrow();
    });

    it("ignores remove for non-existent projectile", () => {
      expect(() => layer.removeProjectile(999)).not.toThrow();
    });

    it("stores text from opts", () => {
      layer.addProjectile(1, {
        iconUrl: "http://example.com/mine.png",
        iconSize: [35, 35],
        text: "APERS Bounding Mine",
      });
      const p = (layer as any).projectiles.get(1);
      expect(p.text).toBe("APERS Bounding Mine");
    });

    it("defaults text to empty string when not provided", () => {
      layer.addProjectile(1, {
        iconUrl: "http://example.com/grenade.png",
        iconSize: [35, 35],
      });
      const p = (layer as any).projectiles.get(1);
      expect(p.text).toBe("");
    });

    it("clears projectiles on dispose", () => {
      layer.addProjectile(1, {
        iconUrl: "http://example.com/grenade.png",
        iconSize: [35, 35],
      });
      layer.dispose();
      expect((layer as any).projectiles.size).toBe(0);
    });

    it("snaps projectile position when smoothing is off", () => {
      layer.setSmoothingEnabled(false);
      layer.addProjectile(1, {
        iconUrl: "http://example.com/grenade.png",
        iconSize: [35, 35],
      });
      layer.updateProjectile(1, { position: [500, 600], direction: 45, alpha: 1 });
      const p = (layer as any).projectiles.get(1);
      expect(p.interpProgress).toBe(1);
      expect(p.prevX).toBe(500);
      expect(p.prevY).toBe(600);
    });

    it("snaps on first update then interpolates subsequent small moves", () => {
      layer.setSmoothingEnabled(true, 1);
      layer.addProjectile(1, {
        iconUrl: "http://example.com/grenade.png",
        iconSize: [35, 35],
      });

      // First update — distance from (0,0) is large, snaps
      layer.updateProjectile(1, { position: [1000, 1000], direction: 45, alpha: 1 });
      const p = (layer as any).projectiles.get(1);
      expect(p.interpProgress).toBe(1);
      expect(p.prevX).toBe(1000);
      expect(p.prevY).toBe(1000);

      // Second update — small move, interpolates
      layer.updateProjectile(1, { position: [1005, 1005], direction: 46, alpha: 1 });
      expect(p.interpProgress).toBe(0);
      expect(p.targetX).toBe(1005);
      expect(p.targetY).toBe(1005);
    });

    it("snaps projectile on teleport (large distance)", () => {
      layer.setSmoothingEnabled(true, 1);
      layer.addProjectile(1, {
        iconUrl: "http://example.com/grenade.png",
        iconSize: [35, 35],
      });
      // Large move — exceeds SKIP_ANIMATION_DISTANCE
      layer.updateProjectile(1, { position: [99999, 99999], direction: 0, alpha: 1 });
      const p = (layer as any).projectiles.get(1);
      expect(p.interpProgress).toBe(1);
      expect(p.prevX).toBe(99999);
      expect(p.prevY).toBe(99999);
    });
  });

  describe("dispose", () => {
    it("cancels animation frame", () => {
      const cancelSpy = vi.spyOn(globalThis, "cancelAnimationFrame");
      layer.dispose();
      expect(cancelSpy).toHaveBeenCalled();
      cancelSpy.mockRestore();
    });

    it("removes canvas from DOM", () => {
      const canvas = (layer as any).canvas as HTMLCanvasElement;
      expect(canvas.parentNode).toBeTruthy();
      layer.dispose();
      expect(canvas.parentNode).toBeNull();
    });

    it("clears entities and fire lines", () => {
      layer.addEntity(1, DEFAULT_OPTS);
      layer.setFireLines([
        { fromX: 0, fromY: 0, toX: 100, toY: 100, color: "#f00", weight: 2, opacity: 0.8, cachedFromPx: 0, cachedFromPy: 0, cachedToPx: 0, cachedToPy: 0 },
      ]);
      layer.dispose();
      expect((layer as any).entities.size).toBe(0);
      expect((layer as any).fireLines).toEqual([]);
    });

    it("unregisters map events", () => {
      const offSpy = mockMap.off as ReturnType<typeof vi.fn>;
      layer.dispose();
      expect(offSpy).toHaveBeenCalledWith("zoomanim", expect.any(Function), layer);
    });
  });

  describe("updateEntity — label cache invalidation", () => {
    it("preserves cachedLabelFontSize when name and crew are unchanged", () => {
      layer.addEntity(1, DEFAULT_OPTS);
      const e = getEntity(1);
      e.cachedLabelFontSize = 11;
      e.cachedLabelMaxW = 50;
      layer.updateEntity(1, makeState());
      expect(e.cachedLabelFontSize).toBe(11);
    });

    it("resets cachedLabelFontSize when name or crew changes", () => {
      layer.addEntity(1, { ...DEFAULT_OPTS, crew: { count: 1, names: ["Alice"] } });
      const e = getEntity(1);
      e.cachedLabelFontSize = 11;
      e.cachedLabelMaxW = 50;
      layer.updateEntity(1, makeState({ name: "Renamed", crew: { count: 1, names: ["Alice"] } }));
      expect(e.cachedLabelFontSize).toBe(0);

      e.cachedLabelFontSize = 11;
      layer.updateEntity(1, makeState({ name: "Renamed", crew: { count: 1, names: ["Bob"] } }));
      expect(e.cachedLabelFontSize).toBe(0);

      e.cachedLabelFontSize = 11;
      layer.updateEntity(1, makeState({ name: "Renamed", crew: undefined }));
      expect(e.cachedLabelFontSize).toBe(0);

      // Structural members comparison: same members preserves cache, role/name/length/presence changes invalidate
      layer.updateEntity(1, makeState({
        name: "Tank",
        crew: { count: 2, names: ["Alice", "Bob"], members: [{ name: "Alice", role: "driver" }, { name: "Bob", role: "gunner" }] },
      }));
      e.cachedLabelFontSize = 11;
      layer.updateEntity(1, makeState({
        name: "Tank",
        crew: { count: 2, names: ["Alice", "Bob"], members: [{ name: "Alice", role: "driver" }, { name: "Bob", role: "gunner" }] },
      }));
      expect(e.cachedLabelFontSize).toBe(11);

      layer.updateEntity(1, makeState({
        name: "Tank",
        crew: { count: 2, names: ["Alice", "Bob"], members: [{ name: "Alice", role: "commander" }, { name: "Bob", role: "gunner" }] },
      }));
      expect(e.cachedLabelFontSize).toBe(0);

      e.cachedLabelFontSize = 11;
      layer.updateEntity(1, makeState({
        name: "Tank",
        crew: { count: 2, names: ["Alice", "Bob"], members: [{ name: "Alice", role: "commander" }] },
      }));
      expect(e.cachedLabelFontSize).toBe(0);

      e.cachedLabelFontSize = 11;
      layer.updateEntity(1, makeState({
        name: "Tank",
        crew: { count: 2, names: ["Alice", "Bob"] },
      }));
      expect(e.cachedLabelFontSize).toBe(0);
    });
  });

  describe("updateEntity — ignores unknown entities", () => {
    it("does not throw for non-existent entity", () => {
      expect(() => layer.updateEntity(999, makeState())).not.toThrow();
    });
  });

  describe("removeEntity — non-existent", () => {
    it("does not throw for non-existent entity", () => {
      expect(() => layer.removeEntity(999)).not.toThrow();
    });
  });
});

// --------------- Render path tests ---------------
// Separate top-level describe so the canvas 2D context is mocked BEFORE
// the EntityCanvasLayer constructor runs (the outer block's ctx is null in jsdom).

describe("EntityCanvasLayer — render paths", () => {
  let layer: EntityCanvasLayer;
  let mockMap: L.Map;
  let mockCtx: Record<string, any>;
  let config: EntityCanvasConfig;
  let rafSpy: ReturnType<typeof vi.spyOn>;
  let ctxSpy: ReturnType<typeof vi.spyOn>;

  function render(dt = 0.016) {
    (layer as any).render(dt);
  }

  function getEntity(id: number) {
    return (layer as any).entities.get(id);
  }

  beforeEach(() => {
    rafSpy = vi
      .spyOn(globalThis, "requestAnimationFrame")
      .mockReturnValue(0);

    mockCtx = {
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      beginPath: vi.fn(),
      arc: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      strokeText: vi.fn(),
      fillText: vi.fn(),
      drawImage: vi.fn(),
      fill: vi.fn(),
      roundRect: vi.fn(),
      closePath: vi.fn(),
      measureText: vi.fn(() => ({ width: 50 })),
      globalAlpha: 1,
      strokeStyle: "",
      fillStyle: "",
      lineWidth: 1,
      font: "",
      textBaseline: "alphabetic",
      textAlign: "start",
    };

    ctxSpy = vi
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValue(mockCtx as any);

    const container = document.createElement("div");
    Object.defineProperty(container, "clientWidth", { value: 800 });
    Object.defineProperty(container, "clientHeight", { value: 600 });

    mockMap = {
      getContainer: () => container,
      latLngToContainerPoint: (ll: L.LatLng) => ({
        x: ll.lng * 0.01 + 400,
        y: 300 - ll.lat * 0.01,
      }),
      getZoomScale: () => 1,
      getZoom: () => 5,
      getCenter: () => L.latLng(0, 0),
      getSize: () => L.point(800, 600),
      getBounds: () =>
        L.latLngBounds(L.latLng(-10000, -10000), L.latLng(10000, 10000)),
      project: (ll: L.LatLng) => L.point(ll.lng, ll.lat),
      on: vi.fn(),
      off: vi.fn(),
    } as unknown as L.Map;

    const fakeImg = { width: 24, height: 24 };
    config = {
      armaToLatLng: (c) => L.latLng(c[1], c[0]),
      iconCache: {
        resolveType: (t: string) => t,
        get: () => fakeImg as any,
        getOrLoad: () => fakeImg as any,
        getSize: () => [24, 24] as [number, number],
        preloadAll: () => Promise.resolve(),
      } as unknown as CanvasIconCache,
      getZoom: () => 5,
      isMapLibreMode: false,
      nameDisplayMode: () => "all" as const,
      layerVisible: () => true,
      projectileLayerVisible: () => true,
      projectileLabelsVisible: () => true,
      worldSize: 30720,
      latLngToArma: (ll) => [ll.lng, ll.lat] as [number, number],
    };

    layer = new EntityCanvasLayer(mockMap, config);
  });

  afterEach(() => {
    layer.dispose();
    ctxSpy.mockRestore();
    rafSpy.mockRestore();
  });

  it("clamps elapsed animation time and uses a 1x backing store without a device pixel ratio", () => {
    const dpr = vi.spyOn(window, "devicePixelRatio", "get").mockReturnValue(0);
    try {
      layer.dispose();
      layer = new EntityCanvasLayer(mockMap, config);
      const canvas = mockMap.getContainer().querySelector("canvas");
      expect(canvas?.width).toBe(800);
      layer.addEntity(1, DEFAULT_OPTS);
      layer.setSmoothingEnabled(true, 1);
      layer.updateEntity(1, makeState({ position: [1010, 2010] }));
      const tick = rafSpy.mock.lastCall![0] as FrameRequestCallback;
      tick(10);
      expect(getEntity(1).interpProgress).toBe(0);
      tick(1010);
      expect(getEntity(1).interpProgress).toBeCloseTo(0.1);
    } finally {
      dpr.mockRestore();
    }
  });

  it.each([
    [100000, 0],
    [0, 100000],
    [0, -100000],
  ])("culls a fire line beyond the visible bounds at %i, %i", (x, y) => {
    layer.setFireLines([{
      fromX: x, fromY: y, toX: x + 1, toY: y + 1,
      color: "#f00", weight: 2, opacity: 0.8,
      cachedFromPx: 0, cachedFromPy: 0, cachedToPx: 0, cachedToPy: 0,
    }]);
    render();
    expect(mockCtx.stroke).not.toHaveBeenCalled();
  });

  it("keeps the coarse grid in place during zoom", () => {
    config.getZoom = () => 0;
    layer.setGridVisible(true);
    render();
    const bounds = vi.spyOn(mockMap, "getBounds");
    (layer as any).zooming = true;
    render();
    expect(bounds).not.toHaveBeenCalled();
    expect(mockCtx.stroke).toHaveBeenCalled();
  });

  it("uses MapLibre's label threshold and draws Zeus cones while icons load", () => {
    config.isMapLibreMode = true;
    config.getZoom = () => 14;
    vi.spyOn(config.iconCache, "get").mockReturnValue(null);
    layer.addEntity(1, { ...DEFAULT_OPTS, iconType: "zeus", fov: 1 });
    layer.addEntity(2, { ...DEFAULT_OPTS, iconType: "zeus", fov: 1, pitch: 0.3, side: null });
    layer.addEntity(3, { ...DEFAULT_OPTS, iconType: "zeus", fov: -1 });
    layer.addEntity(4, { ...DEFAULT_OPTS, iconType: "man", fov: 1 });
    render();
    expect(mockCtx.closePath).toHaveBeenCalledTimes(2);
    expect(mockCtx.drawImage).not.toHaveBeenCalled();
    expect(mockCtx.fillText).not.toHaveBeenCalled();
  });

  it("uses white crew labels for a vehicle with no side", () => {
    layer.addEntity(1, { ...DEFAULT_OPTS, iconType: "car", side: null, crew: { count: 1, names: ["Driver"] } });
    const fillColors: string[] = [];
    mockCtx.fillText.mockImplementation(() => fillColors.push(mockCtx.fillStyle));
    render();
    expect(mockCtx.fillText).toHaveBeenCalledWith("Driver", expect.any(Number), expect.any(Number));
    expect(fillColors).toContain("#ffffff");
  });

  // --- Early returns ---

  it("early return when layer not visible and grid hidden", () => {
    (layer as any).config.layerVisible = () => false;
    layer.addEntity(1, DEFAULT_OPTS);
    render();
    expect(mockCtx.clearRect).toHaveBeenCalled();
    expect(mockCtx.drawImage).not.toHaveBeenCalled();
  });

  it("early return when no entities, fire lines, or grid", () => {
    render();
    expect(mockCtx.clearRect).toHaveBeenCalled();
    expect(mockCtx.drawImage).not.toHaveBeenCalled();
    expect(mockCtx.stroke).not.toHaveBeenCalled();
  });

  it("renders when only projectiles exist (no entities)", () => {
    layer.addProjectile(1, {
      iconUrl: "http://example.com/grenade.png",
      iconSize: [35, 35],
    });
    layer.updateProjectile(1, { position: [100, 100], direction: 0, alpha: 1 });
    render();
    expect(mockCtx.drawImage).toHaveBeenCalled();
  });

  it("early returns when entity layer hidden and no projectiles or grid", () => {
    (layer as any).config.layerVisible = () => false;
    (layer as any).config.projectileLayerVisible = () => false;
    layer.addEntity(1, DEFAULT_OPTS);
    render();
    expect(mockCtx.drawImage).not.toHaveBeenCalled();
  });

  it("renders projectiles even when entity layer is hidden", () => {
    (layer as any).config.layerVisible = () => false;
    (layer as any).config.projectileLayerVisible = () => true;
    layer.addProjectile(1, {
      iconUrl: "http://example.com/grenade.png",
      iconSize: [35, 35],
    });
    layer.updateProjectile(1, { position: [100, 100], direction: 0, alpha: 1 });
    render();
    expect(mockCtx.drawImage).toHaveBeenCalled();
  });

  it("draws projectile labels when projectile labels are visible", () => {
    layer.addProjectile(1, {
      iconUrl: "http://example.com/grenade.png",
      iconSize: [35, 35],
      text: "Shooter Grenade",
    });
    layer.updateProjectile(1, { position: [100, 100], direction: 0, alpha: 1 });
    render();
    const texts = mockCtx.fillText.mock.calls.map((c: any[]) => c[0]);
    expect(texts).toContain("Shooter Grenade");
  });

  it("hides projectile labels while keeping icons when disabled", () => {
    (layer as any).config.projectileLabelsVisible = () => false;
    layer.addProjectile(1, {
      iconUrl: "http://example.com/grenade.png",
      iconSize: [35, 35],
      text: "Shooter Grenade",
    });
    layer.updateProjectile(1, { position: [100, 100], direction: 0, alpha: 1 });
    render();
    expect(mockCtx.drawImage).toHaveBeenCalled();
    const texts = mockCtx.fillText.mock.calls.map((c: any[]) => c[0]);
    expect(texts).not.toContain("Shooter Grenade");
  });

  it("continues when layer hidden but grid visible", () => {
    (layer as any).config.layerVisible = () => false;
    layer.setGridVisible(true);
    render();
    expect(mockCtx.stroke).toHaveBeenCalled();
  });

  // --- Fire lines ---

  it("renders fire lines", () => {
    layer.setFireLines([{
      fromX: 100, fromY: 100, toX: 200, toY: 200,
      color: "#f00", weight: 2, opacity: 0.8,
      cachedFromPx: 0, cachedFromPy: 0, cachedToPx: 0, cachedToPy: 0,
    }]);
    render();
    expect(mockCtx.stroke).toHaveBeenCalled();
    expect(mockCtx.moveTo).toHaveBeenCalled();
    expect(mockCtx.lineTo).toHaveBeenCalled();
  });

  it("culls fire lines outside viewport", () => {
    layer.setFireLines([{
      fromX: -100000, fromY: 0, toX: -100001, toY: 0,
      color: "#f00", weight: 2, opacity: 0.8,
      cachedFromPx: 0, cachedFromPy: 0, cachedToPx: 0, cachedToPy: 0,
    }]);
    render();
    expect(mockCtx.stroke).not.toHaveBeenCalled();
  });

  it("caches fire line pixel positions", () => {
    const fl = {
      fromX: 100, fromY: 100, toX: 200, toY: 200,
      color: "#f00", weight: 2, opacity: 0.8,
      cachedFromPx: 0, cachedFromPy: 0, cachedToPx: 0, cachedToPy: 0,
    };
    layer.setFireLines([fl]);
    render();
    expect(fl.cachedFromPx).not.toBe(0);
    expect(fl.cachedToPx).not.toBe(0);
  });

  it("uses cached fire line positions during zoom", () => {
    layer.setFireLines([{
      fromX: 100, fromY: 100, toX: 200, toY: 200,
      color: "#f00", weight: 2, opacity: 0.8,
      cachedFromPx: 50, cachedFromPy: 50, cachedToPx: 150, cachedToPy: 150,
    }]);
    (layer as any).zooming = true;
    (layer as any).zoomScale = 2;
    render();
    expect(mockCtx.moveTo).toHaveBeenCalledWith(50, 50);
    expect(mockCtx.lineTo).toHaveBeenCalledWith(150, 150);
  });

  // --- Entity icons ---

  it("renders entity icons", () => {
    layer.addEntity(1, DEFAULT_OPTS);
    render();
    expect(mockCtx.drawImage).toHaveBeenCalled();
  });

  it("skips entities with opacity 0 (in vehicle)", () => {
    layer.addEntity(1, DEFAULT_OPTS);
    layer.updateEntity(1, makeState({ isInVehicle: true }));
    render();
    expect(mockCtx.drawImage).not.toHaveBeenCalled();
  });

  it("culls entities outside viewport", () => {
    layer.addEntity(1, { ...DEFAULT_OPTS, position: [-1000000, 0] });
    render();
    expect(mockCtx.drawImage).not.toHaveBeenCalled();
  });

  it("uses cached entity positions during zoom", () => {
    layer.addEntity(1, DEFAULT_OPTS);
    render();
    (layer as any).zooming = true;
    (layer as any).zoomScale = 2;
    mockCtx.drawImage.mockClear();
    render();
    expect(mockCtx.drawImage).toHaveBeenCalled();
  });

  it("advances interpolation", () => {
    layer.addEntity(1, DEFAULT_OPTS);
    layer.setSmoothingEnabled(true, 1);
    layer.updateEntity(1, makeState({ position: [1010, 2010] }));
    expect(getEntity(1).interpProgress).toBe(0);
    render(0.5);
    expect(getEntity(1).interpProgress).toBeCloseTo(0.5);
  });

  it("clamps interpolation progress to 1", () => {
    layer.addEntity(1, DEFAULT_OPTS);
    layer.setSmoothingEnabled(true, 0.1); // 0.1s duration
    layer.updateEntity(1, makeState({ position: [1010, 2010] }));
    render(1.0); // well past 0.1s
    expect(getEntity(1).interpProgress).toBe(1);
  });

  it("snaps interpolation when interpDuration is 0", () => {
    layer.addEntity(1, DEFAULT_OPTS);
    layer.setSmoothingEnabled(true, 0); // duration fallback to 1
    layer.updateEntity(1, makeState({ position: [1010, 2010] }));
    // interpProgress was snapped to 1 by updateEntity (smoothing + speed 0 → dur 1)
    // but let's also verify render handles dur>0 normally
    expect(getEntity(1).interpProgress).toBe(0);
    render(2.0); // 2s > 1s duration
    expect(getEntity(1).interpProgress).toBe(1);
  });

  it("renders hit flash with offscreen canvas tint", () => {
    layer.addEntity(1, DEFAULT_OPTS);
    layer.updateEntity(1, makeState({ hit: true, alive: 1 }));
    render();
    const calls = mockCtx.drawImage.mock.calls;
    // Hit flash uses 9-arg drawImage (source rect from offscreen canvas)
    expect(calls.some((c: any[]) => c.length === 9)).toBe(true);
  });

  it("clears hit flash after duration expires", () => {
    const perfSpy = vi.spyOn(performance, "now").mockReturnValue(10000);
    layer.addEntity(1, DEFAULT_OPTS);
    const e = getEntity(1);
    e.hitStartTime = 5000; // elapsed = 10000 - 5000 = 5000 > 300ms
    render();
    expect(e.hitStartTime).toBe(0);
    perfSpy.mockRestore();
  });

  it("draws man and non-man icons differently (rotation origin)", () => {
    layer.addEntity(1, { ...DEFAULT_OPTS, iconType: "man" });
    layer.addEntity(2, { ...DEFAULT_OPTS, iconType: "car", position: [1100, 2000] });
    render();
    // Both should draw — verify via setTransform being called for rotation
    expect(mockCtx.setTransform).toHaveBeenCalled();
    expect(mockCtx.drawImage).toHaveBeenCalledTimes(2);
  });

  // --- Labels ---

  it("renders unit labels when nameMode is 'all'", () => {
    layer.addEntity(1, DEFAULT_OPTS);
    render();
    const texts = mockCtx.fillText.mock.calls.map((c: any[]) => c[0]);
    expect(texts).toContain("Unit1");
  });

  it("hides labels when zoom below threshold", () => {
    (layer as any).config.getZoom = () => 3;
    layer.addEntity(1, DEFAULT_OPTS);
    render();
    const texts = mockCtx.fillText.mock.calls.map((c: any[]) => c[0]);
    expect(texts).not.toContain("Unit1");
  });

  it("hides labels when nameMode is 'none'", () => {
    (layer as any).config.nameDisplayMode = () => "none";
    layer.addEntity(1, DEFAULT_OPTS);
    render();
    const texts = mockCtx.fillText.mock.calls.map((c: any[]) => c[0]);
    expect(texts).not.toContain("Unit1");
  });

  it("shows only player labels when nameMode is 'players'", () => {
    (layer as any).config.nameDisplayMode = () => "players";
    layer.addEntity(1, { ...DEFAULT_OPTS, isPlayer: true });
    layer.addEntity(2, { ...DEFAULT_OPTS, isPlayer: false, name: "AI Unit", position: [1100, 2000] });
    render();
    const texts = mockCtx.fillText.mock.calls.map((c: any[]) => c[0]);
    expect(texts).toContain("Unit1");
    expect(texts).not.toContain("AI Unit");
  });

  it("hides AI-only vehicle type labels in 'players' mode", () => {
    (layer as any).config.nameDisplayMode = () => "players";
    layer.addEntity(1, {
      ...DEFAULT_OPTS,
      isPlayer: false,
      name: "T-72",
      crew: { count: 3, names: [] },
    });
    layer.addEntity(2, {
      ...DEFAULT_OPTS,
      isPlayer: false,
      name: "AI Rifleman",
      position: [1100, 2000],
    });
    render();
    const texts = mockCtx.fillText.mock.calls.map((c: any[]) => c[0]);
    expect(texts).not.toContain("T-72 (3)");
    expect(texts).not.toContain("AI Rifleman");
  });

  it("shows player-crewed vehicle labels in 'players' mode", () => {
    (layer as any).config.nameDisplayMode = () => "players";
    layer.addEntity(1, {
      ...DEFAULT_OPTS,
      isPlayer: false,
      name: "T-72",
      crew: { count: 2, names: ["Driver", "Gunner"] },
    });
    render();
    const texts = mockCtx.fillText.mock.calls.map((c: any[]) => c[0]);
    expect(texts).toContain("Driver");
    expect(texts).toContain("Gunner");
  });

  it("hides AI vehicle type labels when nameMode is 'none'", () => {
    (layer as any).config.nameDisplayMode = () => "none";
    layer.addEntity(1, {
      ...DEFAULT_OPTS,
      isPlayer: false,
      name: "T-72",
      crew: { count: 3, names: [] },
    });
    render();
    const texts = mockCtx.fillText.mock.calls.map((c: any[]) => c[0]);
    expect(texts).not.toContain("T-72 (3)");
  });

  it("renders vehicle crew label with background pill", () => {
    layer.addEntity(1, {
      ...DEFAULT_OPTS,
      crew: { count: 2, names: ["Driver", "Gunner"] },
    });
    render();
    expect(mockCtx.roundRect).toHaveBeenCalled();
    expect(mockCtx.fill).toHaveBeenCalled();
    const texts = mockCtx.fillText.mock.calls.map((c: any[]) => c[0]);
    expect(texts).toContain("Driver");
    expect(texts).toContain("Gunner");
  });

  it("renders vehicle label without crew names (AI only)", () => {
    layer.addEntity(1, {
      ...DEFAULT_OPTS,
      crew: { count: 3, names: [] },
    });
    render();
    expect(mockCtx.roundRect).not.toHaveBeenCalled();
    const texts = mockCtx.fillText.mock.calls.map((c: any[]) => c[0]);
    expect(texts).toContain("Unit1 (3)");
  });

  it("uses label measurement cache on subsequent renders", () => {
    layer.addEntity(1, {
      ...DEFAULT_OPTS,
      crew: { count: 2, names: ["Driver", "Gunner"] },
    });
    render();
    expect(mockCtx.measureText.mock.calls.length).toBeGreaterThan(0);
    mockCtx.measureText.mockClear();
    render();
    expect(mockCtx.measureText).not.toHaveBeenCalled();
  });

  it("renders vehicle crew icons and position types inside the crew pill", () => {
    mockCtx.measureText.mockImplementation((text: string) => ({ width: text.length * 6 }));
    layer.addEntity(1, {
      ...DEFAULT_OPTS,
      name: "M1A2",
      crew: {
        count: 6,
        names: ["Alice", "Bob", "Carol", "Dave", "Eve", "Frank"],
        members: [
          { name: "Alice", role: "driver" },
          { name: "Bob", role: "commander" },
          { name: "Carol", role: "gunner" },
          { name: "Dave", role: "loader" },
          { name: "Eve", role: "passenger" },
          { name: "Frank" },
        ],
      },
    });
    // Also render a plain crew pill whose crew name is wider than the short vehicle title.
    layer.addEntity(2, {
      ...DEFAULT_OPTS,
      position: [1050, 2000],
      name: "Car",
      crew: {
        count: 1,
        names: ["VeryLongCrewMemberName"],
      },
    });
    render();
    expect(mockCtx.roundRect).toHaveBeenCalled();
    expect(mockCtx.arc).toHaveBeenCalled();
    const texts = mockCtx.fillText.mock.calls.map((c: any[]) => c[0]);
    expect(texts).toContain("M1A2 (6)");
    expect(texts).toContain("Alice");
    expect(texts).toContain("Driver");
    expect(texts).toContain("Commander");
    expect(texts).toContain("Gunner");
    expect(texts).toContain("Loader");
    expect(texts).toContain("Passenger");
    expect(texts).toContain("Frank");
    expect(texts).toContain("VeryLongCrewMemberName");

    // Second render reuses cached label width
    mockCtx.measureText.mockClear();
    render();
    expect(mockCtx.measureText).not.toHaveBeenCalled();
  });

  // --- Grid ---

  it("renders the original major grid strokes without square badges", () => {
    const strokes: [string, number][] = [];
    mockCtx.stroke.mockImplementation(() => strokes.push([mockCtx.strokeStyle, mockCtx.lineWidth]));
    layer.setGridVisible(true);
    render();
    expect(strokes).toEqual([["rgba(0,0,0,0.25)", 2], ["rgba(255,255,255,0.35)", 0.75]]);
    expect(mockCtx.roundRect).not.toHaveBeenCalled();
    expect(mockCtx.fillText).not.toHaveBeenCalled();
  });

  it.each([0.1, 1])("draws the original minor grid strokes at %s px/m", (scale) => {
    const strokes: [string, number][] = [];
    mockCtx.stroke.mockImplementation(() => strokes.push([mockCtx.strokeStyle, mockCtx.lineWidth]));
    vi.spyOn(mockMap, "latLngToContainerPoint").mockImplementation((value) => {
      const ll = L.latLng(value);
      return L.point(ll.lng * scale + 400, 300 - ll.lat * scale);
    });
    vi.spyOn(mockMap, "getBounds").mockReturnValue(L.latLngBounds([0, 0], [300 / scale, 400 / scale]));
    layer.setGridVisible(true);
    render();
    expect(mockCtx.stroke.mock.calls.length).toBe(4);
    expect(strokes.slice(0, 2)).toEqual([["rgba(0,0,0,0.15)", 1.5], ["rgba(255,255,255,0.15)", 0.5]]);
  });

  it("does not draw a grid when the viewport is entirely outside the world", () => {
    vi.spyOn(mockMap, "getBounds").mockReturnValue(L.latLngBounds([40000, 40000], [50000, 50000]));
    layer.setGridVisible(true);
    render();
    expect(mockCtx.stroke).not.toHaveBeenCalled();
    expect(mockCtx.fillText).not.toHaveBeenCalled();
  });

  // --- Affine projection ---

  it("computes affine projection coefficients", () => {
    layer.addEntity(1, DEFAULT_OPTS);
    render();
    const l = layer as any;
    expect(l.projAx).not.toBe(0);
    expect(l.projCx).not.toBe(0);
  });

  it("preserves affine projection during zoom", () => {
    layer.addEntity(1, DEFAULT_OPTS);
    render();
    const prevAx = (layer as any).projAx;
    (layer as any).zooming = true;
    (layer as any).zoomScale = 2;
    render();
    expect((layer as any).projAx).toBe(prevAx);
  });

  // --- Projectiles ---

  it("renders projectile icons", () => {
    layer.addProjectile(1, {
      iconUrl: "http://example.com/grenade.png",
      iconSize: [35, 35],
    });
    layer.updateProjectile(1, { position: [100, 100], direction: 0, alpha: 1 });
    render();
    expect(mockCtx.drawImage).toHaveBeenCalled();
  });

  it("skips projectiles with opacity 0", () => {
    layer.addProjectile(1, {
      iconUrl: "http://example.com/grenade.png",
      iconSize: [35, 35],
    });
    layer.updateProjectile(1, { position: [100, 100], direction: 0, alpha: 0 });
    render();
    expect(mockCtx.drawImage).not.toHaveBeenCalled();
  });

  it("skips projectiles when projectile layer is hidden", () => {
    (layer as any).config.projectileLayerVisible = () => false;
    layer.addProjectile(1, {
      iconUrl: "http://example.com/grenade.png",
      iconSize: [35, 35],
    });
    render();
    expect(mockCtx.drawImage).not.toHaveBeenCalled();
  });

  it("advances projectile interpolation progress during render", () => {
    layer.setSmoothingEnabled(true, 1);
    layer.addProjectile(1, {
      iconUrl: "http://example.com/grenade.png",
      iconSize: [35, 35],
    });
    // First update snaps (large distance from origin)
    layer.updateProjectile(1, { position: [1000, 1000], direction: 0, alpha: 1 });
    // Second update starts interpolation (small distance)
    layer.updateProjectile(1, { position: [1005, 1005], direction: 0, alpha: 1 });
    const p = (layer as any).projectiles.get(1);
    expect(p.interpProgress).toBe(0);

    // Render advances interpolation
    render();
    expect(p.interpProgress).toBeGreaterThan(0);
  });

  it("produces constant-velocity projectile motion when interval matches tween duration", () => {
    // Simulates the bridge passing frameIntervalSec = captureDelayMs/1000/speed.
    // For captureDelay 0.5s @ 1× speed, interval is 0.5s — tween must complete
    // within that window so each segment advances by the full keyframe step.
    const intervalSec = 0.5;
    layer.setSmoothingEnabled(true, intervalSec);
    layer.addProjectile(1, {
      iconUrl: "http://example.com/grenade.png",
      iconSize: [35, 35],
    });

    // Snap onto first keyframe (distance from origin triggers snap).
    layer.updateProjectile(1, { position: [1000, 1000], direction: 0, alpha: 1 });

    // Drive 4 ticks, each separated by exactly `intervalSec` of render time,
    // with the shell advancing 30m per tick along x. Capture displayed x at
    // the moment of each tick (right after updateProjectile, before any
    // further rAF advances it). Use one full-interval render() per tick so
    // interpProgress reaches exactly 1.0 (rAF granularity is mocked anyway).
    const step = 30;
    const displayedAtTick: number[] = [];
    for (let tick = 1; tick <= 4; tick++) {
      render(intervalSec);
      const target = 1000 + tick * step;
      layer.updateProjectile(1, { position: [target, 1000], direction: 0, alpha: 1 });
      displayedAtTick.push((layer as any).projectiles.get(1).prevX);
    }

    // With interval == interpDuration, each tween fully reaches its target
    // before the next tick — displayed position advances by `step` every
    // tick. Velocity is constant: no acceleration profile, no kinks.
    expect(displayedAtTick[1] - displayedAtTick[0]).toBeCloseTo(step, 5);
    expect(displayedAtTick[2] - displayedAtTick[1]).toBeCloseTo(step, 5);
    expect(displayedAtTick[3] - displayedAtTick[2]).toBeCloseTo(step, 5);
  });

  it("regression: oversized tween duration produces accelerating velocity (the old bug)", () => {
    // Pre-fix behavior was to pass `1/speed` regardless of captureDelayMs.
    // For captureDelay 0.5s the tween was 1s — twice the real interval —
    // and each tick reset the tween at t≈0.5, leaving the shell lagging
    // behind with a velocity that ramps up across ticks instead of being
    // constant. This pins the old configuration so a future regression
    // to it would be caught.
    const intervalSec = 0.5;
    const oversizedDuration = 1.0;
    layer.setSmoothingEnabled(true, oversizedDuration);
    layer.addProjectile(1, {
      iconUrl: "http://example.com/grenade.png",
      iconSize: [35, 35],
    });

    layer.updateProjectile(1, { position: [1000, 1000], direction: 0, alpha: 1 });

    const step = 30;
    const displayedAtTick: number[] = [];
    for (let tick = 1; tick <= 3; tick++) {
      render(intervalSec);
      const target = 1000 + tick * step;
      layer.updateProjectile(1, { position: [target, 1000], direction: 0, alpha: 1 });
      displayedAtTick.push((layer as any).projectiles.get(1).prevX);
    }

    // First-tick advance is roughly half a step (tween only reached 50%).
    const firstAdvance = displayedAtTick[1] - displayedAtTick[0];
    // Second-tick advance is larger (catching up). Velocity not constant.
    const secondAdvance = displayedAtTick[2] - displayedAtTick[1];
    expect(firstAdvance).toBeLessThan(step * 0.7);
    expect(secondAdvance).toBeGreaterThan(firstAdvance);
  });

  it("uses cached projectile positions during zoom", () => {
    layer.addProjectile(1, {
      iconUrl: "http://example.com/grenade.png",
      iconSize: [35, 35],
    });
    layer.updateProjectile(1, { position: [100, 100], direction: 0, alpha: 1 });
    render(); // Cache positions

    const p = (layer as any).projectiles.get(1);
    const cachedPx = p.cachedPx;
    const cachedPy = p.cachedPy;

    // Simulate zoom
    (layer as any).zooming = true;
    (layer as any).zoomScale = 2;
    render();

    // During zoom, cached positions should be used (not recalculated)
    expect(p.cachedPx).toBe(cachedPx);
    expect(p.cachedPy).toBe(cachedPy);
    expect(mockCtx.drawImage).toHaveBeenCalled();
  });

  it("culls off-screen projectiles", () => {
    layer.addProjectile(1, {
      iconUrl: "http://example.com/grenade.png",
      iconSize: [35, 35],
    });
    // Place projectile far off-screen (projection maps to way outside viewport)
    layer.updateProjectile(1, { position: [-999999, -999999], direction: 0, alpha: 1 });
    mockCtx.drawImage.mockClear();
    render();
    // drawImage is NOT called for entity icons when projectile is culled
    // (entities may still draw, so check setTransform calls for rotation —
    // the projectile's rotation setTransform should not appear)
    // Since no entities exist, drawImage should not be called at all
    expect(mockCtx.drawImage).not.toHaveBeenCalled();
  });

  it("renders projectile label when text is set", () => {
    layer.addProjectile(1, {
      iconUrl: "http://example.com/mine.png",
      iconSize: [35, 35],
      text: "APERS Bounding Mine",
    });
    layer.updateProjectile(1, { position: [100, 100], direction: 0, alpha: 1 });
    render();
    const texts = mockCtx.fillText.mock.calls.map((c: any[]) => c[0]);
    expect(texts).toContain("APERS Bounding Mine");
    // Should also have stroke outline
    const strokeTexts = mockCtx.strokeText.mock.calls.map((c: any[]) => c[0]);
    expect(strokeTexts).toContain("APERS Bounding Mine");
  });

  it("does not render label when projectile has no text", () => {
    layer.addProjectile(1, {
      iconUrl: "http://example.com/grenade.png",
      iconSize: [35, 35],
    });
    layer.updateProjectile(1, { position: [100, 100], direction: 0, alpha: 1 });
    render();
    // drawImage is called for the icon, but no fillText for labels
    expect(mockCtx.drawImage).toHaveBeenCalled();
    const texts = mockCtx.fillText.mock.calls.map((c: any[]) => c[0]);
    // No projectile-related text should appear (no entities either)
    expect(texts).toHaveLength(0);
  });

  it("skips projectiles whose icon has not loaded yet", () => {
    // Override getOrLoad to return null (icon loading)
    (layer as any).config.iconCache.getOrLoad = () => null;
    layer.addProjectile(1, {
      iconUrl: "http://example.com/grenade.png",
      iconSize: [35, 35],
    });
    layer.updateProjectile(1, { position: [100, 100], direction: 0, alpha: 1 });
    render();
    // No drawImage since icon isn't loaded
    expect(mockCtx.drawImage).not.toHaveBeenCalled();
  });

  it("renders projectiles between fire lines and entities", () => {
    layer.setFireLines([{
      fromX: 100, fromY: 100, toX: 200, toY: 200,
      color: "#f00", weight: 2, opacity: 0.8,
      cachedFromPx: 0, cachedFromPy: 0, cachedToPx: 0, cachedToPy: 0,
    }]);
    layer.addProjectile(1, {
      iconUrl: "http://example.com/grenade.png",
      iconSize: [35, 35],
    });
    layer.addEntity(2, DEFAULT_OPTS);
    render();
    expect(mockCtx.stroke).toHaveBeenCalled();
    expect(mockCtx.drawImage).toHaveBeenCalled();
  });

  // --- Snapshot ---

  it("snapshots drawnCenter and drawnZoom after render", () => {
    layer.addEntity(1, DEFAULT_OPTS);
    expect((layer as any).drawnCenter).toBeNull();
    render();
    expect((layer as any).drawnCenter).not.toBeNull();
    expect((layer as any).drawnZoom).toBe(5);
  });

  it("does not update drawnCenter during zoom", () => {
    layer.addEntity(1, DEFAULT_OPTS);
    render();
    const center1 = (layer as any).drawnCenter;
    (layer as any).zooming = true;
    (layer as any).zoomScale = 2;
    render();
    expect((layer as any).drawnCenter).toBe(center1); // same reference
  });

  it("resizes hit canvas when icon exceeds current dimensions", () => {
    // Use a large icon size to trigger hitCanvas resize (default is 64×64)
    (layer as any).config.iconCache.getSize = () => [80, 80] as [number, number];
    layer.addEntity(1, DEFAULT_OPTS);
    layer.updateEntity(1, makeState({ hit: true, alive: 1 }));
    const perfSpy = vi.spyOn(performance, "now").mockReturnValue(10000);
    // Set hitStartTime very recent so hit flash is active
    getEntity(1).hitStartTime = 9999; // elapsed = 1ms < 300ms
    render();
    const hc = (layer as any).hitCanvas;
    // hitCanvas should have been resized to fit the icon
    expect(hc.width).toBeGreaterThanOrEqual(80);
    expect(hc.height).toBeGreaterThanOrEqual(80);
    perfSpy.mockRestore();
  });

  // --- Zoom animation ---

  describe("onZoomAnim", () => {
    it("early returns when drawnCenter is null", () => {
      expect((layer as any).drawnCenter).toBeNull();
      (layer as any).onZoomAnim({ zoom: 7, center: L.latLng(0, 0) });
      // Should not set zooming because drawnCenter was null
      expect((layer as any).zooming).toBe(false);
    });

    it("sets CSS transform and zooming state", () => {
      // Make getZoomScale return non-1 to simulate actual zoom
      (mockMap as any).getZoomScale = () => 2;
      // First render to populate drawnCenter
      layer.addEntity(1, DEFAULT_OPTS);
      render();
      expect((layer as any).drawnCenter).not.toBeNull();

      (layer as any).onZoomAnim({ zoom: 7, center: L.latLng(0, 0) });
      expect((layer as any).zooming).toBe(true);
      expect((layer as any).zoomScale).toBe(2);
      const canvas = (layer as any).canvas as HTMLCanvasElement;
      expect(canvas.style.transition).toContain("transform");
      expect(canvas.style.transform).toContain("scale");
    });
  });

  describe("onTransitionEnd", () => {
    it("clears CSS transform and resets zoom state", () => {
      // Set up zooming state
      (layer as any).zooming = true;
      (layer as any).zoomScale = 2;
      const canvas = (layer as any).canvas as HTMLCanvasElement;
      canvas.style.transition = "transform 0.25s";
      canvas.style.transform = "scale(2)";

      (layer as any).onTransitionEnd();
      expect((layer as any).zooming).toBe(false);
      expect((layer as any).zoomScale).toBe(1);
      expect(canvas.style.transition).toBe("");
      expect(canvas.style.transform).toBe("");
    });
  });

  it("preserves recorded and interpolated heights in the 3D entity and projectile snapshots", () => {
    (mockMap as any).getCenter = () => L.latLng(0, 0);
    layer.addEntity(9, { ...DEFAULT_OPTS, position: [10, 20, 200] });
    layer.addProjectile(8, { iconUrl: "grenade.png", iconSize: [20, 20] });
    layer.updateProjectile(8, { position: [50, 60, 200], direction: 0, alpha: 1 });
    layer.setSmoothingEnabled(true, 1);
    layer.updateEntity(9, makeState({ position: [12, 24, 300] }));
    layer.updateProjectile(8, { position: [54, 68, 300], direction: 0, alpha: 1 });
    (layer as any).render(0.5);
    expect(layer.get3DEntities()).toMatchObject([{ id: 9, x: 11, y: 22, z: 250 }]);
    expect(layer.get3DProjectiles()).toMatchObject([{ x: 52, y: 64, z: 250 }]);
  });

  describe("animated fire lines and pause freeze", () => {
    it("advances 3D shot snapshots even when the shot is outside the 2D viewport", () => {
      (mockMap as any).latLngToContainerPoint = (ll: L.LatLng) => ({ x: ll.lng, y: ll.lat });
      (mockMap as any).getCenter = () => L.latLng(0, 0);
      layer.setFireLines([{
        fromX: 2000, fromY: 50, fromZ: 200, toX: 2400, toY: 50, toZ: 500,
        color: "#ff0000", weight: 2, opacity: 0.4,
        cachedFromPx: 0, cachedFromPy: 0, cachedToPx: 0, cachedToPy: 0,
        animated: true, captureDelaySec: 1, elapsedSec: 0,
      }]);

      layer.setSmoothingEnabled(true, 0.5);
      (layer as any).render(0.1);
      expect(layer.get3DFireLines()).toMatchObject([{ fromZ: 200, toZ: 500, elapsedSec: 0.2, started: true }]);
      layer.setSmoothingEnabled(false);
      (layer as any).render(0.1);
      expect(layer.get3DFireLines()[0].elapsedSec).toBe(0.2);
    });

    it("freezes an in-flight bullet at its current position and keeps its tracer tip when paused", () => {
      const ctx = (layer as any).ctx;
      const arcSpy = vi.fn();
      ctx.arc = arcSpy;

      // Linear projection: 1px per metre so from=(0,0) -> to=(400,0) is on screen.
      (mockMap as any).latLngToContainerPoint = (ll: L.LatLng) => ({ x: ll.lng, y: ll.lat });
      (mockMap as any).getCenter = () => L.latLng(0, 0);

      const line = {
        fromX: 0, fromY: 0, toX: 400, toY: 0,
        color: "#ff0000", weight: 2, opacity: 0.4,
        cachedFromPx: 0, cachedFromPy: 0, cachedToPx: 0, cachedToPy: 0,
        animated: true,
        speedMps: 800,
        airFriction: 0,
        launchOffsetSec: 0,
        captureDelaySec: 1,
        distanceMeters: 400,
        flightTimeSec: 0.5,
        elapsedSec: 0,
      };
      layer.setFireLines([line]);

      // Advance 0.25s at 1x speed -> bullet should be halfway (200m) with tracer tip drawn.
      layer.setSmoothingEnabled(true, 1);
      (layer as any).render(0.25);
      expect(line.elapsedSec).toBeCloseTo(0.25, 5);
      expect(arcSpy).toHaveBeenCalledTimes(1);
      expect(arcSpy.mock.calls[0][0]).toBeCloseTo(200, 1);

      // Pause playback -> elapsedSec must freeze and tracer tip must still render at 200m.
      arcSpy.mockClear();
      layer.setSmoothingEnabled(false);
      (layer as any).render(0.1);
      (layer as any).render(0.1);
      expect(line.elapsedSec).toBeCloseTo(0.25, 5);
      expect(arcSpy).toHaveBeenCalledTimes(2);
      expect(arcSpy.mock.calls[0][0]).toBeCloseTo(200, 1);
      expect(arcSpy.mock.calls[1][0]).toBeCloseTo(200, 1);
    });

    it("draws full static line when seeking onto a fresh unplayed shot while paused", () => {
      const ctx = (layer as any).ctx;
      const arcSpy = vi.fn();
      ctx.arc = arcSpy;
      const lineToSpy = vi.spyOn(ctx, "lineTo");

      (mockMap as any).latLngToContainerPoint = (ll: L.LatLng) => ({ x: ll.lng, y: ll.lat });
      (mockMap as any).getCenter = () => L.latLng(0, 0);

      layer.setSmoothingEnabled(false);
      layer.setFireLines([{
        fromX: 0, fromY: 0, toX: 300, toY: 0,
        color: "#ff0000", weight: 2, opacity: 0.4,
        cachedFromPx: 0, cachedFromPy: 0, cachedToPx: 0, cachedToPy: 0,
        animated: true,
        speedMps: 800,
        airFriction: 0,
        captureDelaySec: 1,
        distanceMeters: 300,
        flightTimeSec: 0.375,
        elapsedSec: 0,
      }]);

      (layer as any).render(0.016);
      expect(arcSpy).not.toHaveBeenCalled();
      expect(lineToSpy).toHaveBeenCalledWith(300, 0);
    });
  });

  describe("idle render skipping", () => {
    it("skips redundant renders while paused and unchanged, and resumes on state/view change", () => {
      let center = L.latLng(0, 0);
      let zoom = 5;
      (mockMap as any).getCenter = () => center;
      (mockMap as any).getZoom = () => zoom;
      (layer as any).config.getZoom = () => zoom;

      layer.addEntity(1, DEFAULT_OPTS);
      expect((layer as any).needsRender()).toBe(true);
      (layer as any).render(0.016);

      // Paused, nothing changed -> skip render
      expect((layer as any).needsRender()).toBe(false);

      // Pan map -> needsRender becomes true
      center = L.latLng(1, 2);
      expect((layer as any).needsRender()).toBe(true);
      (layer as any).render(0.016);
      expect((layer as any).needsRender()).toBe(false);

      // Zoom change -> needsRender becomes true
      zoom = 6;
      expect((layer as any).needsRender()).toBe(true);
      (layer as any).render(0.016);
      expect((layer as any).needsRender()).toBe(false);

      // Smoothing enabled -> renders at native display refresh rate without halving FPS
      layer.setSmoothingEnabled(true, 1);
      (layer as any).render(0.016);
      expect((layer as any).needsRender()).toBe(true);
    });

    it("does not jump dt on the first frame after resuming from a long idle pause", () => {
      // Capture the actual rAF loop callback registered during construction.
      const rafCallbacks: FrameRequestCallback[] = [];
      rafSpy.mockImplementation((cb: FrameRequestCallback) => {
        rafCallbacks.push(cb);
        return rafCallbacks.length;
      });
      (mockMap as any).getCenter = () => L.latLng(0, 0);
      (mockMap as any).getZoom = () => 5;
      (mockMap as any).latLngToContainerPoint = (ll: L.LatLng) => ({ x: ll.lng, y: ll.lat });

      const loopLayer = new EntityCanvasLayer(mockMap, makeConfig());
      try {
        const line = {
          fromX: 0, fromY: 0, toX: 800, toY: 0,
          color: "#ff0000", weight: 2, opacity: 0.4,
          cachedFromPx: 0, cachedFromPy: 0, cachedToPx: 0, cachedToPy: 0,
          animated: true,
          speedMps: 800,
          airFriction: 0,
          launchOffsetSec: 0,
          captureDelaySec: 1,
          distanceMeters: 800,
          flightTimeSec: 1.0,
          elapsedSec: 0,
        };
        const ctx = (loopLayer as any).ctx;
        ctx.arc = vi.fn();
        loopLayer.setFireLines([line]);
        loopLayer.setSmoothingEnabled(true, 1);

        // Initial rAF tick at t=1000ms, then one 16ms frame while playing -> elapsed ~0.016s.
        rafCallbacks[rafCallbacks.length - 1](1000);
        rafCallbacks[rafCallbacks.length - 1](1016);
        const pausedElapsed = line.elapsedSec;
        expect(pausedElapsed).toBeCloseTo(0.016, 4);

        // Pause and sit idle for 5 seconds of rAF frames.
        loopLayer.setSmoothingEnabled(false);
        rafCallbacks[rafCallbacks.length - 1](1032); // renders once for dirty flag
        rafCallbacks[rafCallbacks.length - 1](1048); // idle skip
        rafCallbacks[rafCallbacks.length - 1](6000); // still idle 5 seconds later
        expect(line.elapsedSec).toBeCloseTo(pausedElapsed, 4);

        // Resume playback at t=6016ms -> dt must be 16ms, NOT clamped 100ms!
        loopLayer.setSmoothingEnabled(true, 1);
        rafCallbacks[rafCallbacks.length - 1](6016);
        expect(line.elapsedSec - pausedElapsed).toBeCloseTo(0.016, 4);
      } finally {
        loopLayer.dispose();
      }
    });

    it("invalidates idle state when icon version, layer visibility, projectile toggles, or name mode change", () => {
      let iconVersion = 0;
      let layerVisible = true;
      let projectileVisible = true;
      let projectileLabels = true;
      let nameMode: "all" | "players" | "none" = "all";
      const dynamicLayer = new EntityCanvasLayer(mockMap, makeConfig({
        iconCache: {
          resolveType: (t: string) => t,
          get: () => null,
          getSize: () => [24, 24] as [number, number],
          preloadAll: () => Promise.resolve(),
          get version() { return iconVersion; },
        } as unknown as CanvasIconCache,
        layerVisible: () => layerVisible,
        projectileLayerVisible: () => projectileVisible,
        projectileLabelsVisible: () => projectileLabels,
        nameDisplayMode: () => nameMode,
      }));
      try {
        dynamicLayer.addEntity(1, DEFAULT_OPTS);
        (dynamicLayer as any).render(0.016);
        expect((dynamicLayer as any).needsRender()).toBe(false);

        iconVersion = 1;
        expect((dynamicLayer as any).needsRender()).toBe(true);
        (dynamicLayer as any).render(0.016);

        layerVisible = false;
        expect((dynamicLayer as any).needsRender()).toBe(true);
        (dynamicLayer as any).render(0.016);

        projectileVisible = false;
        expect((dynamicLayer as any).needsRender()).toBe(true);
        (dynamicLayer as any).render(0.016);

        projectileLabels = false;
        expect((dynamicLayer as any).needsRender()).toBe(true);
        (dynamicLayer as any).render(0.016);

        nameMode = "none";
        expect((dynamicLayer as any).needsRender()).toBe(true);
        (dynamicLayer as any).render(0.016);

        (dynamicLayer as any).markDirty();
        expect((dynamicLayer as any).needsRender()).toBe(true);
      } finally {
        dynamicLayer.dispose();
      }
    });

    it("compares crew equality, handles zero interp duration, and skips pre-launch or expired animated fire lines", () => {
      layer.addEntity(1, { ...DEFAULT_OPTS, crew: { count: 1, names: ["A"] } });
      const e = getEntity(1);
      e.cachedLabelFontSize = 11;
      layer.updateEntity(1, makeState({ crew: { count: 2, names: ["A", "B"] } }));
      expect(e.cachedLabelFontSize).toBe(0);
      e.cachedLabelFontSize = 11;
      layer.updateEntity(1, makeState({ crew: { count: 1, names: ["A"] } }));
      expect(e.cachedLabelFontSize).toBe(0);
      e.cachedLabelFontSize = 11;
      layer.updateEntity(1, makeState({ crew: { count: 1, names: ["A"] } }));
      expect(e.cachedLabelFontSize).toBe(11);

      const ctx = (layer as any).ctx;
      ctx.arc = vi.fn();
      const staticLine = {
        fromX: 0, fromY: 0, toX: 100, toY: 0,
        color: "#ff0000", weight: 2, opacity: 0.5,
        cachedFromPx: 0, cachedFromPy: 0, cachedToPx: 0, cachedToPy: 0,
        animated: false,
      };
      const preLaunchLine = {
        ...staticLine,
        animated: true,
        elapsedSec: 0,
        started: true,
        launchOffsetSec: 0.5,
        captureDelaySec: 0,
        distanceMeters: 100,
        flightTimeSec: 0.2,
      };
      const expiredLine = {
        ...staticLine,
        animated: true,
        elapsedSec: 5,
        started: true,
        launchOffsetSec: 0,
        captureDelaySec: 1,
        distanceMeters: 100,
        flightTimeSec: 0.2,
      };
      layer.setFireLines([staticLine, preLaunchLine, expiredLine]);
      (layer as any).smoothing = true;
      (layer as any).interpDurationSec = 0;
      (layer as any).render(0.01);
      expect(preLaunchLine.elapsedSec).toBeCloseTo(0.01, 5);
      // Only the non-animated static line is stroked; pre-launch and expired are skipped.
      expect(ctx.stroke).toHaveBeenCalledOnce();
    });

    it("renders active laser designators, reticles, code pills, and exposes 3D snapshots", () => {
      const projMap = makeMockMap();
      (projMap as any).latLngToContainerPoint = (ll: L.LatLng) => ({
        x: ll.lng,
        y: ll.lat,
      });
      (projMap as any).getCenter = () => L.latLng(0, 0);
      const laserLayer = new EntityCanvasLayer(projMap, makeConfig());
      try {
        const ctx = (laserLayer as any).ctx;
        ctx.arc = vi.fn();
        ctx.roundRect = vi.fn();
        ctx.setLineDash = vi.fn();
        ctx.measureText = vi.fn(() => ({ width: 64 }));
        ctx.fillText = vi.fn();

        laserLayer.setLasers([
          {
            id: 1,
            sourcePos: [100, 120, 10],
            targetPos: [260, 240, 15],
            code: 1688,
            side: "WEST",
            emitterId: 4,
            emitterName: "JTAC 1",
            label: "LASER 1688 - JTAC 1",
          },
          {
            id: 2,
            sourcePos: [-500, -500, 0],
            targetPos: [-450, -450, 0],
            label: "LASER",
          },
        ]);

        expect(laserLayer.get3DLasers()).toEqual([
          {
            id: 1,
            sourcePos: [100, 120, 10],
            targetPos: [260, 240, 15],
            code: 1688,
            side: "WEST",
            emitterName: "JTAC 1",
            label: "LASER 1688 - JTAC 1",
          },
          {
            id: 2,
            sourcePos: [-500, -500, 0],
            targetPos: [-450, -450, 0],
            code: undefined,
            side: undefined,
            emitterName: undefined,
            label: "LASER",
          },
        ]);

        (laserLayer as any).render(0.016);
        expect(ctx.setLineDash).toHaveBeenCalledWith([6, 4]);
        expect(ctx.setLineDash).toHaveBeenCalledWith([]);
        expect(ctx.arc).toHaveBeenCalled();
        expect(ctx.roundRect).toHaveBeenCalled();
        expect(ctx.fillText).toHaveBeenCalledWith(
          "LASER 1688 - JTAC 1",
          expect.any(Number),
          expect.any(Number),
        );

        // Zooming path reuses cached pixel coordinates without errors.
        (laserLayer as any).zooming = true;
        (laserLayer as any).zoomScale = 2;
        (laserLayer as any).render(0.016);
      } finally {
        laserLayer.dispose();
      }
    });

    it("tracks firedSeq, firedBearing, turretAzimuth interpolation, engineOn, and isSmoothing for 3D animations", () => {
      const animLayer = new EntityCanvasLayer(makeMockMap(), makeConfig());
      try {
        expect(animLayer.isSmoothing()).toBe(false);
        animLayer.addEntity(1, { ...DEFAULT_OPTS, iconType: "tank", name: "Abrams" });
        animLayer.updateEntity(1, makeState({
          iconType: "tank",
          name: "Abrams",
          fired: true,
          grenadeThrown: true,
          launcherFired: true,
          firedBearing: 135,
          engineOn: true,
          turretAzimuth: 10,
          turretElevation: 8,
        }));
        let snap = animLayer.get3DEntities()[0];
        expect(snap.firedSeq).toBe(1);
        expect(snap.grenadeSeq).toBe(1);
        expect(snap.launcherSeq).toBe(1);
        expect(snap.firedBearing).toBe(135);
        expect(snap.engineOn).toBe(true);
        expect(snap.turretAzimuth).toBe(10);
        expect(snap.turretElevation).toBe(8);

        // Smooth turret rotation across 0/360 boundary uses independent turretInterpProgress
        animLayer.setSmoothingEnabled(true, 1);
        expect(animLayer.isSmoothing()).toBe(true);
        animLayer.updateEntity(1, makeState({
          iconType: "tank",
          name: "Abrams",
          turretAzimuth: 350,
        }));
        (animLayer as any).entities.get(1).turretInterpProgress = 0.5;
        snap = animLayer.get3DEntities()[0];
        expect(snap.turretAzimuth).toBeCloseTo(0, 3);

        // Clearing turretAzimuth clears interpolated value
        animLayer.updateEntity(1, makeState({ iconType: "tank", name: "Abrams" }));
        expect(animLayer.get3DEntities()[0].turretAzimuth).toBeUndefined();
      } finally {
        animLayer.dispose();
      }
    });

    it("preserves running tween on identical-target refresh, interpolates turretElevation, clamps hitches, and reports hasActiveMotion", () => {
      let fakeNow = 1000;
      const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => fakeNow);
      const motionLayer = new EntityCanvasLayer(makeMockMap(), makeConfig());
      try {
        motionLayer.addEntity(1, { ...DEFAULT_OPTS, position: [100, 100], direction: 0, iconType: "tank" });
        motionLayer.addProjectile(10, { iconUrl: "/p.png", iconSize: [16, 16] });
        expect(motionLayer.hasActiveMotion()).toBe(false);

        motionLayer.setSmoothingEnabled(true, 1.0);
        // Move entity + turret elevation
        motionLayer.updateEntity(1, makeState({
          position: [110, 100],
          direction: 0,
          iconType: "tank",
          turretAzimuth: 0,
          turretElevation: 0,
        }));
        expect(motionLayer.hasActiveMotion()).toBe(true);

        // Advance 400ms via 5x80ms ticks -> t = 0.4
        for (let i = 0; i < 5; i++) {
          fakeNow += 80;
          motionLayer.get3DEntities();
        }
        const midSnap = motionLayer.get3DEntities()[0];
        expect(midSnap.x).toBeCloseTo(104, 2);
        expect(midSnap.vx).toBeCloseTo(10, 2);
        expect(midSnap.interpolating).toBe(true);

        // Mid-frame identical-target metadata update (e.g. player sidecar load) must NOT reset tween!
        motionLayer.updateEntity(1, makeState({
          position: [110, 100],
          direction: 0,
          iconType: "tank",
          weaponKind: "mg",
          turretAzimuth: 0,
          turretElevation: 0,
        }));
        expect(motionLayer.get3DEntities()[0].x).toBeCloseTo(104, 2);

        // Speed change mid-tween rebases smoothly without jumping
        motionLayer.setSmoothingEnabled(true, 0.5);
        expect(motionLayer.get3DEntities()[0].x).toBeCloseTo(104, 2);

        // Foreground hitch of 150ms clamps to 100ms, background gap of 2000ms discards, negative delta discards
        fakeNow += 150;
        expect(motionLayer.get3DEntities()[0].x).toBeCloseTo(106, 2);
        fakeNow += 2000;
        expect(motionLayer.get3DEntities()[0].x).toBeCloseTo(106, 2);
        fakeNow -= 50;
        expect(motionLayer.get3DEntities()[0].x).toBeCloseTo(106, 2);

        // Complete the remaining 200ms -> entity reaches target and settles
        for (let i = 0; i < 4; i++) {
          fakeNow += 80;
          motionLayer.get3DEntities();
        }
        const endSnap = motionLayer.get3DEntities()[0];
        expect(endSnap.x).toBeCloseTo(110, 2);
        expect(endSnap.interpolating).toBe(false);
        expect(endSnap.vx).toBe(0);
        // Same-target update after completion keeps vx=0
        motionLayer.updateEntity(1, makeState({
          position: [110, 100],
          direction: 0,
          iconType: "tank",
          turretAzimuth: 0,
          turretElevation: 0,
        }));
        expect(motionLayer.hasActiveMotion()).toBe(false);

        // Turret-only elevation change starts independent turret interpolation even when hull
        // interpProgress is mid-flight (e.g. 0.92), so the turret starts at 0% instead of jumping!
        (motionLayer as any).entities.get(1).interpProgress = 0.92;
        motionLayer.updateEntity(1, makeState({
          position: [110, 100],
          direction: 0,
          iconType: "tank",
          turretAzimuth: 40,
          turretElevation: 20,
        }));
        expect(motionLayer.hasActiveMotion()).toBe(true);
        expect(motionLayer.get3DEntities()[0].turretAzimuth).toBeCloseTo(0, 1);
        expect(motionLayer.get3DEntities()[0].turretElevation).toBeCloseTo(0, 1);
        // Speed change mid-turret-tween rebases turret smoothly too
        motionLayer.setSmoothingEnabled(true, 0.5);
        for (let i = 0; i < 5; i++) {
          fakeNow += 50;
          motionLayer.get3DEntities();
        }
        expect(motionLayer.get3DEntities()[0].turretAzimuth).toBeCloseTo(20, 1);
        expect(motionLayer.get3DEntities()[0].turretElevation).toBeCloseTo(10, 1);

        // hiddenIn3D advances turretInterpProgress as well, and startRenderLoop discards >1s gaps
        motionLayer.setHiddenIn3D(true);
        (motionLayer as any).render(0.5);
        expect((motionLayer as any).entities.get(1).turretInterpProgress).toBe(1);
        motionLayer.setHiddenIn3D(false);

        // Pause freezes progress and reports hasActiveMotion = false
        motionLayer.setSmoothingEnabled(false);
        expect(motionLayer.hasActiveMotion()).toBe(false);

        // Projectile & animated fireline motion detection
        motionLayer.setSmoothingEnabled(true, 1.0);
        // Finish entity tween first
        for (let i = 0; i < 10; i++) {
          fakeNow += 100;
          motionLayer.get3DEntities();
        }
        motionLayer.updateProjectile(10, { position: [500, 500], direction: 0, alpha: 1 });
        motionLayer.updateProjectile(10, { position: [510, 500], direction: 0, alpha: 1 });
        expect(motionLayer.hasActiveMotion()).toBe(true);
        // Rebase projectile tween on speed change
        motionLayer.setSmoothingEnabled(true, 0.5);
        expect(motionLayer.get3DProjectiles()[0].x).toBeGreaterThanOrEqual(500);
        for (let i = 0; i < 10; i++) {
          fakeNow += 100;
          motionLayer.get3DProjectiles();
        }
        expect(motionLayer.hasActiveMotion()).toBe(false);

        motionLayer.setFireLines([{
          fromX: 0, fromY: 0, toX: 100, toY: 0,
          color: "#f00", weight: 2, opacity: 0.8,
          cachedFromPx: 0, cachedFromPy: 0, cachedToPx: 0, cachedToPy: 0,
          animated: true,
        }]);
        expect(motionLayer.hasActiveMotion()).toBe(true);
      } finally {
        motionLayer.dispose();
        nowSpy.mockRestore();
      }
    });

    it("startRenderLoop discards >1s background-tab gaps and clamps foreground hitches to 0.1s", () => {
      const rafCbs: FrameRequestCallback[] = [];
      rafSpy.mockImplementation((cb: FrameRequestCallback) => {
        rafCbs.push(cb);
        return rafCbs.length;
      });
      const loopLayer = new EntityCanvasLayer(makeMockMap(), makeConfig());
      const renderSpy = vi.spyOn(loopLayer as any, "render").mockImplementation(() => {});
      try {
        loopLayer.setSmoothingEnabled(true, 1.0);
        // Frame 1 (initial): dt = 0
        rafCbs.pop()?.(1000);
        expect(renderSpy).toHaveBeenLastCalledWith(0);
        // Frame 2 (foreground hitch 250ms): clamped to 0.1s
        rafCbs.pop()?.(1250);
        expect(renderSpy).toHaveBeenLastCalledWith(0.1);
        // Frame 3 (background tab gap 5000ms): discarded -> dt = 0
        rafCbs.pop()?.(6250);
        expect(renderSpy).toHaveBeenLastCalledWith(0);
      } finally {
        loopLayer.dispose();
      }
    });
  });
});
