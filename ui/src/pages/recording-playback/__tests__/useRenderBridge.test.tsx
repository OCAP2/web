import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot } from "solid-js";
import { MockRenderer } from "../../../renderers/mockRenderer";
import { MarkerManager } from "../../../playback/markerManager";
import { PlaybackEngine } from "../../../playback/engine";
import { useRenderBridge } from "../useRenderBridge";
import { setLeftPanelVisible } from "../shortcuts";
import { setTrajectoryMode, setTransmissionsVisible } from "../viewOptions";
import { unitDef, vehicleDef, makeManifest, hitEvent } from "./testHelpers";
import type { RendererEvent } from "../../../renderers/renderer.types";
import type { ChunkData, EventDef, WorldConfig } from "../../../data/types";
import type { ChunkManager } from "../../../data/chunkManager";
import * as dem from "../../../playback/radioRange/demGrid";

/**
 * Extends MockRenderer with a fire() method to programmatically
 * trigger event callbacks registered via on().
 */
class TestRenderer extends MockRenderer {
  fire(event: RendererEvent, ...args: unknown[]): void {
    const set = (this as any).listeners.get(event);
    if (set) {
      for (const cb of set) cb(...args);
    }
  }
}

/** Create engine + TestRenderer pair. */
function createTestSetup(): {
  engine: PlaybackEngine;
  renderer: TestRenderer;
  markerManager: MarkerManager;
} {
  const renderer = new TestRenderer();
  const engine = new PlaybackEngine(renderer);
  const markerManager = new MarkerManager(renderer);
  return { engine, renderer, markerManager };
}

/** Flush SolidJS microtask-scheduled effects. */
function flush(): Promise<void> {
  return new Promise((resolve) => queueMicrotask(resolve));
}

const radioEvents = (): EventDef[] => [
  ...[1, 2].map((unitId): EventDef => ({
    frameNum: 0, type: "radioSnapshot", payload: {
      unitId, radios: [{ class: "TFAR_anprc152", mod: "TFAR", type: "SW", channel: 1,
        frequency: 100, code: "", rangeMeters: 1000, additional: false }],
    },
  })),
  { frameNum: 0, type: "radioTransmission", payload: {
    unitId: 1, radio: "TFAR_anprc152", type: "SW", action: "Start", channel: 1,
    additional: false, frequency: 100, code: "",
  } },
];

const radioWorld: WorldConfig = {
  worldName: "altis", worldSize: 1000, hasDem: true, minZoom: 0, maxZoom: 6,
};

function ridge(): dem.DemGrid {
  const grid = dem.makeFlatDem(1000);
  for (let row = 0; row < grid.rows; row++) {
    for (const col of [4, 5, 6]) grid.data[row * grid.cols + col] = 1000;
  }
  return grid;
}

function loadRadioRecording(engine: PlaybackEngine): void {
  engine.loadRecording(makeManifest([
    unitDef({ id: 1, positions: [{ position: [100, 100, 0], direction: 0, alive: 1 }] }),
    unitDef({ id: 2, positions: [{ position: [900, 100, 0], direction: 0, alive: 1 }] }),
  ], radioEvents(), 10));
}

describe("useRenderBridge", () => {
  beforeEach(() => {
    setLeftPanelVisible(true);
    setTransmissionsVisible(true);
  });

  afterEach(() => {
    setTransmissionsVisible(false);
    vi.restoreAllMocks();
  });

  it("loads terrain when asynchronous startup resolves the world and redraws blocked transmissions", async () => {
    const { engine, renderer, markerManager } = createTestSetup();
    let resolveGrid!: (grid: dem.DemGrid) => void;
    const loadDem = vi.spyOn(dem, "loadWorldDem").mockReturnValue(new Promise((resolve) => { resolveGrid = resolve; }));
    const lines = vi.spyOn(renderer, "addLine");
    const dispose = createRoot((dispose) => {
      useRenderBridge(engine, renderer, markerManager);
      return dispose;
    });
    try {
      await flush();
      expect(loadDem).not.toHaveBeenCalled();
      // The bridge already exists when the async recording loader publishes its world.
      engine.setWorldConfig(radioWorld);
      loadRadioRecording(engine);
      await flush();
      expect(loadDem).toHaveBeenCalledOnce();
      expect(loadDem).toHaveBeenCalledWith(expect.objectContaining({ worldName: "altis", hasDem: true }));
      expect(lines.mock.calls.slice(-1)[0]?.[2].color).toBe("#4ade80");
      resolveGrid(ridge());
      await flush();
      await flush();
      expect(lines.mock.calls.slice(-1)[0]?.[2].color).toBe("#f87171");
    } finally { dispose(); engine.dispose(); }
  });

  it("removes transmission lines while transmissions are hidden and redraws them when shown", async () => {
    const { engine, renderer, markerManager } = createTestSetup();
    vi.spyOn(dem, "loadWorldDem").mockResolvedValue(dem.makeFlatDem(1000));
    const added = vi.spyOn(renderer, "addLine");
    const removed = vi.spyOn(renderer, "removeLine");
    const dispose = createRoot((dispose) => {
      useRenderBridge(engine, renderer, markerManager);
      return dispose;
    });
    try {
      engine.setWorldConfig(radioWorld);
      loadRadioRecording(engine);
      await flush();
      await flush();
      expect(added).toHaveBeenCalled();
      const drawn = added.mock.results.map((r) => r.value);

      setTransmissionsVisible(false);
      await flush();
      for (const handle of drawn) expect(removed).toHaveBeenCalledWith(handle);
      added.mockClear();
      await flush();
      expect(added).not.toHaveBeenCalled();

      setTransmissionsVisible(true);
      await flush();
      expect(added).toHaveBeenCalled();
    } finally { dispose(); engine.dispose(); }
  });

  it("ignores terrain from a previous world and clears terrain when the world is removed", async () => {
    const { engine, renderer, markerManager } = createTestSetup();
    let resolveOld!: (grid: dem.DemGrid) => void;
    let resolveCurrent!: (grid: dem.DemGrid) => void;
    vi.spyOn(dem, "loadWorldDem")
      .mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve; }))
      .mockReturnValueOnce(new Promise((resolve) => { resolveCurrent = resolve; }));
    const lines = vi.spyOn(renderer, "addLine");
    const dispose = createRoot((dispose) => {
      useRenderBridge(engine, renderer, markerManager);
      return dispose;
    });
    try {
      engine.setWorldConfig(radioWorld);
      loadRadioRecording(engine);
      await flush();
      engine.setWorldConfig({ ...radioWorld, worldName: "stratis" });
      await flush();
      resolveCurrent(ridge());
      await flush();
      await flush();
      expect(lines.mock.calls.slice(-1)[0]?.[2].color).toBe("#f87171");
      resolveOld(dem.makeFlatDem(1000));
      await flush();
      await flush();
      expect(lines.mock.calls.slice(-1)[0]?.[2].color).toBe("#f87171");
      engine.setWorldConfig(undefined);
      await flush();
      expect(lines.mock.calls.slice(-1)[0]?.[2].color).toBe("#4ade80");
    } finally { dispose(); engine.dispose(); }
  });

  it("registers a dragstart listener on the renderer", () => {
    const { engine, renderer, markerManager } = createTestSetup();
    engine.loadRecording(makeManifest([unitDef()]));

    createRoot((dispose) => {
      useRenderBridge(engine, renderer, markerManager);
      expect(renderer.listenerCount("dragstart")).toBe(1);
      dispose();
    });
  });

  it("auto-unfollows entity on dragstart", () => {
    const { engine, renderer, markerManager } = createTestSetup();
    engine.loadRecording(makeManifest([unitDef({ id: 1 })]));

    createRoot((dispose) => {
      useRenderBridge(engine, renderer, markerManager);

      // Follow an entity
      engine.followEntity(1);
      expect(engine.followTarget()).toBe(1);

      // Simulate map drag
      renderer.fire("dragstart");
      expect(engine.followTarget()).toBeNull();

      dispose();
    });
  });

  it("creates entity markers when snapshots appear", async () => {
    const { engine, renderer, markerManager } = createTestSetup();
    const createSpy = vi.spyOn(renderer, "createEntityMarker");

    let dispose!: () => void;
    createRoot((d) => {
      dispose = d;
      useRenderBridge(engine, renderer, markerManager);
      engine.loadRecording(
        makeManifest([
          unitDef({ id: 1, name: "Alpha 1" }),
          unitDef({ id: 2, name: "Alpha 2" }),
        ]),
      );
    });

    await flush();

    expect(createSpy).toHaveBeenCalledTimes(2);
    expect(createSpy).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ name: "Alpha 1" }),
    );
    expect(createSpy).toHaveBeenCalledWith(
      2,
      expect.objectContaining({ name: "Alpha 2" }),
    );

    dispose();
  });

  it("removes entity markers when snapshots disappear", async () => {
    const { engine, renderer, markerManager } = createTestSetup();
    const removeSpy = vi.spyOn(renderer, "removeEntityMarker");

    let dispose!: () => void;
    createRoot((d) => {
      dispose = d;
      useRenderBridge(engine, renderer, markerManager);
      // Entity only exists in frames 0-5
      engine.loadRecording(
        makeManifest(
          [
            unitDef({
              id: 1,
              startFrame: 0,
              endFrame: 5,
              positions: [{ position: [100, 200], direction: 0, alive: 1 }],
            }),
          ],
          [],
          100,
        ),
      );
    });

    await flush();

    // Entity visible at frame 0
    expect(removeSpy).not.toHaveBeenCalled();

    // Seek past entity's endFrame so it disappears from snapshots
    engine.seekTo(10);
    await flush();

    expect(removeSpy).toHaveBeenCalled();

    dispose();
  });

  it("updates entity markers on each snapshot change", async () => {
    const { engine, renderer, markerManager } = createTestSetup();
    const updateSpy = vi.spyOn(renderer, "updateEntityMarker");

    let dispose!: () => void;
    createRoot((d) => {
      dispose = d;
      useRenderBridge(engine, renderer, markerManager);
      engine.loadRecording(makeManifest([unitDef({ id: 1 })]));
    });

    await flush();

    // Initial effect should have called update once for the entity
    const initialCallCount = updateSpy.mock.calls.length;
    expect(initialCallCount).toBeGreaterThanOrEqual(1);

    // Seeking to a new frame triggers another snapshot update
    engine.seekTo(0);
    await flush();

    expect(updateSpy.mock.calls.length).toBeGreaterThan(initialCallCount);

    dispose();
  });

  it("calls markerManager.updateFrame when frame changes", async () => {
    const { engine, renderer, markerManager } = createTestSetup();
    const updateFrameSpy = vi.spyOn(markerManager, "updateFrame");

    let dispose!: () => void;
    createRoot((d) => {
      dispose = d;
      useRenderBridge(engine, renderer, markerManager);
      engine.loadRecording(makeManifest([unitDef()]));
    });

    await flush();

    // The initial effect should have called updateFrame with frame 0
    expect(updateFrameSpy).toHaveBeenCalledWith(0);

    // Seek to frame 5 -- should call updateFrame again
    engine.seekTo(5);
    await flush();

    expect(updateFrameSpy).toHaveBeenCalledWith(5);

    dispose();
  });

  it("adds fire lines when entity has firedTarget", async () => {
    const { engine, renderer, markerManager } = createTestSetup();
    const addLineSpy = vi.spyOn(renderer, "addLine");

    let dispose!: () => void;
    createRoot((d) => {
      dispose = d;
      useRenderBridge(engine, renderer, markerManager);
      // Entity with framesFired data at frame 0
      engine.loadRecording(
        makeManifest([
          unitDef({
            id: 1,
            side: "WEST",
            framesFired: [[0, [500, 600]]],
          }),
        ]),
      );
    });

    await flush();

    // The entity fired at frame 0, so a fire line should be drawn
    expect(addLineSpy).toHaveBeenCalledWith(
      expect.any(Array),
      [500, 600],
      expect.objectContaining({
        weight: 2,
        opacity: 0.4,
      }),
    );

    dispose();
  });

  it("removes old fire lines before drawing new ones", async () => {
    const { engine, renderer, markerManager } = createTestSetup();
    const removeLineSpy = vi.spyOn(renderer, "removeLine");

    let dispose!: () => void;
    createRoot((d) => {
      dispose = d;
      useRenderBridge(engine, renderer, markerManager);
      engine.loadRecording(
        makeManifest([
          unitDef({
            id: 1,
            framesFired: [[0, [500, 600]]],
          }),
        ]),
      );
    });

    await flush();

    // First effect created fire lines; seeking triggers another effect run
    // that should remove the previous fire lines first
    engine.seekTo(1);
    await flush();

    expect(removeLineSpy).toHaveBeenCalled();

    dispose();
  });

  it("sets CSS custom property based on left panel visibility", async () => {
    const { engine, renderer, markerManager } = createTestSetup();

    let dispose!: () => void;
    createRoot((d) => {
      dispose = d;
      engine.loadRecording(makeManifest([unitDef()]));
      useRenderBridge(engine, renderer, markerManager);
    });

    await flush();

    // Panel is visible by default
    expect(
      document.documentElement.style.getPropertyValue("--leaflet-left-offset"),
    ).toBe("calc(var(--pb-panel-width) + 16px)");

    // Hide the panel
    setLeftPanelVisible(false);
    await flush();

    expect(
      document.documentElement.style.getPropertyValue("--leaflet-left-offset"),
    ).toBe("10px");

    // Show the panel again
    setLeftPanelVisible(true);
    await flush();

    expect(
      document.documentElement.style.getPropertyValue("--leaflet-left-offset"),
    ).toBe("calc(var(--pb-panel-width) + 16px)");

    dispose();
  });

  it("does not create duplicate markers for the same entity on re-render", async () => {
    const { engine, renderer, markerManager } = createTestSetup();
    const createSpy = vi.spyOn(renderer, "createEntityMarker");

    let dispose!: () => void;
    createRoot((d) => {
      dispose = d;
      useRenderBridge(engine, renderer, markerManager);
      engine.loadRecording(makeManifest([unitDef({ id: 1 })]));
    });

    await flush();

    const countAfterInit = createSpy.mock.calls.length;
    expect(countAfterInit).toBe(1);

    // Seek to same-range frame -- entity still present, should NOT create again
    engine.seekTo(0);
    await flush();

    expect(createSpy.mock.calls.length).toBe(countAfterInit);

    dispose();
  });

  it("vehicle marker passes crew info with count and player names", async () => {
    const { engine, renderer, markerManager } = createTestSetup();
    const updateSpy = vi.spyOn(renderer, "updateEntityMarker");

    let dispose!: () => void;
    createRoot((d) => {
      dispose = d;
      useRenderBridge(engine, renderer, markerManager);
      engine.loadRecording(
        makeManifest([
          unitDef({ id: 1, name: "Driver" }),
          unitDef({ id: 2, name: "Gunner" }),
          vehicleDef({
            id: 50,
            name: "HMMWV",
            positions: [
              { position: [300, 400], direction: 90, alive: 1, crewIds: [1, 2] },
            ],
          }),
        ]),
      );
    });

    await flush();

    const vehicleCall = updateSpy.mock.calls.find(
      (call) => (call[1] as any).name === "HMMWV",
    );
    expect(vehicleCall).toBeDefined();
    const state = vehicleCall![1] as any;
    expect(state.name).toBe("HMMWV");
    expect(state.crew).toEqual({ count: 2, names: ["Driver", "Gunner"] });

    dispose();
  });

  it("vehicle with no crew passes crew info with zero count", async () => {
    const { engine, renderer, markerManager } = createTestSetup();
    const updateSpy = vi.spyOn(renderer, "updateEntityMarker");

    let dispose!: () => void;
    createRoot((d) => {
      dispose = d;
      useRenderBridge(engine, renderer, markerManager);
      engine.loadRecording(
        makeManifest([
          vehicleDef({
            id: 50,
            name: "HMMWV",
            positions: [
              { position: [300, 400], direction: 90, alive: 1 },
            ],
          }),
        ]),
      );
    });

    await flush();

    const vehicleCall = updateSpy.mock.calls.find(
      (call) => (call[1] as any).name === "HMMWV",
    );
    expect(vehicleCall).toBeDefined();
    const state = vehicleCall![1] as any;
    expect(state.name).toBe("HMMWV");
    expect(state.crew).toEqual({ count: 0, names: [] });

    dispose();
  });

  it("vehicle crew info updates when crew changes", async () => {
    const { engine, renderer, markerManager } = createTestSetup();
    const updateSpy = vi.spyOn(renderer, "updateEntityMarker");

    let dispose!: () => void;
    createRoot((d) => {
      dispose = d;
      useRenderBridge(engine, renderer, markerManager);
      engine.loadRecording(
        makeManifest(
          [
            unitDef({ id: 1, name: "Driver", startFrame: 0, endFrame: 50 }),
            unitDef({ id: 2, name: "Gunner", startFrame: 0, endFrame: 50 }),
            vehicleDef({
              id: 50,
              name: "HMMWV",
              startFrame: 0,
              endFrame: 50,
              positions: [
                { position: [300, 400], direction: 90, alive: 1, crewIds: [1] },
                { position: [300, 400], direction: 90, alive: 1, crewIds: [1, 2] },
              ],
            }),
          ],
          [],
          50,
        ),
      );
    });

    await flush();

    // Frame 0: only Driver in crew
    let vehicleCalls = updateSpy.mock.calls.filter(
      (call) => (call[1] as any).name === "HMMWV",
    );
    let lastState = vehicleCalls[vehicleCalls.length - 1]![1] as any;
    expect(lastState.crew).toEqual({ count: 1, names: ["Driver"] });

    // Seek to frame 1: both Driver and Gunner in crew
    engine.seekTo(1);
    await flush();

    vehicleCalls = updateSpy.mock.calls.filter(
      (call) => (call[1] as any).name === "HMMWV",
    );
    lastState = vehicleCalls[vehicleCalls.length - 1]![1] as any;
    expect(lastState.crew).toEqual({ count: 2, names: ["Driver", "Gunner"] });

    dispose();
  });

  it("vehicle crew info excludes AI (non-player) crew members from names", async () => {
    const { engine, renderer, markerManager } = createTestSetup();
    const updateSpy = vi.spyOn(renderer, "updateEntityMarker");

    let dispose!: () => void;
    createRoot((d) => {
      dispose = d;
      useRenderBridge(engine, renderer, markerManager);
      engine.loadRecording(
        makeManifest([
          unitDef({ id: 1, name: "PlayerDriver", isPlayer: true }),
          unitDef({ id: 2, name: "AIGunner", isPlayer: false }),
          unitDef({ id: 3, name: "PlayerCargo", isPlayer: true }),
          vehicleDef({
            id: 50,
            name: "HMMWV",
            positions: [
              { position: [300, 400], direction: 90, alive: 1, crewIds: [1, 2, 3] },
            ],
          }),
        ]),
      );
    });

    await flush();

    const vehicleCall = updateSpy.mock.calls.find(
      (call) => (call[1] as any).name === "HMMWV",
    );
    expect(vehicleCall).toBeDefined();
    const state = vehicleCall![1] as any;
    // Total crew count includes all (3), but only players are listed by name
    expect(state.crew).toEqual({ count: 3, names: ["PlayerDriver", "PlayerCargo"] });

    dispose();
  });

  it("vehicle with only AI crew has empty names list", async () => {
    const { engine, renderer, markerManager } = createTestSetup();
    const updateSpy = vi.spyOn(renderer, "updateEntityMarker");

    let dispose!: () => void;
    createRoot((d) => {
      dispose = d;
      useRenderBridge(engine, renderer, markerManager);
      engine.loadRecording(
        makeManifest([
          unitDef({ id: 1, name: "AIDriver", isPlayer: false }),
          unitDef({ id: 2, name: "AIGunner", isPlayer: false }),
          vehicleDef({
            id: 50,
            name: "HMMWV",
            positions: [
              { position: [300, 400], direction: 90, alive: 1, crewIds: [1, 2] },
            ],
          }),
        ]),
      );
    });

    await flush();

    const vehicleCall = updateSpy.mock.calls.find(
      (call) => (call[1] as any).name === "HMMWV",
    );
    expect(vehicleCall).toBeDefined();
    const state = vehicleCall![1] as any;
    expect(state.crew).toEqual({ count: 2, names: [] });

    dispose();
  });

  it("vehicle isPlayer reflects whether any crew member is a player", async () => {
    const { engine, renderer, markerManager } = createTestSetup();
    const updateSpy = vi.spyOn(renderer, "updateEntityMarker");

    let dispose!: () => void;
    createRoot((d) => {
      dispose = d;
      useRenderBridge(engine, renderer, markerManager);
      engine.loadRecording(
        makeManifest([
          unitDef({ id: 1, name: "PlayerDriver", isPlayer: true }),
          unitDef({ id: 2, name: "AIGunner", isPlayer: false }),
          vehicleDef({
            id: 50,
            name: "HMMWV",
            positions: [
              { position: [300, 400], direction: 90, alive: 1, crewIds: [1, 2] },
            ],
          }),
        ]),
      );
    });

    await flush();

    // Vehicle has a player crew member → isPlayer should be true
    const vehicleCall = updateSpy.mock.calls.find(
      (call) => (call[1] as any).name === "HMMWV",
    );
    expect(vehicleCall).toBeDefined();
    expect((vehicleCall![1] as any).isPlayer).toBe(true);

    dispose();
  });

  it("vehicle isPlayer is false when no crew member is a player", async () => {
    const { engine, renderer, markerManager } = createTestSetup();
    const updateSpy = vi.spyOn(renderer, "updateEntityMarker");

    let dispose!: () => void;
    createRoot((d) => {
      dispose = d;
      useRenderBridge(engine, renderer, markerManager);
      engine.loadRecording(
        makeManifest([
          unitDef({ id: 1, name: "AIDriver", isPlayer: false }),
          vehicleDef({
            id: 50,
            name: "HMMWV",
            positions: [
              { position: [300, 400], direction: 90, alive: 1, crewIds: [1] },
            ],
          }),
        ]),
      );
    });

    await flush();

    const vehicleCall = updateSpy.mock.calls.find(
      (call) => (call[1] as any).name === "HMMWV",
    );
    expect(vehicleCall).toBeDefined();
    expect((vehicleCall![1] as any).isPlayer).toBe(false);

    dispose();
  });

  it("sets hit flag on victim marker when hit event fires", async () => {
    const { engine, renderer, markerManager } = createTestSetup();
    const updateSpy = vi.spyOn(renderer, "updateEntityMarker");
    const pos = Array.from({ length: 6 }, () => ({
      position: [100, 200] as [number, number],
      direction: 0,
      alive: 1 as const,
    }));

    let dispose!: () => void;
    createRoot((d) => {
      dispose = d;
      useRenderBridge(engine, renderer, markerManager);
      engine.loadRecording(
        makeManifest(
          [
            unitDef({ id: 1, name: "Victim", startFrame: 0, endFrame: 50, positions: pos }),
            unitDef({ id: 2, name: "Shooter", startFrame: 0, endFrame: 50, positions: pos }),
          ],
          [hitEvent(5, 1, 2)],
          50,
        ),
      );
    });

    await flush();

    // At frame 0, no hit — hit should be false
    let victimCalls = updateSpy.mock.calls.filter(
      (call) => (call[1] as any).name === "Victim",
    );
    expect(victimCalls.length).toBeGreaterThan(0);
    expect((victimCalls[victimCalls.length - 1]![1] as any).hit).toBe(false);

    // Seek to hit frame
    engine.seekTo(5);
    await flush();

    victimCalls = updateSpy.mock.calls.filter(
      (call) => (call[1] as any).name === "Victim",
    );
    expect((victimCalls[victimCalls.length - 1]![1] as any).hit).toBe(true);

    dispose();
  });

  it("hit flash only active on the exact hit frame", async () => {
    const { engine, renderer, markerManager } = createTestSetup();
    const updateSpy = vi.spyOn(renderer, "updateEntityMarker");

    // Need enough positions so entities have snapshots at all tested frames (0-8)
    const pos = Array.from({ length: 10 }, () => ({
      position: [100, 200] as [number, number],
      direction: 0,
      alive: 1 as const,
    }));

    let dispose!: () => void;
    createRoot((d) => {
      dispose = d;
      useRenderBridge(engine, renderer, markerManager);
      engine.loadRecording(
        makeManifest(
          [
            unitDef({ id: 1, name: "Victim", startFrame: 0, endFrame: 50, positions: pos }),
            unitDef({ id: 2, name: "Shooter", startFrame: 0, endFrame: 50, positions: pos }),
          ],
          [hitEvent(5, 1, 2)],
          50,
        ),
      );
    });

    await flush();

    // Seek to hit frame — hit is active
    engine.seekTo(5);
    await flush();

    let victimCalls = updateSpy.mock.calls.filter(
      (call) => (call[1] as any).name === "Victim",
    );
    expect((victimCalls[victimCalls.length - 1]![1] as any).hit).toBe(true);

    // Next frame — hit is no longer active (canvas layer handles visual duration)
    engine.seekTo(6);
    await flush();

    victimCalls = updateSpy.mock.calls.filter(
      (call) => (call[1] as any).name === "Victim",
    );
    expect((victimCalls[victimCalls.length - 1]![1] as any).hit).toBe(false);

    dispose();
  });

  it("hit flash not shown when seeking far from hit frame", async () => {
    const { engine, renderer, markerManager } = createTestSetup();
    const updateSpy = vi.spyOn(renderer, "updateEntityMarker");

    let dispose!: () => void;
    createRoot((d) => {
      dispose = d;
      useRenderBridge(engine, renderer, markerManager);
      engine.loadRecording(
        makeManifest(
          [
            unitDef({ id: 1, name: "Victim", startFrame: 0, endFrame: 50 }),
            unitDef({ id: 2, name: "Shooter", startFrame: 0, endFrame: 50 }),
          ],
          [hitEvent(5, 1, 2)],
          50,
        ),
      );
    });

    await flush();

    // Seek to frame 0 — well before the hit at frame 5
    engine.seekTo(0);
    await flush();

    let victimCalls = updateSpy.mock.calls.filter(
      (call) => (call[1] as any).name === "Victim",
    );
    expect((victimCalls[victimCalls.length - 1]![1] as any).hit).toBe(false);

    // Seek past the flash window — frame 8 is outside [5, 7]
    engine.seekTo(8);
    await flush();

    victimCalls = updateSpy.mock.calls.filter(
      (call) => (call[1] as any).name === "Victim",
    );
    expect((victimCalls[victimCalls.length - 1]![1] as any).hit).toBe(false);

    dispose();
  });

  it("vehicle passes raw names without HTML escaping", async () => {
    const { engine, renderer, markerManager } = createTestSetup();
    const updateSpy = vi.spyOn(renderer, "updateEntityMarker");

    let dispose!: () => void;
    createRoot((d) => {
      dispose = d;
      useRenderBridge(engine, renderer, markerManager);
      engine.loadRecording(
        makeManifest([
          unitDef({ id: 1, name: "<script>alert(1)</script>" }),
          vehicleDef({
            id: 50,
            name: "Tank & <APC>",
            positions: [
              { position: [300, 400], direction: 90, alive: 1, crewIds: [1] },
            ],
          }),
        ]),
      );
    });

    await flush();

    const vehicleCall = updateSpy.mock.calls.find(
      (call) => (call[1] as any).name === "Tank & <APC>",
    );
    expect(vehicleCall).toBeDefined();
    const state = vehicleCall![1] as any;
    // Raw names passed through — renderer handles escaping
    expect(state.name).toBe("Tank & <APC>");
    expect(state.crew.names).toEqual(["<script>alert(1)</script>"]);

    dispose();
  });

  it("populates sorted crew members with resolved vehicle roles for v2 recordings", async () => {
    const { engine, renderer, markerManager } = createTestSetup();
    const updateSpy = vi.spyOn(renderer, "updateEntityMarker");

    let dispose!: () => void;
    createRoot((d) => {
      dispose = d;
      useRenderBridge(engine, renderer, markerManager);
      engine.loadRecording(
        makeManifest([
          unitDef({
            id: 1,
            name: "Pax",
            positions: [{ position: [300, 400], direction: 0, alive: 1, isInVehicle: true, vehicleRole: "cargo" }],
          }),
          unitDef({
            id: 2,
            name: "Loader",
            role: "Tank Loader",
            positions: [{ position: [300, 400], direction: 0, alive: 1, isInVehicle: true, vehicleRole: "Turret" }],
          }),
          unitDef({
            id: 3,
            name: "Gunner",
            positions: [{ position: [300, 400], direction: 0, alive: 1, isInVehicle: true, vehicleRole: "gunner" }],
          }),
          unitDef({
            id: 4,
            name: "Cmd",
            positions: [{ position: [300, 400], direction: 0, alive: 1, isInVehicle: true, vehicleRole: "commander" }],
          }),
          unitDef({
            id: 5,
            name: "Driver",
            positions: [{ position: [300, 400], direction: 0, alive: 1, isInVehicle: true, vehicleRole: "driver" }],
          }),
          unitDef({
            id: 6,
            name: "NoRole",
            positions: [{ position: [300, 400], direction: 0, alive: 1, isInVehicle: true }],
          }),
          vehicleDef({
            id: 50,
            name: "M1A2",
            positions: [
              { position: [300, 400], direction: 90, alive: 1, crewIds: [1, 2, 3, 4, 5, 6] },
            ],
          }),
        ]),
      );
    });

    await flush();

    const vehicleCalls = updateSpy.mock.calls.filter(
      (call) => (call[1] as any).name === "M1A2",
    );
    const lastState = vehicleCalls[vehicleCalls.length - 1]![1] as any;
    expect(lastState.crew).toEqual({
      count: 6,
      names: ["Driver", "Cmd", "Gunner", "Loader", "Pax", "NoRole"],
      members: [
        { name: "Driver", role: "driver" },
        { name: "Cmd", role: "commander" },
        { name: "Gunner", role: "gunner" },
        { name: "Loader", role: "loader" },
        { name: "Pax", role: "passenger" },
        { name: "NoRole" },
      ],
    });

    dispose();
  });

  it("resolves Turret seats consistently in chunked v2 playback when entity.role and chunk state.role differ", async () => {
    const { engine, renderer, markerManager } = createTestSetup();
    const updateSpy = vi.spyOn(renderer, "updateEntityMarker");

    const chunk: ChunkData = {
      entities: new Map([
        // Manifest role is specific ("Tank Loader"), chunk per-frame role is generic ("Man")
        [1, [{ position: [300, 400], direction: 0, alive: 1, isInVehicle: true, role: "Man", vehicleRole: "Turret" }]],
        // Manifest role is generic ("Crewman"), chunk per-frame role is specific ("Tank Loader")
        [2, [{ position: [300, 400], direction: 0, alive: 1, isInVehicle: true, role: "Tank Loader", vehicleRole: "Turret" }]],
        // Both roles are generic -> defaults to gunner
        [3, [{ position: [300, 400], direction: 0, alive: 1, isInVehicle: true, role: "Man", vehicleRole: "Turret" }]],
        [50, [{ position: [300, 400], direction: 90, alive: 1, crewIds: [1, 2, 3] }]],
      ]),
    };
    const chunkManager = {
      loadManifest: vi.fn(),
      loadChunk: vi.fn().mockResolvedValue(chunk),
      ensureLoaded: vi.fn().mockResolvedValue(undefined),
      getChunkForFrame: vi.fn().mockReturnValue(chunk),
      cachedChunks: () => [[0, chunk]],
      clear: vi.fn(),
      getManifest: vi.fn().mockReturnValue(null),
      setCallbacks: vi.fn(),
      loadPlayerSnapshots: vi.fn().mockResolvedValue([]),
    } as unknown as ChunkManager;

    let dispose!: () => void;
    createRoot((d) => {
      dispose = d;
      useRenderBridge(engine, renderer, markerManager);
      engine.loadRecording(
        {
          ...makeManifest([
            unitDef({ id: 1, name: "LoaderFromManifest", role: "Tank Loader", positions: undefined }),
            unitDef({ id: 2, name: "LoaderFromChunk", role: "Crewman", positions: undefined }),
            unitDef({ id: 3, name: "TurretGunner", role: "Rifleman", positions: undefined }),
            vehicleDef({ id: 50, name: "Abrams", positions: undefined }),
          ]),
          version: 2,
        },
        chunkManager,
      );
    });

    await flush();

    const vehicleCalls = updateSpy.mock.calls.filter(
      (call) => (call[1] as any).name === "Abrams",
    );
    const lastState = vehicleCalls[vehicleCalls.length - 1]![1] as any;
    expect(lastState.crew).toEqual({
      count: 3,
      names: ["TurretGunner", "LoaderFromManifest", "LoaderFromChunk"],
      members: [
        { name: "TurretGunner", role: "gunner" },
        { name: "LoaderFromManifest", role: "loader" },
        { name: "LoaderFromChunk", role: "loader" },
      ],
    });

    dispose();
  });

  it("propagates crew firedBearing and vehicle turret/engine metadata onto vehicle markers", async () => {
    const { engine, renderer, markerManager } = createTestSetup();
    const updateSpy = vi.spyOn(renderer, "updateEntityMarker");

    let dispose!: () => void;
    createRoot((d) => {
      dispose = d;
      useRenderBridge(engine, renderer, markerManager);
      engine.loadRecording(
        makeManifest([
          unitDef({
            id: 1,
            name: "Gunner",
            positions: [{ position: [100, 100], direction: 0, alive: 1, isInVehicle: true }],
            framesFired: [[0, [200, 100]]], // due East -> 90 deg bearing
          }),
          vehicleDef({
            id: 50,
            name: "Tank",
            type: "tank",
            positions: [
              {
                position: [100, 100],
                direction: 0,
                alive: 1,
                crewIds: [1],
                engineOn: true,
                turretAzimuth: 88,
                turretElevation: 5,
              },
            ],
          }),
        ]),
      );
    });

    await flush();

    const vehicleCalls = updateSpy.mock.calls.filter(
      (call) => (call[1] as any).name === "Tank",
    );
    const lastState = vehicleCalls[vehicleCalls.length - 1]![1] as any;
    expect(lastState.fired).toBe(true);
    expect(lastState.firedBearing).toBeCloseTo(90, 3);
    expect(lastState.engineOn).toBe(true);
    expect(lastState.turretAzimuth).toBe(88);
    expect(lastState.turretElevation).toBe(5);

    dispose();
  });

  it("derives soldier stance from staminaSnapshot when per-frame stance is absent and subscribes to playerSnapshotsVersion in 3D mode", async () => {
    const { engine, renderer, markerManager } = createTestSetup();
    (renderer as unknown as { is3DMode: () => boolean }).is3DMode = () => true;
    const updateSpy = vi.spyOn(renderer, "updateEntityMarker");

    let dispose!: () => void;
    createRoot((d) => {
      dispose = d;
      useRenderBridge(engine, renderer, markerManager);
      engine.loadRecording(
        makeManifest(
          [
            unitDef({
              id: 1,
              name: "Croucher",
              positions: [{ position: [100, 100], direction: 0, alive: 1 }],
            }),
            unitDef({
              id: 2,
              name: "Proner",
              positions: [{ position: [110, 100], direction: 0, alive: 1 }],
            }),
          ],
          [
            {
              frameNum: 0,
              type: "staminaSnapshot",
              payload: { unitId: 1, vanilla: { stance: 2 } },
            },
            {
              frameNum: 0,
              type: "staminaSnapshot",
              payload: { unitId: 2, vanilla: { stance: 3 } },
            },
          ],
        ),
      );
    });

    await flush();

    const crouchCalls = updateSpy.mock.calls.filter((c) => (c[1] as any).name === "Croucher");
    const proneCalls = updateSpy.mock.calls.filter((c) => (c[1] as any).name === "Proner");
    expect((crouchCalls[crouchCalls.length - 1]![1] as any).stance).toBe("CROUCH");
    expect((proneCalls[proneCalls.length - 1]![1] as any).stance).toBe("PRONE");

    dispose();
  });

  it("propagates grenade throws (frag + smoke) and rocket launcher launches from projectile markers and v2 firedMeta", async () => {
    const { engine, renderer, markerManager } = createTestSetup();
    const updateSpy = vi.spyOn(renderer, "updateEntityMarker");

    let dispose!: () => void;
    createRoot((d) => {
      dispose = d;
      useRenderBridge(engine, renderer, markerManager);
      markerManager.loadMarkers([
        {
          shape: "ICON",
          type: "magIcons/gear_smokegrenade_white_ca.paa",
          text: "M18 Smoke",
          side: "GLOBAL",
          color: "FFFFFF",
          positions: [[0, [100, 100], 0, 1]],
          player: 1,
          alpha: 1,
          startFrame: 0,
          endFrame: 5,
        },
        {
          shape: "ICON",
          type: "magIcons/rhs_rpg7_PG7VL_mag_ca.paa",
          text: "RPG-7 PG-7VL",
          side: "GLOBAL",
          color: "FFFFFF",
          positions: [[0, [110, 100], 0, 1]],
          player: 2,
          alpha: 1,
          startFrame: 0,
          endFrame: 3,
        },
      ]);
      engine.loadRecording(
        makeManifest([
          unitDef({
            id: 1,
            name: "Grens",
            positions: [{ position: [100, 100], direction: 0, alive: 1 }],
          }),
          unitDef({
            id: 2,
            name: "AT",
            positions: [{ position: [110, 100], direction: 0, alive: 1 }],
            framesFired: [[0, [250, 100]]],
          }),
          unitDef({
            id: 3,
            name: "V2AT",
            positions: [{ position: [120, 100], direction: 0, alive: 1 }],
            framesFired: [[0, [250, 100], "launch_MRAWS_green_F", "MRAWS_HEAT_F"]],
          }),
        ]),
      );
    });

    await flush();

    const gCalls = updateSpy.mock.calls.filter((c) => (c[1] as any).name === "Grens");
    const atCalls = updateSpy.mock.calls.filter((c) => (c[1] as any).name === "AT");
    const v2AtCalls = updateSpy.mock.calls.filter((c) => (c[1] as any).name === "V2AT");
    const gState = gCalls[gCalls.length - 1]![1] as any;
    const atState = atCalls[atCalls.length - 1]![1] as any;
    const v2AtState = v2AtCalls[v2AtCalls.length - 1]![1] as any;
    expect(gState.grenadeThrown).toBe(true);
    expect(gState.launcherFired).toBe(false);
    expect(atState.launcherFired).toBe(true);
    expect(atState.fired).toBe(false);
    expect(v2AtState.launcherFired).toBe(true);

    // Same-frame rerun (e.g. player sidecar load or trajectoryMode toggle) MUST NOT re-emit
    // fired/grenadeThrown/launcherFired so animations never replay on the same recording frame.
    const callsBeforeRerun = updateSpy.mock.calls.length;
    setTrajectoryMode("simple");
    await flush();
    const rerunCalls = updateSpy.mock.calls.slice(callsBeforeRerun);
    expect(rerunCalls.length).toBeGreaterThan(0);
    for (const [, st] of rerunCalls) {
      expect((st as any).fired).toBe(false);
      expect((st as any).grenadeThrown).toBe(false);
      expect((st as any).launcherFired).toBe(false);
    }
    setTrajectoryMode("advanced");

    dispose();
  });
});
