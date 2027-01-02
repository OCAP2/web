import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Cesium from "cesium";
import { LocalWorldFrame } from "../coordinates";
import { CesiumVegetationManager } from "../vegetation";
import type { CesiumTerrainManager } from "../terrain";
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
  } as unknown as Cesium.Scene & { primitives: { items: unknown[]; add: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn> } };
}

function makeFakeCesium() {
  return {
    ...Cesium,
    Primitive: vi.fn(function (opts: { show?: boolean; appearance?: unknown; geometryInstances?: unknown }) {
      return {
        show: opts.show ?? true,
        appearance: opts.appearance,
        geometryInstances: opts.geometryInstances,
      };
    }),
    Material: Object.assign(
      vi.fn(function (opts: Record<string, unknown>) {
        return { ...opts, uniforms: {} as Record<string, unknown> };
      }),
      { DefaultImageId: Cesium.Material.DefaultImageId },
    ),
  } as unknown as typeof Cesium;
}

function makeCanvasMock() {
  const origCreate = document.createElement.bind(document);
  return vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
    if (tag === "canvas") {
      const c = origCreate("canvas");
      c.getContext = (() => ({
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
      return c;
    }
    return origCreate(tag);
  }) as typeof document.createElement);
}

async function flushAsync(rounds = 12): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

async function waitFor(cond: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 2));
  }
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

function gzipEncode(text: string): Uint8Array {
  return new Uint8Array(gzipSync(Buffer.from(text, "utf8")));
}

function makeIndex(cells: string[], cellSizeM = 512) {
  return {
    schemaVersion: 1,
    worldId: "testworld",
    worldSize: 8192,
    cellSizeM,
    treeCount: cells.length * 4,
    bushCount: cells.length * 2,
    totalInstances: cells.length * 6,
    cells,
  };
}

function installManualRaf() {
  let nextId = 1;
  const callbacks = new Map<number, FrameRequestCallback>();
  const rafSpy = vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb: FrameRequestCallback) => {
    const id = nextId++;
    callbacks.set(id, cb);
    return id;
  });
  const cafSpy = vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation((id: number) => {
    callbacks.delete(id);
  });
  const flush = (maxSteps = 10) => {
    let steps = 0;
    while (callbacks.size > 0 && steps < maxSteps) {
      const entries = Array.from(callbacks.entries());
      callbacks.clear();
      for (const [, cb] of entries) cb(performance.now());
      steps++;
    }
  };
  return { rafSpy, cafSpy, flush, size: () => callbacks.size };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("CesiumVegetationManager", () => {
  it("handles missing tileBaseUrl, HTTP errors, invalid schemas, and network failures", async () => {
    makeCanvasMock();
    const frame = new LocalWorldFrame(Cesium, 8192);
    const scene = makeFakeScene();
    const terrain = { getExaggeration: () => 1, sampleRenderedHeight: () => 10 } as unknown as CesiumTerrainManager;
    const mgr = new CesiumVegetationManager(makeFakeCesium(), scene, frame, terrain, vi.fn());

    expect(mgr.hasData()).toBe(false);

    // Missing tileBaseUrl returns immediately without fetching.
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await mgr.loadForWorld({} as WorldConfig);
    expect(fetchSpy).not.toHaveBeenCalled();

    // 404 response leaves manager empty.
    fetchSpy.mockResolvedValueOnce(new Response("", { status: 404 }));
    await mgr.loadForWorld({ tileBaseUrl: "/images/maps/empty" } as WorldConfig);
    expect(mgr.hasData()).toBe(false);

    // Invalid schema ignored.
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ schemaVersion: 2, cells: [], cellSizeM: 0 }), { status: 200 }));
    await mgr.loadForWorld({ tileBaseUrl: "/images/maps/bad" } as WorldConfig);
    expect(mgr.hasData()).toBe(false);

    // Network throw swallowed cleanly.
    fetchSpy.mockRejectedValueOnce(new Error("network down"));
    await mgr.loadForWorld({ tileBaseUrl: "/images/maps/err" } as WorldConfig);
    expect(mgr.hasData()).toBe(false);

    // Disposing during load aborts cleanly.
    let resolveFetch!: (r: Response) => void;
    fetchSpy.mockReturnValueOnce(new Promise<Response>((res) => { resolveFetch = res; }));
    const pending = mgr.loadForWorld({ tileBaseUrl: "/images/maps/slow" } as WorldConfig);
    mgr.dispose();
    resolveFetch(new Response(JSON.stringify(makeIndex(["0_0"])), { status: 200 }));
    await pending;
    expect(mgr.hasData()).toBe(false);
  });

  it("loads gzip and plain cells, builds all tree/bush species, handles textures/visibility/terrain invalidation", async () => {
    makeCanvasMock();
    const raf = installManualRaf();
    const frame = new LocalWorldFrame(Cesium, 8192);
    const scene = makeFakeScene();
    let exag = 1;
    let groundHeight = 15;
    const terrain = {
      getExaggeration: () => exag,
      sampleRenderedHeight: () => groundHeight,
    } as unknown as CesiumTerrainManager;
    const onDirty = vi.fn();
    const mgr = new CesiumVegetationManager(makeFakeCesium(), scene, frame, terrain, onDirty);

    // Put a single palm FIRST in 0_0 so frond tips set maxZ via VegMeshBuilder.addTri.
    // Mixed species in 0_0: palm(2) first, then conifer(0), broadleaf(1), small bush(3, r<=0.9), large bush(3, r>0.9).
    const cell00: Array<[number, number, number, number, number]> = [
      [50, 50, 14.0, 22.0, 2],
      [100, 100, 4.0, 12.0, 0],
      [120, 140, 4.5, 11.0, 1],
      [160, 120, 3.5, 10.0, 2],
      [180, 180, 0.7, 1.4, 3],
      [200, 200, 1.6, 2.2, 3],
      [220, 220, 4.2, 13.0, 0],
      [240, 240, 3.8, 9.5, 1],
      [260, 260, 3.2, 8.5, 2],
    ];
    // 1_0 uses plain JSON bytes (non-gzip fallback).
    const cell10: Array<[number, number, number, number, number]> = [
      [600, 120, 3.0, 9.0, 1],
    ];
    // 0_1 has only bushes (no trees).
    const cell01: Array<[number, number, number, number, number]> = [
      [150, 620, 1.2, 1.8, 3],
    ];
    // 1_1 returns 404, 2_0 throws network error, 2_1 returns non-array JSON.
    const gz00 = gzipEncode(JSON.stringify(cell00));

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/vegetation/index.json")) {
        return new Response(JSON.stringify(makeIndex(["0_0", "1_0", "0_1", "1_1", "2_0", "2_1"])), { status: 200 });
      }
      if (url.endsWith("/0_0.json.gz")) return new Response(gz00 as BodyInit, { status: 200 });
      if (url.endsWith("/1_0.json.gz")) return new Response(JSON.stringify(cell10), { status: 200 });
      if (url.endsWith("/0_1.json.gz")) return new Response(JSON.stringify(cell01), { status: 200 });
      if (url.endsWith("/1_1.json.gz")) return new Response("", { status: 404 });
      if (url.endsWith("/2_0.json.gz")) throw new Error("fetch failed");
      if (url.endsWith("/2_1.json.gz")) return new Response(JSON.stringify({ notAnArray: true }), { status: 200 });
      return new Response("", { status: 404 });
    });

    // Only polyfill Blob.prototype.stream when missing (jsdom); keep native Response and DecompressionStream intact.
    const restoreBlobStream = installBlobStreamPolyfill();

    try {
      await mgr.loadForWorld({ tileBaseUrl: "/images/maps/test" } as WorldConfig);
      expect(mgr.hasData()).toBe(true);

      // Move camera close enough for BOTH trees and bushes (< 520m) so all 6 valid cells enter fetch queue
      // (exceeding VEG_MAX_CONCURRENT_FETCHES=3 to exercise queue pumping).
      mgr.updateCamera(512, 256, 512, 256, 400, true);
      await waitFor(() => {
        raf.flush();
        return scene.primitives.items.length >= 4;
      });
    } finally {
      restoreBlobStream();
    }

    // Expect primitives created for trees and bushes on 0_0, trees on 1_0, bushes on 0_1.
    expect(scene.primitives.items.length).toBeGreaterThanOrEqual(4);
    expect(onDirty).toHaveBeenCalled();

    // Minor movement below delta thresholds is ignored.
    const dirtyBefore = onDirty.mock.calls.length;
    mgr.updateCamera(515, 258, 515, 258, 405);
    expect(onDirty.mock.calls.length).toBe(dirtyBefore);

    // Texture toggle no-op when unchanged, updates primitive appearances when toggled.
    mgr.setTexturesEnabled(true);
    expect(onDirty.mock.calls.length).toBe(dirtyBefore);
    mgr.setTexturesEnabled(false);
    expect(onDirty.mock.calls.length).toBe(dirtyBefore + 1);

    // Disable and re-enable vegetation visibility.
    mgr.setEnabled(true); // no-op
    mgr.setEnabled(false);
    for (const p of scene.primitives.items as Array<{ show: boolean }>) {
      expect(p.show).toBe(false);
    }
    mgr.setEnabled(false); // no-op
    mgr.setEnabled(true);
    raf.flush();
    expect((scene.primitives.items as Array<{ show: boolean }>).some((p) => p.show)).toBe(true);

    // Mid-range zoom (900m): trees stay visible, bushes turn off.
    mgr.updateCamera(256, 256, 256, 256, 900);
    // Bush hysteresis check: enter bushes at 500, hold at 580, exit at 650.
    mgr.updateCamera(256, 256, 256, 256, 500);
    mgr.updateCamera(256, 256, 256, 256, 580);
    mgr.updateCamera(256, 256, 256, 256, 650);

    // Far zoom (> 1320m): both tiers turn off and hide all cells.
    mgr.updateCamera(256, 256, 256, 256, 1600);
    for (const p of scene.primitives.items as Array<{ show: boolean }>) {
      expect(p.show).toBe(false);
    }

    // Terrain invalidation clears primitives and rebuilds when enabled + back in range.
    mgr.updateCamera(256, 256, 256, 256, 400, true);
    raf.flush();
    exag = 2;
    mgr.invalidateTerrain();
    raf.flush();
    expect(scene.primitives.remove).toHaveBeenCalled();

    // Underwater terrain (groundZ < 0.2) causes buildCellPrimitive to return null.
    groundHeight = 0.05;
    mgr.invalidateTerrain();
    raf.flush();
    expect(scene.primitives.items.length).toBe(0);

    mgr.dispose();
  });

  it("caps dense cells, splits builds across RAF budget, handles exaggeration mismatch, and evicts cold cache cells", async () => {
    makeCanvasMock();
    const raf = installManualRaf();
    const frame = new LocalWorldFrame(Cesium, 8192);
    const scene = makeFakeScene();
    const terrain = { getExaggeration: () => 1, sampleRenderedHeight: () => 20 } as unknown as CesiumTerrainManager;
    const onDirty = vi.fn();
    const mgr = new CesiumVegetationManager(makeFakeCesium(), scene, frame, terrain, onDirty);

    // Populate index with 26 cells (exceeds VEG_MAX_CACHED_CELLS = 24).
    const allCells: string[] = [];
    for (let i = 0; i < 26; i++) allCells.push(`${i}_0`);

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify(makeIndex(allCells)), { status: 200 }),
    );
    await mgr.loadForWorld({ tileBaseUrl: "/images/maps/dense" } as WorldConfig);

    const priv = mgr as unknown as {
      loadedCells: Map<string, Array<[number, number, number, number, number]>>;
      cellRecords: Map<string, { treePrimitive: { show: boolean } | null; bushPrimitive: { show: boolean } | null; exagBuilt: number; treeCount: number; bushCount: number; lastUsed: number }>;
      activeTreeCells: Set<string>;
      activeBushCells: Set<string>;
      pendingCellBuilds: Set<string>;
      drainCellBuilds: () => void;
    };

    // Build a dense cell with 360 bushes (> BUSH_MAX_PER_CELL=350) and 2 trees to hit prominence sort & slice.
    const denseItems: Array<[number, number, number, number, number]> = [];
    for (let k = 0; k < 360; k++) {
      denseItems.push([10 + (k % 20) * 15, 10 + Math.floor(k / 20) * 15, 1.0 + (k % 3) * 0.4, 1.5 + (k % 4) * 0.3, 3]);
    }
    denseItems.push([250, 250, 4.0, 10.0, 0]);
    denseItems.push([260, 260, 4.0, 10.0, 1]);
    priv.loadedCells.set("0_0", denseItems);
    priv.loadedCells.set("1_0", [[600, 100, 4.0, 10.0, 0], [620, 120, 1.1, 1.5, 3]]);
    priv.loadedCells.set("2_0", [[1100, 100, 4.0, 10.0, 0]]);

    // Insert 25 cold cached cell records so eviction runs (> 24 cap).
    for (let i = 3; i < 28; i++) {
      const tp = { show: false };
      const bp = { show: false };
      scene.primitives.add(tp);
      scene.primitives.add(bp);
      priv.cellRecords.set(`${i}_0`, {
        treePrimitive: tp,
        bushPrimitive: bp,
        exagBuilt: 1,
        treeCount: 1,
        bushCount: 1,
        lastUsed: i,
      });
    }

    // Seed cell 0_0 with stale exagBuilt so drainCellBuilds replaces its old primitives.
    const staleTree = { show: true };
    const staleBush = { show: true };
    scene.primitives.add(staleTree);
    scene.primitives.add(staleBush);
    priv.cellRecords.set("0_0", {
      treePrimitive: staleTree,
      bushPrimitive: staleBush,
      exagBuilt: 99,
      treeCount: 1,
      bushCount: 1,
      lastUsed: 1,
    });

    // Seed cell 1_0 with stale exagBuilt and null primitives to cover null-skip branch on rebuild.
    priv.cellRecords.set("1_0", {
      treePrimitive: null,
      bushPrimitive: null,
      exagBuilt: 99,
      treeCount: 0,
      bushCount: 0,
      lastUsed: 1,
    });

    // Seed one cold cell record with null primitives so eviction hits the null-skip branches.
    priv.cellRecords.set("28_0", {
      treePrimitive: null,
      bushPrimitive: null,
      exagBuilt: 1,
      treeCount: -1,
      bushCount: -1,
      lastUsed: 0,
    });

    // Simulate tight frame budget so drainCellBuilds defers remaining work across RAF ticks.
    let nowVal = 0;
    vi.spyOn(performance, "now").mockImplementation(() => {
      nowVal += 3;
      return nowVal;
    });

    mgr.updateCamera(256, 256, 256, 256, 400, true);
    // Include a key missing from loadedCells to exercise the graceful skip.
    priv.pendingCellBuilds.add("99_99");
    priv.activeTreeCells.add("99_99");

    // Step through multiple RAF frames until all pending builds drain.
    raf.flush(15);

    expect(scene.primitives.remove).toHaveBeenCalledWith(staleTree);
    expect(scene.primitives.remove).toHaveBeenCalledWith(staleBush);
    // Cache cap enforced at <= 24.
    expect(priv.cellRecords.size).toBeLessThanOrEqual(24);
    expect(priv.cellRecords.has("0_0")).toBe(true);

    // Calling drainCellBuilds after dispose is a clean no-op.
    mgr.dispose();
    priv.drainCellBuilds();
    expect(priv.pendingCellBuilds.size).toBe(0);
  });

  it("falls back to raw decoding when DecompressionStream is unavailable and ignores post-dispose fetches", async () => {
    makeCanvasMock();
    const frame = new LocalWorldFrame(Cesium, 8192);
    const scene = makeFakeScene();
    const terrain = { getExaggeration: () => 1, sampleRenderedHeight: () => 10 } as unknown as CesiumTerrainManager;
    const onDirty = vi.fn();
    const mgr = new CesiumVegetationManager(makeFakeCesium(), scene, frame, terrain, onDirty);

    // Temporarily disable DecompressionStream and send bytes starting with 0x1f 0x8b.
    const origDS = (globalThis as { DecompressionStream?: unknown }).DecompressionStream;
    (globalThis as { DecompressionStream?: unknown }).DecompressionStream = undefined;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/vegetation/index.json")) {
        return new Response(JSON.stringify(makeIndex(["0_0", "1_0"])), { status: 200 });
      }
      if (url.endsWith("/0_0.json.gz")) {
        return new Response(new Uint8Array([0x1f, 0x8b, 0x08]), { status: 200 });
      }
      return new Response("", { status: 404 });
    });

    try {
      await mgr.loadForWorld({ tileBaseUrl: "/images/maps/nods" } as WorldConfig);
      mgr.updateCamera(256, 256, 256, 256, 400, true);
      await flushAsync();
      // Fallback decoder parses invalid JSON -> caught cleanly without throwing.
      expect(mgr.hasData()).toBe(true);
    } finally {
      (globalThis as { DecompressionStream?: unknown }).DecompressionStream = origDS;
    }

    // Disabling vegetation before a valid fetch finishes avoids dirty notification.
    const mgr2 = new CesiumVegetationManager(makeFakeCesium(), scene, frame, terrain, onDirty);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/vegetation/index.json")) {
        return new Response(JSON.stringify(makeIndex(["0_0"])), { status: 200 });
      }
      return new Response(JSON.stringify([[256, 256, 3, 10, 0]]), { status: 200 });
    });
    const dirtyBefore = onDirty.mock.calls.length;
    await mgr2.loadForWorld({ tileBaseUrl: "/images/maps/disabled" } as WorldConfig);
    mgr2.updateCamera(256, 256, 256, 256, 400, true);
    mgr2.setEnabled(false);
    await flushAsync();
    expect(onDirty.mock.calls.length).toBe(dirtyBefore + 1); // only from setEnabled(false)

    // InvalidateTerrain and updateCamera with no index are safe no-ops that leave scene untouched.
    const addBefore3 = scene.primitives.add.mock.calls.length;
    const removeBefore3 = scene.primitives.remove.mock.calls.length;
    const dirty3 = vi.fn();
    const mgr3 = new CesiumVegetationManager(makeFakeCesium(), scene, frame, terrain, dirty3);
    mgr3.invalidateTerrain();
    mgr3.updateCamera(100, 100, 100, 100, 400, true);
    expect(mgr3.hasData()).toBe(false);
    expect(scene.primitives.add).toHaveBeenCalledTimes(addBefore3);
    expect(scene.primitives.remove).toHaveBeenCalledTimes(removeBefore3);
    expect(dirty3).not.toHaveBeenCalled();

    // Dispose while a cell fetch is in flight, and exercise missing-list guard in syncCellPrimitives.
    let resolveCell!: (r: Response) => void;
    fetchSpy.mockImplementation(async (input) => {
      if (String(input).endsWith("/vegetation/index.json")) {
        return new Response(JSON.stringify(makeIndex(["0_0"])), { status: 200 });
      }
      return new Promise<Response>((res) => { resolveCell = res; });
    });
    const scene4 = makeFakeScene();
    const dirty4 = vi.fn();
    const mgr4 = new CesiumVegetationManager(makeFakeCesium(), scene4, frame, terrain, dirty4);
    await mgr4.loadForWorld({ tileBaseUrl: "/images/maps/inflight" } as WorldConfig);
    mgr4.updateCamera(256, 256, 256, 256, 400, true);
    const priv4 = mgr4 as unknown as {
      activeTreeCells: Set<string>;
      loadedCells: Map<string, unknown>;
      cellRecords: Map<string, unknown>;
      pendingCellBuilds: Set<string>;
      syncCellPrimitives: () => void;
    };
    priv4.activeTreeCells.add("0_0");
    priv4.loadedCells.delete("0_0");
    priv4.syncCellPrimitives();
    expect(priv4.pendingCellBuilds.size).toBe(0);
    mgr4.dispose();
    priv4.syncCellPrimitives();
    resolveCell(new Response(JSON.stringify([[256, 256, 3, 10, 0]]), { status: 200 }));
    await flushAsync();
    expect(scene4.primitives.add).not.toHaveBeenCalled();
    expect(scene4.primitives.items).toHaveLength(0);
    expect(priv4.cellRecords.size).toBe(0);
    expect(dirty4).not.toHaveBeenCalled();

    // Dispose during inflateGzipText (after arrayBuffer() resolves) leaves manager empty.
    const scene5 = makeFakeScene();
    const dirty5 = vi.fn();
    const mgr5 = new CesiumVegetationManager(makeFakeCesium(), scene5, frame, terrain, dirty5);
    let resolveAb!: (ab: ArrayBuffer) => void;
    fetchSpy.mockImplementation(async (input) => {
      if (String(input).endsWith("/vegetation/index.json")) {
        return new Response(JSON.stringify(makeIndex(["0_0"])), { status: 200 });
      }
      return {
        ok: true,
        status: 200,
        arrayBuffer: () => new Promise<ArrayBuffer>((res) => { resolveAb = res; }),
      } as unknown as Response;
    });
    await mgr5.loadForWorld({ tileBaseUrl: "/images/maps/midinflate" } as WorldConfig);
    mgr5.updateCamera(256, 256, 256, 256, 400, true);
    await flushAsync(2);
    const rawBytes = new TextEncoder().encode(JSON.stringify([[256, 256, 3, 10, 0]]));
    resolveAb(rawBytes.buffer.slice(rawBytes.byteOffset, rawBytes.byteOffset + rawBytes.byteLength));
    // Yield one microtask so inflateGzipText starts, then dispose before it finishes parsing.
    await Promise.resolve();
    mgr5.dispose();
    await flushAsync(4);
    expect(scene5.primitives.add).not.toHaveBeenCalled();
    expect(dirty5).not.toHaveBeenCalled();

    fetchSpy.mockRestore();
    mgr.dispose();
    mgr2.dispose();
    mgr3.dispose();
  });

  it("filters hidden trees and bushes via setTerrainHideZones", async () => {
    const scene = makeFakeScene();
    const frame = new LocalWorldFrame(Cesium, 8192);
    const terrain = { getExaggeration: () => 1, sampleRenderedHeight: () => 10 } as unknown as CesiumTerrainManager;
    const onDirty = vi.fn();
    const mgr = new CesiumVegetationManager(makeFakeCesium(), scene, frame, terrain, onDirty);
    const priv = mgr as unknown as {
      pendingCellBuilds: Set<string>;
      buildRafId: number | null;
      cellRecords: Map<string, { treeCount: number; bushCount: number; treePrimitive: unknown; bushPrimitive: unknown }>;
    };

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input).endsWith("/vegetation/index.json")) {
        return new Response(JSON.stringify(makeIndex(["0_0"])), { status: 200 });
      }
      return new Response(JSON.stringify([[100, 100, 3, 10, 0], [100, 100, 1, 1.5, 3]]), { status: 200 });
    });

    await mgr.loadForWorld({ tileBaseUrl: "/images/maps/hideveg" } as WorldConfig);
    mgr.updateCamera(100, 100, 100, 100, 200, true);
    await waitFor(() => scene.primitives.items.length >= 2);
    expect(scene.primitives.items.length).toBeGreaterThan(0);

    // Hide all vegetation at (100, 100) -> wait for the cell rebuild pass to complete
    // (treeCount/bushCount populated) and confirm both primitives were filtered out.
    const zones = [{ frameNum: 0, pos: [100, 100] as [number, number], a: 10, b: 10, angle: 0, rect: false, filter: 4, hide: true }];
    mgr.setTerrainHideZones(zones);
    await waitFor(() => {
      const rec = priv.cellRecords.get("0_0");
      return rec !== undefined && rec.treeCount > 0 && rec.bushCount > 0 && priv.pendingCellBuilds.size === 0 && priv.buildRafId === null;
    });
    expect(priv.cellRecords.get("0_0")?.treeCount).toBe(1);
    expect(priv.cellRecords.get("0_0")?.bushCount).toBe(1);
    expect(scene.primitives.items).toHaveLength(0);

    // Identical signature is a no-op.
    const callsBefore = onDirty.mock.calls.length;
    mgr.setTerrainHideZones(zones);
    expect(onDirty.mock.calls.length).toBe(callsBefore);

    // Zeus unhide restores vegetation primitives.
    mgr.setTerrainHideZones([
      ...zones,
      { frameNum: 5, pos: [100, 100] as [number, number], a: 10, b: 10, angle: 0, rect: false, filter: 4, hide: false },
    ]);
    await waitFor(() => scene.primitives.items.length >= 2);
    expect(scene.primitives.items.length).toBeGreaterThan(0);

    // Changing only rect or angle triggers a rebuild and updates vegetation visibility:
    // vegetation at (100, 100) is outside ellipse at (108, 108) r=10, inside axis-aligned rect,
    // and outside once rotated 45 degrees.
    const cornerZone = { frameNum: 0, pos: [108, 108] as [number, number], a: 10, b: 10, angle: 0, rect: false, filter: 4, hide: true };
    mgr.setTerrainHideZones([cornerZone]);
    await waitFor(() => scene.primitives.items.length >= 2 && priv.pendingCellBuilds.size === 0 && priv.buildRafId === null);
    mgr.setTerrainHideZones([{ ...cornerZone, rect: true }]);
    await waitFor(() => {
      const rec = priv.cellRecords.get("0_0");
      return rec !== undefined && rec.treeCount > 0 && rec.bushCount > 0 && priv.pendingCellBuilds.size === 0 && priv.buildRafId === null;
    });
    expect(scene.primitives.items).toHaveLength(0);
    mgr.setTerrainHideZones([{ ...cornerZone, rect: true, angle: 45 }]);
    await waitFor(() => scene.primitives.items.length >= 2);
    expect(scene.primitives.items.length).toBeGreaterThan(0);

    // Safe no-op after dispose.
    mgr.dispose();
    mgr.setTerrainHideZones([]);
    fetchSpy.mockRestore();
  });
});
