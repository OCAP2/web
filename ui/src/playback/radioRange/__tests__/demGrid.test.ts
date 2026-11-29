import { describe, expect, it, vi } from "vitest";
import { gzipSync } from "node:zlib";
import {
  decodeDemBinary,
  encodeDemBinary,
  loadWorldDem,
  makeFlatDem,
  nearestOnDem,
  projectCoverageOrigin,
  resetDemCache,
  sampleDem,
  worldHasElevation,
} from "../demGrid";

describe("dem.bin roundtrip", () => {
  it("encodes and decodes heights to a tenth of a metre", () => {
    const grid = makeFlatDem(1000, 42.5, 100);
    grid.data[3] = -12.3;
    const back = decodeDemBinary(encodeDemBinary(grid));
    expect(back.cols).toBe(grid.cols);
    expect(back.rows).toBe(grid.rows);
    expect(back.cellSize).toBe(grid.cellSize);
    expect(back.worldSize).toBe(1000);
    expect(back.data[0]).toBeCloseTo(42.5, 1);
    expect(back.data[3]).toBeCloseTo(-12.3, 1);
  });

  it("rejects a truncated buffer", () => {
    expect(() => decodeDemBinary(new Uint8Array(8))).toThrow(/too small/);
  });
});

describe("sampleDem", () => {
  it("bilinearly interpolates between cells", () => {
    const grid = makeFlatDem(100, 0, 50);
    grid.data[0] = 0;
    grid.data[1] = 10;
    grid.data[grid.cols] = 20;
    grid.data[grid.cols + 1] = 30;
    expect(sampleDem(grid, 0, 0)).toBeCloseTo(0);
    expect(sampleDem(grid, 50, 0)).toBeCloseTo(10);
    expect(sampleDem(grid, 25, 0)).toBeCloseTo(5);
  });
});

describe("worldHasElevation", () => {
  it("requires a tile URL or world name, and a world size", () => {
    expect(worldHasElevation({ tileBaseUrl: "/maps/altis", worldSize: 30720 })).toBe(true);
    expect(worldHasElevation({ worldName: "brf_sumava", worldSize: 12288 })).toBe(true);
    expect(worldHasElevation({ worldSize: 30720 })).toBe(false);
    expect(worldHasElevation({ tileBaseUrl: "/maps/altis", worldSize: 0 })).toBe(false);
  });

  it("is false when the map has neither a DEM nor a heightmap", () => {
    expect(
      worldHasElevation({
        tileBaseUrl: "/maps/altis",
        worldSize: 30720,
        hasDem: false,
        hasHeightmap: false,
      }),
    ).toBe(false);
  });

  it("still tries a local DEM when the CDN map has no elevation", () => {
    expect(
      worldHasElevation({
        worldName: "brf_sumava",
        worldSize: 12288,
        tileBaseUrl: "https://maps.ocap2.com/brf_sumava",
        hasDem: false,
        hasHeightmap: false,
      }),
    ).toBe(true);
  });
});

describe("nearestOnDem", () => {
  it("clamps off-map positions onto the DEM rectangle", () => {
    const grid = makeFlatDem(1000, 0, 100);
    expect(nearestOnDem(grid, 400, 400)).toEqual([400, 400]);
    expect(nearestOnDem(grid, 400, -900)).toEqual([400, 0]);
    expect(nearestOnDem(grid, 2000, 2000)).toEqual([1000, 1000]);
  });

  it("records the shift from an off-map radio back onto the edge", () => {
    const grid = makeFlatDem(12288, 200, 48);
    const projected = projectCoverageOrigin(grid, [8492, -904, 221]);
    expect(projected.x).toBeCloseTo(8492);
    expect(projected.y).toBe(0);
    expect(projected.shiftY).toBeCloseTo(-904);
    expect(projected.offDem).toBe(true);
  });
});

describe("decodeDemBinary validation & loadWorldDem", () => {
  it("rejects invalid magic, dimensions, and truncated payload", () => {
    const badMagic = new Uint8Array(32);
    expect(() => decodeDemBinary(badMagic)).toThrow("magic mismatch");

    const grid = makeFlatDem(100, 0, 50);
    const valid = encodeDemBinary(grid);

    const badDim = new Uint8Array(valid);
    new DataView(badDim.buffer).setUint32(24, 0, true);
    expect(() => decodeDemBinary(badDim)).toThrow("invalid dimensions");

    const truncated = valid.slice(0, valid.length - 1);
    expect(() => decodeDemBinary(truncated)).toThrow("truncated");
  });

  it("loadWorldDem handles invalid worldSize, missing bases, gzipped/plain dem.bin, and errors", async () => {
    resetDemCache();
    expect(await loadWorldDem({ worldSize: 0 })).toBeUndefined();
    expect(await loadWorldDem({ worldSize: 100 })).toBeUndefined();

    const grid = makeFlatDem(100, 12, 50);
    const raw = encodeDemBinary(grid);

    const origFetch = globalThis.fetch;
    try {
      // Plain dem.bin on 4th URL after 404 / non-dem / thrown error
      let calls = 0;
      globalThis.fetch = vi.fn(async (url: RequestInfo | URL) => {
        calls++;
        const s = String(url);
        if (s.endsWith("/tiles/dem.bin.gz")) return new Response(null, { status: 404 });
        if (s.endsWith("/dem.bin.gz")) return new Response(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), { status: 200 });
        if (s.endsWith("/tiles/dem.bin")) throw new Error("network");
        return new Response(raw as BodyInit, { status: 200 });
      }) as typeof fetch;

      const loaded = await loadWorldDem({ worldName: "altis", worldSize: 100, hasDem: false, hasHeightmap: false });
      expect(loaded?.worldSize).toBe(100);
      expect(calls).toBeGreaterThanOrEqual(4);

      // Short (< 8 byte) response fails looksDemBinary; opts.remote === opts.local skipped (line 291)
      resetDemCache();
      globalThis.fetch = vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 })) as typeof fetch;
      expect(await loadWorldDem({ worldName: "altis", tileBaseUrl: "/images/maps/altis", worldSize: 100, hasDem: true, hasHeightmap: false })).toBeUndefined();

      resetDemCache();
      const gzBuf = gzipSync(raw);
      vi.stubGlobal("DecompressionStream", undefined);
      globalThis.fetch = vi.fn(async () => new Response(new Uint8Array(gzBuf), { status: 200 })) as typeof fetch;
      expect(await loadWorldDem({ tileBaseUrl: "https://cdn.example/map/", worldSize: 100, hasHeightmap: false })).toBeUndefined();

      // Working inflateGzip via stream + DecompressionStream -> decodes raw grid successfully
      resetDemCache();
      const { Readable } = await import("node:stream");
      vi.stubGlobal("DecompressionStream", class {
        readable: ReadableStream<Uint8Array>;
        writable: WritableStream<Uint8Array>;
        constructor() {
          const ts = new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
              controller.enqueue(raw);
              void chunk;
            },
          });
          this.readable = ts.readable;
          this.writable = ts.writable;
        }
      });
      const origStream = Blob.prototype.stream;
      Blob.prototype.stream = function () {
        return Readable.toWeb(Readable.from([new Uint8Array(gzBuf)])) as unknown as ReadableStream<Uint8Array<ArrayBuffer>>;
      };
      try {
        const okGz = await loadWorldDem({ tileBaseUrl: "https://cdn.example/map/", worldSize: 100, hasHeightmap: false });
        expect(okGz?.worldSize).toBe(100);
      } finally {
        Blob.prototype.stream = origStream;
        vi.unstubAllGlobals();
      }

      // Remote DEM fetched when local unavailable and remote != local; remote heightmap tried when local heightmap fails
      resetDemCache();
      globalThis.fetch = vi.fn(async (url: RequestInfo | URL) => {
        if (String(url).includes("cdn.example")) return new Response(raw as BodyInit, { status: 200 });
        return new Response(null, { status: 404 });
      }) as typeof fetch;
      const fromRemote = await loadWorldDem({ tileBaseUrl: "https://cdn.example/map/", worldName: "altis", worldSize: 100, hasDem: true, hasHeightmap: false });
      expect(fromRemote?.worldSize).toBe(100);
    } finally {
      globalThis.fetch = origFetch;
      resetDemCache();
    }
  });
});
