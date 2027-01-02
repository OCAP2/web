import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Cesium from "cesium";
import { LocalWorldFrame } from "../coordinates";
import { CesiumBuildingManager, buildingApiFetchInit } from "../structures";
import type { CesiumTerrainManager } from "../terrain";
import type { MissionStructureDef, WorldConfig } from "../../../data/types";
import { setAuthToken } from "../../../data/apiClient";
import type { Briefing3DRecord } from "../../map3d.types";

interface FakePrimitive {
  show: boolean;
  appearance: unknown;
  modelMatrix?: Cesium.Matrix4;
  destroy?: ReturnType<typeof vi.fn>;
  opts?: Record<string, unknown>;
}

function makeFakeScene() {
  const items: FakePrimitive[] = [];
  return {
    primitives: {
      items,
      add: vi.fn((p: FakePrimitive) => {
        items.push(p);
        return p;
      }),
      remove: vi.fn((p: FakePrimitive) => {
        const idx = items.indexOf(p);
        if (idx >= 0) items.splice(idx, 1);
      }),
    },
  } as unknown as Cesium.Scene & {
    primitives: {
      items: FakePrimitive[];
      add: ReturnType<typeof vi.fn>;
      remove: ReturnType<typeof vi.fn>;
    };
  };
}

function makeFakeTerrain(opts?: {
  exag?: number;
  rawHeight?: (x: number, y: number) => number;
  renderedHeight?: (x: number, y: number) => number;
}) {
  let exag = opts?.exag ?? 1;
  const rawFn = opts?.rawHeight ?? (() => 10);
  const renFn = opts?.renderedHeight ?? rawFn;
  return {
    setExaggeration(v: number) {
      exag = v;
    },
    getExaggeration: vi.fn(() => exag),
    sampleRawHeight: vi.fn((x: number, y: number) => rawFn(x, y)),
    sampleRenderedHeight: vi.fn((x: number, y: number) => renFn(x, y)),
  } as unknown as CesiumTerrainManager & { setExaggeration: (v: number) => void };
}

function makeFakeCesium(overrides?: {
  fromGltfAsync?: ReturnType<typeof vi.fn>;
}) {
  const fromGltfAsync =
    overrides?.fromGltfAsync ??
    vi.fn(async (opts: { modelMatrix: Cesium.Matrix4; show?: boolean }) => ({
      show: opts.show ?? true,
      modelMatrix: opts.modelMatrix,
      destroy: vi.fn(),
    }));

  const MaterialCtor = Object.assign(
    vi.fn(function (opts: unknown) {
      return { opts, uniforms: {} as Record<string, unknown>, isDestroyed: () => false, destroy: vi.fn() };
    }),
    { DefaultImageId: Cesium.Material.DefaultImageId },
  );
  const MaterialAppearanceCtor = vi.fn(function (opts: unknown) {
    return { kind: "material", ...(opts as object) };
  }) as unknown as typeof Cesium.MaterialAppearance & {
    MaterialSupport: typeof Cesium.MaterialAppearance.MaterialSupport;
  };
  MaterialAppearanceCtor.MaterialSupport = Cesium.MaterialAppearance.MaterialSupport;

  const PerInstanceColorAppearanceCtor = vi.fn(function (opts: unknown) {
    return { kind: "perInstance", ...(opts as object) };
  });

  const PrimitiveCtor = vi.fn(function (opts: Record<string, unknown>) {
    return {
      show: true,
      appearance: opts.appearance,
      opts,
      destroy: vi.fn(),
    };
  });

  return {
    ...Cesium,
    Material: MaterialCtor,
    MaterialAppearance: MaterialAppearanceCtor,
    PerInstanceColorAppearance: PerInstanceColorAppearanceCtor,
    Primitive: PrimitiveCtor,
    Model: { fromGltfAsync },
  } as unknown as typeof Cesium & { Model: { fromGltfAsync: ReturnType<typeof vi.fn> } };
}

function mockCanvasElement() {
  const origCreate = document.createElement.bind(document);
  return vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
    if (tag === "canvas") {
      const canvas = origCreate("canvas");
      canvas.getContext = (() => ({
        fillStyle: "",
        strokeStyle: "",
        lineWidth: 0,
        fillRect: vi.fn(),
        beginPath: vi.fn(),
        arc: vi.fn(),
        ellipse: vi.fn(),
        moveTo: vi.fn(),
        lineTo: vi.fn(),
        fill: vi.fn(),
        stroke: vi.fn(),
      })) as unknown as HTMLCanvasElement["getContext"];
      return canvas;
    }
    return origCreate(tag);
  }) as typeof document.createElement);
}

/** Build a valid GLB ArrayBuffer matching decodeSimpleGlbMesh requirements. */
function makeGlbBuffer(options?: {
  vertexCount?: number;
  useUint32?: boolean;
  zeroNormal?: boolean;
  bvByteOffset?: number;
  accByteOffset?: number;
  omitByteOffsets?: boolean;
  magic?: number;
  jsonChunkType?: number;
  binChunkType?: number;
  json?: object;
  truncateBin?: boolean;
}): ArrayBuffer {
  const vCount = options?.vertexCount ?? 3;
  const iCount = vCount >= 3 ? Math.floor(vCount / 3) * 3 : 3;
  const useU32 = options?.useUint32 ?? false;
  const bvOff = options?.bvByteOffset ?? 0;
  const accOff = options?.accByteOffset ?? 0;

  const posBytes = vCount * 12;
  const normBytes = vCount * 12;
  const colBytes = vCount * 4;
  const idxElemSize = useU32 ? 4 : 2;
  const idxBytesRaw = iCount * idxElemSize;
  const idxBytes = Math.ceil(idxBytesRaw / 4) * 4;

  const basePad = bvOff + accOff;
  const binPayload = new Uint8Array(basePad + posBytes + normBytes + colBytes + idxBytes);
  const posArr = new Float32Array(binPayload.buffer, basePad, vCount * 3);
  const normArr = new Float32Array(binPayload.buffer, basePad + posBytes, vCount * 3);
  const colArr = new Uint8Array(binPayload.buffer, basePad + posBytes + normBytes, vCount * 4);

  for (let i = 0; i < vCount; i++) {
    posArr[i * 3] = i % 3 === 1 ? 2 : 0;
    posArr[i * 3 + 1] = i % 3 === 2 ? 3 : 0;
    posArr[i * 3 + 2] = 0;
    if (!options?.zeroNormal) {
      normArr[i * 3] = 0;
      normArr[i * 3 + 1] = 1;
      normArr[i * 3 + 2] = 0;
    }
    colArr[i * 4] = 200;
    colArr[i * 4 + 1] = 180;
    colArr[i * 4 + 2] = 160;
    colArr[i * 4 + 3] = 255;
  }

  if (useU32) {
    const idxArr = new Uint32Array(binPayload.buffer, basePad + posBytes + normBytes + colBytes, iCount);
    for (let i = 0; i < iCount; i++) idxArr[i] = i % vCount;
  } else {
    const idxArr = new Uint16Array(binPayload.buffer, basePad + posBytes + normBytes + colBytes, iCount);
    for (let i = 0; i < iCount; i++) idxArr[i] = i % vCount;
  }

  const gltfJson =
    options?.json ??
    {
      meshes: [
        {
          primitives: [
            {
              attributes: { POSITION: 0, NORMAL: 1, COLOR_0: 2 },
              indices: 3,
            },
          ],
        },
      ],
      accessors: [
        options?.omitByteOffsets
          ? { bufferView: 0, componentType: 5126, count: vCount }
          : { bufferView: 0, byteOffset: accOff, componentType: 5126, count: vCount },
        { bufferView: 1, byteOffset: 0, componentType: 5126, count: vCount },
        { bufferView: 2, byteOffset: 0, componentType: 5121, count: vCount },
        { bufferView: 3, byteOffset: 0, componentType: useU32 ? 5125 : 5123, count: iCount },
      ],
      bufferViews: [
        options?.omitByteOffsets
          ? { byteLength: posBytes + accOff }
          : { byteOffset: bvOff, byteLength: posBytes + accOff },
        { byteOffset: basePad + posBytes, byteLength: normBytes },
        { byteOffset: basePad + posBytes + normBytes, byteLength: colBytes },
        { byteOffset: basePad + posBytes + normBytes + colBytes, byteLength: idxBytesRaw },
      ],
    };

  const rawJson = new TextEncoder().encode(JSON.stringify(gltfJson));
  const paddedJsonLen = Math.ceil(rawJson.length / 4) * 4;
  const jsonBytes = new Uint8Array(paddedJsonLen);
  jsonBytes.fill(0x20);
  jsonBytes.set(rawJson);

  const binChunkByteLen = options?.truncateBin ? 4 : binPayload.byteLength;
  const totalLen = 12 + 8 + paddedJsonLen + 8 + binChunkByteLen;
  const out = new ArrayBuffer(totalLen);
  const view = new DataView(out);
  view.setUint32(0, options?.magic ?? 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, totalLen, true);
  view.setUint32(12, paddedJsonLen, true);
  view.setUint32(16, options?.jsonChunkType ?? 0x4e4f534a, true);
  new Uint8Array(out, 20, paddedJsonLen).set(jsonBytes);
  const binOff = 20 + paddedJsonLen;
  view.setUint32(binOff, options?.truncateBin ? 9999 : binPayload.byteLength, true);
  view.setUint32(binOff + 4, options?.binChunkType ?? 0x004e4942, true);
  new Uint8Array(out, binOff + 8, binChunkByteLen).set(binPayload.subarray(0, binChunkByteLen));
  return out;
}

function gzipBytes(text: string): Uint8Array {
  return new Uint8Array(gzipSync(Buffer.from(text, "utf8")));
}

async function flushAsync(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

const realSetTimeout = globalThis.setTimeout;

async function waitFor(cond: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let tick = 0;
  while (Date.now() < deadline) {
    if (cond()) return;
    if (tick++ < 5) {
      await new Promise<void>((r) => setImmediate(r));
    } else {
      await new Promise<void>((r) => realSetTimeout(r, 2));
    }
  }
}

function makeMissionStruct(
  id: number,
  overrides?: Partial<MissionStructureDef>,
): MissionStructureDef {
  return {
    id,
    className: "Land_Box_F",
    model: "",
    positionASL: [100, 200, 10],
    vectorDir: [0, 1, 0],
    vectorUp: [0, 0, 1],
    scale: 1,
    startFrame: 0,
    endFrame: 1000,
    ...overrides,
  };
}

function makeBriefingMarker(
  id: number,
  type: string,
  pos: [number, number],
  opts?: { alpha?: number; direction?: number; hasState?: boolean },
): Briefing3DRecord {
  const hasState = opts?.hasState ?? true;
  return {
    id,
    def: {
      type,
      color: "ffffff",
      shape: "ICON",
      text: "",
      size: [1, 1],
      brush: "Solid",
      side: "GLOBAL",
      layer: "briefingMarkers",
    },
    state: hasState
      ? {
          position: pos,
          direction: opts?.direction ?? 0,
          alpha: opts?.alpha ?? 1,
        }
      : null,
  };
}

function rectRing(cx: number, cy: number, w: number, h: number): Array<[number, number]> {
  const hw = w / 2;
  const hh = h / 2;
  return [
    [cx - hw, cy - hh],
    [cx + hw, cy - hh],
    [cx + hw, cy + hh],
    [cx - hw, cy + hh],
    [cx - hw, cy - hh],
  ];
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

describe("CesiumBuildingManager comprehensive coverage", () => {
  let rafQueue: Array<{ id: number; cb: FrameRequestCallback }> = [];
  let nextRafId = 1;
  let origCreateObjUrl: typeof URL.createObjectURL;
  let origRevokeObjUrl: typeof URL.revokeObjectURL;
  let restoreBlobStream: (() => void) | null = null;

  beforeEach(() => {
    rafQueue = [];
    nextRafId = 1;
    mockCanvasElement();
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.push({ id, cb });
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      rafQueue = rafQueue.filter((item) => item.id !== id);
    });
    origCreateObjUrl = URL.createObjectURL;
    origRevokeObjUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => `blob:synthetic-${Math.random()}`);
    URL.revokeObjectURL = vi.fn();

    // Only polyfill Blob.prototype.stream when missing (jsdom); keep native Response and DecompressionStream intact.
    restoreBlobStream = installBlobStreamPolyfill();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    URL.createObjectURL = origCreateObjUrl;
    URL.revokeObjectURL = origRevokeObjUrl;
    restoreBlobStream?.();
    restoreBlobStream = null;
    setAuthToken(null);
  });

  const flushRaf = (maxSteps = 50) => {
    let steps = 0;
    while (rafQueue.length > 0 && steps++ < maxSteps) {
      const batch = rafQueue.splice(0, rafQueue.length);
      for (const item of batch) {
        item.cb(performance.now());
      }
    }
  };

  it("handles buildingApiFetchInit with and without viewer token", () => {
    setAuthToken(null);
    expect(buildingApiFetchInit("force-cache")).toEqual({ cache: "force-cache" });
    setAuthToken("synthetic-token");
    expect(buildingApiFetchInit("no-cache")).toEqual({
      headers: { Authorization: "Bearer synthetic-token" },
      cache: "no-store",
    });
  });

  it("reports mode/count/catalog state and toggles surface textures across all primitives", async () => {
    const frame = new LocalWorldFrame(Cesium, 8192);
    const scene = makeFakeScene();
    const terrain = makeFakeTerrain();
    const onDirty = vi.fn();
    const mgr = new CesiumBuildingManager(makeFakeCesium(), scene, frame, terrain, onDirty);

    expect(mgr.getMode()).toBe("none");
    expect(mgr.getCount()).toBe(0);
    expect(mgr.hasCatalog()).toBe(false);
    expect(mgr.getActiveCatalogCount()).toBe(0);

    // No-op when setting same value.
    mgr.setTexturesEnabled(true);
    expect(onDirty).not.toHaveBeenCalled();

    // No-op when loadForWorld has no tileBaseUrl.
    await mgr.loadForWorld({} as WorldConfig);
    expect(mgr.hasCatalog()).toBe(false);

    // Toggle textures with empty primitives.
    mgr.setTexturesEnabled(false);
    expect(onDirty).toHaveBeenCalledTimes(1);

    // Inject every primitive slot to verify setTexturesEnabled updates all of them.
    const landmarkPrim = { show: true, appearance: null } as unknown as FakePrimitive;
    const buildingPrim = { show: true, appearance: null } as unknown as FakePrimitive;
    const wallPrim = { show: true, appearance: null } as unknown as FakePrimitive;
    const hugeRockPrim = { show: true, appearance: null } as unknown as FakePrimitive;
    const detailRockPrim = { show: true, appearance: null } as unknown as FakePrimitive;
    const cellPrim = { show: true, appearance: null } as unknown as FakePrimitive;
    const proxyPrim = { show: true, appearance: null } as unknown as FakePrimitive;
    const trenchPrim = { show: true, appearance: null } as unknown as FakePrimitive;

    const priv = mgr as unknown as {
      catalogCells: Map<string, Record<string, unknown>>;
      cellPrimitives: Map<string, FakePrimitive>;
      missionProxyPrimitive: FakePrimitive | null;
      trenchPrimitive: FakePrimitive | null;
      catalogModels: Map<string, unknown>;
      placementIndex: { schemaVersion: number; cellSizeM: number; totalInstances: number; cells: string[] } | null;
      missionCatalogModels: Map<number, { model: { show: boolean } | null }>;
    };

    priv.catalogCells.set("0_0", {
      landmarkPrim,
      buildingPrim,
      wallPrim,
      hugeRockPrim,
      detailRockPrim,
    });
    priv.catalogCells.set("1_0", {
      landmarkPrim: null,
      buildingPrim: null,
      wallPrim: null,
      hugeRockPrim: null,
      detailRockPrim: null,
    });
    priv.catalogModels.set("a.p3d", { key: "a.p3d", glbHash: "h1", sizeM: [10, 5, 10], pivot: "base" });
    priv.placementIndex = { schemaVersion: 1, cellSizeM: 512, totalInstances: 42, cells: ["0_0"] };

    mgr.setMode("catalog");
    // Attach fake primitives after setMode (setMode clears procedural/mission/trench primitives).
    priv.cellPrimitives.set("0_0", cellPrim);
    priv.missionProxyPrimitive = proxyPrim;
    priv.trenchPrimitive = trenchPrim;
    priv.missionCatalogModels.set(1, { model: { show: true } });
    priv.missionCatalogModels.set(2, { model: { show: false } });
    priv.missionCatalogModels.set(3, { model: null });
    expect(mgr.getMode()).toBe("catalog");
    expect(mgr.getCount()).toBe(42);
    expect(mgr.getActiveCatalogCount()).toBe(1);

    // Same normalized mode is a no-op.
    mgr.setMode("roofed");
    expect(mgr.getMode()).toBe("catalog");

    mgr.setTexturesEnabled(true);
    expect((landmarkPrim.appearance as { kind: string }).kind).toBe("material");
    expect((buildingPrim.appearance as { kind: string }).kind).toBe("material");
    expect((wallPrim.appearance as { kind: string }).kind).toBe("material");
    expect((hugeRockPrim.appearance as { kind: string }).kind).toBe("material");
    expect((detailRockPrim.appearance as { kind: string }).kind).toBe("material");
    expect((cellPrim.appearance as { kind: string }).kind).toBe("material");
    expect((proxyPrim.appearance as { kind: string }).kind).toBe("material");
    expect((trenchPrim.appearance as { kind: string }).kind).toBe("material");

    mgr.setTexturesEnabled(false);
    expect((landmarkPrim.appearance as { kind: string }).kind).toBe("perInstance");
    expect((trenchPrim.appearance as { kind: string }).kind).toBe("perInstance");

    // Switching away from roofed hides catalog cells.
    mgr.setMode("extrusion");
    expect(mgr.getMode()).toBe("extrusion");
    expect(landmarkPrim.show).toBe(false);
    expect(hugeRockPrim.show).toBe(false);

    mgr.dispose();
  });

  it("loads gzipped and plain footprints, classifies procedural roof types, handles edge cases and cache hits", async () => {
    const frame = new LocalWorldFrame(Cesium, 8192);
    const scene = makeFakeScene();
    const terrain = makeFakeTerrain({
      renderedHeight: (x, y) => {
        if (x > 2500 && x < 2600 && y < 200) return -5; // underwater cell
        if (x > 3100 && x < 3200 && y < 200) return 1.0; // waterfront pier
        return 10;
      },
    });
    const onDirty = vi.fn();
    const mgr = new CesiumBuildingManager(makeFakeCesium(), scene, frame, terrain, onDirty);
    mgr.setMode("roofed");

    const features = [
      // Gable houses (multiple indices for all 3 roof color hash branches)
      ...Array.from({ length: 12 }, (_, i) => ({
        geometry: { type: "Polygon", coordinates: [rectRing(100 + i * 25, 100, 10, 6)] },
        properties: { height: 5, color: [180, 170, 160] },
      })),
      // Hangar (length >= 16, width >= 9, height >= 4.2)
      {
        geometry: { type: "Polygon", coordinates: [rectRing(500, 100, 22, 12)] },
        properties: { height: 7 },
      },
      // Tall tower (height > 9.5) and square tall parapet (ratio < 1.25, height > 6.5)
      {
        geometry: { type: "Polygon", coordinates: [rectRing(560, 100, 10, 8)] },
        properties: { height: 14, color: [200, 200, 200] },
      },
      {
        geometry: { type: "Polygon", coordinates: [rectRing(600, 100, 6, 6)] },
        properties: { height: 7.5 },
      },
      // CW ring with spanU < spanV (exercises ring reverse + box axis swap)
      {
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [650, 100],
              [650, 120],
              [658, 120],
              [658, 100],
              [650, 100],
            ],
          ],
        },
        properties: { height: 5 },
      },
      // Triangle (n === 3) and concave L-shape polygon (ear-clipping)
      {
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [700, 100],
              [710, 100],
              [705, 110],
              [700, 100],
            ],
          ],
        },
        properties: { height: 4 },
      },
      {
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [750, 100],
              [770, 100],
              [770, 105],
              [755, 105],
              [755, 120],
              [750, 120],
              [750, 100],
            ],
          ],
        },
        properties: { height: 4 },
      },
      // >12 vertices polygon -> fitOrientedBox returns null -> extrusion
      {
        geometry: {
          type: "Polygon",
          coordinates: [
            Array.from({ length: 14 }, (_, i) => {
              const a = (i / 14) * Math.PI * 2;
              return [820 + Math.cos(a) * 6, 100 + Math.sin(a) * 6];
            }),
          ],
        },
        properties: { height: 5 },
      },
      // Degenerate zero-area / tiny polygon (polyArea < 4) + zero-length duplicate edge
      {
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [860, 100],
              [860, 100],
              [861, 100],
              [860, 101],
            ],
          ],
        },
        properties: { height: 4 },
      },
      // Waterfront pier caisson (maxG < 2.5 && height > 25 -> capped at 6.0)
      {
        geometry: { type: "Polygon", coordinates: [rectRing(3150, 100, 8, 8)] },
        properties: { height: 45 },
      },
      // Underwater cell (all features below -1m -> cell emits no primitive)
      {
        geometry: { type: "Polygon", coordinates: [rectRing(2550, 100, 8, 8)] },
        properties: { height: 5 },
      },
      // Second cell (1_0) to test cell sorting across frames
      {
        geometry: { type: "Polygon", coordinates: [rectRing(1200, 100, 8, 8)] },
        properties: { height: 120 }, // clamped to 80
      },
      // Invalid entries filtered out
      { geometry: { type: "Point", coordinates: [0, 0] } },
      { geometry: { type: "Polygon", coordinates: [[[0, 0], [1, 0]]] } },
      {
        geometry: {
          type: "Polygon",
          coordinates: [[["bad" as unknown as number], [0, 0], [1, 0], [0, 1]]],
        },
      },
      {
        geometry: {
          type: "Polygon",
          coordinates: [[[0, 0], [0, 0], [1, 0], [0, 0]]],
        },
      },
      {
        geometry: { type: "Polygon", coordinates: [rectRing(900, 100, 4, 4)] },
        properties: { height: -2 }, // falls back to 4
      },
      // Collinear/self-crossing ring (triggers earFound=false break)
      {
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [930, 100],
              [940, 110],
              [940, 100],
              [930, 110],
              [930, 100],
            ],
          ],
        },
        properties: { height: 4 },
      },
    ];

    const gz = gzipBytes(JSON.stringify({ features }));
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/tiles/houses.geojson.gz")) {
        return new Response(gz as BodyInit, { status: 200 });
      }
      return new Response("", { status: 404 });
    });

    await mgr.loadForWorld({ tileBaseUrl: "/images/maps/synth/" } as WorldConfig);
    flushRaf();

    expect(mgr.getMode()).toBe("roofed");
    expect(mgr.getCount()).toBeGreaterThan(15);
    expect(scene.primitives.items.length).toBeGreaterThan(0);

    // Loading same URL again skips refetching houses.geojson.gz.
    const callsBefore = fetchSpy.mock.calls.filter(([u]) => String(u).endsWith("houses.geojson.gz")).length;
    await mgr.loadForWorld({ tileBaseUrl: "/images/maps/synth" } as WorldConfig);
    const callsAfter = fetchSpy.mock.calls.filter(([u]) => String(u).endsWith("houses.geojson.gz")).length;
    expect(callsAfter).toBe(callsBefore);

    // Switching to extrusion and invalidating terrain rebuilds cells.
    mgr.setMode("extrusion");
    flushRaf();
    terrain.setExaggeration(1.5);
    mgr.invalidateTerrain();
    flushRaf();
    expect(scene.primitives.items.length).toBeGreaterThan(0);

    // Time-slicing across rAF frames: simulate slow performance.now so step defers to next frame.
    let now = 0;
    const perfSpy = vi.spyOn(performance, "now").mockImplementation(() => {
      now += 10;
      return now;
    });
    mgr.invalidateTerrain();
    expect(rafQueue.length).toBeGreaterThan(0);
    flushRaf();
    perfSpy.mockRestore();

    // Cancel pending rebuild rAF on dispose.
    const perfSpy2 = vi.spyOn(performance, "now").mockImplementation(() => {
      now += 10;
      return now;
    });
    mgr.invalidateTerrain();
    mgr.dispose();
    perfSpy2.mockRestore();
  });

  it("handles plain JSON array footprints, missing DecompressionStream fallback, bad JSON, and malformed catalog/index", async () => {
    const frame = new LocalWorldFrame(Cesium, 8192);
    const scene = makeFakeScene();
    const mgr = new CesiumBuildingManager(makeFakeCesium(), scene, frame, makeFakeTerrain(), vi.fn());
    mgr.setMode("roofed");

    const plainArray = JSON.stringify([
      {
        geometry: { type: "Polygon", coordinates: [rectRing(50, 50, 6, 6)] },
        properties: { height: 5, color: [100, 120, 140] },
      },
    ]);

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/api/v1/buildings/catalog")) {
        return new Response(
          JSON.stringify({
            schemaVersion: 1,
            models: {
              "valid.p3d": { key: "valid.p3d", glbHash: "abc", sizeM: [10, 5, 10], pivot: "base" },
              "nohash.p3d": { key: "nohash.p3d", glbHash: "", sizeM: [1, 1, 1], pivot: "base" },
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/buildings/index.json")) {
        return new Response(JSON.stringify({ schemaVersion: 2, cellSizeM: 0, cells: "bad" }), { status: 200 });
      }
      if (url.endsWith("/tiles/houses.geojson.gz")) {
        return new Response(plainArray, { status: 200 });
      }
      return new Response("", { status: 404 });
    });

    await mgr.loadForWorld({ tileBaseUrl: "/images/maps/plain" } as WorldConfig);
    flushRaf();
    expect(mgr.getCount()).toBe(1);
    expect(mgr.hasCatalog()).toBe(false);

    // Gzip bytes with DecompressionStream undefined falls through to TextDecoder.
    vi.stubGlobal("DecompressionStream", undefined);
    const gz = gzipBytes(plainArray);
    fetchSpy.mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/tiles/houses.geojson.gz")) {
        return new Response(gz as BodyInit, { status: 200 });
      }
      throw new Error("offline");
    });
    await mgr.loadForWorld({ tileBaseUrl: "/images/maps/nogz" } as WorldConfig);

    // Invalid JSON shape ({}) yields empty array and exercises missing catalog.models branch.
    fetchSpy.mockImplementation(async () => new Response(JSON.stringify({}), { status: 200 }));
    await mgr.loadForWorld({ tileBaseUrl: "/images/maps/emptyobj" } as WorldConfig);

    // 404 responses are ignored safely.
    fetchSpy.mockResolvedValue(new Response("", { status: 404 }));
    await mgr.loadForWorld({ tileBaseUrl: "/images/maps/missing" } as WorldConfig);

    mgr.dispose();
  });

  it("handles dispose during loadForWorld without mutating state", async () => {
    const frame = new LocalWorldFrame(Cesium, 8192);
    const scene = makeFakeScene();
    const mgr = new CesiumBuildingManager(makeFakeCesium(), scene, frame, makeFakeTerrain(), vi.fn());
    mgr.setMode("roofed");

    const pendingResolvers: Array<(r: Response) => void> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise<Response>((res) => {
          pendingResolvers.push(res);
        }),
    );

    const loadP = mgr.loadForWorld({ tileBaseUrl: "/images/maps/slow" } as WorldConfig);
    mgr.dispose();
    for (const r of pendingResolvers) {
      r(new Response("{}", { status: 200 }));
    }
    await loadP;
    expect(mgr.getCount()).toBe(0);
  });

  it("streams catalog cells, classifies tiers, caps rocks, culls behind camera, handles negative/zero scale, LRU evicts, and updates procedural coverage", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const frame = new LocalWorldFrame(Cesium, 16384);
    const scene = makeFakeScene();
    const terrain = makeFakeTerrain({ exag: 1.2, rawHeight: () => 10, renderedHeight: () => 14 });
    const onDirty = vi.fn();
    const fakeCesium = makeFakeCesium();
    const mgr = new CesiumBuildingManager(fakeCesium, scene, frame, terrain, onDirty);
    mgr.setMode("roofed");

    const glbU16 = makeGlbBuffer({ vertexCount: 3, useUint32: false });
    const glbZeroNorm = makeGlbBuffer({ vertexCount: 3, useUint32: false, zeroNormal: true });
    const glbU32 = makeGlbBuffer({ vertexCount: 3, useUint32: true, bvByteOffset: 4, accByteOffset: 4 });

    const catalogModels = {
      "a3/land/landmark.p3d": { key: "a3/land/landmark.p3d", glbHash: "h_land", sizeM: [20, 15, 18], pivot: "base" },
      "a3/bld/house.p3d": { key: "a3/bld/house.p3d", glbHash: "h_house", sizeM: [8, 5, 6], pivot: "base" },
      "a3/bld/wall.p3d": { key: "a3/bld/wall.p3d", glbHash: "h_wall", sizeM: [4, 1.5, 0.5], pivot: "base" },
      "a3/bld/tiny.p3d": { key: "a3/bld/tiny.p3d", glbHash: "h_tiny", sizeM: [1.2, 0.9, 1.0], pivot: "base" },
      "a3/bld/flat.p3d": { key: "a3/bld/flat.p3d", glbHash: "h_flat", sizeM: [10, 0.3, 10], pivot: "base" },
      "a3/pavements/side.p3d": { key: "a3/pavements/side.p3d", glbHash: "h_pave", sizeM: [5, 1.0, 5], pivot: "base" },
      "a3/rocks/boulder.p3d": { key: "a3/rocks/boulder.p3d", glbHash: "h_rock", sizeM: [8, 7, 8], pivot: "base" },
      "a3/rock/pebble.p3d": { key: "a3/rock/pebble.p3d", glbHash: "h_peb", sizeM: [2, 1.5, 2], pivot: "base" },
      "a3/bld/badmesh.p3d": { key: "a3/bld/badmesh.p3d", glbHash: "h_bad", sizeM: [8, 5, 6], pivot: "base" },
      "a3/bld/failmesh.p3d": { key: "a3/bld/failmesh.p3d", glbHash: "h_fail", sizeM: [8, 5, 6], pivot: "base" },
    };

    const placements00 = [
      { id: "l1", key: "\\A3\\Land\\Landmark.p3d", positionASL: [100, 100, 10], rotationXYZW: [0, 0, 0, 1], scale: [1, 1, 1], footprintCenter: [100, 100] },
      { id: "h1", key: "a3/bld/house.p3d", positionASL: [200, 200, 10], rotationXYZW: [0, 0, 0, 1], scale: [-1, 1, 1] }, // flipWinding
      { id: "h2", key: "a3/bld/house.p3d", positionASL: [240, 200, 10], rotationXYZW: [0, 0, 0, 1], scale: [0, 0, 0] }, // zero scale guard
      { id: "h3", key: "a3/bld/badmesh.p3d", positionASL: [260, 200, 10], rotationXYZW: [0, 0, 0, 1], scale: [1, 1, 1] }, // decoded null skipped
      { id: "h4", key: "a3/bld/failmesh.p3d", positionASL: [280, 200, 10], rotationXYZW: [0, 0, 0, 1], scale: [1, 1, 1] }, // fetch throws
      { id: "w1", key: "a3/bld/wall.p3d", positionASL: [300, 200, 10], rotationXYZW: [0, 0, 0, 1], scale: [1, 1, 1] },
      { id: "w2", key: "a3/bld/tiny.p3d", positionASL: [310, 200, 10], rotationXYZW: [0, 0, 0, 1], scale: [1, 1, 1] },
      { id: "f1", key: "a3/bld/flat.p3d", positionASL: [320, 200, 10], rotationXYZW: [0, 0, 0, 1], scale: [1, 1, 1] },
      { id: "p1", key: "a3/pavements/side.p3d", positionASL: [330, 200, 10], rotationXYZW: [0, 0, 0, 1], scale: [1, 1, 1] },
      { id: "u1", key: "a3/missing/unknown.p3d", positionASL: [340, 200, 10], rotationXYZW: [0, 0, 0, 1], scale: [1, 1, 1] },
      // > 400 huge rocks and > 400 detail rocks to test ROCK_MAX_PER_CELL capping & sorting
      ...Array.from({ length: 405 }, (_, i) => ({
        id: `hr_${i}`,
        key: "a3/rocks/boulder.p3d",
        positionASL: [100 + (i % 20) * 5, 100 + Math.floor(i / 20) * 5, 10],
        rotationXYZW: [0, 0, 0, 1],
        scale: [1, 1, 1 + (i % 3) * 0.1],
        kind: "rock" as const,
      })),
      ...Array.from({ length: 405 }, (_, i) => ({
        id: `dr_${i}`,
        key: "a3/rock/pebble.p3d",
        positionASL: [200 + (i % 20) * 2, 200 + Math.floor(i / 20) * 2, 10],
        rotationXYZW: [0, 0, 0, 1],
        scale: [1, 1, 1 + (i % 3) * 0.1],
      })),
    ];

    const cellKeys = ["0_0", "0_2", "1_0", "2_0", "0_-2"];
    const cellGz = gzipBytes(JSON.stringify(placements00));
    const houseGz = gzipBytes(
      JSON.stringify({
        features: [
          {
            geometry: { type: "Polygon", coordinates: [rectRing(100, 100, 8, 8)] }, // covered by l1
            properties: { height: 6 },
          },
          {
            geometry: { type: "Polygon", coordinates: [rectRing(450, 450, 8, 8)] }, // not covered
            properties: { height: 6 },
          },
        ],
      }),
    );

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/api/v1/buildings/catalog")) {
        return new Response(JSON.stringify({ schemaVersion: 1, models: catalogModels }), { status: 200 });
      }
      if (url.endsWith("/buildings/index.json")) {
        return new Response(
          JSON.stringify({ schemaVersion: 1, cellSizeM: 512, totalInstances: 100, cells: cellKeys }),
          { status: 200 },
        );
      }
      if (url.endsWith("/tiles/houses.geojson.gz")) {
        return new Response(houseGz as BodyInit, { status: 200 });
      }
      if (url.includes("/buildings/0_0.json.gz")) {
        return new Response(cellGz as BodyInit, { status: 200 });
      }
      if (url.includes("/buildings/0_2.json.gz")) {
        return new Response(JSON.stringify({ not: "array" }), { status: 200 });
      }
      if (url.includes("/buildings/1_0.json.gz")) {
        return new Response("", { status: 404 });
      }
      if (url.includes("/buildings/2_0.json.gz")) {
        throw new Error("network");
      }
      if (url.includes("/h_land.glb") || url.includes("/h_house.glb")) {
        return new Response(glbU16, { status: 200 });
      }
      if (url.includes("/h_wall.glb") || url.includes("/h_tiny.glb")) {
        return new Response(glbZeroNorm, { status: 200 });
      }
      if (url.includes("/h_rock.glb") || url.includes("/h_peb.glb")) {
        return new Response(glbU32, { status: 200 });
      }
      if (url.includes("/h_bad.glb")) {
        return new Response(new ArrayBuffer(8), { status: 200 });
      }
      if (url.includes("/h_fail.glb")) {
        throw new Error("glb error");
      }
      return new Response("", { status: 404 });
    });

    await mgr.loadForWorld({ tileBaseUrl: "/images/maps/catworld" } as WorldConfig);
    flushRaf();

    // Move camera close to cell 0_0 looking North (cell 0_-2 is behind cam and >450m away -> culled).
    mgr.updateCamera(256, 256, true, 256, 256, 0, 1, 400);
    await waitFor(() => {
      flushRaf();
      return mgr.getActiveCatalogCount() > 0;
    });

    // All 5 tiers for cell 0_0 should be built and active.
    expect(mgr.getActiveCatalogCount()).toBeGreaterThan(0);

    // Run debounced coverage sync timer -> rebuilds procedural cell excluding covered footprint.
    vi.advanceTimersByTime(250);
    await flushAsync(10);

    // Calling updateCamera with tiny movement & no tier change returns early.
    const callCount = onDirty.mock.calls.length;
    mgr.updateCamera(260, 260, false, 260, 260, 0, 1, 405);
    expect(onDirty.mock.calls.length).toBe(callCount);

    // Zoom out past all exit thresholds so every tier turns off & coverage updates.
    mgr.updateCamera(256, 256, false, 256, 256, 0, 1, 4000);
    expect(mgr.getActiveCatalogCount()).toBe(0);

    // Force exag change -> existing catalog cell primitive gets rebuilt.
    terrain.setExaggeration(2.0);
    mgr.updateCamera(256, 256, true, 256, 256, 0, 1, 400);
    await waitFor(() => {
      flushRaf();
      return mgr.getActiveCatalogCount() > 0;
    });
    expect(mgr.getActiveCatalogCount()).toBeGreaterThan(0);

    // Test LRU eviction when catalogCells > 28 (skipping active & loading cells).
    const priv = mgr as unknown as {
      catalogCells: Map<string, Record<string, unknown>>;
      validPlacementCells: Set<string>;
      loadedCells: Map<string, unknown[]>;
    };
    for (let i = 1; i <= 32; i++) {
      const ck = `${i + 10}_0`;
      priv.catalogCells.set(ck, {
        landmarkPrim: { show: false },
        buildingPrim: null,
        wallPrim: null,
        hugeRockPrim: null,
        detailRockPrim: null,
        landmarkState: i === 1 ? "loading" : "ready",
        buildingState: "ready",
        wallState: "ready",
        hugeRockState: "ready",
        detailRockState: "ready",
        landmarks: [],
        buildings: [],
        walls: [],
        hugeRocks: [],
        detailRocks: [],
        coveredLandmarks: [],
        coveredBuildings: [],
        coveredWalls: [],
        exagBuilt: 2.0,
        lastUsed: i,
      });
    }
    mgr.updateCamera(256, 256, true, 256, 256, 0, 1, 400);
    expect(priv.catalogCells.size).toBe(28);
    expect(priv.catalogCells.has("11_0")).toBe(true); // loading cell protected from eviction

    // invalidateTerrain clears catalog cells and schedules fresh camera update.
    mgr.invalidateTerrain();
    await flushAsync(30);
    flushRaf();

    mgr.dispose();
  });

  it("covers GLB fetch priority queue (>8 concurrent), cell fetch queue (>6 concurrent), and Uint32 batched primitives", async () => {
    const frame = new LocalWorldFrame(Cesium, 16384);
    const scene = makeFakeScene();
    const terrain = makeFakeTerrain();
    const mgr = new CesiumBuildingManager(makeFakeCesium(), scene, frame, terrain, vi.fn());
    mgr.setMode("roofed");

    const startedHashes: string[] = [];
    const resolvers = new Map<string, (r: Response) => void>();

    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url.includes("/buildings/assets/")) {
        const hash = url.split("/").pop()!.replace(".glb", "");
        startedHashes.push(hash);
        return new Promise<Response>((res) => {
          resolvers.set(hash, res);
        });
      }
      if (url.includes("/buildings/cell_")) {
        return new Promise<Response>((res) => {
          resolvers.set(url, res);
        });
      }
      return Promise.resolve(new Response("", { status: 404 }));
    });

    const priv = mgr as unknown as {
      tileBaseUrl: string;
      getDecodedCatalogMesh: (hash: string, pri?: number) => Promise<unknown>;
      fetchPlacementCell: (cellKey: string) => void;
      buildBatchedCatalogPrimitive: (
        ck: string,
        cs: number,
        items: Array<{ p: unknown; glbHash: string }>,
        meshes: Map<string, { positions: Float32Array; normals: Float32Array; colors: Uint8Array; indices: Uint16Array | Uint32Array }>,
        exag: number,
        isRock: boolean,
      ) => FakePrimitive | null;
      startCatalogTierBuild: (
        ck: string,
        cs: number,
        rec: Record<string, unknown>,
        tier: string,
        exag: number,
        dist: number,
      ) => void;
      catalogCells: Map<string, Record<string, unknown>>;
    };

    priv.tileBaseUrl = "/images/maps/q";

    // Enqueue 12 GLB fetches: only 8 run concurrently; 4 wait in priority queue.
    const glbPromises = Array.from({ length: 12 }, (_, i) =>
      priv.getDecodedCatalogMesh(`h${i}`, 12 - i),
    );
    expect(startedHashes).toHaveLength(8);
    // Repeat hash returns cached promise.
    expect(priv.getDecodedCatalogMesh("h0", 1)).toBe(glbPromises[0]);

    // Finish one to pump highest priority (lowest number) next.
    resolvers.get("h0")!(new Response(new ArrayBuffer(4), { status: 404 }));
    await flushAsync(6);
    expect(startedHashes).toHaveLength(9);

    // Enqueue 9 cell fetches: only 6 inflight at once.
    for (let i = 0; i < 9; i++) {
      priv.fetchPlacementCell(`cell_${i}`);
    }
    priv.fetchPlacementCell("cell_0"); // duplicate ignored
    expect(Array.from(resolvers.keys()).filter((k) => k.includes("/buildings/cell_"))).toHaveLength(6);

    // Empty tier transitions directly to ready.
    const emptyRec = {
      landmarkState: "idle",
      buildingState: "idle",
      wallState: "idle",
      hugeRockState: "idle",
      detailRockState: "idle",
      landmarks: [],
      buildings: [],
      walls: [],
      hugeRocks: [],
      detailRocks: [],
    };
    priv.catalogCells.set("empty", emptyRec);
    priv.startCatalogTierBuild("empty", 512, emptyRec, "wall", 1, 100);
    expect(emptyRec.wallState).toBe("ready");

    // Non-ok response / error in startCatalogTierBuild handled.
    const failRec = {
      landmarkState: "idle",
      landmarks: [{ p: { id: "x", key: "a", positionASL: [0, 0, 0], rotationXYZW: [0, 0, 0, 1], scale: [1, 1, 1] }, glbHash: "h_err" }],
    };
    priv.catalogCells.set("fail", failRec);
    vi.spyOn(priv, "getDecodedCatalogMesh").mockRejectedValueOnce(new Error("boom"));
    priv.startCatalogTierBuild("fail", 512, failRec, "landmark", 1, 10);
    await flushAsync(6);
    expect(failRec.landmarkState).toBe("idle");

    // buildBatchedCatalogPrimitive returns null when all meshes are missing or 0 verts.
    expect(
      priv.buildBatchedCatalogPrimitive(
        "0_0",
        512,
        [{ p: { id: "a", key: "k", positionASL: [0, 0, 0], rotationXYZW: [0, 0, 0, 1], scale: [1, 1, 1] }, glbHash: "missing" }],
        new Map(),
        1,
        false,
      ),
    ).toBeNull();

    // buildBatchedCatalogPrimitive with >65535 vertices exercises Uint32Array index buffer.
    const bigMesh = {
      positions: new Float32Array(3000 * 3),
      normals: new Float32Array(3000 * 3),
      colors: new Uint8Array(3000 * 4),
      indices: new Uint16Array([0, 1, 2]),
    };
    const bigItems = Array.from({ length: 22 }, (_, i) => ({
      p: { id: `b${i}`, key: "k", positionASL: [i, 0, 0], rotationXYZW: [0, 0, 0, 1], scale: [1, 1, 1] },
      glbHash: "big",
    }));
    const bigPrim = priv.buildBatchedCatalogPrimitive(
      "0_0",
      512,
      bigItems,
      new Map([["big", bigMesh]]),
      1,
      true,
    );
    expect(bigPrim).not.toBeNull();

    // Dispose while fetches are inflight cancels cleanly (queued promises intentionally stay orphaned after clear).
    mgr.dispose();
    for (const r of resolvers.values()) {
      r(new Response(makeGlbBuffer(), { status: 200 }));
    }
    await flushAsync(10);
  });

  it("handles startCatalogTierBuild returning null primitive and missing mesh inside item loop", async () => {
    const frame = new LocalWorldFrame(Cesium, 8192);
    const scene = makeFakeScene();
    const mgr = new CesiumBuildingManager(makeFakeCesium(), scene, frame, makeFakeTerrain(), vi.fn());
    mgr.setMode("roofed");

    const priv = mgr as unknown as {
      catalogCells: Map<string, Record<string, unknown>>;
      activeBuildingCells: Set<string>;
      activeWallCells: Set<string>;
      activeHugeRockCells: Set<string>;
      activeDetailRockCells: Set<string>;
      activeLandmarkCells: Set<string>;
      startCatalogTierBuild: (
        ck: string,
        cs: number,
        rec: Record<string, unknown>,
        tier: string,
        exag: number,
        dist: number,
      ) => void;
      getDecodedCatalogMesh: (h: string) => Promise<unknown>;
      buildBatchedCatalogPrimitive: (
        ck: string,
        cs: number,
        items: Array<{ p: unknown; glbHash: string }>,
        meshes: Map<string, { positions: Float32Array; normals: Float32Array; colors: Uint8Array; indices: Uint16Array }>,
        exag: number,
        isRock: boolean,
      ) => FakePrimitive | null;
      markProceduralCellDirtyForCatalogCell: (ck: string, cs: number, sched?: boolean) => void;
      flushDirtyProceduralCells: () => void;
      rebuildCoverageBuckets: () => void;
      isCoveredByCatalog: (cx: number, cy: number) => boolean;
      coverageBucketsDirty: boolean;
      activeCatalogCount: number;
      catalogModels: Map<string, { key: string; glbHash: string; sizeM: [number, number, number]; pivot: string }>;
      placementIndex: { schemaVersion: number; cellSizeM: number; totalInstances: number; cells: string[] };
    };

    // Mixed present/missing mesh in buildBatchedCatalogPrimitive.
    const mesh = {
      positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
      normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
      colors: new Uint8Array([100, 100, 100, 255, 100, 100, 100, 255, 100, 100, 100, 255]),
      indices: new Uint16Array([0, 1, 2]),
    };
    const p = priv.buildBatchedCatalogPrimitive(
      "0_0",
      512,
      [
        { p: { id: "1", key: "k", positionASL: [0, 0, 0], rotationXYZW: [0, 0, 0, 1], scale: [1, 1, 1] }, glbHash: "ok" },
        { p: { id: "2", key: "k", positionASL: [0, 0, 0], rotationXYZW: [0, 0, 0, 1], scale: [1, 1, 1] }, glbHash: "miss" },
      ],
      new Map([["ok", mesh]]),
      1,
      false,
    );
    expect(p).not.toBeNull();

    // Non-finite positions produce null primitive when mesh has 0 indices.
    expect(
      priv.buildBatchedCatalogPrimitive(
        "0_0",
        512,
        [{ p: { id: "1", key: "k", positionASL: [0, 0, 0], rotationXYZW: [0, 0, 0, 1], scale: [1, 1, 1] }, glbHash: "empty" }],
        new Map([["empty", { positions: new Float32Array(3), normals: new Float32Array(3), colors: new Uint8Array(4), indices: new Uint16Array(0) }]]),
        1,
        false,
      ),
    ).toBeNull();

    // Stale record in enqueueCellBuild callback.
    vi.spyOn(priv, "getDecodedCatalogMesh").mockResolvedValue(mesh);
    const staleRec = {
      wallState: "idle",
      walls: [{ p: { id: "1", key: "k", positionASL: [0, 0, 0], rotationXYZW: [0, 0, 0, 1], scale: [1, 1, 1] }, glbHash: "ok" }],
    };
    priv.catalogCells.set("stale", staleRec);
    priv.startCatalogTierBuild("stale", 512, staleRec, "wall", 1, 10);
    await flushAsync(6);
    priv.catalogCells.delete("stale");
    flushRaf();

    // Coverage buckets fallback span=6 when model not found in catalogModels, and covered/uncovered checks.
    priv.catalogModels.clear();
    priv.catalogModels.set("other.p3d", { key: "other.p3d", glbHash: "h_other", sizeM: [6, 6, 6], pivot: "base" });
    priv.placementIndex = { schemaVersion: 1, cellSizeM: 512, totalInstances: 1, cells: ["0_0"] };
    priv.catalogCells.set("0_0", {
      landmarkPrim: { show: true },
      buildingPrim: { show: true },
      wallPrim: { show: true },
      coveredLandmarks: [{ key: "unknown.p3d", positionASL: [100, 100, 0] }],
      coveredBuildings: [{ key: "unknown2.p3d", positionASL: [200, 200, 0], footprintCenter: [205, 205] }],
      coveredWalls: [{ key: "unknown3.p3d", positionASL: [300, 300, 0] }],
    });
    priv.activeCatalogCount = 3;
    priv.coverageBucketsDirty = true;
    expect(priv.isCoveredByCatalog(100, 100)).toBe(true);
    expect(priv.isCoveredByCatalog(205, 205)).toBe(true);
    expect(priv.isCoveredByCatalog(300, 300)).toBe(true);
    expect(priv.isCoveredByCatalog(900, 900)).toBe(false);

    // flushDirtyProceduralCells no-op when empty.
    priv.flushDirtyProceduralCells();
    // markProceduralCellDirtyForCatalogCell with schedule=false does not set timer.
    priv.markProceduralCellDirtyForCatalogCell("0_0", 512, false);
    mgr.dispose();
  });

  it("manages mission structures with GLB catalog matching, fallbacks, updates, errors, and teardown", async () => {
    const frame = new LocalWorldFrame(Cesium, 8192);
    const scene = makeFakeScene();
    const terrain = makeFakeTerrain({ exag: 1, rawHeight: () => 10, renderedHeight: () => 10 });
    const fakeDestroy = vi.fn<() => void>();
    const fromGltfAsync = vi.fn<
      (opts: { modelMatrix: Cesium.Matrix4; show?: boolean }) => Promise<{
        show: boolean;
        modelMatrix: Cesium.Matrix4;
        destroy: () => void;
      } | null>
    >(async (opts) => ({
      show: opts.show ?? true,
      modelMatrix: opts.modelMatrix,
      destroy: fakeDestroy,
    }));
    const fakeCesium = makeFakeCesium({ fromGltfAsync });
    const onDirty = vi.fn();
    const mgr = new CesiumBuildingManager(fakeCesium, scene, frame, terrain, onDirty);
    mgr.setMode("roofed");

    const priv = mgr as unknown as {
      catalogModels: Map<string, { key: string; glbHash: string; sizeM: [number, number, number]; pivot: string }>;
      missionCatalogModels: Map<number, { model: FakePrimitive | null; loading: boolean; failed: boolean; exagBuilt: number; glbHash: string }>;
    };
    priv.catalogModels.set("a3/cargo.p3d", { key: "a3/cargo.p3d", glbHash: "h_cargo", sizeM: [6, 4, 6], pivot: "base" });
    priv.catalogModels.set("a3/cargo2.p3d", { key: "a3/cargo2.p3d", glbHash: "h_cargo2", sizeM: [6, 4, 6], pivot: "base" });
    priv.catalogModels.set("a3/blobfail.p3d", { key: "a3/blobfail.p3d", glbHash: "h_blobfail", sizeM: [6, 4, 6], pivot: "base" });
    priv.catalogModels.set("a3/modelfail.p3d", { key: "a3/modelfail.p3d", glbHash: "h_modelfail", sizeM: [6, 4, 6], pivot: "base" });
    priv.catalogModels.set("a3/nullmodel.p3d", { key: "a3/nullmodel.p3d", glbHash: "h_nullmodel", sizeM: [6, 4, 6], pivot: "base" });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("h_blobfail")) return new Response("", { status: 404 });
      if (url.includes("h_cargo") || url.includes("h_modelfail") || url.includes("h_nullmodel")) {
        return new Response(new Blob(["glb"]), { status: 200 });
      }
      return new Response("", { status: 404 });
    });

    // Duplicate signature is skipped.
    mgr.setMissionStructures([]);

    // Mix of catalog GLB, blob failure, model reject, model null, and box proxy.
    fromGltfAsync.mockImplementationOnce(async (opts: { modelMatrix: Cesium.Matrix4; show?: boolean }) => ({
      show: opts.show ?? true,
      modelMatrix: opts.modelMatrix,
      destroy: fakeDestroy,
    }));
    fromGltfAsync.mockRejectedValueOnce(new Error("gltf fail"));
    fromGltfAsync.mockResolvedValueOnce(null);

    const s1 = makeMissionStruct(1, { model: "\\a3\\cargo.p3d" });
    const s2 = makeMissionStruct(2, { model: "a3/modelfail.p3d" });
    const s3 = makeMissionStruct(3, { model: "a3/nullmodel.p3d" });
    const s4 = makeMissionStruct(4, { model: "a3/blobfail.p3d" });
    const s5 = makeMissionStruct(5, {
      model: "a3/not_in_catalog.p3d",
      bboxMin: [-1, -2, 0],
      bboxMax: [1, 2, 3],
    });
    const s6 = makeMissionStruct(6, { model: "" }); // default bbox proxy

    mgr.setMissionStructures([s1, s2, s3, s4, s5, s6]);
    // While still loading, rebuild hits `if (rec.loading) continue;`.
    mgr.invalidateTerrain();

    await flushAsync(20);
    expect(priv.missionCatalogModels.get(1)?.model?.show).toBe(true);
    expect(priv.missionCatalogModels.get(2)?.failed).toBe(true);
    expect(priv.missionCatalogModels.get(3)?.failed).toBe(true);
    expect(priv.missionCatalogModels.get(4)?.failed).toBe(true);
    expect(mgr.getCount()).toBe(6);

    // Changing exaggeration refreshes existing modelMatrix.
    terrain.setExaggeration(1.8);
    mgr.invalidateTerrain();
    expect(priv.missionCatalogModels.get(1)?.exagBuilt).toBe(1.8);

    // Changing glbHash removes old model and loads new one.
    mgr.setMissionStructures([makeMissionStruct(1, { model: "a3/cargo2.p3d" }), s5]);
    await flushAsync(20);
    expect(priv.missionCatalogModels.get(1)?.glbHash).toBe("h_cargo2");

    // Removing structure hides its model.
    mgr.setMissionStructures([s5]);
    expect(priv.missionCatalogModels.get(1)?.model?.show).toBe(false);

    // Switching mode to none hides all mission catalog models.
    mgr.setMode("none");
    expect(priv.missionCatalogModels.get(1)?.model?.show).toBe(false);

    // 5 quads * 2 tris * 3 verts = 30 verts/box; 2200 boxes = 66000 verts > 65535, hitting the Uint32 index branch.
    mgr.setMode("extrusion");
    const manyBoxes = Array.from({ length: 2200 }, (_, i) =>
      makeMissionStruct(100 + i, { positionASL: [i, 0, 0] }),
    );
    mgr.setMissionStructures(manyBoxes);
    expect(mgr.getCount()).toBe(2200);

    // Revoke error during dispose is swallowed.
    URL.revokeObjectURL = vi.fn(() => {
      throw new Error("revoke fail");
    });

    // Trigger a late model load that resolves after dispose -> calls model.destroy().
    mgr.setMode("roofed");
    let resolveLateModel!: (m: { show: boolean; modelMatrix: Cesium.Matrix4; destroy: () => void }) => void;
    fromGltfAsync.mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolveLateModel = res;
        }),
    );
    mgr.setMissionStructures([makeMissionStruct(999, { model: "a3/cargo.p3d" })]);
    await flushAsync(4);
    mgr.dispose();
    resolveLateModel({
      show: true,
      modelMatrix: Cesium.Matrix4.IDENTITY,
      destroy: () => {
        throw new Error("destroy fail");
      },
    });
    await flushAsync(6);
  });

  it("renders trenches, caches/retries trench GLBs, handles invalid/empty/U32 trenches, and cleans up on mode none or dispose", async () => {
    const frame = new LocalWorldFrame(Cesium, 8192);
    const scene = makeFakeScene();
    const terrain = makeFakeTerrain();
    const onDirty = vi.fn();
    const mgr = new CesiumBuildingManager(makeFakeCesium(), scene, frame, terrain, onDirty);

    // Mode none removes any existing trenchPrimitive and returns.
    mgr.syncTrenches([makeBriefingMarker(1, "trench", [100, 100])]);
    expect(scene.primitives.items).toHaveLength(0);

    mgr.setMode("roofed");

    const glbValid = makeGlbBuffer({ vertexCount: 3 });
    const glbZeroNorm = makeGlbBuffer({ vertexCount: 3, zeroNormal: true });
    const glbBig = makeGlbBuffer({ vertexCount: 300 }); // 220 instances -> 66000 verts -> Uint32Array

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/trench_small.glb")) return new Response(glbValid, { status: 200 });
      if (url.endsWith("/trench_big.glb")) return new Response(glbZeroNorm, { status: 200 });
      if (url.endsWith("/trench_long.glb")) return new Response(glbBig, { status: 200 });
      if (url.endsWith("/trench_short.glb")) return new Response("", { status: 404 });
      if (url.endsWith("/trench_giant.glb")) throw new Error("network");
      return new Response(glbValid, { status: 200 });
    });

    const markers = [
      makeBriefingMarker(1, "trench", [100, 100], { direction: 45 }),
      makeBriefingMarker(2, "TRENCH_BIG", [120, 100]),
      makeBriefingMarker(3, "trench_short", [140, 100]),
      makeBriefingMarker(4, "trench_giant", [160, 100]),
      makeBriefingMarker(5, "trench_vehicle", [180, 100]),
      makeBriefingMarker(6, "mil_dot", [200, 100]), // non-trench ignored
      makeBriefingMarker(7, "trench_small", [220, 100], { alpha: 0 }), // hidden ignored
      makeBriefingMarker(8, "trench_small", [240, 100], { hasState: false }), // null state ignored
    ];

    // First sync kicks off fetches.
    mgr.syncTrenches(markers);
    await flushAsync(20);

    // Second sync builds batched trench primitive.
    mgr.syncTrenches(markers);
    expect(scene.primitives.items).toHaveLength(1);

    // Third sync with identical signature is a no-op.
    const addCount = scene.primitives.add.mock.calls.length;
    mgr.syncTrenches(markers);
    expect(scene.primitives.add.mock.calls.length).toBe(addCount);

    // Clearing markers removes trench primitive.
    mgr.syncTrenches([]);
    expect(scene.primitives.items).toHaveLength(0);

    // Uint32 trench batch (>65535 verts).
    const bigMarkers = Array.from({ length: 220 }, (_, i) =>
      makeBriefingMarker(100 + i, "trench_long", [i * 2, 100]),
    );
    mgr.syncTrenches(bigMarkers);
    await flushAsync(10);
    mgr.syncTrenches(bigMarkers);
    expect(scene.primitives.items).toHaveLength(1);

    // Empty decoded mesh returns without adding primitive.
    const priv = mgr as unknown as {
      trenchMeshResolved: Map<string, { positions: Float32Array; normals: Float32Array; colors: Uint8Array; indices: Uint16Array }>;
    };
    priv.trenchMeshResolved.set("trench_small", {
      positions: new Float32Array(0),
      normals: new Float32Array(0),
      colors: new Uint8Array(0),
      indices: new Uint16Array(0),
    });
    mgr.syncTrenches([makeBriefingMarker(1, "trench_small", [100, 100])]);
    expect(scene.primitives.items).toHaveLength(0);

    // Switching mode to none removes any existing trenchPrimitive.
    priv.trenchMeshResolved.set("trench_small", {
      positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
      normals: new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]),
      colors: new Uint8Array([100, 100, 100, 255, 100, 100, 100, 255, 100, 100, 100, 255]),
      indices: new Uint16Array([0, 1, 2]),
    });
    mgr.syncTrenches([makeBriefingMarker(1, "trench_small", [101, 100])]);
    expect(scene.primitives.items).toHaveLength(1);
    mgr.setMode("none");
    expect(scene.primitives.items).toHaveLength(0);

    // Re-add on roofed and dispose to hit trench cleanup in dispose(), plus syncTrenches after dispose.
    mgr.setMode("roofed");
    mgr.syncTrenches([makeBriefingMarker(1, "trench_small", [100, 100])]);
    mgr.dispose();
    mgr.syncTrenches([makeBriefingMarker(1, "trench_small", [100, 100])]);
    expect(scene.primitives.items).toHaveLength(0);
  });

  it("rejects all malformed GLB variants via trench decoder", async () => {
    const frame = new LocalWorldFrame(Cesium, 8192);
    const scene = makeFakeScene();
    const mgr = new CesiumBuildingManager(makeFakeCesium(), scene, frame, makeFakeTerrain(), vi.fn());
    mgr.setMode("roofed");

    const badBuffers: Array<[string, ArrayBuffer]> = [
      ["trench_small", new ArrayBuffer(10)], // too short
      ["trench_big", makeGlbBuffer({ magic: 0xdeadbeef })], // bad magic
      ["trench_short", makeGlbBuffer({ jsonChunkType: 0x11111111 })], // bad JSON chunk
      ["trench_long", makeGlbBuffer({ binChunkType: 0x22222222 })], // bad BIN chunk
      ["trench_giant", makeGlbBuffer({ truncateBin: true })], // BIN length exceeds buffer
      ["trench_vehicle", makeGlbBuffer({ json: { meshes: [] } })], // missing primitive/accessors
    ];

    const bufMap = new Map(badBuffers);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const name = String(input).split("/").pop()!.replace(".glb", "");
      return new Response(bufMap.get(name) ?? new ArrayBuffer(0), { status: 200 });
    });

    mgr.syncTrenches(badBuffers.map(([name], i) => makeBriefingMarker(i + 1, name, [i * 10, 0])));
    await flushAsync(20);

    const priv = mgr as unknown as { trenchMeshResolved: Map<string, unknown> };
    for (const [name] of badBuffers) {
      expect(priv.trenchMeshResolved.get(name)).toBeNull();
    }

    // Also test jsonEnd + 8 > buffer.byteLength and missing accessor/bufferView branches.
    const badJsonLenBuf = new ArrayBuffer(24);
    const badView = new DataView(badJsonLenBuf);
    badView.setUint32(0, 0x46546c67, true);
    badView.setUint32(12, 100, true);
    badView.setUint32(16, 0x4e4f534a, true);

    const missingBvBuf = makeGlbBuffer({
      json: {
        meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1, COLOR_0: 2 }, indices: 3 }] }],
        accessors: [
          { bufferView: 99, count: 3 },
          { bufferView: 0, count: 0 },
          { count: 3 },
          { bufferView: 0, count: 3 },
        ],
        bufferViews: [{ byteOffset: 0, byteLength: 36 }],
      },
    });

    const missingColBuf = makeGlbBuffer({
      json: {
        meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2 }] }],
        accessors: [
          { bufferView: 0, count: 3 },
          { bufferView: 0, count: 3 },
          { bufferView: 0, count: 3 },
        ],
        bufferViews: [{ byteOffset: 0, byteLength: 36 }],
      },
    });

    priv.trenchMeshResolved.clear();
    const privAny = priv as unknown as { trenchMeshCache: Map<string, unknown> };
    privAny.trenchMeshCache.clear();
    bufMap.set("trench_small", badJsonLenBuf);
    bufMap.set("trench_big", missingBvBuf);
    bufMap.set("trench_short", missingColBuf);

    mgr.syncTrenches([
      makeBriefingMarker(10, "trench_small", [0, 0]),
      makeBriefingMarker(11, "trench_big", [10, 0]),
      makeBriefingMarker(12, "trench_short", [20, 0]),
    ]);
    await flushAsync(20);
    expect(priv.trenchMeshResolved.get("trench_small")).toBeNull();
    expect(priv.trenchMeshResolved.get("trench_big")).toBeNull();
    expect(priv.trenchMeshResolved.get("trench_short")).toBeNull();

    mgr.dispose();
  });

  it("handles huge procedural cells (>65535 vertices) with Uint32Array indices", async () => {
    const frame = new LocalWorldFrame(Cesium, 8192);
    const scene = makeFakeScene();
    const mgr = new CesiumBuildingManager(makeFakeCesium(), scene, frame, makeFakeTerrain(), vi.fn());
    mgr.setMode("roofed");

    // Each gable house emits ~28 verts -> 2400 houses in one 1024m cell > 65535 verts.
    const features = Array.from({ length: 2400 }, (_, i) => ({
      geometry: {
        type: "Polygon",
        coordinates: [rectRing(10 + (i % 50) * 18, 10 + Math.floor(i / 50) * 18, 8, 6)],
      },
      properties: { height: 5 },
    }));

    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ features }), { status: 200 }));
    await mgr.loadForWorld({ tileBaseUrl: "/images/maps/bigcell" } as WorldConfig);
    flushRaf();
    expect(scene.primitives.items).toHaveLength(1);
    mgr.dispose();
  });

  it("covers remaining branch guards, disposal races, short-first-edge box orientation, and multi-cell sorting", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const frame = new LocalWorldFrame(Cesium, 8192);
    const scene = makeFakeScene();
    const terrain = makeFakeTerrain();
    const mgr = new CesiumBuildingManager(makeFakeCesium(), scene, frame, terrain, vi.fn());
    mgr.setMode("roofed");

    // 1) Ring with interior duplicate vertex (len < 1e-4) and ring whose FIRST edge is the short side (spanU < spanV).
    const features = [
      {
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [100, 100],
              [100, 100],
              [110, 100],
              [110, 106],
              [100, 106],
              [100, 100],
            ],
          ],
        },
        properties: { height: 5 },
      },
      {
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [200, 200],
              [206, 200],
              [206, 220],
              [200, 220],
              [200, 200],
            ],
          ],
        },
        properties: { height: 5 },
      },
    ];
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ features }), { status: 200 }));
    await mgr.loadForWorld({ tileBaseUrl: "/images/maps/orient" } as WorldConfig);
    flushRaf();
    expect(scene.primitives.items.length).toBeGreaterThan(0);

    const priv = mgr as unknown as {
      trenchPrimitive: FakePrimitive | null;
      catalogModels: Map<string, { key: string; glbHash: string; sizeM: [number, number, number]; pivot: string }>;
      placementIndex: { schemaVersion: number; cellSizeM: number; totalInstances: number; cells: string[] } | null;
      validPlacementCells: Set<string>;
      loadedCells: Map<string, unknown[]>;
      catalogCells: Map<string, Record<string, unknown>>;
      syncCatalogCells: (
        l: Set<string>,
        b: Set<string>,
        w: Set<string>,
        hr: Set<string>,
        dr: Set<string>,
        d: Map<string, number>,
      ) => void;
      enqueueCellBuild: (fn: () => void) => void;
      cellBuildRafId: number | null;
      clearCatalogCells: () => void;
      markProceduralCellDirtyForCatalogCell: (ck: string, cs: number, sched?: boolean) => void;
      flushDirtyProceduralCells: () => void;
      coverageSyncTimerId: ReturnType<typeof setTimeout> | null;
      isCoveredByCatalog: (cx: number, cy: number) => boolean;
      buildBatchedCatalogPrimitive: (
        ck: string,
        cs: number,
        items: Array<{ p: unknown; glbHash: string }>,
        meshes: Map<string, { positions: Float32Array; normals: Float32Array; colors: Uint8Array; indices: Uint16Array }>,
        exag: number,
        isRock: boolean,
      ) => FakePrimitive | null;
      getCachedGlbUrl: (h: string) => Promise<string | null>;
      getDecodedCatalogMesh: (h: string) => Promise<unknown>;
      rebuildSingleCell: (ck: string) => void;
      activeCatalogCount: number;
    };

    // 2) Multi-cell sorting in syncCatalogCells (hits sort comparator + missing distance fallback + missing loadedCells continue).
    priv.catalogModels.set("house.p3d", { key: "house.p3d", glbHash: "hh", sizeM: [6, 5, 6], pivot: "base" });
    priv.placementIndex = { schemaVersion: 1, cellSizeM: 512, totalInstances: 2, cells: ["0_0", "1_0", "2_0"] };
    priv.validPlacementCells = new Set(["0_0", "1_0", "2_0"]);
    priv.loadedCells.set("0_0", []);
    priv.loadedCells.set("1_0", []);
    // Note: "2_0" intentionally NOT in loadedCells to hit `if (!list) continue;`.
    priv.syncCatalogCells(
      new Set(["0_0", "1_0", "2_0"]),
      new Set(),
      new Set(),
      new Set(),
      new Set(),
      new Map([["0_0", 100]]), // "1_0" and "2_0" hit ?? 99999 fallback
    );

    // 3) isCoveredByCatalog early return when activeCatalogCount === 0.
    priv.activeCatalogCount = 0;
    expect(priv.isCoveredByCatalog(10, 10)).toBe(false);

    // 4) buildBatchedCatalogPrimitive with NaN position -> !Number.isFinite(minX) returns null.
    const nanMesh = {
      positions: new Float32Array([NaN, NaN, NaN, NaN, NaN, NaN, NaN, NaN, NaN]),
      normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
      colors: new Uint8Array(12),
      indices: new Uint16Array([0, 1, 2]),
    };
    expect(
      priv.buildBatchedCatalogPrimitive(
        "0_0",
        512,
        [{ p: { id: "nan", key: "k", positionASL: [0, 0, 0], rotationXYZW: [0, 0, 0, 1], scale: [1, 1, 1] }, glbHash: "nan" }],
        new Map([["nan", nanMesh]]),
        1,
        false,
      ),
    ).toBeNull();

    // 5) flushDirtyProceduralCells cancels an active debounce timer.
    priv.markProceduralCellDirtyForCatalogCell("0_0", 512, true);
    expect(priv.coverageSyncTimerId).not.toBeNull();
    priv.flushDirtyProceduralCells();
    expect(priv.coverageSyncTimerId).toBeNull();

    // 6) clearCatalogCells cancels a pending cellBuildRafId.
    priv.enqueueCellBuild(() => undefined);
    expect(priv.cellBuildRafId).not.toBeNull();
    priv.clearCatalogCells();
    expect(priv.cellBuildRafId).toBeNull();

    // 7) syncTrenches removes existing trenchPrimitive when mode is "none".
    const fakeTrenchPrim = { show: true, appearance: null } as FakePrimitive;
    priv.trenchPrimitive = fakeTrenchPrim;
    mgr.setMode("none");
    priv.trenchPrimitive = fakeTrenchPrim;
    mgr.syncTrenches([]);
    expect(priv.trenchPrimitive).toBeNull();

    // 8) rebuildSingleCell returns early when mode is "none".
    priv.rebuildSingleCell("0_0");

    // 9) Schedule a coverage timer, attach a trenchPrimitive, enqueue a cell build, start GLB + trench fetches, then dispose!
    mgr.setMode("roofed");
    priv.markProceduralCellDirtyForCatalogCell("0_0", 512, true);
    priv.trenchPrimitive = { show: true, appearance: null } as FakePrimitive;
    priv.enqueueCellBuild(() => undefined);

    const deferredResponses: Array<(r: Response) => void> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise<Response>((res) => {
          deferredResponses.push(res);
        }),
    );

    const cachedP = priv.getCachedGlbUrl("dispose_race");
    const decodedP = priv.getDecodedCatalogMesh("dispose_race_2");
    mgr.syncTrenches([makeBriefingMarker(50, "trench_small", [10, 10])]);
    // Re-attach fake trenchPrimitive right before dispose (syncTrenches above cleared it while loading).
    priv.trenchPrimitive = { show: true, appearance: null } as FakePrimitive;
    mgr.dispose();

    // Flush pending cell build rAF after dispose (hits disposed branch in pump).
    flushRaf();
    // Resolve deferred fetches after dispose (hits all post-fetch disposed guards).
    for (const r of deferredResponses) {
      r(new Response(makeGlbBuffer(), { status: 200 }));
    }
    await Promise.all([cachedP, decodedP]);
    await flushAsync(10);

    expect(priv.trenchPrimitive).toBeNull();
    expect(priv.coverageSyncTimerId).toBeNull();
  });

  it("covers GLB omitted byteOffsets, window-less origin fallbacks, texturesEnabled=false trench sig, and catch/dispose-mid-body paths", async () => {
    const frame = new LocalWorldFrame(Cesium, 8192);
    const scene = makeFakeScene();
    const terrain = makeFakeTerrain();
    const onDirty = vi.fn();
    const mgr = new CesiumBuildingManager(makeFakeCesium(), scene, frame, terrain, onDirty);
    mgr.setMode("roofed");

    // 1) Decode GLB with omitted bufferView.byteOffset and accessor.byteOffset (hits ?? 0 fallbacks).
    const glbOmittedOffsets = makeGlbBuffer({ vertexCount: 3, useUint32: false, omitByteOffsets: true });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(glbOmittedOffsets, { status: 200 }));
    mgr.setTexturesEnabled(false);
    mgr.syncTrenches([makeBriefingMarker(1, "trench_small", [20, 20])]);
    await waitFor(() => {
      mgr.syncTrenches([makeBriefingMarker(1, "trench_small", [20, 20])]);
      return scene.primitives.items.length > 0;
    });
    expect(scene.primitives.items.length).toBeGreaterThan(0);

    // 2) Window-undefined origin fallback in ensureTrenchMesh, resolveCatalogAssetUrl, and loadCatalogAndPlacementIndex.
    const seenUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      seenUrls.push(String(input));
      return new Response("", { status: 404 });
    });
    const priv = mgr as unknown as {
      getCachedGlbUrl: (h: string) => Promise<string | null>;
      getDecodedCatalogMesh: (h: string, p?: number) => Promise<unknown>;
      loadCatalogAndPlacementIndex: (base: string) => Promise<void>;
      missionCatalogModels: Map<number, { model: FakePrimitive | null; loading: boolean; failed: boolean; exagBuilt: number; glbHash: string }>;
      catalogModels: Map<string, { key: string; glbHash: string; sizeM?: [number, number, number]; pivot: string }>;
    };
    const origWindow = globalThis.window;
    vi.stubGlobal("window", undefined);
    try {
      mgr.syncTrenches([makeBriefingMarker(2, "trench_big", [30, 30])]);
      await priv.getCachedGlbUrl("nowin_hash");
      await priv.loadCatalogAndPlacementIndex("/images/maps/nowin");
    } finally {
      vi.stubGlobal("window", origWindow);
    }
    expect(seenUrls.some((u) => u.startsWith("http://localhost/") && u.includes("/models/trenches/trench_big.glb"))).toBe(true);
    expect(seenUrls.some((u) => u.startsWith("http://localhost/") && u.includes("/api/v1/buildings/assets/nowin_hash.glb"))).toBe(true);
    expect(seenUrls.some((u) => u.startsWith("http://localhost/") && u.includes("/api/v1/buildings/catalog"))).toBe(true);

    // 3) getCachedGlbUrl fetch rejection hits .catch(() => null).
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network down"));
    expect(await priv.getCachedGlbUrl("reject_hash")).toBeNull();

    // 4) Unchanged exagBuilt with forceMatrixRefresh=false reuses existing mission catalog model matrix.
    const fakeModel: FakePrimitive = {
      show: true,
      appearance: null,
      modelMatrix: Cesium.Matrix4.clone(Cesium.Matrix4.IDENTITY),
      destroy: vi.fn(),
    };
    priv.catalogModels.set("a3/keep.p3d", { key: "a3/keep.p3d", glbHash: "h_keep", sizeM: [4, 4, 4], pivot: "base" });
    priv.missionCatalogModels.set(10, {
      model: fakeModel,
      loading: false,
      failed: false,
      exagBuilt: terrain.getExaggeration(),
      glbHash: "h_keep",
    });
    const origMatrix = fakeModel.modelMatrix;
    mgr.setMissionStructures([
      makeMissionStruct(10, { model: "a3/keep.p3d" }),
      makeMissionStruct(11, { model: "a3/not_catalog.p3d" }),
    ]);
    expect(fakeModel.show).toBe(true);
    expect(fakeModel.modelMatrix).toBe(origMatrix);

    // 5) Dispose mid-body during ensureTrenchMesh.arrayBuffer, getCachedGlbUrl.blob, and getDecodedCatalogMesh.arrayBuffer.
    let resolveTrenchBuf!: (b: ArrayBuffer) => void;
    let resolveBlob!: (b: Blob) => void;
    let resolveMeshBuf!: (b: ArrayBuffer) => void;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("trench_long.glb")) {
        return {
          ok: true,
          arrayBuffer: () =>
            new Promise<ArrayBuffer>((res) => {
              resolveTrenchBuf = res;
            }),
        } as unknown as Response;
      }
      if (url.includes("mid_blob.glb")) {
        return {
          ok: true,
          blob: () =>
            new Promise<Blob>((res) => {
              resolveBlob = res;
            }),
        } as unknown as Response;
      }
      return {
        ok: true,
        arrayBuffer: () =>
          new Promise<ArrayBuffer>((res) => {
            resolveMeshBuf = res;
          }),
      } as unknown as Response;
    });

    mgr.syncTrenches([makeBriefingMarker(3, "trench_long", [40, 40])]);
    const midBlobP = priv.getCachedGlbUrl("mid_blob");
    const midMeshP = priv.getDecodedCatalogMesh("mid_mesh");
    await flushAsync(5);
    mgr.dispose();
    const dirtyAfterDispose = onDirty.mock.calls.length;
    resolveTrenchBuf(new ArrayBuffer(0));
    resolveBlob(new Blob(["glb"]));
    resolveMeshBuf(new ArrayBuffer(0));
    expect(await midBlobP).toBeNull();
    expect(await midMeshP).toBeNull();
    await flushAsync(10);
    expect(onDirty.mock.calls.length).toBe(dirtyAfterDispose);
  });

  it("covers GLB priority queue non-smaller comparison, invalid <3-point rings, eye-on-center culling, tier distance filtering, missing sizeM, stale tier build, null prim, and coverage bucket miss", async () => {
    const frame = new LocalWorldFrame(Cesium, 8192);
    const scene = makeFakeScene();
    const terrain = makeFakeTerrain({ exag: 1.0, rawHeight: () => 5, renderedHeight: () => 5 });
    const onDirty = vi.fn();
    const mgr = new CesiumBuildingManager(makeFakeCesium(), scene, frame, terrain, onDirty);
    mgr.setMode("roofed");

    const priv = mgr as unknown as {
      enqueueGlbFetch: <T>(priority: number, fn: () => Promise<T>) => Promise<T>;
      glbFetchInflight: number;
      catalogCells: Map<string, Record<string, unknown>>;
      validPlacementCells: Set<string>;
      loadedCells: Map<string, unknown[]>;
      catalogModels: Map<string, { key: string; glbHash: string; sizeM?: [number, number, number]; pivot: string }>;
      tileBaseUrl: string;
      mode: string;
    };

    // 1) Enqueue items with non-decreasing priorities while inflight is saturated so priority < bestPri hits false branch.
    priv.glbFetchInflight = 8;
    const pLow = priv.enqueueGlbFetch(100, async () => "low");
    const pHigh = priv.enqueueGlbFetch(200, async () => "high");
    const pMid = priv.enqueueGlbFetch(150, async () => "mid");
    priv.glbFetchInflight = 0;
    // Kick queue pump by enqueueing one more high-priority item.
    const pUrgent = priv.enqueueGlbFetch(10, async () => "urgent");
    expect(await Promise.all([pLow, pHigh, pMid, pUrgent])).toEqual(["low", "high", "mid", "urgent"]);

    // 2) Load footprints including a polygon whose outer ring has 4 entries but <3 valid points after filtering,
    // plus a valid house in the same 64m bucket (4_4) as a catalog building but outside its radius.
    const housesPayload = JSON.stringify({
      features: [
        {
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [10, 10],
                [20, 10],
                [99], // malformed vertex leaves 2 valid points after closing duplicate is skipped
                [10, 10],
              ],
            ],
          },
          properties: { height: 6 },
        },
        {
          geometry: {
            type: "Polygon",
            coordinates: [rectRing(286, 260, 4, 4)],
          },
          properties: { height: 5 },
        },
      ],
    });
    const indexPayload = JSON.stringify({
      schemaVersion: 1,
      worldId: "synth",
      worldSize: 8192,
      cellSizeM: 512,
      models: 1,
      placements: 1,
      cells: ["0_0"],
    });
    const catalogPayload = JSON.stringify({
      schemaVersion: 1,
      models: {
        // Omit sizeM intentionally to hit `model.sizeM ?? [2, 2, 2]`.
        "a3/nosize.p3d": { key: "a3/nosize.p3d", glbHash: "h_nosize", pivot: "base" },
        "a3/bld/smallhouse.p3d": { key: "a3/bld/smallhouse.p3d", glbHash: "h_smallhouse", sizeM: [8, 5, 6], pivot: "base" },
        "a3/land/nullmesh.p3d": { key: "a3/land/nullmesh.p3d", glbHash: "h_null", sizeM: [12, 12, 12], pivot: "base" },
      },
    });
    const cell00Payload = JSON.stringify([
      { id: "ns1", key: "a3/nosize.p3d", positionASL: [256, 256, 0], rotationXYZW: [0, 0, 0, 1], scale: [1, 1, 1] },
      { id: "sh1", key: "a3/bld/smallhouse.p3d", positionASL: [256, 256, 0], rotationXYZW: [0, 0, 0, 1], scale: [1, 1, 1] },
      { id: "nm1", key: "a3/land/nullmesh.p3d", positionASL: [260, 260, 0], rotationXYZW: [0, 0, 0, 1], scale: [1, 1, 1] },
    ]);

    let resolveDeferredGlb!: (r: Response) => void;
    let resolveDeferredCell!: (r: Response) => void;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/api/v1/buildings/catalog")) {
        return new Response(catalogPayload, { status: 200 });
      }
      if (url.endsWith("/buildings/index.json")) {
        return new Response(indexPayload, { status: 200 });
      }
      if (url.endsWith("/tiles/houses.geojson.gz")) {
        return new Response(housesPayload, { status: 200 });
      }
      if (url.includes("/buildings/0_0.json.gz")) {
        return new Promise<Response>((res) => {
          resolveDeferredCell = res;
        });
      }
      if (url.includes("/h_null.glb") || url.includes("/h_nosize.glb")) {
        return new Promise<Response>((res) => {
          resolveDeferredGlb = res;
        });
      }
      return new Response("", { status: 404 });
    });

    await mgr.loadForWorld({ tileBaseUrl: "/images/maps/edge" } as WorldConfig);
    flushRaf();
    expect(mgr.getCount()).toBe(1);

    // 3) Mode switched away from "roofed" before placement cell finishes fetching -> hits false branch on mode === "roofed".
    mgr.updateCamera(256, 256, true, 256, 256, 0, 1, 400);
    mgr.setMode("extrusion");
    const dirtyBeforeResolve = onDirty.mock.calls.length;
    resolveDeferredCell(new Response(gzipBytes(cell00Payload) as BodyInit, { status: 200 }));
    await waitFor(() => priv.loadedCells.has("0_0"));
    expect(priv.loadedCells.has("0_0")).toBe(true);
    expect(onDirty.mock.calls.length).toBe(dirtyBeforeResolve);

    // 4) Switch back to "roofed" at camDist = 3300 (> CAM_DIST_ROCK_HUGE_EXIT_M = 3220, <= CAM_DIST_LANDMARK_EXIT_M = 3450)
    // so wantLandmark is true while wantBuilding and wantHugeRock are false for loaded cell 0_0.
    mgr.setMode("roofed");
    mgr.updateCamera(256, 256, true, 256, 256, 0, 1, 3300);
    await flushAsync(5);
    expect(priv.catalogCells.has("0_0")).toBe(true);

    // 5) Invalidate terrain while GLB fetch is still in flight -> bumps catalogCellGen so .then returns early (stale).
    const primsBefore = scene.primitives.items.length;
    mgr.invalidateTerrain();
    resolveDeferredGlb(new Response(new ArrayBuffer(8), { status: 200 }));
    await flushAsync(15);
    flushRaf();
    expect(scene.primitives.items.length).toBe(primsBefore);

    // 6) Trigger a fresh catalog build where landmark GLB decodes to null (startCatalogTierBuild `if (prim)` false)
    // while building GLB (a3/bld/smallhouse.p3d) succeeds in bucket 4_4 so the procedural house
    // at (286, 260) in the same 64m bucket stays rendered (isCoveredByCatalog loop returns false).
    const validGlb = makeGlbBuffer({ vertexCount: 3, useUint32: false });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/h_smallhouse.glb")) {
        return new Response(validGlb, { status: 200 });
      }
      return new Response(new ArrayBuffer(8), { status: 200 });
    });
    const privCov = mgr as unknown as {
      decodedCatalogMeshes: Map<string, Promise<unknown>>;
      enqueueCellBuild: (task: () => void) => void;
      cellBuildRafId: number | null;
      rebuildSingleCell: (ck: string) => void;
    };
    privCov.decodedCatalogMeshes.clear();
    priv.catalogCells.delete("0_0");
    mgr.updateCamera(256, 256, true, 256, 256, 0, 1, 400);
    await waitFor(() => {
      flushRaf();
      const rec = priv.catalogCells.get("0_0");
      return rec?.landmarkState === "ready" && rec?.buildingState === "ready";
    });
    expect(priv.catalogCells.get("0_0")?.landmarkPrim).toBeNull();
    expect(priv.catalogCells.get("0_0")?.buildingPrim).not.toBeNull();
    privCov.rebuildSingleCell("0_0");
    expect(mgr.getCount()).toBe(1);

    // 7) enqueueCellBuild time-slicing re-schedules rAF when a batch exceeds the 4.5ms budget.
    let nowMs = 100;
    vi.spyOn(performance, "now").mockImplementation(() => nowMs);
    const ranOrder: number[] = [];
    privCov.enqueueCellBuild(() => {
      ranOrder.push(1);
      nowMs += 10;
    });
    privCov.enqueueCellBuild(() => {
      ranOrder.push(2);
    });
    // Step exactly one rAF batch: task 1 runs, exceeds 4.5ms, so task 2 is re-queued.
    const firstBatch = rafQueue.splice(0, rafQueue.length);
    for (const item of firstBatch) item.cb(nowMs);
    expect(ranOrder).toEqual([1]);
    expect(privCov.cellBuildRafId).not.toBeNull();
    flushRaf();
    expect(ranOrder).toEqual([1, 2]);

    mgr.dispose();
  });

  it("covers dispose during inflateGzipText in loadFootprints and pumpCellFetchQueue", async () => {
    const origStreamDesc = Object.getOwnPropertyDescriptor(Blob.prototype, "stream");
    let releaseHouseStream!: () => void;
    let houseStreamStarted = false;
    let releaseCellStream!: () => void;
    let cellStreamStarted = false;
    let callIdx = 0;

    // Defer Blob.prototype.stream enqueue so dispose() fires strictly after res.arrayBuffer() and before inflateGzipText resolves.
    Object.defineProperty(Blob.prototype, "stream", {
      configurable: true,
      value(this: Blob) {
        const blob = this;
        const isFirst = callIdx++ === 0;
        return new ReadableStream<Uint8Array>({
          async start(controller) {
            const buf = await blob.arrayBuffer();
            if (isFirst) {
              houseStreamStarted = true;
              await new Promise<void>((res) => {
                releaseHouseStream = res;
              });
            } else {
              cellStreamStarted = true;
              await new Promise<void>((res) => {
                releaseCellStream = res;
              });
            }
            controller.enqueue(new Uint8Array(buf));
            controller.close();
          },
        });
      },
    });

    try {
      const gzHouses = gzipBytes(
        JSON.stringify({
          features: [
            {
              geometry: { type: "Polygon", coordinates: [rectRing(50, 50, 8, 8)] },
              properties: { height: 5 },
            },
          ],
        }),
      );
      const gzCell = gzipBytes(
        JSON.stringify([{ id: "x1", key: "a3/x.p3d", positionASL: [10, 10, 0], rotationXYZW: [0, 0, 0, 1], scale: [1, 1, 1] }]),
      );

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url.endsWith("/tiles/houses.geojson.gz")) {
          return new Response(gzHouses as BodyInit, { status: 200 });
        }
        if (url.includes("/buildings/0_0.json.gz")) {
          return new Response(gzCell as BodyInit, { status: 200 });
        }
        return new Response("", { status: 404 });
      });

      const frame = new LocalWorldFrame(Cesium, 8192);
      const mgr1 = new CesiumBuildingManager(makeFakeCesium(), makeFakeScene(), frame, makeFakeTerrain(), vi.fn());
      mgr1.setMode("roofed");
      const loadP = mgr1.loadForWorld({ tileBaseUrl: "/images/maps/gzdispose" } as WorldConfig);
      await waitFor(() => houseStreamStarted);
      mgr1.dispose();
      releaseHouseStream();
      await loadP;
      expect(mgr1.getCount()).toBe(0);

      const mgr2 = new CesiumBuildingManager(makeFakeCesium(), makeFakeScene(), frame, makeFakeTerrain(), vi.fn());
      mgr2.setMode("roofed");
      const priv2 = mgr2 as unknown as {
        tileBaseUrl: string;
        fetchPlacementCell: (ck: string) => void;
        cellFetchInflight: number;
        loadedCells: Map<string, unknown[]>;
      };
      priv2.tileBaseUrl = "/images/maps/gzdispose2";
      priv2.fetchPlacementCell("0_0");
      await waitFor(() => cellStreamStarted);
      mgr2.dispose();
      releaseCellStream();
      await waitFor(() => priv2.cellFetchInflight === 0);
      expect(priv2.loadedCells.has("0_0")).toBe(false);
    } finally {
      if (origStreamDesc) {
        Object.defineProperty(Blob.prototype, "stream", origStreamDesc);
      } else {
        delete (Blob.prototype as { stream?: unknown }).stream;
      }
    }
  });

  it("filters hidden baked buildings, walls, rocks, and GeoJSON footprints via setTerrainHideZones", () => {
    const scene = makeFakeScene();
    const frame = new LocalWorldFrame(Cesium, 8192);
    const terrain = makeFakeTerrain({ renderedHeight: () => 10, rawHeight: () => 10 });
    const onDirty = vi.fn();
    const mgr = new CesiumBuildingManager(makeFakeCesium(), scene, frame, terrain, onDirty);
    mgr.setMode("roofed");

    const priv = mgr as unknown as {
      features: Array<{ ring: Array<[number, number]>; height: number; color: [number, number, number] }>;
      featuresByCell: Map<string, Array<{ feat: { ring: Array<[number, number]>; height: number; color: [number, number, number] }; idx: number; cx: number; cy: number }>>;
      catalogModels: Map<string, { key: string; glbHash: string; sizeM: [number, number, number]; pivot: string }>;
      placementIndex: { schemaVersion: number; worldId: string; worldSize: number; cellSizeM: number; totalInstances: number; uniqueModels: number; cells: string[] };
      validPlacementCells: Set<string>;
      loadedCells: Map<string, Array<{ id: string; key: string; positionASL: [number, number, number]; rotationXYZW: [number, number, number, number]; scale: [number, number, number]; kind?: "rock" | "building" }>>;
      catalogCells: Map<string, { buildings: unknown[]; walls: unknown[]; detailRocks: unknown[] }>;
    };

    const houseFeat = {
      ring: [[100, 100], [110, 100], [110, 110], [100, 110]] as Array<[number, number]>,
      height: 6,
      color: [0.6, 0.5, 0.4] as [number, number, number],
    };
    priv.features = [houseFeat];
    priv.featuresByCell.set("0_0", [{ feat: houseFeat, idx: 0, cx: 105, cy: 105 }]);
    priv.catalogModels.set("a3/house.p3d", { key: "a3/house.p3d", glbHash: "h1", sizeM: [8, 6, 8], pivot: "model-origin" });
    priv.catalogModels.set("a3/wall.p3d", { key: "a3/wall.p3d", glbHash: "h2", sizeM: [3, 2, 0.5], pivot: "model-origin" });
    priv.catalogModels.set("a3/rock.p3d", { key: "a3/rock.p3d", glbHash: "h3", sizeM: [4, 3, 4], pivot: "model-origin" });
    priv.placementIndex = {
      schemaVersion: 1, worldId: "test", worldSize: 8192, cellSizeM: 512,
      totalInstances: 3, uniqueModels: 3, cells: ["0_0"],
    };
    priv.validPlacementCells.add("0_0");
    priv.loadedCells.set("0_0", [
      { id: "b1", key: "a3/house.p3d", positionASL: [105, 105, 10], rotationXYZW: [0, 0, 0, 1], scale: [1, 1, 1], kind: "building" },
      { id: "w1", key: "a3/wall.p3d", positionASL: [106, 105, 10], rotationXYZW: [0, 0, 0, 1], scale: [1, 1, 1], kind: "building" },
      { id: "r1", key: "a3/rock.p3d", positionASL: [107, 105, 10], rotationXYZW: [0, 0, 0, 1], scale: [1, 1, 1], kind: "rock" },
    ]);

    // First populate cell with no hide zones.
    mgr.updateCamera(105, 105, true, 105, 105, 0, 1, 150);
    const cellBefore = priv.catalogCells.get("0_0");
    expect(cellBefore?.buildings).toHaveLength(1);
    expect(cellBefore?.walls).toHaveLength(1);
    expect(cellBefore?.detailRocks).toHaveLength(1);

    // Apply hide zone covering buildings + walls + rocks -> all 3 filtered out.
    const zones = [{ frameNum: 0, pos: [105, 105] as [number, number], a: 10, b: 10, angle: 0, rect: false, filter: 15, hide: true }];
    mgr.setTerrainHideZones(zones);
    const cellAfter = priv.catalogCells.get("0_0");
    expect(cellAfter?.buildings).toHaveLength(0);
    expect(cellAfter?.walls).toHaveLength(0);
    expect(cellAfter?.detailRocks).toHaveLength(0);

    // Calling again with identical signature is a no-op.
    const dirtyCount = onDirty.mock.calls.length;
    mgr.setTerrainHideZones(zones);
    expect(onDirty.mock.calls.length).toBe(dirtyCount);

    // Zeus unhide zone brings them back.
    mgr.setTerrainHideZones([
      ...zones,
      { frameNum: 10, pos: [105, 105] as [number, number], a: 10, b: 10, angle: 0, rect: false, filter: 15, hide: false },
    ]);
    expect(priv.catalogCells.get("0_0")?.buildings).toHaveLength(1);

    // Changing only rect or angle triggers a rebuild and updates visibility:
    // building at (105, 105) is outside ellipse at (113, 113) r=10, inside axis-aligned rect,
    // and outside once rotated 45 degrees.
    const cornerZone = { frameNum: 0, pos: [113, 113] as [number, number], a: 10, b: 10, angle: 0, rect: false, filter: 15, hide: true };
    mgr.setTerrainHideZones([cornerZone]);
    expect(priv.catalogCells.get("0_0")?.buildings).toHaveLength(1);
    mgr.setTerrainHideZones([{ ...cornerZone, rect: true }]);
    expect(priv.catalogCells.get("0_0")?.buildings).toHaveLength(0);
    mgr.setTerrainHideZones([{ ...cornerZone, rect: true, angle: 45 }]);
    expect(priv.catalogCells.get("0_0")?.buildings).toHaveLength(1);

    mgr.setMode("none");
    const disabledAdds = scene.primitives.add.mock.calls.length;
    mgr.setTerrainHideZones([]);
    expect(scene.primitives.add).toHaveBeenCalledTimes(disabledAdds);

    mgr.dispose();
    mgr.setTerrainHideZones(zones);
    expect(scene.primitives.add).toHaveBeenCalledTimes(disabledAdds);
  });
});
