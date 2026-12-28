import { createSignal } from "solid-js";
import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent } from "@solidjs/testing-library";
import { MapControls } from "../components/MapControls";
import type { MapStyleInfo } from "../../../renderers/renderer.types";
import {
  createTestEngine,
  TestProviders,
  makeManifest,
} from "./testHelpers";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("MapControls", () => {
  it("resizes from the left edge, stops on capture loss and resets on double-click", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(makeManifest([]));
    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <MapControls />
      </TestProviders>
    ));
    const disconnect = vi.fn();
    let updateSize!: () => void;
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { updateSize = callback; }
      observe() {}
      disconnect = disconnect;
    });
    try {
      fireEvent.click(screen.getByTitle("Measure distance"));
    } finally {
      vi.unstubAllGlobals();
    }
    const handle = screen.getByRole("separator", { name: "Resize measurement panel" });
    const panel = handle.parentElement!;
    Object.defineProperty(panel, "offsetWidth", { value: 304 });
    updateSize();
    expect(handle.getAttribute("aria-valuenow")).toBe("304");
    handle.setPointerCapture = vi.fn();
    fireEvent.pointerDown(handle, { button: 2, pointerId: 1 });
    expect(handle.setPointerCapture).not.toHaveBeenCalled();
    fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 500 });
    fireEvent.pointerMove(handle, { pointerId: 2, clientX: 450 });
    expect(panel.style.width).toBe("304px");
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 400 });
    expect(panel.style.width).toBe("404px");
    fireEvent.lostPointerCapture(handle, { pointerId: 1 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 350 });
    fireEvent.keyDown(handle, { key: "Tab" });
    expect(panel.style.width).toBe("404px");
    fireEvent.dblClick(handle);
    expect(panel.style.width).toBe("304px");
    fireEvent.click(screen.getByTitle("Measure distance"));
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it("toggles 3D and only shows the compass and pitch controls in 3D", () => {
    const { engine, renderer } = createTestEngine();
    const [active, setActive] = createSignal(false);
    const set3DMode = vi.fn(setActive);
    const reset3DCamera = vi.fn();
    const adjust3DPitch = vi.fn();
    Object.assign(renderer, {
      supports3D: () => true, is3DMode: active, get3DBearing: () => 45,
      set3DMode, reset3DCamera, adjust3DPitch,
    });
    engine.loadRecording(makeManifest([]));
    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <MapControls />
      </TestProviders>
    ));

    const toggle = screen.getByTestId("toggle-3d-btn");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByTestId("reset-3d-camera-btn")).toBeNull();
    fireEvent.click(toggle);
    expect(set3DMode).toHaveBeenLastCalledWith(true);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    const compass = screen.getByTestId("reset-3d-camera-btn");
    expect(compass.querySelector("span")?.style.transform).toBe("rotate(-45deg)");
    fireEvent.click(compass);
    fireEvent.click(screen.getByTestId("tilt-3d-up-btn"));
    fireEvent.click(screen.getByTestId("tilt-3d-down-btn"));
    expect(reset3DCamera).toHaveBeenCalledOnce();
    expect(adjust3DPitch.mock.calls).toEqual([[15], [-15]]);
    fireEvent.click(toggle);
    expect(set3DMode).toHaveBeenLastCalledWith(false);
    expect(screen.queryByTestId("reset-3d-camera-btn")).toBeNull();
  });

  it("defaults the 3D compass bearing to 0 when get3DBearing is omitted", () => {
    const { engine, renderer } = createTestEngine();
    Object.assign(renderer, { supports3D: () => true, is3DMode: () => true });
    engine.loadRecording(makeManifest([]));
    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <MapControls />
      </TestProviders>
    ));
    expect(screen.getByTestId("reset-3d-camera-btn").querySelector("span")?.style.transform).toBe("rotate(0deg)");
  });

  it("renders zoom in and zoom out buttons", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(makeManifest([]));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <MapControls />
      </TestProviders>
    ));

    expect(screen.getByTitle("Zoom in")).toBeTruthy();
    expect(screen.getByTitle("Zoom out")).toBeTruthy();
  });

  it("zoom in calls renderer.setView with zoom + 1", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(makeManifest([]));

    vi.spyOn(renderer, "getZoom").mockReturnValue(5);
    vi.spyOn(renderer, "getCenter").mockReturnValue([100, 200]);
    const setViewSpy = vi.spyOn(renderer, "setView");

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <MapControls />
      </TestProviders>
    ));

    fireEvent.click(screen.getByTitle("Zoom in"));

    expect(setViewSpy).toHaveBeenCalledWith([100, 200], 6);
  });

  it("zoom out calls renderer.setView with zoom - 1", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(makeManifest([]));

    vi.spyOn(renderer, "getZoom").mockReturnValue(5);
    vi.spyOn(renderer, "getCenter").mockReturnValue([100, 200]);
    const setViewSpy = vi.spyOn(renderer, "setView");

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <MapControls />
      </TestProviders>
    ));

    fireEvent.click(screen.getByTitle("Zoom out"));

    expect(setViewSpy).toHaveBeenCalledWith([100, 200], 4);
  });

  it("style switcher hidden when no styles available", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(makeManifest([]));

    // MockRenderer.mapStyles() already returns [] by default

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <MapControls />
      </TestProviders>
    ));

    // Zoom buttons should exist
    expect(screen.getByTitle("Zoom in")).toBeTruthy();
    expect(screen.getByTitle("Zoom out")).toBeTruthy();

    // Style buttons should not exist (no available styles)
    expect(screen.queryByTitle("Topographic")).toBeNull();
    expect(screen.queryByTitle("Satellite")).toBeNull();
  });

  it("measures a multi-leg route and estimates travel time at Arma infantry paces", () => {
    const { engine, renderer } = createTestEngine();
    const on = vi.spyOn(renderer, "on");
    const overlay = vi.spyOn(renderer, "setMeasurementPath");
    const { unmount } = render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <MapControls />
      </TestProviders>
    ));
    const clickMap = on.mock.calls.find(([event]) => event === "click")![1];
    const ruler = screen.getByTitle("Measure distance");
    clickMap([999, 999]);
    fireEvent.click(ruler);
    expect(screen.getByText("0 m")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Finish" }) as HTMLButtonElement).disabled).toBe(true);

    clickMap([0, 0, 100]);
    expect(overlay).toHaveBeenLastCalledWith([[0, 0, 100]], true);
    clickMap([840, 0, 500]);
    expect(screen.getByText("840 m")).toBeTruthy();
    clickMap([840, 560]);
    expect(screen.getByText("1.400 km")).toBeTruthy();
    expect(screen.getByText("16m 40s")).toBeTruthy();
    expect(screen.getByText("4m 40s")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Finish" }));
    expect(overlay).toHaveBeenLastCalledWith([[0, 0, 100], [840, 0, 500], [840, 560]], false);
    clickMap([999, 999]);
    expect(screen.getByText("1.400 km")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    clickMap([840, 840]);
    expect(overlay).toHaveBeenLastCalledWith([[0, 0, 100], [840, 0, 500], [840, 560], [840, 840]], true);
    expect(screen.getByText("1.680 km")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(screen.getByText("1.400 km")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(screen.getByText("840 m")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(screen.queryByText("Estimated travel time")).toBeNull();
    expect(overlay).toHaveBeenLastCalledWith([], true);
    fireEvent.click(screen.getByTitle("Close"));
    expect(overlay).toHaveBeenLastCalledWith([], false);
    expect(screen.queryByText("Total distance")).toBeNull();
    fireEvent.click(ruler);
    unmount();
    expect(overlay).toHaveBeenLastCalledWith([], false);
    expect(renderer.listenerCount("click")).toBe(0);
  });

  it("calculates travel time at a custom speed in either unit", () => {
    const { engine, renderer } = createTestEngine();
    const on = vi.spyOn(renderer, "on");
    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <MapControls />
      </TestProviders>
    ));

    const clickMap = on.mock.calls.find(([event]) => event === "click")![1];
    fireEvent.click(screen.getByTitle("Measure distance"));
    const speed = screen.getByRole("spinbutton", { name: "Custom speed" }) as HTMLInputElement;
    const unit = screen.getByRole("combobox", { name: "Speed unit" }) as HTMLSelectElement;
    const time = screen.getByLabelText("Custom travel time");
    expect(speed.value).toBe("50");
    expect(unit.value).toBe("km/h");
    expect(time.textContent).toBe("—");

    clickMap([0, 0]);
    clickMap([1000, 0]);
    expect(time.textContent).toBe("1m 12s");
    fireEvent.input(speed, { target: { value: "20" } });
    expect(time.textContent).toBe("3m 0s");
    fireEvent.change(unit, { target: { value: "m/s" } });
    expect(time.textContent).toBe("0m 50s");
    fireEvent.input(speed, { target: { value: "2.5" } });
    expect(time.textContent).toBe("6m 40s");

    clickMap([1000, 500]);
    expect(time.textContent).toBe("10m 0s");

    for (const invalid of ["0", "-10", "", "1e-320"]) {
      fireEvent.input(speed, { target: { value: invalid } });
      expect(time.textContent).toBe("—");
    }
    fireEvent.input(speed, { target: { value: "10" } });
    expect(time.textContent).toBe("2m 30s");
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(time.textContent).toBe("—");
    expect(speed.value).toBe("10");
    expect(unit.value).toBe("m/s");
  });
});

const twoStyles: MapStyleInfo[] = [
  { label: "Topographic", available: true, previewUrl: "http://example.com/topo.png" },
  { label: "Satellite", available: true, previewUrl: "http://example.com/sat.png" },
];

const mixedStyles: MapStyleInfo[] = [
  { label: "Topographic", available: true, previewUrl: "http://example.com/topo.png" },
  { label: "Satellite", available: true, previewUrl: "http://example.com/sat.png" },
  { label: "Debug", available: false },
];

describe("MapControls - style switcher", () => {
  it("renders style buttons when 2+ available styles", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(makeManifest([]));

    renderer.setMapStylesForTest(twoStyles);
    renderer.setActiveStyleIndexForTest(0);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <MapControls />
      </TestProviders>
    ));

    expect(screen.getByTitle("Topographic")).toBeTruthy();
    expect(screen.getByTitle("Satellite")).toBeTruthy();
  });

  it("highlights the active style button", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(makeManifest([]));

    renderer.setMapStylesForTest(twoStyles);
    renderer.setActiveStyleIndexForTest(1);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <MapControls />
      </TestProviders>
    ));

    const topoBtn = screen.getByTitle("Topographic");
    const satBtn = screen.getByTitle("Satellite");

    // Active style (index 1 = Satellite) should have the active class
    // Non-active should have the default class
    // We can verify by checking the class names contain "active" or "default"
    expect(satBtn.className).toContain("Active");
    expect(topoBtn.className).toContain("Default");
  });

  it("clicking a style calls renderer.setMapStyle(index)", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(makeManifest([]));

    renderer.setMapStylesForTest(twoStyles);
    renderer.setActiveStyleIndexForTest(0);
    const setMapStyleSpy = vi.spyOn(renderer, "setMapStyle");

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <MapControls />
      </TestProviders>
    ));

    const satBtn = screen.getByTitle("Satellite");
    fireEvent.click(satBtn);

    expect(setMapStyleSpy).toHaveBeenCalledWith(1);
  });

  it("filters out unavailable styles from the switcher", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(makeManifest([]));

    renderer.setMapStylesForTest(mixedStyles);
    renderer.setActiveStyleIndexForTest(0);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <MapControls />
      </TestProviders>
    ));

    // Only available styles should be rendered
    expect(screen.getByTitle("Topographic")).toBeTruthy();
    expect(screen.getByTitle("Satellite")).toBeTruthy();
    expect(screen.queryByTitle("Debug")).toBeNull();
  });

  it("shows preview tooltip on mouse enter and hides on mouse leave", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(makeManifest([]));

    renderer.setMapStylesForTest(twoStyles);
    renderer.setActiveStyleIndexForTest(0);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <MapControls />
      </TestProviders>
    ));

    const satBtn = screen.getByTitle("Satellite");

    // No preview image initially
    expect(screen.queryByAltText("Style preview")).toBeNull();

    // Mouse enter shows preview
    fireEvent.mouseEnter(satBtn);
    const previewImg = screen.getByAltText("Style preview") as HTMLImageElement;
    expect(previewImg).toBeTruthy();
    expect(previewImg.src).toBe("http://example.com/sat.png");

    // Mouse leave hides preview
    fireEvent.mouseLeave(satBtn);
    expect(screen.queryByAltText("Style preview")).toBeNull();
  });

  it("does not show style switcher when only 1 style is available", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(makeManifest([]));

    renderer.setMapStylesForTest([
      { label: "Topographic", available: true, previewUrl: "http://example.com/topo.png" },
    ]);
    renderer.setActiveStyleIndexForTest(0);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <MapControls />
      </TestProviders>
    ));

    // Only 1 available style — switcher should be hidden
    expect(screen.queryByTitle("Topographic")).toBeNull();
  });

  it("clicking active style still calls setMapStyle", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(makeManifest([]));

    renderer.setMapStylesForTest(twoStyles);
    renderer.setActiveStyleIndexForTest(0);
    const setMapStyleSpy = vi.spyOn(renderer, "setMapStyle");

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <MapControls />
      </TestProviders>
    ));

    // Click the already-active style
    const topoBtn = screen.getByTitle("Topographic");
    fireEvent.click(topoBtn);

    expect(setMapStyleSpy).toHaveBeenCalledWith(0);
  });

  it("preview tooltip shows nothing when style has no previewUrl", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(makeManifest([]));

    const stylesNoPreview: MapStyleInfo[] = [
      { label: "Topographic", available: true },
      { label: "Satellite", available: true },
    ];

    renderer.setMapStylesForTest(stylesNoPreview);
    renderer.setActiveStyleIndexForTest(0);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <MapControls />
      </TestProviders>
    ));

    const satBtn = screen.getByTitle("Satellite");
    fireEvent.mouseEnter(satBtn);

    // No preview image because previewUrl is undefined (setHoveredPreview gets null)
    expect(screen.queryByAltText("Style preview")).toBeNull();
  });
});
