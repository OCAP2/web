import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { PlaybackEngine } from "../engine";
import { MockRenderer } from "../../renderers/mockRenderer";
import type { Manifest, EntityDef, EntityState, ChunkData, EventDef } from "../../data/types";
import type { ChunkManager } from "../../data/chunkManager";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeManifest(overrides: Partial<Manifest> = {}): Manifest {
  return {
    version: 1,
    worldName: "Altis",
    missionName: "Test Mission",
    endFrame: 99,
    chunkSize: 300,
    captureDelayMs: 1000,
    chunkCount: 1,
    entities: [],
    events: [],
    markers: [],
    times: [],
    ...overrides,
  };
}

function makeEntityDef(overrides: Partial<EntityDef> = {}): EntityDef {
  return {
    id: 1,
    type: "man",
    name: "Rifleman",
    side: "WEST",
    groupName: "Alpha",
    isPlayer: true,
    startFrame: 0,
    endFrame: 99,
    ...overrides,
  };
}

function makeChunkData(
  entities: Map<number, Array<{ position: [number, number]; direction: number; alive: 0 | 1 | 2; isInVehicle?: boolean; name?: string }>>,
): ChunkData {
  return { entities } as ChunkData;
}

/**
 * Create a mock ChunkManager that returns pre-configured chunk data.
 */
function makeMockChunkManager(chunkData: ChunkData | null = null): ChunkManager {
  return {
    loadManifest: vi.fn(),
    loadChunk: vi.fn(),
    ensureLoaded: vi.fn().mockResolvedValue(undefined),
    getChunkForFrame: vi.fn().mockReturnValue(chunkData),
    cachedChunks: () => chunkData ? [[0, chunkData]] : [],
    clear: vi.fn(),
    getManifest: vi.fn().mockReturnValue(null),
    setCallbacks: vi.fn(),
    loadPlayerSnapshots: vi.fn().mockResolvedValue([]),
  } as unknown as ChunkManager;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("PlaybackEngine", () => {
  let engine: PlaybackEngine;
  let renderer: MockRenderer;

  beforeEach(() => {
    vi.useFakeTimers();
    // Stub rAF to 1ms interval so existing timing values work precisely.
    // In production, rAF fires at ~16ms (paint-aligned). In tests, 1ms
    // avoids rounding issues (e.g., advanceTimersByTime(1000) for interval=1000).
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      return setTimeout(() => cb(performance.now()), 1) as unknown as number;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      clearTimeout(id);
    });
    renderer = new MockRenderer();
    engine = new PlaybackEngine(renderer);
  });

  afterEach(() => {
    engine.dispose();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  // ─── Historical reads (trails, ORBAT, vehicle strips, distance) ───
  //
  // These two are the seam every whole-mission feature sits on, and the failure
  // they guard against is silent: code written against `entity.positions` works
  // on a JSON recording and returns nothing on a chunked one, which reads as
  // "this player never moved" rather than as an error.

  it.each([0, 1, 2])("matches crew self-deaths to the same-frame attacker for format %i", (version) => {
    const state = { position: [1, 2] as [number, number], direction: 0, alive: 0 as const };
    const crew = { ...state, isInVehicle: true };
    const car = { ...state, crewIds: [1, 3] };
    const entities = [
      makeEntityDef({ id: 1, positions: [crew] }),
      makeEntityDef({ id: 2, side: "EAST" }),
      makeEntityDef({ id: 3, positions: [crew] }),
      makeEntityDef({ id: 4, type: "car", positions: [car] }),
    ];
    const chunks = version ? makeMockChunkManager() : null;
    engine.loadRecording(makeManifest({
      version, entities: chunks ? entities.map(e => ({ ...e, positions: undefined })) : entities,
      events: [
        { type: "killed", frameNum: 0, victimId: 1, causedById: 1, weapon: "Turret", distance: 0 },
        { type: "killed", frameNum: 0, victimId: 3, causedById: 1, weapon: "Other", distance: 2 },
        { type: "killed", frameNum: 0, victimId: 4, causedById: 2, weapon: "AT", distance: 90 },
      ],
    }), chunks);
    if (chunks) {
      expect(engine.eventManager.getKillDeathCounts(0).kills.has(2)).toBe(false);
      const chunk = makeChunkData(new Map([[1, [crew]], [4, [car]], [3, [crew]]]));
      vi.mocked(chunks.getChunkForFrame).mockReturnValue(chunk);
      const loaded = vi.mocked(chunks.setCallbacks).mock.calls[0][0].onChunkLoaded!;
      loaded(0);
      vi.mocked(chunks.getChunkForFrame).mockReturnValue(null);
      engine.seekTo(1);
    }
    expect(engine.eventManager.getAll()[0]).toMatchObject({ causedById: 2, weapon: "AT", distance: 90, causerSide: "EAST" });
    const counts = engine.eventManager.getKillDeathCounts(0);
    expect(counts.kills.get(2)).toBe(1);
    expect(counts.vehicleKills.get(2)).toBe(1);
    expect(counts.teamKills.get(1)).toBe(1);
  });

  it("reports no snapshots before a recording is loaded", async () => {
    expect(engine.hasPlayerSnapshots(7)).toBe(false);
    const visit = vi.fn();
    await engine.visitAllFrames(visit);
    expect(visit).toHaveBeenCalledWith(0, 0, expect.any(Function));
  });

  it("uses the default chunk size and reads embedded positions when the chunk is sparse", async () => {
    const position = { position: [10, 20] as [number, number], direction: 0, alive: 1 as const };
    const chunk = makeChunkData(new Map([[2, [position]]]));
    const chunks = makeMockChunkManager(chunk);
    vi.mocked(chunks.loadChunk).mockResolvedValue(chunk);
    engine.loadRecording(makeManifest({
      chunkSize: 0, chunkCount: 5, endFrame: 300, events: [
        { frameNum: 0, type: "respawnTickets", data: [7, 4] },
        { frameNum: 1, type: "killed", victimId: 1, causedById: 2, distance: 3, weapon: "Test" },
      ],
      entities: [
        makeEntityDef({ id: 1, endFrame: 1, positions: [position] }),
        makeEntityDef({ id: 2, endFrame: 1 }),
        makeEntityDef({ id: 3, startFrame: 10 }),
      ],
    }), chunks);
    const onChunkLoaded = vi.mocked(chunks.setCallbacks).mock.calls[0][0].onChunkLoaded!;
    onChunkLoaded(0);
    expect(engine.counterState()).not.toBeNull();
    expect(engine.getStateAt(1, 0)).toBe(position);
    expect(engine.getStateAt(2, 1)).toBeNull();
    const ranges: number[][] = [];
    await engine.visitAllFrames((first, last, stateAt) => {
      ranges.push([first, last]);
      if (first !== 0) return;
      expect(stateAt(1, 0)).toBe(position);
      expect(stateAt(2, 0)).toBe(position);
      expect(stateAt(2, 1)).toBeNull();
      expect(stateAt(3, 0)).toBeNull();
      expect(stateAt(999, 0)).toBeNull();
      expect(stateAt(1, 2)).toBeNull();
    });
    expect(ranges).toEqual([[0, 299], [300, 300]]);
    expect(chunks.loadChunk).toHaveBeenCalledTimes(2);
    engine.loadRecording(makeManifest());
    vi.mocked(chunks.getChunkForFrame).mockClear();
    onChunkLoaded(0);
    expect(chunks.getChunkForFrame).not.toHaveBeenCalled();
  });

  it("abandons frame traversal when its recording is replaced", async () => {
    const chunks = makeMockChunkManager();
    let complete!: (chunk: ChunkData) => void;
    vi.mocked(chunks.loadChunk).mockReturnValue(new Promise((resolve) => { complete = resolve; }));
    engine.loadRecording(makeManifest(), chunks);
    const visit = vi.fn();
    const pending = engine.visitAllFrames(visit);
    engine.loadRecording(makeManifest());
    complete(makeChunkData(new Map()));
    await pending;
    expect(visit).not.toHaveBeenCalled();
    expect(chunks.ensureLoaded).not.toHaveBeenCalled();
  });

  it("does not apply a traversal's playhead restore after the user seeks", async () => {
    const chunks = makeMockChunkManager();
    vi.mocked(chunks.loadChunk).mockResolvedValue(makeChunkData(new Map()));
    let finishRestore!: () => void;
    vi.mocked(chunks.ensureLoaded).mockReturnValueOnce(new Promise((resolve) => { finishRestore = resolve; }));
    engine.loadRecording(makeManifest(), chunks);
    const visit = vi.fn();
    const pending = engine.visitAllFrames(visit);
    await Promise.resolve();
    engine.seekTo(5);
    await Promise.resolve();
    const snapshots = engine.entitySnapshots();
    finishRestore();
    await pending;
    expect(engine.currentFrame()).toBe(5);
    expect(engine.entitySnapshots()).toBe(snapshots);
  });

  it("ignores malformed sidecar events and failures from a previous recording", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const chunks = makeMockChunkManager();
    let failSnapshot!: (error: Error) => void;
    let failSeek!: (error: Error) => void;
    vi.mocked(chunks.loadPlayerSnapshots)
      .mockResolvedValueOnce([{ frameNum: 0, type: "futureEvent" } as unknown as EventDef])
      .mockReturnValueOnce(new Promise((_, reject) => { failSnapshot = reject; }));
    vi.mocked(chunks.ensureLoaded).mockReturnValueOnce(new Promise((_, reject) => { failSeek = reject; }));
    engine.loadRecording(makeManifest({ snapshotUnitIds: [7, 8] }), chunks);
    await engine.ensurePlayerSnapshots(7);
    expect(engine.eventManager.getPlayerSnapshots(7, 0).size).toBe(0);
    const pending = engine.ensurePlayerSnapshots(8);
    engine.seekTo(1);
    engine.loadRecording(makeManifest());
    failSnapshot(new Error("old snapshot"));
    failSeek(new Error("old chunk"));
    await pending;
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it("ignores duplicate play requests and queued ticks after pause", () => {
    const raf = vi.fn<(callback: FrameRequestCallback) => number>().mockReturnValue(1);
    vi.stubGlobal("requestAnimationFrame", raf);
    engine.loadRecording(makeManifest());
    engine.play();
    engine.play();
    expect(raf).toHaveBeenCalledOnce();
    engine.pause();
    raf.mock.calls[0][0](100);
    expect(engine.currentFrame()).toBe(0);
    expect(raf).toHaveBeenCalledOnce();
  });

  it("advances an in-memory recording without loading chunks", () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    engine.loadRecording(makeManifest({
      endFrame: 2,
      captureDelayMs: 20,
      entities: [makeEntityDef({ positions: [
        { position: [0, 0], direction: 0, alive: 1 },
        { position: [10, 20], direction: 90, alive: 1 },
      ] })],
    }));
    engine.setSpeed(1);
    engine.play();
    clock.mockReturnValue(20);
    vi.advanceTimersByTime(1);
    expect(engine.currentFrame()).toBe(1);
    expect(engine.entitySnapshots().get(1)?.position).toEqual([10, 20]);
  });

  it("stops at an already reached end frame", () => {
    engine.loadRecording(makeManifest({ captureDelayMs: 50, endFrame: 4 }));
    engine.play();
    engine.seekTo(4);
    vi.advanceTimersByTime(50);
    expect(engine.currentFrame()).toBe(4);
    expect(engine.isPlaying()).toBe(false);
  });

  it.each([false, true])("reports tick failures only while the recording is current (%s)", async (replace) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    let fail!: (error: Error) => void;
    const chunks = makeMockChunkManager();
    vi.mocked(chunks.ensureLoaded).mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    engine.loadRecording(makeManifest({ captureDelayMs: 20 }), chunks);
    engine.setSpeed(1);
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    engine.play();
    clock.mockReturnValue(20);
    vi.advanceTimersByTime(1);
    expect(engine.currentFrame()).toBe(1);
    if (replace) engine.loadRecording(makeManifest());
    const error = new Error("unavailable chunk");
    fail(error);
    await Promise.resolve();
    if (replace) expect(log).not.toHaveBeenCalled();
    else expect(log).toHaveBeenCalledExactlyOnceWith("Failed to load playback frame 1", error);
    log.mockRestore();
  });

  it("uses the curator camera when a controlled entity is off-frame or missing", () => {
    engine.loadRecording(makeManifest({
      entities: [
        makeEntityDef({ id: 10, type: "zeus", name: "Director", side: "VIRTUAL" }),
        makeEntityDef({ id: 11, name: "Late Unit", startFrame: 20 }),
        makeEntityDef({ id: 12, type: "car", name: "Car", startFrame: 4, positions: [{ position: [5, 6], direction: 90, alive: 1 }] }),
      ],
      events: [
        { frameNum: 0, type: "zeusEntity", payload: { curatorId: 10, name: "Director", playerUid: "demo", bodyUnitId: 10 } },
        { frameNum: 1, type: "zeusRemoteControl", payload: { curatorId: 10, unitId: 11, active: true } },
        { frameNum: 2, type: "zeusCamera", payload: { curatorId: 10, x: 10, y: 20, dir: 30, fov: 1 } },
        { frameNum: 3, type: "zeusRemoteControl", payload: { curatorId: 10, unitId: 999, active: true } },
        { frameNum: 4, type: "zeusRemoteControl", payload: { curatorId: 10, unitId: 12, active: true } },
      ],
    }));
    engine.seekTo(1);
    expect(engine.entitySnapshots().has(10)).toBe(false);
    engine.seekTo(2);
    expect(engine.entitySnapshots().get(10)).toMatchObject({ position: [10, 20], direction: 30, controllingUnitId: 11 });
    expect(engine.entitySnapshots().get(10)?.name).toContain("Late Unit");
    engine.seekTo(3);
    expect(engine.entitySnapshots().get(10)).toMatchObject({ name: "Director", position: [10, 20] });
    engine.seekTo(4);
    expect(engine.entitySnapshots().get(10)).toMatchObject({ position: [5, 6], side: "VIRTUAL" });
  });

  describe("getStateAt", () => {
    it("reads per-frame state out of the chunk covering the frame", () => {
      const cm = makeMockChunkManager(
        makeChunkData(
          new Map([
            [
              1,
              [
                { position: [10, 10], direction: 0, alive: 1, groupName: "Alpha", role: "Leader" },
                { position: [20, 20], direction: 90, alive: 1, groupName: "Bravo", role: "Leader" },
              ] as never,
            ],
          ]),
        ),
      );
      engine.loadRecording(
        makeManifest({ entities: [makeEntityDef({ id: 1 })] }),
        cm,
      );

      // Fields EntitySnapshot drops are exactly why this method exists.
      expect(engine.getStateAt(1, 0)?.groupName).toBe("Alpha");
      expect(engine.getStateAt(1, 1)?.groupName).toBe("Bravo");
      expect(engine.getStateAt(1, 1)?.position).toEqual([20, 20]);
    });

    it("falls back to the entity's own positions for a JSON recording", () => {
      // No chunk manager at all: everything came down in one file.
      engine.loadRecording(
        makeManifest({
          entities: [
            makeEntityDef({
              id: 1,
              positions: [
                { position: [5, 5], direction: 0, alive: 1, groupName: "Alpha" },
                { position: [6, 6], direction: 0, alive: 1, groupName: "Alpha" },
              ],
            } as Partial<EntityDef>),
          ],
        }),
      );

      expect(engine.getStateAt(1, 1)?.position).toEqual([6, 6]);
      expect(engine.getStateAt(1, 1)?.groupName).toBe("Alpha");
    });

    it("returns null outside the entity's lifespan rather than clamping", () => {
      engine.loadRecording(
        makeManifest({
          entities: [
            makeEntityDef({
              id: 1,
              startFrame: 10,
              endFrame: 20,
              positions: [{ position: [5, 5], direction: 0, alive: 1 }],
            } as Partial<EntityDef>),
          ],
        }),
      );

      expect(engine.getStateAt(1, 5)).toBeNull();
      expect(engine.getStateAt(1, 25)).toBeNull();
    });

    it("returns null for an unknown entity", () => {
      engine.loadRecording(makeManifest());
      expect(engine.getStateAt(999, 0)).toBeNull();
    });

    it("returns null for a frame whose chunk is not loaded, so callers see a gap", () => {
      // getChunkForFrame returning null is what an unloaded chunk looks like.
      const cm = makeMockChunkManager(null);
      engine.loadRecording(makeManifest({ entities: [makeEntityDef({ id: 1 })] }), cm);

      expect(engine.getStateAt(1, 50)).toBeNull();
    });

    it("getPositionAt is the same lookup narrowed to the position", () => {
      engine.loadRecording(
        makeManifest({
          entities: [
            makeEntityDef({
              id: 1,
              positions: [{ position: [7, 8], direction: 0, alive: 1 }],
            } as Partial<EntityDef>),
          ],
        }),
      );

      expect(engine.getPositionAt(1, 0)).toEqual([7, 8]);
      expect(engine.getPositionAt(1, 999)).toBeNull();
    });
  });

  // ─── Player snapshot sidecars ───

  describe("ensurePlayerSnapshots", () => {
    it("does not mix a previous recording's late sidecar into the current recording", async () => {
      const oldChunks = makeMockChunkManager();
      let finishOld!: (defs: unknown[]) => void;
      (oldChunks.loadPlayerSnapshots as ReturnType<typeof vi.fn>).mockReturnValue(
        new Promise((resolve) => { finishOld = resolve; }),
      );
      engine.loadRecording(makeManifest({ snapshotUnitIds: [7] }), oldChunks);
      const oldLoad = engine.ensurePlayerSnapshots(7);
      const currentChunks = makeMockChunkManager();
      (currentChunks.loadPlayerSnapshots as ReturnType<typeof vi.fn>).mockResolvedValue([
        { frameNum: 0, type: "staminaSnapshot", payload: { unitId: 7, vanilla: { stamina: 90 } } },
      ]);
      engine.loadRecording(makeManifest({ snapshotUnitIds: [7] }), currentChunks);
      await engine.ensurePlayerSnapshots(7);
      finishOld([{ frameNum: 0, type: "staminaSnapshot", payload: { unitId: 7, vanilla: { stamina: 10 } } }]);
      await oldLoad;
      expect(engine.eventManager.getPlayerSnapshots(7, 0).get("staminaSnapshot")?.payload)
        .toEqual({ unitId: 7, vanilla: { stamina: 90 } });
      expect(engine.playerSnapshotsVersion()).toBe(1);
    });

    it("discards sidecars that finish after the engine is disposed", async () => {
      const chunks = makeMockChunkManager();
      let finish!: (defs: unknown[]) => void;
      (chunks.loadPlayerSnapshots as ReturnType<typeof vi.fn>).mockReturnValue(
        new Promise((resolve) => { finish = resolve; }),
      );
      engine.loadRecording(makeManifest({ snapshotUnitIds: [7] }), chunks);
      const load = engine.ensurePlayerSnapshots(7);
      engine.dispose();
      finish([{ frameNum: 0, type: "staminaSnapshot", payload: { unitId: 7, vanilla: {} } }]);
      await load;
      expect(engine.eventManager.hasPlayerSnapshots(7)).toBe(false);
      expect(engine.playerSnapshotsVersion()).toBe(0);
    });

    it("loads a unit's sidecar into the event manager and folds its diffs", async () => {
      const cm = makeMockChunkManager();
      (cm.loadPlayerSnapshots as ReturnType<typeof vi.fn>).mockResolvedValue([
        { frameNum: 10, type: "medicalSnapshot", payload: { unitId: 7, ace: { heartRate: 80 } } },
        {
          frameNum: 20,
          type: "medicalSnapshot",
          payload: { unitId: 7, diffOf: 10, set: { ace: { heartRate: 130 } } },
        },
      ]);
      engine.loadRecording(makeManifest({ snapshotUnitIds: [7] }), cm);

      expect(engine.eventManager.hasPlayerSnapshots(7)).toBe(false);
      await engine.ensurePlayerSnapshots(7);

      expect(cm.loadPlayerSnapshots).toHaveBeenCalledWith(7);
      expect(engine.eventManager.getPlayerSnapshots(7, 20).get("medicalSnapshot")!.payload)
        .toEqual({ unitId: 7, ace: { heartRate: 130 } });
      expect(engine.playerSnapshotsVersion()).toBe(1);
    });

    it("fetches a unit at most once", async () => {
      const cm = makeMockChunkManager();
      engine.loadRecording(makeManifest({ snapshotUnitIds: [7] }), cm);

      await Promise.all([engine.ensurePlayerSnapshots(7), engine.ensurePlayerSnapshots(7)]);
      await engine.ensurePlayerSnapshots(7);

      expect(cm.loadPlayerSnapshots).toHaveBeenCalledTimes(1);
    });

    // A JSON recording, and a chunked one converted before the sidecars existed,
    // both keep their snapshots in the manifest — already loaded, nothing to fetch.
    it("does not fetch when the snapshots are already in the manifest", async () => {
      const cm = makeMockChunkManager();
      engine.loadRecording(
        makeManifest({
          events: [
            { frameNum: 10, type: "medicalSnapshot", payload: { unitId: 7, ace: { heartRate: 80 } } },
          ] as any,
        }),
        cm,
      );

      await engine.ensurePlayerSnapshots(7);

      expect(cm.loadPlayerSnapshots).not.toHaveBeenCalled();
      expect(engine.eventManager.hasPlayerSnapshots(7)).toBe(true);
      expect(engine.hasPlayerSnapshots(7)).toBe(true);
    });

    it("resolves without a chunk manager at all", async () => {
      engine.loadRecording(makeManifest({ snapshotUnitIds: [7] }));
      await expect(engine.ensurePlayerSnapshots(7)).resolves.toBeUndefined();
    });

    // A missing or corrupt sidecar must not break playback.
    it("survives a failed sidecar fetch", async () => {
      const cm = makeMockChunkManager();
      (cm.loadPlayerSnapshots as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("404"));
      vi.spyOn(console, "error").mockImplementation(() => {});
      engine.loadRecording(makeManifest({ snapshotUnitIds: [7] }), cm);

      await expect(engine.ensurePlayerSnapshots(7)).resolves.toBeUndefined();
      expect(engine.eventManager.hasPlayerSnapshots(7)).toBe(false);
    });
  });

  // ─── loadRecording ───

  describe("loadRecording", () => {
    it("populates entities from manifest", () => {
      const manifest = makeManifest({
        entities: [
          makeEntityDef({ id: 1, name: "Alpha1" }),
          makeEntityDef({ id: 2, name: "Alpha2", type: "car" }),
        ],
      });
      const cm = makeMockChunkManager();
      engine.loadRecording(manifest, cm);

      expect(engine.entityManager.getAll()).toHaveLength(2);
      expect(engine.entityManager.getEntity(1)?.name).toBe("Alpha1");
      expect(engine.entityManager.getEntity(2)?.name).toBe("Alpha2");
    });

    it("populates events from manifest", () => {
      const manifest = makeManifest({
        entities: [
          makeEntityDef({ id: 1 }),
          makeEntityDef({ id: 2 }),
        ],
        events: [
          { frameNum: 10, type: "killed", victimId: 1, causedById: 2, distance: 100, weapon: "M4" },
          { frameNum: 20, type: "connected", unitName: "Player1" },
        ],
      });
      const cm = makeMockChunkManager();
      engine.loadRecording(manifest, cm);

      expect(engine.eventManager.getAll()).toHaveLength(2);
    });

    it("masks the admin password in #login chat commands", () => {
      engine.loadRecording(makeManifest({
        events: [
          { frameNum: 1, type: "chat", channel: "Global", fromName: "Nosey", message: " #LOGIN synthetic-password" },
          { frameNum: 2, type: "chat", channel: "Side", fromName: "Nosey", message: "moving up" },
        ],
      }), makeMockChunkManager());

      const chat = engine.eventManager.getAll();
      expect(chat).toHaveLength(2);
      expect(chat[0]).toMatchObject({ type: "chat", channel: "Global", fromName: "Nosey", message: "#LOGIN ********" });
      expect(chat[1]).toMatchObject({ type: "chat", message: "moving up" });
      expect(JSON.stringify(chat)).not.toContain("synthetic-password");
    });

    it("uses stamped TFAR settings and skips tfarSettings as a timeline event", () => {
      const manifest = makeManifest({
        radioPropagation: {
          terrainInterceptionCoefficient: 12,
          globalRadioRangeCoef: 0.5,
          source: "cba",
        },
        events: [
          {
            frameNum: 1,
            type: "tfarSettings",
            payload: {
              terrainInterceptionCoefficient: 12,
              globalRadioRangeCoef: 0.5,
              source: "cba",
            },
          },
        ],
      });
      const cm = makeMockChunkManager();
      engine.loadRecording(manifest, cm);

      expect(engine.radioPropagation.terrainInterceptionCoefficient).toBe(12);
      expect(engine.radioPropagation.globalRadioRangeCoef).toBe(0.5);
      expect(engine.eventManager.getAll()).toHaveLength(0);
    });

    it("falls back to TFAR defaults when a recording has no settings event", () => {
      engine.loadRecording(makeManifest(), makeMockChunkManager());
      expect(engine.radioPropagation.terrainInterceptionCoefficient).toBe(7);
      expect(engine.radioPropagation.globalRadioRangeCoef).toBe(1);
    });

    it("uses stamped ACRE settings and skips acreSettings as a timeline event", () => {
      const manifest = makeManifest({
        acrePropagation: {
          terrainLoss: 0.4,
          signalModel: 1,
          source: "cba",
        },
        events: [
          {
            frameNum: 1,
            type: "acreSettings",
            payload: {
              terrainLoss: 0.4,
              signalModel: 1,
              source: "cba",
            },
          },
        ],
      });
      const cm = makeMockChunkManager();
      engine.loadRecording(manifest, cm);

      expect(engine.acrePropagation.terrainLoss).toBe(0.4);
      expect(engine.acrePropagation.signalModel).toBe(1);
      expect(engine.eventManager.getAll()).toHaveLength(0);
    });

    it("falls back to ACRE defaults when a recording has no acreSettings event", () => {
      engine.loadRecording(makeManifest(), makeMockChunkManager());
      expect(engine.acrePropagation.terrainLoss).toBe(1);
      expect(engine.acrePropagation.signalModel).toBe(2);
    });

    it("sets endFrame from manifest endFrame", () => {
      const manifest = makeManifest({ endFrame: 499 });
      const cm = makeMockChunkManager();
      engine.loadRecording(manifest, cm);

      expect(engine.endFrame()).toBe(499);
    });

    it("sets captureDelayMs from manifest", () => {
      const manifest = makeManifest({ captureDelayMs: 500 });
      const cm = makeMockChunkManager();
      engine.loadRecording(manifest, cm);

      expect(engine.captureDelayMs()).toBe(500);
    });

    it("resets currentFrame to 0", () => {
      const manifest = makeManifest();
      const cm = makeMockChunkManager();

      // Manually set frame first via seekTo after an initial load
      engine.loadRecording(manifest, cm);
      engine.seekTo(50);
      expect(engine.currentFrame()).toBe(50);

      // Load again should reset
      engine.loadRecording(manifest, cm);
      expect(engine.currentFrame()).toBe(0);
    });
  });

  // ─── play / pause ───

  describe("play()", () => {
    it("sets isPlaying to true", () => {
      const manifest = makeManifest({ endFrame: 99 });
      const cm = makeMockChunkManager();
      engine.loadRecording(manifest, cm);

      engine.play();
      expect(engine.isPlaying()).toBe(true);
    });

    it("frame advances on tick", () => {
      const manifest = makeManifest({ endFrame: 99, captureDelayMs: 1000 });
      const cm = makeMockChunkManager();
      engine.loadRecording(manifest, cm);

      engine.setSpeed(1);
      engine.play();
      expect(engine.currentFrame()).toBe(0);

      vi.advanceTimersByTime(1000);
      expect(engine.currentFrame()).toBe(1);

      vi.advanceTimersByTime(1000);
      expect(engine.currentFrame()).toBe(2);
    });

    it("does not play when already at endFrame", () => {
      const manifest = makeManifest({ endFrame: 9 });
      const cm = makeMockChunkManager();
      engine.loadRecording(manifest, cm);

      engine.seekTo(9); // endFrame = 9
      engine.play();
      expect(engine.isPlaying()).toBe(false);
    });
  });

  describe("pause()", () => {
    it("sets isPlaying to false", () => {
      const manifest = makeManifest({ endFrame: 99 });
      const cm = makeMockChunkManager();
      engine.loadRecording(manifest, cm);

      engine.play();
      expect(engine.isPlaying()).toBe(true);

      engine.pause();
      expect(engine.isPlaying()).toBe(false);
    });

    it("stops frame from advancing", () => {
      const manifest = makeManifest({ endFrame: 99, captureDelayMs: 1000 });
      const cm = makeMockChunkManager();
      engine.loadRecording(manifest, cm);

      engine.setSpeed(1);
      engine.play();
      vi.advanceTimersByTime(1000);
      expect(engine.currentFrame()).toBe(1);

      engine.pause();
      vi.advanceTimersByTime(5000);
      expect(engine.currentFrame()).toBe(1);
    });
  });

  describe("togglePlayPause()", () => {
    it("toggles between play and pause", () => {
      const manifest = makeManifest({ endFrame: 99 });
      const cm = makeMockChunkManager();
      engine.loadRecording(manifest, cm);

      engine.togglePlayPause();
      expect(engine.isPlaying()).toBe(true);

      engine.togglePlayPause();
      expect(engine.isPlaying()).toBe(false);
    });
  });

  // ─── seekTo ───

  describe("seekTo()", () => {
    it("sets currentFrame to N", () => {
      const manifest = makeManifest({ endFrame: 99 });
      const cm = makeMockChunkManager();
      engine.loadRecording(manifest, cm);

      engine.seekTo(42);
      expect(engine.currentFrame()).toBe(42);
    });

    it("clamps to 0 when seeking negative", () => {
      const manifest = makeManifest({ endFrame: 99 });
      const cm = makeMockChunkManager();
      engine.loadRecording(manifest, cm);

      engine.seekTo(-10);
      expect(engine.currentFrame()).toBe(0);
    });

    it("clamps to endFrame when seeking past end", () => {
      const manifest = makeManifest({ endFrame: 99 });
      const cm = makeMockChunkManager();
      engine.loadRecording(manifest, cm);

      engine.seekTo(9999);
      expect(engine.currentFrame()).toBe(99); // endFrame from manifest
    });

    it("updates snapshots when seeking", () => {
      const entityStates = new Map<number, any[]>();
      const states = [];
      for (let i = 0; i < 100; i++) {
        states.push({
          position: [100 + i, 200 + i] as [number, number],
          direction: i * 3,
          alive: 1 as const,
        });
      }
      entityStates.set(1, states);

      const chunkData = makeChunkData(entityStates);
      const cm = makeMockChunkManager(chunkData);

      const manifest = makeManifest({
        endFrame: 99,
        entities: [makeEntityDef({ id: 1, startFrame: 0, endFrame: 99 })],
      });

      engine.loadRecording(manifest, cm);
      engine.seekTo(50);

      const snapshots = engine.entitySnapshots();
      expect(snapshots.has(1)).toBe(true);
      const snap = snapshots.get(1)!;
      expect(snap.position).toEqual([150, 250]);
      expect(snap.direction).toBe(150);
    });
  });

  // ─── setSpeed ───

  describe("setSpeed()", () => {
    it("changes playbackSpeed signal", () => {
      const manifest = makeManifest({ endFrame: 99 });
      const cm = makeMockChunkManager();
      engine.loadRecording(manifest, cm);

      engine.setSpeed(10);
      expect(engine.playbackSpeed()).toBe(10);
    });

    it("clamps speed to range 0.1-60", () => {
      const manifest = makeManifest({ endFrame: 99 });
      const cm = makeMockChunkManager();
      engine.loadRecording(manifest, cm);

      engine.setSpeed(0);
      expect(engine.playbackSpeed()).toBe(0.1);

      engine.setSpeed(0.1);
      expect(engine.playbackSpeed()).toBe(0.1);

      engine.setSpeed(100);
      expect(engine.playbackSpeed()).toBe(60);
    });

    it("changes timer interval when playing", () => {
      const manifest = makeManifest({ endFrame: 999, captureDelayMs: 1000 });
      const cm = makeMockChunkManager();
      engine.loadRecording(manifest, cm);

      engine.setSpeed(1);
      engine.play();

      // At speed 1, interval is 1000ms
      vi.advanceTimersByTime(1000);
      expect(engine.currentFrame()).toBe(1);

      // Change to speed 10
      engine.setSpeed(10);

      // Now interval is 100ms
      vi.advanceTimersByTime(100);
      expect(engine.currentFrame()).toBe(2);

      vi.advanceTimersByTime(100);
      expect(engine.currentFrame()).toBe(3);
    });
  });

  // ─── followEntity ───

  describe("followEntity()", () => {
    it("sets followTarget signal", () => {
      engine.followEntity(42);
      expect(engine.followTarget()).toBe(42);
    });
  });

  describe("unfollowEntity()", () => {
    it("clears followTarget signal", () => {
      engine.followEntity(42);
      engine.unfollowEntity();
      expect(engine.followTarget()).toBeNull();
    });
  });

  // ─── endFrame auto-pause ───

  describe("endFrame auto-pause", () => {
    it("auto-pauses when reaching endFrame", () => {
      const manifest = makeManifest({ endFrame: 4, captureDelayMs: 100 });
      const cm = makeMockChunkManager();
      engine.loadRecording(manifest, cm);

      engine.seekTo(3); // endFrame = 4
      engine.play();

      // Advance one tick to frame 4 (endFrame)
      vi.advanceTimersByTime(100);
      expect(engine.currentFrame()).toBe(4);
      expect(engine.isPlaying()).toBe(false);

      // No more advancement
      vi.advanceTimersByTime(500);
      expect(engine.currentFrame()).toBe(4);
    });
  });

  // ─── Entity spawn/despawn ───

  describe("entity spawn/despawn", () => {
    it("entity not in snapshots before startFrame", () => {
      const entityStates = new Map<number, any[]>();
      // Entity starts at frame 10, build states for frames 10-19 within chunk
      // In the chunk, frames 0-9 have no data for this entity
      const states: any[] = [];
      for (let i = 0; i < 300; i++) {
        if (i >= 10 && i <= 19) {
          states.push({
            position: [100 + i, 200] as [number, number],
            direction: 0,
            alive: 1 as const,
          });
        } else {
          states.push(undefined);
        }
      }
      entityStates.set(1, states);

      const chunkData = makeChunkData(entityStates);
      const cm = makeMockChunkManager(chunkData);

      const manifest = makeManifest({
        endFrame: 99,
        entities: [makeEntityDef({ id: 1, startFrame: 10, endFrame: 19 })],
      });

      engine.loadRecording(manifest, cm);

      // Frame 5: entity should NOT be in snapshots
      engine.seekTo(5);
      expect(engine.entitySnapshots().has(1)).toBe(false);
    });

    it("entity appears at startFrame", () => {
      const entityStates = new Map<number, any[]>();
      const states: any[] = [];
      for (let i = 0; i < 300; i++) {
        if (i >= 10 && i <= 19) {
          states.push({
            position: [100 + i, 200] as [number, number],
            direction: 0,
            alive: 1 as const,
          });
        } else {
          states.push(undefined);
        }
      }
      entityStates.set(1, states);

      const chunkData = makeChunkData(entityStates);
      const cm = makeMockChunkManager(chunkData);

      const manifest = makeManifest({
        endFrame: 99,
        entities: [makeEntityDef({ id: 1, startFrame: 10, endFrame: 19 })],
      });

      engine.loadRecording(manifest, cm);

      // Frame 10: entity should appear
      engine.seekTo(10);
      expect(engine.entitySnapshots().has(1)).toBe(true);
      const snap = engine.entitySnapshots().get(1)!;
      expect(snap.position).toEqual([110, 200]);
    });

    it("entity gone after endFrame", () => {
      const entityStates = new Map<number, any[]>();
      const states: any[] = [];
      for (let i = 0; i < 300; i++) {
        if (i >= 10 && i <= 19) {
          states.push({
            position: [100 + i, 200] as [number, number],
            direction: 0,
            alive: 1 as const,
          });
        } else {
          states.push(undefined);
        }
      }
      entityStates.set(1, states);

      const chunkData = makeChunkData(entityStates);
      const cm = makeMockChunkManager(chunkData);

      const manifest = makeManifest({
        endFrame: 99,
        entities: [makeEntityDef({ id: 1, startFrame: 10, endFrame: 19 })],
      });

      engine.loadRecording(manifest, cm);

      // Frame 20: entity should be gone (endFrame is 19)
      engine.seekTo(20);
      expect(engine.entitySnapshots().has(1)).toBe(false);
    });
  });

  // ─── dispose ───

  describe("dispose()", () => {
    it("stops playback and clears state", () => {
      const manifest = makeManifest({ endFrame: 99, captureDelayMs: 1000 });
      const cm = makeMockChunkManager();
      engine.loadRecording(manifest, cm);

      engine.play();
      // Default speed 10: interval = 1000/10 = 100ms
      vi.advanceTimersByTime(100);
      expect(engine.currentFrame()).toBe(1);

      engine.dispose();
      expect(engine.isPlaying()).toBe(false);

      vi.advanceTimersByTime(1000);
      // Frame should not advance after dispose
      expect(engine.entityManager.getAll()).toHaveLength(0);
    });
  });

  // ─── Camera follow during playback ───

  describe("camera follow during playback", () => {
    it("calls renderer.setView for followed entity on tick", () => {
      const entityStates = new Map<number, any[]>();
      const states: any[] = [];
      for (let i = 0; i < 300; i++) {
        states.push({
          position: [100 + i, 200 + i] as [number, number],
          direction: 0,
          alive: 1 as const,
        });
      }
      entityStates.set(1, states);

      const chunkData = makeChunkData(entityStates);
      const cm = makeMockChunkManager(chunkData);

      const manifest = makeManifest({
        endFrame: 99,
        captureDelayMs: 100,
        entities: [makeEntityDef({ id: 1, startFrame: 0, endFrame: 99 })],
      });

      engine.loadRecording(manifest, cm);
      engine.followEntity(1);
      engine.setSpeed(1);

      const setViewSpy = vi.spyOn(renderer, "setView");

      engine.play();
      vi.advanceTimersByTime(100);

      expect(setViewSpy).toHaveBeenCalledWith([101, 201]);
    });

    it("unfollows when entity disappears", () => {
      const entityStates = new Map<number, any[]>();
      const states: any[] = [];
      for (let i = 0; i < 300; i++) {
        if (i <= 2) {
          states.push({
            position: [100, 200] as [number, number],
            direction: 0,
            alive: 1 as const,
          });
        } else {
          states.push(undefined);
        }
      }
      entityStates.set(1, states);

      const chunkData = makeChunkData(entityStates);
      const cm = makeMockChunkManager(chunkData);

      const manifest = makeManifest({
        endFrame: 99,
        captureDelayMs: 100,
        entities: [makeEntityDef({ id: 1, startFrame: 0, endFrame: 2 })],
      });

      engine.loadRecording(manifest, cm);
      engine.followEntity(1);
      engine.setSpeed(1);

      engine.play();

      // Tick to frame 1 - entity still exists
      vi.advanceTimersByTime(100);
      expect(engine.followTarget()).toBe(1);

      // Tick to frame 2 - entity still exists (endFrame)
      vi.advanceTimersByTime(100);
      expect(engine.followTarget()).toBe(1);

      // Tick to frame 3 - entity gone (past endFrame)
      vi.advanceTimersByTime(100);
      expect(engine.followTarget()).toBeNull();
    });
  });

  // ─── Multiple entities ───

  describe("multiple entities", () => {
    it("computes snapshots for all active entities", () => {
      const entityStates = new Map<number, any[]>();

      const statesA: any[] = [];
      const statesB: any[] = [];
      for (let i = 0; i < 300; i++) {
        statesA.push({
          position: [i, 0] as [number, number],
          direction: 0,
          alive: 1 as const,
        });
        statesB.push({
          position: [0, i] as [number, number],
          direction: 90,
          alive: 1 as const,
        });
      }
      entityStates.set(1, statesA);
      entityStates.set(2, statesB);

      const chunkData = makeChunkData(entityStates);
      const cm = makeMockChunkManager(chunkData);

      const manifest = makeManifest({
        endFrame: 99,
        entities: [
          makeEntityDef({ id: 1, startFrame: 0, endFrame: 99 }),
          makeEntityDef({ id: 2, name: "Medic", startFrame: 0, endFrame: 99 }),
        ],
      });

      engine.loadRecording(manifest, cm);
      engine.seekTo(10);

      const snapshots = engine.entitySnapshots();
      expect(snapshots.size).toBe(2);
      expect(snapshots.get(1)?.position).toEqual([10, 0]);
      expect(snapshots.get(2)?.position).toEqual([0, 10]);
    });
  });

  // ─── Vehicle side from crew ───

  describe("vehicle side derived from crew", () => {
    it("vehicle snapshot has null side when no crew", () => {
      const manifest = makeManifest({
        endFrame: 9,
        entities: [
          makeEntityDef({
            id: 1,
            type: "heli",
            startFrame: 0,
            endFrame: 9,
            positions: [
              { position: [100, 200], direction: 0, alive: 1, crewIds: [] },
            ],
          }),
        ],
      });

      engine.loadRecording(manifest);
      engine.seekTo(0);

      const snap = engine.entitySnapshots().get(1);
      expect(snap).toBeDefined();
      expect(snap!.side).toBeNull();
      expect(snap!.iconType).toBe("heli");
    });

    it("vehicle derives side from first crew member", () => {
      const manifest = makeManifest({
        endFrame: 9,
        entities: [
          makeEntityDef({
            id: 1,
            name: "Pilot",
            type: "man",
            side: "WEST",
            startFrame: 0,
            endFrame: 9,
            positions: [
              { position: [100, 200], direction: 0, alive: 1, isInVehicle: true },
            ],
          }),
          makeEntityDef({
            id: 2,
            type: "heli",
            name: "Ghost Hawk",
            startFrame: 0,
            endFrame: 9,
            positions: [
              { position: [100, 200], direction: 0, alive: 1, crewIds: [1] },
            ],
          }),
        ],
      });

      engine.loadRecording(manifest);
      engine.seekTo(0);

      const snap = engine.entitySnapshots().get(2);
      expect(snap).toBeDefined();
      expect(snap!.side).toBe("WEST");
    });

    it("vehicle side changes when crew changes", () => {
      const manifest = makeManifest({
        endFrame: 9,
        entities: [
          makeEntityDef({
            id: 1,
            name: "BLUFOR Pilot",
            type: "man",
            side: "WEST",
            startFrame: 0,
            endFrame: 9,
            positions: [
              { position: [100, 200], direction: 0, alive: 1 },
              { position: [100, 200], direction: 0, alive: 1 },
            ],
          }),
          makeEntityDef({
            id: 2,
            name: "OPFOR Pilot",
            type: "man",
            side: "EAST",
            startFrame: 0,
            endFrame: 9,
            positions: [
              { position: [100, 200], direction: 0, alive: 1 },
              { position: [100, 200], direction: 0, alive: 1 },
            ],
          }),
          makeEntityDef({
            id: 3,
            type: "heli",
            name: "Heli",
            startFrame: 0,
            endFrame: 9,
            positions: [
              { position: [100, 200], direction: 0, alive: 1, crewIds: [1] },
              { position: [100, 200], direction: 0, alive: 1, crewIds: [2] },
            ],
          }),
        ],
      });

      engine.loadRecording(manifest);

      engine.seekTo(0);
      expect(engine.entitySnapshots().get(3)!.side).toBe("WEST");

      engine.seekTo(1);
      expect(engine.entitySnapshots().get(3)!.side).toBe("EAST");
    });

    it("vehicle crew clears when seeking backward to frame without crew", () => {
      const manifest = makeManifest({
        endFrame: 9,
        entities: [
          makeEntityDef({
            id: 1,
            name: "Pilot",
            type: "man",
            side: "WEST",
            startFrame: 0,
            endFrame: 9,
            positions: [
              { position: [100, 200], direction: 0, alive: 1 },
              { position: [100, 200], direction: 0, alive: 1 },
              { position: [100, 200], direction: 0, alive: 1 },
            ],
          }),
          makeEntityDef({
            id: 2,
            type: "heli",
            name: "Heli",
            startFrame: 0,
            endFrame: 9,
            positions: [
              // Frame 0: no crew
              { position: [100, 200], direction: 0, alive: 1 },
              // Frame 1: pilot enters
              { position: [100, 200], direction: 0, alive: 1, crewIds: [1] },
              // Frame 2: pilot still in
              { position: [100, 200], direction: 0, alive: 1, crewIds: [1] },
            ],
          }),
        ],
      });

      engine.loadRecording(manifest);

      // Seek forward: pilot in vehicle
      engine.seekTo(1);
      const vehicle = engine.entityManager.getEntity(2) as any;
      expect(vehicle.crew).toEqual([1]);
      expect(engine.entitySnapshots().get(2)!.side).toBe("WEST");

      // Seek backward: no crew — crew must be cleared
      engine.seekTo(0);
      expect(vehicle.crew).toEqual([]);
      expect(engine.entitySnapshots().get(2)!.side).toBeNull();
    });

    it("unit snapshots always use their own side", () => {
      const manifest = makeManifest({
        endFrame: 9,
        entities: [
          makeEntityDef({
            id: 1,
            type: "man",
            side: "GUER",
            startFrame: 0,
            endFrame: 9,
            positions: [
              { position: [100, 200], direction: 0, alive: 1 },
            ],
          }),
        ],
      });

      engine.loadRecording(manifest);
      engine.seekTo(0);

      const snap = engine.entitySnapshots().get(1);
      expect(snap!.side).toBe("GUER");
    });
  });

  // ─── Events at frame ───

  describe("events at frame", () => {
    it("returns events at the current frame after seekTo", () => {
      const manifest = makeManifest({
        endFrame: 99,
        entities: [
          makeEntityDef({ id: 1 }),
          makeEntityDef({ id: 2, name: "Enemy", side: "EAST" }),
        ],
        events: [
          { frameNum: 10, type: "killed", victimId: 1, causedById: 2, distance: 100, weapon: "AK" },
          { frameNum: 20, type: "connected", unitName: "Player1" },
        ],
      });
      const cm = makeMockChunkManager();
      engine.loadRecording(manifest, cm);

      engine.seekTo(10);
      const events = engine.activeEvents();
      expect(events).toHaveLength(1);
      expect(events[0].frameNum).toBe(10);
    });

    it("returns empty when no events at frame", () => {
      const manifest = makeManifest({
        endFrame: 99,
        events: [
          { frameNum: 10, type: "connected", unitName: "Player1" },
        ],
      });
      const cm = makeMockChunkManager();
      engine.loadRecording(manifest, cm);

      engine.seekTo(5);
      expect(engine.activeEvents()).toHaveLength(0);
    });

    it("returns cumulative events (all events up to current frame)", () => {
      const manifest = makeManifest({
        endFrame: 99,
        entities: [
          makeEntityDef({ id: 1 }),
          makeEntityDef({ id: 2, name: "Enemy", side: "EAST" }),
        ],
        events: [
          { frameNum: 5, type: "connected", unitName: "Player1" },
          { frameNum: 10, type: "killed", victimId: 1, causedById: 2, distance: 100, weapon: "AK" },
          { frameNum: 20, type: "connected", unitName: "Player2" },
        ],
      });
      const cm = makeMockChunkManager();
      engine.loadRecording(manifest, cm);

      // At frame 5: only the connected event
      engine.seekTo(5);
      expect(engine.activeEvents()).toHaveLength(1);

      // At frame 10: connected + killed = 2
      engine.seekTo(10);
      expect(engine.activeEvents()).toHaveLength(2);

      // At frame 15: still 2 (no event at 15, but cumulative from before)
      engine.seekTo(15);
      expect(engine.activeEvents()).toHaveLength(2);

      // At frame 20: all 3 events
      engine.seekTo(20);
      expect(engine.activeEvents()).toHaveLength(3);

      // Back to frame 0: none
      engine.seekTo(0);
      expect(engine.activeEvents()).toHaveLength(0);
    });
  });

  // ─── Playback speed and timer interval ───

  describe("playback speed affects timer", () => {
    it("speed 2 halves the interval", () => {
      const manifest = makeManifest({ endFrame: 99, captureDelayMs: 1000 });
      const cm = makeMockChunkManager();
      engine.loadRecording(manifest, cm);

      engine.setSpeed(2);
      engine.play();

      // At speed 2, interval is 500ms
      vi.advanceTimersByTime(500);
      expect(engine.currentFrame()).toBe(1);

      vi.advanceTimersByTime(500);
      expect(engine.currentFrame()).toBe(2);
    });

    it("speed 1 uses full captureDelayMs", () => {
      const manifest = makeManifest({ endFrame: 99, captureDelayMs: 2000 });
      const cm = makeMockChunkManager();
      engine.loadRecording(manifest, cm);

      engine.setSpeed(1);
      engine.play();

      vi.advanceTimersByTime(1999);
      expect(engine.currentFrame()).toBe(0);

      vi.advanceTimersByTime(1);
      expect(engine.currentFrame()).toBe(1);
    });

    it("skips frames when ideal interval is sub-16ms", () => {
      const manifest = makeManifest({ endFrame: 999, captureDelayMs: 100 });
      const cm = makeMockChunkManager();
      engine.loadRecording(manifest, cm);
      engine.setSpeed(60); // interval = 100/60 ≈ 1.67ms

      engine.play();
      vi.advanceTimersByTime(100); // 100ms of playback
      // At speed 60, ideal interval ≈ 1.67ms. Each 1ms rAF tick accumulates
      // time and advances multiple frames when enough accumulates. Over 100ms
      // we expect ~60 frames (minor float rounding may lose 1).
      expect(engine.currentFrame()).toBeGreaterThanOrEqual(59);
      expect(engine.currentFrame()).toBeLessThanOrEqual(60);
    });
  });

  // ─── Chunk-loaded callback recomputes snapshots ───

  describe("onChunkLoaded callback", () => {
    it("recomputes snapshots when a chunk finishes loading", () => {
      // Start with a chunk manager that returns null (chunk not yet loaded)
      let chunkData: ReturnType<typeof makeChunkData> | null = null;
      const cm = {
        loadManifest: vi.fn(),
        loadChunk: vi.fn(),
        ensureLoaded: vi.fn().mockResolvedValue(undefined),
        getChunkForFrame: vi.fn().mockImplementation(() => chunkData),
        cachedChunks: () => [],
        clear: vi.fn(),
        getManifest: vi.fn().mockReturnValue(null),
        setCallbacks: vi.fn(),
      } as unknown as ChunkManager;

      const manifest = makeManifest({
        endFrame: 99,
        entities: [makeEntityDef({ id: 1, startFrame: 0, endFrame: 99 })],
      });

      engine.loadRecording(manifest, cm);

      // Capture the onChunkLoaded callback that the engine registered
      expect(cm.setCallbacks).toHaveBeenCalledTimes(1);
      const callbacks = (cm.setCallbacks as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(callbacks.onChunkLoaded).toBeDefined();

      // At frame 0 with no chunk data, entity should NOT be in snapshots
      expect(engine.entitySnapshots().has(1)).toBe(false);

      // Simulate chunk loading: provide data and fire callback
      const entityStates = new Map<number, any[]>();
      const states = [];
      for (let i = 0; i < 100; i++) {
        states.push({
          position: [100 + i, 200 + i] as [number, number],
          direction: i * 3,
          alive: 1 as const,
        });
      }
      entityStates.set(1, states);
      chunkData = makeChunkData(entityStates);

      // Fire the callback for the current chunk (0) — engine should recompute
      callbacks.onChunkLoaded(0);

      // Now the entity should appear with frame 0 position
      const snapshots = engine.entitySnapshots();
      expect(snapshots.has(1)).toBe(true);
      expect(snapshots.get(1)!.position).toEqual([100, 200]);
    });

    it("skips recomputation when a prefetched future chunk loads", () => {
      const entityStates = new Map<number, any[]>();
      const states = [];
      for (let i = 0; i < 300; i++) {
        states.push({
          position: [100 + i, 200 + i] as [number, number],
          direction: i * 3,
          alive: 1 as const,
        });
      }
      entityStates.set(1, states);
      const chunk = makeChunkData(entityStates);

      const cm = {
        loadManifest: vi.fn(),
        loadChunk: vi.fn(),
        ensureLoaded: vi.fn().mockResolvedValue(undefined),
        getChunkForFrame: vi.fn().mockReturnValue(chunk),
        cachedChunks: () => [[0, chunk]],
        clear: vi.fn(),
        getManifest: vi.fn().mockReturnValue(null),
        setCallbacks: vi.fn(),
      } as unknown as ChunkManager;

      const manifest = makeManifest({
        endFrame: 599,
        chunkSize: 300,
        entities: [makeEntityDef({ id: 1, startFrame: 0, endFrame: 599 })],
      });

      engine.loadRecording(manifest, cm);

      const callbacks = (cm.setCallbacks as ReturnType<typeof vi.fn>).mock.calls[0][0];

      // Frame 0 is in chunk 0 — entity should be in snapshots
      expect(engine.entitySnapshots().has(1)).toBe(true);
      const snapshotBefore = engine.entitySnapshots();

      // Fire callback for chunk 1 (future chunk) — should NOT recompute
      callbacks.onChunkLoaded(1);

      // Snapshots reference should be unchanged (no recomputation)
      expect(engine.entitySnapshots()).toBe(snapshotBefore);
    });
  });

  // ─── computeSnapshots with no manifest ───

  describe("computeSnapshots with no manifest", () => {
    it("returns empty snapshots when seekTo is called before loadRecording", () => {
      // engine has no manifest yet — seekTo calls computeSnapshots internally
      // This hits lines 411-413 (early return when manifest is null)
      engine.seekTo(5);

      const snapshots = engine.entitySnapshots();
      expect(snapshots.size).toBe(0);
    });
  });

  // ─── Vehicle isPlayer from crew in chunk data ───

  describe("vehicle isPlayer derived from crew", () => {
    it("vehicle snapshot has isPlayer=true when crew contains a player unit", () => {
      const entityStates = new Map<number, any[]>();

      // Unit states (player)
      const unitStates: any[] = [];
      for (let i = 0; i < 300; i++) {
        unitStates.push({
          position: [100, 200] as [number, number],
          direction: 0,
          alive: 1 as const,
          isInVehicle: true,
        });
      }
      entityStates.set(1, unitStates);

      // Vehicle states with crew
      const vehicleStates: any[] = [];
      for (let i = 0; i < 300; i++) {
        vehicleStates.push({
          position: [300, 400] as [number, number],
          direction: 90,
          alive: 1 as const,
          crewIds: [1],
        });
      }
      entityStates.set(2, vehicleStates);

      const chunkData = makeChunkData(entityStates);
      const cm = makeMockChunkManager(chunkData);

      const manifest = makeManifest({
        endFrame: 99,
        entities: [
          makeEntityDef({ id: 1, name: "Player1", type: "man", side: "WEST", isPlayer: true, startFrame: 0, endFrame: 99 }),
          makeEntityDef({ id: 2, name: "HMMWV", type: "car", side: "CIV", isPlayer: false, startFrame: 0, endFrame: 99 }),
        ],
      });

      engine.loadRecording(manifest, cm);
      engine.seekTo(0);

      const vehicleSnap = engine.entitySnapshots().get(2);
      expect(vehicleSnap).toBeDefined();
      // Vehicle should derive isPlayer=true from crew member who is a player
      expect(vehicleSnap!.isPlayer).toBe(true);
      // Vehicle should derive side from crew
      expect(vehicleSnap!.side).toBe("WEST");
    });

    it("vehicle snapshot has isPlayer=false when crew has no player units", () => {
      const entityStates = new Map<number, any[]>();

      // Unit states (NOT a player)
      const unitStates: any[] = [];
      for (let i = 0; i < 300; i++) {
        unitStates.push({
          position: [100, 200] as [number, number],
          direction: 0,
          alive: 1 as const,
          isInVehicle: true,
        });
      }
      entityStates.set(1, unitStates);

      // Vehicle states with crew
      const vehicleStates: any[] = [];
      for (let i = 0; i < 300; i++) {
        vehicleStates.push({
          position: [300, 400] as [number, number],
          direction: 90,
          alive: 1 as const,
          crewIds: [1],
        });
      }
      entityStates.set(2, vehicleStates);

      const chunkData = makeChunkData(entityStates);
      const cm = makeMockChunkManager(chunkData);

      const manifest = makeManifest({
        endFrame: 99,
        entities: [
          makeEntityDef({ id: 1, name: "AI1", type: "man", side: "EAST", isPlayer: false, startFrame: 0, endFrame: 99 }),
          makeEntityDef({ id: 2, name: "T-100", type: "tank", side: "CIV", isPlayer: false, startFrame: 0, endFrame: 99 }),
        ],
      });

      engine.loadRecording(manifest, cm);
      engine.seekTo(0);

      const vehicleSnap = engine.entitySnapshots().get(2);
      expect(vehicleSnap).toBeDefined();
      expect(vehicleSnap!.isPlayer).toBe(false);
      expect(vehicleSnap!.side).toBe("EAST");
    });
  });

  // ─── Unit firedOnFrame ───

  describe("unit firedOnFrame in snapshots", () => {
    it("includes firedTargets in snapshot when unit fired on the current frame", () => {
      const entityStates = new Map<number, any[]>();
      const states: any[] = [];
      for (let i = 0; i < 300; i++) {
        states.push({
          position: [100, 200] as [number, number],
          direction: 0,
          alive: 1 as const,
        });
      }
      entityStates.set(1, states);

      const chunkData = makeChunkData(entityStates);
      const cm = makeMockChunkManager(chunkData);

      const manifest = makeManifest({
        endFrame: 99,
        entities: [
          {
            ...makeEntityDef({ id: 1, startFrame: 0, endFrame: 99 }),
            framesFired: [[5, [500, 600] as [number, number]]],
          },
        ],
      });

      engine.loadRecording(manifest, cm);
      engine.seekTo(5);

      const snap = engine.entitySnapshots().get(1);
      expect(snap).toBeDefined();
      expect(snap!.firedTargets).toEqual([[500, 600]]);
    });

    it("does not include firedTargets when unit did not fire on current frame", () => {
      const entityStates = new Map<number, any[]>();
      const states: any[] = [];
      for (let i = 0; i < 300; i++) {
        states.push({
          position: [100, 200] as [number, number],
          direction: 0,
          alive: 1 as const,
        });
      }
      entityStates.set(1, states);

      const chunkData = makeChunkData(entityStates);
      const cm = makeMockChunkManager(chunkData);

      const manifest = makeManifest({
        endFrame: 99,
        entities: [
          {
            ...makeEntityDef({ id: 1, startFrame: 0, endFrame: 99 }),
            framesFired: [[5, [500, 600] as [number, number]]],
          },
        ],
      });

      engine.loadRecording(manifest, cm);
      engine.seekTo(10); // not frame 5

      const snap = engine.entitySnapshots().get(1);
      expect(snap).toBeDefined();
      expect(snap!.firedTargets).toBeUndefined();
    });
  });

  // ─── timeConfig ───

  describe("timeConfig", () => {
    it("returns time config from manifest", () => {
      const manifest = makeManifest({
        captureDelayMs: 500,
        times: [
          { frameNum: 0, systemTimeUtc: "2024-01-15T12:00:00", date: "2035-06-10", timeMultiplier: 2 },
        ],
      });
      engine.loadRecording(manifest);

      const config = engine.timeConfig;
      expect(config.captureDelayMs).toBe(500);
      expect(config.times).toHaveLength(1);
      expect(config.missionDate).toBe("2035-06-10");
      expect(config.missionTimeMultiplier).toBe(2);
    });

    it("returns undefined missionDate when no times", () => {
      const manifest = makeManifest({ times: [] });
      engine.loadRecording(manifest);

      const config = engine.timeConfig;
      expect(config.missionDate).toBeUndefined();
      expect(config.missionTimeMultiplier).toBeUndefined();
    });
  });

  // ─── panToEntity ───

  describe("panToEntity", () => {
    it("does not call setView when entity has no snapshot", () => {
      const manifest = makeManifest({ endFrame: 9 });
      engine.loadRecording(manifest);

      const spy = vi.spyOn(renderer, "setView");
      engine.panToEntity(999); // non-existent entity

      expect(spy).not.toHaveBeenCalled();
    });
  });

  describe("panToPosition", () => {
    it("calls setView with the given Arma position", () => {
      const manifest = makeManifest({ endFrame: 9 });
      engine.loadRecording(manifest);

      const spy = vi.spyOn(renderer, "setView");
      engine.panToPosition([5000, 6000]);

      expect(spy).toHaveBeenCalledWith([5000, 6000]);
    });
  });

  describe("vehicleRole propagation", () => {
    it("propagates vehicleRole and per-frame role onto EntitySnapshot in both in-memory and chunked modes", () => {
      engine.loadRecording(
        makeManifest({
          entities: [
            makeEntityDef({
              id: 1,
              positions: [{ position: [10, 20], direction: 0, alive: 1, isInVehicle: true, role: "Man", vehicleRole: "driver" }],
            }),
          ],
        }),
      );
      expect(engine.entitySnapshots().get(1)?.vehicleRole).toBe("driver");
      expect(engine.entitySnapshots().get(1)?.role).toBe("Man");

      const chunkState: EntityState = {
        position: [10, 20],
        direction: 0,
        alive: 1,
        isInVehicle: true,
        role: "Tank Loader",
        vehicleRole: "Turret",
      };
      const chunks = makeMockChunkManager({ entities: new Map([[1, [chunkState]]]) } as ChunkData);
      engine.loadRecording(
        makeManifest({
          version: 2,
          entities: [makeEntityDef({ id: 1, endFrame: 5, positions: undefined })],
        }),
        chunks,
      );
      expect(engine.entitySnapshots().get(1)?.vehicleRole).toBe("Turret");
      expect(engine.entitySnapshots().get(1)?.role).toBe("Tank Loader");
    });
  });

  describe("ACE3 FRIES / fastroping helper vehicle exclusion", () => {
    it("excludes dummy helper helicopters while preserving real helicopters", () => {
      engine.loadRecording(
        makeManifest({
          entities: [
            makeEntityDef({
              id: 10,
              type: "heli",
              name: "UH-60M",
              className: "B_Heli_Transport_01_F",
              positions: [{ position: [100, 200, 30], direction: 90, alive: 1, crewIds: [] }],
            }),
            makeEntityDef({
              id: 11,
              type: "heli",
              name: "MH-9 Hummingbird",
              positions: [{ position: [120, 200, 30], direction: 90, alive: 1, crewIds: [] }],
            }),
            makeEntityDef({
              id: 12,
              type: "heli",
              name: "Helicopter",
              positions: [{ position: [100, 200, 30], direction: 90, alive: 1, crewIds: [] }],
            }),
            makeEntityDef({
              id: 13,
              type: "heli",
              name: "Helicopter",
              className: "ace_fastroping_helper",
              positions: [{ position: [100, 200, 20], direction: 90, alive: 1, crewIds: [] }],
            }),
            makeEntityDef({
              id: 14,
              type: "heli",
              name: "Helicopter",
              className: "ACE_friesAnchorBar",
              positions: [{ position: [100, 200, 31], direction: 90, alive: 1, crewIds: [] }],
            }),
          ],
        }),
      );

      expect(engine.entityManager.getEntity(10)?.name).toBe("UH-60M");
      expect(engine.entityManager.getEntity(11)?.name).toBe("MH-9 Hummingbird");
      expect(engine.entityManager.getEntity(12)).toBeNull();
      expect(engine.entityManager.getEntity(13)).toBeNull();
      expect(engine.entityManager.getEntity(14)).toBeNull();
      expect([...engine.entitySnapshots().keys()]).toEqual([10, 11]);
    });
  });

  describe("foreground hitch clamp vs background-tab discard", () => {
    it("clamps foreground stalls (100-1000 ms) to 100 ms and discards >1000 ms tab resumes", () => {
      let now = 1000;
      const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => now);
      const rafCbs: FrameRequestCallback[] = [];
      const rafSpy = vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
        rafCbs.push(cb);
        return rafCbs.length;
      });
      const cancelSpy = vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation(() => {});
      try {
        engine.loadRecording(makeManifest({ endFrame: 20, captureDelayMs: 100 }));
        engine.setSpeed(1);
        engine.play();
        expect(engine.currentFrame()).toBe(0);

        // Foreground hitch of 250ms clamps to 100ms -> advances exactly 1 frame (not 0, not 2)
        now += 250;
        rafCbs.pop()?.(now);
        expect(engine.currentFrame()).toBe(1);

        // Background-tab resume of 5000ms is discarded -> advances 0 frames
        now += 5000;
        rafCbs.pop()?.(now);
        expect(engine.currentFrame()).toBe(1);
      } finally {
        engine.pause();
        nowSpy.mockRestore();
        rafSpy.mockRestore();
        cancelSpy.mockRestore();
      }
    });
  });
});

it("keeps the mock renderer usable for a bounds-fit request", () => {
  const renderer = new MockRenderer();
  renderer.fitBounds([0, 0], [100, 100]);
  expect(renderer.getCenter()).toEqual([0, 0]);
});
