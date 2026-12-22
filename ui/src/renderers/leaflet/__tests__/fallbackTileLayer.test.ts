import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import L from "leaflet";
import { DARK_TO_LIGHT_TOPO, FallbackTileLayer, type FallbackTileLayerOptions } from "../fallbackTileLayer";
import { LeafletRenderer } from "../leafletRenderer";

const TOPO = "/t/{z}/{x}/{y}.png";
const RELIEF = "/r/{z}/{x}/{y}.png";
const DARK = "/d/{z}/{x}/{y}.png";

/** URLs that load; every other image fails, as a missing tile does. */
let existing: Set<string>;
let requested: string[];
/** When set, images stay pending until released. */
let held: Array<() => void> | null;

beforeEach(() => {
  existing = new Set();
  requested = [];
  held = null;
  vi.spyOn(HTMLImageElement.prototype, "src", "set").mockImplementation(function (this: HTMLImageElement, url: string) {
    this.setAttribute("src", url);
    if (url === L.Util.emptyImageUrl) return;
    requested.push(url);
    const settle = () => this.dispatchEvent(new Event(existing.has(url) ? "load" : "error"));
    if (held) held.push(settle);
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

  it("crops and scales up the matching part of a coarser tile", async () => {
    existing.add("/t/1/0/1.png");
    const { tile, error } = await load(makeLayer(), 3, 2, 5);
    expect(error).toBeUndefined();
    expect(patches(tile)).toEqual([
      { url: "/t/1/0/1.png", left: "-512px", top: "-256px", width: "1024px", height: "1024px" },
    ]);
  });

  it("assembles finer tiles and puts a coarser one under the rest", async () => {
    existing = new Set(["/t/4/4/10.png", "/t/4/4/11.png", "/t/2/1/2.png"]);
    const { tile } = await load(makeLayer(), 3, 2, 5);
    expect(patches(tile)).toEqual([
      { url: "/t/2/1/2.png", left: "0px", top: "-256px", width: "512px", height: "512px" },
      { url: "/t/4/4/11.png", left: "0px", top: "128px", width: "128px", height: "128px" },
      { url: "/t/4/4/10.png", left: "0px", top: "0px", width: "128px", height: "128px" },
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
    expect(patches(tile).map((p) => p.url)).toEqual(["/t/0/0/0.png"]);
  });

  it("uses another style when its own has nothing for that ground", async () => {
    existing.add("/r/3/2/5.png");
    const { tile, error } = await load(makeLayer(), 3, 2, 5);
    expect(error).toBeUndefined();
    expect(patches(tile).map((p) => p.url)).toEqual(["/r/3/2/5.png"]);
  });

  describe("with a style converted to its colours", () => {
    const recolored = { standIns: [{ url: RELIEF }, { url: DARK, colorMatrix: "1 0 0 0 0" }] };

    function boxes(tile: HTMLElement) {
      return [...tile.children].map((el) => {
        const { left, top, width, height, filter, overflow } = (el as HTMLElement).style;
        const img = el.querySelector("img");
        return {
          left, top, width, height, overflow, filtered: filter !== "",
          img: img && [img.getAttribute("src"), img.style.left, img.style.top, img.style.width],
        };
      });
    }

    it("uses the nearest zoom of either, before any style that looks different", async () => {
      existing = new Set(["/t/0/0/0.png", "/d/2/1/2.png", "/r/3/2/5.png"]);
      const { tile } = await load(makeLayer(recolored), 3, 2, 5);
      expect(boxes(tile)).toEqual([{
        left: "0px", top: "0px", width: "256px", height: "256px", overflow: "hidden", filtered: true,
        img: ["/d/2/1/2.png", "0px", "-256px", "512px"],
      }]);
    });

    it("prefers its own tiles at the same distance and leaves them unfiltered", async () => {
      existing = new Set(["/t/2/1/2.png", "/d/2/1/2.png"]);
      const { tile } = await load(makeLayer(recolored), 3, 2, 5);
      expect(patches(tile).map((p) => p.url)).toEqual(["/t/2/1/2.png"]);
      expect(tile.querySelector("div")).toBeNull();
    });

    it("places converted finer tiles in their own part of the tile", async () => {
      existing = new Set(["/d/4/5/11.png"]);
      const { tile } = await load(makeLayer(recolored), 3, 2, 5);
      expect(boxes(tile)).toEqual([{
        left: "128px", top: "128px", width: "128px", height: "128px", overflow: "hidden", filtered: true,
        img: ["/d/4/5/11.png", "0px", "0px", "128px"],
      }]);
    });

    it("keeps its colour filter in the page only while it is shown", async () => {
      const container = document.createElement("div");
      const map = L.map(container, { center: [0, 0], zoom: 1 });
      const layer = makeLayer(recolored).addTo(map);
      const filter = container.querySelector("filter")!;
      expect(filter.getAttribute("color-interpolation-filters")).toBe("sRGB");
      expect(filter.querySelector("feColorMatrix")!.getAttribute("values")).toBe("1 0 0 0 0");

      existing.add("/d/3/2/5.png");
      const { tile } = await load(layer, 3, 2, 5);
      expect((tile.firstElementChild as HTMLElement).style.filter).toContain(`#${filter.id}`);

      layer.remove();
      expect(container.querySelector("filter")).toBeNull();
      makeLayer().addTo(map);
      expect(container.querySelector("filter")).toBeNull();
      map.remove();
    });

    it("converts the published dark colours to the light ones", () => {
      const m = DARK_TO_LIGHT_TOPO.split(" ").map(Number);
      const convert = (rgb: number[]) => [0, 1, 2].map((row) => {
        const value = rgb.reduce((sum, c, i) => sum + c * m[row * 5 + i]!, m[row * 5 + 4]! * 255);
        return Math.round(Math.min(255, Math.max(0, value)));
      });
      expect(m).toHaveLength(20);
      expect(convert([15, 15, 15])).toEqual([255, 255, 255]);
      expect(convert([104, 140, 53])).toEqual([204, 230, 153]);
      expect(convert([77, 77, 77])).toEqual([128, 128, 128]);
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

  it("recolours dark tiles only for light topo, and only in the palette that allows it", () => {
    const converted = (layers: FallbackTileLayer[]) =>
      layers.map((layer) => layer.options.standIns!.filter((s) => s.colorMatrix).map((s) => s.url));
    expect(converted(mount({ hasTopoDark: true, hasTopoRelief: true, hasColorRelief: true }))).toEqual([
      ["/m/topoDark/{z}/{x}/{y}.png"], [], [], [],
    ]);
    renderer.dispose();
    container.remove();
    expect(converted(mount({ hasTopoDark: true, worldNameOriginal: "Altis" })).flat()).toEqual([]);
  });

  it("falls back to plain topo tiles when map.json publishes no style", () => {
    const [topo] = mount({ hasTopo: false });
    expect(topo!._url).toBe("/m/{z}/{x}/{y}.png");
    expect(topo!.options.standIns).toEqual([]);
  });
});
