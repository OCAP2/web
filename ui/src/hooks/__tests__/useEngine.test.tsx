import { describe, it, expect } from "vitest";
import { render, renderHook } from "@solidjs/testing-library";
import { killedEvent, makeManifest, unitDef } from "../../pages/recording-playback/__tests__/testHelpers";
import { PlaybackEngine } from "../../playback/engine";
import { MockRenderer } from "../../renderers/mockRenderer";
import { EngineProvider, useEngine, useFactionPopulation } from "../useEngine";

function createEngine(): PlaybackEngine {
  return new PlaybackEngine(new MockRenderer());
}

describe("useEngine", () => {
  it("throws when used outside EngineProvider", () => {
    expect(() => {
      renderHook(() => useEngine());
    }).toThrow("useEngine must be used within an EngineProvider");
  });

  it("returns engine instance when inside EngineProvider", () => {
    const engine = createEngine();
    const { result } = renderHook(() => useEngine(), {
      wrapper: (props) => (
        <EngineProvider engine={engine}>{props.children}</EngineProvider>
      ),
    });
    expect(result).toBe(engine);
  });

  it("EngineProvider passes engine to children", () => {
    const engine = createEngine();
    let receivedEngine: PlaybackEngine | undefined;

    render(
      () => (
        <EngineProvider engine={engine}>
          {(() => {
            receivedEngine = useEngine();
            return <div />;
          })()}
        </EngineProvider>
      ),
    );

    expect(receivedEngine).toBe(engine);
  });
});

it("requires an EngineProvider for faction population", () => {
  expect(() => renderHook(() => useFactionPopulation())).toThrow(
    "useFactionPopulation must be used within an EngineProvider",
  );
});

it("retains a body observed without a death event and resets the count on reload", () => {
  const engine = createEngine();
  const dead = { position: [1, 2] as [number, number], direction: 0, alive: 0 as const };
  engine.loadRecording(makeManifest([unitDef({ startFrame: 1, positions: [dead] })]));
  const snapshot = engine.entitySnapshots;
  Object.defineProperty(engine, "entitySnapshots", { value: () => {
    const current = snapshot();
    const unit = current.get(1);
    return unit ? new Map([[1, { ...unit, side: null }]]) : current;
  } });
  // Simulate a chunk-only body whose position history isn't available at load.
  const unit = engine.entityManager.getEntity(1)!;
  unit.positions = null;
  const { result, cleanup } = renderHook(() => useFactionPopulation(), {
    wrapper: (props) => <EngineProvider engine={engine}>{props.children}</EngineProvider>,
  });
  try {
    unit.positions = [dead];
    engine.seekTo(1);
    expect(result.counts().get("WEST")?.deaths).toBe(1);
    engine.seekTo(2);
    expect(result.counts().get("WEST")).toEqual({ alive: 0, dead: 0, deaths: 1, spawned: 1 });
    engine.seekTo(0);
    expect(result.counts().get("WEST")?.deaths).toBe(0);
    engine.loadRecording(makeManifest([unitDef()], [killedEvent(0, 1, 1)]));
    const event = engine.eventManager.getAll()[0];
    Object.assign(event, { victimSide: undefined });
    engine.seekTo(1);
    expect(result.counts().get("WEST")?.deaths).toBe(1);
    engine.loadRecording(makeManifest([unitDef()]));
    expect(result.counts().get("WEST")?.deaths).toBe(0);
  } finally {
    cleanup();
    engine.dispose();
  }
});

it("updates same-sized side overrides when units switch factions", () => {
  const engine = createEngine();
  engine.loadRecording(makeManifest([unitDef({ endFrame: 2, positions: [
    { position: [0, 0], direction: 0, alive: 1, side: "EAST" },
    { position: [1, 1], direction: 0, alive: 1, side: "GUER" },
    { position: [2, 2], direction: 0, alive: 0 },
  ] })], [], 2));
  const snapshot = engine.entitySnapshots;
  Object.defineProperty(engine, "entitySnapshots", { value: () => {
    const current = snapshot();
    const unit = current.get(1);
    return unit?.alive === 0 ? new Map([[1, { ...unit, side: null }]]) : current;
  } });
  const { result, cleanup } = renderHook(() => useFactionPopulation(), {
    wrapper: (props) => <EngineProvider engine={engine}>{props.children}</EngineProvider>,
  });
  try {
    expect(result.sideOverrides().get(1)).toBe("EAST");
    engine.seekTo(1);
    expect(result.sideOverrides().get(1)).toBe("GUER");
    engine.seekTo(2);
    expect(result.sideOverrides().size).toBe(0);
    expect(result.counts().get("WEST")).toEqual({ alive: 0, dead: 1, deaths: 1, spawned: 1 });
  } finally {
    cleanup();
    engine.dispose();
  }
});
