import { createSignal } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import { ViewSettings } from "../components/ViewSettings";
import { EventsTab } from "../components/EventsTab";
import { GridSharePanel } from "../components/GridSharePanel";
import { PanelResize } from "../components/PanelResize";
import { UnitsTab } from "../components/UnitsTab";
import {
  buildingModels3DEnabled,
  lasersVisible,
  setBuildingModels3DEnabled,
  setLasersVisible,
  setTextures3DEnabled,
  setUnitModels3DEnabled,
  setVegetationModels3DEnabled,
  textures3DEnabled,
  unitModels3DEnabled,
  vegetationModels3DEnabled,
} from "../viewOptions";
import { setActiveSide } from "../shortcuts";
import { ExplosionEvent } from "../../../playback/events/supportEvents";
import type { EventDef, WorldConfig } from "../../../data/types";
import type { TimeMode } from "../../../playback/time";
import { createTestEngine, makeManifest, TestProviders, unitDef } from "./testHelpers";

const origClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
const origResizeObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");

beforeEach(() => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue({
    ok: true,
    status: 200,
    statusText: "OK",
    json: () => Promise.resolve({ enabled: false }),
    text: () => Promise.resolve(""),
  } as unknown as Response);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  if (origClipboard) Object.defineProperty(navigator, "clipboard", origClipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
  if (origResizeObserver) Object.defineProperty(globalThis, "ResizeObserver", origResizeObserver);
  else Reflect.deleteProperty(globalThis, "ResizeObserver");
  window.history.replaceState(null, "", "/");
});

describe("Playback panels coverage", () => {
  it("ViewSettings toggles lasers, 3D model options, and displays fallbackReason diagnostics", () => {
    setLasersVisible(true);
    setUnitModels3DEnabled(true);
    setBuildingModels3DEnabled(true);
    setVegetationModels3DEnabled(true);
    setTextures3DEnabled(true);

    const { engine, renderer } = createTestEngine();
    engine.loadRecording(makeManifest([], [], 100));
    const renderer3D = renderer as typeof renderer & {
      supports3D?: () => boolean;
      get3DDiagnostics?: () => { fallbackReason?: string };
    };
    renderer3D.supports3D = () => true;
    renderer3D.get3DDiagnostics = () => ({ fallbackReason: "Synthetic terrain fallback" });

    const [timeMode, setTimeMode] = createSignal<TimeMode>("elapsed");
    const [worldConfig] = createSignal<WorldConfig | undefined>({
      worldName: "test_world",
      displayName: "Test World",
      worldSize: 8192,
      minZoom: 0,
      maxZoom: 6,
      maplibre: { enabled: true },
    } as unknown as WorldConfig);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <ViewSettings timeMode={timeMode} onTimeMode={setTimeMode} worldConfig={worldConfig} />
      </TestProviders>
    ));

    fireEvent.click(screen.getByTitle("View Settings"));

    fireEvent.click(screen.getByTestId("toggle-lasers"));
    expect(lasersVisible()).toBe(false);

    fireEvent.click(screen.getByText("3D Unit Models"));
    expect(unitModels3DEnabled()).toBe(false);

    fireEvent.click(screen.getByText("3D Building Models"));
    expect(buildingModels3DEnabled()).toBe(false);

    fireEvent.click(screen.getByTestId("toggle-3d-vegetation"));
    expect(vegetationModels3DEnabled()).toBe(false);

    fireEvent.click(screen.getByTestId("toggle-3d-textures"));
    expect(textures3DEnabled()).toBe(false);

    expect(screen.getByTestId("terrain-fallback-notice").textContent).toBe("Synthetic terrain fallback");
  });

  it("EventsTab renders ExplosionEvent core-only vs core/outer radii", async () => {
    const { engine, renderer } = createTestEngine();
    const events: EventDef[] = [
      {
        type: "explosion",
        frameNum: 5,
        payload: {
          x: 100,
          y: 200,
          ammo: "DemoCharge_Remote_Ammo",
          name: "Demo Charge",
          radius: 10,
          outerRadius: 10,
          category: "explosive",
          power: 50,
          firerId: -1,
          vehicleId: -1,
          side: "WEST",
          source: "explosive",
        },
      },
      {
        type: "explosion",
        frameNum: 6,
        payload: {
          x: 120,
          y: 220,
          ammo: "G_40mm_HE",
          name: "40mm HE",
          radius: 6,
          outerRadius: 15,
          category: "ugl",
          power: 10,
          firerId: -1,
          vehicleId: -1,
          side: "WEST",
          source: "projectile",
        },
      },
    ];
    engine.loadRecording(makeManifest([unitDef()], events, 50));
    engine.eventManager.addEvent(new ExplosionEvent(7, 99, {
      x: 140,
      y: 240,
      ammo: "Flat_Ammo",
      name: "Flat Blast",
      radius: 10,
      outerRadius: 10,
      power: 0,
      firerId: -1,
      vehicleId: -1,
      side: "WEST",
      source: "explosive",
    }));
    engine.seekTo(10);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <EventsTab />
      </TestProviders>
    ));

    fireEvent.click(screen.getByLabelText("Event filters"));
    fireEvent.click(screen.getByText("Explosions"));

    const enrichedRow = await screen.findByText(/Demo Charge/);
    expect(enrichedRow.closest("button")?.textContent).toContain("10m / 35m");

    const uglRow = screen.getByText(/40mm HE/);
    expect(uglRow.closest("button")?.textContent).toContain("6m / 15m");

    const flatRow = screen.getByText(/Flat Blast/);
    const flatText = flatRow.closest("button")?.textContent ?? "";
    expect(flatText).toContain("10m");
    expect(flatText).not.toContain("/");
  });

  it("GridSharePanel ignores stale clipboard resolution after closing menu", async () => {
    let resolveWrite!: () => void;
    const writeText = vi.fn().mockImplementation(() => new Promise<void>((res) => { resolveWrite = res; }));
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    const { engine, renderer } = createTestEngine();
    engine.loadRecording(makeManifest([], [], 100));
    const on = vi.spyOn(renderer, "on");

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <GridSharePanel ready={() => true} shared={() => null} onClear={vi.fn()} />
      </TestProviders>
    ));

    const open = on.mock.calls.find(([event]) => event === "gridcontext")![1];
    open({ x: 1000, y: 2000, size: 100 }, 200, 200);
    fireEvent.click(screen.getByRole("button", { name: "Share grid" }));
    fireEvent.keyDown(document, { key: "Escape" });

    resolveWrite();
    await Promise.resolve();
    await Promise.resolve();
    expect(screen.queryByText("Link copied!")).toBeNull();
  });

  it("PanelResize works without ResizeObserver and handles drag/keyboard edges", () => {
    Object.defineProperty(globalThis, "ResizeObserver", { value: undefined, configurable: true });
    const onResize = vi.fn();
    render(() => (
      <div style={{ width: "300px" }}>
        <PanelResize edge="right" label="Resize panel" minimum={200} onResize={onResize} />
      </div>
    ));
    const sep = screen.getByRole("separator", { name: "Resize panel" });
    Object.defineProperty(sep.parentElement!, "offsetWidth", { value: 260, configurable: true });
    sep.setPointerCapture = vi.fn();

    fireEvent.keyDown(sep, { key: "ArrowRight" });
    expect(onResize).toHaveBeenCalledWith(276);
    fireEvent.keyDown(sep, { key: "Enter" });
    expect(onResize).toHaveBeenCalledWith(undefined);
    fireEvent.keyDown(sep, { key: "Escape" });
    fireEvent.dblClick(sep);
    expect(onResize).toHaveBeenCalledTimes(3);

    fireEvent.pointerDown(sep, { button: 2, pointerId: 1, clientX: 100 });
    fireEvent.pointerDown(sep, { button: 0, pointerId: 1, clientX: 100 });
    fireEvent.pointerMove(sep, { pointerId: 99, clientX: 140 });
    fireEvent.pointerMove(sep, { pointerId: 1, clientX: 140 });
    expect(onResize).toHaveBeenLastCalledWith(300);
    fireEvent(sep, new Event("lostpointercapture"));
    fireEvent.pointerMove(sep, { pointerId: 1, clientX: 180 });
    expect(onResize).toHaveBeenCalledTimes(4);
  });

  it("PanelResize observes parent width via ResizeObserver and disconnects on cleanup", () => {
    let roCallback: (() => void) | undefined;
    const observe = vi.fn();
    const disconnect = vi.fn();
    class FakeResizeObserver {
      constructor(cb: () => void) {
        roCallback = cb;
      }
      observe = observe;
      disconnect = disconnect;
    }
    Object.defineProperty(globalThis, "ResizeObserver", { value: FakeResizeObserver, configurable: true });
    render(() => (
      <div>
        <PanelResize edge="left" label="Resize left" minimum={180} onResize={vi.fn()} />
      </div>
    ));
    const sep = screen.getByRole("separator", { name: "Resize left" });
    Object.defineProperty(sep.parentElement!, "offsetWidth", { value: 320, configurable: true });
    expect(observe).toHaveBeenCalledWith(sep.parentElement);
    roCallback?.();
    expect(sep.getAttribute("aria-valuenow")).toBe("320");
    cleanup();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it("UnitsTab sorts equal-startFrame bodies by id and falls back to slot[0] before spawn", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(makeManifest([
      unitDef({
        id: 2,
        name: "SameSlot",
        playerUid: "uid-same",
        startFrame: 10,
        endFrame: 20,
        positions: Array.from({ length: 11 }, () => ({ position: [100, 100], direction: 0, alive: 1 })),
      }),
      unitDef({
        id: 1,
        name: "SameSlot",
        playerUid: "uid-same",
        startFrame: 10,
        endFrame: 20,
        positions: Array.from({ length: 11 }, () => ({ position: [100, 100], direction: 0, alive: 1 })),
      }),
    ], [], 30));
    engine.seekTo(0);
    setActiveSide("WEST");

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <UnitsTab />
      </TestProviders>
    ));

    const openBtn = screen.getByRole("button", { name: /open.*sameslot/i });
    fireEvent.click(openBtn);
    expect(screen.getByRole("complementary", { name: /sameslot/i })).toBeTruthy();
  });

  it("viewOptions handles restricted location when reading preset3d query param", async () => {
    const origLocation = Object.getOwnPropertyDescriptor(window, "location");
    Object.defineProperty(window, "location", {
      configurable: true,
      get() { throw new Error("restricted"); },
    });
    try {
      vi.resetModules();
      const mod = await import("../viewOptions");
      expect(typeof mod.unitModels3DEnabled()).toBe("boolean");
    } finally {
      if (origLocation) Object.defineProperty(window, "location", origLocation);
    }
  });
});
