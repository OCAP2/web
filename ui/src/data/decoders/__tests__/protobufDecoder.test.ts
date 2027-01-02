import { describe, expect, it } from "vitest";
import { ProtobufDecoder } from "../protobufDecoder";

import {
  Manifest as PbManifest,
  Chunk as PbChunk,
  EntityType as PbEntityType,
  PlayerSnapshotSeries as PbPlayerSnapshotSeries,
  Side as PbSide,
} from "../generated/ocap.pb";

// ─── Helper: encode a protobuf message to ArrayBuffer ───

function encodePb<T>(msg: { encode: (m: T) => { finish: () => Uint8Array }; fromPartial: (o: any) => T }, data: any): ArrayBuffer {
  const bytes = msg.encode(msg.fromPartial(data)).finish();
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

// ─── Player snapshot sidecar tests ───

describe("ProtobufDecoder.decodeManifest snapshot index", () => {
  const decoder = new ProtobufDecoder();

  const base = {
    version: 1,
    worldName: "Altis",
    missionName: "Snapshots",
    endFrame: 100,
    chunkSize: 300,
    captureDelayMs: 1000,
    chunkCount: 1,
  };

  it("exposes the units whose snapshots live in a sidecar", () => {
    const manifest = decoder.decodeManifest(
      encodePb(PbManifest, { ...base, snapshotUnitIds: [7, 12] }),
    );
    expect(manifest.snapshotUnitIds).toEqual([7, 12]);
  });

  it("reports no sidecars for a recording that predates them", () => {
    const manifest = decoder.decodeManifest(encodePb(PbManifest, base));
    expect(manifest.snapshotUnitIds).toEqual([]);
  });
});


describe("ProtobufDecoder.decodePlayerSnapshots", () => {
  const decoder = new ProtobufDecoder();

  it("decodes a unit's snapshot series, keeping recorded order", () => {
    const buffer = encodePb(PbPlayerSnapshotSeries, {
      unitId: 7,
      events: [
        {
          frameNum: 10,
          type: "inventorySnapshot",
          message: JSON.stringify({ unitId: 7, massUnits: 695 }),
        },
        {
          frameNum: 40,
          type: "inventorySnapshot",
          message: JSON.stringify({ unitId: 7, diffOf: 10, set: { massUnits: 700 } }),
        },
      ],
    });

    expect(decoder.decodePlayerSnapshots(buffer)).toEqual([
      { frameNum: 10, type: "inventorySnapshot", payload: { unitId: 7, massUnits: 695 } },
      {
        frameNum: 40,
        type: "inventorySnapshot",
        payload: { unitId: 7, diffOf: 10, set: { massUnits: 700 } },
      },
    ]);
  });

  it("drops entries whose payload cannot be read", () => {
    const buffer = encodePb(PbPlayerSnapshotSeries, {
      unitId: 7,
      events: [
        { frameNum: 10, type: "medicalSnapshot", message: "not json" },
        { frameNum: 20, type: "medicalSnapshot", message: JSON.stringify({ unitId: 7 }) },
      ],
    });

    const decoded = decoder.decodePlayerSnapshots(buffer);
    expect(decoded).toHaveLength(1);
    expect(decoded[0].frameNum).toBe(20);
  });

  it("returns an empty list for an empty series", () => {
    expect(decoder.decodePlayerSnapshots(encodePb(PbPlayerSnapshotSeries, { unitId: 7 })))
      .toEqual([]);
  });
});

// ─── Manifest decoding tests ───

describe("ProtobufDecoder.decodeManifest", () => {
  const decoder = new ProtobufDecoder();

  it("decodes additive player snapshot payloads from the generic event message", () => {
    const buffer = encodePb(PbManifest, {
      version: 1,
      worldName: "Altis",
      missionName: "Snapshots",
      endFrame: 100,
      chunkSize: 300,
      captureDelayMs: 1000,
      chunkCount: 1,
      events: [{
        frameNum: 10,
        type: "radioSnapshot",
        message: JSON.stringify({ unitId: 7, radios: [{ frequency: 52, rangeMeters: 5000 }] }),
      }],
    });

    expect(decoder.decodeManifest(buffer).events).toEqual([{
      frameNum: 10,
      type: "radioSnapshot",
      payload: { unitId: 7, radios: [{ frequency: 52, rangeMeters: 5000 }] },
    }]);
  });

  it("decodes additive server FPS payloads from the generic event message", () => {
    const buffer = encodePb(PbManifest, {
      version: 1,
      worldName: "Altis",
      missionName: "FPS",
      endFrame: 180,
      chunkSize: 300,
      captureDelayMs: 1000,
      chunkCount: 1,
      events: [{ frameNum: 60, type: "serverFps", message: JSON.stringify({ fps: 42.5 }) }],
    });

    expect(decoder.decodeManifest(buffer).events).toEqual([
      { frameNum: 60, type: "serverFps", fps: 42.5 },
    ]);
  });

  it("decodes additive weather payloads from the generic event message", () => {
    const buffer = encodePb(PbManifest, {
      version: 1,
      worldName: "Altis",
      missionName: "Weather",
      endFrame: 180,
      chunkSize: 300,
      captureDelayMs: 1000,
      chunkCount: 1,
      events: [
        {
          frameNum: 60,
          type: "weather",
          message: JSON.stringify({
            overcast: 0.42,
            rain: 0.1,
            moonPhase: 0.81,
            temperature: 16.3,
            ace: true,
          }),
        },
        { frameNum: 120, type: "weather", message: JSON.stringify({ rain: 0.5 }) },
      ],
    });

    expect(decoder.decodeManifest(buffer).events).toEqual([
      {
        frameNum: 60,
        type: "weather",
        payload: {
          overcast: 0.42,
          rain: 0.1,
          moonPhase: 0.81,
          temperature: 16.3,
          ace: true,
        },
      },
    ]);
  });

  it("decodes additive Zeus payloads from the generic event message", () => {
    const buffer = encodePb(PbManifest, {
      version: 1,
      worldName: "Altis",
      missionName: "Zeus",
      endFrame: 100,
      chunkSize: 300,
      captureDelayMs: 1000,
      chunkCount: 1,
      events: [
        { frameNum: 2, type: "zeusEntity", message: JSON.stringify({ curatorId: 90, name: "Danny", playerUid: "7656", bodyUnitId: -1 }) },
        { frameNum: 4, type: "zeusCamera", message: JSON.stringify({ curatorId: 90, x: 1, y: 2, dir: 90, fov: 0.75 }) },
        { frameNum: 8, type: "zeusRemoteControl", message: JSON.stringify({ curatorId: 90, unitId: 7, active: true }) },
        { frameNum: 12, type: "zeusPing", message: JSON.stringify({ curatorId: 90, unitId: 7, name: "Danny", side: "WEST", x: 3411, y: 9002 }) },
        { frameNum: 16, type: "zeusModule", message: JSON.stringify({ curatorId: 90, curatorName: "Danny", className: "zen_modules_moduleHeal", displayName: "Heal", x: 3411, y: 9002 }) },
      ],
    });

    expect(decoder.decodeManifest(buffer).events).toEqual([
      { frameNum: 2, type: "zeusEntity", payload: { curatorId: 90, name: "Danny", playerUid: "7656", bodyUnitId: -1 } },
      { frameNum: 4, type: "zeusCamera", payload: { curatorId: 90, x: 1, y: 2, dir: 90, fov: 0.75 } },
      { frameNum: 8, type: "zeusRemoteControl", payload: { curatorId: 90, unitId: 7, active: true } },
      { frameNum: 12, type: "zeusPing", payload: { curatorId: 90, unitId: 7, name: "Danny", side: "WEST", x: 3411, y: 9002 } },
      { frameNum: 16, type: "zeusModule", payload: { curatorId: 90, curatorName: "Danny", className: "zen_modules_moduleHeal", displayName: "Heal", x: 3411, y: 9002 } },
    ]);
  });

  it("decodes support payloads from the generic event message", () => {
    const buffer = encodePb(PbManifest, {
      version: 1,
      worldName: "Altis",
      missionName: "Support",
      endFrame: 600,
      chunkSize: 300,
      captureDelayMs: 1000,
      chunkCount: 1,
      events: [
        { frameNum: 10, type: "explosion", message: JSON.stringify({ x: 3411, y: 9002, ammo: "Sh_155mm_AMOS", name: "155mm HE", radius: 28, power: 180, firerId: 17, vehicleId: 4, side: "WEST", source: "projectile" }) },
        // A blast with no radius cannot be drawn and says nothing a hit event does not.
        { frameNum: 11, type: "explosion", message: JSON.stringify({ x: 1, y: 2, radius: 0 }) },
        { frameNum: 20, type: "serviceEvent", message: JSON.stringify({ kind: "rearm", vehicleId: 9, vehicleName: "Hunter", unitId: 3, unitName: "Danny", side: "WEST", x: 1, y: 2, from: 0, to: 0, magazine: "500Rnd_127x99_mag_Tracer_Red", magazineName: "12.7 mm", count: 2, rounds: 500 }) },
        { frameNum: 30, type: "staticWeapon", message: JSON.stringify({ action: "disassembled", unitId: 3, unitName: "Danny", side: "WEST", vehicleId: 88, class: "B_HMG_01_high_F", name: "M2 (High)", x: 1, y: 2 }) },
        { frameNum: 31, type: "staticWeapon", message: "not json" },
        { frameNum: 40, type: "radioTransmission", message: JSON.stringify({ unitId: 3, radio: "AN/PRC-152", type: "SW", action: "Stop", channel: 1, additional: false, frequency: 69.9, code: "0451" }) },
      ],
    });

    expect(decoder.decodeManifest(buffer).events).toEqual([
      { frameNum: 10, type: "explosion", payload: { x: 3411, y: 9002, ammo: "Sh_155mm_AMOS", name: "155mm HE", radius: 28, power: 180, firerId: 17, vehicleId: 4, side: "WEST", source: "projectile" } },
      { frameNum: 20, type: "serviceEvent", payload: { kind: "rearm", vehicleId: 9, vehicleName: "Hunter", unitId: 3, unitName: "Danny", side: "WEST", x: 1, y: 2, from: 0, to: 0, magazine: "500Rnd_127x99_mag_Tracer_Red", magazineName: "12.7 mm", count: 2, rounds: 500 } },
      { frameNum: 30, type: "staticWeapon", payload: { action: "disassembled", unitId: 3, unitName: "Danny", side: "WEST", vehicleId: 88, class: "B_HMG_01_high_F", name: "M2 (High)", x: 1, y: 2 } },
      { frameNum: 40, type: "radioTransmission", payload: { unitId: 3, radio: "AN/PRC-152", type: "SW", action: "Stop", channel: 1, additional: false, frequency: 69.9, code: "0451" } },
    ]);
  });

  it("passes diff-encoded snapshots through untouched", () => {
    const diff = { unitId: 7, diffOf: 10, set: { vanilla: { load: 0.61 } } };
    const buffer = encodePb(PbManifest, {
      version: 1,
      worldName: "Altis",
      missionName: "Snapshots",
      endFrame: 100,
      chunkSize: 300,
      captureDelayMs: 1000,
      chunkCount: 1,
      events: [{ frameNum: 40, type: "staminaSnapshot", message: JSON.stringify(diff) }],
    });

    expect(decoder.decodeManifest(buffer).events).toEqual([{
      frameNum: 40,
      type: "staminaSnapshot",
      payload: diff,
    }]);
  });

  it("skips snapshots that carry no unit id to index them by", () => {
    const buffer = encodePb(PbManifest, {
      version: 1,
      worldName: "Altis",
      missionName: "Snapshots",
      endFrame: 100,
      chunkSize: 300,
      captureDelayMs: 1000,
      chunkCount: 1,
      events: [
        { frameNum: 10, type: "medicalSnapshot", message: JSON.stringify({ vanilla: {} }) },
        { frameNum: 20, type: "medicalSnapshot", message: "not json" },
      ],
    });

    expect(decoder.decodeManifest(buffer).events).toEqual([]);
  });

  it("stamps tfarSettings onto the manifest and keeps them out of the event feed", () => {
    const buffer = encodePb(PbManifest, {
      version: 1,
      worldName: "Altis",
      missionName: "Snapshots",
      endFrame: 100,
      chunkSize: 300,
      captureDelayMs: 1000,
      chunkCount: 1,
      events: [
        {
          frameNum: 1,
          type: "tfarSettings",
          message: JSON.stringify({
            terrainInterceptionCoefficient: 12,
            globalRadioRangeCoef: 0.5,
            tfarLoaded: true,
            source: "cba",
          }),
        },
        {
          frameNum: 10,
          type: "radioSnapshot",
          message: JSON.stringify({ unitId: 7, radios: [] }),
        },
      ],
    });

    const manifest = decoder.decodeManifest(buffer);
    expect(manifest.radioPropagation).toMatchObject({
      terrainInterceptionCoefficient: 12,
      globalRadioRangeCoef: 0.5,
      tfarLoaded: true,
      source: "cba",
    });
    expect(manifest.events).toEqual([{
      frameNum: 10,
      type: "radioSnapshot",
      payload: { unitId: 7, radios: [] },
    }]);
  });

  it("stamps acreSettings onto the manifest without mixing them into TFAR settings", () => {
    const buffer = encodePb(PbManifest, {
      version: 1,
      worldName: "Altis",
      missionName: "Snapshots",
      endFrame: 100,
      chunkSize: 300,
      captureDelayMs: 1000,
      chunkCount: 1,
      events: [
        {
          frameNum: 1,
          type: "tfarSettings",
          message: JSON.stringify({
            terrainInterceptionCoefficient: 12,
            globalRadioRangeCoef: 0.5,
            tfarLoaded: true,
            source: "cba",
          }),
        },
        {
          frameNum: 1,
          type: "acreSettings",
          message: JSON.stringify({
            terrainLoss: 0.4,
            signalModel: 1,
            acreLoaded: true,
            source: "cba",
          }),
        },
        {
          frameNum: 10,
          type: "radioSnapshot",
          message: JSON.stringify({ unitId: 7, radios: [] }),
        },
      ],
    });

    const manifest = decoder.decodeManifest(buffer);
    expect(manifest.radioPropagation).toMatchObject({
      terrainInterceptionCoefficient: 12,
      globalRadioRangeCoef: 0.5,
    });
    expect(manifest.acrePropagation).toMatchObject({
      terrainLoss: 0.4,
      signalModel: 1,
      acreLoaded: true,
      source: "cba",
    });
    expect(manifest.events).toEqual([{
      frameNum: 10,
      type: "radioSnapshot",
      payload: { unitId: 7, radios: [] },
    }]);
  });

  it("decodes a minimal manifest", () => {
    const buffer = encodePb(PbManifest, {
      version: 2,
      worldName: "Altis",
      missionName: "Test Op",
      endFrame: 1000,
      chunkSize: 300,
      captureDelayMs: 1000,
      chunkCount: 4,
    });

    const manifest = decoder.decodeManifest(buffer);

    expect(manifest.version).toBe(2);
    expect(manifest.worldName).toBe("Altis");
    expect(manifest.missionName).toBe("Test Op");
    expect(manifest.endFrame).toBe(1000);
    expect(manifest.chunkSize).toBe(300);
    expect(manifest.captureDelayMs).toBe(1000);
    expect(manifest.chunkCount).toBe(4);
    expect(manifest.entities).toEqual([]);
    expect(manifest.events).toEqual([]);
    expect(manifest.markers).toEqual([]);
    expect(manifest.times).toEqual([]);
  });

  it("decodes entity definitions", () => {
    const buffer = encodePb(PbManifest, {
      version: 1,
      worldName: "Altis",
      missionName: "Op",
      endFrame: 1000,
      chunkSize: 300,
      captureDelayMs: 1000,
      chunkCount: 4,
      entities: [{
        id: 42,
        type: PbEntityType.ENTITY_TYPE_UNIT,
        name: "Player1",
        side: PbSide.SIDE_WEST,
        groupName: "Alpha 1",
        role: "Rifleman",
        startFrame: 0,
        endFrame: 999,
        isPlayer: true,
      }],
    });

    const manifest = decoder.decodeManifest(buffer);
    expect(manifest.entities).toHaveLength(1);

    const entity = manifest.entities[0];
    expect(entity.id).toBe(42);
    expect(entity.type).toBe("man");
    expect(entity.name).toBe("Player1");
    expect(entity.side).toBe("WEST");
    expect(entity.groupName).toBe("Alpha 1");
    expect(entity.role).toBe("Rifleman");
    expect(entity.startFrame).toBe(0);
    expect(entity.endFrame).toBe(999);
    expect(entity.isPlayer).toBe(true);
  });

  it("decodes entity with framesFired", () => {
    const buffer = encodePb(PbManifest, {
      version: 1,
      worldName: "Altis",
      missionName: "Op",
      endFrame: 500,
      chunkSize: 300,
      captureDelayMs: 1000,
      chunkCount: 2,
      entities: [{
        id: 1,
        type: PbEntityType.ENTITY_TYPE_UNIT,
        name: "Shooter",
        side: PbSide.SIDE_EAST,
        groupName: "Bravo",
        startFrame: 0,
        endFrame: 500,
        isPlayer: true,
        framesFired: [
          { frameNum: 50, posX: 100.5, posY: 200.5, posZ: 10 },
          { frameNum: 51, posX: 120, posY: 210, posZ: 0 },
        ],
      }],
    });

    const manifest = decoder.decodeManifest(buffer);
    expect(manifest.entities[0].framesFired).toEqual([
      [50, [100.5, 200.5, 10]],
      [51, [120, 210]],
    ]);
  });

  it("decodes hit/killed events", () => {
    const buffer = encodePb(PbManifest, {
      version: 1,
      worldName: "Altis",
      missionName: "Op",
      endFrame: 500,
      chunkSize: 300,
      captureDelayMs: 1000,
      chunkCount: 2,
      events: [{
        frameNum: 100,
        type: "killed",
        sourceId: 1,
        targetId: 2,
        distance: 150.0,
        weapon: "AK-47",
      }],
    });

    const manifest = decoder.decodeManifest(buffer);
    expect(manifest.events).toHaveLength(1);

    const event = manifest.events[0];
    expect(event.frameNum).toBe(100);
    expect(event.type).toBe("killed");
    if (event.type === "killed") {
      expect(event.victimId).toBe(2);
      expect(event.causedById).toBe(1);
      expect(event.distance).toBeCloseTo(150.0);
      expect(event.weapon).toBe("AK-47");
    }
  });

  it("decodes connected/disconnected events", () => {
    const buffer = encodePb(PbManifest, {
      version: 1,
      worldName: "Altis",
      missionName: "Op",
      endFrame: 500,
      chunkSize: 300,
      captureDelayMs: 1000,
      chunkCount: 2,
      events: [
        { frameNum: 50, type: "connected", message: "PlayerName" },
        { frameNum: 200, type: "disconnected", message: "PlayerName2" },
      ],
    });

    const manifest = decoder.decodeManifest(buffer);
    expect(manifest.events).toHaveLength(2);

    const evt0 = manifest.events[0];
    expect(evt0.type).toBe("connected");
    if (evt0.type === "connected") {
      expect(evt0.unitName).toBe("PlayerName");
    }

    const evt1 = manifest.events[1];
    expect(evt1.type).toBe("disconnected");
    if (evt1.type === "disconnected") {
      expect(evt1.unitName).toBe("PlayerName2");
    }
  });

  it("decodes counter events", () => {
    const buffer = encodePb(PbManifest, {
      version: 1,
      worldName: "Altis",
      missionName: "Op",
      endFrame: 500,
      chunkSize: 300,
      captureDelayMs: 1000,
      chunkCount: 2,
      events: [{ frameNum: 75, type: "counterInit", message: "10,20,30" }],
    });

    const manifest = decoder.decodeManifest(buffer);
    const event = manifest.events[0];
    expect(event.type).toBe("counterInit");
    if (event.type === "counterInit") {
      expect(event.data).toEqual([10, 20, 30]);
    }
  });

  it("decodes respawnTickets and counterSet events", () => {
    const buffer = encodePb(PbManifest, {
      version: 1,
      worldName: "W",
      missionName: "M",
      endFrame: 100,
      chunkSize: 100,
      captureDelayMs: 1000,
      chunkCount: 1,
      events: [
        { frameNum: 10, type: "respawnTickets", message: "5,3" },
        { frameNum: 20, type: "counterSet", message: "42" },
      ],
    });

    const manifest = decoder.decodeManifest(buffer);
    expect(manifest.events).toHaveLength(2);

    const evt0 = manifest.events[0];
    expect(evt0.type).toBe("respawnTickets");
    if (evt0.type === "respawnTickets") {
      expect(evt0.data).toEqual([5, 3]);
    }

    const evt1 = manifest.events[1];
    expect(evt1.type).toBe("counterSet");
    if (evt1.type === "counterSet") {
      expect(evt1.data).toEqual([42]);
    }
  });

  it("decodes endMission event", () => {
    const buffer = encodePb(PbManifest, {
      version: 1,
      worldName: "W",
      missionName: "M",
      endFrame: 100,
      chunkSize: 100,
      captureDelayMs: 1000,
      chunkCount: 1,
      events: [{ frameNum: 99, type: "endMission", side: "WEST", message: "Mission Complete" }],
    });

    const manifest = decoder.decodeManifest(buffer);
    expect(manifest.events).toHaveLength(1);
    const event = manifest.events[0];
    expect(event.type).toBe("endMission");
    if (event.type === "endMission") {
      expect(event.side).toBe("WEST");
      expect(event.message).toBe("Mission Complete");
    }
  });

  it("decodes generalEvent", () => {
    const buffer = encodePb(PbManifest, {
      version: 1,
      worldName: "W",
      missionName: "M",
      endFrame: 100,
      chunkSize: 100,
      captureDelayMs: 1000,
      chunkCount: 1,
      events: [{ frameNum: 50, type: "generalEvent", message: "Wave 3 started" }],
    });

    const manifest = decoder.decodeManifest(buffer);
    expect(manifest.events).toHaveLength(1);
    const event = manifest.events[0];
    expect(event.type).toBe("generalEvent");
    if (event.type === "generalEvent") {
      expect(event.message).toBe("Wave 3 started");
    }
  });

  it("decodes captured and capturedFlag events", () => {
    const buffer = encodePb(PbManifest, {
      version: 1,
      worldName: "W",
      missionName: "M",
      endFrame: 100,
      chunkSize: 100,
      captureDelayMs: 1000,
      chunkCount: 1,
      events: [
        { frameNum: 30, type: "captured", objectType: "sector", unitName: "Sector Alpha", side: "WEST", posX: 5000, posY: 6000 },
        { frameNum: 40, type: "capturedFlag", objectType: "flag", unitName: "PlayerB" },
      ],
    });

    const manifest = decoder.decodeManifest(buffer);
    expect(manifest.events).toHaveLength(2);

    const evt0 = manifest.events[0];
    expect(evt0.type).toBe("captured");
    if (evt0.type === "captured") {
      expect(evt0.unitName).toBe("Sector Alpha");
      expect(evt0.objectType).toBe("sector");
      expect(evt0.side).toBe("WEST");
      expect(evt0.position).toEqual([5000, 6000]);
    }

    const evt1 = manifest.events[1];
    expect(evt1.type).toBe("capturedFlag");
    if (evt1.type === "capturedFlag") {
      expect(evt1.unitName).toBe("PlayerB");
      expect(evt1.objectType).toBe("flag");
      expect(evt1.position).toBeUndefined();
    }
  });

  it("decodes capturedFlag with player name only", () => {
    const buffer = encodePb(PbManifest, {
      version: 1,
      worldName: "W",
      missionName: "M",
      endFrame: 100,
      chunkSize: 100,
      captureDelayMs: 1000,
      chunkCount: 1,
      events: [
        { frameNum: 30, type: "capturedFlag", objectType: "flag", unitName: "PlayerC" },
      ],
    });

    const manifest = decoder.decodeManifest(buffer);
    const event = manifest.events[0];
    expect(event.type).toBe("capturedFlag");
    if (event.type === "capturedFlag") {
      expect(event.unitName).toBe("PlayerC");
      expect(event.objectType).toBe("flag");
    }
  });

  it("decodes terminalHackStarted and terminalHackCanceled events", () => {
    const buffer = encodePb(PbManifest, {
      version: 1,
      worldName: "W",
      missionName: "M",
      endFrame: 100,
      chunkSize: 100,
      captureDelayMs: 1000,
      chunkCount: 1,
      events: [
        { frameNum: 60, type: "terminalHackStarted", message: "Hacker1" },
        { frameNum: 70, type: "terminalHackCanceled", message: "Hacker2" },
      ],
    });

    const manifest = decoder.decodeManifest(buffer);
    expect(manifest.events).toHaveLength(2);

    const evt0 = manifest.events[0];
    expect(evt0.type).toBe("terminalHackStarted");
    if (evt0.type === "terminalHackStarted") {
      expect(evt0.unitName).toBe("Hacker1");
    }

    const evt1 = manifest.events[1];
    expect(evt1.type).toBe("terminalHackCanceled");
    if (evt1.type === "terminalHackCanceled") {
      expect(evt1.unitName).toBe("Hacker2");
    }
  });

  it("decodes converted chat from its JSON fields and skips what a conversion lost", () => {
    const buffer = encodePb(PbManifest, {
      version: 1,
      worldName: "W",
      missionName: "M",
      endFrame: 100,
      chunkSize: 100,
      captureDelayMs: 1000,
      chunkCount: 1,
      events: [
        { frameNum: 1, type: "chat", message: JSON.stringify({ message: "Moving up", fromName: "Nosey", channel: "Side" }) },
        { frameNum: 2, type: "chat", message: JSON.stringify({ message: "contact", fromName: 7, channel: null }) },
        { frameNum: 3, type: "chat", message: "Side" },
        { frameNum: 4, type: "chat", message: "null" },
        { frameNum: 5, type: "chat", message: JSON.stringify({ message: 5 }) },
      ],
    });

    expect(decoder.decodeManifest(buffer).events).toEqual([
      { frameNum: 1, type: "chat", message: "Moving up", fromName: "Nosey", channel: "Side" },
      { frameNum: 2, type: "chat", message: "contact", fromName: "", channel: "" },
    ]);
  });

  it("filters out unknown event types", () => {
    const buffer = encodePb(PbManifest, {
      version: 1,
      worldName: "W",
      missionName: "M",
      endFrame: 100,
      chunkSize: 100,
      captureDelayMs: 1000,
      chunkCount: 1,
      events: [
        { frameNum: 10, type: "someUnknownEvent", message: "data" },
        { frameNum: 20, type: "killed", sourceId: 1, targetId: 2, distance: 100, weapon: "M4" },
      ],
    });

    const manifest = decoder.decodeManifest(buffer);
    // Unknown event filtered out, only killed remains
    expect(manifest.events).toHaveLength(1);
    expect(manifest.events[0].type).toBe("killed");
  });

  it("decodes time samples", () => {
    const buffer = encodePb(PbManifest, {
      version: 1,
      worldName: "Altis",
      missionName: "Op",
      endFrame: 500,
      chunkSize: 300,
      captureDelayMs: 1000,
      chunkCount: 2,
      times: [{ frameNum: 0, systemTimeUtc: "2025-01-15T12:00:00Z" }],
    });

    const manifest = decoder.decodeManifest(buffer);
    expect(manifest.times).toHaveLength(1);
    expect(manifest.times[0].frameNum).toBe(0);
    expect(manifest.times[0].systemTimeUtc).toBe("2025-01-15T12:00:00Z");
  });

  it("decodes markers", () => {
    const buffer = encodePb(PbManifest, {
      version: 1,
      worldName: "Altis",
      missionName: "Op",
      endFrame: 500,
      chunkSize: 300,
      captureDelayMs: 1000,
      chunkCount: 2,
      markers: [{
        type: "mil_dot",
        text: "HQ",
        startFrame: 10,
        endFrame: 500,
        playerId: -1,
        color: "#FF0000",
        side: PbSide.SIDE_WEST,
        positions: [{
          frameNum: 10,
          posX: 500.0,
          posY: 600.0,
          posZ: 0.0,
          direction: 90.0,
          alpha: 0.8,
        }],
        shape: "ICON",
        brush: "Solid",
      }],
    });

    const manifest = decoder.decodeManifest(buffer);
    expect(manifest.markers).toHaveLength(1);

    const marker = manifest.markers[0];
    expect(marker.type).toBe("mil_dot");
    expect(marker.text).toBe("HQ");
    expect(marker.shape).toBe("ICON");
    expect(marker.color).toBe("#FF0000");
    expect(marker.side).toBe("WEST");
    expect(marker.player).toBe(-1);
    expect(marker.alpha).toBeCloseTo(0.8);
    expect(marker.brush).toBe("Solid");
    expect(marker.positions).toHaveLength(1);
    // JSON-style format: [frameNum, [posX, posY, posZ], direction, alpha]
    expect(marker.positions[0][0]).toBe(10);
    expect(marker.positions[0][1]).toEqual([500, 600, 0]);
    expect(marker.positions[0][2]).toBeCloseTo(90.0);
    expect(marker.positions[0][3]).toBeCloseTo(0.8);
  });

  it("decodes marker position style overrides", () => {
    const buffer = encodePb(PbManifest, {
      version: 1,
      worldName: "Altis",
      missionName: "Test",
      endFrame: 100,
      captureDelayMs: 1000,
      entities: [],
      events: [],
      times: [],
      markers: [{
        type: "u_installation",
        text: "",
        startFrame: 20,
        endFrame: 0,
        playerId: -1,
        color: "000000",
        side: 0,
        positions: [
          {
            frameNum: 20, posX: 100, posY: 200, posZ: 0,
            direction: 0, alpha: 1, lineCoords: [],
            text: "", color: "000000", size: [1.5, 1.5],
            type: "u_installation", brush: "Solid",
          },
          {
            frameNum: 66, posX: 100, posY: 200, posZ: 0,
            direction: 0, alpha: 1, lineCoords: [],
            text: "", color: "004C99", size: [1.5, 1.5],
            type: "b_installation", brush: "Solid",
          },
        ],
        size: [1.5, 1.5],
        shape: "ICON",
        brush: "Solid",
      }],
    });

    const manifest = decoder.decodeManifest(buffer);
    const positions = manifest.markers[0].positions;

    expect(positions).toHaveLength(2);

    // JSON-style format: [frame, [x,y,z], dir, alpha, text, color, size, type, brush]
    const p0 = positions[0];
    expect(p0[0]).toBe(20);
    expect(p0[1]).toEqual([100, 200, 0]);
    expect(p0[4]).toBe("");
    expect(p0[5]).toBe("000000");
    expect(p0[6]).toEqual([1.5, 1.5]);
    expect(p0[7]).toBe("u_installation");
    expect(p0[8]).toBe("Solid");

    const p1 = positions[1];
    expect(p1[0]).toBe(66);
    expect(p1[5]).toBe("004C99");
    expect(p1[7]).toBe("b_installation");
  });

  it("converts marker positions with lineCoords to nested arrays", () => {
    const buffer = encodePb(PbManifest, {
      version: 1,
      worldName: "Altis",
      missionName: "Op",
      endFrame: 100,
      chunkSize: 100,
      captureDelayMs: 1000,
      chunkCount: 1,
      markers: [{
        type: "mil_dot",
        text: "",
        startFrame: 0,
        endFrame: 0,
        playerId: -1,
        color: "FF0000",
        side: 0,
        positions: [{
          frameNum: 0, posX: 100, posY: 200, posZ: 0,
          direction: 45, alpha: 0.8,
          lineCoords: [10, 20, 30, 40, 50, 60],
        }],
        shape: "POLYLINE",
      }],
    });

    const manifest = decoder.decodeManifest(buffer);
    const p = manifest.markers[0].positions[0];
    // lineCoords should be converted to [[10,20], [30,40], [50,60]]
    expect(p[1]).toEqual([[10, 20], [30, 40], [50, 60]]);
    expect(p[2]).toBe(45);
    expect(p[3]).toBeCloseTo(0.8);
  });

  it("normalizes marker endFrame 0 (protobuf FrameForever) to FRAME_FOREVER", () => {
    const buffer = encodePb(PbManifest, {
      version: 1,
      worldName: "Altis",
      missionName: "Op",
      endFrame: 500,
      chunkSize: 300,
      captureDelayMs: 1000,
      chunkCount: 2,
      markers: [{
        type: "magIcons/gear_M67.paa",
        text: "Mine",
        startFrame: 100,
        endFrame: 0,
        playerId: 1,
        color: "#FF0000",
        side: PbSide.SIDE_GLOBAL,
        positions: [{
          frameNum: 100,
          posX: 500.0,
          posY: 600.0,
          posZ: 0.0,
          direction: 0.0,
          alpha: 1.0,
        }],
        shape: "ICON",
      }],
    });

    const manifest = decoder.decodeManifest(buffer);
    expect(manifest.markers[0].endFrame).toBe(-1);
  });

  it("decodes vehicle entity type as unknown when no vehicleClass", () => {
    const buffer = encodePb(PbManifest, {
      version: 1,
      worldName: "Altis",
      missionName: "Op",
      endFrame: 100,
      chunkSize: 100,
      captureDelayMs: 1000,
      chunkCount: 1,
      entities: [{
        id: 5,
        type: PbEntityType.ENTITY_TYPE_VEHICLE,
        name: "Humvee",
        side: PbSide.SIDE_WEST,
        groupName: "Alpha",
        startFrame: 0,
        endFrame: 100,
      }],
    });

    const manifest = decoder.decodeManifest(buffer);
    expect(manifest.entities[0].type).toBe("unknown");
  });

  it("maps vehicle class correctly", () => {
    const buffer = encodePb(PbManifest, {
      version: 1,
      worldName: "Altis",
      missionName: "Op",
      endFrame: 100,
      chunkSize: 100,
      captureDelayMs: 1000,
      chunkCount: 1,
      entities: [{
        id: 5,
        type: PbEntityType.ENTITY_TYPE_VEHICLE,
        name: "Apache",
        side: PbSide.SIDE_WEST,
        groupName: "Alpha",
        startFrame: 0,
        endFrame: 100,
        vehicleClass: "heli",
      }],
    });

    const manifest = decoder.decodeManifest(buffer);
    expect(manifest.entities[0].type).toBe("heli");
  });

  it("maps all vehicle classes correctly", () => {
    const classes: Array<[string, string]> = [
      ["car", "car"],
      ["tank", "tank"],
      ["apc", "apc"],
      ["truck", "truck"],
      ["sea", "ship"],
      ["plane", "plane"],
      ["parachute", "parachute"],
      ["static-weapon", "staticWeapon"],
      ["static-mortar", "staticMortar"],
      ["somethingElse", "unknown"],
    ];

    for (const [vehicleClass, expectedType] of classes) {
      const buffer = encodePb(PbManifest, {
        version: 1,
        worldName: "W",
        missionName: "M",
        endFrame: 10,
        chunkSize: 10,
        captureDelayMs: 1000,
        chunkCount: 1,
        entities: [{
          id: 1,
          type: PbEntityType.ENTITY_TYPE_VEHICLE,
          name: "Veh",
          side: PbSide.SIDE_WEST,
          groupName: "G",
          startFrame: 0,
          endFrame: 10,
          vehicleClass,
        }],
      });

      const manifest = decoder.decodeManifest(buffer);
      expect(manifest.entities[0].type).toBe(expectedType);
    }
  });

  it("maps side enums correctly", () => {
    const sides = [
      { num: PbSide.SIDE_WEST, expected: "WEST" },
      { num: PbSide.SIDE_EAST, expected: "EAST" },
      { num: PbSide.SIDE_GUER, expected: "GUER" },
      { num: PbSide.SIDE_CIV, expected: "CIV" },
    ];

    for (const { num, expected } of sides) {
      const buffer = encodePb(PbManifest, {
        version: 1,
        worldName: "W",
        missionName: "M",
        endFrame: 10,
        chunkSize: 10,
        captureDelayMs: 1000,
        chunkCount: 1,
        entities: [{
          id: num,
          type: PbEntityType.ENTITY_TYPE_UNIT,
          name: "Test",
          side: num,
          groupName: "G",
          startFrame: 0,
          endFrame: 10,
        }],
      });

      const manifest = decoder.decodeManifest(buffer);
      expect(manifest.entities[0].side).toBe(expected);
    }
  });

});

// ─── Chunk decoding tests ───

describe("ProtobufDecoder.decodeChunk", () => {
  const decoder = new ProtobufDecoder();

  it("decodes a chunk with entity states", () => {
    const buffer = encodePb(PbChunk, {
      index: 0,
      startFrame: 0,
      frameCount: 2,
      frames: [
        {
          frameNum: 0,
          entities: [
            { entityId: 10, posX: 100.0, posY: 200.0, direction: 90, alive: 1 },
            { entityId: 20, posX: 300.0, posY: 400.0, direction: 180, alive: 1 },
          ],
        },
        {
          frameNum: 1,
          entities: [
            { entityId: 10, posX: 105.0, posY: 205.0, direction: 95, alive: 1 },
          ],
        },
      ],
    });

    const chunk = decoder.decodeChunk(buffer);

    const states10 = chunk.entities.get(10);
    expect(states10).toBeDefined();
    expect(states10).toHaveLength(2);
    expect(states10![0].position).toEqual([100.0, 200.0, 0]);
    expect(states10![0].direction).toBe(90);
    expect(states10![0].alive).toBe(1);
    expect(states10![1].position[0]).toBeCloseTo(105.0);
    expect(states10![1].position[1]).toBeCloseTo(205.0);

    const states20 = chunk.entities.get(20);
    expect(states20).toBeDefined();
    expect(states20).toHaveLength(2);
    expect(states20![0].position).toEqual([300.0, 400.0, 0]);
    expect(states20![1]).toBeUndefined(); // entity 20 absent from frame 1
  });

  it("indexes entity states by frame offset (sparse entities)", () => {
    // Chunk with 5 frames, entity 99 only present in frames 0 and 4
    const buffer = encodePb(PbChunk, {
      index: 1,
      startFrame: 300,
      frameCount: 5,
      frames: [
        { frameNum: 300, entities: [{ entityId: 99, posX: 1, posY: 2, direction: 0, alive: 1 }] },
        { frameNum: 301, entities: [] },
        { frameNum: 302, entities: [] },
        { frameNum: 303, entities: [] },
        { frameNum: 304, entities: [{ entityId: 99, posX: 3, posY: 4, direction: 0, alive: 1 }] },
      ],
    });

    const chunk = decoder.decodeChunk(buffer);
    const states = chunk.entities.get(99)!;

    // Array length matches frameCount, not number of appearances
    expect(states).toHaveLength(5);
    expect(states[0].position).toEqual([1, 2, 0]); // frame 300 → index 0
    expect(states[1]).toBeUndefined();              // frame 301 → absent
    expect(states[2]).toBeUndefined();              // frame 302 → absent
    expect(states[3]).toBeUndefined();              // frame 303 → absent
    expect(states[4].position).toEqual([3, 4, 0]); // frame 304 → index 4
  });

  it("decodes entity state with crew, vehicle, name, and player fields", () => {
    const buffer = encodePb(PbChunk, {
      index: 0,
      startFrame: 0,
      frameCount: 1,
      frames: [{
        frameNum: 0,
        entities: [{
          entityId: 5,
          posX: 50.0,
          posY: 60.0,
          direction: 45,
          alive: 1,
          crewIds: [10, 20],
          vehicleId: 99,
          isInVehicle: true,
          name: "NewName",
          isPlayer: true,
        }],
      }],
    });

    const chunk = decoder.decodeChunk(buffer);
    const states = chunk.entities.get(5)!;
    expect(states).toHaveLength(1);

    const state = states[0];
    expect(state.position).toEqual([50.0, 60.0, 0]);
    expect(state.direction).toBe(45);
    expect(state.alive).toBe(1);
    expect(state.crewIds).toEqual([10, 20]);
    expect(state.vehicleId).toBe(99);
    expect(state.isInVehicle).toBe(true);
    expect(state.name).toBe("NewName");
    expect(state.isPlayer).toBe(true);
  });

  it("decodes posZ into position[2]", () => {
    const buffer = encodePb(PbChunk, {
      index: 0,
      startFrame: 0,
      frameCount: 1,
      frames: [{
        frameNum: 0,
        entities: [
          { entityId: 1, posX: 100.0, posY: 200.0, posZ: 50.5, direction: 90, alive: 1 },
          { entityId: 2, posX: 300.0, posY: 400.0, posZ: 0.0, direction: 0, alive: 1 },
        ],
      }],
    });

    const chunk = decoder.decodeChunk(buffer);
    const state1 = chunk.entities.get(1)![0];
    expect(state1.position).toEqual([100.0, 200.0, 50.5]);

    const state2 = chunk.entities.get(2)![0];
    expect(state2.position).toEqual([300.0, 400.0, 0.0]); // protobuf always has posZ
  });

  it("decodes dead and unconscious alive states", () => {
    const buffer = encodePb(PbChunk, {
      index: 0,
      startFrame: 0,
      frameCount: 1,
      frames: [{
        frameNum: 0,
        entities: [
          { entityId: 1, posX: 0, posY: 0, direction: 0, alive: 0 },
          { entityId: 2, posX: 0, posY: 0, direction: 0, alive: 2 },
        ],
      }],
    });

    const chunk = decoder.decodeChunk(buffer);
    expect(chunk.entities.get(1)![0].alive).toBe(0);
    expect(chunk.entities.get(2)![0].alive).toBe(2);
  });

  it("returns empty map for empty chunk", () => {
    const buffer = encodePb(PbChunk, {
      index: 0,
      startFrame: 0,
      frameCount: 0,
    });

    const chunk = decoder.decodeChunk(buffer);
    expect(chunk.entities.size).toBe(0);
  });

  it("decodes per-frame groupName and side from entity state", () => {
    const buffer = encodePb(PbChunk, {
      index: 0,
      startFrame: 0,
      frameCount: 2,
      frames: [
        {
          frameNum: 0,
          entities: [{
            entityId: 1,
            posX: 100.0,
            posY: 200.0,
            direction: 90,
            alive: 1,
            groupName: "Alpha 1",
            side: "WEST",
          }],
        },
        {
          frameNum: 1,
          entities: [{
            entityId: 1,
            posX: 105.0,
            posY: 205.0,
            direction: 95,
            alive: 1,
            groupName: "Bravo 1",
            side: "EAST",
          }],
        },
      ],
    });

    const chunk = decoder.decodeChunk(buffer);
    const states = chunk.entities.get(1)!;

    expect(states[0].groupName).toBe("Alpha 1");
    expect(states[0].side).toBe("WEST");

    expect(states[1].groupName).toBe("Bravo 1");
    expect(states[1].side).toBe("EAST");
  });

  it("maps INDEPENDENT to GUER and CIVILIAN to CIV in per-frame side", () => {
    const buffer = encodePb(PbChunk, {
      index: 0,
      startFrame: 0,
      frameCount: 2,
      frames: [
        {
          frameNum: 0,
          entities: [{ entityId: 1, posX: 0, posY: 0, direction: 0, alive: 1, side: "INDEPENDENT" }],
        },
        {
          frameNum: 1,
          entities: [{ entityId: 1, posX: 0, posY: 0, direction: 0, alive: 1, side: "CIVILIAN" }],
        },
      ],
    });

    const chunk = decoder.decodeChunk(buffer);
    const states = chunk.entities.get(1)!;

    expect(states[0].side).toBe("GUER");
    expect(states[1].side).toBe("CIV");
  });

  it("keeps the spawn faction fallback for UNKNOWN bodies", () => {
    const buffer = encodePb(PbChunk, {
      index: 0, startFrame: 0, frameCount: 1,
      frames: [{ frameNum: 0, entities: [{ entityId: 1, alive: 0, side: "UNKNOWN" }] }],
    });
    expect(decoder.decodeChunk(buffer).entities.get(1)![0].side).toBeUndefined();
  });

  it("maps unknown side string to CIV in per-frame side", () => {
    const buffer = encodePb(PbChunk, {
      index: 0,
      startFrame: 0,
      frameCount: 1,
      frames: [{
        frameNum: 0,
        entities: [{ entityId: 1, posX: 0, posY: 0, direction: 0, alive: 1, side: "UNKNOWN_SIDE" }],
      }],
    });

    const chunk = decoder.decodeChunk(buffer);
    const state = chunk.entities.get(1)![0];
    expect(state.side).toBe("CIV");
  });

  it("omits groupName and side when absent in entity state", () => {
    const buffer = encodePb(PbChunk, {
      index: 0,
      startFrame: 0,
      frameCount: 1,
      frames: [{
        frameNum: 0,
        entities: [{ entityId: 1, posX: 10.0, posY: 20.0, direction: 0, alive: 1 }],
      }],
    });

    const chunk = decoder.decodeChunk(buffer);
    const state = chunk.entities.get(1)![0];
    expect(state.groupName).toBeUndefined();
    expect(state.side).toBeUndefined();
  });

  it("handles optional fields as undefined when absent", () => {
    const buffer = encodePb(PbChunk, {
      index: 0,
      startFrame: 0,
      frameCount: 1,
      frames: [{
        frameNum: 0,
        entities: [{ entityId: 1, posX: 10.0, posY: 20.0, direction: 0, alive: 1 }],
      }],
    });

    const chunk = decoder.decodeChunk(buffer);
    const state = chunk.entities.get(1)![0];
    expect(state.crewIds).toBeUndefined();
    expect(state.vehicleId).toBeUndefined();
    expect(state.isInVehicle).toBeUndefined();
    expect(state.name).toBeUndefined();
    expect(state.isPlayer).toBeUndefined();
  });
});

// ─── DecoderStrategy interface compliance ───

describe("DecoderStrategy interface", () => {
  it("ProtobufDecoder has both required methods", () => {
    const decoder = new ProtobufDecoder();
    expect(typeof decoder.decodeManifest).toBe("function");
    expect(typeof decoder.decodeChunk).toBe("function");
  });

  it("handles malformed event payloads and all per-frame side strings", () => {
    const decoder = new ProtobufDecoder();
    const manifestBuf = encodePb(PbManifest, {
      version: 1,
      worldName: "Altis",
      missionName: "Edge",
      endFrame: 10,
      chunkSize: 10,
      captureDelayMs: 1000,
      chunkCount: 1,
      events: [
        { frameNum: 1, type: "inventorySnapshot", message: "{bad" },
        { frameNum: 1, type: "inventorySnapshot", message: "[]" },
        { frameNum: 1, type: "tfarSettings", message: "{bad" },
        { frameNum: 1, type: "tfarSettings", message: "{}" },
        { frameNum: 1, type: "acreSettings", message: "{bad" },
        { frameNum: 1, type: "acreSettings", message: "{}" },
        { frameNum: 1, type: "serverFps", message: "{bad" },
        { frameNum: 1, type: "serverFps", message: '{"fps":-1}' },
        { frameNum: 1, type: "weather", message: "{bad" },
        { frameNum: 1, type: "weather", message: "{}" },
        { frameNum: 1, type: "explosion", message: "{bad" },
        { frameNum: 1, type: "explosion", message: "[]" },
        { frameNum: 1, type: "radioTransmission", message: "{bad" },
        { frameNum: 1, type: "radioTransmission", message: "[]" },
        { frameNum: 1, type: "serviceEvent", message: "{bad" },
        { frameNum: 1, type: "serviceEvent", message: "[]" },
        { frameNum: 1, type: "zeusEntity", message: "{bad" },
        { frameNum: 1, type: "zeusEntity", message: "[]" },
        { frameNum: 1, type: "zeusModule", message: "{bad" },
        { frameNum: 1, type: "zeusModule", message: "[]" },
        { frameNum: 1, type: "zeusModule", message: '{"curatorId":"x"}' },
        { frameNum: 1, type: "zeusModule", message: '{"curatorId":1,"displayName":""}' },
        { frameNum: 1, type: "zeusModule", message: '{"curatorId":1,"displayName":"Mod","x":"bad"}' },
      ],
    });
    expect(decoder.decodeManifest(manifestBuf).events).toHaveLength(0);

    const chunkBuf = encodePb(PbChunk, {
      index: 0,
      startFrame: 0,
      frameCount: 1,
      frames: [{
        frameNum: 0,
        entities: [
          { entityId: 1, posX: 0, posY: 0, side: "GUER" },
          { entityId: 2, posX: 0, posY: 0, side: "CIV" },
          { entityId: 3, posX: 0, posY: 0, side: "VIRTUAL" },
          { entityId: 4, posX: 0, posY: 0, side: "LOGIC" },
        ],
      }],
    });
    const chunk = decoder.decodeChunk(chunkBuf);
    expect(chunk.entities.get(1)![0].side).toBe("GUER");
    expect(chunk.entities.get(2)![0].side).toBe("CIV");
    expect(chunk.entities.get(3)![0].side).toBe("VIRTUAL");
    expect(chunk.entities.get(4)![0].side).toBe("VIRTUAL");
  });
});

it("handles sparse fields, malformed extensions, and unknown wire enum values", () => {
  const decoder = new ProtobufDecoder();
  const manifest = decoder.decodeManifest(encodePb(PbManifest, {
    entities: [
      { type: PbEntityType.ENTITY_TYPE_UNKNOWN },
      { type: PbEntityType.ENTITY_TYPE_UNIT, side: 100 },
    ],
    events: [
      { frameNum: 1, type: "counterInit" },
      { frameNum: 2, type: "endMission" },
      { frameNum: 3, type: "generalEvent" },
      { frameNum: 4, type: "capturedFlag", posY: 20 },
      { frameNum: 5, type: "captured" },
      { frameNum: 6, type: "terminalHackStarted" },
      { frameNum: 7, type: "tfarSettings", message: "null" },
      { frameNum: 8, type: "acreSettings", message: "null" },
      { frameNum: 9, type: "radioTransmission", message: '{"unitId":2,"frequency":"?"}' },
      { frameNum: 10, type: "serviceEvent", message: '{"unitId":"?"}' },
      { frameNum: 11, type: "zeusEntity", message: '{"curatorId":"?"}' },
    ],
    markers: [{}, { positions: [{ text: "Renamed", size: [1] }] }],
  }));
  expect(manifest.entities).toHaveLength(1);
  expect(manifest.entities[0].side).toBe("CIV");
  expect(manifest.events).toEqual([
    { frameNum: 1, type: "counterInit", data: [] },
    { frameNum: 2, type: "endMission", side: "", message: "" },
    { frameNum: 3, type: "generalEvent", message: "" },
    { frameNum: 4, type: "capturedFlag", objectType: "flag", unitName: "", position: [0, 20] },
    { frameNum: 5, type: "captured", objectType: "", unitName: "", side: undefined, position: undefined },
    { frameNum: 6, type: "terminalHackStarted", unitName: "" },
  ]);
  expect(manifest.markers[0]).toMatchObject({ shape: "ICON", alpha: 1, positions: [] });
  expect(manifest.markers[1].positions[0][6]).toBeUndefined();
});

it("decodes v1 playerUid, recorded AI control, and skips positionMissing frames without treating origin as missing", async () => {
  const { ChunkManager } = await import("../../chunkManager");
  const { PlaybackEngine } = await import("../../../playback/engine");
  const { MockRenderer } = await import("../../../renderers/mockRenderer");
  const { buildMovementStats } = await import("../../../pages/recording-playback/movement");

  const decoder = new ProtobufDecoder();
  const manifestBuf = encodePb(PbManifest, {
    version: 1,
    worldName: "Altis",
    missionName: "Missing Coords",
    endFrame: 2,
    chunkSize: 10,
    chunkCount: 1,
    captureDelayMs: 1000,
    entities: [
      {
        id: 1, type: PbEntityType.ENTITY_TYPE_UNIT, name: "Stationary", side: PbSide.SIDE_WEST,
        isPlayer: true, startFrame: 0, endFrame: 2, playerControlRecorded: true, playerUid: "76561190000000111",
      },
      {
        id: 2, type: PbEntityType.ENTITY_TYPE_UNIT, name: "OriginWalker", side: PbSide.SIDE_WEST,
        isPlayer: true, startFrame: 0, endFrame: 2, playerControlRecorded: true,
      },
      {
        id: 3, type: PbEntityType.ENTITY_TYPE_UNIT, name: "LegacyNoFlag", side: PbSide.SIDE_WEST,
        isPlayer: true, startFrame: 0, endFrame: 1, playerControlRecorded: false,
      },
    ],
  });
  const chunkBuf = encodePb(PbChunk, {
    index: 0,
    startFrame: 0,
    frameCount: 3,
    frames: [
      {
        frameNum: 0,
        entities: [
          { entityId: 1, posX: 100, posY: 200, alive: 1, isPlayer: true },
          { entityId: 2, posX: 0, posY: 0, alive: 1, isPlayer: true, positionMissing: false },
          { entityId: 3, posX: 5, posY: 5, alive: 1, isPlayer: false },
        ],
      },
      {
        frameNum: 1,
        entities: [
          { entityId: 1, posX: 0, posY: 0, alive: 1, isPlayer: true, positionMissing: true },
          { entityId: 2, posX: 10, posY: 0, alive: 1, isPlayer: false, playerFlagMissing: false },
          { entityId: 3, posX: 5, posY: 5, alive: 1, isPlayer: false, playerFlagMissing: true },
        ],
      },
      {
        frameNum: 2,
        entities: [
          { entityId: 1, posX: 100, posY: 200, alive: 1, isPlayer: true },
          { entityId: 2, posX: 10, posY: 0, alive: 1, isPlayer: false, playerFlagMissing: true },
        ],
      },
    ],
  });

  const api = {
    getManifest: async () => manifestBuf,
    getChunk: async () => chunkBuf,
  } as unknown as import("../../apiClient").ApiClient;
  const chunks = new ChunkManager(decoder, api);
  const manifest = await chunks.loadManifest("missing-coords");
  await chunks.ensureLoaded(0);
  expect(manifest.entities[0].playerUid).toBe("76561190000000111");
  expect(manifest.entities[1].playerUid).toBeUndefined();

  const engine = new PlaybackEngine(new MockRenderer());
  try {
    engine.loadRecording(manifest, chunks);
    expect(engine.getStateAt(1, 0)?.position).toEqual([100, 200, 0]);
    expect(engine.getStateAt(1, 1)).toBeNull();
    expect(engine.getStateAt(1, 2)?.position).toEqual([100, 200, 0]);
    expect(engine.getStateAt(2, 0)?.position).toEqual([0, 0, 0]);
    expect(engine.getStateAt(2, 1)?.isPlayer).toBe(false);
    expect(engine.getStateAt(2, 2)?.isPlayer).toBeUndefined();
    expect(engine.getStateAt(3, 0)?.isPlayer).toBeUndefined();

    const movement = await buildMovementStats(engine, { step: 1 });
    expect(movement).toHaveLength(1);
    expect(movement[0].unitId).toBe(2);
    expect(Math.round(movement[0].total)).toBe(10);
  } finally {
    engine.dispose();
  }
});

it("extracts missionStructure and missionStructureRemoved events and ignores malformed payloads", () => {
  const decoder = new ProtobufDecoder();
  const manifest = decoder.decodeManifest(encodePb(PbManifest, {
    version: 1,
    worldName: "Altis",
    missionName: "Structure Op",
    endFrame: 200,
    chunkSize: 100,
    captureDelayMs: 1000,
    chunkCount: 2,
    serverVersion: "v2.2.0",
    serverCommit: "deadbeef",
    events: [
      {
        frameNum: 1,
        type: "missionStructure",
        message: JSON.stringify({
          id: 10,
          class: "Land_Cargo_HQ_V1_F",
          model: "\\A3/Structures_F/Mil/Cargo/Cargo_HQ_V1_F.p3d",
          pos: [100, 200, 15],
          dir: [0, 1, 0],
          up: [0, 0, 1],
          scale: 1.5,
          bboxMin: [-5, -5, 0],
          bboxMax: [5, 5, 6],
        }),
      },
      {
        frameNum: 5,
        type: "missionStructures",
        message: JSON.stringify({
          structures: [
            { id: 11, class: "Land_HBarrier_5_F", pos: [110, 210, 15] },
          ],
        }),
      },
      {
        frameNum: 50,
        type: "missionStructureRemoved",
        message: JSON.stringify({ id: 11, reason: "destroyed" }),
      },
      { frameNum: 2, type: "missionStructure", message: "{not json" },
      { frameNum: 3, type: "missionStructure", message: JSON.stringify({ id: -1 }) },
      { frameNum: 4, type: "missionStructureRemoved", message: "{bad" },
      { frameNum: 6, type: "missionStructureRemoved", message: JSON.stringify({ id: -5 }) },
      { frameNum: 10, type: "connected", unitName: "Alpha1" },
    ],
  }));

  expect(manifest.serverVersion).toBe("v2.2.0");
  expect(manifest.serverCommit).toBe("deadbeef");
  expect(manifest.missionStructures).toHaveLength(2);
  expect(manifest.missionStructures![0]).toMatchObject({
    id: 10,
    className: "Land_Cargo_HQ_V1_F",
    model: "a3/structures_f/mil/cargo/cargo_hq_v1_f.p3d",
    scale: 1.5,
    startFrame: 1,
  });
  expect(manifest.missionStructures![1]).toMatchObject({
    id: 11,
    startFrame: 5,
    endFrame: 50,
    removedReason: "destroyed",
  });
  expect(manifest.events).toHaveLength(1);
  expect(manifest.events[0].type).toBe("connected");
});

it("extracts laserState and laserOff events and ignores malformed payloads", () => {
  const decoder = new ProtobufDecoder();
  const manifest = decoder.decodeManifest(encodePb(PbManifest, {
    version: 1,
    worldName: "Altis",
    missionName: "Laser Op",
    endFrame: 200,
    chunkSize: 100,
    captureDelayMs: 1000,
    chunkCount: 2,
    events: [
      {
        frameNum: 12,
        type: "laserState",
        message: JSON.stringify({
          id: 3,
          emitterId: 9,
          side: "WEST",
          code: 1688,
          src: [1000, 2000, 30],
          tgt: [1500, 2500, 40],
        }),
      },
      {
        frameNum: 45,
        type: "laserOff",
        message: JSON.stringify({ id: 3 }),
      },
      { frameNum: 13, type: "laserState", message: "{bad" },
      { frameNum: 14, type: "laserOff", message: "{bad" },
      { frameNum: 20, type: "connected", message: "JTAC" },
    ],
  }));

  expect(manifest.lasers).toHaveLength(1);
  expect(manifest.lasers![0]).toMatchObject({
    id: 3,
    emitterId: 9,
    side: "WEST",
    code: 1688,
    startFrame: 12,
    endFrame: 45,
  });
  expect(manifest.events).toEqual([{ frameNum: 20, type: "connected", unitName: "JTAC" }]);
});
