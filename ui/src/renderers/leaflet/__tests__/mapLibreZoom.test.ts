import { afterEach, describe, expect, it, vi } from "vitest";
import { LeafletRenderer } from "../leafletRenderer";
import {
  basemapSourcesFromMap,
  leafletMinZoomForBasemapSources,
  mapLibreLeafletZoomRange,
} from "../mapLibreZoom";

describe("mapLibreLeafletZoomRange", () => {
  it("keeps an Altis-sized pyramid inside MapLibre's camera and the vector floor", () => {
    expect(mapLibreLeafletZoomRange({ minZoom: 10, maxZoom: 18 })).toEqual({
      minZoom: 10,
      maxZoom: 22,
    });
  });

  it("will not zoom out through zooms the archive does not have", () => {
    expect(mapLibreLeafletZoomRange({ minZoom: 14, maxZoom: 17 })).toEqual({
      minZoom: 14,
      maxZoom: 21,
    });
  });

  it("starts at the vector overview when the raster pyramid begins at z8", () => {
    expect(mapLibreLeafletZoomRange({ minZoom: 8, maxZoom: 18 })).toEqual({
      minZoom: 9,
      maxZoom: 22,
    });
  });

  it("fills in a missing or non-positive zoom from the generated pyramid", () => {
    expect(mapLibreLeafletZoomRange({})).toEqual({ minZoom: 9, maxZoom: 12 });
    expect(mapLibreLeafletZoomRange({ minZoom: 0, maxZoom: Number.NaN })).toEqual({
      minZoom: 9,
      maxZoom: 12,
    });
  });

  it("does not let the native max sit below the widest allowed zoom", () => {
    expect(mapLibreLeafletZoomRange({ minZoom: 4, maxZoom: 6 })).toEqual({
      minZoom: 9,
      maxZoom: 10,
    });
  });

  it("stops one Leaflet step past MapLibre's own maximum", () => {
    expect(mapLibreLeafletZoomRange({ minZoom: 10, maxZoom: 22 }).maxZoom).toBe(23);
  });
});

describe("leafletMinZoomForBasemapSources", () => {
  it("waits for vector tiles when the relief raster starts earlier", () => {
    expect(
      leafletMinZoomForBasemapSources([
        { type: "raster", minzoom: 8, tileSize: 256 },
        { type: "vector", minzoom: 8, tileSize: 512 },
      ]),
    ).toBe(9);
  });

  it("uses a raster-only archive's own minimum", () => {
    expect(leafletMinZoomForBasemapSources([{ type: "raster", minzoom: 14 }])).toBe(14);
  });

  it("uses a vector-only style and assumes 512px tiles", () => {
    expect(leafletMinZoomForBasemapSources([{ type: "vector", minzoom: 8 }])).toBe(9);
  });

  it("ignores the heightmap and sources that do not constrain the ground", () => {
    expect(
      leafletMinZoomForBasemapSources([
        { type: "raster-dem", minzoom: 14, tileSize: 256 },
        { type: "raster", minzoom: 0 },
        { type: "raster", minzoom: Number.NaN, tileSize: 256 },
        { type: "background" },
        { type: "raster", minzoom: 10, tileSize: 0 },
      ]),
    ).toBe(0);
  });

  it("returns zero when nothing loaded has a minimum", () => {
    expect(leafletMinZoomForBasemapSources([])).toBe(0);
  });

  it("honors an explicit tile size when it changes the zoom offset", () => {
    expect(
      leafletMinZoomForBasemapSources([{ type: "raster", minzoom: 10, tileSize: 512 }]),
    ).toBe(11);
  });
});

describe("basemapSourcesFromMap", () => {
  it("prefers the loaded source over the style document", () => {
    const sources = basemapSourcesFromMap({
      getStyle: () => ({
        sources: {
          relief: { type: "raster", minzoom: 0, tileSize: 256 },
        },
      }),
      getSource: () => ({ type: "raster", minzoom: 12, tileSize: 256 }),
    });
    expect(sources).toEqual([{ type: "raster", minzoom: 12, tileSize: 256 }]);
  });

  it("falls back to the style document when the source is not loaded yet", () => {
    const sources = basemapSourcesFromMap({
      getStyle: () => ({
        sources: { features: { type: "vector", minzoom: 8 } },
      }),
      getSource: () => undefined,
    });
    expect(sources).toEqual([{ type: "vector", minzoom: 8, tileSize: undefined }]);
  });

  it("returns nothing when the style has not loaded", () => {
    expect(basemapSourcesFromMap({})).toEqual([]);
    expect(basemapSourcesFromMap({ getStyle: () => undefined })).toEqual([]);
    expect(basemapSourcesFromMap({ getStyle: () => ({}) })).toEqual([]);
  });
});

describe("LeafletRenderer MapLibre zoom", () => {
  let container: HTMLDivElement;
  let renderer: LeafletRenderer;

  afterEach(() => {
    renderer?.dispose();
    container?.remove();
    vi.unstubAllGlobals();
  });

  function mount(world: Record<string, unknown> = {}): LeafletRenderer {
    container = document.createElement("div");
    Object.defineProperty(container, "clientWidth", { value: 800, configurable: true });
    Object.defineProperty(container, "clientHeight", { value: 600, configurable: true });
    document.body.appendChild(container);
    renderer = new LeafletRenderer();
    renderer.init(container, {
      worldName: "altis",
      worldSize: 30720,
      maxZoom: 18,
      minZoom: 10,
      maplibre: true,
      tileBaseUrl: "",
      ...world,
    } as any);
    return renderer;
  }

  it("limits the camera to the world's tile pyramid and does not animate the GL zoom", () => {
    const map = (mount() as any).map;
    expect(map.getMinZoom()).toBe(10);
    expect(map.getMaxZoom()).toBe(22);
    expect(map.options.zoomAnimation).toBe(false);
  });

  it("raises the floor when the loaded archive starts above map.json", () => {
    const map = (mount({ minZoom: 8, maxZoom: 18 }) as any).map;
    expect(map.getMinZoom()).toBe(9);
    (renderer as any).raiseBasemapZoomFloor({
      getStyle: () => ({
        sources: {
          relief: { type: "raster" },
          features: { type: "vector" },
        },
      }),
      getSource: (id: string) =>
        id === "relief"
          ? { type: "raster", minzoom: 14, tileSize: 256 }
          : { type: "vector", minzoom: 8, tileSize: 512 },
    });
    expect(map.getMinZoom()).toBe(14);
    expect(map.getZoom()).toBeGreaterThanOrEqual(14);
  });

  it("leaves the floor alone when the archive does not ask for a higher one", () => {
    const map = (mount() as any).map;
    (renderer as any).raiseBasemapZoomFloor({
      getStyle: () => ({ sources: { relief: { type: "raster", minzoom: 8, tileSize: 256 } } }),
    });
    expect(map.getMinZoom()).toBe(10);
  });

  it("jumps the GL camera to the Leaflet zoom and clears a stuck canvas scale", () => {
    mount();
    const canvas = document.createElement("canvas");
    const jumpTo = vi.fn();
    const resize = vi.fn();
    (renderer as any).maplibreLayer = {
      getMaplibreMap: () => ({
        jumpTo,
        resize,
        getCanvas: () => canvas,
      }),
    };
    (renderer as any).resyncMapLibreBasemap();
    expect(resize).toHaveBeenCalledOnce();
    expect(jumpTo).toHaveBeenCalledWith({
      center: [expect.any(Number), expect.any(Number)],
      zoom: (renderer as any).map.getZoom() - 1,
    });
  });

  it("still jumps the camera when the canvas cannot be read", () => {
    mount();
    const jumpTo = vi.fn();
    (renderer as any).maplibreLayer = {
      getMaplibreMap: () => ({
        jumpTo,
        resize: () => {},
        getCanvas: () => {
          throw new Error("no canvas");
        },
      }),
    };
    expect(() => (renderer as any).resyncMapLibreBasemap()).not.toThrow();
    expect(jumpTo).toHaveBeenCalledOnce();
  });

  it("stops when the GL map cannot be resized", () => {
    mount();
    const jumpTo = vi.fn();
    (renderer as any).maplibreLayer = {
      getMaplibreMap: () => ({
        jumpTo,
        resize: () => {
          throw new Error("resize failed");
        },
      }),
    };
    (renderer as any).resyncMapLibreBasemap();
    expect(jumpTo).not.toHaveBeenCalled();
  });

  it("does nothing without a GL map", () => {
    mount();
    expect(() => (renderer as any).resyncMapLibreBasemap()).not.toThrow();
    (renderer as any).maplibreLayer = { getMaplibreMap: () => ({}) };
    expect(() => (renderer as any).resyncMapLibreBasemap()).not.toThrow();
  });

  it("coalesces resyncs onto the next frame and cancels them on dispose", () => {
    mount();
    const frames: FrameRequestCallback[] = [];
    const cancel = vi.fn();
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      frames.push(cb);
      return frames.length;
    });
    vi.stubGlobal("cancelAnimationFrame", cancel);
    (renderer as any).scheduleMapLibreResync();
    (renderer as any).scheduleMapLibreResync();
    expect(cancel).toHaveBeenCalledOnce();
    expect(frames).toHaveLength(2);
    const jumpTo = vi.fn();
    (renderer as any).maplibreLayer = {
      getMaplibreMap: () => ({ jumpTo, resize: () => {}, getCanvas: () => document.createElement("canvas") }),
    };
    frames[1]!(0);
    expect(jumpTo).toHaveBeenCalledOnce();
    (renderer as any).scheduleMapLibreResync();
    renderer.dispose();
    expect(cancel).toHaveBeenCalled();
    renderer = undefined as unknown as LeafletRenderer;
  });
});
