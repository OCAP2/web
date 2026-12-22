import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import L from "leaflet";
import { FallbackTileLayer, type FallbackTileLayerOptions } from "../fallbackTileLayer";
import { LeafletRenderer } from "../leafletRenderer";
import { readTile, topoReader, type Pixels } from "../tilePixels";

const TOPO = "/t/{z}/{x}/{y}.png";
const RELIEF = "/r/{z}/{x}/{y}.png";
const DARK = "/d/{z}/{x}/{y}.png";

/** Side of a tile image, and the pixels of its neighbours read around it. */
const TILE = 32;
const MARGIN = 24;

/** URLs that load; every other image fails, as a missing tile does. */
let existing: Set<string>;
let requested: string[];
/** When set, images stay pending until released. */
let held: Array<() => void> | null;
/** Hold only selected URLs pending while other requests complete. */
let stalled: Map<string, Array<() => void>>;
/** Whether the page may read image pixels, as privacy settings can forbid. */
let readable: boolean;
/** Failures limited to the output canvas, after reading the source succeeds. */
let outputFailure: "context" | "createImageData" | "putImageData" | null;
let readPixels: (width: number, height: number) => Uint8ClampedArray;
let lastDrawn: ImageData | undefined;
/** URLs whose host does not allow other sites to read them. */
let closed: Set<string>;
/** What was copied to read a tile: image, then the source and target boxes. */
let copied: Array<[url: string | null, ...boxes: number[]]>;

beforeEach(() => {
  existing = new Set();
  requested = [];
  held = null;
  stalled = new Map();
  readable = true;
  outputFailure = null;
  readPixels = (width, height) => new Uint8ClampedArray(width * height * 4).fill(100);
  lastDrawn = undefined;
  closed = new Set();
  copied = [];
  vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(TILE);
  vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(TILE);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement, _type: string, options?: CanvasRenderingContext2DSettings) {
    if (!options && outputFailure === "context") return null;
    return {
      drawImage: (img: HTMLImageElement, ...boxes: number[]) => copied.push([img.getAttribute("src"), ...boxes]),
      getImageData: (_x: number, _y: number, width: number, height: number) => {
        if (!readable) throw new DOMException("blocked", "SecurityError");
        return { data: readPixels(width, height), width, height };
      },
      createImageData: (width: number, height: number) => {
        if (outputFailure === "createImageData") throw new DOMException("allocation failed", "InvalidStateError");
        return { data: new Uint8ClampedArray(width * height * 4), width, height };
      },
      putImageData: (image: ImageData) => {
        if (outputFailure === "putImageData") throw new DOMException("write failed", "InvalidStateError");
        lastDrawn = image;
        this.dataset.drawn = `${image.width}x${image.height} ${image.data[0]}`;
      },
    } as any;
  } as any);
  vi.spyOn(HTMLImageElement.prototype, "src", "set").mockImplementation(function (this: HTMLImageElement, url: string) {
    this.setAttribute("src", url);
    if (url === L.Util.emptyImageUrl) return;
    requested.push(url);
    const settle = () => this.dispatchEvent(new Event(
      existing.has(url) && !(this.crossOrigin !== null && closed.has(url)) ? "load" : "error",
    ));
    const pending = stalled.get(url);
    if (pending) pending.push(settle);
    else if (held) held.push(settle);
    else queueMicrotask(settle);
  });
});

afterEach(() => vi.restoreAllMocks());

function makeLayer(options: FallbackTileLayerOptions = {}): FallbackTileLayer {
  return new FallbackTileLayer(TOPO, { minNativeZoom: 0, maxNativeZoom: 6, standIns: [{ url: RELIEF }], ...options });
}

function load(layer: FallbackTileLayer, z: number, x: number, y: number) {
  const coords = Object.assign(L.point(x, y), { z }) as L.Coords;
  return new Promise<{ tile: HTMLElement; error?: Error }>((resolve) => {
    layer.createTile(coords, (error, tile) => resolve({ error, tile: tile! }));
  });
}

function patches(tile: HTMLElement) {
  return [...tile.querySelectorAll("img")].map((img) => ({
    url: img.getAttribute("src"),
    left: img.style.left,
    top: img.style.top,
    width: img.style.width,
    height: img.style.height,
  }));
}

/** What a tile is painted with, bottom first: plain images and drawn canvases. */
function layers(tile: HTMLElement) {
  return [...tile.children].map((el) => {
    const { left, top, width, height } = (el as HTMLElement).style;
    return {
      paint: el instanceof HTMLCanvasElement ? el.dataset.drawn : el.getAttribute("src"),
      box: [left, top, width, height].map(parseFloat),
    };
  });
}

const WHOLE = [0, 0, 256, 256];

describe("FallbackTileLayer", () => {
  it("requests nothing else when the tile exists", async () => {
    existing.add("/t/3/2/5.png");
    const { tile, error } = await load(makeLayer(), 3, 2, 5);
    expect(error).toBeUndefined();
    expect(requested).toEqual(["/t/3/2/5.png"]);
    expect(patches(tile)).toEqual([
      { url: "/t/3/2/5.png", left: "0px", top: "0px", width: "256px", height: "256px" },
    ]);
  });

  it("draws the matching part of a coarser tile", async () => {
    existing.add("/t/1/0/1.png");
    const { tile, error } = await load(makeLayer(), 3, 2, 5);
    expect(error).toBeUndefined();
    expect(layers(tile)).toEqual([{ paint: "256x256 100", box: WHOLE }]);
  });

  it("draws at twice the size on dense screens", async () => {
    vi.stubGlobal("devicePixelRatio", 1.5);
    existing.add("/t/1/0/1.png");
    const { tile } = await load(makeLayer(), 3, 2, 5);
    vi.unstubAllGlobals();
    expect(layers(tile)).toEqual([{ paint: "512x512 100", box: WHOLE }]);
  });

  it("scales the image itself when its pixels cannot be read", async () => {
    existing.add("/t/1/0/1.png");
    readable = false;
    const scaled = [{ url: "/t/1/0/1.png", left: "-512px", top: "-256px", width: "1024px", height: "1024px" }];
    expect(patches((await load(makeLayer(), 3, 2, 5)).tile)).toEqual(scaled);
    readable = true;
    closed.add("/t/1/0/1.png");
    expect(patches((await load(makeLayer(), 3, 2, 5)).tile)).toEqual(scaled);
  });

  it.each(["context", "createImageData", "putImageData"] as const)(
    "completes a missing tile with a plain image when output canvas %s fails", async (failure) => {
      existing.add("/t/1/0/1.png");
      outputFailure = failure;
      const { tile, error } = await load(makeLayer(), 3, 2, 5);
      expect(error).toBeUndefined();
      expect(copied.length).toBeGreaterThan(0);
      expect(patches(tile)).toEqual([
        { url: "/t/1/0/1.png", left: "-512px", top: "-256px", width: "1024px", height: "1024px" },
      ]);
    },
  );

  it.each([
    { name: "blue water", rgba: [143, 204, 250, 255] },
    { name: "transparent padding", rgba: [0, 0, 0, 0] },
    { name: "partially transparent ground", rgba: [255, 255, 255, 128] },
  ])("preserves $name in a missing tile two zooms out", async ({ rgba }) => {
    existing.add("/t/1/0/0.png");
    const forest = [204, 230, 153, 255];
    readPixels = (width, height) => {
      const data = new Uint8ClampedArray(width * height * 4);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          data.set(x < MARGIN + 4 ? rgba : forest, (y * width + x) * 4);
        }
      }
      return data;
    };
    const layer = makeLayer({ reader: topoReader("light", "light"), maxNativeZoom: 3, standIns: [] });
    const { tile, error } = await load(layer, 3, 0, 0);
    expect(error).toBeUndefined();
    expect(tile.querySelectorAll("canvas")).toHaveLength(1);
    const image = lastDrawn!;
    expect([image.width, image.height]).toEqual([256, 256]);
    const pixel = (x: number, y: number) => [...image.data.subarray((y * image.width + x) * 4, (y * image.width + x) * 4 + 4)];
    expect(pixel(32, 128)).toEqual(rgba);
    expect(pixel(224, 128)).toEqual(forest);
  });

  it("keeps an enlarged white coastline free of a dark fringe over a gray background", async () => {
    existing.add("/t/1/0/0.png");
    readPixels = (width, height) => {
      const data = new Uint8ClampedArray(width * height * 4);
      for (let y = 0; y < height; y++) {
        for (let x = MARGIN + 4; x < width; x++) data.fill(255, (y * width + x) * 4, (y * width + x + 1) * 4);
      }
      return data;
    };
    const layer = makeLayer({ reader: topoReader("light", "light"), maxNativeZoom: 3, standIns: [] });
    const { error } = await load(layer, 3, 0, 0);
    expect(error).toBeUndefined();
    const image = lastDrawn!;
    const edge = Array.from({ length: image.width }, (_, x) => {
      const i = (128 * image.width + x) * 4;
      const alpha = image.data[i + 3]! / 255;
      return { alpha, composite: image.data[i]! * alpha + 221 * (1 - alpha) };
    });
    expect(edge.some(({ alpha }) => alpha > 0 && alpha < 1)).toBe(true);
    expect(Math.min(...edge.map(({ composite }) => composite))).toBeGreaterThanOrEqual(221);
    expect(Math.max(...edge.map(({ composite }) => composite))).toBe(255);
  });

  it("assembles finer tiles and puts a coarser one under the rest", async () => {
    existing = new Set(["/t/4/4/10.png", "/t/4/4/11.png", "/t/2/1/2.png"]);
    const { tile } = await load(makeLayer(), 3, 2, 5);
    expect(layers(tile)).toEqual([
      { paint: "256x256 100", box: WHOLE },
      { paint: "/t/4/4/11.png", box: [0, 128, 128, 128] },
      { paint: "/t/4/4/10.png", box: [0, 0, 128, 128] },
    ]);
    expect(requested.some((url) => url.startsWith("/r/"))).toBe(false);
  });

  it("only asks for the finer tiles that are still needed", async () => {
    existing = new Set(["/t/4/4/10.png", "/t/4/4/11.png", "/t/4/5/10.png", "/t/5/11/23.png"]);
    await load(makeLayer({ standIns: [] }), 3, 2, 5);
    expect([...new Set(requested.filter((url) => url.startsWith("/t/5/")))].sort()).toEqual([
      "/t/5/10/22.png", "/t/5/10/23.png", "/t/5/11/22.png", "/t/5/11/23.png",
    ]);
  });

  it("prefers any zoom of its own style over another style", async () => {
    existing = new Set(["/t/0/0/0.png", "/r/3/2/5.png"]);
    const { tile } = await load(makeLayer(), 3, 2, 5);
    expect(layers(tile)).toEqual([{ paint: "256x256 100", box: WHOLE }]);
    expect(requested.some((url) => url.startsWith("/r/"))).toBe(false);
  });

  it("uses another style when its own has nothing for that ground", async () => {
    existing.add("/r/3/2/5.png");
    const { tile, error } = await load(makeLayer(), 3, 2, 5);
    expect(error).toBeUndefined();
    expect(patches(tile).map((p) => p.url)).toEqual(["/r/3/2/5.png"]);
  });

  it("enlarges an unconverted stand-in in its own palette", async () => {
    existing.add("/r/2/1/2.png");
    const reader = vi.fn((tile: Pixels) => readTile({ ...tile, data: tile.data.map((v) => v * 2) }));
    const { tile, error } = await load(makeLayer({ reader }), 3, 2, 5);
    expect(error).toBeUndefined();
    expect(layers(tile)).toEqual([{ paint: "256x256 100", box: WHOLE }]);
    expect(reader).not.toHaveBeenCalled();
  });

  describe("with a style converted to its colours", () => {
    const convert = vi.fn((tile: Pixels) => readTile({ ...tile, data: tile.data.map((v) => v * 2) }));
    const converting = { standIns: [{ url: RELIEF }, { url: DARK, convert }] };

    beforeEach(() => {
      convert.mockClear();
    });

    it("uses the nearest zoom of either, before any style that looks different", async () => {
      existing = new Set(["/t/0/0/0.png", "/d/2/1/2.png", "/r/3/2/5.png"]);
      const { tile } = await load(makeLayer(converting), 3, 2, 5);
      expect(layers(tile)).toEqual([{ paint: "256x256 200", box: WHOLE }]);
    });

    it("prefers its own tiles at the same distance and leaves their colours", async () => {
      existing = new Set(["/t/2/1/2.png", "/d/2/1/2.png"]);
      const { tile } = await load(makeLayer(converting), 3, 2, 5);
      expect(layers(tile)).toEqual([{ paint: "256x256 100", box: WHOLE }]);
      expect(convert).not.toHaveBeenCalled();
    });

    it("places converted finer tiles in their own part of the tile", async () => {
      existing = new Set(["/d/4/5/11.png"]);
      const { tile } = await load(makeLayer(converting), 3, 2, 5);
      expect(layers(tile)).toEqual([{ paint: "32x32 200", box: [128, 128, 128, 128] }]);
    });

    it("counts a less exact style as further away", async () => {
      existing = new Set(["/t/2/1/2.png", "/d/3/2/5.png"]);
      const painted = async (handicap: number) =>
        layers((await load(makeLayer({ standIns: [{ url: DARK, convert, handicap }] }), 3, 2, 5)).tile)[0]!.paint;
      expect(await painted(0.9)).toBe("32x32 200");
      expect(await painted(1.1)).toBe("256x256 100");
    });

    it("tells the reader how far a tile is from the closest zoom", async () => {
      existing = new Set(["/t/2/1/2.png"]);
      const part = vi.fn((_region: unknown, outSize: number) => ({ data: new Uint8ClampedArray(outSize ** 2 * 4), width: outSize, height: outSize }));
      const reader = () => ({ whole: vi.fn(), part });
      await load(makeLayer({ reader }), 3, 2, 5);
      const read = TILE + 2 * MARGIN;
      expect(part).toHaveBeenLastCalledWith({ x: MARGIN / read, y: (MARGIN + TILE / 2) / read, size: TILE / 2 / read }, 256, 16);
      existing = new Set(["/t/0/0/0.png"]);
      await load(new FallbackTileLayer(TOPO, { reader }), 1, 0, 0);
      expect(part).toHaveBeenLastCalledWith({ x: MARGIN / read, y: MARGIN / read, size: TILE / 2 / read }, 256, 1);
    });

    it("shows the style unconverted when its pixels cannot be read", async () => {
      existing = new Set(["/d/3/2/5.png"]);
      readable = false;
      const { tile, error } = await load(makeLayer(converting), 3, 2, 5);
      expect(error).toBeUndefined();
      expect(layers(tile)).toEqual([{ paint: "/d/3/2/5.png", box: WHOLE }]);
    });

    it("completes the tile with the unconverted style when its canvas cannot be drawn", async () => {
      existing.add("/d/3/2/5.png");
      outputFailure = "context";
      const { tile, error } = await load(makeLayer(converting), 3, 2, 5);
      expect(error).toBeUndefined();
      expect(convert).toHaveBeenCalledOnce();
      expect(layers(tile)).toEqual([{ paint: "/d/3/2/5.png", box: WHOLE }]);
    });

    it("converts a tile once for neighbouring gaps, and again after many others", async () => {
      const layer = makeLayer({ ...converting, minNativeZoom: 8, maxNativeZoom: 9 });
      const gap = (i: number) => load(layer, 9, 2 * i, 0);
      for (let i = 0; i <= 32; i++) existing.add(`/d/8/${i}/0.png`);
      await Promise.all([gap(0), load(layer, 9, 1, 0)]);
      expect(convert).toHaveBeenCalledTimes(1);
      for (let i = 1; i < 32; i++) await gap(i);
      await gap(0);
      expect(convert).toHaveBeenCalledTimes(32);
      // One more drops the tile used longest ago, which is no longer the first.
      await gap(32);
      await gap(0);
      expect(convert).toHaveBeenCalledTimes(33);
      await gap(1);
      expect(convert).toHaveBeenCalledTimes(34);
    });
  });

  it("stays within the published zooms and reports a tile nothing covers", async () => {
    const { tile, error } = await load(makeLayer({ minNativeZoom: 2, maxNativeZoom: 4 }), 3, 2, 5);
    expect(error?.message).toContain("3/2/5");
    expect(patches(tile)).toEqual([]);
    const zooms = new Set(requested.map((url) => url.split("/")[2]));
    expect([...zooms].sort()).toEqual(["2", "3", "4"]);
  });

  it("does not look for finer tiles when the native zoom is unknown", async () => {
    await load(new FallbackTileLayer(TOPO), 1, 0, 0);
    expect(requested.sort()).toEqual(["/t/0/0/0.png", "/t/1/0/0.png"]);
  });

  it("probes a coarse tile once for neighbouring gaps", async () => {
    const layer = makeLayer({ standIns: [], maxNativeZoom: 3 });
    await Promise.all([load(layer, 3, 2, 5), load(layer, 3, 3, 5)]);
    expect(requested.filter((url) => url === "/t/2/1/2.png")).toHaveLength(1);
  });

  it("reads an enlarged tile with the edges of its neighbours, or its own where one is missing", async () => {
    existing = new Set(["/t/1/0/1.png", "/t/1/1/1.png", "/t/1/0/0.png"]);
    await load(makeLayer({ standIns: [], maxNativeZoom: 2 }), 2, 1, 2);
    const far = MARGIN + TILE;
    expect(copied).toEqual([
      ["/t/1/0/1.png", MARGIN, MARGIN],
      ["/t/1/0/1.png", 0, 0, 1, 1, 0, 0, MARGIN, MARGIN],
      ["/t/1/0/0.png", 0, TILE - MARGIN, TILE, MARGIN, MARGIN, 0, TILE, MARGIN],
      ["/t/1/0/1.png", TILE - 1, 0, 1, 1, far, 0, MARGIN, MARGIN],
      ["/t/1/0/1.png", 0, 0, 1, TILE, 0, MARGIN, MARGIN, TILE],
      ["/t/1/1/1.png", 0, 0, MARGIN, TILE, far, MARGIN, MARGIN, TILE],
      ["/t/1/0/1.png", 0, TILE - 1, 1, 1, 0, far, MARGIN, MARGIN],
      ["/t/1/0/1.png", 0, TILE - 1, TILE, 1, MARGIN, far, TILE, MARGIN],
      ["/t/1/0/1.png", TILE - 1, TILE - 1, 1, 1, far, far, MARGIN, MARGIN],
    ]);
    // Nothing is asked for beyond the edge of the world.
    expect(requested.filter((url) => /\/-|\/1\/2|\/2\.png/.test(url) && url !== "/t/2/1/2.png")).toEqual([]);
  });

  it("finishes neighbouring gaps when an optional edge request stalls", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const source = "/t/1/0/0.png";
      const slow = "/t/1/1/0.png";
      const ready = "/t/1/0/1.png";
      existing = new Set([source, ready]);
      const late: Array<() => void> = [];
      stalled.set(slow, late);
      const layer = makeLayer({ standIns: [], maxNativeZoom: 2 });
      const requests = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([x, y]) => {
        const done = vi.fn();
        const coords = Object.assign(L.point(x!, y!), { z: 2 }) as L.Coords;
        return { done, tile: layer.createTile(coords, done) };
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(late).toHaveLength(1);
      expect(requests.every(({ done }) => done.mock.calls.length === 0)).toBe(true);
      expect(vi.getTimerCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(200);
      for (const { done, tile } of requests) {
        expect(done).toHaveBeenCalledOnce();
        expect(done).toHaveBeenCalledWith(undefined, tile);
        expect(tile.querySelectorAll("canvas")).toHaveLength(1);
      }
      const far = MARGIN + TILE;
      expect(copied).toContainEqual([source, TILE - 1, 0, 1, TILE, far, MARGIN, MARGIN, TILE]);
      expect(copied).toContainEqual([ready, 0, 0, TILE, MARGIN, MARGIN, far, TILE, MARGIN]);
      expect(vi.getTimerCount()).toBe(0);

      // The late response cannot complete the old gaps again, and the optional
      // timeout must not make the tile unavailable when it is needed itself.
      existing.add(slow);
      stalled.delete(slow);
      late.forEach((settle) => settle());
      const done = vi.fn();
      const coords = Object.assign(L.point(2, 0), { z: 2 }) as L.Coords;
      const tile = layer.createTile(coords, done);
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toHaveBeenCalledWith(undefined, tile);
      expect(copied).toContainEqual([slow, MARGIN, MARGIN]);
      expect(requests.every(({ done }) => done.mock.calls.length === 1)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("abandons a tile that leaves the view", async () => {
    held = [];
    const settleAll = async () => {
      for (const settle of held!.splice(0)) settle();
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const layer = makeLayer();
    const done = vi.fn();
    const coords = Object.assign(L.point(2, 5), { z: 3 }) as L.Coords;

    const loading = layer.createTile(coords, done);
    layer.fire("tileunload", { tile: loading });
    expect(loading.querySelector("img")!.getAttribute("src")).toBe(L.Util.emptyImageUrl);
    existing.add("/t/3/2/5.png");
    await settleAll();

    existing.clear();
    const filling = layer.createTile(coords, done);
    await settleAll();
    const before = requested.length;
    layer.fire("tileunload", { tile: filling });
    await settleAll();
    expect(requested).toHaveLength(before);
    expect(done).not.toHaveBeenCalled();
  });
});

describe("legacy world styles", () => {
  let container: HTMLDivElement;
  let renderer: LeafletRenderer;

  afterEach(() => {
    renderer.dispose();
    container.remove();
  });

  function mount(world: Record<string, unknown>): FallbackTileLayer[] {
    container = document.createElement("div");
    Object.defineProperty(container, "clientWidth", { value: 512 });
    Object.defineProperty(container, "clientHeight", { value: 512 });
    document.body.appendChild(container);
    renderer = new LeafletRenderer();
    renderer.init(container, {
      worldName: "w", worldSize: 16384, imageSize: 16384, maxZoom: 6, minZoom: 0, tileBaseUrl: "/m", ...world,
    } as any);
    const active = (): FallbackTileLayer => {
      let found: FallbackTileLayer | undefined;
      (renderer as any).map.eachLayer((layer: L.Layer) => {
        if (layer instanceof FallbackTileLayer) found = layer;
      });
      return found!;
    };
    return [0, 1, 2, 3].map((index) => {
      renderer.setMapStyle(index);
      return active();
    });
  }

  it("lets every published style stand in for the others, relief before dark", () => {
    const [topo, dark, relief, color] = mount({ hasTopoDark: true, hasTopoRelief: true, hasColorRelief: true });
    const names = (layer: FallbackTileLayer) =>
      [layer._url, ...layer.options.standIns!.map((s) => s.url)].map((url) => url.replace("/m/", "").replace("{z}/{x}/{y}.png", "") || "topo");
    expect(names(topo!)).toEqual(["topo", "topoRelief/", "colorRelief/", "topoDark/"]);
    expect(names(dark!)).toEqual(["topoDark/", "topoRelief/", "topo", "colorRelief/"]);
    expect(names(relief!)).toEqual(["topoRelief/", "topo", "colorRelief/", "topoDark/"]);
    expect(names(color!)).toEqual(["colorRelief/", "topoRelief/", "topo", "topoDark/"]);
  });

  it("labels each style button with the tiles it shows", () => {
    const layers = mount({ hasTopoDark: true, hasTopoRelief: true, hasColorRelief: true });
    const labels = renderer.mapStyles().map((style) => style.label);
    expect(labels).toEqual(["Topo", "Topo Dark", "Topo Relief", "Color Relief"]);
    expect(layers.map((layer) => layer.options.label)).toEqual([
      "Topographic", "Topographic Dark", "Topographic Relief", "Color Relief",
    ]);
  });

  it("converts between the topo styles, and only in the palette that allows it", () => {
    const converted = (layers: FallbackTileLayer[]) => layers.map((layer) =>
      layer.options.standIns!.filter((s) => s.convert).map((s) => s.url.replace("/m/", "").replace("{z}/{x}/{y}.png", "") || "topo"));
    const all = { hasTopoDark: true, hasTopoRelief: true, hasColorRelief: true };
    expect(converted(mount(all))).toEqual([
      ["topoRelief/", "topoDark/"], ["topoRelief/", "topo"], ["topo", "topoDark/"], [],
    ]);
    renderer.dispose();
    container.remove();
    expect(converted(mount({ ...all, worldNameOriginal: "Altis" })).flat()).toEqual([]);
  });

  it("falls back to plain topo tiles when map.json publishes no style", () => {
    const [topo] = mount({ hasTopo: false });
    expect(topo!._url).toBe("/m/{z}/{x}/{y}.png");
    expect(topo!.options.standIns).toEqual([]);
  });
});
