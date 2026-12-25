import { describe, it, expect, beforeEach } from "vitest";
import { GameEvent } from "../events/gameEvent";
import { HitKilledEvent } from "../events/hitKilledEvent";
import { ConnectEvent } from "../events/connectEvent";
import { PlayerSnapshotEvent } from "../events/playerSnapshotEvent";
import {
  getCounterStateAtFrame,
  type CounterState,
} from "../events/counterEvent";
import { ExplosionEvent, RadioTransmissionEvent } from "../events/supportEvents";
import { EventManager } from "../eventManager";
import { EntityManager } from "../entityManager";
import { Unit } from "../entities/unit";
import type { EntityDef, EntityState } from "../../data/types";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a minimal EntityDef for a unit. */
function unitDef(overrides: Partial<EntityDef> = {}): EntityDef {
  return {
    id: 1,
    type: "man",
    name: "Rifleman",
    side: "WEST",
    groupName: "Alpha 1-1",
    isPlayer: true,
    startFrame: 0,
    endFrame: 100,
    role: "Rifleman",
    ...overrides,
  };
}

/** Build a minimal EntityDef for a vehicle. */
function vehicleDef(overrides: Partial<EntityDef> = {}): EntityDef {
  return {
    id: 10,
    type: "car",
    name: "HMMWV",
    side: "WEST",
    groupName: "",
    isPlayer: false,
    startFrame: 0,
    endFrame: 200,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// GameEvent (base class)
// ---------------------------------------------------------------------------
describe("GameEvent", () => {
  it("stores frameNum, type, and id", () => {
    const event = new GameEvent(42, "hit", 1);
    expect(event.frameNum).toBe(42);
    expect(event.type).toBe("hit");
    expect(event.id).toBe(1);
  });

  it("preserves values after construction", () => {
    const event = new GameEvent(10, "killed", 5);
    // readonly is a compile-time TypeScript guard; verify values persist
    expect(event.frameNum).toBe(10);
    expect(event.type).toBe("killed");
    expect(event.id).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// HitKilledEvent
// ---------------------------------------------------------------------------
describe("HitKilledEvent", () => {
  it("extends GameEvent", () => {
    const event = new HitKilledEvent(100, "killed", 1, 2, 3, 150, "M4A1");
    expect(event).toBeInstanceOf(GameEvent);
    expect(event).toBeInstanceOf(HitKilledEvent);
  });

  it("stores hit/killed specific properties", () => {
    const event = new HitKilledEvent(50, "hit", 1, 10, 20, 300, "AK-74");
    expect(event.frameNum).toBe(50);
    expect(event.type).toBe("hit");
    expect(event.id).toBe(1);
    expect(event.victimId).toBe(10);
    expect(event.causedById).toBe(20);
    expect(event.distance).toBe(300);
    expect(event.weapon).toBe("AK-74");
  });

  it("starts with undefined resolved references", () => {
    const event = new HitKilledEvent(10, "killed", 1, 2, 3, 50, "RPG");
    expect(event.victimName).toBeUndefined();
    expect(event.causerName).toBeUndefined();
    expect(event.victimSide).toBeUndefined();
    expect(event.causerSide).toBeUndefined();
  });

  it("allows setting resolved references", () => {
    const event = new HitKilledEvent(10, "killed", 1, 2, 3, 50, "RPG");
    event.victimName = "Player1";
    event.causerName = "Player2";
    event.victimSide = "WEST";
    event.causerSide = "EAST";

    expect(event.victimName).toBe("Player1");
    expect(event.causerName).toBe("Player2");
    expect(event.victimSide).toBe("WEST");
    expect(event.causerSide).toBe("EAST");
  });
});

// ---------------------------------------------------------------------------
// ConnectEvent
// ---------------------------------------------------------------------------
describe("ConnectEvent", () => {
  it("extends GameEvent", () => {
    const event = new ConnectEvent(20, "connected", 1, "PlayerOne");
    expect(event).toBeInstanceOf(GameEvent);
    expect(event).toBeInstanceOf(ConnectEvent);
  });

  it("stores connect-specific properties", () => {
    const event = new ConnectEvent(30, "disconnected", 5, "SomePlayer");
    expect(event.frameNum).toBe(30);
    expect(event.type).toBe("disconnected");
    expect(event.id).toBe(5);
    expect(event.unitName).toBe("SomePlayer");
  });

  it("distinguishes connected from disconnected", () => {
    const conn = new ConnectEvent(10, "connected", 1, "Player1");
    const disc = new ConnectEvent(20, "disconnected", 2, "Player2");
    expect(conn.type).toBe("connected");
    expect(disc.type).toBe("disconnected");
  });
});

// ---------------------------------------------------------------------------
// Type discrimination
// ---------------------------------------------------------------------------
describe("Type discrimination", () => {
  it("instanceof distinguishes HitKilledEvent from ConnectEvent", () => {
    const events: GameEvent[] = [
      new HitKilledEvent(10, "killed", 1, 2, 3, 100, "M4A1"),
      new ConnectEvent(20, "connected", 2, "Player2"),
      new HitKilledEvent(30, "hit", 3, 4, 5, 50, "AK-74"),
      new ConnectEvent(40, "disconnected", 4, "Player3"),
    ];

    const hitKilled = events.filter((e) => e instanceof HitKilledEvent);
    const connects = events.filter((e) => e instanceof ConnectEvent);

    expect(hitKilled).toHaveLength(2);
    expect(connects).toHaveLength(2);
    hitKilled.forEach((e) => expect(e).toBeInstanceOf(HitKilledEvent));
    connects.forEach((e) => expect(e).toBeInstanceOf(ConnectEvent));
  });

  it("type field discriminates within HitKilledEvent", () => {
    const hit = new HitKilledEvent(10, "hit", 1, 2, 3, 100, "M4A1");
    const killed = new HitKilledEvent(20, "killed", 2, 3, 4, 200, "RPG");
    expect(hit.type).toBe("hit");
    expect(killed.type).toBe("killed");
  });
});

// ---------------------------------------------------------------------------
// CounterState
// ---------------------------------------------------------------------------
describe("CounterState / getCounterStateAtFrame", () => {
  it("returns null for empty events", () => {
    const state: CounterState = {
      active: true,
      type: "respawnTickets",
      sides: ["WEST", "EAST"],
      events: [],
    };
    expect(getCounterStateAtFrame(state, 100)).toBeNull();
  });

  it("returns null when frame is before all events", () => {
    const state: CounterState = {
      active: true,
      type: "respawnTickets",
      sides: ["WEST", "EAST"],
      events: [{ frameNum: 50, values: { WEST: 10, EAST: 10 } }],
    };
    expect(getCounterStateAtFrame(state, 49)).toBeNull();
  });

  it("returns exact match when frame equals event frameNum", () => {
    const state: CounterState = {
      active: true,
      type: "respawnTickets",
      sides: ["WEST", "EAST"],
      events: [{ frameNum: 50, values: { WEST: 10, EAST: 8 } }],
    };
    const result = getCounterStateAtFrame(state, 50);
    expect(result).toEqual({ WEST: 10, EAST: 8 });
  });

  it("returns last event before or at frame", () => {
    const state: CounterState = {
      active: true,
      type: "respawnTickets",
      sides: ["WEST", "EAST"],
      events: [
        { frameNum: 0, values: { WEST: 20, EAST: 20 } },
        { frameNum: 100, values: { WEST: 18, EAST: 17 } },
        { frameNum: 200, values: { WEST: 15, EAST: 14 } },
      ],
    };

    // Before second event
    expect(getCounterStateAtFrame(state, 50)).toEqual({
      WEST: 20,
      EAST: 20,
    });

    // Exactly at second event
    expect(getCounterStateAtFrame(state, 100)).toEqual({
      WEST: 18,
      EAST: 17,
    });

    // Between second and third
    expect(getCounterStateAtFrame(state, 150)).toEqual({
      WEST: 18,
      EAST: 17,
    });

    // At third event
    expect(getCounterStateAtFrame(state, 200)).toEqual({
      WEST: 15,
      EAST: 14,
    });

    // Past all events
    expect(getCounterStateAtFrame(state, 999)).toEqual({
      WEST: 15,
      EAST: 14,
    });
  });

  it("binary search works with many events", () => {
    const events = [];
    for (let i = 0; i < 1000; i++) {
      events.push({
        frameNum: i * 10,
        values: { WEST: 1000 - i, EAST: 1000 - i * 2 },
      });
    }
    const state: CounterState = {
      active: true,
      type: "respawnTickets",
      sides: ["WEST", "EAST"],
      events,
    };

    // Frame 5005 should pick event at frame 5000 (index 500)
    expect(getCounterStateAtFrame(state, 5005)).toEqual({
      WEST: 500,
      EAST: 0,
    });

    // First event
    expect(getCounterStateAtFrame(state, 0)).toEqual({
      WEST: 1000,
      EAST: 1000,
    });

    // Last event
    expect(getCounterStateAtFrame(state, 9990)).toEqual({
      WEST: 1,
      EAST: -998,
    });
  });

  it("returns a copy of values (not a reference)", () => {
    const state: CounterState = {
      active: true,
      type: "respawnTickets",
      sides: ["WEST"],
      events: [{ frameNum: 0, values: { WEST: 10 } }],
    };
    const result = getCounterStateAtFrame(state, 0)!;
    result.WEST = 999;

    // Original should be unchanged
    expect(state.events[0].values.WEST).toBe(10);
  });

  it("handles single event at frame 0", () => {
    const state: CounterState = {
      active: false,
      type: "custom",
      sides: ["WEST"],
      events: [{ frameNum: 0, values: { WEST: 42 } }],
    };
    expect(getCounterStateAtFrame(state, 0)).toEqual({ WEST: 42 });
    expect(getCounterStateAtFrame(state, 1000)).toEqual({ WEST: 42 });
  });
});

// ---------------------------------------------------------------------------
// EventManager
// ---------------------------------------------------------------------------
describe("EventManager", () => {
  let mgr: EventManager;

  beforeEach(() => {
    mgr = new EventManager();
  });

  describe("addEvent / getAll", () => {
    it("stores and returns events in insertion order", () => {
      const e1 = new GameEvent(10, "hit", 1);
      const e2 = new GameEvent(20, "connected", 2);
      const e3 = new GameEvent(10, "killed", 3);

      mgr.addEvent(e1);
      mgr.addEvent(e2);
      mgr.addEvent(e3);

      expect(mgr.getAll()).toEqual([e1, e2, e3]);
    });

    it("returns empty array when no events added", () => {
      expect(mgr.getAll()).toEqual([]);
    });
  });

  describe("getEventsAtFrame", () => {
    it("returns events exactly at the given frame", () => {
      const e1 = new HitKilledEvent(10, "killed", 1, 2, 3, 100, "M4A1");
      const e2 = new ConnectEvent(10, "connected", 2, "Player1");
      const e3 = new HitKilledEvent(20, "hit", 3, 4, 5, 50, "AK-74");

      mgr.addEvent(e1);
      mgr.addEvent(e2);
      mgr.addEvent(e3);

      const atFrame10 = mgr.getEventsAtFrame(10);
      expect(atFrame10).toHaveLength(2);
      expect(atFrame10).toContain(e1);
      expect(atFrame10).toContain(e2);
    });

    it("returns empty array for frames with no events", () => {
      mgr.addEvent(new GameEvent(10, "hit", 1));
      expect(mgr.getEventsAtFrame(5)).toEqual([]);
      expect(mgr.getEventsAtFrame(15)).toEqual([]);
    });

    it("performs O(1) lookup via frame index", () => {
      // Add many events at different frames
      for (let i = 0; i < 1000; i++) {
        mgr.addEvent(new GameEvent(i, "hit", i));
      }

      // Lookup should still work correctly (verifying index, not timing)
      const events = mgr.getEventsAtFrame(500);
      expect(events).toHaveLength(1);
      expect(events[0].frameNum).toBe(500);
    });
  });

  describe("player snapshots", () => {
    it("returns the latest snapshot at or before the playback frame", () => {
      const first = new PlayerSnapshotEvent(10, "inventorySnapshot", 1, {
        unitId: 7,
        playerUid: "uid",
        reason: "periodic",
        massUnits: 120,
        load: 0.2,
        uniform: { class: "", items: [] },
        vest: { class: "", items: [] },
        backpack: { class: "", items: [] },
        headgear: { class: "" },
        goggles: { class: "" },
        weapons: [],
        magazines: [],
        assignedItems: [],
      });
      const second = new PlayerSnapshotEvent(20, "inventorySnapshot", 2, {
        ...first.payload,
        massUnits: 180,
      });

      mgr.addEvent(first);
      mgr.addEvent(second);

      expect(mgr.getPlayerSnapshots(7, 9).size).toBe(0);
      expect(mgr.getPlayerSnapshots(7, 10).get("inventorySnapshot")).toBe(first);
      expect(mgr.getPlayerSnapshots(7, 99).get("inventorySnapshot")).toBe(second);
      expect(mgr.getAll()).toEqual([]);
    });

    // Snapshots that arrive from a sidecar land after the initial load, so the
    // fold has to be runnable for one unit without disturbing the others.
    it("rebuilds one unit's series when its snapshots arrive later", () => {
      mgr.addEvent(new PlayerSnapshotEvent(10, "medicalSnapshot", 1, {
        unitId: 3,
        vanilla: {},
        ace: { heartRate: 70 },
      }));
      mgr.reconstructPlayerSnapshots();

      mgr.addEvent(new PlayerSnapshotEvent(10, "medicalSnapshot", 2, {
        unitId: 7,
        vanilla: {},
        ace: { heartRate: 80, pain: 0 },
      }));
      mgr.addEvent(new PlayerSnapshotEvent(20, "medicalSnapshot", 3, {
        unitId: 7,
        diffOf: 10,
        set: { ace: { heartRate: 130 } },
      }));

      mgr.reconstructPlayerSnapshotsFor(7);

      expect(mgr.getPlayerSnapshots(7, 20).get("medicalSnapshot")!.payload).toEqual({
        unitId: 7,
        vanilla: {},
        ace: { heartRate: 130, pain: 0 },
      });
      expect(mgr.getPlayerSnapshots(3, 10).get("medicalSnapshot")!.payload).toEqual({
        unitId: 3,
        vanilla: {},
        ace: { heartRate: 70 },
      });
    });

    it("reports whether a unit has any snapshots", () => {
      expect(mgr.hasPlayerSnapshots(7)).toBe(false);
      mgr.addEvent(new PlayerSnapshotEvent(10, "radioSnapshot", 1, { unitId: 7, radios: [] }));
      expect(mgr.hasPlayerSnapshots(7)).toBe(true);
      expect(mgr.hasPlayerSnapshots(99)).toBe(false);
    });

    it("is a no-op for a unit with no snapshots", () => {
      expect(() => mgr.reconstructPlayerSnapshotsFor(99)).not.toThrow();
    });

    it("reports the frame of the first snapshot of a type", () => {
      mgr.addEvent(new PlayerSnapshotEvent(30, "radioSnapshot", 1, { unitId: 7, radios: [] }));
      mgr.addEvent(new PlayerSnapshotEvent(10, "radioSnapshot", 2, { unitId: 7, radios: [] }));
      // Calling before reconstructPlayerSnapshots exercises the lazy sort path.
      expect(mgr.getFirstPlayerSnapshotFrame(7, "radioSnapshot")).toBe(10);

      mgr.reconstructPlayerSnapshots();

      expect(mgr.getFirstPlayerSnapshotFrame(7, "radioSnapshot")).toBe(10);
      expect(mgr.getFirstPlayerSnapshotFrame(7, "medicalSnapshot")).toBeUndefined();
      expect(mgr.getFirstPlayerSnapshotFrame(99, "radioSnapshot")).toBeUndefined();
    });

    it("rebuilds diff-encoded snapshots into full ones", () => {
      mgr.addEvent(new PlayerSnapshotEvent(10, "medicalSnapshot", 1, {
        unitId: 7,
        playerUid: "uid",
        vanilla: { damage: 0 },
        ace: { heartRate: 80, pain: 0 },
      }));
      mgr.addEvent(new PlayerSnapshotEvent(20, "medicalSnapshot", 2, {
        unitId: 7,
        diffOf: 10,
        set: { ace: { heartRate: 130 } },
      }));
      mgr.addEvent(new PlayerSnapshotEvent(30, "medicalSnapshot", 3, {
        unitId: 7,
        diffOf: 20,
        set: { ace: { pain: 0.5 } },
        unset: ["vanilla.damage"],
      }));

      mgr.reconstructPlayerSnapshots();

      const atTwenty = mgr.getPlayerSnapshots(7, 20).get("medicalSnapshot")!;
      expect(atTwenty.isDiff).toBe(true);
      expect(atTwenty.payload).toEqual({
        unitId: 7,
        playerUid: "uid",
        vanilla: { damage: 0 },
        ace: { heartRate: 130, pain: 0 },
      });

      const atThirty = mgr.getPlayerSnapshots(7, 30).get("medicalSnapshot")!;
      expect(atThirty.payload).toEqual({
        unitId: 7,
        playerUid: "uid",
        vanilla: {},
        ace: { heartRate: 130, pain: 0.5 },
      });
    });

    it("rebuilds diffs that arrived out of order", () => {
      const diff = new PlayerSnapshotEvent(20, "staminaSnapshot", 2, {
        unitId: 7,
        diffOf: 10,
        set: { vanilla: { load: 0.6 } },
      });
      const full = new PlayerSnapshotEvent(10, "staminaSnapshot", 1, {
        unitId: 7,
        vanilla: { load: 0.2, fatigue: 0 },
      });

      mgr.addEvent(diff);
      mgr.addEvent(full);
      mgr.reconstructPlayerSnapshots();

      expect(diff.payload).toEqual({ unitId: 7, vanilla: { load: 0.6, fatigue: 0 } });
    });

    it("keeps a diff usable when its base snapshot is missing", () => {
      const orphan = new PlayerSnapshotEvent(20, "radioSnapshot", 1, {
        unitId: 7,
        diffOf: 10,
        set: { radios: [{ class: "TFAR_anprc152_1" }] },
      });

      mgr.addEvent(orphan);
      mgr.reconstructPlayerSnapshots();

      expect(orphan.payload).toEqual({
        unitId: 7,
        radios: [{ class: "TFAR_anprc152_1" }],
      });
    });

    it("removes snapshot indexes on clear", () => {
      mgr.addEvent(new PlayerSnapshotEvent(10, "radioSnapshot", 1, {
        unitId: 7,
        playerUid: "uid",
        radios: [],
      }));

      mgr.clear();

      expect(mgr.getPlayerSnapshots(7, 10).size).toBe(0);
    });
  });

  describe("getActiveEvents", () => {
    it("returns all events where frameNum <= given frame", () => {
      mgr.addEvent(new GameEvent(10, "hit", 1));
      mgr.addEvent(new GameEvent(20, "killed", 2));
      mgr.addEvent(new GameEvent(30, "connected", 3));
      mgr.addEvent(new GameEvent(40, "disconnected", 4));

      const active = mgr.getActiveEvents(25);
      expect(active).toHaveLength(2);
      expect(active.every((e) => e.frameNum <= 25)).toBe(true);
    });

    it("returns empty array when frame is before all events", () => {
      mgr.addEvent(new GameEvent(10, "hit", 1));
      mgr.addEvent(new GameEvent(20, "killed", 2));
      expect(mgr.getActiveEvents(5)).toEqual([]);
    });

    it("returns all events when frame is past all events", () => {
      mgr.addEvent(new GameEvent(10, "hit", 1));
      mgr.addEvent(new GameEvent(20, "killed", 2));
      expect(mgr.getActiveEvents(100)).toHaveLength(2);
    });

    it("includes events exactly at the given frame", () => {
      mgr.addEvent(new GameEvent(10, "hit", 1));
      mgr.addEvent(new GameEvent(20, "killed", 2));
      const active = mgr.getActiveEvents(10);
      expect(active).toHaveLength(1);
      expect(active[0].frameNum).toBe(10);
    });
  });

  describe("resolveReferences", () => {
    it("populates victim and causer names/sides for HitKilledEvent", () => {
      const entityMgr = new EntityManager();
      entityMgr.addEntity(
        unitDef({ id: 1, name: "Attacker", side: "WEST" }),
      );
      entityMgr.addEntity(
        unitDef({ id: 2, name: "Victim", side: "EAST" }),
      );

      const event = new HitKilledEvent(50, "killed", 1, 2, 1, 200, "M4A1");
      mgr.addEvent(event);

      mgr.resolveReferences(entityMgr);

      expect(event.victimName).toBe("Victim");
      expect(event.causerName).toBe("Attacker");
      expect(event.victimSide).toBe("EAST");
      expect(event.causerSide).toBe("WEST");
    });

    it("handles unknown entity IDs gracefully", () => {
      const entityMgr = new EntityManager();
      entityMgr.addEntity(
        unitDef({ id: 1, name: "Known", side: "WEST" }),
      );

      const event = new HitKilledEvent(50, "hit", 1, 999, 1, 100, "AK");
      mgr.addEvent(event);

      mgr.resolveReferences(entityMgr);

      // Causer is known
      expect(event.causerName).toBe("Known");
      expect(event.causerSide).toBe("WEST");
      // Victim is unknown
      expect(event.victimName).toBeUndefined();
      expect(event.victimSide).toBeUndefined();
    });

    it("sets name but not side for vehicle entities", () => {
      const entityMgr = new EntityManager();
      entityMgr.addEntity(
        unitDef({ id: 1, name: "Shooter", side: "WEST" }),
      );
      entityMgr.addEntity(
        vehicleDef({ id: 10, name: "HMMWV" }),
      );

      const event = new HitKilledEvent(50, "killed", 1, 10, 1, 50, "RPG");
      mgr.addEvent(event);

      mgr.resolveReferences(entityMgr);

      expect(event.victimName).toBe("HMMWV");
      expect(event.victimSide).toBeUndefined(); // vehicles have no side
      expect(event.causerName).toBe("Shooter");
      expect(event.causerSide).toBe("WEST");
    });

    it("does not affect ConnectEvent instances", () => {
      const entityMgr = new EntityManager();
      entityMgr.addEntity(unitDef({ id: 1 }));

      const event = new ConnectEvent(10, "connected", 1, "SomePlayer");
      mgr.addEvent(event);

      mgr.resolveReferences(entityMgr);

      // ConnectEvent should be unchanged
      expect(event.unitName).toBe("SomePlayer");
    });

    it("resolves multiple events at once", () => {
      const entityMgr = new EntityManager();
      entityMgr.addEntity(
        unitDef({ id: 1, name: "Alpha", side: "WEST" }),
      );
      entityMgr.addEntity(
        unitDef({ id: 2, name: "Bravo", side: "EAST" }),
      );
      entityMgr.addEntity(
        unitDef({ id: 3, name: "Charlie", side: "GUER" }),
      );

      const e1 = new HitKilledEvent(10, "killed", 1, 2, 1, 100, "M4");
      const e2 = new HitKilledEvent(20, "hit", 2, 3, 2, 50, "AK");
      mgr.addEvent(e1);
      mgr.addEvent(e2);

      mgr.resolveReferences(entityMgr);

      expect(e1.victimName).toBe("Bravo");
      expect(e1.causerName).toBe("Alpha");
      expect(e2.victimName).toBe("Charlie");
      expect(e2.causerName).toBe("Bravo");
    });

    it("uses per-frame side so a Zeus-switched unit is not friendly fire", () => {
      const westThenEast: EntityState[] = [
        { position: [0, 0], direction: 0, alive: 1, side: "WEST" },
        { position: [1, 1], direction: 0, alive: 1, side: "EAST" },
      ];
      const entityMgr = new EntityManager();
      entityMgr.addEntity(unitDef({ id: 1, name: "Blufor", side: "WEST" }));
      entityMgr.addEntity(unitDef({
        id: 2,
        name: "Switched",
        side: "WEST",
        startFrame: 0,
        endFrame: 1,
        positions: westThenEast,
      }));

      const event = new HitKilledEvent(1, "killed", 1, 2, 1, 40, "MX");
      mgr.addEvent(event);
      mgr.resolveReferences(entityMgr);

      expect(event.victimSide).toBe("EAST");
      expect(event.causerSide).toBe("WEST");
      expect(event.isFriendlyFire()).toBe(false);
      expect((entityMgr.getEntity(1) as Unit).teamKillCount).toBe(0);
      expect(mgr.getKillDeathCounts(1).teamKills.get(1)).toBeUndefined();
    });

    it("still treats same-side kills as friendly fire at the event frame", () => {
      const stayWest: EntityState[] = [
        { position: [0, 0], direction: 0, alive: 1, side: "WEST" },
        { position: [1, 1], direction: 0, alive: 1, side: "WEST" },
      ];
      const entityMgr = new EntityManager();
      entityMgr.addEntity(unitDef({ id: 1, name: "Blufor", side: "WEST" }));
      entityMgr.addEntity(unitDef({
        id: 2,
        name: "Teammate",
        side: "WEST",
        startFrame: 0,
        endFrame: 1,
        positions: stayWest,
      }));

      const event = new HitKilledEvent(1, "killed", 1, 2, 1, 10, "MX");
      mgr.addEvent(event);
      mgr.resolveReferences(entityMgr);

      expect(event.isFriendlyFire()).toBe(true);
      expect((entityMgr.getEntity(1) as Unit).teamKillCount).toBe(1);
      expect(mgr.getKillDeathCounts(1).teamKills.get(1)).toBe(1);
    });

    it("falls back to spawn-time side when positions have no per-frame side", () => {
      const entityMgr = new EntityManager();
      entityMgr.addEntity(unitDef({ id: 1, name: "Alpha", side: "WEST" }));
      entityMgr.addEntity(unitDef({
        id: 2,
        name: "Bravo",
        side: "WEST",
        positions: [{ position: [0, 0], direction: 0, alive: 1 }],
      }));

      const event = new HitKilledEvent(0, "killed", 1, 2, 1, 5, "MX");
      mgr.addEvent(event);
      mgr.resolveReferences(entityMgr);

      expect(event.victimSide).toBe("WEST");
      expect(event.isFriendlyFire()).toBe(true);
    });
  });

  describe("getKillDeathCounts", () => {
    let entityMgr: EntityManager;

    beforeEach(() => {
      entityMgr = new EntityManager();
      entityMgr.addEntity(unitDef({ id: 1, name: "Alpha", side: "WEST" }));
      entityMgr.addEntity(unitDef({ id: 2, name: "Bravo", side: "EAST" }));
      entityMgr.addEntity(unitDef({ id: 3, name: "Charlie", side: "WEST" }));
      entityMgr.addEntity(vehicleDef({ id: 10, name: "HMMWV" }));
    });

    it("returns empty maps when no events exist", () => {
      const { kills, deaths } = mgr.getKillDeathCounts(100);
      expect(kills.size).toBe(0);
      expect(deaths.size).toBe(0);
    });

    it("counts kills and deaths up to the given frame", () => {
      // Unit 1 kills Unit 2 at frame 50
      mgr.addEvent(new HitKilledEvent(50, "killed", 1, 2, 1, 200, "M4A1"));
      mgr.resolveReferences(entityMgr);

      // Before the kill
      const before = mgr.getKillDeathCounts(49);
      expect(before.kills.get(1)).toBeUndefined();
      expect(before.deaths.get(2)).toBeUndefined();

      // At the kill frame
      const at = mgr.getKillDeathCounts(50);
      expect(at.kills.get(1)).toBe(1);
      expect(at.deaths.get(2)).toBe(1);

      // After the kill
      const after = mgr.getKillDeathCounts(100);
      expect(after.kills.get(1)).toBe(1);
      expect(after.deaths.get(2)).toBe(1);
    });

    it("accumulates multiple kills by the same unit", () => {
      mgr.addEvent(new HitKilledEvent(50, "killed", 1, 2, 1, 200, "M4A1"));
      mgr.addEvent(new HitKilledEvent(80, "killed", 2, 3, 1, 150, "M4A1"));
      mgr.resolveReferences(entityMgr);

      const midway = mgr.getKillDeathCounts(60);
      expect(midway.kills.get(1)).toBe(1);

      const end = mgr.getKillDeathCounts(100);
      expect(end.kills.get(1)).toBe(2);
      expect(end.deaths.get(2)).toBe(1);
      expect(end.deaths.get(3)).toBe(1);
    });

    it("does not count self-kills as kills but counts them as deaths", () => {
      // Unit 1 kills self at frame 30
      mgr.addEvent(new HitKilledEvent(30, "killed", 1, 1, 1, 0, "Grenade"));
      mgr.resolveReferences(entityMgr);

      const { kills, deaths } = mgr.getKillDeathCounts(100);
      expect(kills.get(1)).toBeUndefined();
      expect(deaths.get(1)).toBe(1);
    });

    it("skips vehicle victims", () => {
      // Unit 1 destroys vehicle 10 at frame 40
      mgr.addEvent(new HitKilledEvent(40, "killed", 1, 10, 1, 100, "RPG"));
      mgr.resolveReferences(entityMgr);

      const { kills, deaths } = mgr.getKillDeathCounts(100);
      expect(kills.get(1)).toBeUndefined();
      expect(deaths.get(10)).toBeUndefined();
    });

    it("ignores hit events (only counts killed)", () => {
      mgr.addEvent(new HitKilledEvent(20, "hit", 1, 2, 1, 100, "M4A1"));
      mgr.resolveReferences(entityMgr);

      const { kills, deaths } = mgr.getKillDeathCounts(100);
      expect(kills.size).toBe(0);
      expect(deaths.size).toBe(0);
    });

    it("ignores non-HitKilledEvent events", () => {
      mgr.addEvent(new ConnectEvent(10, "connected", 1, "Alpha"));
      mgr.addEvent(new GameEvent(20, "endMission", 1));

      const { kills, deaths } = mgr.getKillDeathCounts(100);
      expect(kills.size).toBe(0);
      expect(deaths.size).toBe(0);
    });

    it("works correctly when events are not sorted by frame", () => {
      // Add events out of frame order (the bug that was fixed)
      mgr.addEvent(new HitKilledEvent(80, "killed", 2, 3, 1, 150, "M4A1"));
      mgr.addEvent(new ConnectEvent(10, "connected", 1, "Alpha"));
      mgr.addEvent(new HitKilledEvent(50, "killed", 1, 2, 1, 200, "M4A1"));
      mgr.resolveReferences(entityMgr);

      // At frame 60: only the frame-50 kill should count
      const at60 = mgr.getKillDeathCounts(60);
      expect(at60.kills.get(1)).toBe(1);
      expect(at60.deaths.get(2)).toBe(1);
      expect(at60.deaths.get(3)).toBeUndefined();

      // At frame 100: both kills should count
      const at100 = mgr.getKillDeathCounts(100);
      expect(at100.kills.get(1)).toBe(2);
      expect(at100.deaths.get(2)).toBe(1);
      expect(at100.deaths.get(3)).toBe(1);
    });
  });

  describe("clear", () => {
    it("removes all events", () => {
      mgr.addEvent(new GameEvent(10, "hit", 1));
      mgr.addEvent(new HitKilledEvent(20, "killed", 2, 3, 4, 100, "M4"));
      mgr.addEvent(new ConnectEvent(30, "connected", 3, "Player"));

      mgr.clear();

      expect(mgr.getAll()).toEqual([]);
      expect(mgr.getEventsAtFrame(10)).toEqual([]);
      expect(mgr.getEventsAtFrame(20)).toEqual([]);
      expect(mgr.getEventsAtFrame(30)).toEqual([]);
      expect(mgr.getActiveEvents(100)).toEqual([]);
    });

    it("allows re-adding events after clear", () => {
      mgr.addEvent(new GameEvent(10, "hit", 1));
      mgr.clear();

      const newEvent = new GameEvent(50, "killed", 5);
      mgr.addEvent(newEvent);

      expect(mgr.getAll()).toHaveLength(1);
      expect(mgr.getEventsAtFrame(50)).toEqual([newEvent]);
      // Old frame should still be empty
      expect(mgr.getEventsAtFrame(10)).toEqual([]);
    });
  });
  // ── Explosions and transmissions ──
  //
  // Both are indexed into their own array as well as the main event log, and
  // both are ordered lazily on read rather than sorted on every insert: a mortar
  // mission writes one explosion per round and a talkative operation keys up
  // thousands of times, so a full sort per arrival is quadratic. That makes the
  // dirty-flag behaviour worth pinning down -- a read that leaves the flag set,
  // or an insert that fails to clear it, is a silently mis-ordered overlay.

  const blast = (frameNum: number): ExplosionEvent =>
    new ExplosionEvent(frameNum, frameNum, {
      x: 0, y: 0, ammo: "Sh_155mm_AMOS", name: "155mm HE",
      radius: 20, power: 100, firerId: -1, vehicleId: -1,
      side: "WEST", source: "projectile",
    });

  const keyUp = (frameNum: number): RadioTransmissionEvent =>
    new RadioTransmissionEvent(frameNum, frameNum, {
      unitId: 1, radio: "AN/PRC-152", type: "SW", action: "Start",
      channel: 1, additional: false, frequency: 69.9, code: "",
    });

  describe("explosion and transmission ordering", () => {
    it("returns explosions oldest first even when they arrive out of order", () => {
      [blast(30), blast(10), blast(20)].forEach((e) => mgr.addEvent(e));
      expect(mgr.getExplosions().map((e) => e.frameNum)).toEqual([10, 20, 30]);
    });

    it("returns transmissions oldest first even when they arrive out of order", () => {
      [keyUp(30), keyUp(10), keyUp(20)].forEach((e) => mgr.addEvent(e));
      expect(mgr.getRadioTransmissions().map((e) => e.frameNum)).toEqual([10, 20, 30]);
    });

    it("re-orders after an event arrives following an earlier read", () => {
      // The regression a lazy sort invites: the first read marks the array
      // clean, and a later out-of-order insert has to mark it dirty again.
      mgr.addEvent(blast(20));
      expect(mgr.getExplosions().map((e) => e.frameNum)).toEqual([20]);

      mgr.addEvent(blast(5));
      expect(mgr.getExplosions().map((e) => e.frameNum)).toEqual([5, 20]);

      mgr.addEvent(keyUp(20));
      expect(mgr.getRadioTransmissions().map((e) => e.frameNum)).toEqual([20]);
      mgr.addEvent(keyUp(5));
      expect(mgr.getRadioTransmissions().map((e) => e.frameNum)).toEqual([5, 20]);
    });

    it("stays ordered across repeated reads with no inserts between", () => {
      [blast(30), blast(10)].forEach((e) => mgr.addEvent(e));
      expect(mgr.getExplosions().map((e) => e.frameNum)).toEqual([10, 30]);
      expect(mgr.getExplosions().map((e) => e.frameNum)).toEqual([10, 30]);
    });

    it("keeps already-ordered arrivals in order", () => {
      [blast(1), blast(2), blast(3)].forEach((e) => mgr.addEvent(e));
      expect(mgr.getExplosions().map((e) => e.frameNum)).toEqual([1, 2, 3]);
    });

    it("still lists both kinds in the main event log", () => {
      // Neither indexer returns early, because both belong in the event feed as
      // well as their own overlay.
      const e = blast(10);
      const t = keyUp(11);
      mgr.addEvent(e);
      mgr.addEvent(t);
      expect(mgr.getAll()).toEqual([e, t]);
      expect(mgr.getEventsAtFrame(10)).toEqual([e]);
    });

    it("returns only blasts whose lifetime covers the frame, oldest first", () => {
      [blast(30), blast(10), blast(20)].forEach((e) => mgr.addEvent(e));

      // Lifetime 5: a blast is live for frames [f, f+5).
      expect(mgr.getActiveExplosions(22, 5).map((e) => e.frameNum)).toEqual([20]);
      expect(mgr.getActiveExplosions(10, 5).map((e) => e.frameNum)).toEqual([10]);
      expect(mgr.getActiveExplosions(15, 5)).toEqual([]);
      // A wide lifetime catches every blast already past, still ordered.
      expect(mgr.getActiveExplosions(30, 100).map((e) => e.frameNum)).toEqual([10, 20, 30]);
    });

    it("does not treat a blast as live before it happens", () => {
      mgr.addEvent(blast(20));
      expect(mgr.getActiveExplosions(19, 10)).toEqual([]);
    });

    it("clear empties both indexes and leaves them ordered for the next recording", () => {
      [blast(30), blast(10), keyUp(30), keyUp(10)].forEach((e) => mgr.addEvent(e));
      mgr.clear();

      expect(mgr.getExplosions()).toEqual([]);
      expect(mgr.getRadioTransmissions()).toEqual([]);

      mgr.addEvent(blast(7));
      mgr.addEvent(blast(3));
      expect(mgr.getExplosions().map((e) => e.frameNum)).toEqual([3, 7]);
    });
  });

  describe("EventSideIndex edge cases", () => {
    it("falls back to chunkSize 300 and ignores out-of-range event frame indices", async () => {
      const { EventSideIndex } = await import("../eventSides");
      const index = new EventSideIndex({
        version: 1,
        worldName: "Altis",
        missionName: "m",
        endFrame: 100,
        chunkSize: 0,
        chunkCount: 1,
        captureDelayMs: 1000,
        entities: [],
        events: [
          { frameNum: -1, type: "hit", victimId: 1, causedById: 2, weapon: "AK", distance: 1 } as never,
          { frameNum: 500, type: "killed", victimId: 1, causedById: 2, weapon: "AK", distance: 1 } as never,
        ],
        markers: [],
        times: [],
      });
      expect(index.sample(0, { entities: new Map() })).toBe(false);

      const index2 = new EventSideIndex({
        version: 1,
        worldName: "Altis",
        missionName: "m",
        endFrame: 20,
        chunkSize: 10,
        chunkCount: 2,
        captureDelayMs: 1000,
        entities: [
          { id: 1, type: "unit", name: "U1", side: "WEST", startFrame: 0, endFrame: 10, positions: [] } as never,
          { id: 2, type: "unit", name: "U2", side: "EAST", startFrame: 2, endFrame: 2, positions: [] } as never,
        ],
        events: [
          { frameNum: 1, type: "hit", victimId: 2, causedById: 99, weapon: "AK", distance: 1 } as never,
          { frameNum: 5, type: "hit", victimId: 1, causedById: 2, weapon: "AK", distance: 1 } as never,
          { frameNum: 6, type: "radioTransmission", payload: { unitId: 1, radio: "R", type: "SW", action: "Start", channel: 1, additional: false, frequency: 50, code: "" } } as never,
          { frameNum: 5, type: "generalEvent", message: "ok" } as never,
        ],
        markers: [],
        times: [],
      });
      const chunkEntities = new Map<number, { position: [number, number]; direction: number; alive: 0 | 1 | 2; side?: "WEST" | "EAST" | "GUER" | "CIV" | "VIRTUAL" }[]>();
      const states: { position: [number, number]; direction: number; alive: 0 | 1 | 2; side?: "WEST" | "EAST" | "GUER" | "CIV" | "VIRTUAL" }[] = [];
      states[5] = { position: [0, 0], direction: 0, alive: 1, side: "GUER" };
      chunkEntities.set(1, states);
      expect(index2.sample(0, { entities: chunkEntities })).toBe(true);
      expect(index2.sample(0, { entities: chunkEntities })).toBe(false);
      expect(index2.sideAt(2, 1)).toBeUndefined();
      expect(index2.sideAt(99, 1)).toBeUndefined();
      expect(index2.sideAt(1, 5)).toBe("GUER");
      expect(index2.sideAt(1, 6)).toBe("WEST");
      expect(index2.sideAt(2, 5)).toBeUndefined();
    });
  });

  describe("Zeus and resolution edge cases", () => {
    it("covers ZeusCamera/Module sorting, getters, getZeusState filters, getZeusAttributedKiller, and resolveReferences/getKillDeathCounts branches", async () => {
      const {
        ZeusEntityEvent,
        ZeusRemoteControlEvent,
        ZeusCameraEvent,
        ZeusPingEvent,
        ZeusModuleEvent,
      } = await import("../events/zeusEvents");

      const mgr = new EventManager();
      mgr.addEvent(new ZeusEntityEvent(10, 1, { curatorId: 5, name: "Zeus5", playerUid: "u5", bodyUnitId: 10 }));
      mgr.addEvent(new ZeusEntityEvent(10, 2, { curatorId: 6, name: "Zeus6", playerUid: "u6", bodyUnitId: -1 }));
      mgr.addEvent(new ZeusPingEvent(5, 3, { curatorId: 5, unitId: 10, name: "B", side: "WEST", x: 1, y: 2 }));
      // Out-of-order ZeusCameraEvent & ZeusModuleEvent cover sorting comparators (97, 126)
      mgr.addEvent(new ZeusCameraEvent(20, 4, { curatorId: 5, x: 50, y: 60, dir: 0, fov: 0.7 }));
      mgr.addEvent(new ZeusCameraEvent(15, 5, { curatorId: 5, x: 10, y: 20, dir: 0, fov: 0.7 }));
      mgr.addEvent(new ZeusModuleEvent(25, 6, { curatorId: 5, displayName: "M2", className: "c2", x: 1, y: 2 }));
      mgr.addEvent(new ZeusModuleEvent(12, 7, { curatorId: 5, displayName: "M1", className: "c1", x: 1, y: 2 }));

      expect(mgr.getZeusPings()).toHaveLength(1);
      expect(mgr.getZeusEntities().map((z) => z.curatorId)).toEqual([5, 6]);

      // Remote control events for different curators, missing playerName, wrong unitId leave, and future frame break
      mgr.addEvent(new ZeusRemoteControlEvent(12, 8, { curatorId: 6, unitId: 20, active: true }));
      mgr.addEvent(new ZeusRemoteControlEvent(13, 9, { curatorId: 5, unitId: 11, active: true }));
      mgr.addEvent(new ZeusRemoteControlEvent(14, 10, { curatorId: 5, unitId: 99, active: false }));
      mgr.addEvent(new ZeusRemoteControlEvent(16, 11, { curatorId: 5, unitId: 11, active: false }));

      // No remote control or camera at frame 10 -> getZeusState returns null (348)
      expect(mgr.getZeusState(5, 10)).toBeNull();
      // Camera series missing for curator 6 at frame 11 (before remote control at 12) -> null (332 false)
      expect(mgr.getZeusState(6, 11)).toBeNull();
      // Frame 13: curator 5 controls unit 11 (playerName fallback = "Zeus5") while camera 15 > 13 (335 false)
      expect(mgr.getZeusState(5, 13)?.controllingName).toBe("Zeus5");
      // Frame 20: skips active=false for unitId 99 (line 324 false), releases unitId 11 at frame 16 (line 324 true)
      expect(mgr.getZeusState(5, 20)?.controllingUnitId).toBeNull();
      // getZeusAttributedKiller skips curatorId 5 before startFrame 10 (line 387), skips frame > 5 (line 400)
      expect(mgr.getZeusAttributedKiller(10, 5)).toBeNull();

      // resolveReferences + getKillDeathCounts with missing causer, vehicle causer, missing zeus entity, self vehicle kill, and Zeus team kill + vehicle kill
      const entities = new EntityManager();
      entities.addEntity(unitDef({ id: 5, side: "VIRTUAL", name: "Zeus5", type: "zeus" }));
      entities.addEntity(unitDef({ id: 10, side: "WEST", name: "Body" }));
      entities.addEntity(unitDef({ id: 11, side: "WEST", name: "Possessed" }));
      entities.addEntity(unitDef({ id: 12, side: "WEST", name: "Friendly" }));
      entities.addEntity({
        id: 200,
        groupName: "",
        isPlayer: false,
        type: "car",
        name: "Car",
        side: "WEST",
        startFrame: 0,
        endFrame: 30,
        positions: [{ position: [0, 0], direction: 0, alive: 1 }],
      });
      entities.addEntity({
        id: 201,
        groupName: "",
        isPlayer: false,
        type: "car",
        name: "TargetCar",
        side: "EAST",
        startFrame: 0,
        endFrame: 30,
        positions: [{ position: [0, 0], direction: 0, alive: 1 }],
      });

      // Missing causer 999 & vehicle causer 200
      mgr.addEvent(new HitKilledEvent(18, "hit", 1, 12, 999, 5, "AK"));
      mgr.addEvent(new HitKilledEvent(18, "hit", 2, 12, 200, 5, "MG"));
      // Curator 6 (not in entities!) team-kills / kills via unit 20 (missing causer in entities? no, unit 20 absent from EntityManager -> wait, unit 11 controlled by 99? Let's bind curator 99 to unit 10 after remove? Actually test curator 6 not in entities!):
      entities.addEntity(unitDef({ id: 20, side: "EAST", name: "Unit20" }));
      // Curator 6 (absent from EntityManager!) kills unit 12 via unit 20 (covers line 479 false)
      mgr.addEvent(new HitKilledEvent(18, "killed", 3, 12, 20, 5, "AK"));
      // Friendly fire by Zeus 5 via possessed unit 11 killing unit 12 (WEST == WEST -> zeus.teamKillCount++ & teamKills map 481/541)
      mgr.addEvent(new HitKilledEvent(13, "killed", 4, 12, 11, 5, "M4"));
      // Self-kill on a vehicle (victimId === causedById === 200) -> line 518 false
      const selfVehKill = new HitKilledEvent(19, "killed", 5, 200, 200, 0, "Crash");
      selfVehKill.victimIsVehicle = true;
      mgr.addEvent(selfVehKill);
      // Vehicle kill by Zeus 5 via unit 11 -> line 521/522
      const zeusVehKill = new HitKilledEvent(13, "killed", 6, 201, 11, 5, "AT");
      zeusVehKill.victimIsVehicle = true;
      mgr.addEvent(zeusVehKill);

      mgr.resolveReferences(entities);
      const counts = mgr.getKillDeathCounts(25);
      expect(counts.teamKills.get(5)).toBe(1);
      expect(counts.vehicleKills.get(5)).toBe(1);
      expect((entities.getEntity(5) as Unit).teamKillCount).toBe(1);
    });

    it("reuses cached getKillDeathCounts result between kills and invalidates on new kills", () => {
      const entities = new EntityManager();
      entities.addEntity(unitDef({ id: 1, side: "WEST", name: "A" }));
      entities.addEntity(unitDef({ id: 2, side: "EAST", name: "B" }));
      mgr.addEvent(new HitKilledEvent(10, "killed", 1, 2, 1, 50, "MX"));
      mgr.resolveReferences(entities);

      const at15 = mgr.getKillDeathCounts(15);
      const at20 = mgr.getKillDeathCounts(20);
      expect(at20).toBe(at15);
      expect(at20.kills.get(1)).toBe(1);

      // Before the kill has different count -> different object
      const at5 = mgr.getKillDeathCounts(5);
      expect(at5).not.toBe(at15);
      expect(at5.kills.size).toBe(0);

      // Adding a new kill invalidates cache
      mgr.addEvent(new HitKilledEvent(12, "killed", 2, 1, 2, 30, "AK"));
      const at20After = mgr.getKillDeathCounts(20);
      expect(at20After).not.toBe(at15);
      expect(at20After.deaths.get(1)).toBe(1);
    });

    it("supports getLatestPlayerSnapshot and getActiveEventCount with lazy sorting", () => {
      const snapLate = new PlayerSnapshotEvent(30, "inventorySnapshot", 1, {
        unitId: 9,
        playerUid: "uid",
        reason: "periodic",
        massUnits: 100,
        load: 0.1,
        weapons: [],
        magazines: [],
        assignedItems: [],
        uniform: { class: "", items: [] },
        vest: { class: "", items: [] },
        backpack: { class: "", items: [] },
        headgear: { class: "" },
        goggles: { class: "" },
      });
      const snapEarly = new PlayerSnapshotEvent(10, "inventorySnapshot", 2, {
        ...snapLate.payload,
      });
      mgr.addEvent(snapLate);
      mgr.addEvent(snapEarly);

      expect(mgr.getLatestPlayerSnapshot(9, "inventorySnapshot", 5)).toBeUndefined();
      expect(mgr.getLatestPlayerSnapshot(9, "inventorySnapshot", 15)).toBe(snapEarly);
      expect(mgr.getLatestPlayerSnapshot(9, "inventorySnapshot", 30)).toBe(snapLate);
      expect(mgr.getLatestPlayerSnapshot(99, "inventorySnapshot", 30)).toBeUndefined();

      mgr.addEvent(new GameEvent(20, "hit", 3));
      mgr.addEvent(new GameEvent(5, "hit", 4));
      expect(mgr.getActiveEventCount(4)).toBe(0);
      expect(mgr.getActiveEventCount(5)).toBe(1);
      expect(mgr.getActiveEventCount(20)).toBe(2);
      expect(mgr.getActiveEvents(20).map((e) => e.frameNum)).toEqual([5, 20]);
    });
  });
});
