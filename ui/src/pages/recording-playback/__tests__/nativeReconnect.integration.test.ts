import { expect, it, vi } from "vitest";
import type { ApiClient } from "../../../data/apiClient";
import { Chunk, Manifest, Side } from "../../../data/decoders/generated/v2/ocap_v2";
import { PlaybackEngine } from "../../../playback/engine";
import { HitKilledEvent } from "../../../playback/events/hitKilledEvent";
import { MarkerManager } from "../../../playback/markerManager";
import { MockRenderer } from "../../../renderers/mockRenderer";
import { loadRecording } from "../loadRecording";

it.each([
  { explicitBreak: false, startFrame: 0 },
  { explicitBreak: true, startFrame: 0 },
  { explicitBreak: false, startFrame: 20 },
])("renders and classifies a historical reconnect (start %s, explicit break %s)", async ({ explicitBreak, startFrame }) => {
  const buffer = (data: Uint8Array) => new Uint8Array(data).buffer;
  const manifest = Manifest.fromPartial({
    version: 2, frameCount: 30, chunkSize: 10, chunkCount: 3, captureDelayMs: 1000,
    soldiers: [
      { id: 1, name: "Shooter", side: Side.SIDE_WEST, startFrame, endFrame: 6, isPlayer: true },
      { id: 2, name: "Target", side: Side.SIDE_WEST, startFrame: 0, endFrame: 29 },
    ],
    vehicles: [{ id: 3, name: "Retired vehicle", vehicleClass: "car", startFrame: 0, endFrame: 6 }],
    events: [7, 25].map((frameNum) => ({
      frameNum, hit: { shooterSoldierId: 1, victimSoldierId: 2, weaponName: "Test rifle" },
    })),
  });
  const state = (id: number, side: string) => ({ id, side, lifestate: 1, position: { x: 5, y: 10 } });
  const getChunk = vi.fn(async (_filename: string, index: number) => buffer(Chunk.encode(Chunk.fromPartial({
    index, startFrame: index * 10, frameCount: 10,
    frames: [
      {
        frameNum: index * 10,
        soldiers: [
          state(2, "WEST"),
          ...(index === 0 ? [state(1, "WEST")] : index === 2 ? [state(1, "EAST")] : []),
        ],
        vehicles: index === 0 || index === 2 ? [{ id: 3, alive: true }] : [],
      },
      ...(index === 0 && explicitBreak ? [{ frameNum: 7, soldiers: [{ id: 1 }] }] : []),
    ],
  })).finish()));
  const api = {
    getWorldConfig: async () => ({ worldName: "altis", worldSize: 30720, minZoom: 0, maxZoom: 6 }),
    getManifest: async () => buffer(Manifest.encode(manifest).finish()),
    getChunk,
  } as unknown as ApiClient;
  const renderer = new MockRenderer();
  const engine = new PlaybackEngine(renderer);
  try {
    await loadRecording(api, engine, new MarkerManager(renderer), {
      id: "1", filename: "synthetic-reconnect", worldName: "altis", missionName: "Reconnect",
      date: "2026-01-01", missionDuration: 30, storageFormat: "protobuf", schemaVersion: 2,
    });
    engine.seekTo(6);
    expect(engine.entitySnapshots().get(1)?.side).toBe("WEST");

    engine.seekTo(7);
    expect(engine.getStateAt(1, 7)).toBeNull();
    expect(engine.entitySnapshots().has(1)).toBe(false);
    engine.seekTo(15);
    await vi.waitFor(() => expect(engine.getStateAt(2, 15)).not.toBeNull());
    expect(engine.entitySnapshots().has(1)).toBe(false);

    engine.seekTo(25);
    await vi.waitFor(() => expect(engine.entitySnapshots().get(1)?.side).toBe("EAST"));
    expect(engine.getStateAt(1, 25)?.side).toBe("EAST");
    expect(engine.entitySnapshots().has(3)).toBe(false);
    const hits = engine.eventManager.getAll().filter((event) => event instanceof HitKilledEvent);
    expect(hits[0].causerSide).toBe("WEST");
    const hit = hits[1];
    expect(hit?.causerSide).toBe("EAST");
    expect(hit?.victimSide).toBe("WEST");
    expect(hit?.isFriendlyFire()).toBe(false);
    const sides = new Map<number, string | undefined>();
    await engine.visitAllFrames((start, end, read) => {
      for (const frame of [6, 7, 15, 20, 25]) {
        if (frame >= start && frame <= end) sides.set(frame, read(1, frame)?.side);
      }
    });
    expect([...sides.values()]).toEqual(["WEST", undefined, undefined, "EAST", "EAST"]);
  } finally {
    engine.dispose();
  }
});
