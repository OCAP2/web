import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { gzipSync } from "node:zlib";
import { PMTiles, type Header, type RangeResponse } from "pmtiles";
import {
  decodeMvtTile,
  drawMvtTileOntoCanvas,
  styleBackgroundColor,
  type MapStyleMode,
} from "../mvtCanvas";
import * as mvtCanvas from "../mvtCanvas";
import { PMTilesImagerySource, resolveImageryConfig, type ImageryConfig } from "../imagery";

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

// --------------- Synthetic MVT protobuf encoders ---------------

function encodeVarint(n: number): number[] {
  const out: number[] = [];
  let val = n >>> 0;
  while (val >= 0x80) {
    out.push((val & 0x7f) | 0x80);
    val >>>= 7;
  }
  out.push(val);
  return out;
}

function encodeZigzag(n: number): number {
  return ((n << 1) ^ (n >> 31)) >>> 0;
}

function encodeTag(field: number, wire: number): number[] {
  return encodeVarint((field << 3) | wire);
}

function encodeBytesField(field: number, payload: number[]): number[] {
  return [...encodeTag(field, 2), ...encodeVarint(payload.length), ...payload];
}

function encodeVarintField(field: number, value: number): number[] {
  return [...encodeTag(field, 0), ...encodeVarint(value)];
}

function encodeStringField(field: number, value: string): number[] {
  return encodeBytesField(field, Array.from(new TextEncoder().encode(value)));
}

function encodeCmd(cmd: number, count: number): number {
  return (count << 3) | (cmd & 7);
}

function encodeMvtGeometry(
  ops: Array<{ cmd: "move" | "line" | "close"; pts?: Array<[number, number]> }>,
): number[] {
  const out: number[] = [];
  let cx = 0;
  let cy = 0;
  for (const op of ops) {
    if (op.cmd === "close") {
      out.push(encodeCmd(7, 1));
    } else if (op.pts && op.pts.length > 0) {
      out.push(encodeCmd(op.cmd === "move" ? 1 : 2, op.pts.length));
      for (const [x, y] of op.pts) {
        out.push(...encodeVarint(encodeZigzag(x - cx)));
        out.push(...encodeVarint(encodeZigzag(y - cy)));
        cx = x;
        cy = y;
      }
    }
  }
  return out;
}

function encodeFeature(type: number, geom: number[], extra: number[] = []): number[] {
  const packedGeom: number[] = [];
  for (const g of geom) packedGeom.push(...encodeVarint(g));
  return [
    ...encodeVarintField(3, type),
    ...encodeBytesField(4, packedGeom),
    ...extra,
  ];
}

function encodeLayer(
  name: string,
  features: number[][],
  opts?: { extent?: number; extra?: number[] },
): number[] {
  const bytes: number[] = [];
  if (name) bytes.push(...encodeStringField(1, name));
  for (const f of features) bytes.push(...encodeBytesField(2, f));
  if (opts?.extent !== undefined) bytes.push(...encodeVarintField(5, opts.extent));
  if (opts?.extra) bytes.push(...opts.extra);
  return bytes;
}

function encodeTile(layers: number[][], extra: number[] = []): Uint8Array {
  const out: number[] = [];
  for (const l of layers) out.push(...encodeBytesField(3, l));
  out.push(...extra);
  return new Uint8Array(out);
}

function makeSimpleRoadTile(): Uint8Array {
  const roadGeom = encodeMvtGeometry([
    { cmd: "move", pts: [[0, 0]] },
    { cmd: "line", pts: [[2048, 2048], [4096, 1024]] },
  ]);
  const polyGeom = encodeMvtGeometry([
    { cmd: "move", pts: [[100, 100]] },
    { cmd: "line", pts: [[500, 100], [500, 500], [100, 500]] },
    { cmd: "close" },
  ]);
  const roadLayer = encodeLayer("road", [encodeFeature(2, roadGeom)]);
  const seaLayer = encodeLayer("sea", [encodeFeature(3, polyGeom)]);
  return encodeTile([seaLayer, roadLayer]);
}

async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(gzipSync(bytes));
}

function makeMockCtx() {
  return {
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    fillRect: vi.fn(),
    drawImage: vi.fn(),
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    lineCap: "butt",
    lineJoin: "miter",
    globalAlpha: 1,
    globalCompositeOperation: "source-over",
    imageSmoothingEnabled: false,
    imageSmoothingQuality: "low",
  } as unknown as CanvasRenderingContext2D;
}

// --------------- PMTiles mock registry ---------------

interface MockArchiveImpl {
  getHeader: () => Promise<Partial<Header> & { minZoom: number; maxZoom: number }>;
  getZxy: (z: number, x: number, y: number) => Promise<Partial<RangeResponse> | null | undefined>;
}

const mockArchives = new Map<string, MockArchiveImpl>();
const defaultArchiveImpl: MockArchiveImpl = {
  getHeader: async () => ({ minZoom: 0, maxZoom: 14 }),
  getZxy: async () => undefined,
};

function getArchiveKey(instance: PMTiles): string {
  return (instance as unknown as { source: { getKey: () => string } }).source.getKey();
}

describe("mvtCanvas", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("decodes uncompressed MVT tiles with multiple layers, custom extent, default extent, and skips unknown fields", async () => {
    // Wire types: 0 (varint), 1 (64-bit), 2 (bytes), 5 (32-bit)
    const skipWire0 = [...encodeTag(9, 0), ...encodeVarint(300)];
    const skipWire1 = [...encodeTag(10, 1), 1, 2, 3, 4, 5, 6, 7, 8];
    const skipWire2 = encodeBytesField(11, [10, 20, 30]);
    const skipWire5 = [...encodeTag(12, 5), 1, 2, 3, 4];

    const pointFeat = encodeFeature(1, encodeMvtGeometry([{ cmd: "move", pts: [[10, 20]] }]), [
      ...skipWire0,
      ...skipWire1,
      ...skipWire2,
      ...skipWire5,
    ]);
    const lineFeat = encodeFeature(2, encodeMvtGeometry([
      { cmd: "move", pts: [[0, 0]] },
      { cmd: "line", pts: [[100, 50], [-20, 80]] },
    ]));
    const polyFeat = encodeFeature(3, encodeMvtGeometry([
      { cmd: "move", pts: [[10, 10]] },
      { cmd: "line", pts: [[50, 10], [50, 50]] },
      { cmd: "close" },
    ]));

    const roadLayer = encodeLayer("Road", [pointFeat, lineFeat], {
      extent: 2048,
      extra: [...skipWire0, ...skipWire5],
    });
    const seaLayer = encodeLayer("sea", [polyFeat], { extent: 0 });
    const unnamedLayer = encodeLayer("", [lineFeat]);
    // Unknown wire type 3 terminates tile loop safely
    const tileBytes = encodeTile([roadLayer, seaLayer, unnamedLayer], [
      ...skipWire2,
      ...encodeTag(15, 3),
    ]);

    const decoded = await decodeMvtTile(tileBytes);
    expect(decoded.size).toBe(2);
    expect(decoded.has("road")).toBe(true);
    expect(decoded.get("road")!.extent).toBe(2048);
    expect(decoded.get("road")!.features).toHaveLength(2);
    expect(decoded.get("road")!.features[0].type).toBe(1);
    expect(decoded.get("sea")!.extent).toBe(4096);
    expect(decoded.get("sea")!.features[0].type).toBe(3);
  });

  it("handles oversized varints (>49 bit shift) cleanly", async () => {
    // 10 continuation bytes exceed shift > 49 guard
    const longVarint = [...Array(10).fill(0x81), 0x01];
    const buf = new Uint8Array([...encodeTag(9, 0), ...longVarint]);
    const decoded = await decodeMvtTile(buf);
    expect(decoded.size).toBe(0);
  });

  it("inflates gzipped MVT tiles when DecompressionStream is available and falls back when absent", async () => {
    const restoreBlobStream = installBlobStreamPolyfill();
    try {
      const raw = makeSimpleRoadTile();
      const gz = await gzipBytes(raw);
      expect(gz[0]).toBe(0x1f);
      expect(gz[1]).toBe(0x8b);
      const decoded = await decodeMvtTile(gz);
      expect(decoded.has("road")).toBe(true);
      expect(decoded.has("sea")).toBe(true);

      vi.stubGlobal("DecompressionStream", undefined);
      const decodedFallback = await decodeMvtTile(new Uint8Array([0x1f, 0x8b, 0x00]));
      expect(decodedFallback.size).toBe(0);
    } finally {
      restoreBlobStream();
    }
  });

  it("returns background colors and draws layers for all 5 map style modes", async () => {
    const modes: MapStyleMode[] = ["topo", "topo-dark", "topo-relief", "color-relief", "satellite"];
    for (const mode of modes) {
      expect(styleBackgroundColor(mode)).toMatch(/^#/);
    }

    const polyFeat = encodeFeature(3, encodeMvtGeometry([
      { cmd: "move", pts: [[0, 0]] },
      { cmd: "line", pts: [[100, 0], [100, 100], [0, 100]] },
      { cmd: "close" },
    ]));
    const lineFeat = encodeFeature(2, encodeMvtGeometry([
      { cmd: "move", pts: [[10, 10]] },
      { cmd: "line", pts: [[200, 200]] },
    ]));
    const pointFeat = encodeFeature(1, encodeMvtGeometry([{ cmd: "move", pts: [[5, 5]] }]));
    // Truncated move command (missing y coordinate) should not crash
    const truncatedFeat = encodeFeature(2, [encodeCmd(1, 2), 4]);

    const tile = encodeTile([
      encodeLayer("sea", [polyFeat]),
      encodeLayer("forest", [polyFeat]),
      encodeLayer("contours05", [lineFeat]),
      encodeLayer("contours10", [lineFeat]),
      encodeLayer("contours50", [lineFeat]),
      encodeLayer("contours100", [lineFeat]),
      encodeLayer("runway", [polyFeat]),
      encodeLayer("track", []), // empty layer skipped
      encodeLayer("road", [pointFeat, lineFeat, truncatedFeat]),
      encodeLayer("main_road", [lineFeat]),
    ]);
    const layers = await decodeMvtTile(tile);

    for (const mode of modes) {
      const ctx = makeMockCtx();
      drawMvtTileOntoCanvas(ctx, layers, mode, 0, 0, 256, 256);
      expect(ctx.save).toHaveBeenCalledOnce();
      expect(ctx.clip).toHaveBeenCalledOnce();
      expect(ctx.restore).toHaveBeenCalledOnce();
      expect(ctx.stroke).toHaveBeenCalled();
    }
    const topoCtx = makeMockCtx();
    drawMvtTileOntoCanvas(topoCtx, layers, "topo", 10, 20, 512, 512);
    expect(topoCtx.fill).toHaveBeenCalledWith("evenodd");
    expect(topoCtx.closePath).toHaveBeenCalled();
  });
});

describe("resolveImageryConfig", () => {
  it("resolves all 5 modes with missing tileBaseUrl", () => {
    expect(resolveImageryConfig(undefined, "https://x/satellite.json", "high", ["high"])).toEqual({
      mode: "satellite",
      rasterUrl: null,
      hillshadeUrl: null,
      featuresUrl: null,
      rasterTilePx: 256,
    });
    expect(resolveImageryConfig(undefined, "/styles/color-relief.json", undefined, undefined).mode).toBe("color-relief");
    expect(resolveImageryConfig(undefined, "/styles/topo-relief.json", undefined, undefined).mode).toBe("topo-relief");
    expect(resolveImageryConfig(undefined, "/styles/topo-dark.json", undefined, undefined).mode).toBe("topo-dark");
    expect(resolveImageryConfig(undefined, "/styles/unknown.json", undefined, undefined).mode).toBe("topo");
  });

  it("resolves satellite low/high, tileSizes, and trailing slash stripping", () => {
    const satLow = resolveImageryConfig("/maps/altis/", "/styles/satellite.json", "low", ["low", "high"], {
      low: { satellite: 256 },
      high: { satellite: 512 },
    });
    expect(satLow).toEqual({
      mode: "satellite",
      rasterUrl: "/maps/altis/tiles/satellite.pmtiles",
      hillshadeUrl: null,
      featuresUrl: "/maps/altis/tiles/features.pmtiles",
      rasterTilePx: 256,
    });

    const satHigh = resolveImageryConfig("/maps/altis", "/styles/SATELLITE.json", "high", ["high"], {
      high: { satellite: 512 },
    });
    expect(satHigh.rasterUrl).toBe("/maps/altis/tiles/satellite-high.pmtiles");
    expect(satHigh.rasterTilePx).toBe(512);

    const satHighFallback = resolveImageryConfig("/maps/altis", "/styles/satellite.json", "high", ["low"]);
    expect(satHighFallback.rasterUrl).toBe("/maps/altis/tiles/satellite.pmtiles");
    expect(satHighFallback.rasterTilePx).toBe(384);
  });

  it("resolves color-relief, topo-relief, topo, and topo-dark recipes", () => {
    const cr = resolveImageryConfig("/m", "color-relief.json", "low", []);
    expect(cr.rasterUrl).toBe("/m/tiles/color-relief.pmtiles");
    expect(cr.hillshadeUrl).toBe("/m/tiles/hillshade.pmtiles");
    expect(cr.featuresUrl).toBe("/m/tiles/features.pmtiles");

    const tr = resolveImageryConfig("/m", "topo-relief.json", "low", []);
    expect(tr.rasterUrl).toBe("/m/tiles/bathymetry.pmtiles");
    expect(tr.hillshadeUrl).toBe("/m/tiles/hillshade.pmtiles");

    const topo = resolveImageryConfig("/m", "topo.json", "low", []);
    expect(topo.rasterUrl).toBeNull();
    expect(topo.hillshadeUrl).toBe("/m/tiles/hillshade.pmtiles");
    expect(topo.featuresUrl).toBe("/m/tiles/features.pmtiles");

    const dark = resolveImageryConfig("/m", "topo-dark.json", "low", []);
    expect(dark.rasterUrl).toBeNull();
    expect(dark.hillshadeUrl).toBeNull();
    expect(dark.featuresUrl).toBe("/m/tiles/features.pmtiles");
  });
});

describe("PMTilesImagerySource", () => {
  let ctx: CanvasRenderingContext2D;
  let origCreateElement: typeof document.createElement;
  let createdBitmaps: Array<{ width: number; height: number; close: ReturnType<typeof vi.fn> }>;
  let returnNullCtx = false;

  beforeEach(() => {
    mockArchives.clear();
    createdBitmaps = [];
    returnNullCtx = false;
    ctx = makeMockCtx();
    vi.spyOn(PMTiles.prototype, "getHeader").mockImplementation(function (this: PMTiles) {
      const impl = mockArchives.get(getArchiveKey(this)) ?? defaultArchiveImpl;
      return impl.getHeader() as Promise<Header>;
    });
    vi.spyOn(PMTiles.prototype, "getZxy").mockImplementation(function (
      this: PMTiles,
      z: number,
      x: number,
      y: number,
    ) {
      const impl = mockArchives.get(getArchiveKey(this)) ?? defaultArchiveImpl;
      return impl.getZxy(z, x, y) as Promise<RangeResponse | undefined>;
    });
    origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
      if (tag === "canvas") {
        const c = origCreateElement("canvas");
        c.getContext = (() => (returnNullCtx ? null : ctx)) as unknown as HTMLCanvasElement["getContext"];
        return c;
      }
      return origCreateElement(tag);
    }) as typeof document.createElement);

    vi.stubGlobal("createImageBitmap", vi.fn(async () => {
      const bmp = { width: 256, height: 256, close: vi.fn() };
      createdBitmaps.push(bmp);
      return bmp as unknown as ImageBitmap;
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const satCfg: ImageryConfig = {
    mode: "satellite",
    rasterUrl: "https://test/sat.pmtiles",
    hillshadeUrl: null,
    featuresUrl: "https://test/feat.pmtiles",
    rasterTilePx: 256,
  };

  it("handles setConfig caching, errors, empty archives, and dispose", async () => {
    const src = new PMTilesImagerySource();
    expect(src.getActiveMode()).toBe("satellite");

    mockArchives.set(satCfg.rasterUrl!, {
      getHeader: async () => ({ minZoom: 2, maxZoom: 12 }),
      getZxy: async () => ({ data: new ArrayBuffer(4) }),
    });
    mockArchives.set(satCfg.featuresUrl!, {
      getHeader: async () => {
        throw new Error("404");
      },
      getZxy: async () => null,
    });

    expect(await src.setConfig(satCfg)).toBe(true);
    // Second call with identical key returns true immediately without reopening
    expect(await src.setConfig(satCfg)).toBe(true);

    // Config with no valid archives returns false
    const badCfg: ImageryConfig = {
      mode: "topo-dark",
      rasterUrl: null,
      hillshadeUrl: null,
      featuresUrl: "https://test/missing.pmtiles",
      rasterTilePx: 256,
    };
    mockArchives.set(badCfg.featuresUrl!, {
      getHeader: async () => {
        throw new Error("missing");
      },
      getZxy: async () => null,
    });
    expect(await src.setConfig(badCfg)).toBe(false);
    // Second call with identical bad key still returns false (no valid archives)
    expect(await src.setConfig(badCfg)).toBe(false);
    expect(src.getActiveMode()).toBe("topo-dark");
    expect(await src.renderPatchTexture(0, 0, 1000, 1000, 256)).toBeNull();

    // Disposed source refuses setConfig and renderPatchTexture
    src.dispose();
    expect(await src.setConfig(satCfg)).toBe(false);
    expect(await src.renderPatchTexture(0, 0, 1000, 1000, 256)).toBeNull();
  });

  it("cancels superseded setConfig calls cleanly", async () => {
    const src = new PMTilesImagerySource();
    let resolveFirst!: (h: { minZoom: number; maxZoom: number }) => void;
    mockArchives.set("https://test/slow.pmtiles", {
      getHeader: () => new Promise((r) => { resolveFirst = r; }),
      getZxy: async () => null,
    });
    mockArchives.set("https://test/fast.pmtiles", {
      getHeader: async () => ({ minZoom: 0, maxZoom: 10 }),
      getZxy: async () => null,
    });

    const p1 = src.setConfig({
      mode: "satellite",
      rasterUrl: "https://test/slow.pmtiles",
      hillshadeUrl: null,
      featuresUrl: null,
      rasterTilePx: 256,
    });
    const p2 = src.setConfig({
      mode: "satellite",
      rasterUrl: "https://test/fast.pmtiles",
      hillshadeUrl: null,
      featuresUrl: null,
      rasterTilePx: 256,
    });
    expect(await p2).toBe(true);
    resolveFirst({ minZoom: 0, maxZoom: 10 });
    expect(await p1).toBe(false);
    src.dispose();
  });

  it("chooses zoom clamped to archive bounds and handles tiny inputs", () => {
    const src = new PMTilesImagerySource();
    const state = { url: "x", archive: {} as never, minZoom: 4, maxZoom: 14 };
    expect(src.chooseZoom(state, 40000000, 256, 64)).toBe(4);
    expect(src.chooseZoom(state, 1, 1024, 256)).toBe(14);
    expect(src.chooseZoom(state, 0, 512, 256)).toBe(14);
    src.dispose();
  });

  it("renders raster + hillshade + vector layers, reuses cache, deduplicates inflight requests, and falls back to parent zoom", async () => {
    const src = new PMTilesImagerySource(2, 2);
    const mvtBytes = makeSimpleRoadTile();
    let satZ11Calls = 0;

    const rasterUrl = "https://test/cr.pmtiles";
    const hillUrl = "https://test/hill.pmtiles";
    const featUrl = "https://test/feat2.pmtiles";

    mockArchives.set(rasterUrl, {
      getHeader: async () => ({ minZoom: 8, maxZoom: 12 }),
      getZxy: async (z) => {
        // Missing at z=12 forces fallback to z=11 (sets fallback: true)
        if (z === 12) return null;
        if (z === 11) {
          satZ11Calls++;
          return { data: new ArrayBuffer(8) };
        }
        throw new Error("boom");
      },
    });
    mockArchives.set(hillUrl, {
      getHeader: async () => ({ minZoom: 8, maxZoom: 12 }),
      getZxy: async () => ({ data: new ArrayBuffer(8) }),
    });
    mockArchives.set(featUrl, {
      getHeader: async () => ({ minZoom: 8, maxZoom: 12 }),
      getZxy: async (z) => {
        if (z >= 12) return null; // force fallback to lower zoom MVT
        return { data: mvtBytes.slice().buffer };
      },
    });

    await src.setConfig({
      mode: "color-relief",
      rasterUrl,
      hillshadeUrl: hillUrl,
      featuresUrl: featUrl,
      rasterTilePx: 256,
    });

    // Concurrent calls deduplicate inflight bitmap & MVT requests
    const [r1, r2] = await Promise.all([
      src.renderPatchTexture(0, 0, 1000, 1000, 512),
      src.renderPatchTexture(0, 0, 1000, 1000, 512),
    ]);
    expect(r1).not.toBeNull();
    expect(r2).not.toBeNull();
    expect(r1!.fallback).toBe(true);
    expect(ctx.drawImage).toHaveBeenCalled();

    // Cache hit path (LRU move): z=11 fallback bitmap is already cached
    const z11Before = satZ11Calls;
    const r3 = await src.renderPatchTexture(0, 0, 1000, 1000, 512);
    expect(r3).not.toBeNull();
    expect(satZ11Calls).toBe(z11Before);

    // Null 2d context returns null
    returnNullCtx = true;
    expect(await src.renderPatchTexture(0, 0, 1000, 1000, 256)).toBeNull();
    returnNullCtx = false;

    // Trigger LRU eviction on bitmap cache (maxDecodedTiles = 2) and MVT cache (maxMvtTiles = 2)
    await src.renderPatchTexture(50000, 50000, 51000, 51000, 512);
    await src.renderPatchTexture(100000, 100000, 101000, 101000, 512);
    expect(createdBitmaps.some((b) => b.close.mock.calls.length > 0)).toBe(true);

    // Overwriting an existing cache key via private putBitmapCache closes old bitmap
    const priv = src as unknown as { putBitmapCache: (k: string, b: ImageBitmap) => void };
    const b1 = { width: 1, height: 1, close: vi.fn() } as unknown as ImageBitmap;
    const b2 = { width: 1, height: 1, close: vi.fn() } as unknown as ImageBitmap;
    priv.putBitmapCache("dup", b1);
    priv.putBitmapCache("dup", b2);
    expect((b1.close as ReturnType<typeof vi.fn>)).toHaveBeenCalledOnce();

    // clearCache tolerates close() throwing
    (b2.close as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      throw new Error("already closed");
    });
    src.clearCache();
    src.dispose();
  });

  it("handles vector-only topo/topo-dark styles, coarse zoom capping, fan-out shrink, and empty satellite failure", async () => {
    const src = new PMTilesImagerySource();
    const featUrl = "https://test/vonly.pmtiles";
    mockArchives.set(featUrl, {
      getHeader: async () => ({ minZoom: 8, maxZoom: 14 }),
      getZxy: async () => null,
    });
    const hillUrl = "https://test/thill.pmtiles";
    mockArchives.set(hillUrl, {
      getHeader: async () => ({ minZoom: 8, maxZoom: 14 }),
      getZxy: async () => null,
    });

    // Topo with hillshade (alpha 0.25) and no features still returns styled canvas
    await src.setConfig({
      mode: "topo",
      rasterUrl: null,
      hillshadeUrl: hillUrl,
      featuresUrl: featUrl,
      rasterTilePx: 256,
    });
    const topoRes = await src.renderPatchTexture(0, 0, 10000, 10000, 512);
    expect(topoRes).not.toBeNull();
    // 4000 < span <= 8000 hits the z <= 11 cap branch
    const topoMidCap = await src.renderPatchTexture(0, 0, 5000, 5000, 512);
    expect(topoMidCap).not.toBeNull();
    // High maxZoom with large outSize forces > 4 tiles so the fan-out shrink loop executes
    const shrinkSrc = new PMTilesImagerySource();
    const shrinkUrl = "https://test/shrink.pmtiles";
    mockArchives.set(shrinkUrl, {
      getHeader: async () => ({ minZoom: 10, maxZoom: 16 }),
      getZxy: async () => null,
    });
    await shrinkSrc.setConfig({
      mode: "topo-dark",
      rasterUrl: null,
      hillshadeUrl: null,
      featuresUrl: shrinkUrl,
      rasterTilePx: 256,
    });
    expect(await shrinkSrc.renderPatchTexture(0, 0, 3000, 3000, 16384)).not.toBeNull();
    shrinkSrc.dispose();

    // High minZoom prevents shrinking below minZoom (hits z > state.minZoom false branch)
    const minZoomSrc = new PMTilesImagerySource();
    const minZoomUrl = "https://test/minzoom.pmtiles";
    mockArchives.set(minZoomUrl, {
      getHeader: async () => ({ minZoom: 12, maxZoom: 16 }),
      getZxy: async () => null,
    });
    await minZoomSrc.setConfig({
      mode: "topo-dark",
      rasterUrl: null,
      hillshadeUrl: null,
      featuresUrl: minZoomUrl,
      rasterTilePx: 256,
    });
    expect(await minZoomSrc.renderPatchTexture(0, 0, 20000, 20000, 512)).not.toBeNull();
    minZoomSrc.dispose();

    // Satellite with throwing raster + span > 2600 skips vectors and returns null
    const errSat = "https://test/errsat.pmtiles";
    const errFeat = "https://test/errfeat.pmtiles";
    mockArchives.set(errSat, {
      getHeader: async () => ({ minZoom: 8, maxZoom: 12 }),
      getZxy: async () => {
        throw new Error("raster error");
      },
    });
    mockArchives.set(errFeat, {
      getHeader: async () => ({ minZoom: 8, maxZoom: 12 }),
      getZxy: async () => {
        throw new Error("mvt error");
      },
    });
    await src.setConfig({
      mode: "satellite",
      rasterUrl: errSat,
      hillshadeUrl: null,
      featuresUrl: errFeat,
      rasterTilePx: 256,
    });
    expect(await src.renderPatchTexture(0, 0, 3000, 3000, 256)).toBeNull();
    // Close satellite patch (<= 2600) attempts vector layer (which throws and returns false)
    expect(await src.renderPatchTexture(0, 0, 1000, 1000, 256)).toBeNull();

    src.dispose();
  });

  it("closes image bitmap if disposed while decoding", async () => {
    const src = new PMTilesImagerySource();
    const url = "https://test/disposing.pmtiles";
    let resolveDecode!: (b: ImageBitmap) => void;
    const lateBmp = { width: 256, height: 256, close: vi.fn() } as unknown as ImageBitmap;

    vi.stubGlobal("createImageBitmap", vi.fn(() => new Promise((r) => { resolveDecode = r; })));
    mockArchives.set(url, {
      getHeader: async () => ({ minZoom: 0, maxZoom: 10 }),
      getZxy: async () => ({ data: new ArrayBuffer(8) }),
    });
    await src.setConfig({
      mode: "satellite",
      rasterUrl: url,
      hillshadeUrl: null,
      featuresUrl: null,
      rasterTilePx: 256,
    });

    const p = src.renderPatchTexture(0, 0, 1000, 1000, 256);
    // Let getZxy resolve so createImageBitmap starts
    await Promise.resolve();
    await Promise.resolve();
    src.dispose();
    resolveDecode(lateBmp);
    expect(await p).toBeNull();
    expect(lateBmp.close).toHaveBeenCalledOnce();
  });

  it("cancels drawVectorLayer cleanly if disposed while fetching MVT tile", async () => {
    const src = new PMTilesImagerySource();
    const featUrl = "https://test/disposing-mvt.pmtiles";
    let resolveMvt!: (v: { data: ArrayBuffer }) => void;
    mockArchives.set(featUrl, {
      getHeader: async () => ({ minZoom: 0, maxZoom: 12 }),
      getZxy: () => new Promise((r) => { resolveMvt = r; }),
    });
    await src.setConfig({
      mode: "topo-dark",
      rasterUrl: null,
      hillshadeUrl: null,
      featuresUrl: featUrl,
      rasterTilePx: 256,
    });

    const p = src.renderPatchTexture(0, 0, 1000, 1000, 256);
    await Promise.resolve();
    src.dispose();
    resolveMvt({ data: makeSimpleRoadTile().slice().buffer });
    expect(await p).toBeNull();
  });

  it("cancels fetchMvtTile cleanly if disposed while decoding MVT bytes", async () => {
    const src = new PMTilesImagerySource();
    const featUrl = "https://test/disposing-mvt-decode.pmtiles";
    let resolveDecode!: (v: Awaited<ReturnType<typeof mvtCanvas.decodeMvtTile>>) => void;
    vi.spyOn(mvtCanvas, "decodeMvtTile").mockImplementationOnce(
      () => new Promise((r) => { resolveDecode = r; }),
    );
    mockArchives.set(featUrl, {
      getHeader: async () => ({ minZoom: 0, maxZoom: 12 }),
      getZxy: async () => ({ data: makeSimpleRoadTile().slice().buffer }),
    });
    await src.setConfig({
      mode: "topo-dark",
      rasterUrl: null,
      hillshadeUrl: null,
      featuresUrl: featUrl,
      rasterTilePx: 256,
    });

    const p = src.renderPatchTexture(0, 0, 1000, 1000, 256);
    await vi.waitFor(() => {
      expect(resolveDecode).toBeDefined();
    });
    src.dispose();
    resolveDecode(new Map());
    expect(await p).toBeNull();
  });
});
