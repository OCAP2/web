import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as Cesium from "cesium";
import { LocalWorldFrame } from "../coordinates";
import {
  CesiumUnitManager,
  buildModelYardEntities,
  resolveUnitModelType,
  resolveUnitModelUrl,
} from "../units";
import type { CesiumTerrainManager } from "../terrain";
import type { CanvasIconCache } from "../../leaflet/canvasIcons";
import type { Entity3DSnapshot } from "../../map3d.types";

const REAL_CREATE_ELEMENT = document.createElement.bind(document);

/** Build a synthetic binary GLB containing a single triangle (or custom mesh) in glTF Y-up space. */
function buildSyntheticGlb(opts?: {
  indexComponentType?: 5121 | 5123 | 5125 | 5120;
  includeNormals?: boolean;
  byteStride?: number;
  omitPosition?: boolean;
  omitIndices?: boolean;
  emptyMesh?: boolean;
}): ArrayBuffer {
  const indexType = opts?.indexComponentType ?? 5123;
  const includeNormals = opts?.includeNormals ?? true;
  const byteStride = opts?.byteStride ?? 0;
  const vCount = opts?.emptyMesh ? 0 : 3;
  const iCount = opts?.emptyMesh ? 0 : 3;

  const posStride = byteStride >= 12 ? byteStride : 12;
  const normStride = byteStride >= 12 ? byteStride : 12;
  const posLen = vCount * posStride;
  const normLen = includeNormals ? vCount * normStride : 0;
  const idxElemSize = indexType === 5125 ? 4 : indexType === 5123 ? 2 : 1;
  const idxRawLen = iCount * idxElemSize;
  const idxPaddedLen = Math.ceil(idxRawLen / 4) * 4;
  const binLen = posLen + normLen + idxPaddedLen;

  const bufferViews: Array<Record<string, unknown>> = [];
  const accessors: Array<Record<string, unknown>> = [];
  const attributes: Record<string, number> = {};

  let offset = 0;
  if (!opts?.omitPosition) {
    bufferViews.push({
      buffer: 0,
      byteOffset: offset,
      byteLength: posLen,
      ...(byteStride >= 12 ? { byteStride } : {}),
    });
    attributes.POSITION = accessors.length;
    accessors.push({ bufferView: bufferViews.length - 1, componentType: 5126, count: vCount, type: "VEC3" });
  }
  offset += posLen;

  if (includeNormals) {
    bufferViews.push({
      buffer: 0,
      byteOffset: offset,
      byteLength: normLen,
      ...(byteStride >= 12 ? { byteStride } : {}),
    });
    attributes.NORMAL = accessors.length;
    accessors.push({ bufferView: bufferViews.length - 1, componentType: 5126, count: vCount, type: "VEC3" });
  }
  offset += normLen;

  let indicesAcc: number | undefined;
  if (!opts?.omitIndices) {
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: idxRawLen });
    indicesAcc = accessors.length;
    accessors.push({ bufferView: bufferViews.length - 1, componentType: indexType, count: iCount, type: "SCALAR" });
  }

  const gltfJson = JSON.stringify({
    asset: { version: "2.0" },
    bufferViews,
    accessors,
    meshes: [
      {
        primitives: [
          {
            attributes,
            ...(indicesAcc !== undefined ? { indices: indicesAcc } : {}),
          },
        ],
      },
    ],
  });
  const jsonBytes = new TextEncoder().encode(gltfJson);
  const jsonPad = (4 - (jsonBytes.byteLength % 4)) % 4;
  const jsonChunkLen = jsonBytes.byteLength + jsonPad;

  const totalLen = 12 + 8 + jsonChunkLen + 8 + binLen;
  const out = new ArrayBuffer(totalLen);
  const view = new DataView(out);
  const u8 = new Uint8Array(out);

  view.setUint32(0, 0x46546c67, true); // glTF
  view.setUint32(4, 2, true);
  view.setUint32(8, totalLen, true);

  view.setUint32(12, jsonChunkLen, true);
  view.setUint32(16, 0x4e4f534a, true); // JSON
  u8.set(jsonBytes, 20);
  for (let i = 0; i < jsonPad; i++) u8[20 + jsonBytes.byteLength + i] = 0x20;

  const binHdr = 20 + jsonChunkLen;
  view.setUint32(binHdr, binLen, true);
  view.setUint32(binHdr + 4, 0x004e4942, true); // BIN
  const binStart = binHdr + 8;

  if (!opts?.emptyMesh) {
    const verts: Array<[number, number, number]> = [
      [0, 0, 0],
      [1, 0, 0],
      [0, 1, 0.5],
    ];
    for (let i = 0; i < 3; i++) {
      const o = binStart + i * posStride;
      view.setFloat32(o, verts[i][0], true);
      view.setFloat32(o + 4, verts[i][1], true);
      view.setFloat32(o + 8, verts[i][2], true);
    }
    if (includeNormals) {
      for (let i = 0; i < 3; i++) {
        const o = binStart + posLen + i * normStride;
        view.setFloat32(o, 0, true);
        view.setFloat32(o + 4, 0, true);
        view.setFloat32(o + 8, 1, true);
      }
    }
    const idxBase = binStart + posLen + normLen;
    for (let i = 0; i < 3; i++) {
      if (indexType === 5125) view.setUint32(idxBase + i * 4, i, true);
      else if (indexType === 5123) view.setUint16(idxBase + i * 2, i, true);
      else view.setUint8(idxBase + i, i);
    }
  }

  return out;
}

function makeFakeHarness(opts?: {
  iconFn?: (type: string, variant: string) => { width: number; height: number } | null;
  canvasThrow?: boolean;
  canvasNullCtx?: boolean;
  groundHeight?: number;
  visibleMeshHeight?: number | null;
}) {
  const primitives: unknown[] = [];
  const billboards: Array<Record<string, unknown>> = [];
  const labels: Array<Record<string, unknown>> = [];

  const scene = {
    primitives: {
      add: vi.fn((p: unknown) => {
        primitives.push(p);
        return p;
      }),
      remove: vi.fn((p: unknown) => {
        const idx = primitives.indexOf(p);
        if (idx >= 0) primitives.splice(idx, 1);
      }),
    },
  } as unknown as Cesium.Scene & { primitives: { add: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn> } };

  const fakeCesium = {
    ...Cesium,
    BillboardCollection: vi.fn(function () {
      return {
        add: vi.fn((item: Record<string, unknown>) => {
          const rec = { ...item, show: true };
          billboards.push(rec);
          return rec;
        }),
        removeAll: vi.fn(() => {
          billboards.length = 0;
        }),
      };
    }),
    LabelCollection: vi.fn(function () {
      return {
        add: vi.fn((item: Record<string, unknown>) => {
          const rec = { ...item, show: true };
          labels.push(rec);
          return rec;
        }),
        removeAll: vi.fn(() => {
          labels.length = 0;
        }),
      };
    }),
    Primitive: vi.fn(function (pOpts: Record<string, unknown>) {
      return { ...pOpts, show: true };
    }),
    Material: Object.assign(
      vi.fn(function (mOpts: Record<string, unknown>) {
        return { ...mOpts, uniforms: {} as Record<string, unknown> };
      }),
      { DefaultImageId: Cesium.Material.DefaultImageId },
    ),
  } as unknown as typeof Cesium;

  const ground = opts?.groundHeight ?? 10;
  const terrain: Record<string, unknown> = {
    getExaggeration: () => 1,
    sampleRawHeight: () => ground,
    sampleRenderedHeight: () => ground,
  };
  if (opts?.visibleMeshHeight !== null) {
    terrain.sampleVisibleMeshHeight = () => opts?.visibleMeshHeight ?? ground;
  }

  const iconCache = {
    get: vi.fn(opts?.iconFn ?? (() => ({ width: 20, height: 20 }))),
    getOrLoad: vi.fn(opts?.iconFn ?? (() => ({ width: 20, height: 20 }))),
  } as unknown as CanvasIconCache;

  let dataUrlSeq = 0;
  const origCreate = REAL_CREATE_ELEMENT;
  vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
    if (tag === "canvas") {
      const c = origCreate("canvas");
      if (opts?.canvasNullCtx) {
        c.getContext = (() => null) as unknown as HTMLCanvasElement["getContext"];
      } else {
        c.getContext = (() => ({
          fillStyle: "",
          strokeStyle: "",
          lineWidth: 0,
          drawImage: vi.fn(),
          fillRect: vi.fn(),
          beginPath: vi.fn(),
          arc: vi.fn(),
          ellipse: vi.fn(),
          moveTo: vi.fn(),
          lineTo: vi.fn(),
          fill: vi.fn(),
          stroke: vi.fn(),
        })) as unknown as HTMLCanvasElement["getContext"];
      }
      c.toDataURL = opts?.canvasThrow
        ? () => {
            throw new Error("tainted canvas");
          }
        : () => `data:image/png;base64,MOCK_${++dataUrlSeq}`;
      return c;
    }
    return origCreate(tag);
  }) as typeof document.createElement);

  const frame = new LocalWorldFrame(Cesium, 8192);
  const onDirty = vi.fn();
  const mgr = new CesiumUnitManager(
    fakeCesium,
    scene,
    frame,
    terrain as unknown as CesiumTerrainManager,
    iconCache,
    onDirty,
  );
  return { mgr, scene, primitives, billboards, labels, onDirty, iconCache };
}

function makeEntity(overrides: Partial<Entity3DSnapshot> & { id: number }): Entity3DSnapshot {
  return {
    name: `Unit_${overrides.id}`,
    side: "WEST",
    iconType: "man",
    iconVariant: "blufor",
    iconSize: [24, 24],
    x: 500,
    y: 500,
    z: 10,
    direction: 0,
    alive: 1,
    isPlayer: true,
    isInVehicle: false,
    hitActive: false,
    opacity: 1,
    ...overrides,
  };
}

const baseSyncOpts = {
  visible: true,
  unitModelsEnabled: true,
  altitudeEnabled: true,
  labelsEnabled: true,
  occludeIcons: false,
  nameDisplayMode: "all" as const,
  cameraEyeArma: [500, 490, 25] as [number, number, number],
  cameraBearingDeg: 0,
  viewportHeight: 900,
  fovy: Math.PI / 3,
};

async function flushAsync(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mockGlbResponse(buf: ArrayBuffer): Response {
  return {
    ok: true,
    status: 200,
    arrayBuffer: async () => buf.slice(0),
  } as unknown as Response;
}

function mockNotFoundResponse(): Response {
  return {
    ok: false,
    status: 404,
    arrayBuffer: async () => new ArrayBuffer(0),
  } as unknown as Response;
}

/** Deterministically await every in-flight GLB fetch plus manager loading set cleanup. */
async function waitForAssetLoads(
  mgr: CesiumUnitManager,
  pending: Set<Promise<unknown>>,
  maxRounds = 16,
): Promise<void> {
  const priv = mgr as unknown as { meshLoading: Set<string> };
  for (let i = 0; i < maxRounds; i++) {
    if (pending.size > 0) {
      const batch = Array.from(pending);
      await Promise.allSettled(batch);
    }
    await flushAsync(2);
    if (pending.size === 0 && priv.meshLoading.size === 0) return;
  }
}

describe("units helpers", () => {
  it("resolves soldier stances, asset URLs, and builds model yard entities for small and large worlds", () => {
    expect(resolveUnitModelType("man", 1, "CROUCH")).toBe("manCrouch");
    expect(resolveUnitModelType("man", 1, "PRONE")).toBe("manProne");
    expect(resolveUnitModelType("man", 1, "STAND")).toBe("man");
    expect(resolveUnitModelUrl("tank")).toMatch(/\/models\/units\/tank\.glb$/);

    vi.stubGlobal("window", undefined);
    expect(resolveUnitModelUrl("tank")).toBe("http://localhost/models/units/tank.glb");
    vi.unstubAllGlobals();

    const largeYard = buildModelYardEntities(8192);
    const smallYard = buildModelYardEntities(2048);
    expect(largeYard.length).toBeGreaterThan(70);
    expect(smallYard.length).toBe(largeYard.length);
    // Small world places yard relative to worldSize*0.4 instead of Stratis origin.
    expect(smallYard[0].x).toBeCloseTo(2048 * 0.4, 1);
    expect(largeYard[0].x).toBeCloseTo(1768, 1);
  });
});

describe("CesiumUnitManager GLB loading, modular kits, picking, and batching", () => {
  it("decodes valid GLBs (u16/u32/u8 indices, missing normals, stride) and builds static/moving batches with socketed kit vertices", async () => {
    const glbU16 = buildSyntheticGlb({ indexComponentType: 5123, includeNormals: true });
    const glbU32NoNorm = buildSyntheticGlb({ indexComponentType: 5125, includeNormals: false });
    const glbU8Stride = buildSyntheticGlb({ indexComponentType: 5121, includeNormals: true, byteStride: 16 });
    const glbEmpty = buildSyntheticGlb({ emptyMesh: true });
    // Build a socketed accessory mesh extending below socket Z so minZ updates inside the socket branch.
    const glbLowKit = glbU16.slice(0);
    {
      const v = new DataView(glbLowKit);
      const jsonLen = v.getUint32(12, true);
      const binStart = 20 + jsonLen + 8;
      v.setFloat32(binStart + 4, -5.0, true);
    }

    const requestedUrls: string[] = [];
    const pendingFetches = new Set<Promise<unknown>>();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      requestedUrls.push(url);
      const p = (async () => {
        if (url.endsWith("/manStand.glb")) return mockGlbResponse(glbU16);
        if (url.endsWith("/manCrouch.glb")) return mockGlbResponse(glbU32NoNorm);
        if (url.endsWith("/manProne.glb")) return mockGlbResponse(glbU8Stride);
        if (url.endsWith("/manDead.glb")) return mockGlbResponse(glbU16);
        if (url.endsWith("/car.glb")) return mockGlbResponse(glbU16);
        if (url.endsWith("/weaponMarksman.glb")) return mockGlbResponse(glbU16);
        if (url.endsWith("/weaponMg.glb")) return mockGlbResponse(glbU16);
        if (url.endsWith("/weaponRifle.glb")) return mockGlbResponse(glbU16);
        if (url.endsWith("/kitRtoBackpack.glb")) return mockGlbResponse(glbU16);
        if (url.endsWith("/kitLauncher.glb")) return mockGlbResponse(glbLowKit);
        if (url.endsWith("/ship.glb")) return mockGlbResponse(glbEmpty);
        if (url.endsWith("/tank.glb")) return mockNotFoundResponse();
        if (url.endsWith("/apc.glb")) throw new Error("network fail");
        return mockGlbResponse(glbU16);
      })();
      pendingFetches.add(p);
      p.finally(() => pendingFetches.delete(p)).catch(() => {});
      return p;
    });

    const { mgr, scene, onDirty } = makeFakeHarness({ groundHeight: 10, visibleMeshHeight: null });
    expect(mgr.getCounts()).toEqual({ models: 0, billboards: 0, fallbacks: 0 });
    // setTexturesEnabled before primitives exist must not notify dirty.
    mgr.setTexturesEnabled(true);
    mgr.setTexturesEnabled(false);
    expect(onDirty).not.toHaveBeenCalled();
    mgr.setTexturesEnabled(true);

    const entities: Entity3DSnapshot[] = [
      makeEntity({ id: 1, x: 500, y: 500, stance: "STAND", weaponKind: "mg", hasRtoBackpack: true, hasLauncher: true }),
      makeEntity({ id: 2, x: 503, y: 500, stance: "CROUCH", weaponKind: "marksman", hasRtoBackpack: true, hasLauncher: true }),
      makeEntity({ id: 3, x: 506, y: 500, stance: "PRONE", hasRtoBackpack: false, hasLauncher: false }),
      makeEntity({ id: 4, x: 509, y: 500, alive: 0, side: "EAST" }), // static batch
      makeEntity({ id: 5, x: 512, y: 500, iconType: "car", direction: 90 }),
      makeEntity({ id: 6, x: 515, y: 500, iconType: "tank" }), // 404 fallback
      makeEntity({ id: 7, x: 518, y: 500, iconType: "apc" }), // error fallback
      makeEntity({ id: 8, x: 520, y: 500, iconType: "ship", z: -5 }),
      makeEntity({ id: 9, x: 522, y: 500, isInVehicle: true }), // skipped
      makeEntity({ id: 10, x: 524, y: 500, opacity: 0 }), // skipped
    ];

    // Dead-only sync first while movingUnitPrimitive is still null hits the no-moving-primitive branch.
    mgr.sync([entities[3]], baseSyncOpts);
    await waitForAssetLoads(mgr, pendingFetches);
    mgr.sync([entities[3]], baseSyncOpts);

    // Full sync kicks off async body fetches; immediate repeat hits meshLoading dedup guard.
    mgr.sync(entities, baseSyncOpts);
    mgr.sync(entities, baseSyncOpts);
    expect(mgr.getCounts().fallbacks).toBeGreaterThan(0);

    // Controllable clock ensures MOVING_UNIT_REBUILD_MIN_MS (45ms) throttle is deterministically
    // satisfied across all OS/CPU/Node versions when accessory GLBs finish loading.
    let fakeNow = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => fakeNow);

    // Wait deterministically for body GLBs, sync to trigger modular weapon/RTO/launcher fetches, wait again, then sync final batch.
    await waitForAssetLoads(mgr, pendingFetches);
    const movingEntities = entities.map((e) => (e.alive === 1 ? { ...e, interpolating: true } : e));
    mgr.sync(movingEntities, { ...baseSyncOpts, cameraFwd: [0, 1] });
    await waitForAssetLoads(mgr, pendingFetches);
    expect(requestedUrls.some((u) => u.endsWith("/weaponMg.glb"))).toBe(true);
    expect(requestedUrls.some((u) => u.endsWith("/kitRtoBackpack.glb"))).toBe(true);
    expect(requestedUrls.some((u) => u.endsWith("/kitLauncher.glb"))).toBe(true);
    fakeNow += 100;
    mgr.sync(movingEntities, { ...baseSyncOpts, cameraFwd: [0, 1] });
    expect(onDirty).toHaveBeenCalled();
    expect(mgr.getCounts().models).toBeGreaterThanOrEqual(5);
    expect(scene.primitives.add).toHaveBeenCalled();

    // Verify socketed weapon/RTO/launcher vertices were actually emitted into movingUnitPrimitive geometry.
    // Body-only for 3 soldiers + 1 car = 4 * 3 = 12 verts (36 floats).
    // With kit: id1 (body+mg+rto+launcher = 12v), id2 (body+marksman+rto+launcher = 12v),
    // id3 (body+rifle = 6v), id5 (car = 3v) => 33 verts (99 floats).
    const privUnits = mgr as unknown as {
      movingUnitPrimitive: { geometryInstances: { geometry: { attributes: { position: { values: Float64Array } } } } } | null;
      staticUnitPrimitive: { geometryInstances: { geometry: { attributes: { position: { values: Float64Array } } } } } | null;
    };
    const movingPosLen = privUnits.movingUnitPrimitive?.geometryInstances.geometry.attributes.position.values.length ?? 0;
    expect(movingPosLen).toBe(99);
    expect(movingPosLen).toBeGreaterThan(36);
    expect(privUnits.staticUnitPrimitive?.geometryInstances.geometry.attributes.position.values.length).toBe(9);

    // Rotate dead unit 4 so staticUnitPrimitive is replaced in place.
    mgr.sync(
      entities.map((e) => (e.id === 4 ? { ...e, direction: 90 } : e)),
      { ...baseSyncOpts, cameraFwd: [0, 1] },
    );

    // Also render a non-modular entity with a different texture flag and verify dead-only / live-only transitions.
    // Ray-sphere picking hits closer unit 1 when units overlap along the ray, and misses away/perpendicular rays.
    expect(mgr.pickAtRay([500, 490, 11], [0, 1, 0])).toBe(1);
    expect(mgr.pickAtRay([500, 490, 11], [0, -1, 0])).toBeNull();
    expect(mgr.pickAtRay([700, 490, 11], [0, 1, 0])).toBeNull();
    const privPick = mgr as unknown as { pickableUnits: Array<{ id: number; x: number; y: number; z: number; r: number }> };
    privPick.pickableUnits = [
      { id: 10, x: 500, y: 510, z: 11, r: 2 },
      { id: 20, x: 500, y: 505, z: 11, r: 2 },
      { id: 30, x: 500, y: 520, z: 11, r: 2 },
    ];
    expect(mgr.pickAtRay([500, 490, 11], [0, 1, 0])).toBe(20);

    // Toggle textures now that both static and moving primitives exist.
    const dirtyBefore = onDirty.mock.calls.length;
    mgr.setTexturesEnabled(false);
    expect(onDirty.mock.calls.length).toBe(dirtyBefore + 1);

    // Remove dead unit 4 -> clears static batch while moving batch stays.
    mgr.sync(movingEntities.filter((e) => e.id !== 4), { ...baseSyncOpts, cameraFwd: [0, 0] });
    // Only dead unit -> clears moving batch while static batch is rebuilt.
    mgr.sync([movingEntities[3]], baseSyncOpts);
    // Hiding all units clears both batches and hides billboards/labels.
    mgr.sync(movingEntities, { ...baseSyncOpts, visible: false });
    expect(mgr.getCounts()).toEqual({ models: 0, billboards: 0, fallbacks: 0 });

    // Empty-mesh ship-only returns null primitive cleanly.
    mgr.sync([entities[7]], baseSyncOpts);

    // Dispose cleans up.
    mgr.dispose();
    expect(fetchSpy).toHaveBeenCalled();
  });

  it("rejects malformed GLB buffers cleanly and handles post-dispose fetch completion", async () => {
    const shortBuf = new ArrayBuffer(8);
    const badMagic = new ArrayBuffer(32);
    const badJson = new Uint8Array(32);
    new DataView(badJson.buffer).setUint32(0, 0x46546c67, true);
    new DataView(badJson.buffer).setUint32(12, 8, true);
    new DataView(badJson.buffer).setUint32(16, 0xdeadbeef, true);
    const badBinLen = new Uint8Array(28);
    new DataView(badBinLen.buffer).setUint32(0, 0x46546c67, true);
    new DataView(badBinLen.buffer).setUint32(12, 0, true);
    new DataView(badBinLen.buffer).setUint32(16, 0x4e4f534a, true);
    const badBinMagic = new Uint8Array(40);
    new DataView(badBinMagic.buffer).setUint32(0, 0x46546c67, true);
    new DataView(badBinMagic.buffer).setUint32(12, 4, true);
    new DataView(badBinMagic.buffer).setUint32(16, 0x4e4f534a, true);
    new DataView(badBinMagic.buffer).setUint32(24, 4, true);
    new DataView(badBinMagic.buffer).setUint32(28, 0xbad00000, true);
    const badJsonLen = new Uint8Array(24);
    new DataView(badJsonLen.buffer).setUint32(0, 0x46546c67, true);
    new DataView(badJsonLen.buffer).setUint32(12, 999, true);
    new DataView(badJsonLen.buffer).setUint32(16, 0x4e4f534a, true);
    const badBinTrunc = new Uint8Array(32);
    new DataView(badBinTrunc.buffer).setUint32(0, 0x46546c67, true);
    new DataView(badBinTrunc.buffer).setUint32(12, 4, true);
    new DataView(badBinTrunc.buffer).setUint32(16, 0x4e4f534a, true);
    new DataView(badBinTrunc.buffer).setUint32(24, 999, true);
    new DataView(badBinTrunc.buffer).setUint32(28, 0x004e4942, true);
    const makeJsonOnlyGlb = (jsonObj: unknown) => {
      const jb = new TextEncoder().encode(JSON.stringify(jsonObj));
      const pad = (4 - (jb.byteLength % 4)) % 4;
      const jLen = jb.byteLength + pad;
      const buf = new ArrayBuffer(12 + 8 + jLen + 8);
      const v = new DataView(buf);
      const u = new Uint8Array(buf);
      v.setUint32(0, 0x46546c67, true);
      v.setUint32(12, jLen, true);
      v.setUint32(16, 0x4e4f534a, true);
      u.set(jb, 20);
      for (let i = 0; i < pad; i++) u[20 + jb.byteLength + i] = 0x20;
      v.setUint32(20 + jLen, 0, true);
      v.setUint32(24 + jLen, 0x004e4942, true);
      return buf;
    };
    // Valid JSON "{}" followed by missing BIN header, bad BIN magic, and truncated BIN chunk.
    const makeBadBinChunkGlb = (mode: "missing" | "badMagic" | "truncated") => {
      const jb = new TextEncoder().encode("{}  ");
      const jLen = jb.byteLength;
      const extra = mode === "missing" ? 4 : 8;
      const buf = new ArrayBuffer(12 + 8 + jLen + extra);
      const v = new DataView(buf);
      const u = new Uint8Array(buf);
      v.setUint32(0, 0x46546c67, true);
      v.setUint32(12, jLen, true);
      v.setUint32(16, 0x4e4f534a, true);
      u.set(jb, 20);
      if (mode === "badMagic") {
        v.setUint32(20 + jLen, 0, true);
        v.setUint32(24 + jLen, 0xbad00000, true);
      } else if (mode === "truncated") {
        v.setUint32(20 + jLen, 999, true);
        v.setUint32(24 + jLen, 0x004e4942, true);
      }
      return buf;
    };
    const badBinHeaderShort = makeBadBinChunkGlb("missing");
    const badBinMagicValid = makeBadBinChunkGlb("badMagic");
    const badBinTruncValid = makeBadBinChunkGlb("truncated");
    const noAccessors = makeJsonOnlyGlb({ asset: { version: "2.0" }, meshes: [{ primitives: [{ attributes: {} }] }] });
    const badPosBv = makeJsonOnlyGlb({
      asset: { version: "2.0" },
      bufferViews: [],
      accessors: [{ componentType: 5126, count: 3, type: "VEC3" }, { componentType: 5123, count: 3, type: "SCALAR" }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    });
    const makeJsonWithBinGlb = (jsonObj: unknown, binLen: number) => {
      const jb = new TextEncoder().encode(JSON.stringify(jsonObj));
      const pad = (4 - (jb.byteLength % 4)) % 4;
      const jLen = jb.byteLength + pad;
      const buf = new ArrayBuffer(12 + 8 + jLen + 8 + binLen);
      const v = new DataView(buf);
      const u = new Uint8Array(buf);
      v.setUint32(0, 0x46546c67, true);
      v.setUint32(12, jLen, true);
      v.setUint32(16, 0x4e4f534a, true);
      u.set(jb, 20);
      for (let i = 0; i < pad; i++) u[20 + jb.byteLength + i] = 0x20;
      v.setUint32(20 + jLen, binLen, true);
      v.setUint32(24 + jLen, 0x004e4942, true);
      return buf;
    };
    const badIdxBv = makeJsonWithBinGlb(
      {
        asset: { version: "2.0" },
        bufferViews: [{ byteLength: 36 }],
        accessors: [
          { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
          { componentType: 5123, count: 3, type: "SCALAR" },
          { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
        ],
        meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 2 }, indices: 1 }] }],
      },
      36,
    );
    const badIdxBvNoBufferView = makeJsonWithBinGlb(
      {
        asset: { version: "2.0" },
        bufferViews: [{ byteLength: 36 }],
        accessors: [
          { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
          { bufferView: 0, componentType: 5123, count: 3, type: "SCALAR" },
          { componentType: 5126, count: 3, type: "VEC3" }, // NORMAL without bufferView
        ],
        meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 2 }, indices: 1 }] }],
      },
      36,
    );
    const noPos = buildSyntheticGlb({ omitPosition: true });
    const noIdx = buildSyntheticGlb({ omitIndices: true });
    const badIdxType = buildSyntheticGlb({ indexComponentType: 5120 });

    const buffers: Record<string, ArrayBuffer> = {
      car: shortBuf,
      truck: badMagic,
      apc: badJson.buffer,
      tank: badBinHeaderShort,
      heli: badBinMagicValid,
      plane: noPos,
      ship: noIdx,
      parachute: badIdxType,
      staticWeapon: badJsonLen.buffer,
      staticMortar: badBinTruncValid,
      manStand: noAccessors,
      manCrouch: badPosBv,
      manProne: badIdxBv,
    };

    const pendingFetches = new Set<Promise<unknown>>();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const m = String(input).match(/\/([^/]+)\.glb$/);
      const buf = m ? buffers[m[1]] : undefined;
      const p = Promise.resolve(buf ? mockGlbResponse(buf) : mockNotFoundResponse());
      pendingFetches.add(p);
      p.finally(() => pendingFetches.delete(p)).catch(() => {});
      return p;
    });

    const { mgr } = makeFakeHarness();
    const entities = Object.keys(buffers).map((iconType, i) => {
      if (iconType === "manStand") return makeEntity({ id: i + 1, iconType: "man", stance: "STAND", x: 500 + i * 2 });
      if (iconType === "manCrouch") return makeEntity({ id: i + 1, iconType: "man", stance: "CROUCH", x: 500 + i * 2 });
      if (iconType === "manProne") return makeEntity({ id: i + 1, iconType: "man", stance: "PRONE", x: 500 + i * 2 });
      return makeEntity({ id: i + 1, iconType, x: 500 + i * 2 });
    });
    mgr.sync(entities, baseSyncOpts);
    await waitForAssetLoads(mgr, pendingFetches);
    mgr.sync(entities, baseSyncOpts);
    expect(mgr.getCounts().models).toBe(0);
    expect(mgr.getCounts().fallbacks).toBe(entities.length);

    // GLB with missing NORMAL bufferView and omitted byteOffset decodes cleanly using zero defaults.
    fetchSpy.mockImplementationOnce(() => Promise.resolve(mockGlbResponse(badIdxBvNoBufferView)));
    const { mgr: mgrNorm } = makeFakeHarness();
    mgrNorm.sync([makeEntity({ id: 50, iconType: "car" })], baseSyncOpts);
    await waitForAssetLoads(mgrNorm, pendingFetches);
    mgrNorm.sync([makeEntity({ id: 50, iconType: "car" })], baseSyncOpts);
    expect(mgrNorm.getCounts().models).toBe(1);
    mgrNorm.dispose();

    // Dispose while fetch is pending, while arrayBuffer() is pending, and before a fetch rejects.
    let resolveSlow!: (r: Response) => void;
    fetchSpy.mockImplementationOnce(() => new Promise<Response>((res) => { resolveSlow = res; }));
    const { mgr: mgr2, onDirty: onDirty2 } = makeFakeHarness();
    mgr2.sync([makeEntity({ id: 99, iconType: "staticMortar" })], baseSyncOpts);
    mgr2.dispose();
    resolveSlow(mockGlbResponse(buildSyntheticGlb()));
    await flushAsync();
    expect(onDirty2).not.toHaveBeenCalled();

    let resolveAb!: (ab: ArrayBuffer) => void;
    fetchSpy.mockImplementationOnce(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        arrayBuffer: () => new Promise<ArrayBuffer>((res) => { resolveAb = res; }),
      } as unknown as Response),
    );
    const { mgr: mgr3, onDirty: onDirty3 } = makeFakeHarness();
    mgr3.sync([makeEntity({ id: 100, iconType: "staticMortar" })], baseSyncOpts);
    await flushAsync(2);
    mgr3.dispose();
    resolveAb(buildSyntheticGlb());
    await flushAsync();
    expect(onDirty3).not.toHaveBeenCalled();

    let rejectSlow!: (err: Error) => void;
    fetchSpy.mockImplementationOnce(() => new Promise<Response>((_res, rej) => { rejectSlow = rej; }));
    const { mgr: mgr4, onDirty: onDirty4 } = makeFakeHarness();
    mgr4.sync([makeEntity({ id: 101, iconType: "staticMortar" })], baseSyncOpts);
    mgr4.dispose();
    rejectSlow(new Error("late net err"));
    await flushAsync();
    expect(onDirty4).not.toHaveBeenCalled();

    // Ensure unused legacy buffers stay suppressed.
    void badBinLen;
    void badBinMagic;
    void badBinTrunc;
  });

  it("updates billboards, labels, drop-lines, depth testing, fallback dots, and respects MAX_ACTIVE_MODELS", async () => {
    const { mgr, billboards, labels } = makeFakeHarness({
      iconFn: (type) => (type === "zeus" ? null : { width: 20, height: 20 }),
      groundHeight: 10,
    });

    const eHeli = makeEntity({
      id: 1,
      name: "Hawk1",
      iconType: "heli",
      side: null,
      z: 60, // agl = 50 > 8 -> dropLine + [50m]
      crew: { count: 2, names: [] },
    });
    const eElevated = makeEntity({
      id: 2,
      name: "LowJump",
      iconType: "man",
      isPlayer: false,
      z: 15, // agl = 5 (> 2.5, <= 8) -> elevated z, no dropLine
      crew: { count: 1, names: ["Alice"] },
    });
    const eGround = makeEntity({
      id: 3,
      name: "Walker",
      iconType: "zeus", // returns null icon -> dot canvas fallback
      isPlayer: false,
      z: 11, // agl = 1 <= 2.5 -> snaps to ground
    });
    const eDead = makeEntity({
      id: 4,
      name: "Fallen",
      iconType: "man",
      alive: 0,
      side: "EAST",
    });

    const optsFar = { ...baseSyncOpts, unitModelsEnabled: false, cameraEyeArma: [500, 500, 400] as [number, number, number] };
    const drops1 = mgr.sync([eHeli, eElevated, eGround, eDead], optsFar);
    expect(drops1).toHaveLength(1);
    expect(drops1[0].color).toBe("#c9d1d9"); // null side fallback color
    expect(billboards).toHaveLength(4);
    expect(labels.some((l) => String(l.text).includes("(2)"))).toBe(true);
    expect(labels.some((l) => String(l.text).includes("[50m]"))).toBe(true);

    // Update existing billboards and labels across every diff branch (pos, rot, opacity, depth, image, size, text, fillHex).
    // Include dot-canvas fallback unit (zeus) with changed opacity and AI unit with named crew under nameDisplayMode="players".
    mgr.sync(
      [
        { ...eHeli, x: 510, direction: 45, opacity: 0.5, hitActive: true, iconSize: [30, 30], name: "Hawk2", side: "WEST" },
        { ...eElevated, name: "CrewedAI" },
        { ...eGround, opacity: 0.4, alive: 2 },
      ],
      { ...optsFar, occludeIcons: true, nameDisplayMode: "players" },
    );
    expect(labels.find((l) => String(l.text).includes("Hawk2"))).toBeDefined();
    expect(labels.find((l) => String(l.text).includes("CrewedAI (Alice)"))).toBeDefined();
    mgr.sync(
      [
        { ...eGround, iconType: "car", opacity: 0.7, alive: 2 },
      ],
      { ...optsFar, occludeIcons: true, nameDisplayMode: "players" },
    );

    // nameDisplayMode === "none" hides all labels; re-show previously hidden billboard.
    mgr.sync([eDead], { ...optsFar, nameDisplayMode: "none", altitudeEnabled: false });
    expect(billboards[3].show).toBe(true);

    // Also cover dead empty-mesh static batch returning null primitive and Uint32Array index path (>65535 verts).
    const priv = mgr as unknown as {
      meshCache: Map<string, { positions: Float32Array; normals: Float32Array; indices: Uint16Array | Uint32Array }>;
      staticUnitPrimitive: unknown;
      movingUnitPrimitive: { geometryInstances: { geometry: { indices: Uint16Array | Uint32Array } } } | null;
    };
    priv.meshCache.set("manDead", {
      positions: new Float32Array(0),
      normals: new Float32Array(0),
      indices: new Uint16Array(0),
    });
    mgr.sync([makeEntity({ id: 90, alive: 0, iconType: "man" })], baseSyncOpts);
    expect(priv.staticUnitPrimitive).toBeNull();

    // Verify Uint32Array index allocation when total batched vertices exceed 65535.
    priv.meshCache.set("car", {
      positions: new Float32Array(65538 * 3),
      normals: new Float32Array(65538 * 3),
      indices: new Uint32Array([0, 1, 2]),
    });
    mgr.sync([makeEntity({ id: 91, iconType: "car", x: 500, y: 500, interpolating: true })], baseSyncOpts);
    expect(priv.movingUnitPrimitive?.geometryInstances.geometry.indices).toBeInstanceOf(Uint32Array);

    // Exercise MAX_ACTIVE_MODELS = 260 cap with 262 close entities (including behind camera).
    priv.meshCache.set("car", {
      positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
      normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
      indices: new Uint16Array([0, 1, 2]),
    });
    const crowd: Entity3DSnapshot[] = [];
    for (let i = 0; i < 262; i++) {
      crowd.push(
        makeEntity({
          id: 100 + i,
          iconType: "car",
          x: 500 + (i % 10),
          y: i === 261 ? 450 : 500 + Math.floor(i / 10) * 0.5,
        }),
      );
    }
    mgr.sync(crowd, { ...baseSyncOpts, cameraEyeArma: [500, 490, 20], cameraFwd: [0, 1] });
    expect(mgr.getCounts().models).toBe(260);
    expect(mgr.getCounts().fallbacks).toBe(2);

    mgr.dispose();
  });

  it("handles canvas context failure, zero-sized icons, and tainted canvas exceptions in getIconImage", () => {
    const h1 = makeFakeHarness({ canvasNullCtx: true });
    h1.mgr.sync([makeEntity({ id: 1, iconType: "car" })], { ...baseSyncOpts, unitModelsEnabled: false });
    expect(h1.billboards).toHaveLength(1);
    h1.mgr.dispose();

    const hZero = makeFakeHarness({ iconFn: () => ({ width: 0, height: 0 }) });
    hZero.mgr.sync([makeEntity({ id: 2, iconType: "car" })], { ...baseSyncOpts, unitModelsEnabled: false });
    expect(hZero.billboards).toHaveLength(1);
    hZero.mgr.dispose();

    const h2 = makeFakeHarness({ canvasThrow: true });
    // Avoid createDotCanvas calling throwing toDataURL by verifying getIconImage catches safely.
    const priv = h2.mgr as unknown as { getIconImage: (t: string, v: string) => unknown };
    expect(priv.getIconImage("car", "blufor")).toBeUndefined();
    h2.mgr.dispose();
  });

  it("formats 3D vehicle labels with crew position roles when present", () => {
    const { mgr, labels } = makeFakeHarness();
    mgr.sync(
      [
        makeEntity({
          id: 70,
          iconType: "car",
          name: "M1151",
          crew: {
            count: 3,
            names: ["Alice", "Bob", "Carol"],
            members: [
              { name: "Alice", role: "driver" },
              { name: "Bob", role: "gunner" },
              { name: "Carol" },
            ],
          },
        }),
      ],
      { ...baseSyncOpts, unitModelsEnabled: false },
    );
    expect(labels[0].text).toBe("M1151 (Alice - Driver, Bob - Gunner, Carol)");
    mgr.dispose();
  });

  it("decodes real multi-node articulated GLBs and renders animated soldiers, vehicles, aircraft, and muzzle flashes", async () => {
    const modelsDir = join(process.cwd(), "public", "models", "units");
    const pending = new Set<Promise<unknown>>();
    let failMortarOnce = true;
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      const file = url.split("/").pop() ?? "";
      const p = (async () => {
        if (file === "staticMortar.glb" && failMortarOnce) {
          failMortarOnce = false;
          // Malformed multi-node GLB: node without mesh + broken mesh index
          const jb = new TextEncoder().encode(JSON.stringify({
            asset: { version: "2.0" },
            nodes: [{ name: "empty" }, { name: "bad", mesh: 9 }],
            meshes: [],
            accessors: [],
            bufferViews: [],
          }));
          const pad = (4 - (jb.byteLength % 4)) % 4;
          const jLen = jb.byteLength + pad;
          const buf = new ArrayBuffer(12 + 8 + jLen + 8);
          const v = new DataView(buf);
          const u = new Uint8Array(buf);
          v.setUint32(0, 0x46546c67, true);
          v.setUint32(12, jLen, true);
          v.setUint32(16, 0x4e4f534a, true);
          u.set(jb, 20);
          for (let i = 0; i < pad; i++) u[20 + jb.byteLength + i] = 0x20;
          v.setUint32(20 + jLen, 0, true);
          v.setUint32(24 + jLen, 0x004e4942, true);
          return mockGlbResponse(buf);
        }
        const bytes = readFileSync(join(modelsDir, file));
        const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        return mockGlbResponse(ab);
      })();
      pending.add(p);
      p.finally(() => pending.delete(p)).catch(() => {});
      return p;
    });

    let fakeNow = 2000;
    vi.spyOn(performance, "now").mockImplementation(() => fakeNow);

    const { mgr } = makeFakeHarness({ groundHeight: 0, visibleMeshHeight: 0 });
    const animated: Entity3DSnapshot[] = [
      makeEntity({ id: 1, iconType: "man", x: 500, y: 500, stance: "STAND", weaponKind: "rifle", hasRtoBackpack: true, hasLauncher: true, firedSeq: 1 }),
      makeEntity({ id: 2, iconType: "tank", x: 510, y: 500, direction: 0, turretAzimuth: 90, turretElevation: 12, firedSeq: 1 }),
      makeEntity({ id: 3, iconType: "heli", x: 520, y: 500, z: 30, direction: 20 }),
      makeEntity({ id: 4, iconType: "plane", x: 530, y: 500, z: 60, direction: 45 }),
      makeEntity({ id: 5, iconType: "plane", x: 540, y: 500, z: 0, direction: 0, engineOn: false }),
      makeEntity({ id: 6, iconType: "car", x: 550, y: 500, direction: 10 }),
      makeEntity({ id: 7, iconType: "ship", x: 560, y: 500, direction: 0, engineOn: true }),
      makeEntity({ id: 8, iconType: "parachute", x: 570, y: 500, z: 40, direction: 0 }),
      makeEntity({ id: 9, iconType: "staticMortar", x: 580, y: 500, direction: 0 }),
    ];

    mgr.sync(animated, { ...baseSyncOpts, isPlaying: true });
    await waitForAssetLoads(mgr, pending);
    fakeNow += 50;
    mgr.sync(animated, { ...baseSyncOpts, isPlaying: true });
    await waitForAssetLoads(mgr, pending);
    fakeNow += 50;
    // Advance positions & headings to drive walk stride, wheel spin, rotor spin, and aircraft bank
    const moved = animated.map((e) => ({
      ...e,
      x: e.x + 0.5,
      y: e.y + 1.5,
      z: e.iconType === "plane" && e.id === 4 ? e.z + 1.2 : e.z,
      direction: (e.direction + 8) % 360,
    }));
    mgr.sync(moved, { ...baseSyncOpts, isPlaying: true });

    // Exercise smooth stance transition mesh override (STAND -> CROUCH), grenade throw orb, launcher fire + backblast,
    // and angled staticMortar muzzle flash!
    const actionUnits: Entity3DSnapshot[] = [
      makeEntity({ id: 1, iconType: "man", x: 500, y: 500, stance: "CROUCH", weaponKind: "rifle", hasLauncher: true, grenadeSeq: 1 }),
      makeEntity({ id: 10, iconType: "man", x: 505, y: 500, stance: "STAND", weaponKind: "rifle", hasLauncher: false, launcherSeq: 1 }),
      makeEntity({ id: 11, iconType: "staticMortar", x: 510, y: 500, direction: 0, turretAzimuth: 45, turretElevation: 10, firedSeq: 1 }),
    ];
    // Delete the cached failed staticMortar entry so the real staticMortar.glb loads and exercises mortar muzzle flash.
    (mgr as unknown as { meshCache: Map<string, unknown> }).meshCache.delete("staticMortar");
    mgr.sync(actionUnits, { ...baseSyncOpts, isPlaying: true });
    await waitForAssetLoads(mgr, pending);
    for (let step = 0; step < 6; step++) {
      fakeNow += 90;
      mgr.sync(actionUnits, { ...baseSyncOpts, isPlaying: true });
      await waitForAssetLoads(mgr, pending);
    }

    expect(mgr.hasActiveAnimations()).toBe(true);
    expect(mgr.getCounts().models).toBe(3);
    mgr.dispose();
  });
});
