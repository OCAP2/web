import { describe, it, expect } from "vitest";
import { render, renderHook } from "@solidjs/testing-library";
import type { ApiClient } from "../../data/apiClient";
import { ChunkManager } from "../../data/chunkManager";
import { ProtobufDecoderV2 } from "../../data/decoders/protobufDecoderV2";
import { Chunk, Manifest, Side } from "../../data/decoders/generated/v2/ocap_v2";
import { killedEvent, makeManifest, makeTestChunks, unitDef } from "../../pages/recording-playback/__tests__/testHelpers";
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

it.each([false, true])("counts the original native spawn through a reconnect gap (dead: %s)", async dead => {
  const engine = createEngine();
  const buffer = (data: Uint8Array) => new Uint8Array(data).buffer;
  const sample = (lifestate: number) => ({ id: 1, position: { x: 1, y: 2 }, lifestate });
  const chunks = new ChunkManager(new ProtobufDecoderV2(), {
    getManifest: async () => buffer(Manifest.encode(Manifest.fromPartial({
      version: 2, frameCount: 30, chunkSize: 10, chunkCount: 3, captureDelayMs: 1000,
      soldiers: [
        { id: 1, name: "Scout", side: Side.SIDE_WEST, startFrame: 20, endFrame: 6 },
        { id: 2, name: "Guard", side: Side.SIDE_EAST, startFrame: 4, endFrame: 6 },
      ],
    })).finish()),
    getChunk: async (_name: string, index: number) => buffer(Chunk.encode(Chunk.fromPartial({
      index, startFrame: index * 10, frameCount: 10,
      frames: index === 0 ? [
        { frameNum: 2, soldiers: [sample(1)] },
        { frameNum: 5, soldiers: [sample(dead ? 0 : 1), { ...sample(1), id: 2 }] },
      ] : index === 2 ? [{ frameNum: 20, soldiers: [sample(1)] }] : [],
    })).finish()),
  } as unknown as ApiClient);
  const manifest = await chunks.loadManifest("synthetic-reconnect");
  await chunks.loadChunk(2);
  await chunks.loadChunk(1);
  engine.loadRecording(manifest, chunks);
  const { result, cleanup } = renderHook(() => useFactionPopulation(), {
    wrapper: (props) => <EngineProvider engine={engine}>{props.children}</EngineProvider>,
  });
  const counts = () => result.counts().get("WEST");
  try {
    engine.seekTo(12);
    expect(counts()?.spawned).toBe(0);
    await chunks.loadChunk(0);
    expect(counts()).toEqual({ alive: 0, dead: 0, deaths: Number(dead), spawned: 1 });
    engine.seekTo(5);
    expect(counts()).toEqual({ alive: Number(!dead), dead: Number(dead), deaths: Number(dead), spawned: 1 });
    engine.seekTo(12);
    expect(counts()?.spawned).toBe(1);
    engine.seekTo(1);
    expect(counts()).toEqual({ alive: 0, dead: 0, deaths: 0, spawned: 0 });
    engine.seekTo(2);
    expect(counts()?.spawned).toBe(1);
    // A late first sample must not postpone a valid manifest start.
    expect(result.counts().get("EAST")?.spawned).toBe(0);
    engine.seekTo(4);
    expect(result.counts().get("EAST")?.spawned).toBe(1);
    engine.seekTo(20);
    expect(counts()?.spawned).toBe(1);
  } finally {
    cleanup();
    engine.dispose();
  }
});

it("retains the earliest eventless casualty across out-of-order loads, eviction and rewind", async () => {
  const engine = createEngine();
  const dead = { position: [1, 2] as [number, number], direction: 0, alive: 0 as const };
  const manifest = {
    ...makeManifest([unitDef({ endFrame: 5, positions: undefined })], [], 9),
    chunkSize: 2, chunkCount: 5,
  };
  const chunks = await makeTestChunks(manifest, [
    { entities: new Map([[1, [{ ...dead, alive: 1 }, dead]]]) },
    { entities: new Map([[1, [{ ...dead, side: "EAST" }]]]) },
    { entities: new Map([[1, [dead]]]) },
    { entities: new Map() },
    { entities: new Map() },
  ]);
  engine.loadRecording(manifest, chunks);
  const { result, cleanup } = renderHook(() => useFactionPopulation(), {
    wrapper: (props) => <EngineProvider engine={engine}>{props.children}</EngineProvider>,
  });
  try {
    engine.seekTo(8);
    await chunks.loadChunk(4);
    expect(result.counts().get("WEST")?.deaths).toBe(0);
    await chunks.loadChunk(1);
    expect(result.counts().get("EAST")?.deaths).toBe(1);
    await chunks.loadChunk(0);
    expect(result.counts().has("EAST")).toBe(false);
    await chunks.loadChunk(2);
    await chunks.loadChunk(3);
    await chunks.loadChunk(4);
    expect(chunks.getChunkForFrame(1)).toBeNull();
    expect(engine.currentFrame()).toBe(8);
    expect(result.counts().get("WEST")).toEqual({ alive: 0, dead: 0, deaths: 1, spawned: 1 });
    engine.seekTo(1);
    expect(result.counts().get("WEST")?.deaths).toBe(1);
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
