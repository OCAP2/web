import { describe, expect, it, vi } from "vitest";
import * as Cesium from "cesium";
import { LocalWorldFrame } from "../coordinates";
import { CesiumTerrainManager } from "../terrain";
import { CesiumOverlayManager } from "../overlays";
import { CesiumBuildingManager } from "../structures";
import { CesiumVegetationManager } from "../vegetation";
import { CesiumUnitManager } from "../units";
import type { PMTilesImagerySource } from "../imagery";
import type { CanvasIconCache } from "../../leaflet/canvasIcons";
import type { DemGrid } from "../../../playback/radioRange/demGrid";
import type { WorldConfig } from "../../../data/types";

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

function makeFakeImagery(): PMTilesImagerySource {
  return {
    renderPatchTexture: vi.fn(async () => null),
    dispose: vi.fn(),
  } as unknown as PMTilesImagerySource;
}

function makeDem(worldSize: number, cellSize: number, heightFn: (x: number, y: number) => number): DemGrid {
  const cols = Math.floor(worldSize / cellSize) + 1;
  const rows = cols;
  const data = new Float32Array(cols * rows);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      data[r * cols + c] = heightFn(c * cellSize, r * cellSize);
    }
  }
  return {
    cols,
    rows,
    originX: 0,
    originY: 0,
    cellSize,
    worldSize,
    data,
  };
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

function makeFakeTerrainCesium(): typeof Cesium {
  return {
    ...Cesium,
    Material: {
      ImageType: "Image",
      ColorType: "Color",
      fromType: vi.fn(() => ({ destroy: vi.fn(), isDestroyed: () => false })),
    },
    MaterialAppearance: vi.fn(function (opts: unknown) {
      return opts;
    }),
    PerInstanceColorAppearance: vi.fn(function (opts: unknown) {
      return opts;
    }),
    Primitive: vi.fn(function (opts: { show?: boolean }) {
      return { show: opts.show ?? true };
    }),
  } as unknown as typeof Cesium;
}

describe("CesiumTerrainManager LOD hysteresis, balance, visible sampling, and shorelines", () => {
  it("holds split state across the split/merge hysteresis band and collapses cleanly past merge cutoff", async () => {
    const worldSize = 4096;
    const frame = new LocalWorldFrame(Cesium, worldSize);
    const scene = makeFakeScene();
    const imagery = makeFakeImagery();
    const terrain = new CesiumTerrainManager(makeFakeTerrainCesium(), scene, frame, imagery, vi.fn());

    // Flat z=0 DEM with cellSize=16 -> maxLevel=4 (L3 patch size=512m: split < 819.2m, merge > 983.04m).
    const dem = makeDem(worldSize, 16, () => 0);
    terrain.setTerrainData(dem, { profile: "high", demResolutionM: 16 }, 1, "high");

    // Enter L4 at z=780m (< 819.2m split cutoff) over node (3,0,0) center (128, 128).
    for (let step = 0; step < 30; step++) {
      terrain.updateLOD(128, 128, 780, 0, 0);
      await flushMicrotasks();
    }
    terrain.updateLOD(128, 128, 780, 0, 0);
    expect(terrain.getVisibleLeaves().some((l) => l.key === "4/0/0")).toBe(true);

    // Move out to z=900m (strictly inside 819.2..983.04 hysteresis band where no-hysteresis collapses).
    // Node (3,0,0) MUST stay split at L4, and oscillating 900 -> 800 -> 900 must keep 4/0/0 active.
    const revAt780 = terrain.getVisibleRevision();
    terrain.updateLOD(128, 128, 900, 0, 0);
    expect(terrain.getVisibleLeaves().some((l) => l.key === "4/0/0")).toBe(true);
    const revAt900 = terrain.getVisibleRevision();
    terrain.updateLOD(128, 128, 800, 0, 0);
    terrain.updateLOD(128, 128, 900, 0, 0);
    expect(terrain.getVisibleLeaves().some((l) => l.key === "4/0/0")).toBe(true);
    expect(terrain.getVisibleRevision()).toBe(revAt900);
    expect(revAt780).toBeGreaterThan(0);

    // Move past merge cutoff (z=1020m > 983.04m) -> L4 collapses cleanly back to L3 (3/0/0).
    terrain.updateLOD(128, 128, 1020, 0, 0);
    expect(terrain.getVisibleLeaves().some((l) => l.key === "4/0/0")).toBe(false);
    expect(terrain.getVisibleLeaves().some((l) => l.key === "3/0/0")).toBe(true);

    terrain.dispose();
  });

  it("enforces <= 1 level difference between orthogonally adjacent visible leaves across steep elevation steps", async () => {
    const worldSize = 4096;
    const frame = new LocalWorldFrame(Cesium, worldSize);
    const scene = makeFakeScene();
    const imagery = makeFakeImagery();
    const terrain = new CesiumTerrainManager(makeFakeTerrainCesium(), scene, frame, imagery, vi.fn());

    // Steep valley/plateau step at x=2048 (0m west valley, 900m east plateau) with cellSize=4 (maxLevel=5).
    // With camera at (2100, 2048, 1200), the close east plateau splits to L5 while the deep west valley
    // would stay at L3 (a 2-level jump) without Pass 2 bottom-up neighbor balancing.
    const dem = makeDem(worldSize, 4, (x) => (x >= 2048 ? 900 : 0));
    terrain.setTerrainData(dem, { profile: "high", demResolutionM: 4 }, 1, "high");

    for (let step = 0; step < 60; step++) {
      terrain.updateLOD(2100, 2048, 1200, 0, 1);
      await flushMicrotasks();
    }
    terrain.updateLOD(2100, 2048, 1200, 0, 1);

    const leaves = terrain.getVisibleLeaves();
    const maxLvl = Math.max(...leaves.map((l) => l.level));
    const minLvl = Math.min(...leaves.map((l) => l.level));
    expect(maxLvl).toBe(5);
    expect(minLvl).toBeLessThanOrEqual(3);

    // Every pair of orthogonally touching visible leaves must differ by at most 1 level.
    for (let i = 0; i < leaves.length; i++) {
      const a = leaves[i];
      const sizeA = worldSize / 2 ** a.level;
      const aMinX = a.col * sizeA;
      const aMaxX = aMinX + sizeA;
      const aMinY = a.row * sizeA;
      const aMaxY = aMinY + sizeA;
      for (let j = i + 1; j < leaves.length; j++) {
        const b = leaves[j];
        const sizeB = worldSize / 2 ** b.level;
        const bMinX = b.col * sizeB;
        const bMaxX = bMinX + sizeB;
        const bMinY = b.row * sizeB;
        const bMaxY = bMinY + sizeB;
        const touchX = (Math.abs(aMaxX - bMinX) < 1e-3 || Math.abs(bMaxX - aMinX) < 1e-3) &&
          Math.min(aMaxY, bMaxY) - Math.max(aMinY, bMinY) > 1e-3;
        const touchY = (Math.abs(aMaxY - bMinY) < 1e-3 || Math.abs(bMaxY - aMinY) < 1e-3) &&
          Math.min(aMaxX, bMaxX) - Math.max(aMinX, bMinX) > 1e-3;
        if (touchX || touchY) {
          expect(Math.abs(a.level - b.level)).toBeLessThanOrEqual(1);
        }
      }
    }

    terrain.dispose();
  });

  it("samples visible coarse patch triangle height above a narrow DEM valley and refines shoreline cells", async () => {
    const worldSize = 4096;
    const frame = new LocalWorldFrame(Cesium, worldSize);
    const scene = makeFakeScene();
    const imagery = makeFakeImagery();
    const terrain = new CesiumTerrainManager(makeFakeTerrainCesium(), scene, frame, imagery, vi.fn());

    // Build a DEM with a sharp valley at x=64..96 (depth 0m) between 80m ridges at x=0 and x=128.
    // On root level 0 (4096m / 32 cells = 128m spacing), the rendered triangle bridges x=0..128 at ~80m.
    const dem = makeDem(worldSize, 8, (x) => {
      if (x >= 32 && x <= 96) return 10;
      return 80;
    });
    terrain.setTerrainData(dem, { profile: "high", demResolutionM: 8 }, 1, "high");

    // Place camera far above so level 0 stays unsplit.
    terrain.updateLOD(2048, 2048, 9000, 0, 1);
    await flushMicrotasks();
    terrain.updateLOD(2048, 2048, 9000, 0, 1);

    const fineZ = terrain.sampleRenderedHeight(64, 64);
    const visibleZ = terrain.sampleVisibleMeshHeight(64, 64);
    expect(fineZ).toBeCloseTo(10, 1);
    expect(visibleZ).toBeGreaterThan(70);

    // Shoreline refinement: narrow river crossing z=0 inside a 1024m patch gets 64 mesh cells,
    // whereas flat z=0 and dry inland patches stay at 32 cells.
    const riverDem = makeDem(worldSize, 8, (x) => (x >= 480 && x <= 520 ? -2 : 12));
    terrain.setTerrainData(riverDem, { profile: "high", demResolutionM: 8 }, 1, "high");
    const priv = terrain as unknown as {
      computeHasShoreline: (a: number, b: number, c: number, d: number) => boolean;
      patchMeshCells: (w: number, shore: boolean) => number;
    };
    expect(priv.computeHasShoreline(0, 0, 1024, 1024)).toBe(true);
    expect(priv.computeHasShoreline(1024, 0, 2048, 1024)).toBe(false);
    expect(priv.patchMeshCells(1024, true)).toBe(64);
    expect(priv.patchMeshCells(1024, false)).toBe(32);

    // Flat zero-elevation DEM must NOT trigger shoreline refinement.
    const flatDem = makeDem(worldSize, 16, () => 0);
    terrain.setTerrainData(flatDem, { profile: "flat", demResolutionM: null }, 1, "high");
    expect(priv.computeHasShoreline(0, 0, 1024, 1024)).toBe(false);

    terrain.dispose();
  });
});

describe("CesiumOverlayManager visible-mesh draping, terrain-revision rebuild, and delayed icons", () => {
  it("drapes polylines above coarse visible terrain, rebuilds on terrain revision, and retries late icons", () => {
    const frame = new LocalWorldFrame(Cesium, 8192);
    const addedLines: Array<{ positions: Cesium.Cartesian3[] }> = [];
    const addedBillboards: Array<Record<string, unknown>> = [];
    const addedPrimitives: unknown[] = [];

    const mockLineCol = {
      length: 0,
      add: vi.fn((item: { positions: Cesium.Cartesian3[] }) => {
        addedLines.push(item);
        mockLineCol.length++;
        return item;
      }),
      removeAll: vi.fn(() => {
        addedLines.length = 0;
        mockLineCol.length = 0;
      }),
    };
    const mockBbCol = {
      length: 0,
      add: vi.fn((item: Record<string, unknown>) => {
        addedBillboards.push(item);
        mockBbCol.length++;
        return item;
      }),
      removeAll: vi.fn(() => {
        addedBillboards.length = 0;
        mockBbCol.length = 0;
      }),
    };
    const mockLblCol = {
      length: 0,
      add: vi.fn(() => ({})),
      removeAll: vi.fn(),
    };
    const fakeScene = {
      primitives: {
        add: vi.fn((p: unknown) => {
          addedPrimitives.push(p);
          return p;
        }),
        remove: vi.fn(),
      },
    } as unknown as Cesium.Scene;

    let lineColIdx = 0;
    let bbColIdx = 0;
    const fakeCesium = {
      ...Cesium,
      PolylineCollection: vi.fn(function () {
        // First is dynamicLines, second is staticLines
        return lineColIdx++ === 0
          ? { length: 0, add: vi.fn(), removeAll: vi.fn() }
          : mockLineCol;
      }),
      BillboardCollection: vi.fn(function () {
        return bbColIdx++ === 0
          ? { length: 0, add: vi.fn(), removeAll: vi.fn() }
          : mockBbCol;
      }),
      LabelCollection: vi.fn(function () {
        return mockLblCol;
      }),
      Material: {
        ColorType: "Color",
        fromType: vi.fn(() => ({})),
      },
      Primitive: vi.fn(function (opts: unknown) {
        return opts;
      }),
    } as unknown as typeof Cesium;

    let terrainRev = 1;
    let visibleMeshZ = 95;
    const fakeTerrain = {
      getExaggeration: () => 1,
      sampleRenderedHeight: () => 20,
      sampleVisibleMeshHeight: () => visibleMeshZ,
      getVisibleRevision: () => terrainRev,
    } as unknown as CesiumTerrainManager;

    let iconReady = false;
    let iconCacheVersion = 0;
    const fakeIconImg = { width: 16, height: 16 };
    const fakeIconCache = {
      get version() {
        return iconCacheVersion;
      },
      getOrLoad: vi.fn((url: string) => {
        if (url.includes("missing_404")) return null;
        return iconReady ? fakeIconImg : null;
      }),
    } as unknown as CanvasIconCache;

    const origCreate = document.createElement.bind(document);
    const createSpy = vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
      if (tag === "canvas") {
        const c = origCreate("canvas");
        c.getContext = (() => ({ drawImage: vi.fn() })) as unknown as HTMLCanvasElement["getContext"];
        c.toDataURL = () => "data:image/png;base64,ICON";
        return c;
      }
      return origCreate(tag);
    }) as typeof document.createElement);

    try {
      const mgr = new CesiumOverlayManager(fakeCesium, fakeScene, frame, fakeTerrain, fakeIconCache);
      const baseParams = {
        fireLines: [],
        dropLines: [],
        projectiles: [],
        lasers: [],
        briefingMarkers: [
          {
            id: 1,
            def: {
              type: "mil_dot",
              color: "000000",
              shape: "POLYLINE" as const,
              text: "",
              size: [1, 1] as [number, number],
              brush: "Solid",
              startFrame: 0,
              endFrame: 100,
              side: "GLOBAL",
              layer: "briefingMarkers" as const,
              positions: [],
            },
            state: {
              position: [100, 100] as [number, number],
              direction: 0,
              alpha: 1,
              points: [
                [100, 100] as [number, number],
                [1200, 100] as [number, number],
              ],
            },
          },
          {
            id: 2,
            def: {
              type: "mil_dot",
              color: "ff0000",
              shape: "ICON" as const,
              text: "OBJ",
              size: [1, 1] as [number, number],
              brush: "Solid",
              startFrame: 0,
              endFrame: 100,
              side: "GLOBAL",
              layer: "briefingMarkers" as const,
              positions: [],
            },
            state: {
              position: [200, 200] as [number, number],
              direction: 0,
              alpha: 1,
            },
          },
          {
            id: 3,
            def: {
              type: "mil_dot",
              color: "00a8ff",
              shape: "POLYGON" as const,
              text: "",
              size: [1, 1] as [number, number],
              brush: "Solid",
              startFrame: 0,
              endFrame: 100,
              side: "GLOBAL",
              layer: "briefingMarkers" as const,
              positions: [],
            },
            state: {
              position: [300, 300] as [number, number],
              direction: 0,
              alpha: 0.8,
              points: [
                [300, 300] as [number, number],
                [500, 300] as [number, number],
                [500, 500] as [number, number],
                [300, 500] as [number, number],
              ],
            },
          },
          {
            id: 4,
            def: {
              type: "missing_404_icon",
              color: "ffffff",
              shape: "ICON" as const,
              text: "",
              size: [1, 1] as [number, number],
              brush: "Solid",
              startFrame: 0,
              endFrame: 100,
              side: "GLOBAL",
              layer: "briefingMarkers" as const,
              positions: [],
            },
            state: {
              position: [250, 250] as [number, number],
              direction: 0,
              alpha: 1,
            },
          },
        ],
        selectedGrid: null,
        measurementPoints: [],
        layerVisibility: {},
        markerDisplayMode: "all" as const,
        projectileLabelsVisible: true,
        firelinesEnabled: true,
        altitudeEnabled: true,
        labelsEnabled: true,
        occludeIcons: false,
        cameraBearingDeg: 0,
        worldSize: 8192,
      };

      // First sync: icon unavailable yet, coarse visible terrain = 95m.
      mgr.sync(baseParams);
      expect(addedBillboards).toHaveLength(0);
      expect(addedLines.length).toBeGreaterThanOrEqual(2);
      // Verify draped polyline clears the coarse visible terrain height (95m + 1.8m > 96m).
      const [, , zFirst] = frame.fixedToArma(addedLines[0].positions[0]);
      expect(zFirst).toBeGreaterThan(96);

      // Subsequent sync with NO iconCache.version bump (e.g. permanent 404 icon) MUST stay cached!
      const removeBefore404 = mockLineCol.removeAll.mock.calls.length;
      mgr.sync(baseParams);
      expect(mockLineCol.removeAll.mock.calls.length).toBe(removeBefore404);

      // Sync after late icon loads and bumps iconCache.version -> retries once and renders billboard!
      iconReady = true;
      iconCacheVersion = 1;
      mgr.sync(baseParams);
      expect(addedBillboards).toHaveLength(1);

      // Next sync even though marker #4 (missing_404_icon) is still permanently null -> stays cached!
      const prevRemoveCalls = mockLineCol.removeAll.mock.calls.length;
      mgr.sync(baseParams);
      expect(mockLineCol.removeAll.mock.calls.length).toBe(prevRemoveCalls);

      // Fourth sync after terrain LOD changes -> visible revision bumps, polylines re-drape to new 42m height!
      terrainRev = 2;
      visibleMeshZ = 42;
      mgr.sync(baseParams);
      expect(mockLineCol.removeAll.mock.calls.length).toBe(prevRemoveCalls + 1);
      const [, , zUpdated] = frame.fixedToArma(addedLines[0].positions[0]);
      expect(zUpdated).toBeCloseTo(43.8, 1);

      // Changing an interior polygon vertex WITHOUT calling invalidateStatic() must auto-invalidate and rebuild!
      const prevPrimCount = (fakeScene.primitives.add as ReturnType<typeof vi.fn>).mock.calls.length;
      baseParams.briefingMarkers[2].state!.points![2] = [560, 560];
      mgr.sync(baseParams);
      expect((fakeScene.primitives.add as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(prevPrimCount);

      mgr.dispose();
    } finally {
      createSpy.mockRestore();
    }
  });
});

describe("CesiumBuildingManager & CesiumVegetationManager LOD hysteresis and per-tier coverage", () => {
  it("applies hysteresis to building tiers and suppresses procedural coverage strictly per visible tier", () => {
    const frame = new LocalWorldFrame(Cesium, 8192);
    const scene = makeFakeScene();
    const terrain = {
      getExaggeration: () => 1,
      sampleRenderedHeight: () => 10,
    } as unknown as CesiumTerrainManager;
    const mgr = new CesiumBuildingManager(Cesium, scene, frame, terrain, vi.fn());
    mgr.setMode("roofed");

    const priv = mgr as unknown as {
      catalogModels: Map<string, { key: string; glbHash: string; sizeM: [number, number, number] }>;
      placementIndex: { schemaVersion: number; cellSizeM: number; totalInstances: number; cells: string[] };
      validPlacementCells: Set<string>;
      loadedCells: Map<string, unknown[]>;
      catalogCells: Map<
        string,
        {
          landmarkPrim: { show: boolean } | null;
          buildingPrim: { show: boolean } | null;
          wallPrim: { show: boolean } | null;
          hugeRockPrim: { show: boolean } | null;
          detailRockPrim: { show: boolean } | null;
          landmarkState: string;
          buildingState: string;
          wallState: string;
          hugeRockState: string;
          detailRockState: string;
          landmarks: unknown[];
          buildings: unknown[];
          walls: unknown[];
          hugeRocks: unknown[];
          detailRocks: unknown[];
          coveredLandmarks: Array<{ key: string; positionASL: [number, number, number] }>;
          coveredBuildings: Array<{ key: string; positionASL: [number, number, number] }>;
          coveredWalls: Array<{ key: string; positionASL: [number, number, number] }>;
          exagBuilt: number;
          lastUsed: number;
        }
      >;
      coverageBuckets: Map<string, Array<{ x: number; y: number; r: number }>>;
      rebuildCoverageBuckets: () => void;
    };

    priv.catalogModels.set("landmark.p3d", { key: "landmark.p3d", glbHash: "aaa", sizeM: [24, 18, 24] });
    priv.catalogModels.set("house.p3d", { key: "house.p3d", glbHash: "bbb", sizeM: [8, 6, 8] });
    priv.placementIndex = { schemaVersion: 1, cellSizeM: 512, totalInstances: 2, cells: ["0_0"] };
    priv.validPlacementCells = new Set(["0_0"]);
    priv.loadedCells.set("0_0", []);

    const landmarkPrim = { show: false };
    const buildingPrim = { show: false };
    priv.catalogCells.set("0_0", {
      landmarkPrim,
      buildingPrim,
      wallPrim: null,
      hugeRockPrim: null,
      detailRockPrim: null,
      landmarkState: "ready",
      buildingState: "ready",
      wallState: "ready",
      hugeRockState: "ready",
      detailRockState: "ready",
      landmarks: [],
      buildings: [],
      walls: [],
      hugeRocks: [],
      detailRocks: [],
      coveredLandmarks: [{ key: "landmark.p3d", positionASL: [100, 100, 10] }],
      coveredBuildings: [{ key: "house.p3d", positionASL: [300, 300, 10] }],
      coveredWalls: [],
      exagBuilt: 1,
      lastUsed: 0,
    });

    // Enter building tier at 1700m -> both landmark and building primitives show.
    mgr.updateCamera(256, 256, false, 256, 256, 0, 1, 1700);
    expect(landmarkPrim.show).toBe(true);
    expect(buildingPrim.show).toBe(true);

    // Zoom slightly out to 1900m (inside 1750..2010 hysteresis band) -> building stays visible (no pop-out!).
    mgr.updateCamera(256, 256, false, 256, 256, 0, 1, 1900);
    expect(buildingPrim.show).toBe(true);

    // Zoom past exit threshold (2100m > 2010m) -> building hides while landmark stays visible.
    mgr.updateCamera(256, 256, false, 256, 256, 0, 1, 2100);
    expect(landmarkPrim.show).toBe(true);
    expect(buildingPrim.show).toBe(false);

    // Per-tier procedural coverage check: landmark visible + building hidden must NOT cover house at (300, 300)!
    priv.rebuildCoverageBuckets();
    const allCovered = Array.from(priv.coverageBuckets.values()).flat();
    expect(allCovered.some((c) => c.x === 100 && c.y === 100)).toBe(true);
    expect(allCovered.some((c) => c.x === 300 && c.y === 300)).toBe(false);

    // Small movement crossing entry threshold (1760m -> 1740m, delta=20m < 40m tolerance) must still trigger tier!
    mgr.updateCamera(256, 256, false, 256, 256, 0, 1, 1760);
    expect(buildingPrim.show).toBe(false);
    mgr.updateCamera(256, 256, false, 256, 256, 0, 1, 1740);
    expect(buildingPrim.show).toBe(true);

    mgr.dispose();
  });

  it("applies hysteresis to vegetation tiers without dropping small threshold crossings", async () => {
    const frame = new LocalWorldFrame(Cesium, 8192);
    const scene = makeFakeScene();
    const terrain = {
      getExaggeration: () => 1,
      sampleRenderedHeight: () => 10,
    } as unknown as CesiumTerrainManager;
    const mgr = new CesiumVegetationManager(Cesium, scene, frame, terrain, vi.fn());

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          schemaVersion: 1,
          worldId: "altis",
          worldSize: 8192,
          cellSizeM: 512,
          treeCount: 1,
          bushCount: 0,
          totalInstances: 1,
          cells: ["0_0"],
        }),
        { status: 200 },
      ),
    );
    try {
      await mgr.loadForWorld({ tileBaseUrl: "/images/maps/altis" } as WorldConfig);
    } finally {
      fetchSpy.mockRestore();
    }

    const priv = mgr as unknown as {
      loadedCells: Map<string, Array<[number, number, number, number, number]>>;
      activeTreeCells: Set<string>;
    };
    priv.loadedCells.set("0_0", [[256, 256, 4, 10, 0]]);

    // Start far away (1500m > 1320m exit) so tree tier is inactive, then approach 1160m -> still off.
    mgr.updateCamera(256, 256, 256, 256, 1500);
    expect(priv.activeTreeCells.size).toBe(0);
    mgr.updateCamera(256, 256, 256, 256, 1160);
    expect(priv.activeTreeCells.size).toBe(0);

    // Small 20m zoom step crossing 1150m -> enters tree tier!
    mgr.updateCamera(256, 256, 256, 256, 1140);
    expect(priv.activeTreeCells.has("0_0")).toBe(true);

    // Zoom back out to 1250m (within 1150..1320 hysteresis band) -> trees remain active!
    mgr.updateCamera(256, 256, 256, 256, 1250);
    expect(priv.activeTreeCells.has("0_0")).toBe(true);

    // Zoom past exit threshold (1350m > 1320m) -> trees deactivate.
    mgr.updateCamera(256, 256, 256, 256, 1350);
    expect(priv.activeTreeCells.size).toBe(0);

    mgr.dispose();
  });
});

describe("CesiumUnitManager atomic transitions and visible-mesh anchoring", () => {
  it("rebuilds moving unit batch immediately on model/icon membership change within 45ms throttle", () => {
    const frame = new LocalWorldFrame(Cesium, 8192);
    const fakeScene = makeFakeScene();
    const addedLabels: Array<{ position: Cesium.Cartesian3 }> = [];

    const fakeCesium = {
      ...Cesium,
      BillboardCollection: vi.fn(function () {
        return {
          add: vi.fn((o: Record<string, unknown>) => ({ ...o, show: true })),
          removeAll: vi.fn(),
        };
      }),
      LabelCollection: vi.fn(function () {
        return {
          add: vi.fn((o: { position: Cesium.Cartesian3 }) => {
            addedLabels.push(o);
            return { ...o, show: true };
          }),
          removeAll: vi.fn(),
        };
      }),
    } as unknown as typeof Cesium;

    const fakeTerrain = {
      getExaggeration: () => 1,
      sampleRawHeight: () => 10,
      sampleRenderedHeight: () => 10,
      sampleVisibleMeshHeight: () => 35,
    } as unknown as CesiumTerrainManager;

    const fakeIconCache = {
      get: vi.fn(() => null),
      getOrLoad: vi.fn(() => null),
    } as unknown as CanvasIconCache;

    const mgr = new CesiumUnitManager(fakeCesium, fakeScene, frame, fakeTerrain, fakeIconCache, vi.fn());
    const priv = mgr as unknown as {
      meshCache: Map<string, { positions: Float32Array; normals: Float32Array; indices: Uint16Array }>;
      buildFlatUnitPrimitive: () => unknown;
    };
    const dummyMesh = {
      positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
      normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
      indices: new Uint16Array([0, 1, 2]),
    };
    priv.meshCache.set("car", dummyMesh);
    const buildSpy = vi.spyOn(priv, "buildFlatUnitPrimitive").mockImplementation(() => ({ id: "batch" }));

    const entity = {
      id: 1,
      name: "V1",
      side: "WEST" as const,
      iconType: "car",
      iconVariant: "blufor",
      iconSize: [24, 24] as [number, number],
      x: 500,
      y: 500,
      z: 0,
      direction: 0,
      alive: 1 as const,
      isPlayer: true,
      isInVehicle: false,
      hitActive: false,
      opacity: 1,
    };
    const entity2 = { ...entity, id: 2, name: "V2", x: 510, y: 500 };

    const baseOpts = {
      visible: true,
      unitModelsEnabled: true,
      altitudeEnabled: false,
      labelsEnabled: true,
      occludeIcons: false,
      nameDisplayMode: "all" as const,
      cameraEyeArma: [500, 500, 100] as [number, number, number],
      cameraBearingDeg: 0,
      viewportHeight: 900,
      fovy: Math.PI / 3,
    };

    // Frame 1: entity 1 rendered as 3D model (builds static batch while stationary).
    mgr.sync([entity], baseOpts);
    expect(buildSpy).toHaveBeenCalledTimes(1);
    // Label anchored to visible mesh height (35m) + consistent 2.4m offset = 37.4m.
    const [, , lblZModel] = frame.fixedToArma(addedLabels[0].position);
    expect(lblZModel).toBeCloseTo(37.4, 1);

    // Frame 2 immediately: entity 2 enters model batch -> MUST rebuild immediately!
    mgr.sync([entity, entity2], baseOpts);
    expect(buildSpy).toHaveBeenCalledTimes(2);

    // Frame 2b immediately: identical unchanged scene skips rebuild cleanly!
    mgr.sync([entity, entity2], baseOpts);
    expect(buildSpy).toHaveBeenCalledTimes(2);

    // Frame 2c immediately: moving entity updates at display refresh (no 30 FPS throttle)!
    mgr.sync([entity, { ...entity2, x: 499, interpolating: true }], baseOpts);
    expect(buildSpy).toHaveBeenCalledTimes(4); // static batch drops id 2 + moving batch builds id 2

    // Frame 3: zoom far out so entity 1 switches to billboard -> label elevation stays 37.4m (no jump!).
    mgr.sync([entity], { ...baseOpts, cameraEyeArma: [500, 500, 5000] });
    const [, , lblZIcon] = frame.fixedToArma(addedLabels[0].position);
    expect(lblZIcon).toBeCloseTo(37.4, 1);

    mgr.dispose();
  });
});
