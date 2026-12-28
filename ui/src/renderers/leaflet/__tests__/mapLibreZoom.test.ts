import { afterEach, describe, expect, it, vi } from "vitest";
import L from "leaflet";
import { METERS_PER_DEGREE } from "../../../utils/coordinates";
import { ApiClient } from "../../../data/apiClient";
import { LeafletRenderer } from "../leafletRenderer";
import {
  leafletMinZoomForBasemapSources,
  leafletMinZoomForVisibleGround,
  mapLibreLeafletZoomRange,
  visibleGroundSourceIDs,
  zoomRangeForArchiveFloor,
} from "../mapLibreZoom";

vi.mock("@maplibre/maplibre-gl-leaflet", () => ({}));
vi.mock("../maplibreLoader", () => ({
  loadMaplibre: vi.fn(async () => ({
    addProtocol: vi.fn(),
    getWorkerUrl: () => "",
    setWorkerUrl: () => {},
    Map: class {},
  })),
}));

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
    expect(mapLibreLeafletZoomRange({})).toEqual({ minZoom: 9, maxZoom: 23 });
    expect(mapLibreLeafletZoomRange({ minZoom: 0, maxZoom: Number.NaN })).toEqual({
      minZoom: 9,
      maxZoom: 23,
    });
  });

  it("does not take a maximum below the overview for the archive's own", () => {
    expect(mapLibreLeafletZoomRange({ minZoom: 8, maxZoom: 6 })).toEqual({
      minZoom: 9,
      maxZoom: 23,
    });
    expect(mapLibreLeafletZoomRange({ minZoom: 8, maxZoom: 8 })).toEqual({
      minZoom: 9,
      maxZoom: 12,
    });
  });

  it("stops one Leaflet step past MapLibre's own maximum", () => {
    expect(mapLibreLeafletZoomRange({ minZoom: 10, maxZoom: 22 }).maxZoom).toBe(23);
  });
});

describe("zoomRangeForArchiveFloor", () => {
  it("keeps the configured limits when the archive does not start higher", () => {
    const configured = { minZoom: 9, maxZoom: 12 };
    expect(zoomRangeForArchiveFloor(configured, 0)).toEqual(configured);
    expect(zoomRangeForArchiveFloor(configured, 9)).toEqual(configured);
  });

  it("moves the maximum up when the floor reaches or passes it", () => {
    expect(zoomRangeForArchiveFloor({ minZoom: 9, maxZoom: 12 }, 12)).toEqual({
      minZoom: 12,
      maxZoom: 16,
    });
    expect(zoomRangeForArchiveFloor({ minZoom: 9, maxZoom: 12 }, 14)).toEqual({
      minZoom: 14,
      maxZoom: 18,
    });
  });

  it("does not lower a configured maximum that already leaves room", () => {
    expect(zoomRangeForArchiveFloor({ minZoom: 9, maxZoom: 22 }, 14)).toEqual({
      minZoom: 14,
      maxZoom: 22,
    });
  });

  it("stays within MapLibre's camera limit", () => {
    expect(zoomRangeForArchiveFloor({ minZoom: 9, maxZoom: 12 }, 21)).toEqual({
      minZoom: 21,
      maxZoom: 23,
    });
    expect(zoomRangeForArchiveFloor({ minZoom: 9, maxZoom: 12 }, 25)).toEqual({
      minZoom: 23,
      maxZoom: 23,
    });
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

describe("visible ground zoom floor", () => {
  const colorRelief = {
    layers: [
      { id: "color-relief", type: "raster", source: "color-relief" },
      { id: "satellite", type: "raster", source: "satellite", layout: { visibility: "none" } },
      { id: "land", type: "fill", source: "features" },
      { id: "roads", type: "line", source: "features" },
    ],
    sources: {
      "color-relief": { type: "raster", tileSize: 256 },
      satellite: { type: "raster", tileSize: 256 },
      features: { type: "vector" },
    },
  };

  it("ignores hidden layers, lines, and duplicate sources", () => {
    expect(visibleGroundSourceIDs(colorRelief.layers)).toEqual(["color-relief", "features"]);
    expect(visibleGroundSourceIDs(undefined)).toEqual([]);
    expect(
      visibleGroundSourceIDs([
        { type: "fill" },
        { type: "raster", source: "relief" },
        { type: "fill", source: "relief" },
      ]),
    ).toEqual(["relief"]);
  });

  it("does not use a hidden satellite header that arrives before relief", () => {
    const floor = leafletMinZoomForVisibleGround({
      getStyle: () => colorRelief,
      getSource: (id) =>
        id === "satellite" ? { type: "raster", minzoom: 17, tileSize: 256 } : undefined,
    });
    expect(floor).toBe(0);
  });

  it("uses the visible relief once it has loaded, not the hidden satellite", () => {
    const floor = leafletMinZoomForVisibleGround({
      getStyle: () => colorRelief,
      getSource: (id) => {
        if (id === "satellite") return { type: "raster", minzoom: 17, tileSize: 256 };
        if (id === "color-relief") return { type: "raster", minzoom: 13, tileSize: 256 };
        if (id === "features") return { type: "vector", minzoom: 8, tileSize: 512 };
        return undefined;
      },
    });
    expect(floor).toBe(13);
  });

  it("falls back to vector land when the style has no raster", () => {
    const floor = leafletMinZoomForVisibleGround({
      getStyle: () => ({
        layers: [{ id: "land", type: "fill", source: "features" }],
        sources: { features: { type: "vector", minzoom: 8 } },
      }),
    });
    expect(floor).toBe(9);
  });

  it("returns zero without a style", () => {
    expect(leafletMinZoomForVisibleGround({})).toBe(0);
    expect(leafletMinZoomForVisibleGround({ getStyle: () => undefined })).toBe(0);
  });
});

describe("LeafletRenderer MapLibre zoom", () => {
  let container: HTMLDivElement;
  let renderer: LeafletRenderer;

  afterEach(() => {
    renderer?.dispose();
    container?.remove();
    localStorage.removeItem("ocap-maplibre-style");
    delete (window as any)._pmtilesRegistered;
    delete (L as any).maplibreGL;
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

  it("falls back to Topo when a saved Satellite style is absent and keeps Topo on a failed switch", async () => {
    const topo = { version: 8, sources: {}, layers: [] };
    const setStyle = vi.fn();
    const makeLayer = vi.fn(() => ({
      addTo() { return this; },
      getMaplibreMap: () => ({ on: vi.fn(), setStyle, getStyle: () => topo, resize: vi.fn(), jumpTo: vi.fn() }),
    }));
    Object.assign(L, { maplibreGL: makeLayer });
    Object.assign(window, { _pmtilesRegistered: true });
    localStorage.setItem("ocap-maplibre-style", "4");
    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("satellite.json")) return new Response("Not found", { status: 404 });
      if (init?.method === "HEAD") return new Response(null);
      return Response.json(topo);
    });
    vi.stubGlobal("fetch", mockFetch);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      mount({ tileBaseUrl: "http://tiles.test/maps/synthetic" });
      await vi.waitFor(() => expect(renderer.mapStyles()[0]?.available).toBe(true));
      expect(makeLayer).toHaveBeenCalledWith(expect.objectContaining({ style: topo }));
      expect(renderer.activeStyleIndex()).toBe(0);
      expect(renderer.mapStyles()[4]?.available).toBe(false);
      renderer.setMapStyle(4);
      await vi.waitFor(() => expect(warn).toHaveBeenCalled());
      expect(setStyle).not.toHaveBeenCalled();
      expect(renderer.activeStyleIndex()).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });

  it("limits the camera to the world's tile pyramid and does not animate the GL zoom", () => {
    const map = (mount() as any).map;
    expect(map.getMinZoom()).toBe(10);
    expect(map.getMaxZoom()).toBe(22);
    expect(map.options.zoomAnimation).toBe(false);
  });

  it("raises the floor when the loaded archive starts above map.json", () => {
    const map = (mount({ minZoom: 8, maxZoom: 18 }) as any).map;
    expect(map.getMinZoom()).toBe(9);
    (renderer as any).syncBasemapZoomRange({
      getStyle: () => ({
        layers: [{ id: "relief", type: "raster", source: "relief" }],
        sources: { relief: { type: "raster" } },
      }),
      getSource: () => ({ type: "raster", minzoom: 14, tileSize: 256 }),
    });
    expect(map.getMinZoom()).toBe(14);
    expect(map.getZoom()).toBeGreaterThanOrEqual(14);

    (renderer as any).syncBasemapZoomRange({
      getStyle: () => ({
        layers: [{ id: "land", type: "fill", source: "features" }],
        sources: { features: { type: "vector" } },
      }),
      getSource: () => ({ type: "vector", minzoom: 8, tileSize: 512 }),
    });
    expect(map.getMinZoom()).toBe(9);
  });

  it("still zooms in after the floor rises past the configured maximum", () => {
    const map = (mount({ minZoom: 8, maxZoom: 8 }) as any).map;
    expect(map.getMinZoom()).toBe(9);
    expect(map.getMaxZoom()).toBe(12);

    (renderer as any).syncBasemapZoomRange({
      getStyle: () => ({
        layers: [{ id: "relief", type: "raster", source: "relief" }],
        sources: { relief: { type: "raster" } },
      }),
      getSource: () => ({ type: "raster", minzoom: 14, tileSize: 256 }),
    });
    expect(map.getMinZoom()).toBe(14);
    expect(map.getMaxZoom()).toBe(18);
    expect(map.getZoom()).toBe(14);
    map.zoomIn(1, { animate: false });
    expect(map.getZoom()).toBe(15);
    map.setZoom(30, { animate: false });
    expect(map.getZoom()).toBe(18);

    // A style without that archive restores the limits from map.json.
    (renderer as any).syncBasemapZoomRange({
      getStyle: () => ({
        layers: [{ id: "land", type: "fill", source: "features" }],
        sources: { features: { type: "vector" } },
      }),
      getSource: () => ({ type: "vector", minzoom: 8, tileSize: 512 }),
    });
    expect(map.getMinZoom()).toBe(9);
    expect(map.getMaxZoom()).toBe(12);
    expect(map.getZoom()).toBe(12);
  });

  it("reaches Topo's native detail when map.json leaves out maxZoom", async () => {
    vi.stubGlobal("fetch", async () => new Response(
      JSON.stringify({ worldSize: 4000, minZoom: 8, maplibre: true }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    ));
    const world = await new ApiClient().getWorldConfig("partial");
    const map = (mount({ ...world, tileBaseUrl: "" }) as any).map;
    const deg = 4000 / METERS_PER_DEGREE;
    const fitted = map.getBoundsZoom(L.latLngBounds([0, 0], [deg, deg]));
    expect(fitted).toBeGreaterThan(12);
    expect(map.getZoom()).toBe(fitted);

    (renderer as any).syncBasemapZoomRange({
      getStyle: () => ({
        layers: [{ id: "land", type: "fill", source: "features" }],
        sources: { features: { type: "vector" } },
      }),
      getSource: () => ({ type: "vector", minzoom: 8, maxzoom: 17, tileSize: 512 }),
    });
    expect(map.getMinZoom()).toBe(9);
    map.setZoom(18, { animate: false });
    expect(map.getZoom()).toBe(18);
  });

  it("leaves the floor alone when the archive does not ask for a higher one", () => {
    const map = (mount() as any).map;
    (renderer as any).syncBasemapZoomRange({
      getStyle: () => ({
        layers: [{ id: "relief", type: "raster", source: "relief" }],
        sources: { relief: { type: "raster", minzoom: 8, tileSize: 256 } },
      }),
    });
    expect(map.getMinZoom()).toBe(10);
  });

  it("jumps the GL camera to the Leaflet zoom and clears a stuck canvas scale", () => {
    mount();
    const canvas = document.createElement("canvas");
    L.DomUtil.setTransform(canvas, L.point(40, -25), 2);
    expect(canvas.style.transform).toContain("scale(2)");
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
    expect(canvas.style.transform).toBe("translate3d(0px, 0px, 0px) scale(1)");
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

  it("keeps a hidden satellite from pinning the camera and lets Topo zoom back out", async () => {
    const handlers = new Map<string, Array<() => void>>();
    const sources: Record<string, { type: string; minzoom: number; tileSize: number }> = {};
    let style: {
      layers: Array<{ id: string; type: string; source: string; layout?: { visibility: string } }>;
      sources: Record<string, { type: string }>;
    } = {
      layers: [
        { id: "color-relief", type: "raster", source: "color-relief" },
        { id: "satellite", type: "raster", source: "satellite", layout: { visibility: "none" } },
        { id: "land", type: "fill", source: "features" },
      ],
      sources: {
        "color-relief": { type: "raster" },
        satellite: { type: "raster" },
        features: { type: "vector" },
      },
    };
    const gl = {
      on(event: string, fn: () => void) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      emit(event: string) {
        for (const fn of handlers.get(event) ?? []) fn();
      },
      getStyle: () => style,
      getSource: (id: string) => sources[id],
      jumpTo() {},
      resize() {},
      getCanvas: () => document.createElement("canvas"),
    };
    (L as any).maplibreGL = () => ({
      addTo() {
        return this;
      },
      getMaplibreMap: () => gl,
    });
    (window as any)._pmtilesRegistered = true;
    localStorage.setItem("ocap-maplibre-style", "2");
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.method === "HEAD") return new Response(null, { status: 200 });
      return new Response(JSON.stringify(style), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const worldSize = 4000;
    const map = (mount({
      worldSize,
      minZoom: 8,
      maxZoom: 18,
      tileBaseUrl: "http://tiles.test/maps/altis",
    }) as any).map;
    await vi.waitFor(() => {
      expect(handlers.get("sourcedata")?.length).toBeGreaterThan(0);
      expect(handlers.get("load")?.length).toBeGreaterThan(0);
      expect(handlers.get("styledata")?.length).toBeGreaterThan(0);
    });
    const fitted = map.getZoom();
    expect(fitted).toBeLessThan(17);
    expect(map.getMinZoom()).toBe(9);

    sources.satellite = { type: "raster", minzoom: 17, tileSize: 256 };
    gl.emit("sourcedata");
    expect(map.getMinZoom()).toBe(9);
    expect(map.getZoom()).toBe(fitted);

    sources["color-relief"] = { type: "raster", minzoom: 13, tileSize: 256 };
    sources.features = { type: "vector", minzoom: 8, tileSize: 512 };
    gl.emit("load");
    expect(map.getMinZoom()).toBe(13);
    expect(map.getZoom()).toBe(fitted);

    style = {
      layers: [{ id: "land", type: "fill", source: "features" }],
      sources: { features: { type: "vector" } },
    };
    gl.emit("styledata");
    expect(map.getMinZoom()).toBe(9);
    const deg = worldSize / METERS_PER_DEGREE;
    map.fitBounds(L.latLngBounds([0, 0], [deg, deg]), { animate: false });
    expect(map.getZoom()).toBe(fitted);
    expect(map.getZoom()).toBeLessThan(17);
  });
});
