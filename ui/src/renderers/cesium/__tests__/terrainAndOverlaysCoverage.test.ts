import { describe, it, expect, vi, afterEach } from "vitest";
import { gzipSync } from "node:zlib";
import * as Cesium from "cesium";
import { LocalWorldFrame } from "../coordinates";
import { CesiumTerrainManager, loadTerrainDemForProfile } from "../terrain";
import { CesiumOverlayManager } from "../overlays";
import type { PMTilesImagerySource } from "../imagery";
import type { CanvasIconCache } from "../../leaflet/canvasIcons";
import * as demGrid from "../../../playback/radioRange/demGrid";
import type { DemGrid } from "../../../playback/radioRange/demGrid";
import type { WorldConfig } from "../../../data/types";

function makeDem(
  worldSize: number,
  cellSize: number,
  heightFn: (x: number, y: number) => number,
): DemGrid {
  const cols = Math.floor(worldSize / cellSize) + 1;
  const rows = cols;
  const data = new Float32Array(cols * rows);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      data[r * cols + c] = heightFn(c * cellSize, r * cellSize);
    }
  }
  return { cols, rows, originX: 0, originY: 0, cellSize, worldSize, data };
}

function encodeDemBytes(grid: DemGrid): Uint8Array {
  // Match decodeDemBinary header format (magic "OCPD", version 1, cols, rows, originX, originY, cellSize, worldSize, float32 data).
  // Use little-endian values; if decodeDemBinary has a different format, we mock it in fetch tests where needed.
  const buf = new ArrayBuffer(32 + grid.data.byteLength);
  const view = new DataView(buf);
  view.setUint8(0, 0x4f); // 'O'
  view.setUint8(1, 0x43); // 'C'
  view.setUint8(2, 0x50); // 'P'
  view.setUint8(3, 0x44); // 'D'
  view.setUint32(4, 1, true);
  view.setUint32(8, grid.cols, true);
  view.setUint32(12, grid.rows, true);
  view.setFloat32(16, grid.originX, true);
  view.setFloat32(20, grid.originY, true);
  view.setFloat32(24, grid.cellSize, true);
  view.setFloat32(28, grid.worldSize, true);
  new Uint8Array(buf, 32).set(new Uint8Array(grid.data.buffer));
  return new Uint8Array(buf);
}

async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(gzipSync(bytes));
}

function installBlobStreamPolyfill(): () => void {
  const origDescriptor = Object.getOwnPropertyDescriptor(Blob.prototype, "stream");
  if (typeof (Blob.prototype as { stream?: unknown }).stream === "function") {
    return () => {};
  }
  Object.defineProperty(Blob.prototype, "stream", {
    configurable: true,
    value(this: Blob) {
      const blob = this;
      return new ReadableStream<Uint8Array>({
        async start(controller) {
          const buf = await blob.arrayBuffer();
          controller.enqueue(new Uint8Array(buf));
          controller.close();
        },
      });
    },
  });
  return () => {
    if (origDescriptor) {
      Object.defineProperty(Blob.prototype, "stream", origDescriptor);
    } else {
      delete (Blob.prototype as { stream?: unknown }).stream;
    }
  };
}

function makeFakeScene() {
  const primitives: unknown[] = [];
  return {
    primitives: {
      add: vi.fn((p: unknown) => {
        primitives.push(p);
        return p;
      }),
      remove: vi.fn((p: unknown) => {
        const idx = primitives.indexOf(p);
        if (idx >= 0) primitives.splice(idx, 1);
      }),
      items: primitives,
    },
  } as unknown as Cesium.Scene & { primitives: { items: unknown[] } };
}

function makeFakeTerrainCesium(opts?: { destroyThrows?: boolean }): typeof Cesium {
  return {
    ...Cesium,
    Material: {
      ImageType: "Image",
      ColorType: "Color",
      fromType: vi.fn(() => ({
        destroy: vi.fn(() => {
          if (opts?.destroyThrows) throw new Error("context lost");
        }),
        isDestroyed: () => false,
      })),
    },
    MaterialAppearance: vi.fn(function (o: unknown) {
      return o;
    }),
    PerInstanceColorAppearance: vi.fn(function (o: unknown) {
      return o;
    }),
    Primitive: vi.fn(function (o: { show?: boolean }) {
      return { show: o.show ?? true };
    }),
  } as unknown as typeof Cesium;
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

describe("loadTerrainDemForProfile", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const baseWorld: WorldConfig = {
    worldName: "testworld",
    worldSize: 1024,
    minZoom: 0,
    maxZoom: 6,
    tileBaseUrl: "/maps/testworld/",
    hasDem: true,
  };

  it("returns flat DEM when terrainEnabled is false", async () => {
    const res = await loadTerrainDemForProfile(baseWorld, "high", false);
    expect(res.info).toEqual({ profile: "flat", demResolutionM: null });
    expect(res.grid.worldSize).toBe(1024);
  });

  it("loads high gzipped DEM sidecar when available and falls back cleanly on errors", async () => {
    const restoreBlobStream = installBlobStreamPolyfill();
    try {
      const highDem = makeDem(1024, 4, () => 25);
      const decodeSpy = vi.spyOn(demGrid, "decodeDemBinary").mockReturnValue(highDem);
      const raw = encodeDemBytes(highDem);
      const payload = await gzipBytes(raw);

      vi.stubGlobal("fetch", vi.fn(async () => ({
        ok: true,
        arrayBuffer: async () => payload.slice().buffer,
      })));

      const highRes = await loadTerrainDemForProfile(baseWorld, "high", true);
      expect(highRes.info).toEqual({ profile: "high", demResolutionM: 4 });
      expect(highRes.grid).toBe(highDem);

      // Without DecompressionStream, inflateGzipBytes returns bytes untouched
      vi.stubGlobal("DecompressionStream", undefined);
      vi.stubGlobal("fetch", vi.fn(async () => ({
        ok: true,
        arrayBuffer: async () => new Uint8Array([0x1f, 0x8b, 1, 2]).buffer,
      })));
      const highFallbackStream = await loadTerrainDemForProfile(baseWorld, "high", true);
      expect(highFallbackStream.info.profile).toBe("high");

      // Uncompressed bytes bypass gzip branch
      vi.stubGlobal("fetch", vi.fn(async () => ({
        ok: true,
        arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      })));
      await loadTerrainDemForProfile(baseWorld, "high", true);

      decodeSpy.mockRestore();

      // Non-ok response on dem-high falls back to loadWorldDem (4m native high)
      vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false })));
      const loadSpy = vi.spyOn(demGrid, "loadWorldDem").mockResolvedValueOnce(makeDem(1024, 4, () => 5));
      const nativeHigh = await loadTerrainDemForProfile(baseWorld, "high", true);
      expect(nativeHigh.info).toEqual({ profile: "high", demResolutionM: 4, fallbackReason: undefined });

      // 8m DEM under quality="high" reports low with fallbackReason
      loadSpy.mockResolvedValueOnce(makeDem(1024, 8, () => 5));
      const downgraded = await loadTerrainDemForProfile(baseWorld, "high", true);
      expect(downgraded.info.profile).toBe("low");
      expect(downgraded.info.demResolutionM).toBe(8);
      expect(downgraded.info.fallbackReason).toContain("High DEM unavailable");

      // Fetch throws on dem-high and loadWorldDem returns undefined -> flat fallback
      vi.stubGlobal("fetch", vi.fn(async () => {
        throw new Error("network down");
      }));
      loadSpy.mockResolvedValueOnce(undefined);
      const flatRes = await loadTerrainDemForProfile(baseWorld, "high", true);
      expect(flatRes.info.profile).toBe("flat");
      expect(flatRes.info.fallbackReason).toContain("flat terrain fallback");

      // quality="low" skips dem-high fetch and returns low without fallbackReason
      loadSpy.mockResolvedValueOnce(makeDem(1024, 8, () => 3));
      const lowRes = await loadTerrainDemForProfile(baseWorld, "low", true);
      expect(lowRes.info).toEqual({ profile: "low", demResolutionM: 8, fallbackReason: undefined });
    } finally {
      restoreBlobStream();
    }
  });
});

describe("CesiumTerrainManager additional coverage", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("exposes getters, handles exaggeration, wireframe, invalidateImagery, sampleRawHeight, and destroy error tolerance", async () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", vi.fn((cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    }));

    const worldSize = 1024;
    const frame = new LocalWorldFrame(Cesium, worldSize);
    const scene = makeFakeScene();
    const fakeCanvas = document.createElement("canvas");
    const imagery = {
      renderPatchTexture: vi.fn(async () => ({ canvas: fakeCanvas, zoom: 12, fallback: false })),
      dispose: vi.fn(),
    } as unknown as PMTilesImagerySource;
    const onDirty = vi.fn();
    const terrain = new CesiumTerrainManager(
      makeFakeTerrainCesium({ destroyThrows: true }),
      scene,
      frame,
      imagery,
      onDirty,
    );

    expect(terrain.getLoadInfo()).toEqual({ profile: "flat", demResolutionM: null });
    expect(terrain.getActivePatchCount()).toBe(0);
    expect(terrain.getExaggeration()).toBe(1);

    const dem = makeDem(worldSize, 16, (x, y) => (x > y ? 20 : 40));
    terrain.setTerrainData(dem, { profile: "high", demResolutionM: 16 }, 1, "high");
    expect(terrain.sampleRawHeight(100, 200)).toBeCloseTo(40, 1);

    // Same exaggeration is a no-op; different exaggeration rebuilds tree
    const dirtyBefore = onDirty.mock.calls.length;
    terrain.setExaggeration(1.0);
    expect(onDirty.mock.calls.length).toBe(dirtyBefore);
    terrain.setExaggeration(2.0);
    expect(terrain.getExaggeration()).toBe(2.0);
    expect(onDirty.mock.calls.length).toBe(dirtyBefore + 1);

    // sampleVisibleMeshHeight when leaf not ready falls back to sampleRenderedHeight, and covers tx < ty branch
    expect(terrain.sampleVisibleMeshHeight(100, 200)).toBeCloseTo(terrain.sampleRenderedHeight(100, 200), 5);
    expect(terrain.sampleVisibleMeshHeight(200, 100)).toBeCloseTo(terrain.sampleRenderedHeight(200, 100), 5);

    // Build root patch with non-null imagery canvas
    terrain.updateLOD(512, 512, 5000, 0, 1);
    await flushMicrotasks();
    // Run queued rAF callback
    while (rafCallbacks.length > 0) rafCallbacks.shift()!(0);
    terrain.updateLOD(512, 512, 5000, 0, 1);

    // Cover tx < ty inside ready visible leaf (meshCells=32 -> step=32, (4,24) has tx=0.125 < ty=0.75)
    expect(terrain.sampleVisibleMeshHeight(4, 24)).toBeGreaterThan(0);

    // Enable wireframe (idempotent second call) -> builds wireframe for existing ready nodes
    terrain.setWireframe(true);
    terrain.setWireframe(true);
    // Disable wireframe -> hides wireframe
    terrain.setWireframe(false);
    // Re-enable wireframe before building a new child patch so buildPatchAsync adds wireframe directly
    terrain.setWireframe(true);
    terrain.invalidateImagery();
    for (let i = 0; i < 6; i++) {
      terrain.updateLOD(100, 100, 200, 1, 0);
      await flushMicrotasks();
    }
    // Exercise getVisibleLeaves and sampleVisibleMeshHeight descending through split children
    expect(terrain.getVisibleLeaves().length).toBeGreaterThan(0);
    expect(terrain.sampleVisibleMeshHeight(60, 60)).toBeGreaterThan(0);
    // Toggle wireframe off/on with split tree & wireframePrimitive populated
    terrain.setWireframe(false);
    terrain.setWireframe(true);

    // Exercise raycastTerrainOrSea:
    // 1. Hit terrain directly from above
    const hit = terrain.raycastTerrainOrSea([200, 200, 300], [0, 0, -1]);
    expect(hit).not.toBeNull();
    expect(hit![2]).toBeCloseTo(terrain.sampleRenderedHeight(200, 200), 1);

    // 2. Ray leaving bounds downward below -400 breaks and falls back to sea plane z=0 inside bounds
    const flatDem = makeDem(worldSize, 16, () => -10);
    terrain.setTerrainData(flatDem, { profile: "flat", demResolutionM: null }, 1, "low");
    const seaHit = terrain.raycastTerrainOrSea([500, 500, 100], [0.1, 0, -1]);
    expect(seaHit).not.toBeNull();
    expect(seaHit![2]).toBe(0);

    // 2b. Origin below terrain (prevDiff <= 0) pointing downward misses march and hits sea plane fallback at line 420
    const hillDem = makeDem(worldSize, 16, () => 20);
    terrain.setTerrainData(hillDem, { profile: "low", demResolutionM: 16 }, 1, "low");
    const seaFallback = terrain.raycastTerrainOrSea([500, 500, 5], [0, 0, -1]);
    expect(seaFallback).toEqual([500, 500, 0]);

    // 3. Upward ray misses everything -> null
    expect(terrain.raycastTerrainOrSea([500, 500, 100], [0, 0, 1])).toBeNull();
    // 4. Downward ray outside world bounds misses sea plane -> null
    expect(terrain.raycastTerrainOrSea([-200, -200, 100], [-0.5, 0, -1])).toBeNull();

    // 5. Cold subtree pruning (frameCounter % 30 === 0 and age > 90)
    const highDem = makeDem(4096, 4, () => 0);
    const frame4k = new LocalWorldFrame(Cesium, 4096);
    const terrain4k = new CesiumTerrainManager(makeFakeTerrainCesium(), scene, frame4k, imagery, vi.fn());
    terrain4k.setTerrainData(highDem, { profile: "high", demResolutionM: 4 }, 1, "high");
    // Approach corner so deep offscreen cone checks execute and children are created
    for (let i = 0; i < 6; i++) {
      terrain4k.updateLOD(200, 200, 300, 1, 0);
      await flushMicrotasks();
    }
    // Move far away and advance 120 frames so cold children get pruned
    for (let i = 0; i < 120; i++) {
      terrain4k.updateLOD(3900, 3900, 9000, 0, 1);
    }

    // Dispose mid-build cancels cleanly
    const lateTerrain = new CesiumTerrainManager(makeFakeTerrainCesium(), scene, frame, imagery, vi.fn());
    let resolveImg!: (v: null) => void;
    const slowImagery = {
      renderPatchTexture: vi.fn(() => new Promise<null>((r) => { resolveImg = r; })),
      dispose: vi.fn(),
    } as unknown as PMTilesImagerySource;
    const lateTerrain2 = new CesiumTerrainManager(makeFakeTerrainCesium(), scene, frame, slowImagery, vi.fn());
    lateTerrain2.setTerrainData(dem, { profile: "high", demResolutionM: 16 }, 1, "high");
    lateTerrain2.updateLOD(512, 512, 5000, 0, 1);
    lateTerrain2.dispose();
    resolveImg(null);
    await flushMicrotasks();
    // Subsequent updateLOD on disposed manager is a no-op
    lateTerrain2.updateLOD(512, 512, 5000, 0, 1);

    lateTerrain.dispose();
    terrain4k.dispose();
    terrain.dispose();
  });
});

describe("CesiumOverlayManager full overlay coverage", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function setupOverlay(opts?: {
    canvasCtxNull?: boolean;
    toDataUrlThrows?: boolean;
    iconReady?: boolean;
  }) {
    const frame = new LocalWorldFrame(Cesium, 8192);
    const dynLines: unknown[] = [];
    const statLines: unknown[] = [];
    const dynBbs: unknown[] = [];
    const statBbs: Array<Record<string, unknown>> = [];
    const dynLbls: unknown[] = [];
    const statLbls: unknown[] = [];

    const makeCol = <T,>(arr: T[]) => ({
      get length() {
        return arr.length;
      },
      add: vi.fn((item: T) => {
        arr.push(item);
        return item;
      }),
      removeAll: vi.fn(() => {
        arr.length = 0;
      }),
    });

    const lineCols = [makeCol(dynLines), makeCol(statLines)];
    const bbCols = [makeCol(dynBbs), makeCol(statBbs)];
    const lblCols = [makeCol(dynLbls), makeCol(statLbls)];
    let li = 0;
    let bi = 0;
    let lbi = 0;

    const scene = {
      primitives: {
        add: vi.fn((p: unknown) => p),
        remove: vi.fn(),
      },
    } as unknown as Cesium.Scene;

    const fakeCesium = {
      ...Cesium,
      PolylineCollection: vi.fn(function () {
        return lineCols[li++];
      }),
      BillboardCollection: vi.fn(function () {
        return bbCols[bi++];
      }),
      LabelCollection: vi.fn(function () {
        return lblCols[lbi++];
      }),
      Material: {
        ColorType: "Color",
        fromType: vi.fn(() => ({})),
      },
      Primitive: vi.fn(function (o: unknown) {
        return o;
      }),
    } as unknown as typeof Cesium;

    const fakeTerrain = {
      getExaggeration: () => 1.5,
      sampleRenderedHeight: () => 10,
      sampleVisibleMeshHeight: () => 12,
      getVisibleRevision: () => 1,
    } as unknown as CesiumTerrainManager;

    const fakeIconCache = {
      version: 1,
      getOrLoad: vi.fn(() => (opts?.iconReady === false ? null : { width: 16, height: 16 })),
    } as unknown as CanvasIconCache;

    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
      if (tag === "canvas") {
        const c = origCreate("canvas");
        c.getContext = (() =>
          opts?.canvasCtxNull
            ? null
            : {
                drawImage: vi.fn(),
                beginPath: vi.fn(),
                arc: vi.fn(),
                moveTo: vi.fn(),
                lineTo: vi.fn(),
                stroke: vi.fn(),
                fill: vi.fn(),
                strokeStyle: "",
                fillStyle: "",
                lineWidth: 1,
              }) as unknown as HTMLCanvasElement["getContext"];
        c.toDataURL = () => {
          if (opts?.toDataUrlThrows) throw new Error("tainted canvas");
          return "data:image/png;base64,TEST";
        };
        return c;
      }
      return origCreate(tag);
    }) as typeof document.createElement);

    const mgr = new CesiumOverlayManager(fakeCesium, scene, frame, fakeTerrain, fakeIconCache);
    return { mgr, scene, dynLines, statLines, dynBbs, statBbs, dynLbls, statLbls };
  }

  it("renders drop lines, fire lines (static & animated), projectiles, lasers, briefing shapes/icons, grid, and ruler", () => {
    const { mgr, scene, dynLines, statLines, dynBbs, statBbs, dynLbls, statLbls } = setupOverlay();

    const params = {
      dropLines: [
        { from: [100, 100, 100] as [number, number, number], to: [100, 100, 10] as [number, number, number], color: "#ff0000" },
      ],
      fireLines: [
        // Static line with altitude
        {
          fromX: 100, fromY: 100, fromZ: 50,
          toX: 300, toY: 100, toZ: 20,
          color: "#ffaa00", weight: 2, opacity: 0.6,
        },
        // Animated line mid-flight
        {
          fromX: 100, fromY: 200, fromZ: 0,
          toX: 900, toY: 200, toZ: 0,
          color: "#00ff00", weight: 1, opacity: 0.8,
          animated: true, distanceMeters: 800, flightTimeSec: 1.0,
          speedMps: 800, airFriction: -0.0005, launchOffsetSec: 0,
          elapsedSec: 0.5, captureDelaySec: 1.0, started: true,
        },
        // Animated line post-impact fading
        {
          fromX: 100, fromY: 250, fromZ: 0,
          toX: 900, toY: 250, toZ: 0,
          color: "#00ffff", weight: 2, opacity: 0.8,
          animated: true, distanceMeters: 800, flightTimeSec: 1.0,
          elapsedSec: 1.2, captureDelaySec: 1.0, started: true,
        },
        // Animated line not yet launched (skipped)
        {
          fromX: 100, fromY: 300, fromZ: 0,
          toX: 900, toY: 300, toZ: 0,
          color: "#ffffff", weight: 2, opacity: 0.8,
          animated: true, distanceMeters: 800, flightTimeSec: 1.0,
          launchOffsetSec: 2.0, elapsedSec: 0.5, started: true,
        },
        // Animated line expired (skipped)
        {
          fromX: 100, fromY: 350, fromZ: 0,
          toX: 900, toY: 350, toZ: 0,
          color: "#ffffff", weight: 2, opacity: 0.8,
          animated: true, distanceMeters: 800, flightTimeSec: 1.0,
          elapsedSec: 5.0, captureDelaySec: 1.0, started: true,
        },
      ],
      projectiles: [
        { x: 500, y: 500, z: 30, direction: 45, iconUrl: "/p.png", iconSize: [16, 16] as [number, number], opacity: 0.9, text: "M67" },
        { x: 500, y: 500, z: 0, direction: 0, iconUrl: "/p.png", iconSize: [16, 16] as [number, number], opacity: 0, text: "" },
      ],
      lasers: [
        { id: 1, sourcePos: [100, 100, 50] as [number, number, number], targetPos: [400, 400, 20] as [number, number, number], label: "1688" },
        { id: 2, sourcePos: [200, 200, 0] as [number, number, number], targetPos: [200, 200, 0] as [number, number, number], label: "" },
      ],
      briefingMarkers: [
        {
          id: 1,
          def: { type: "rect", color: "ff0000", shape: "RECTANGLE" as const, text: "", size: [100, 50] as [number, number], brush: "Solid", startFrame: 0, endFrame: 10, side: "GLOBAL", layer: "briefingMarkers" as const, positions: [] },
          state: { position: [500, 500] as [number, number], direction: 30, alpha: 0.9 },
        },
        {
          id: 2,
          def: { type: "ell", color: "#00ff00", shape: "ELLIPSE" as const, text: "", brush: "border", startFrame: 0, endFrame: 10, side: "GLOBAL", layer: "briefingMarkers" as const, positions: [] },
          state: { position: [800, 500] as [number, number], direction: 0, alpha: 0.7 },
        },
        {
          id: 3,
          def: { type: "poly_bad", color: "0000ff", shape: "POLYGON" as const, text: "", startFrame: 0, endFrame: 10, side: "GLOBAL", layer: "briefingMarkers" as const, positions: [] },
          state: { position: [0, 0] as [number, number], direction: 0, alpha: 1, points: [[0, 0], [10, 0]] as [number, number][] },
        },
        {
          id: 4,
          def: { type: "Empty", color: "ffffff", shape: "ICON" as const, text: "ZONE", startFrame: 0, endFrame: 10, side: "GLOBAL", layer: "systemMarkers" as const, positions: [] },
          state: { position: [200, 300] as [number, number], direction: 0, alpha: 1 },
        },
        {
          id: 5,
          def: { type: "mil_dot", color: "ffffff", shape: "ICON" as const, text: "HQ", startFrame: 0, endFrame: 10, side: "GLOBAL", layer: "briefingMarkers" as const, positions: [] },
          state: { position: [250, 300] as [number, number], direction: 90, alpha: 1 },
        },
        // Skipped markers: null state, alpha 0, projectileMarkers layer
        {
          id: 6,
          def: { type: "mil_dot", color: "ffffff", shape: "ICON" as const, text: "", startFrame: 0, endFrame: 10, side: "GLOBAL", layer: "briefingMarkers" as const, positions: [] },
          state: null,
        },
        {
          id: 7,
          def: { type: "mil_dot", color: "ffffff", shape: "ICON" as const, text: "", startFrame: 0, endFrame: 10, side: "GLOBAL", layer: "briefingMarkers" as const, positions: [] },
          state: { position: [0, 0] as [number, number], direction: 0, alpha: 0 },
        },
        {
          id: 8,
          def: { type: "mil_dot", color: "ffffff", shape: "ICON" as const, text: "", startFrame: 0, endFrame: 10, side: "GLOBAL", layer: "projectileMarkers" as const, positions: [] },
          state: { position: [0, 0] as [number, number], direction: 0, alpha: 1 },
        },
      ],
      selectedGrid: { x: 1000, y: 1000, size: 1000 },
      measurementPoints: [[0, 0], [500, 0], [500, 500]] as [number, number][],
      layerVisibility: { entities: true, projectileMarkers: true, systemMarkers: true },
      markerDisplayMode: "all" as const,
      projectileLabelsVisible: true,
      firelinesEnabled: true,
      altitudeEnabled: true,
      labelsEnabled: true,
      occludeIcons: true,
      cameraBearingDeg: 45,
      worldSize: 8192,
    };

    mgr.sync(params);
    // 1 drop + 3 active fire lines + 2 beam lines for laser 1 = 6 dynamic lines
    expect(dynLines).toHaveLength(6);
    // 1 projectile + 2 laser reticles = 3 dynamic billboards
    expect(dynBbs).toHaveLength(3);
    // 1 projectile label + 1 laser label = 2 dynamic labels
    expect(dynLbls).toHaveLength(2);
    // 1 HQ icon billboard
    expect(statBbs).toHaveLength(1);
    // ZONE + HQ + 2 measurement segment labels = 4 static labels
    expect(statLbls).toHaveLength(4);
    expect(statLines.length).toBeGreaterThanOrEqual(5);

    // Second sync with unchanged static signature rotates existing static billboards without rebuilding
    mgr.sync({ ...params, cameraBearingDeg: 90 });
    expect(statBbs[0].rotation).toBeCloseTo(0, 5);

    // Changing labelsEnabled forces static rebuild while polygon fills stay identical (hits syncPolygonFills cache return)
    mgr.sync({ ...params, labelsEnabled: false });

    // invalidateStatic forces rebuild even when sig matches; also test markerDisplayMode="none", systemMarkers=false, and 1-pt polyline
    mgr.invalidateStatic();
    mgr.sync({
      ...params,
      briefingMarkers: [
        {
          id: 9,
          def: { type: "line_short", color: "ffffff", shape: "POLYLINE" as const, text: "", side: "GLOBAL", layer: "briefingMarkers" as const },
          state: { position: [0, 0] as [number, number], direction: 0, alpha: 1, points: [[0, 0]] as [number, number][] },
        },
      ],
      markerDisplayMode: "none",
      layerVisibility: { entities: false, projectileMarkers: false, systemMarkers: false },
      altitudeEnabled: false,
      measurementPoints: [[0, 0]], // < 2 points hits early return in drapePolyline
      selectedGrid: null,
    });
    expect(statBbs).toHaveLength(0);
    expect(scene.primitives.remove).toHaveBeenCalled();

    // Direct check for 1-point polyline on drapePolyline
    const priv = mgr as unknown as { drapePolyline: (pts: [number, number][]) => unknown[] };
    expect(priv.drapePolyline([[10, 20]])).toEqual([]);

    mgr.dispose();
    // Disposed sync is a no-op
    mgr.sync(params);
  });

  it("handles null canvas context and toDataURL errors gracefully", () => {
    const nullCtx = setupOverlay({ canvasCtxNull: true });
    nullCtx.mgr.sync({
      fireLines: [],
      dropLines: [],
      projectiles: [{ x: 100, y: 100, z: 0, direction: 0, iconUrl: "/p.png", iconSize: [16, 16], opacity: 1, text: "" }],
      lasers: [{ id: 1, sourcePos: [0, 0, 0], targetPos: [10, 0, 0], label: "1111" }],
      briefingMarkers: [],
      selectedGrid: null,
      measurementPoints: [],
      layerVisibility: {},
      markerDisplayMode: "all",
      projectileLabelsVisible: false,
      firelinesEnabled: false,
      altitudeEnabled: false,
      labelsEnabled: false,
      occludeIcons: false,
      cameraBearingDeg: 0,
      worldSize: 8192,
    });
    expect(nullCtx.dynBbs).toHaveLength(0);
    nullCtx.mgr.dispose();

    const taint = setupOverlay({ toDataUrlThrows: true });
    taint.mgr.sync({
      fireLines: [],
      dropLines: [],
      projectiles: [{ x: 100, y: 100, z: 0, direction: 0, iconUrl: "/p.png", iconSize: [16, 16], opacity: 1, text: "" }],
      lasers: [{ id: 1, sourcePos: [0, 0, 0], targetPos: [10, 0, 0], label: "" }],
      briefingMarkers: [],
      selectedGrid: null,
      measurementPoints: [],
      layerVisibility: {},
      markerDisplayMode: "all",
      projectileLabelsVisible: false,
      firelinesEnabled: false,
      altitudeEnabled: false,
      labelsEnabled: false,
      occludeIcons: false,
      cameraBearingDeg: 0,
      worldSize: 8192,
    });
    expect(taint.dynBbs).toHaveLength(0);
    taint.mgr.dispose();
  });
});
