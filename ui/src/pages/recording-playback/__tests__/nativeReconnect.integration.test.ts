import { expect, it, vi } from "vitest";
import type { ApiClient } from "../../../data/apiClient";
import { Chunk, Manifest, Side } from "../../../data/decoders/generated/v2/ocap_v2";
import { PlaybackEngine } from "../../../playback/engine";
import { HitKilledEvent } from "../../../playback/events/hitKilledEvent";
import { MarkerManager } from "../../../playback/markerManager";
import { MockRenderer } from "../../../renderers/mockRenderer";
import { buildPopulationSamples } from "../fpsDiagnostics";
import { loadRecording } from "../loadRecording";
import { buildMovementStats } from "../movement";
import { buildOrbat } from "../orbat";

it.each([
  { explicitBreak: false, startFrame: 0 },
  { explicitBreak: true, startFrame: 0 },
  { explicitBreak: false, startFrame: 20 },
])("renders and classifies a historical reconnect (start %s, explicit break %s)", async ({ explicitBreak, startFrame }) => {
  const buffer = (data: Uint8Array) => new Uint8Array(data).buffer;
  const manifest = Manifest.fromPartial({
    version: 2, frameCount: 30, chunkSize: 10, chunkCount: 3, captureDelayMs: 1000,
    soldiers: [
      { id: 1, name: "Shooter", side: Side.SIDE_WEST, groupName: "Alpha", startFrame, endFrame: 6, isPlayer: true },
      { id: 2, name: "Target", side: Side.SIDE_WEST, groupName: "Bravo", startFrame: 0, endFrame: 29 },
    ],
    vehicles: [{ id: 3, name: "Retired vehicle", vehicleClass: "car", startFrame: 0, endFrame: 6 }],
    events: [7, 25].map((frameNum) => ({
      frameNum, hit: { shooterSoldierId: 1, victimSoldierId: 2, weaponName: "Test rifle" },
    })),
  });
  const state = (id: number, side: string, x = 5, isPlayer = false) => ({
    id, side, lifestate: 1, isPlayer, groupName: id === 1 ? "Alpha" : "Bravo", position: { x, y: 10 },
  });
  const getChunk = vi.fn(async (_filename: string, index: number) => buffer(Chunk.encode(Chunk.fromPartial({
    index, startFrame: index * 10, frameCount: 10,
    frames: [
      {
        frameNum: index * 10,
        soldiers: [
          state(2, "WEST", 50, false),
          ...(index === 0 ? [state(1, "WEST", 5, true)] : index === 2 ? [state(1, "EAST", 50, true)] : []),
        ],
        vehicles: index === 0 || index === 2 ? [{ id: 3, alive: true }] : [],
      },
      ...(index === 0 ? [{ frameNum: 5, soldiers: [state(1, "WEST", 10, true)] }] : []),
      ...(index === 2 ? [{ frameNum: 25, soldiers: [state(1, "EAST", 55, true)] }] : []),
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
    expect(buildOrbat(engine, "WEST", 6).flatMap((g) => g.members.map((m) => m.unitId))).toEqual([1]);

    engine.seekTo(7);
    expect(engine.getStateAt(1, 7)).toBeNull();
    expect(engine.entitySnapshots().has(1)).toBe(false);
    expect(buildOrbat(engine, "WEST", 7)).toEqual([]);
    engine.seekTo(15);
    await vi.waitFor(() => expect(engine.getStateAt(2, 15)).not.toBeNull());
    expect(engine.entitySnapshots().has(1)).toBe(false);
    expect(buildOrbat(engine, "WEST", 15)).toEqual([]);

    engine.seekTo(25);
    await vi.waitFor(() => expect(engine.entitySnapshots().get(1)?.side).toBe("EAST"));
    expect(engine.getStateAt(1, 25)?.side).toBe("EAST");
    expect(engine.entitySnapshots().has(3)).toBe(false);
    expect(buildOrbat(engine, "EAST", 25).flatMap((g) => g.members.map((m) => m.unitId))).toEqual([1]);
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

    // Replay analysis consumers (FPS population and movement) apply the same
    // sample-based lifespan rule across both stints and exclude the gap.
    const population = await buildPopulationSamples(engine, [6, 7, 15, 25]);
    expect(population.map((s) => s.players)).toEqual([1, 0, 0, 1]);
    const movement = await buildMovementStats(engine, { step: 5 });
    expect(movement).toHaveLength(1);
    expect(movement[0].unitId).toBe(1);
    expect(movement[0].trackedFrames).toBe(4);
    expect(Math.round(movement[0].total)).toBe(10);
  } finally {
    engine.dispose();
  }
});
