import { describe, it, expect, vi, afterEach } from "vitest";
import { createRoot, createSignal } from "solid-js";
import { MockRenderer } from "../../../renderers/mockRenderer";
import { MarkerManager } from "../../../playback/markerManager";
import { PlaybackEngine } from "../../../playback/engine";
import { useRenderBridge } from "../useRenderBridge";
import { setLeftPanelVisible } from "../shortcuts";
import {
  setDeathHeatmapVisible,
  setExplosionsVisible,
  setTrailMode,
  setTrajectoryMode,
  setTransmissionsVisible,
} from "../viewOptions";
import { SIDE_COLORS_BRIGHT } from "../../../config/sideColors";
import { unitDef, vehicleDef, makeManifest, killedEvent } from "./testHelpers";
import type { BriefingMarkerDef, EntityMarkerOpts, EntityMarkerState } from "../../../renderers/renderer.types";
import type { TimeMode } from "../../../playback/time";
import type { EntityDef, EventDef, EntityState } from "../../../data/types";

/** Last element; the project's TS lib target has no Array.prototype.at. */
function last<T>(items: T[]): T {
  return items[items.length - 1];
}

function flush(): Promise<void> {
  return new Promise((resolve) => queueMicrotask(resolve));
}

async function flushMany(times = 6): Promise<void> {
  for (let i = 0; i < times; i++) await flush();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function stationary(x: number, y: number, count: number): EntityState[] {
  return Array.from({ length: count }, () => ({ position: [x, y, 0], direction: 0, alive: 1 as const }));
}

function trackPath(count: number, scale = 2): EntityState[] {
  return Array.from({ length: count }, (_, i) => ({
    position: [i * scale, i * 3, 0],
    direction: 0,
    alive: 1 as const,
  }));
}

interface Harness {
  engine: PlaybackEngine;
  renderer: MockRenderer;
  created: () => BriefingMarkerDef[];
  updates: () => { handle: unknown; state: any }[];
  removedHandles: () => unknown[];
  removedEntityMarkers: () => unknown[];
  entityMarkers: () => { id: number; opts: EntityMarkerOpts }[];
  /** Per-frame states sent for one entity's own handle, oldest first. */
  entityUpdatesFor: (id: number) => EntityMarkerState[];
  dispose: () => void;
}

function harness(
  entities: EntityDef[],
  events: EventDef[] = [],
  endFrame = 400,
  timeMode?: () => TimeMode,
): Harness {
  const renderer = new MockRenderer();
  const engine = new PlaybackEngine(renderer);
  const markerManager = new MarkerManager(renderer);

  const created = vi.spyOn(renderer, "createBriefingMarker");
  const updates = vi.spyOn(renderer, "updateBriefingMarker");
  const removed = vi.spyOn(renderer, "removeBriefingMarker");
  const removedEntities = vi.spyOn(renderer, "removeEntityMarker");
  const entityMarkers = vi.spyOn(renderer, "createEntityMarker");
  const entityUpdates = vi.spyOn(renderer, "updateEntityMarker");

  engine.loadRecording(makeManifest(entities, events, endFrame));

  const disposeRoot = createRoot((dispose) => {
    useRenderBridge(engine, renderer, markerManager, timeMode);
    return dispose;
  });

  return {
    engine,
    renderer,
    created: () => created.mock.calls.map((call) => call[0]),
    updates: () => updates.mock.calls.map(([handle, state]) => ({ handle, state })),
    removedHandles: () => removed.mock.calls.map((call) => call[0]),
    removedEntityMarkers: () => removedEntities.mock.calls.map((call) => call[0]),
    entityMarkers: () => entityMarkers.mock.calls.map(([id, opts]) => ({ id, opts })),
    entityUpdatesFor: (id: number) => {
      // createEntityMarker takes the id and returns the handle every later
      // update is keyed by, so the handle comes from the spy's result, not its args.
      const created = entityMarkers.mock.calls.findIndex(([mid]) => mid === id);
      if (created < 0) return [];
      const handle = entityMarkers.mock.results[created]?.value;
      return entityUpdates.mock.calls
        .filter(([updated]) => updated === handle)
        .map(([, state]) => state);
    },
    dispose: () => {
      disposeRoot();
      engine.dispose();
      vi.restoreAllMocks();
    },
  };
}

const pingEvent = (
  frameNum: number,
  payload: Partial<{ curatorId: number; unitId: number; name: string; side: string; x: number; y: number }> = {},
): EventDef =>
  ({
    frameNum,
    type: "zeusPing",
    payload: { curatorId: 1, unitId: 1, name: "Nosey", side: "WEST", x: 100, y: 200, ...payload },
  }) as EventDef;

const moduleEvent = (
  frameNum: number,
  payload: Record<string, unknown> = {},
): EventDef =>
  ({
    frameNum,
    type: "zeusModule",
    payload: { curatorId: 7, curatorName: "Director", displayName: "Mine Field", x: 300, y: 400, ...payload },
  }) as EventDef;

const explosionEvent = (frameNum: number, payload: Record<string, unknown> = {}): EventDef =>
  ({
    frameNum,
    type: "explosion",
    payload: { x: 120, y: 240, ammo: "M_Shot", name: "Mortar", radius: 25, power: 1, firerId: 1, vehicleId: 0, side: "WEST", source: "projectile", ...payload },
  }) as EventDef;

const pingLabels = (defs: BriefingMarkerDef[]) => defs.filter((d) => d.textClass === "zeus-ping-label");
const moduleLabels = (defs: BriefingMarkerDef[]) => defs.filter((d) => d.textClass === "zeus-module-label");
const ellipses = (defs: BriefingMarkerDef[]) => defs.filter((d) => d.shape === "ELLIPSE");

afterEach(() => {
  setTrailMode("off");
  setDeathHeatmapVisible(false);
  setExplosionsVisible(true);
  setTrajectoryMode("advanced");
  setTransmissionsVisible(false);
  setLeftPanelVisible(true);
  vi.restoreAllMocks();
});

describe("useRenderBridge — zeus ping overlay", () => {
  it("draws a ping icon and label while the ping is live", async () => {
    const h = harness([unitDef({ id: 1 })], [pingEvent(5)]);
    try {
      h.engine.seekTo(5);
      await flushMany();

      const defs = h.created();
      const labels = pingLabels(defs);
      expect(labels).toHaveLength(1);
      expect(labels[0].text).toContain("[Zeus ping]");
      expect(labels[0].text).toContain("Nosey");
      expect(labels[0].layer).toBe("systemMarkers");
      expect(labels[0].side).toBe("GLOBAL");

      const icons = defs.filter((d) => d.type === "zeus");
      expect(icons).toHaveLength(1);
      expect(icons[0].layer).toBe("systemMarkers");

      // The icon carries the pinged player's side colour, without the leading #.
      expect(icons[0].color).toBe(SIDE_COLORS_BRIGHT.WEST.replace("#", ""));

      const latest = last(h.updates())!;
      expect(latest.state.position).toEqual([100, 200]);
      expect(latest.state.alpha).toBeGreaterThan(0);
    } finally {
      h.dispose();
    }
  });

  it("removes both ping markers once the ping ages out of its lifetime", async () => {
    const h = harness([unitDef({ id: 1 })], [pingEvent(5)]);
    try {
      h.engine.seekTo(5);
      await flushMany();
      expect(h.created().filter((d) => d.type === "zeus")).toHaveLength(1);

      const before = h.removedHandles().length;
      h.engine.seekTo(5 + 180); // lifetime is 180 frames at a 1 s capture delay
      await flushMany();

      expect(h.removedHandles().length).toBe(before + 2);
    } finally {
      h.dispose();
    }
  });

  it("rebuilds the label when a second ping joins the group", async () => {
    const h = harness([unitDef({ id: 1 })], [
      pingEvent(5),
      pingEvent(6, { x: 105, y: 205 }), // within the 25 m group radius
    ]);
    try {
      h.engine.seekTo(5);
      await flushMany();
      const firstText = pingLabels(h.created())[0].text ?? "";
      expect(firstText).not.toContain("\n");

      h.engine.seekTo(6);
      await flushMany();

      const labels = pingLabels(h.created());
      expect(labels.length).toBeGreaterThan(1);
      const text = last(labels)!.text ?? "";
      expect(text).toContain("\n");
      expect(text.split("\n")).toHaveLength(2);
      // The whole divIcon is rebuilt, so the rendered label really changed.
      expect(text).not.toBe(firstText);
    } finally {
      h.dispose();
    }
  });

  it("keeps pings from the same player that land far apart as separate groups", async () => {
    const h = harness([unitDef({ id: 1 })], [
      pingEvent(5),
      pingEvent(6, { x: 900, y: 900 }), // far outside the 25 m group radius
    ]);
    try {
      h.engine.seekTo(6);
      await flushMany();

      const labels = pingLabels(h.created());
      expect(labels).toHaveLength(2);
      // Two places, two labels: collapsing them would hide where the second
      // ping actually landed.
      for (const label of labels) {
        expect(label.text).not.toContain("\n");
      }
    } finally {
      h.dispose();
    }
  });

  it("passes the recorded unit name through as plain text in the ping label", async () => {
    const h = harness([unitDef({ id: 1 })], [
      pingEvent(5, { name: '<img src=x onerror="alert(1)">' }),
    ]);
    try {
      h.engine.seekTo(5);
      await flushMany();

      const text = pingLabels(h.created())[0].text ?? "";
      expect(text).toContain('[Zeus ping] - <img src=x onerror="alert(1)"> - ');
    } finally {
      h.dispose();
    }
  });

  it("labels an unnamed pinger by unit id", async () => {
    const h = harness([unitDef({ id: 1 })], [pingEvent(5, { name: "" })]);
    try {
      h.engine.seekTo(5);
      await flushMany();
      expect(pingLabels(h.created())[0].text).toContain("Unit 1");
    } finally {
      h.dispose();
    }
  });

  it("falls back to the default colour for an unknown side", async () => {
    const h = harness([unitDef({ id: 1 })], [pingEvent(5, { side: "NOPE" })]);
    try {
      h.engine.seekTo(5);
      await flushMany();
      expect(h.created().find((d) => d.type === "zeus")!.color).toBe("ffcc00");
    } finally {
      h.dispose();
    }
  });

  it("rebuilds ping labels when the time mode changes", async () => {
    const [mode, setMode] = createSignal<TimeMode>("elapsed");
    const h = harness([unitDef({ id: 1 })], [pingEvent(5)], 400, mode);
    try {
      h.engine.seekTo(5);
      await flushMany();
      const first = last(pingLabels(h.created()))!.text;

      setMode("mission");
      await flushMany();

      const latest = last(pingLabels(h.created()))!.text;
      expect(latest).not.toBe(first);
      expect(pingLabels(h.created()).length).toBeGreaterThan(1);
    } finally {
      h.dispose();
    }
  });
});

describe("useRenderBridge — zeus module overlay", () => {
  it("draws a module overlay labelled with curator, module and target", async () => {
    const h = harness([unitDef({ id: 1 })], [
      moduleEvent(10, { attachedName: "Objective" }),
    ]);
    try {
      h.engine.seekTo(10);
      await flushMany();

      const labels = moduleLabels(h.created());
      expect(labels).toHaveLength(1);
      const text = labels[0].text ?? "";
      expect(text).toContain("[Zeus module]");
      expect(text).toContain("Director");
      expect(text).toContain("Mine Field");
      expect(text).toContain("Objective");

      expect(h.created().filter((d) => d.type === "zeus")).toHaveLength(1);
      expect(last(h.updates())!.state.position).toEqual([300, 400]);
    } finally {
      h.dispose();
    }
  });

  it("labels an unattached module by curator id when no name was recorded", async () => {
    const h = harness([unitDef({ id: 1 })], [
      moduleEvent(10, { curatorName: "", displayName: "Ammo Box" }),
    ]);
    try {
      h.engine.seekTo(10);
      await flushMany();
      const text = moduleLabels(h.created())[0].text ?? "";
      expect(text).toContain("Zeus 7");
      expect(text).toContain("Ammo Box");
      expect(text).not.toMatch(/ - - /);
    } finally {
      h.dispose();
    }
  });

  it("removes module markers past the 30 s module lifetime", async () => {
    const h = harness([unitDef({ id: 1 })], [moduleEvent(10)]);
    try {
      h.engine.seekTo(10);
      await flushMany();
      const before = h.removedHandles().length;

      h.engine.seekTo(40);
      await flushMany();
      expect(h.removedHandles().length).toBe(before + 2);
    } finally {
      h.dispose();
    }
  });

  it("fades a module as the playhead moves away from its placement", async () => {
    const h = harness([unitDef({ id: 1 })], [moduleEvent(10)]);
    try {
      h.engine.seekTo(10);
      await flushMany();
      const fresh = last(h.updates())!.state.alpha;

      h.engine.seekTo(37);
      await flushMany();
      const older = last(h.updates())!.state.alpha;

      expect(fresh).toBeGreaterThan(older);
      expect(older).toBeGreaterThan(0);
    } finally {
      h.dispose();
    }
  });

  it("passes recorded module names through as plain text", async () => {
    const h = harness([unitDef({ id: 1 })], [
      moduleEvent(10, { curatorName: "<b>Z</b>", displayName: '<i>M</i>', attachedName: "<u>T</u>" }),
    ]);
    try {
      h.engine.seekTo(10);
      await flushMany();
      const text = moduleLabels(h.created())[0].text ?? "";
      expect(text).toContain("[Zeus module] - <b>Z</b> - <i>M</i> - <u>T</u> - ");
    } finally {
      h.dispose();
    }
  });
});

describe("useRenderBridge — explosion blast circles", () => {
  it("draws core and concentric outer blast rings sized by the ammo radius", async () => {
    const h = harness([unitDef({ id: 1 })], [explosionEvent(10, { radius: 25 })]);
    try {
      h.engine.seekTo(10);
      await flushMany();

      const circles = ellipses(h.created());
      expect(circles).toHaveLength(2);
      const outer = circles.find((c) => c.brush === "SolidBorder")!;
      const core = circles.find((c) => c.brush === "Solid")!;
      expect(core.size).toEqual([25, 25]);
      expect(core.layer).toBe("systemMarkers");
      expect(outer.size![0]).toBeGreaterThan(25);
      expect(outer.dashArray).toBe("6 4");
      // The biggest class of blast gets the most alarming colour.
      expect(core.color).toBe("ff2d2d");

      const latest = last(h.updates())!;
      expect(latest.state.position).toEqual([120, 240]);
      expect(latest.state.alpha).toBeCloseTo(0.3, 5);
    } finally {
      h.dispose();
    }
  });

  it("colours small and medium core blasts differently", async () => {
    for (const [radius, color] of [[8, "ff9d3d"], [12, "ff5c2d"], [30, "ff2d2d"]] as const) {
      const h = harness([unitDef({ id: 1 })], [explosionEvent(10, { radius })]);
      try {
        h.engine.seekTo(10);
        await flushMany();
        const core = ellipses(h.created()).find((c) => c.brush === "Solid")!;
        expect(core.color).toBe(color);
      } finally {
        h.dispose();
      }
    }
  });

  it("fades a blast as the playhead moves past it and removes both rings after 6 s", async () => {
    const h = harness([unitDef({ id: 1 })], [explosionEvent(10)]);
    try {
      h.engine.seekTo(10);
      await flushMany();
      const peak = last(h.updates())!.state.alpha;

      h.engine.seekTo(14);
      await flushMany();
      const fading = last(h.updates())!.state.alpha;
      expect(fading).toBeLessThan(peak);

      const before = h.removedHandles().length;
      h.engine.seekTo(16);
      await flushMany();
      expect(h.removedHandles().length).toBe(before + 2);
    } finally {
      h.dispose();
    }
  });

  it("removes active blast circles when explosions overlay is toggled off and still draws recorded blasts when catalog explosives are disabled", async () => {
    const h = harness([unitDef({ id: 1 })], [explosionEvent(10, { radius: 25 })]);
    try {
      h.engine.setMunitionsCatalog({
        schemaVersion: 1,
        features: { explosives: false, ballistics: true },
        sourceCount: 0,
        munitionCount: 0,
        munitions: [],
      });
      h.engine.seekTo(10);
      await flushMany();
      expect(ellipses(h.created()).length).toBeGreaterThanOrEqual(1);

      const beforeRemove = h.removedHandles().length;
      setExplosionsVisible(false);
      await flushMany();
      expect(h.removedHandles().length).toBeGreaterThan(beforeRemove);
    } finally {
      h.dispose();
    }
  });
});

describe("useRenderBridge — ballistic firelines and multi-frame carry-over", () => {
  it("staggers multi-round bursts, carries long-range flights across consecutive frames, and clears on seek", async () => {
    // 2500m rifle shot takes > 1s captureDelay, so it must carry over into frame 11.
    const positions = stationary(0, 0, 20);
    const shooter = unitDef({
      id: 1,
      positions,
      framesFired: [
        [10, [2500, 0]],
        [10, [2500, 10]],
      ],
    });
    const h = harness([shooter], [], 20);
    const addLineSpy = vi.spyOn(h.renderer, "addLine");
    try {
      h.engine.seekTo(10);
      await flushMany();
      const frame10Opts = addLineSpy.mock.calls.map((c) => c[2]);
      expect(frame10Opts).toHaveLength(2);
      expect(frame10Opts[0].animated).toBe(true);
      expect(frame10Opts[0].launchOffsetSec).toBe(0);
      expect(frame10Opts[1].launchOffsetSec).toBeGreaterThan(0);

      // Advancing consecutively to frame 11 carries both in-flight shots with initialElapsedSec = 1s.
      addLineSpy.mockClear();
      h.engine.seekTo(11);
      await flushMany();
      expect(addLineSpy.mock.calls.length).toBe(2);
      expect(addLineSpy.mock.calls[0][2].initialElapsedSec).toBeCloseTo(1, 5);

      // Jumping non-consecutively clears carried shots.
      addLineSpy.mockClear();
      h.engine.seekTo(15);
      await flushMany();
      expect(addLineSpy.mock.calls.length).toBe(0);
    } finally {
      h.dispose();
    }
  });

  it("uses host vehicle ballistic profile when a crew unit precedes its tank in entities, and falls back to static lines on DOM renderer", async () => {
    const crewPos = Array.from({ length: 15 }, () => ({
      position: [100, 100, 0] as [number, number, number],
      direction: 0,
      alive: 1 as const,
      isInVehicle: true,
    }));
    const tankPos = Array.from({ length: 15 }, () => ({
      position: [100, 100, 0] as [number, number, number],
      direction: 0,
      alive: 1 as const,
      crewIds: [1],
    }));
    const gunner = unitDef({
      id: 1,
      positions: crewPos,
      framesFired: [[5, [2000, 100]]],
    });
    const tank = vehicleDef({ id: 2, type: "tank", positions: tankPos });

    // Unit before vehicle matches real v1/v2 entity ordering.
    const h = harness([gunner, tank], [], 15);
    const addLineSpy = vi.spyOn(h.renderer, "addLine");
    try {
      h.engine.seekTo(5);
      await flushMany();
      expect(addLineSpy).toHaveBeenCalled();
      // Tank cannon default muzzle velocity is 1550 m/s (vs 820 m/s rifle).
      expect(addLineSpy.mock.calls[0][2].speedMps).toBe(1550);

      // When renderer does not support animated lines (DOM renderer), draw static lines with no carry-over.
      (h.renderer as any).supportsAnimatedLines = false;
      addLineSpy.mockClear();
      h.engine.seekTo(4);
      await flushMany();
      h.engine.seekTo(5);
      await flushMany();
      expect(addLineSpy.mock.calls[0][2].animated).toBeUndefined();
      addLineSpy.mockClear();
      h.engine.seekTo(6);
      await flushMany();
      expect(addLineSpy).not.toHaveBeenCalled();
    } finally {
      h.dispose();
    }
  });

  it("delivers catalog muzzle speeds to addLine from v2 display names, formatted combat events, and on-demand sidecars without dropping carried tracers", async () => {
    const catalog = {
      schemaVersion: 1,
      features: { explosives: true, ballistics: true },
      sourceCount: 1,
      munitionCount: 0,
      ballisticCount: 2,
      munitions: [],
      ballistics: [
        {
          ammo: "B_556x45_Ball",
          displayName: "5.56 mm 30Rnd Mag",
          initSpeed: 920,
          airFriction: -0.0011,
          weapons: ["arifle_MXC_F"],
          magazines: ["30Rnd_556_Std", "30Rnd_556_Sub"],
          aliases: ["5.56 mm 30Rnd Sub", "MXC 6.5 mm"],
          magazineSpeeds: { "30rnd_556_sub": 310, "5.56 mm 30rnd sub": 310 },
          weaponSpeeds: { arifle_mxc_f: -0.8, "mxc 6.5 mm": -0.8 },
        },
        {
          ammo: "G_40mm_HE",
          initSpeed: 80,
          magazines: ["1Rnd_HE_Grenade_shell"],
        },
      ],
    };

    // 1. Native v2 per-shot display names (the exact format ingestion writes) on an AI unit.
    const aiShooter = unitDef({
      id: 1,
      isPlayer: false,
      positions: stationary(0, 0, 20),
      framesFired: [
        [5, [400, 0], "MXC 6.5 mm", "5.56 mm 30Rnd Sub"], // 310 * 0.8 = 248 m/s (carries into frame 6)
        [5, [200, 0]], // unannotated second shot on same frame
        [6, [2500, 0]], // unannotated AI shot resolved via "weapon [magazine]" combat event (736 m/s, carries into frame 7)
      ],
    });
    const victim = unitDef({ id: 2, isPlayer: false, side: "EAST", positions: stationary(2500, 0, 20) });
    // 2. Player with deferred inventory sidecar arriving on frame 7 while frame 6's 2.5km shot is in flight.
    const playerShooter = unitDef({
      id: 3,
      isPlayer: true,
      positions: stationary(10, 10, 20),
      framesFired: [[7, [500, 10]]],
    });

    const sidecarDeferred = deferred<EventDef[]>();
    const renderer = new MockRenderer();
    const engine = new PlaybackEngine(renderer);
    const markerManager = new MarkerManager(renderer);
    engine.setMunitionsCatalog(catalog);

    const mockChunkMgr = {
      loadManifest: vi.fn(),
      loadChunk: vi.fn(),
      ensureLoaded: vi.fn().mockResolvedValue(undefined),
      getChunkForFrame: vi.fn().mockReturnValue(null),
      cachedChunks: () => [],
      clear: vi.fn(),
      getManifest: vi.fn().mockReturnValue(null),
      setCallbacks: vi.fn(),
      loadPlayerSnapshots: vi.fn().mockReturnValue(sidecarDeferred.promise),
    } as any;

    engine.loadRecording(
      {
        ...makeManifest(
          [aiShooter, victim, playerShooter],
          [{ frameNum: 6, type: "hit", victimId: 2, causedById: 1, distance: 2500, weapon: "MXC 6.5 mm [5.56 mm 30Rnd Mag]" }],
          20,
        ),
        snapshotUnitIds: [3],
      },
      mockChunkMgr,
    );

    const addLineSpy = vi.spyOn(renderer, "addLine");
    const disposeRoot = createRoot((dispose) => {
      useRenderBridge(engine, renderer, markerManager);
      return dispose;
    });
    try {
      // Frame 5: native v2 display names resolve 310 * 0.8 = 248 m/s for AI.
      addLineSpy.mockClear();
      engine.seekTo(5);
      await flushMany();
      expect(addLineSpy).toHaveBeenCalled();
      expect(addLineSpy.mock.calls[0][2].speedMps).toBe(248);

      // Frame 6: frame 5's 248 m/s shot carries over, and frame 6's "MXC 6.5 mm [5.56 mm 30Rnd Mag]"
      // combat event resolves 920 * 0.8 = 736 m/s (and carries over its 2.5km flight into frame 7).
      addLineSpy.mockClear();
      engine.seekTo(6);
      await flushMany();
      expect(addLineSpy.mock.calls.some((c) => c[2].speedMps === 248)).toBe(true);
      expect(last(addLineSpy.mock.calls)![2].speedMps).toBe(736);

      // Frame 7: player fires -> triggers sidecar fetch while frame 6's 736 m/s shot is carried over.
      addLineSpy.mockClear();
      engine.seekTo(7);
      await flushMany();
      expect(mockChunkMgr.loadPlayerSnapshots).toHaveBeenCalledWith(3);

      // When the sidecar resolves on the same frame 7, BOTH the carried 736 m/s shot from frame 6
      // AND the player's newly-resolved 736 m/s shot (ignoring unrelated 40mm mag) must be rendered.
      addLineSpy.mockClear();
      sidecarDeferred.resolve([
        {
          frameNum: 0,
          type: "inventorySnapshot",
          payload: {
            unitId: 3,
            playerUid: "u3",
            reason: "periodic",
            massUnits: 100,
            load: 0.2,
            uniform: { class: "", items: [] },
            vest: { class: "", items: [] },
            backpack: { class: "", items: [] },
            headgear: { class: "" },
            goggles: { class: "" },
            weapons: [{ slot: "primary", class: "arifle_MXC_F", name: "MXC 6.5 mm", attachments: [] }],
            magazines: [
              { cat: "magazines", class: "1Rnd_HE_Grenade_shell", name: "40mm HE", count: 2, loadedCount: 1, totalRounds: 2 },
              { cat: "magazines", class: "30Rnd_556_Std", name: "5.56 mm 30Rnd Mag", count: 4, loadedCount: 1, totalRounds: 120 },
            ],
            assignedItems: [],
          },
        } as unknown as EventDef,
      ]);
      await flushMany();
      // Frame 5's subsonic 248 m/s shot (400m -> >2s flight), frame 6's 736 m/s shot (2.5km),
      // and frame 7's newly-resolved player shot (736 m/s) must all render after sidecar arrival.
      expect(addLineSpy.mock.calls.length).toBe(3);
      expect(addLineSpy.mock.calls[0][2].initialElapsedSec).toBeCloseTo(2, 5);
      expect(addLineSpy.mock.calls[0][2].speedMps).toBe(248);
      expect(addLineSpy.mock.calls[1][2].initialElapsedSec).toBeCloseTo(1, 5);
      expect(addLineSpy.mock.calls[1][2].speedMps).toBe(736);
      expect(addLineSpy.mock.calls[2][2].initialElapsedSec).toBe(0);
      expect(addLineSpy.mock.calls[2][2].speedMps).toBe(736);
    } finally {
      disposeRoot();
      engine.dispose();
    }
  });

  it("does not refetch a failing player snapshot sidecar on subsequent firing frames", async () => {
    const shooter = unitDef({
      id: 9,
      isPlayer: true,
      positions: stationary(0, 0, 15),
      framesFired: [
        [2, [200, 0]],
        [3, [210, 0]],
        [4, [220, 0]],
      ],
    });
    const loadPlayerSnapshots = vi.fn().mockRejectedValue(new Error("404 missing sidecar"));
    const consoleErr = vi.spyOn(console, "error").mockImplementation(() => {});
    const mockChunkMgr = {
      loadManifest: vi.fn(),
      loadChunk: vi.fn(),
      ensureLoaded: vi.fn().mockResolvedValue(undefined),
      getChunkForFrame: vi.fn().mockReturnValue(null),
      cachedChunks: () => [],
      clear: vi.fn(),
      getManifest: vi.fn().mockReturnValue(null),
      setCallbacks: vi.fn(),
      loadPlayerSnapshots,
    } as any;

    const renderer = new MockRenderer();
    const engine = new PlaybackEngine(renderer);
    const markerManager = new MarkerManager(renderer);
    engine.loadRecording(
      { ...makeManifest([shooter], [], 15), snapshotUnitIds: [9] },
      mockChunkMgr,
    );
    const disposeRoot = createRoot((dispose) => {
      useRenderBridge(engine, renderer, markerManager);
      return dispose;
    });
    try {
      engine.seekTo(2);
      await flushMany();
      engine.seekTo(3);
      await flushMany();
      engine.seekTo(4);
      await flushMany();
      expect(loadPlayerSnapshots).toHaveBeenCalledTimes(1);
    } finally {
      consoleErr.mockRestore();
      disposeRoot();
      engine.dispose();
    }
  });

  it("draws core and outer rings per blast in a barrage", async () => {
    const h = harness([unitDef({ id: 1 })], [
      explosionEvent(10, { x: 100, y: 100 }),
      explosionEvent(11, { x: 500, y: 500 }),
    ]);
    try {
      h.engine.seekTo(11);
      await flushMany();
      const circles = ellipses(h.created());
      expect(circles.filter((c) => c.brush === "Solid")).toHaveLength(2);
      expect(circles.filter((c) => c.brush === "SolidBorder")).toHaveLength(2);
    } finally {
      h.dispose();
    }
  });
});

describe("useRenderBridge — movement trails", () => {
  const trailUnits = (): EntityDef[] => [
    unitDef({ id: 1, name: "Walker", isPlayer: true, endFrame: 100, positions: trackPath(101) }),
    unitDef({ id: 2, name: "AlsoPlayer", isPlayer: true, endFrame: 100, positions: trackPath(101, 5) }),
  ];

  it("draws no trails while the mode is off", async () => {
    const h = harness(trailUnits());
    try {
      h.engine.seekTo(60);
      await flushMany();
      expect(h.created().filter((d) => d.shape === "POLYLINE")).toHaveLength(0);
    } finally {
      h.dispose();
    }
  });

  it("draws a trail for each on-foot player", async () => {
    setTrailMode("players");
    const h = harness(trailUnits());
    try {
      h.engine.seekTo(60);
      await flushMany();

      const trails = h.created().filter((d) => d.shape === "POLYLINE");
      expect(trails).toHaveLength(2);
      expect(trails[0].layer).toBe("systemMarkers");
      expect(trails[0].side).toBe("GLOBAL");
      expect(trails[0].color).toBe(SIDE_COLORS_BRIGHT.WEST.replace("#", ""));

      const updates = h.updates().filter((u) => Array.isArray(u.state.points));
      expect(updates.length).toBeGreaterThan(0);
      // Samples are windowed behind the playhead, so the newest point is the
      // unit's current position and the trail reads backwards in time.
      const points = last(updates)!.state.points as [number, number][];
      expect(points.length).toBeGreaterThan(2);
      expect(last(updates)!.state.alpha).toBeCloseTo(0.55, 5);
    } finally {
      h.dispose();
    }
  });

  it("excludes players riding in a vehicle", async () => {
    setTrailMode("players");
    const h = harness([
      unitDef({
        id: 1, isPlayer: true, endFrame: 100,
        positions: trackPath(101).map((s) => ({ ...s, isInVehicle: true })),
      }),
    ]);
    try {
      h.engine.seekTo(60);
      await flushMany();
      expect(h.created().filter((d) => d.shape === "POLYLINE")).toHaveLength(0);
    } finally {
      h.dispose();
    }
  });

  it("draws a trail only for the followed unit in followed mode", async () => {
    setTrailMode("followed");
    const h = harness(trailUnits());
    try {
      h.engine.seekTo(60);
      await flushMany();
      expect(h.created().filter((d) => d.shape === "POLYLINE")).toHaveLength(0);

      h.engine.followEntity(2);
      await flushMany();

      const trails = h.created().filter((d) => d.shape === "POLYLINE");
      expect(trails).toHaveLength(1);
      // The followed unit's path advances 5 m per frame.
      expect(last(last(h.updates())!.state.points)).toEqual([60 * 5, 60 * 3]);
    } finally {
      h.dispose();
    }
  });

  it("stops drawing when the follow target is cleared", async () => {
    setTrailMode("followed");
    const h = harness(trailUnits());
    try {
      h.engine.followEntity(1);
      h.engine.seekTo(60);
      await flushMany();
      expect(h.created().filter((d) => d.shape === "POLYLINE")).toHaveLength(1);

      const before = h.removedHandles().length;
      h.engine.unfollowEntity();
      await flushMany();
      expect(h.removedHandles().length).toBe(before + 1);
    } finally {
      h.dispose();
    }
  });

  it("removes trails when the mode turns off", async () => {
    setTrailMode("players");
    const h = harness(trailUnits());
    try {
      h.engine.seekTo(60);
      await flushMany();
      expect(h.created().filter((d) => d.shape === "POLYLINE")).toHaveLength(2);

      const before = h.removedHandles().length;
      setTrailMode("off");
      await flushMany();
      expect(h.removedHandles().length).toBe(before + 2);
    } finally {
      h.dispose();
    }
  });

  it("does not draw a degenerate one-point trail", async () => {
    setTrailMode("players");
    // Only the current frame resolves, so no window sample can be added.
    // The unit starts at frame 61 and the playhead sits at 62, so none of the
    // window samples at the 3-frame stride resolve and only the current head
    // point exists. One point cannot form a line.
    const h = harness([
      unitDef({ id: 1, isPlayer: true, startFrame: 61, endFrame: 101, positions: trackPath(41) }),
    ]);
    try {
      h.engine.seekTo(62);
      await flushMany();
      expect(h.created().filter((d) => d.shape === "POLYLINE")).toHaveLength(0);
    } finally {
      h.dispose();
    }
  });

  it("reuses cached samples as the playhead advances one frame", async () => {
    setTrailMode("players");
    const h = harness([unitDef({ id: 1, isPlayer: true, endFrame: 100, positions: trackPath(101) })]);
    try {
      h.engine.seekTo(60);
      await flushMany();
      const first = last(h.updates().filter((u) => Array.isArray(u.state.points)))!.state.points;

      h.engine.seekTo(61);
      await flushMany();
      const second = last(h.updates().filter((u) => Array.isArray(u.state.points)))!.state.points;

      // One trail handle only: the existing marker is updated, not recreated.
      expect(h.created().filter((d) => d.shape === "POLYLINE")).toHaveLength(1);
      expect(second.length).toBeGreaterThanOrEqual(first.length);
      expect(last(second)).toEqual([61 * 2, 61 * 3]);
    } finally {
      h.dispose();
    }
  });
});

describe("useRenderBridge — death heatmap", () => {
  const deadly = (): EntityDef[] => [
    unitDef({ id: 1, isPlayer: true, endFrame: 100, positions: trackPath(101) }),
    unitDef({ id: 2, isPlayer: false, side: "EAST", endFrame: 100, positions: trackPath(101, 4) }),
    unitDef({ id: 3, isPlayer: false, side: "EAST", endFrame: 100, positions: trackPath(101, 4) }),
  ];
  const deaths = (): EventDef[] => [killedEvent(10, 2, 1), killedEvent(20, 3, 1)];

  it("draws nothing while the heatmap is hidden", async () => {
    const h = harness(deadly(), deaths());
    try {
      h.engine.seekTo(50);
      await flushMany();
      expect(ellipses(h.created())).toHaveLength(0);
    } finally {
      h.dispose();
    }
  });

  it("draws a blob per death cell once the heatmap is shown", async () => {
    setDeathHeatmapVisible(true);
    const h = harness(deadly(), deaths());
    try {
      h.engine.seekTo(50);
      await flushMany(12);

      const blobs = ellipses(h.created());
      expect(blobs.length).toBeGreaterThan(0);
      expect(blobs[0].color).toBe("ff3b3b");
      expect(blobs[0].brush).toBe("Solid");
      expect(blobs[0].layer).toBe("systemMarkers");
      expect(blobs[0].size![0]).toBeGreaterThan(0);
    } finally {
      h.dispose();
    }
  });

  // A blob's radius is sized against the busiest cell, so it only changes once a
  // cell catches up. The radius is baked into the handle at creation, which means
  // a growing cell has to discard its blob and draw a larger one.
  it("recreates a blob with a larger radius as its cell fills up", async () => {
    setDeathHeatmapVisible(true);
    const h = harness(
      [
        unitDef({ id: 1, isPlayer: true, endFrame: 100, positions: stationary(5, 5, 101) }),
        // Two deaths early in the busy cell at ~(100,100).
        unitDef({ id: 2, isPlayer: false, side: "EAST", endFrame: 100, positions: stationary(100, 100, 101) }),
        unitDef({ id: 3, isPlayer: false, side: "EAST", endFrame: 100, positions: stationary(110, 105, 101) }),
        // One death in the far cell at ~(500,500), joined by a second at frame 20.
        unitDef({ id: 4, isPlayer: false, side: "EAST", endFrame: 100, positions: stationary(500, 500, 101) }),
        unitDef({ id: 5, isPlayer: false, side: "EAST", endFrame: 100, positions: stationary(505, 495, 101) }),
      ],
      [killedEvent(4, 2, 1), killedEvent(5, 3, 1), killedEvent(6, 4, 1), killedEvent(20, 5, 1)],
    );
    try {
      h.engine.seekTo(10);
      await flushMany(12);

      // Busy cell holds 2 deaths, the far cell 1, so it is drawn smaller.
      const radiiEarly = ellipses(h.created()).map((d) => d.size![0]);
      expect(radiiEarly).toHaveLength(2);
      const small = Math.min(...radiiEarly);
      const large = Math.max(...radiiEarly);
      expect(small).toBeLessThan(large);

      const createdBefore = h.created().length;
      const removedBefore = h.removedHandles().length;

      h.engine.seekTo(20);
      await flushMany(12);

      // Both cells now hold 2 deaths, so the small blob is replaced by a bigger one.
      const drawnLate = ellipses(h.created().slice(createdBefore));
      expect(drawnLate.length).toBeGreaterThan(0);
      expect(Math.max(...drawnLate.map((d) => d.size![0]))).toBeGreaterThan(small);
      expect(h.removedHandles().length).toBeGreaterThan(removedBefore);
    } finally {
      h.dispose();
    }
  });

  it("removes every blob when the heatmap is hidden again", async () => {
    setDeathHeatmapVisible(true);
    const h = harness(deadly(), deaths());
    try {
      h.engine.seekTo(50);
      await flushMany(12);
      const drawn = ellipses(h.created()).length;
      expect(drawn).toBeGreaterThan(0);

      const before = h.removedHandles().length;
      setDeathHeatmapVisible(false);
      await flushMany(12);
      expect(h.removedHandles().length).toBe(before + drawn);
    } finally {
      h.dispose();
    }
  });
});

describe("useRenderBridge — entity and vehicle popups", () => {
  it("treats a vehicle with a player crew member as a player marker", async () => {
    const h = harness([
      unitDef({ id: 1, isPlayer: true, endFrame: 50, positions: trackPath(51).map((s) => ({ ...s, isInVehicle: true, vehicleId: 50 })) }),
      unitDef({ id: 2, isPlayer: false, endFrame: 50, positions: trackPath(51).map((s) => ({ ...s, isInVehicle: true, vehicleId: 50 })) }),
      vehicleDef({
        id: 50, isPlayer: false, name: "Offroad", endFrame: 50,
        positions: trackPath(51, 3).map((s) => ({ ...s, crewIds: [1, 2] })),
      }),
    ]);
    try {
      h.engine.seekTo(5);
      await flushMany();

      const vehicle = h.entityMarkers().find((m) => m.id === 50);
      expect(vehicle).toBeDefined();
      expect(vehicle!.opts.isPlayer).toBe(true);
      // Only the player crew member is named in the popup.
      expect(vehicle!.opts.crew).toEqual({ count: 2, names: ["Rifleman"] });
    } finally {
      h.dispose();
    }
  });

  it("leaves a vehicle with no player crew unlabelled as a player marker", async () => {
    const h = harness([
      unitDef({ id: 2, isPlayer: false, endFrame: 50, positions: trackPath(51).map((s) => ({ ...s, isInVehicle: true, vehicleId: 50 })) }),
      vehicleDef({
        id: 50, isPlayer: false, name: "Offroad", endFrame: 50,
        positions: trackPath(51, 3).map((s) => ({ ...s, crewIds: [2] })),
      }),
    ]);
    try {
      h.engine.seekTo(5);
      await flushMany();
      const vehicle = h.entityMarkers().find((m) => m.id === 50);
      expect(vehicle!.opts.isPlayer).toBe(false);
      expect(vehicle!.opts.crew).toEqual({ count: 1, names: [] });
    } finally {
      h.dispose();
    }
  });

  it("drops entity markers for entities that no longer exist", async () => {
    const h = harness([
      unitDef({ id: 1, endFrame: 20, positions: trackPath(21) }),
      unitDef({ id: 2, endFrame: 100, positions: trackPath(101) }),
    ]);
    try {
      h.engine.seekTo(10);
      await flushMany();
      expect(h.entityMarkers().map((m) => m.id)).toContain(1);

      const before = h.removedEntityMarkers().length;
      h.engine.seekTo(30);
      await flushMany();
      // The expired unit's marker handle is released rather than left on screen.
      expect(h.removedEntityMarkers().length).toBeGreaterThan(before);
    } finally {
      h.dispose();
    }
  });

  it("marks a unit hit on the current frame for the renderer", async () => {
    const h = harness(
      [
        unitDef({ id: 1, endFrame: 50, positions: trackPath(51) }),
        unitDef({ id: 2, side: "EAST", endFrame: 50, positions: trackPath(51) }),
      ],
      [{ frameNum: 8, type: "hit", victimId: 2, causedById: 1, weapon: "M4", distance: 10 } as unknown as EventDef],
    );
    try {
      h.engine.seekTo(8);
      await flushMany();

      const victim = h.entityUpdatesFor(2);
      expect(victim.length).toBeGreaterThan(0);
      expect(last(victim)!.hit).toBe(true);

      // The shooter is not flashed alongside the victim.
      const shooter = h.entityUpdatesFor(1);
      expect(shooter.length).toBeGreaterThan(0);
      expect(last(shooter)!.hit).toBe(false);

      // The flash belongs to that one frame only.
      h.engine.seekTo(9);
      await flushMany();
      expect(last(h.entityUpdatesFor(2))!.hit).toBe(false);
    } finally {
      h.dispose();
    }
  });
});

describe("useRenderBridge — renderer plumbing", () => {
  it("enables smoothing only while playing, sized to the frame interval", async () => {
    const renderer = new MockRenderer();
    const engine = new PlaybackEngine(renderer);
    const smoothing = vi.spyOn(renderer, "setSmoothingEnabled");
    const markerManager = new MarkerManager(renderer);
    engine.loadRecording(makeManifest([unitDef({ id: 1 })], [], 100));

    const dispose = createRoot((d) => {
      useRenderBridge(engine, renderer, markerManager);
      return d;
    });
    try {
      await flushMany();
      // Paused at the default 10x speed of a 1 s capture delay: one tenth of a
      // second per frame, which is what the renderer sizes its tween to.
      expect(smoothing).toHaveBeenLastCalledWith(false, 0.1);

      // Smoothing is only worth doing while frames are actually advancing.
      engine.play();
      await flushMany();
      expect(smoothing).toHaveBeenLastCalledWith(true, 0.1);

      engine.pause();
      await flushMany();
      expect(smoothing).toHaveBeenLastCalledWith(false, 0.1);

      engine.setSpeed(1);
      engine.play();
      await flushMany();
      expect(smoothing).toHaveBeenLastCalledWith(true, 1);

      engine.setSpeed(60);
      await flushMany();
      expect(smoothing).toHaveBeenLastCalledWith(true, 1 / 60);

      engine.pause();
      await flushMany();

      // Speed is clamped to 0.1x, so the tween never targets a zero-length interval.
      engine.setSpeed(0);
      await flushMany();
      expect(smoothing).toHaveBeenLastCalledWith(false, 10);
    } finally {
      dispose();
      engine.dispose();
    }
  });

  it("unfollows the entity when the map is dragged", async () => {
    const renderer = new MockRenderer();
    const engine = new PlaybackEngine(renderer);
    const markerManager = new MarkerManager(renderer);
    engine.loadRecording(makeManifest([unitDef({ id: 1 })], [], 100));
    const unfollow = vi.spyOn(engine, "unfollowEntity");

    const dispose = createRoot((d) => {
      useRenderBridge(engine, renderer, markerManager);
      return d;
    });
    try {
      engine.followEntity(1);
      await flush();
      expect(engine.followTarget()).toBe(1);

      // The bridge subscribes to the renderer's dragstart event, so dragging the
      // map releases the follow lock instead of fighting the user's pan.
      const callbacks = (renderer as unknown as { listeners: Map<string, Set<() => void>> }).listeners.get("dragstart");
      expect(callbacks?.size).toBeGreaterThan(0);
      for (const callback of callbacks ?? []) callback();
      await flush();

      expect(unfollow).toHaveBeenCalled();
      expect(engine.followTarget()).toBeNull();
    } finally {
      dispose();
      engine.dispose();
    }
  });

  it("moves the map offset with the side panel", async () => {
    const h = harness([unitDef({ id: 1 })]);
    try {
      await flush();
      expect(document.documentElement.style.getPropertyValue("--leaflet-left-offset"))
        .toBe("calc(var(--pb-panel-width) + 16px)");

      setLeftPanelVisible(false);
      await flush();
      expect(document.documentElement.style.getPropertyValue("--leaflet-left-offset"))
        .toBe("10px");
    } finally {
      h.dispose();
    }
  });

  it("covers remaining overlay edge branches: unnamed crew, empty-side fireline, module label updates, comms DEM catch & skipped peers, trail edges, and death heatmap scrub", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const renderer = new MockRenderer();
    const engine = new PlaybackEngine(renderer);
    const markerManager = new MarkerManager(renderer);
    const [mode, setMode] = createSignal<TimeMode>("elapsed");
    const world = { worldName: "Altis", worldSize: 1000, tileBaseUrl: "https://tiles.invalid", minZoom: 0, maxZoom: 6 };
    const addLine = vi.spyOn(renderer, "addLine");

    // Mock loadWorldDem failure & buildDeathSites failure BEFORE loadRecording
    const demMod = await import("../../../playback/radioRange/demGrid");
    const demSpy = vi.spyOn(demMod, "loadWorldDem").mockRejectedValueOnce(new Error("dem boom"));
    const dhMod = await import("../../../playback/deathHeatmap");
    const buildSpy = vi.spyOn(dhMod, "buildDeathSites").mockRejectedValueOnce(new Error("dh boom"));

    engine.loadRecording({
      ...makeManifest([
        unitDef({ id: 1, name: "", isPlayer: true, endFrame: 20, positions: stationary(10, 20, 21) }),
        unitDef({ id: 3, name: "Speaker", isPlayer: true, endFrame: 20, positions: Array.from({ length: 21 }, () => ({ position: [50, 50], direction: 0, alive: 1 as const })) }),
        unitDef({ id: 4, name: "PeerOffNet", isPlayer: true, endFrame: 20, positions: Array.from({ length: 21 }, () => ({ position: [60, 60], direction: 0, alive: 1 as const })) }),
        unitDef({ id: 5, name: "PeerNoPos", isPlayer: true, startFrame: 15, endFrame: 20, positions: Array.from({ length: 6 }, () => ({ position: [70, 70], direction: 0, alive: 1 as const })) }),
        vehicleDef({ id: 50, endFrame: 20, positions: Array.from({ length: 21 }, () => ({ position: [10, 20], direction: 0, alive: 1 as const, crewIds: [1] })) }),
        unitDef({ id: 52, side: "" as never, framesFired: [[10, [200, 200]]], endFrame: 20, positions: stationary(100, 100, 21) }),
        vehicleDef({
          id: 51,
          name: "CrewlessVeh",
          startFrame: 10,
          endFrame: 20,
          positions: Array.from({ length: 11 }, (_, i) => ({
            position: [100 + i * 5, 100],
            direction: 0,
            alive: 1 as const,
            crewIds: [],
          })),
        }),
      ], [
        { frameNum: 2, type: "zeusModule", payload: { curatorId: 1, displayName: "Mod", className: "c", x: 10, y: 10 } } as unknown as EventDef,
        { frameNum: 2, type: "radioTransmission", payload: { unitId: 3, radio: "R", type: "SW", action: "Start", channel: 1, additional: false, frequency: 100, code: "" } } as unknown as EventDef,
        { frameNum: 2, type: "radioTransmission", payload: { unitId: 999, radio: "R", type: "SW", action: "Start", channel: 1, additional: false, frequency: 100, code: "" } } as unknown as EventDef,
        { frameNum: 5, type: "killed", victimId: 1, causedById: 3, weapon: "AK", distance: 10 } as unknown as EventDef,
      ], 20),
      captureDelayMs: 0,
      times: [{ frameNum: 0, systemTimeUtc: "2026-01-01T12:00:00Z" }],
    });
    engine.setWorldConfig(world);

    const { PlayerSnapshotEvent } = await import("../../../playback/events/playerSnapshotEvent");
    engine.eventManager.addEvent(new PlayerSnapshotEvent(0, "radioSnapshot", 101, { unitId: 1, radios: [] } as never));
    engine.eventManager.addEvent(new PlayerSnapshotEvent(0, "radioSnapshot", 102, { unitId: 3, radios: [{ class: "R", mod: "TFAR", type: "SW", channel: 1, frequency: 100, rangeMeters: 500, additional: false }] } as never));
    engine.eventManager.addEvent(new PlayerSnapshotEvent(0, "radioSnapshot", 103, { unitId: 4, radios: [{ class: "R", mod: "TFAR", type: "SW", channel: 1, frequency: 200, rangeMeters: 500, additional: false }] } as never));
    engine.eventManager.addEvent(new PlayerSnapshotEvent(0, "radioSnapshot", 0, { unitId: 5, radios: [{ class: "R", mod: "TFAR", type: "SW", channel: 1, frequency: 100, rangeMeters: 500, additional: false }] } as never));
    engine.eventManager.addEvent(new PlayerSnapshotEvent(0, "radioSnapshot", 105, { unitId: 999, radios: [{ class: "R", mod: "TFAR", type: "SW", channel: 1, frequency: 100, rangeMeters: 500, additional: false }] } as never));

    setTransmissionsVisible(true);
    setTrailMode("followed");
    engine.followEntity(51);
    setDeathHeatmapVisible(true);

    const dispose = createRoot((d) => {
      useRenderBridge(engine, renderer, markerManager, mode);
      return d;
    });
    try {
      await flushMany();
      expect(errSpy).toHaveBeenCalledWith("Failed to load transmission terrain", expect.any(Error));
      demSpy.mockResolvedValueOnce(undefined);
      engine.setWorldConfig({ ...world, worldName: "Stratis" });
      await flushMany();
      engine.seekTo(2);
      await flushMany();

      // Change time mode while Zeus module is visible (covers 339-350 label recreation)
      setMode("system");
      await flushMany();

      engine.seekTo(10);
      await flushMany();
      expect(addLine).toHaveBeenCalledWith([100, 100, 0], [200, 200], { color: "#FFFFFF", weight: 2, opacity: 0.4 });
      engine.seekTo(18);
      await flushMany();
      engine.seekTo(11);
      await flushMany();
      engine.seekTo(9);
      await flushMany();

      // Retry death heatmap with real death sites at frame 5, show at frame 6 then scrub backward to frame 1 (removes blob on 725-726)
      buildSpy.mockResolvedValueOnce([{ frameNum: 5, x: 10, y: 20 }]);
      setDeathHeatmapVisible(false);
      await flushMany();
      setDeathHeatmapVisible(true);
      engine.seekTo(6);
      await flushMany();
      engine.seekTo(1);
      await flushMany();
    } finally {
      dispose();
      engine.dispose();
    }

    // Separate short root to cover active===false guards on loadWorldDem (465) & buildDeathSites (705)
    const dem = deferred<undefined>();
    const sites = deferred<[]>();
    demSpy.mockClear().mockReturnValueOnce(dem.promise);
    buildSpy.mockClear().mockReturnValueOnce(sites.promise);
    const eng2 = new PlaybackEngine(renderer);
    eng2.loadRecording(makeManifest([unitDef({ id: 1 })], [], 10));
    eng2.setWorldConfig(world);
    setTransmissionsVisible(true);
    setDeathHeatmapVisible(true);
    const disp2 = createRoot((d) => {
      useRenderBridge(eng2, renderer, new MarkerManager(renderer));
      return d;
    });
    try {
      expect(demSpy).toHaveBeenCalledOnce();
      expect(buildSpy).toHaveBeenCalledOnce();
    } finally {
      disp2();
      dem.resolve(undefined);
      sites.resolve([]);
      await flushMany();
      eng2.dispose();
    }

    setTransmissionsVisible(false);
    setTrailMode("off");
    setDeathHeatmapVisible(false);
    errSpy.mockRestore();
    vi.restoreAllMocks();
  });
});
