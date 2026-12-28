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
});
