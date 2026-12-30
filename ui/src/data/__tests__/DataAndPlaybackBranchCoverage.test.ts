import { afterEach, describe, expect, it, vi } from "vitest";
import { EventManager } from "../../playback/eventManager";
import {
  ZeusCameraEvent,
  ZeusEntityEvent,
  ZeusModuleEvent,
  ZeusRemoteControlEvent,
} from "../../playback/events/zeusEvents";
import { HitKilledEvent } from "../../playback/events/hitKilledEvent";
import { PlayerSnapshotEvent } from "../../playback/events/playerSnapshotEvent";
import {
  activeWeaponFromInventory,
  DEFAULT_AIR_FRICTION,
  DEFAULT_BULLET_SPEED_MPS,
  parseCombatWeaponText,
  resolveShotBallistics,
} from "../../playback/ballistics";
import { Unit } from "../../playback/entities/unit";
import { MarkerManager } from "../../playback/markerManager";
import { PlaybackEngine } from "../../playback/engine";
import { MockRenderer } from "../../renderers/mockRenderer";
import { MunitionsCatalogIndex, deriveBlastRadii, resolveExplosionPayload } from "../munitions";
import { extractLaserTracks, parseLaserStatePayload, sampleActiveLasers } from "../lasers";
import { extractMissionStructures } from "../missionStructures";
import { ApiClient } from "../apiClient";
import { JsonDecoder } from "../decoders/jsonDecoder";
import { ProtobufDecoderV2 } from "../decoders/protobufDecoderV2";
import { ChunkManager } from "../chunkManager";
import { Chunk } from "../decoders/generated/ocap.pb";
import { Manifest as PbManifestV2, Side as PbSideV2 } from "../decoders/generated/v2/ocap_v2";
import { FRAME_FOREVER, type ChunkData, type EventDef, type InventorySnapshot } from "../types";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("eventManager branch coverage", () => {
  it("handles out-of-order zeus cameras, zeus modules sorting, and empty/unsorted snapshots", () => {
    const em = new EventManager();
    em.addEvent(new ZeusEntityEvent(0, 0, { curatorId: 99, name: "CamZeus", playerUid: "uid-99", bodyUnitId: -1 }));
    em.addEvent(new ZeusCameraEvent(10, 1, { curatorId: 99, x: 10, y: 10, dir: 0, fov: 0.7, pitch: 0 }));
    em.addEvent(new ZeusCameraEvent(5, 2, { curatorId: 99, x: 5, y: 5, dir: 0, fov: 0.7, pitch: 0 }));
    expect(em.getZeusState(99, 7)?.camera?.x).toBe(5);

    em.addEvent(new ZeusModuleEvent(12, 3, { curatorId: 99, className: "t", displayName: "M2", x: 0, y: 0 }));
    em.addEvent(new ZeusModuleEvent(4, 4, { curatorId: 99, className: "t", displayName: "M1", x: 0, y: 0 }));
    expect(em.getActiveZeusModules(5, 10).map((e) => e.frameNum)).toEqual([4]);
    expect(em.getActiveZeusModules(13, 10).map((e) => e.frameNum)).toEqual([4, 12]);

    em.addEvent(new PlayerSnapshotEvent(8, "staminaSnapshot", 5, { unitId: 1, vanilla: { load: 0.2 } }));
    em.addEvent(new PlayerSnapshotEvent(2, "staminaSnapshot", 6, { unitId: 1, vanilla: { load: 0.1 } }));
    expect(em.getPlayerSnapshots(1, 5).get("staminaSnapshot")?.frameNum).toBe(2);
    expect(em.getPlayerSnapshots(999, 5).size).toBe(0);
    expect(em.getPlayerSnapshotUnitIds()).toEqual([1]);
    expect(em.hasPlayerSnapshots(1)).toBe(true);
    expect(em.hasPlayerSnapshots(999)).toBe(false);
  });

  it("handles zeus remote-control attribution, grace window, and body fallback", () => {
    const em = new EventManager();
    em.addEvent(new ZeusEntityEvent(0, 1, { curatorId: 100, name: "Zeus", playerUid: "uid-100", bodyUnitId: 50 }));
    em.addEvent(new ZeusEntityEvent(10, 2, { curatorId: 101, name: "PureZeus", playerUid: "uid-101", bodyUnitId: -1 }));

    em.addEvent(new ZeusRemoteControlEvent(10, 3, { curatorId: 100, unitId: 20, active: true }));
    em.addEvent(new ZeusRemoteControlEvent(20, 4, { curatorId: 100, unitId: 20, active: false }));
    expect(em.getZeusControllingUnit(20, 5)).toBeNull();
    expect(em.getZeusControllingUnit(20, 15)).toBe(100);
    expect(em.getZeusControllingUnit(20, 22)).toBeNull();
    expect(em.getZeusAttributedKiller(20, 21)).toBe(100);
    expect(em.getZeusAttributedKiller(20, 500)).toBeNull();
    expect(em.getZeusAttributedKiller(50, 5)).toBe(100);
    expect(em.getZeusAttributedKiller(100, 5)).toBeNull();
    expect(em.getZeusAttributedKiller(101, 5)).toBeNull();
    expect(em.getZeusAttributedKiller(101, 15)).toBeNull();
  });

  it("tracks observed weapons per unit including multiple unique weapons and duplicates", () => {
    const em = new EventManager();
    em.addEvent(new HitKilledEvent(1, "hit", 1, 2, 1, 50, "Rifle_A"));
    em.addEvent(new HitKilledEvent(2, "hit", 2, 2, 1, 50, "Rifle_A"));
    em.addEvent(new HitKilledEvent(3, "killed", 3, 2, 1, 75, "Rifle_B"));
    em.addEvent(new HitKilledEvent(4, "hit", 4, 2, -1, 10, "Ignored"));
    em.addEvent(new HitKilledEvent(5, "hit", 5, 2, 1, 10, ""));
    em.addEvent(new ZeusModuleEvent(6, 6, { curatorId: 99, className: "t", displayName: "M", x: 0, y: 0 }));

    expect(em.getObservedWeaponsForUnit(1)).toEqual(["Rifle_A", "Rifle_B"]);
    expect(em.getObservedWeaponsForUnit(1)).toEqual(["Rifle_A", "Rifle_B"]);
    expect(em.getObservedWeaponsForUnit(999)).toBeUndefined();
  });
});

describe("ballistics branch coverage", () => {
  it("handles missing inventory, unloaded magazines, and no weapon class", () => {
    expect(activeWeaponFromInventory(undefined)).toEqual({});
    const emptyContainer = { class: "", name: "", items: [] };
    const emptyGear = { class: "", name: "" };
    const invNoWeapon: InventorySnapshot = {
      unitId: 1,
      load: 0,
      uniform: emptyContainer,
      vest: emptyContainer,
      backpack: emptyContainer,
      headgear: emptyGear,
      goggles: emptyGear,
      weapons: [],
      magazines: [{ cat: "magazines", class: "Mag_A", loadedCount: 0 }],
      assignedItems: [],
    };
    expect(activeWeaponFromInventory(invNoWeapon)).toEqual({
      weaponClass: undefined,
      weaponName: undefined,
      magazineClass: "Mag_A",
    });

    const invWithWeaponNoCatalog: InventorySnapshot = {
      unitId: 1,
      load: 0,
      uniform: emptyContainer,
      vest: emptyContainer,
      backpack: emptyContainer,
      headgear: emptyGear,
      goggles: emptyGear,
      weapons: [{ slot: "primary", class: "Wep_A", name: "Weapon A", attachments: [] }],
      magazines: [{ cat: "magazines", class: "Mag_A", loadedCount: 10 }],
      assignedItems: [],
    };
    expect(activeWeaponFromInventory(invWithWeaponNoCatalog)).toEqual({
      weaponClass: "Wep_A",
      weaponName: "Weapon A",
      magazineClass: undefined,
    });
  });

  it("handles edge cases in parseCombatWeaponText and resolveShotBallistics", () => {
    expect(parseCombatWeaponText("Gun [Vehicle: Mag]")).toEqual({ weapon: "Gun", magazine: "Vehicle: Mag" });
    expect(parseCombatWeaponText("Vehicle: ")).toEqual({ weapon: "Vehicle:" });
    expect(parseCombatWeaponText("[OnlyMag]")).toEqual({ weapon: undefined, magazine: "OnlyMag" });

    const catalog = new MunitionsCatalogIndex({
      schemaVersion: 1,
      sourceCount: 1,
      munitionCount: 0,
      ballisticCount: 1,
      munitions: [],
      ballistics: [
        { ammo: "B_Bad", displayName: "Bad", initSpeed: 900, airFriction: Number.NaN, weapons: ["w_bad"], magazines: ["m_bad"] },
      ],
    });
    expect(resolveShotBallistics({ weaponClass: "w_bad", magazineClass: "m_bad", catalog })).toEqual({
      speedMps: 900,
      airFriction: DEFAULT_AIR_FRICTION,
      source: "catalog",
    });
    expect(resolveShotBallistics({ weaponClass: "   ", magazineClass: "  " })).toEqual({
      speedMps: DEFAULT_BULLET_SPEED_MPS,
      airFriction: DEFAULT_AIR_FRICTION,
      source: "default",
    });
  });
});

describe("unit, markerManager, and engine branch coverage", () => {
  it("Unit handles fired metadata mixed with non-metadata shots", () => {
    const unit = new Unit(
      1,
      "Shooter",
      "man",
      0,
      10,
      "WEST",
      true,
      "Alpha",
      "Rifleman",
      null,
      "man",
      [
        [2, [10, 10]],
        [2, [12, 12], "Rifle_A", "Mag_A"],
        [2, [14, 14]],
      ],
    );
    expect(unit.firedMetaOnFrame(2)).toEqual([undefined, { weapon: "Rifle_A", magazine: "Mag_A" }, undefined]);
    expect(unit.firedMetaOnFrame(9)).toBeNull();
    expect(unit.getObservedFiredWeapons()).toEqual(["Rifle_A"]);
    expect(unit.getObservedFiredWeapons()).toEqual(["Rifle_A"]);
    const quiet = new Unit(2, "Quiet", "man", 0, 1, "WEST", false, "");
    expect(quiet.firedMetaOnFrame(0)).toBeNull();
    expect(quiet.getObservedFiredWeapons()).toEqual([]);
  });

  it("MarkerManager removes briefing marker when leaving active frame range", () => {
    const renderer = new MockRenderer();
    const removeSpy = vi.spyOn(renderer, "removeBriefingMarker");
    const manager = new MarkerManager(renderer);
    manager.loadMarkers([
      {
        type: "ICON",
        text: "Brief",
        startFrame: 5,
        endFrame: 10,
        player: 0,
        color: "#ffffff",
        side: "-1",
        positions: [[5, [100, 100], 0, 1]],
        size: [1, 1],
        shape: "ICON",
        brush: "Solid",
        alpha: 1,
      },
    ]);
    manager.updateFrame(6);
    manager.updateFrame(12);
    expect(removeSpy).toHaveBeenCalledTimes(1);
    manager.updateFrame(15);
    expect(removeSpy).toHaveBeenCalledTimes(1);
  });

  it("PlaybackEngine reports manifestVersion, attaches firedMeta, and breaks visitAllFrames past endFrame", async () => {
    const renderer = new MockRenderer();
    const engine = new PlaybackEngine(renderer);
    expect(engine.manifestVersion()).toBe(1);

    const manifest = {
      version: 2 as const,
      worldName: "test",
      missionName: "test",
      endFrame: 5,
      chunkSize: 300,
      chunkCount: 2,
      captureDelayMs: 1000,
      entities: [
        {
          id: 1,
          type: "man" as const,
          name: "Shooter",
          side: "WEST" as const,
          groupName: "Alpha",
          isPlayer: true,
          startFrame: 0,
          endFrame: 5,
          framesFired: [[1, [100, 100], "Rifle_A", "Mag_A"]] as Array<[number, [number, number], string, string]>,
        },
      ],
      events: [],
      markers: [],
      times: [],
    };
    const chunkData: ChunkData = {
      entities: new Map([
        [1, [{ position: [0, 0] as [number, number], direction: 0, alive: 1 }, { position: [1, 1] as [number, number], direction: 0, alive: 1 }]],
      ]),
    };
    const chunks = new ChunkManager({
      decodeManifest: () => manifest,
      decodeChunk: () => chunkData,
      decodePlayerSnapshots: () => [],
    }, {
      getManifest: async () => new ArrayBuffer(0),
      getChunk: async () => new ArrayBuffer(0),
    } as unknown as ApiClient);
    await chunks.loadManifest("v2");
    await chunks.ensureLoaded(0);
    engine.loadRecording(manifest, chunks);
    expect(engine.manifestVersion()).toBe(2);
    engine.seekTo(1);
    expect(engine.entitySnapshots().get(1)?.firedMeta).toEqual([{ weapon: "Rifle_A", magazine: "Mag_A" }]);

    const ranges: Array<[number, number]> = [];
    await engine.visitAllFrames((first, last) => ranges.push([first, last]));
    expect(ranges).toEqual([[0, 5]]);
  });
});

describe("data module branch coverage", () => {
  it("munitions handles aceFrag force, duplicate ballistic weapon sets, compatibility checks, and payload names", () => {
    expect(deriveBlastRadii(4, 10, 1, "grenade", [], { enabled: 0, force: 1, metal: 100, charge: 10 }).fragRadius).toBeGreaterThan(0);

    const catalog = new MunitionsCatalogIndex({
      schemaVersion: 1,
      sourceCount: 1,
      munitionCount: 2,
      ballisticCount: 3,
      munitions: [
        {
          ammo: "Custom_Ammo",
          displayName: "Custom Ammo Name",
          aliases: ["", "Alias One"],
          magazines: ["", "Custom_Mag"],
          icons: ["", "icon_one"],
          category: "grenade",
          simulation: "shotGrenade",
          indirectHit: 10,
          indirectHitRange: 4,
          explosive: 1,
          tags: ["frag"],
          coreRadius: 4,
          blastRadius: 15,
        },
        {
          ammo: "Raw_Ammo",
          displayName: "Raw_Ammo",
          magazines: ["Raw_Mag"],
          category: "grenade",
          simulation: "shotGrenade",
          indirectHit: 10,
          indirectHitRange: 4,
          explosive: 1,
          tags: [],
          coreRadius: 4,
          blastRadius: 10,
        },
      ],
      ballistics: [
        { ammo: "B0", displayName: "Invalid", initSpeed: 0, airFriction: -0.001 },
        { ammo: "B1", displayName: "Round 1", aliases: ["R1"], initSpeed: 800, airFriction: -0.001, weapons: ["", "w1"], magazines: ["m1"] },
        { ammo: "B2", displayName: "Round 1", aliases: ["R1"], initSpeed: 850, airFriction: -0.001, weapons: ["w1"], magazines: ["m2"] },
      ],
    });
    expect(catalog.isMagazineCompatibleWithWeapon(undefined, "m1")).toBe(false);
    expect(catalog.isMagazineCompatibleWithWeapon("missing", "m1")).toBe(false);
    expect(catalog.isMagazineCompatibleWithWeapon("w1", "m1")).toBe(true);
    expect(catalog.isMagazineCompatibleWithWeapon("w1", "m2")).toBe(true);
    expect(catalog.isMagazineCompatibleWithWeapon("w1", "unknown")).toBe(false);
    expect(catalog.resolve("unknown", "Weapon - ")?.ammo).toBeUndefined();
    expect(catalog.resolve("unknown", "Weapon - Custom_Mag")?.ammo).toBe("Custom_Ammo");
    expect(catalog.resolve("unknown", "Weapon - Custom_Ammo")?.ammo).toBe("Custom_Ammo");
    expect(catalog.resolve("unknown", "Weapon - Alias One")?.ammo).toBe("Custom_Ammo");

    expect(resolveExplosionPayload({ x: 0, y: 0, ammo: "Custom_Ammo", name: "", radius: 4, outerRadius: 4, power: 0, firerId: -1, vehicleId: -1, side: "WEST", source: "explosive" }, catalog).name).toBe("Custom Ammo Name");
    expect(resolveExplosionPayload({ x: 0, y: 0, ammo: "Custom_Ammo", name: undefined as unknown as string, radius: 4, outerRadius: 4, power: 0, firerId: -1, vehicleId: -1, side: "WEST", source: "explosive" }, catalog).name).toBe("Custom Ammo Name");
    expect(resolveExplosionPayload({ x: 0, y: 0, ammo: "Raw_Ammo", name: "Raw_Ammo", radius: 4, outerRadius: 4, power: 0, firerId: -1, vehicleId: -1, side: "WEST", source: "explosive" }, catalog).name).toBe("Raw_Ammo");
  });

  it("lasers normalizes VIRTUAL/unknown sides, sorts out-of-order keyframes, and respects endFrame", () => {
    expect(parseLaserStatePayload({ id: 1, side: "VIRTUAL", src: [0, 0, 0], tgt: [1, 1, 1] }, 0)?.keyframe.side).toBe("VIRTUAL");
    expect(parseLaserStatePayload({ id: 2, side: "UNKNOWN", src: [0, 0, 0], tgt: [1, 1, 1] }, 0)?.keyframe.side).toBeUndefined();
    expect(parseLaserStatePayload({ id: 3, side: 123, src: [0, 0, 0], tgt: [1, 1, 1] }, 0)?.keyframe.side).toBeUndefined();

    const events: EventDef[] = [
      { type: "laserState", frameNum: 10, laserId: 1, keyframe: { frameNum: 10, sourcePos: [0, 0, 0], targetPos: [2, 2, 2] } },
      { type: "laserState", frameNum: 2, laserId: 1, keyframe: { frameNum: 2, emitterId: 7, side: "WEST", code: 1111, sourcePos: [0, 0, 0], targetPos: [1, 1, 1] } },
      { type: "laserOff", frameNum: 15, laserId: 1 },
    ];
    const { lasers } = extractLaserTracks(events);
    expect(lasers[0].startFrame).toBe(2);
    expect(sampleActiveLasers(lasers, 10)).toEqual([
      { id: 1, emitterId: 7, side: "WEST", code: 1111, sourcePos: [0, 0, 0], targetPos: [2, 2, 2] },
    ]);
    expect(sampleActiveLasers(lasers, 15)).toEqual([]);
  });

  it("jsonDecoder handles raw.class and invalid missionStructure events", () => {
    const decoder = new JsonDecoder();
    const manifest = decoder.decodeManifest(new TextEncoder().encode(JSON.stringify({
      worldName: "test",
      missionName: "test",
      endFrame: 2,
      captureDelayMs: 1000,
      entities: [
        { id: 1, type: "unit", name: "U", side: "WEST", group: "A", isPlayer: 1, startFrameNum: 0, class: "B_Soldier_F", positions: [] },
      ],
      events: [
        [0, "missionStructure", null],
        [1, "missionStructureRemoved", null],
      ],
      markers: [],
      times: [],
    })).buffer);
    expect(manifest.entities[0].className).toBe("B_Soldier_F");
    expect(manifest.events).toEqual([]);
  });

  it("missionStructures ignores duplicate ids and missing/already-removed ids", () => {
    const { missionStructures } = extractMissionStructures([
      {
        type: "missionStructure",
        frameNum: 1,
        structures: [
          { id: 1, className: "Land_FOB", model: "a3/fob.p3d", positionASL: [0, 0, 0], vectorDir: [0, 1, 0], vectorUp: [0, 0, 1], scale: 1, startFrame: 1, endFrame: FRAME_FOREVER },
          { id: 1, className: "Land_Dup", model: "a3/dup.p3d", positionASL: [1, 1, 1], vectorDir: [0, 1, 0], vectorUp: [0, 0, 1], scale: 1, startFrame: 1, endFrame: FRAME_FOREVER },
        ],
      },
      { type: "missionStructureRemoved", frameNum: 5, structureId: 999, reason: "deleted" },
      { type: "missionStructureRemoved", frameNum: 5, structureId: 1, reason: "destroyed" },
      { type: "missionStructureRemoved", frameNum: 9, structureId: 1, reason: "deleted" },
    ]);
    expect(missionStructures).toHaveLength(1);
    expect(missionStructures[0].className).toBe("Land_FOB");
    expect(missionStructures[0].endFrame).toBe(5);
    expect(missionStructures[0].removedReason).toBe("destroyed");
  });

  it("apiClient getPlayersSummary defaults missing fields to zero", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "OK",
      json: () => Promise.resolve({}),
    } as unknown as Response));
    const client = new ApiClient();
    expect(await client.getPlayersSummary()).toEqual({
      players: 0,
      recordings: 0,
      participations: 0,
      kills: 0,
      deaths: 0,
    });
  });

  it("protobufDecoderV2 preserves framesFired with and without weapon metadata", () => {
    const decoder = new ProtobufDecoderV2();
    const bytes = PbManifestV2.encode(PbManifestV2.fromPartial({
      version: 2,
      frameCount: 6,
      chunkSize: 10,
      chunkCount: 1,
      soldiers: [
        {
          id: 1,
          side: PbSideV2.SIDE_WEST,
          name: "Shooter",
          framesFired: [
            { frameNum: 1, endPos: { x: 1, y: 2 }, weapon: "Rifle", magazine: "Mag" },
            { frameNum: 2, endPos: { x: 3, y: 4 } },
          ],
        },
      ],
    })).finish();
    const manifest = decoder.decodeManifest(bytes.slice().buffer);
    expect(manifest.entities[0].framesFired).toEqual([
      [1, [1, 2, 0], "Rifle", "Mag"],
      [2, [3, 4, 0]],
    ]);
  });

  it("chunkManager loads chunk safely even when manifest is null", async () => {
    const decodeChunk = vi.fn(() => ({ entities: new Map() }));
    const manager = new ChunkManager({
      decodeManifest: () => ({ version: 1, worldName: "", missionName: "", endFrame: 0, chunkSize: 10, chunkCount: 0, captureDelayMs: 1000, entities: [], events: [], markers: [], times: [] }),
      decodeChunk,
      decodePlayerSnapshots: () => [],
    }, {
      getManifest: async () => new ArrayBuffer(0),
      getChunk: async () => Chunk.encode(Chunk.fromPartial({ frameCount: 0 })).finish().slice().buffer,
    } as unknown as ApiClient);
    (manager as unknown as { filename: string }).filename = "direct";
    await manager.loadChunk(0);
    expect(decodeChunk).toHaveBeenCalledWith(expect.any(ArrayBuffer), undefined);
  });
});
