import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import L from "leaflet";
import type { CustomRenderMethodInput } from "maplibre-gl";
import type { Map3DOptions } from "../../renderer.types";
import { METERS_PER_DEGREE } from "../../../utils/coordinates";
import { Map3DController, type Entity3DSnapshot, type FireLine3DSnapshot, type Map3DControllerCallbacks } from "../map3dController";
import type { CanvasIconCache } from "../canvasIcons";
import { loadMaplibre } from "../maplibreLoader";

vi.mock("../maplibreLoader", () => ({ loadMaplibre: vi.fn() }));

class FakeMap {
  handlers = new Map<string, (event?: unknown) => void>();
  layers = new Map<string, Record<string, unknown>>();
  bearing = 0;
  getBearing = () => this.bearing;
  getPitch = () => 55;
  getStyle = () => ({ layers: [] });
  getSource = (id: string) => id === "heightmap" ? {} : undefined;
  getLayer = (id: string) => this.layers.get(id);
  addLayer = (layer: Record<string, unknown>) => this.layers.set(String(layer.id), layer);
  addSource = vi.fn();
  setTerrain = vi.fn();
  setSky = vi.fn();
  queryTerrainElevation = vi.fn<() => number | null>(() => 200);
  setStyle = vi.fn(() => this.layers.clear());
  project = ([lng]: [number, number]) => ({ x: 100 + lng * METERS_PER_DEGREE, y: 120 });
  remove = vi.fn();
  on = (name: string, handler: (event?: unknown) => void) => this.handlers.set(name, handler);
  emit = (name: string, event?: unknown) => this.handlers.get(name)?.(event);
}

const unit: Entity3DSnapshot = {
  id: 1, x: 0, y: 0, z: 200, direction: 0, iconType: "man", iconVariant: "WEST",
  iconSize: [20, 20], opacity: 1, name: "Unit", side: "WEST", isPlayer: true,
  isInVehicle: false, alive: 1, hitActive: false,
};
const fireLine: FireLine3DSnapshot = {
  fromX: 0, fromY: 0, fromZ: 200, toX: 200, toY: 0, toZ: 500,
  color: "#ff0000", opacity: 1, weight: 2, animated: true, elapsedSec: 0,
  distanceMeters: 200, flightTimeSec: 1, speedMps: 200, airFriction: 0,
};

describe("3D map controller", () => {
  let parent: HTMLDivElement;
  let controller: Map3DController;
  let map: FakeMap;
  const draw = {
    translate: vi.fn(), rotate: vi.fn(), drawImage: vi.fn(), arc: vi.fn(), beginPath: vi.fn(), clearRect: vi.fn(), ellipse: vi.fn(), fill: vi.fn(),
    fillText: vi.fn(), lineTo: vi.fn(), moveTo: vi.fn(), restore: vi.fn(),
    save: vi.fn(), setLineDash: vi.fn(), setTransform: vi.fn(), stroke: vi.fn(), strokeText: vi.fn(),
  };
  const getOrLoad = vi.fn<() => HTMLImageElement | undefined>();
  let callbacks: Map3DControllerCallbacks;

  beforeEach(() => {
    parent = document.createElement("div");
    document.body.append(parent);
    map = new FakeMap();
    vi.mocked(loadMaplibre).mockResolvedValue({
      Map: function () { return map; },
      MercatorCoordinate: {
        fromLngLat: ([lng]: [number, number], altitude: number) => ({
          x: -0.75 + lng * METERS_PER_DEGREE / 400, y: -0.1, z: altitude / 1000,
        }),
      },
    } as unknown as Awaited<ReturnType<typeof loadMaplibre>>);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(draw as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, 800, 600));
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
    callbacks = {
      getEntities: () => [], getProjectiles: () => [], getFireLines: () => [], getBriefingMarkers: () => [],
      getNameDisplayMode: () => "all", getMarkerDisplayMode: () => "all",
      getProjectileLabelsVisible: () => true, getLayerVisibility: () => ({}),
      fetchStyle: vi.fn(async () => ({})), transformRequest: (url) => ({ url }),
      onInitFailure: vi.fn(), onBearingChange: vi.fn(), onDragStart: vi.fn(), onZoom: vi.fn(), onClick: vi.fn(), onContextMenu: vi.fn(),
    };
  });

  afterEach(() => {
    controller?.dispose();
    parent.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  async function mount(options: Partial<Map3DOptions> = {}, hasHeightmap = true) {
    controller = new Map3DController(
      parent, { worldName: "synthetic", worldSize: 4000, minZoom: 8, maxZoom: 18, hasHeightmap },
      { get: () => undefined, getOrLoad } as unknown as CanvasIconCache, "/styles/topo.json", [0, 0], 14,
      { terrain: true, terrainExaggeration: 1, sky: false, buildings: true, altitude: true, firelines: true, ...options },
      callbacks,
    );
    await vi.waitFor(() => expect(map.handlers.has("style.load")).toBe(true));
    map.emit("style.load");
  }

  function render() {
    const layer = map.layers.get("ocap-3d-projection");
    expect(layer).toMatchObject({ type: "custom", renderingMode: "3d" });
    const project = layer?.render as (gl: undefined, args: Pick<CustomRenderMethodInput, "defaultProjectionData">) => void;
    project(undefined, { defaultProjectionData: {
      mainMatrix: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 1, 1, 0, 0, 0, 0, 1]),
    } as CustomRenderMethodInput["defaultProjectionData"] });
    map.emit("render");
  }

  it("returns control to the renderer if the initial style fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(callbacks.fetchStyle).mockRejectedValueOnce(new Error("offline"));
    controller = new Map3DController(
      parent, { worldName: "synthetic", worldSize: 4000, minZoom: 8, maxZoom: 18 },
      {} as CanvasIconCache, "/styles/topo.json", [0, 0], 14,
      { terrain: true, terrainExaggeration: 1, sky: false, buildings: true, altitude: true, firelines: true },
      callbacks,
    );
    await vi.waitFor(() => expect(callbacks.onInitFailure).toHaveBeenCalledOnce());
    expect(error).toHaveBeenCalledOnce();
    expect(map.handlers.size).toBe(0);
  });

  it("batches briefing changes into a single source update per animation frame", async () => {
    const setData = vi.fn();
    const source = map.getSource;
    Object.assign(map, { getSource: (id: string) => id === "ocap-3d-briefing" ? { setData } : source(id) });
    await mount();
    setData.mockClear();
    controller.invalidateBriefing();
    controller.invalidateBriefing();
    expect(setData).not.toHaveBeenCalled();
    const tick = vi.mocked(requestAnimationFrame).mock.lastCall![0];
    tick(16);
    tick(32);
    expect(setData).toHaveBeenCalledExactlyOnceWith({ type: "FeatureCollection", features: [] });
  });

  it("draws the recorded marker icon at its size and heading when loaded", async () => {
    callbacks.getBriefingMarkers = () => [{
      id: 2, def: { type: "mil_arrow", color: "ff0000", side: "WEST", shape: "ICON", size: [2, 1] },
      state: { position: [0, 0], alpha: 1, direction: 90 },
    }];
    await mount();
    expect(getOrLoad).toHaveBeenCalledWith(expect.stringContaining("images/markers/mil_arrow/ff0000.png"), [70, 35]);
    const image = new Image();
    getOrLoad.mockReturnValueOnce(image);
    render();
    expect(draw.rotate).toHaveBeenCalledWith(Math.PI / 2);
    expect(draw.drawImage).toHaveBeenCalledWith(image, -35, -17.5, 70, 35);
  });

  it("uses the public custom layer matrix to give elevated units separate screen positions", async () => {
    callbacks.getEntities = () => [unit, { ...unit, id: 2, z: 500, name: "Air" }];
    await mount();
    draw.fillText.mockClear();
    render();
    expect(draw.fillText).toHaveBeenCalledWith("Unit", 115, 124);
    expect(draw.fillText).toHaveBeenCalledWith("Air [300m]", 115, 184);
    expect(draw.moveTo).toHaveBeenCalledWith(100, 180);
    expect(draw.lineTo).toHaveBeenCalledWith(100, 120);
  });

  it.each([
    { terrain: false, hasHeightmap: true, height: 200 },
    { terrain: true, hasHeightmap: false, height: 200 },
    { terrain: true, hasHeightmap: true, height: null },
  ])("keeps units on the ground when ground elevation is unavailable ($terrain, $hasHeightmap, $height)", async ({ terrain, hasHeightmap, height }) => {
    callbacks.getEntities = () => [unit];
    map.queryTerrainElevation.mockReturnValue(height);
    await mount({ terrain }, hasHeightmap);
    expect(draw.fillText).toHaveBeenCalledWith("Unit", 115, 124);
    expect(draw.moveTo).not.toHaveBeenCalled();
  });

  it("contains clicks, double-clicks and wheel interaction within 3D", async () => {
    const leaflet = L.map(parent).setView([0, 0], 2);
    const hiddenClick = vi.fn();
    const hiddenWheel = vi.fn();
    leaflet.on("click dblclick", hiddenClick);
    parent.addEventListener("wheel", hiddenWheel);
    try {
      await mount();
      const canvas = parent.querySelector(".ocap-3d-wrapper canvas")!;
      const originalEvent = new MouseEvent("click", { bubbles: true, detail: 1 });
      canvas.dispatchEvent(originalEvent);
      map.emit("click", { lngLat: { lng: 0, lat: 0 }, originalEvent });
      canvas.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      canvas.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
      expect(callbacks.onClick).toHaveBeenCalledExactlyOnceWith([0, 0]);
      expect(hiddenClick).not.toHaveBeenCalled();
      expect(hiddenWheel).not.toHaveBeenCalled();
    } finally {
      leaflet.remove();
    }
  });

  it("waits for the MapLibre contextmenu and suppresses a drag after a press-time DOM contextmenu", async () => {
    await mount();
    const canvas = parent.querySelector(".ocap-3d-wrapper canvas")!;
    const press = () => canvas.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 2, clientX: 10, clientY: 20 }));
    const popup = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 10, clientY: 20 });
    const mapEvent = { lngLat: { lng: 0, lat: 0 }, originalEvent: popup };
    press();
    canvas.dispatchEvent(popup);
    expect(callbacks.onContextMenu).not.toHaveBeenCalled();
    canvas.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 30, clientY: 20 }));
    map.emit("contextmenu", mapEvent);
    expect(callbacks.onContextMenu).not.toHaveBeenCalled();
    press();
    map.emit("contextmenu", mapEvent);
    expect(callbacks.onContextMenu).toHaveBeenCalledExactlyOnceWith([0, 0], 10, 20);
  });

  it("draws the full shot on a paused seek and the advancing tracer during playback", async () => {
    let shot = fireLine;
    callbacks.getFireLines = () => [shot];
    await mount();
    draw.lineTo.mockClear();
    render();
    const [fullX, fullY] = draw.lineTo.mock.lastCall!;
    expect(fullX).toBeCloseTo(300);
    expect(fullY).toBeCloseTo(180);
    shot = { ...fireLine, elapsedSec: 0.5, started: true };
    render();
    const [midX, midY] = draw.lineTo.mock.lastCall!;
    expect(midX).toBeCloseTo(200);
    expect(midY).toBeCloseTo(224.775);
  });

  it("patches styles for 3D heightmap, high-quality tiles, rock pruning, and building extrusions", async () => {
    vi.mocked(callbacks.fetchStyle).mockResolvedValueOnce({
      sources: {
        satellite: { type: "raster", url: "pmtiles://http://tiles.test/satellite.pmtiles?v=1", tileSize: 256 },
      },
      layers: [
        { id: "rock", type: "circle" },
        { id: "house-extrusion", type: "fill-extrusion", minzoom: 15, paint: { "fill-extrusion-height": ["get", "height"] } },
        { id: "poi-icon", type: "symbol", layout: { "icon-image": "poi" } },
      ],
    });
    const setLayerZoomRange = vi.fn();
    const setLayoutProperty = vi.fn();
    const getStyle = map.getStyle;
    const patchedStyles: Array<Record<string, any>> = [];
    vi.mocked(loadMaplibre).mockResolvedValueOnce({
      Map: function (opts: Record<string, any>) {
        patchedStyles.push(opts.style);
        Object.assign(map, { setLayerZoomRange, setLayoutProperty });
        return map;
      },
      MercatorCoordinate: { fromLngLat: () => ({ x: 0, y: 0, z: 0 }) },
    } as unknown as Awaited<ReturnType<typeof loadMaplibre>>);
    callbacks.getLayerVisibility = () => ({ mapIcons: false, buildings3D: false });
    controller = new Map3DController(
      parent,
      {
        worldName: "synthetic",
        worldSize: 4000,
        minZoom: 8,
        maxZoom: 18,
        hasHeightmap: true,
        tileBaseUrl: "/maps/synthetic",
        terrainQualities: ["low", "high"],
        terrainTileSizes: { high: { heightmap: 512, satellite: 512 } },
      },
      { get: () => undefined, getOrLoad } as unknown as CanvasIconCache,
      "/styles/topo-dark.json",
      [100, 200],
      14,
      { terrain: true, terrainExaggeration: 1.5, terrainQuality: "high", sky: true, buildings: false, altitude: true, firelines: true },
      callbacks,
    );
    await vi.waitFor(() => expect(map.handlers.has("style.load")).toBe(true));
    const patched = patchedStyles[0];
    expect(patched.sources.heightmap.url).toContain("/maps/synthetic/tiles/heightmap-high.pmtiles");
    expect(patched.sources.heightmap.tileSize).toBe(512);
    expect(patched.sources.satellite.url).toBe("pmtiles://http://tiles.test/satellite-high.pmtiles?v=1");
    expect(patched.sources.satellite.tileSize).toBe(512);
    expect(patched.layers.some((l: any) => l.id === "rock")).toBe(false);
    const house = patched.layers.find((l: any) => l.id === "house-extrusion");
    expect(house.minzoom).toBe(12);
    expect(house.paint["fill-extrusion-height"]).toEqual(["coalesce", ["to-number", ["get", "height"]], 0]);

    map.getStyle = () => ({ layers: patched.layers });
    map.emit("style.load");
    expect(map.setTerrain).toHaveBeenCalledWith({ source: "heightmap", exaggeration: 1.5 });
    expect(map.setSky).toHaveBeenCalledWith(expect.objectContaining({ "sky-color": "#0c131d" }));
    expect(setLayoutProperty).toHaveBeenCalledWith("house-extrusion", "visibility", "none");
    expect(setLayerZoomRange).toHaveBeenCalledWith("house-extrusion", 12, 24);
    expect(setLayoutProperty).toHaveBeenCalledWith("poi-icon", "visibility", "none");
    map.getStyle = getStyle;

    // Light sky + terrain off + sky off
    controller.setStyleUrl("/styles/topo.json");
    await vi.waitFor(() => expect(map.setStyle).toHaveBeenCalledOnce());
    controller.setOptions({ sky: true, terrain: false });
    map.emit("style.load");
    expect(map.setTerrain).toHaveBeenCalledWith(null);
    expect(map.setSky).toHaveBeenCalledWith(expect.objectContaining({ "sky-color": "#24436b" }));
    controller.setOptions({ sky: false });
    expect(map.setSky).toHaveBeenCalledWith(undefined);
    controller.syncLayerVisibility();
  });

  it("handles style switching errors, stale initial loads, quality switches, and resizing", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    let resolveFirst!: (val: Record<string, unknown>) => void;
    let resizeCb: (() => void) | undefined;
    const resize = vi.fn();
    vi.stubGlobal("ResizeObserver", class {
      constructor(cb: () => void) { resizeCb = cb; }
      observe() {}
      disconnect() {}
    });
    vi.mocked(callbacks.fetchStyle)
      .mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }))
      .mockResolvedValueOnce({});
    controller = new Map3DController(
      parent, { worldName: "synthetic", worldSize: 4000, minZoom: 8, maxZoom: 18, hasHeightmap: true, tileBaseUrl: "http://tiles.test/map", terrainQualities: ["low", "high"] },
      { get: () => undefined, getOrLoad } as unknown as CanvasIconCache, "/styles/topo.json", [0, 0], 14,
      { terrain: true, terrainExaggeration: 1, terrainQuality: "low", sky: false, buildings: true, altitude: true, firelines: true },
      callbacks,
    );
    controller.setStyleUrl("/styles/satellite.json");
    resolveFirst({});
    await vi.waitFor(() => expect(map.handlers.has("style.load")).toBe(true));
    Object.assign(map, { resize });
    resizeCb?.();
    expect(resize).toHaveBeenCalledOnce();

    vi.mocked(callbacks.fetchStyle).mockRejectedValueOnce(new Error("switch failed"));
    controller.setStyleUrl("/styles/broken.json");
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith("[Map3DController] Failed to switch style:", expect.any(Error)));

    // Changing terrainQuality triggers a full style reload
    vi.mocked(callbacks.fetchStyle).mockResolvedValueOnce({});
    controller.setOptions({ terrainQuality: "high" });
    await vi.waitFor(() => expect(map.setStyle).toHaveBeenCalledOnce());
  });

  it("handles camera controls, pending restore, bearing events, measuring clicks, and right-drag edge cases", async () => {
    const jumpTo = vi.fn();
    const easeTo = vi.fn();
    const fitBounds = vi.fn();
    Object.assign(map, { jumpTo, easeTo, fitBounds, getCenter: () => ({ lng: 100 / METERS_PER_DEGREE, lat: 200 / METERS_PER_DEGREE }), getZoom: () => 12 });

    let resolveStyle!: (val: Record<string, unknown>) => void;
    vi.mocked(callbacks.fetchStyle).mockImplementationOnce(() => new Promise((r) => { resolveStyle = r; }));
    controller = new Map3DController(
      parent, { worldName: "synthetic", worldSize: 4000, minZoom: 8, maxZoom: 18, hasHeightmap: true },
      { get: () => undefined, getOrLoad } as unknown as CanvasIconCache, "/styles/topo.json", [0, 0], 14,
      { terrain: true, terrainExaggeration: 1, sky: false, buildings: true, altitude: true, firelines: true },
      callbacks,
    );
    // Before map loads
    expect(controller.getCenter()).toEqual([2000, 2000]);
    expect(controller.getZoom()).toBe(12);
    expect(controller.getPixelsPerMeter()).toBe(1);
    expect(controller.getBearing()).toBe(0);
    controller.setView([10, 20]);
    controller.fitBounds([0, 0], [10, 10]);
    controller.resetCamera();
    controller.adjustPitch(10);
    const pendingCam = { x: 50, y: 60, zoom: 13, bearing: 15, pitch: 40, style: 1 };
    controller.restoreCamera(pendingCam);
    expect(controller.gridCamera(1)).toEqual(pendingCam);

    resolveStyle({});
    await vi.waitFor(() => expect(map.handlers.has("style.load")).toBe(true));
    expect(jumpTo).toHaveBeenCalledWith({ center: [50 / METERS_PER_DEGREE, 60 / METERS_PER_DEGREE], zoom: 13, bearing: 15, pitch: 40 });
    expect(controller.gridCamera(2)).toEqual({ x: 100, y: 200, zoom: 12, bearing: 0, pitch: 55, style: 2 });
    expect(controller.getZoom()).toBe(13);
    expect(controller.getPixelsPerMeter()).toBeCloseTo(1, 5);
    map.project = () => ({ x: 0, y: 0 });
    expect(controller.getPixelsPerMeter()).toBe(1);
    map.project = ([lng]: [number, number]) => ({ x: 100 + lng * METERS_PER_DEGREE, y: 120 });

    controller.setView([100, 200], 15, true);
    expect(easeTo).toHaveBeenCalledWith(expect.objectContaining({ zoom: 14, duration: 250 }));
    controller.setView([100, 200], undefined, false);
    expect(jumpTo).toHaveBeenLastCalledWith({ center: [100 / METERS_PER_DEGREE, 200 / METERS_PER_DEGREE] });
    controller.fitBounds([0, 0], [100, 100]);
    expect(fitBounds).toHaveBeenCalledOnce();
    controller.resetCamera();
    expect(easeTo).toHaveBeenLastCalledWith({ bearing: 0, pitch: 55, duration: 350 });
    controller.adjustPitch(50);
    expect(easeTo).toHaveBeenLastCalledWith({ pitch: 80, duration: 200 });
    controller.adjustPitch(-100);
    expect(easeTo).toHaveBeenLastCalledWith({ pitch: 0, duration: 200 });

    map.bearing = 0.1;
    map.emit("move");
    expect(callbacks.onBearingChange).not.toHaveBeenCalled();
    map.bearing = 12;
    map.emit("move");
    expect(callbacks.onBearingChange).toHaveBeenCalledWith(12);
    map.emit("dragstart");
    expect(callbacks.onDragStart).toHaveBeenCalledOnce();
    map.emit("zoom");
    expect(callbacks.onZoom).toHaveBeenCalledOnce();

    // Measuring dblclick suppression + click detail > 1 skip
    parent.classList.add("ocap-measuring");
    const preventDefault = vi.fn();
    map.emit("dblclick", { preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
    map.emit("click", { lngLat: { lng: 0, lat: 0 }, originalEvent: new MouseEvent("click", { detail: 2 }) });
    expect(callbacks.onClick).not.toHaveBeenCalled();

    // Non-right mouse button resets rightDown; small move stays allowed; non-finite lngLat ignored; bearing change suppresses
    const canvas = parent.querySelector(".ocap-3d-wrapper canvas")!;
    canvas.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    canvas.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 50, clientY: 50 }));
    canvas.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 2, clientX: 10, clientY: 10 }));
    canvas.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 12, clientY: 12 }));
    map.emit("contextmenu", { lngLat: { lng: Number.NaN, lat: 0 }, originalEvent: new MouseEvent("contextmenu") });
    expect(callbacks.onContextMenu).not.toHaveBeenCalled();
    const startPitch = map.getPitch();
    canvas.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 2, clientX: 10, clientY: 10 }));
    map.getPitch = () => startPitch + 5;
    map.emit("contextmenu", { lngLat: { lng: 0, lat: 0 }, originalEvent: new MouseEvent("contextmenu") });
    expect(callbacks.onContextMenu).not.toHaveBeenCalled();

    // remove() throwing during dispose is swallowed
    map.remove.mockImplementationOnce(() => { throw new Error("already gone"); });
    expect(() => controller.dispose()).not.toThrow();
  });

  it("syncs briefing shapes, selected grid, measurement paths, projectiles, entities, and firelines", async () => {
    const sources = new Map<string, { setData: ReturnType<typeof vi.fn> }>();
    const addSource = vi.fn((id: string) => { sources.set(id, { setData: vi.fn() }); });
    Object.assign(map, {
      addSource,
      getSource: (id: string) => id === "heightmap" ? {} : sources.get(id),
    });
    const fakeIcon = new Image();
    const cachedEntities: Entity3DSnapshot[] = [
      { ...unit, id: 1, z: 0, iconType: "man", name: "Ground", isInVehicle: false, opacity: 1, alive: 1, hitActive: true },
      { ...unit, id: 2, z: 500, iconType: "heli", name: "Heli", side: null, isPlayer: false, crew: { count: 2, names: ["P1", "P2"] }, opacity: 1, alive: 1, hitActive: false },
      { ...unit, id: 3, z: 200, iconType: "car", name: "EmptyCrew", side: "EAST", isPlayer: true, crew: { count: 3, names: [] }, opacity: 0.4, alive: 0, hitActive: false },
      { ...unit, id: 4, z: 200, isInVehicle: true, opacity: 0, name: "Hidden" },
    ];
    callbacks.getEntities = () => cachedEntities;
    callbacks.getProjectiles = () => [
      { x: 0, y: 0, z: 350, direction: 45, iconUrl: "grenade.png", iconSize: [16, 16], opacity: 1, text: "M67" },
      { x: 0, y: 0, z: 0, direction: 0, iconUrl: "mine.png", iconSize: [16, 16], opacity: 0, text: "Hidden" },
    ];
    callbacks.getBriefingMarkers = () => [
      { id: 1, def: { shape: "POLYLINE", type: "line", color: "#ff0000", side: "WEST", layer: "briefingMarkers" }, state: { position: [0, 0], direction: 0, alpha: 0.8, points: [[0, 0], [100, 100]] } },
      { id: 2, def: { shape: "POLYGON", type: "poly", color: "00ff00", side: "WEST", brush: "border" }, state: { position: [0, 0], direction: 0, alpha: 1, points: [[0, 0], [100, 0], [100, 100]] } },
      { id: 3, def: { shape: "POLYGON", type: "tiny", color: "00ff00", side: "WEST" }, state: { position: [0, 0], direction: 0, alpha: 1, points: [[0, 0], [10, 0]] } },
      { id: 4, def: { shape: "RECTANGLE", type: "rect", color: "0000ff", side: "EAST", layer: "systemMarkers" }, state: { position: [50, 50], direction: 30, alpha: 1 } },
      { id: 5, def: { shape: "ELLIPSE", type: "ell", color: "ffff00", side: "GUER", size: [80, 40] }, state: { position: [10, 20], direction: 0, alpha: 0.5 } },
      { id: 6, def: { shape: "ICON", type: "Empty", color: "ff00ff", side: "WEST", text: "Obj A" }, state: { position: [0, 0], direction: 0, alpha: 1 } },
      { id: 7, def: { shape: "ICON", type: "mil_dot", color: "00ffff", side: "WEST", text: "RP" }, state: { position: [0, 0], direction: 0, alpha: 1 } },
      { id: 8, def: { shape: "ICON", type: "magIcons/g", color: "ff0000", side: "GLOBAL", layer: "projectileMarkers" }, state: { position: [0, 0], direction: 0, alpha: 1 } },
      { id: 9, def: { shape: "ICON", type: "hidden", color: "ffffff", side: "WEST" }, state: { position: [0, 0], direction: 0, alpha: 0 } },
      { id: 10, def: { shape: "ELLIPSE", type: "hidden-proj", color: "ffffff", side: "WEST", layer: "projectileMarkers" }, state: { position: [0, 0], direction: 0, alpha: 1 } },
      { id: 11, def: { shape: "UNKNOWN" as any, type: "x", color: "ffffff", side: "WEST" }, state: { position: [0, 0], direction: 0, alpha: 1 } },
    ];
    callbacks.getFireLines = () => [
      { ...fireLine, elapsedSec: 1.2, started: true, flightTimeSec: 1, captureDelaySec: 1, distanceMeters: 200 },
      { ...fireLine, elapsedSec: 5, started: true, flightTimeSec: 1, captureDelaySec: 1, distanceMeters: 200 },
      { ...fireLine, animated: false, fromZ: 0, toZ: 0 },
    ];
    getOrLoad.mockReturnValue(fakeIcon);

    await mount();
    const briefingData = sources.get("ocap-3d-briefing")!.setData.mock.lastCall![0];
    expect(briefingData.features).toHaveLength(5);
    expect(briefingData.features[0].geometry.type).toBe("LineString");
    expect(briefingData.features[1].properties.fillOpacity).toBe(0);
    expect(briefingData.features[2].geometry.type).toBe("Polygon");
    expect(briefingData.features[3].geometry.type).toBe("Polygon");

    const fitBounds = vi.fn();
    Object.assign(map, { fitBounds });
    controller.setSelectedGrid({ x: 0, y: 0, size: 1000 }, true);
    expect(fitBounds).toHaveBeenCalledOnce();
    expect(sources.get("ocap-3d-grid")!.setData.mock.lastCall![0].features).toHaveLength(1);
    controller.setSelectedGrid(null);
    expect(sources.get("ocap-3d-grid")!.setData.mock.lastCall![0].features).toHaveLength(0);

    controller.setMeasurementPath([[0, 0], [300, 400]]);
    expect(sources.get("ocap-3d-measurement")!.setData.mock.lastCall![0].features).toHaveLength(1);
    render();
    expect(draw.fillText).toHaveBeenCalledWith("500 m", expect.any(Number), expect.any(Number));
    expect(draw.fillText).toHaveBeenCalledWith("Obj A", expect.any(Number), expect.any(Number));
    expect(draw.fillText).toHaveBeenCalledWith("RP", expect.any(Number), expect.any(Number));
    expect(draw.fillText).toHaveBeenCalledWith("M67", expect.any(Number), expect.any(Number));
    expect(draw.fillText).toHaveBeenCalledWith("Heli (P1, P2) [300m]", expect.any(Number), expect.any(Number));
    expect(draw.fillText).toHaveBeenCalledWith("EmptyCrew (3)", expect.any(Number), expect.any(Number));

    // Entities hidden still draws measurement annotations; marker/system/projectile hidden filters briefing shapes
    callbacks.getLayerVisibility = () => ({ entities: false, systemMarkers: false, projectileMarkers: false });
    callbacks.getMarkerDisplayMode = () => "none";
    controller.syncLayerVisibility();
    expect(sources.get("ocap-3d-briefing")!.setData.mock.lastCall![0].features).toHaveLength(0);
    draw.fillText.mockClear();
    render();
    expect(draw.fillText).toHaveBeenCalledWith("500 m", expect.any(Number), expect.any(Number));

    // Entity icon fallback & clearing measurements
    controller.setMeasurementPath([]);
    expect(sources.get("ocap-3d-measurement")!.setData.mock.lastCall![0].features).toHaveLength(0);
    callbacks.getLayerVisibility = () => ({ entities: true });
    callbacks.getMarkerDisplayMode = () => "noLabels";
    render();

    // Entity with loaded icon draws image rotated by heading minus camera bearing
    controller.dispose();
    map.handlers.clear();
    const entityIcon = new Image();
    controller = new Map3DController(
      parent, { worldName: "synthetic", worldSize: 4000, minZoom: 8, maxZoom: 18, hasHeightmap: true },
      { get: () => entityIcon, getOrLoad } as unknown as CanvasIconCache, "/styles/topo.json", [0, 0], 14,
      { terrain: true, terrainExaggeration: 1, sky: false, buildings: true, altitude: true, firelines: true },
      callbacks,
    );
    await vi.waitFor(() => expect(map.handlers.has("style.load")).toBe(true));
    map.emit("style.load");
    draw.drawImage.mockClear();
    render();
    expect(draw.drawImage).toHaveBeenCalledWith(entityIcon, -10, -10, 20, 20);

    // Out-of-frustum / behind-camera projection returns null cleanly
    const layer = map.layers.get("ocap-3d-projection");
    const project = layer?.render as (gl: undefined, args: Pick<CustomRenderMethodInput, "defaultProjectionData">) => void;
    project(undefined, { defaultProjectionData: {
      mainMatrix: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 1, 1, 0, 0, 0, 0, -1]),
    } as CustomRenderMethodInput["defaultProjectionData"] });
    map.emit("render");
  });
});
