import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent } from "@solidjs/testing-library";
import { FpsTab } from "../components/FpsTab";
import type { EntityState, EventDef } from "../../../data/types";
import { createTestEngine, TestProviders, unitDef, makeManifest } from "./testHelpers";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const SAMPLES: EventDef[] = [
  { frameNum: 0, type: "serverFps", fps: 40 },
  { frameNum: 60, type: "serverFps", fps: 20 },
  { frameNum: 120, type: "serverFps", fps: 30 },
  { frameNum: 180, type: "serverFps", fps: 50 },
];

function alive(startFrame: number, endFrame: number): EntityState[] {
  return Array.from({ length: endFrame - startFrame + 1 }, () => ({
    position: [0, 0],
    direction: 0,
    alive: 1,
  }));
}

function renderTab(events: EventDef[] = SAMPLES, units = [unitDef({ id: 1, endFrame: 180, positions: alive(0, 180) })]) {
  const { engine, renderer } = createTestEngine();
  engine.loadRecording(makeManifest(units, events, 180));
  render(() => (
    <TestProviders engine={engine} renderer={renderer}>
      <FpsTab />
    </TestProviders>
  ));
  return engine;
}

describe("FpsTab", () => {
  // Current, average and median keep the Stats contract: everything up to the
  // playhead. The minimum is the worst moment of the whole recording, because
  // its job is to take the viewer there.
  it("shows playhead-scoped stats beside the recording's minimum", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(makeManifest([unitDef({ id: 1 })], SAMPLES, 180));
    engine.seekTo(120);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <FpsTab />
      </TestProviders>
    ));

    for (const label of ["Current", "Average", "Median"]) {
      expect(screen.getByText(label).previousElementSibling?.textContent).toBe("30.0");
    }
    const minimum = screen.getByTitle("Jump to the lowest server FPS");
    expect(minimum.textContent).toContain("20.0");
    expect(minimum.textContent).toContain("at 0:01:00");
  });

  it("keeps the threshold colours on the stat tiles", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(makeManifest(
      [unitDef({ id: 1 })],
      [
        { frameNum: 0, type: "serverFps", fps: 10 },
        { frameNum: 10, type: "serverFps", fps: 25 },
        { frameNum: 20, type: "serverFps", fps: 80 },
      ],
      20,
    ));
    engine.seekTo(20);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <FpsTab />
      </TestProviders>
    ));

    expect(screen.getByText("Current").previousElementSibling?.getAttribute("style"))
      .toContain("var(--accent-success)");
    expect(screen.getByText("Average").previousElementSibling?.getAttribute("style"))
      .toContain("var(--accent-warning)");
    expect(screen.getByText("Median").previousElementSibling?.getAttribute("style"))
      .toContain("rgb(255, 138, 61)");
    expect(screen.getByText("Minimum").previousElementSibling?.getAttribute("style"))
      .toContain("var(--accent-danger)");
  });

  it("moves the timeline to the minimum when it is clicked", () => {
    const engine = renderTab();
    expect(engine.currentFrame()).toBe(0);

    fireEvent.click(screen.getByTitle("Jump to the lowest server FPS"));

    expect(engine.currentFrame()).toBe(60);
  });

  it("lists the lowest moments and jumps to one when it is clicked", () => {
    const engine = renderTab();

    const rows = screen.getByText("Lowest moments").parentElement!.querySelectorAll("button");
    expect([...rows].map((row) => row.textContent)).toEqual([
      expect.stringContaining("20.0"),
      expect.stringContaining("30.0"),
      expect.stringContaining("40.0"),
      expect.stringContaining("50.0"),
    ]);

    fireEvent.click(rows[1]);
    expect(engine.currentFrame()).toBe(120);
  });

  // The graph is the timeline's twin: a click lands on the sample under the
  // pointer, which is the moment the crosshair and tooltip were describing.
  it("moves the timeline to the sample clicked on the graph", () => {
    const engine = renderTab();
    const graph = screen.getByRole("img", { name: "Server FPS over the mission" });
    // The plot runs between a 40px left and a 14px right gutter of the pane.
    const width = Number(graph.getAttribute("width"));
    const xFor = (frame: number) => 40 + ((width - 54) * frame) / 180;

    // Just past frame 120 still lands on the 120 sample.
    fireEvent.pointerDown(graph, { clientX: xFor(125), pointerId: 1 });
    expect(engine.currentFrame()).toBe(120);

    // Dragging keeps scrubbing.
    fireEvent.pointerMove(graph, { clientX: xFor(10), pointerId: 1 });
    expect(engine.currentFrame()).toBe(0);
    fireEvent.pointerUp(graph, { clientX: xFor(10), pointerId: 1 });

    // A plain hover afterwards only moves the crosshair.
    fireEvent.pointerMove(graph, { clientX: xFor(170), pointerId: 1 });
    expect(engine.currentFrame()).toBe(0);
    // The axis carries the same time label, so find the readout by its FPS row.
    const readout = screen.getAllByText("0:03:00")
      .map((time) => time.parentElement!)
      .find((parent) => parent.textContent?.includes("FPS"));
    expect(readout?.textContent).toContain("50.0");
  });

  it("explains a recording without samples instead of showing tiles", () => {
    renderTab([]);

    expect(screen.getByText(/no server FPS samples/)).toBeTruthy();
    expect(screen.queryByText("Current")).toBeNull();
    expect(screen.queryByTitle("Jump to the lowest server FPS")).toBeNull();
    // The population graph still works without FPS.
    expect(screen.getByRole("img", { name: "Alive units and vehicles over the mission" })).toBeTruthy();
  });

  it("correlates FPS with the population once the units are counted", async () => {
    // Four units drop out one by one while FPS climbs: a perfectly inverse
    // relationship.
    renderTab([
      { frameNum: 0, type: "serverFps", fps: 20 },
      { frameNum: 60, type: "serverFps", fps: 30 },
      { frameNum: 120, type: "serverFps", fps: 40 },
      { frameNum: 180, type: "serverFps", fps: 50 },
    ], [
      unitDef({ id: 1, endFrame: 180, positions: alive(0, 180) }),
      unitDef({ id: 2, endFrame: 30, positions: alive(0, 30) }),
      unitDef({ id: 3, endFrame: 90, positions: alive(0, 90) }),
      unitDef({ id: 4, endFrame: 150, positions: alive(0, 150) }),
    ]);

    // Every unit here is AI, so the AI row matches the Units row.
    const [units] = await screen.findAllByText("−1.00");
    expect(units.parentElement?.textContent).toContain("Units");
    expect(units.parentElement?.textContent).toContain("strong");
  });

  it("toggles a population series from its legend chip", () => {
    renderTab();

    const ai = screen.getAllByRole("button").find((button) => button.textContent?.startsWith("AI"))!;
    expect(ai.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(ai);
    expect(ai.getAttribute("aria-pressed")).toBe("true");

    // Toggling an already-visible series (Units) removes it from hidden=false -> adds to hidden
    const units = screen.getAllByRole("button").find((button) => button.textContent?.startsWith("Units"))!;
    expect(units.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(units);
    expect(units.getAttribute("aria-pressed")).toBe("false");
  });

  it("handles ResizeObserver, missing ResizeObserver, single/dense samples, marker edges, right-click, errors, and early unmount", async () => {
    // 1. Single sample at frame 10 with captureDelayMs=0, frame=0 (stats pending fallback) & ResizeObserver callback > 0 / 0
    const roCallbacks: (() => void)[] = [];
    const origRO = globalThis.ResizeObserver;
    class MockRO {
      constructor(cb: () => void) { roCallbacks.push(cb); }
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", MockRO);

    const { engine, renderer } = createTestEngine();
    const manifest1 = makeManifest([unitDef({ id: 1, endFrame: 10, positions: alive(0, 10) })], [{ frameNum: 10, type: "serverFps", fps: 59 }], 10);
    manifest1.captureDelayMs = 0;
    engine.loadRecording(manifest1);

    const { unmount } = render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <FpsTab />
      </TestProviders>
    ));
    expect(document.body.textContent).toContain("Minimum 59");

    // Trigger ResizeObserver with non-zero and zero rects on all observed elements
    for (const el of document.querySelectorAll("[class*='pane'], [class*='chartBody']")) {
      vi.spyOn(el as HTMLElement, "getBoundingClientRect").mockReturnValueOnce({ width: 500, height: 180, top: 0, left: 0, right: 500, bottom: 180, x: 0, y: 0, toJSON: () => {} });
    }
    roCallbacks.forEach((cb) => cb());
    for (const el of document.querySelectorAll("[class*='pane'], [class*='chartBody']")) {
      vi.spyOn(el as HTMLElement, "getBoundingClientRect").mockReturnValueOnce({ width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => {} });
    }
    roCallbacks.forEach((cb) => cb());

    const chartBody = document.querySelector("[class*='chartBody']") as HTMLElement;
    const graph = screen.getByRole("img", { name: "Server FPS over the mission" });
    // Right-click ignored
    fireEvent.pointerDown(graph, { clientX: 100, button: 2, pointerId: 1 });
    // Left pointerDown then pointerLeave while dragging (does NOT clear hover)
    fireEvent.pointerDown(graph, { clientX: 100, button: 0, pointerId: 1 });
    fireEvent.pointerLeave(graph);
    fireEvent.pointerUp(graph, { button: 0, pointerId: 1 });
    // pointerLeave when idle clears hover (svg + chartBody)
    fireEvent.pointerLeave(graph);
    fireEvent.pointerLeave(chartBody);
    unmount();

    // 1b. Marker near top & right edge (fps=92 -> niceScale max=100 -> cy-14 <= plotTop+4 -> anchor="end" and cy + 18)
    const { engine: engEdge, renderer: renEdge } = createTestEngine();
    engEdge.loadRecording(makeManifest(
      [unitDef({ id: 1, endFrame: 10, positions: alive(0, 10) })],
      [{ frameNum: 0, type: "serverFps", fps: 92 }, { frameNum: 10, type: "serverFps", fps: 92 }],
      10,
    ));
    const { unmount: unmountEdge } = render(() => (
      <TestProviders engine={engEdge} renderer={renEdge}>
        <FpsTab />
      </TestProviders>
    ));
    expect(document.body.textContent).toContain("Minimum 92");
    unmountEdge();

    // 2. Without ResizeObserver, dense samples (> 480 points -> 1.25px stroke) & positive correlation
    vi.stubGlobal("ResizeObserver", undefined);
    const denseEvents: EventDef[] = Array.from({ length: 500 }, (_, i) => ({
      frameNum: i,
      type: "serverFps",
      fps: 20 + (i / 10),
    }));
    const denseUnits = [
      unitDef({ id: 1, endFrame: 499, isPlayer: true, positions: alive(0, 499) }),
      unitDef({ id: 2, startFrame: 250, endFrame: 499, isPlayer: true, positions: alive(250, 499) }),
    ];
    const { engine: engDense, renderer: renDense } = createTestEngine();
    engDense.loadRecording(makeManifest(denseUnits, denseEvents, 499));
    const { unmount: unmountDense } = render(() => (
      <TestProviders engine={engDense} renderer={renDense}>
        <FpsTab />
      </TestProviders>
    ));
    expect((await screen.findAllByText(/^\+/)).length).toBeGreaterThan(0);
    unmountDense();

    // 2b. Zero correlation (r === 0)
    const { engine: engZero, renderer: renZero } = createTestEngine();
    engZero.loadRecording(makeManifest(
      [
        unitDef({ id: 1, endFrame: 120, positions: alive(0, 120) }),
        unitDef({ id: 2, startFrame: 60, endFrame: 120, positions: alive(60, 120) }),
        unitDef({ id: 3, startFrame: 120, endFrame: 120, positions: alive(120, 120) }),
      ],
      [
        { frameNum: 0, type: "serverFps", fps: 40 },
        { frameNum: 60, type: "serverFps", fps: 20 },
        { frameNum: 120, type: "serverFps", fps: 40 },
      ],
      120,
    ));
    const { unmount: unmountZero } = render(() => (
      <TestProviders engine={engZero} renderer={renZero}>
        <FpsTab />
      </TestProviders>
    ));
    expect((await screen.findAllByText("0.00")).length).toBeGreaterThan(0);
    unmountZero();

    // 3. With & without FPS samples: failed buildPopulationSamples + cancelled resolve/reject
    vi.stubGlobal("ResizeObserver", origRO);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { engine: engErr, renderer: renErr } = createTestEngine();
    engErr.loadRecording(makeManifest([unitDef({ id: 1 })], [], 100));
    let rejectOcc!: (e: Error) => void;
    const visitSpy = vi.spyOn(engErr, "visitAllFrames").mockImplementationOnce(() => new Promise((_, rej) => { rejectOcc = rej; }));
    const { unmount: unmountErr } = render(() => (
      <TestProviders engine={engErr} renderer={renErr}>
        <FpsTab />
      </TestProviders>
    ));
    // Hover population chart while !hasFps and population() is still null (snap index < 0, fpsAt undefined)
    const popGraph = screen.getByRole("img", { name: "Alive units and vehicles over the mission" });
    fireEvent.pointerMove(popGraph, { clientX: 200, pointerId: 1 });
    rejectOcc(new Error("pop fail"));
    await vi.waitFor(() => expect(errSpy).toHaveBeenCalled());
    expect(screen.getAllByText(/Unit and vehicle counts could not be loaded/i).length).toBeGreaterThan(0);
    unmountErr();

    // Failed buildPopulationSamples WITH FPS samples -> covers insights failure branch (line 766)
    const { engine: engErrFps, renderer: renErrFps } = createTestEngine();
    engErrFps.loadRecording(makeManifest([unitDef({ id: 1 })], [{ frameNum: 0, type: "serverFps", fps: 30 }], 100));
    vi.spyOn(engErrFps, "visitAllFrames").mockRejectedValueOnce(new Error("pop fail fps"));
    const { unmount: unmountErrFps } = render(() => (
      <TestProviders engine={engErrFps} renderer={renErrFps}>
        <FpsTab />
      </TestProviders>
    ));
    await vi.waitFor(() => expect(screen.getAllByText(/Unit and vehicle counts could not be loaded/i).length).toBe(2));
    unmountErrFps();

    // Unmount before resolve and before reject (cancelled === true)
    let resCancelled!: () => void;
    visitSpy.mockImplementationOnce(() => new Promise<void>((res) => { resCancelled = res; }));
    const { unmount: u1 } = render(() => (
      <TestProviders engine={engErr} renderer={renErr}>
        <FpsTab />
      </TestProviders>
    ));
    u1();
    resCancelled();
    await Promise.resolve();

    let rejCancelled!: (e: Error) => void;
    visitSpy.mockImplementationOnce(() => new Promise<void>((_, rej) => { rejCancelled = rej; }));
    const { unmount: u2 } = render(() => (
      <TestProviders engine={engErr} renderer={renErr}>
        <FpsTab />
      </TestProviders>
    ));
    u2();
    rejCancelled(new Error("ignored"));
    await Promise.resolve();
    visitSpy.mockRestore();
    errSpy.mockRestore();
  });
});
