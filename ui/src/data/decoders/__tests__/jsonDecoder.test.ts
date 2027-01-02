import { describe, expect, it } from "vitest";
import { JsonDecoder } from "../jsonDecoder";

/** Convert a JSON object to an ArrayBuffer. */
function toBuffer(obj: unknown): ArrayBuffer {
  const text = JSON.stringify(obj);
  return new TextEncoder().encode(text).buffer;
}

describe("JsonDecoder.decodeManifest", () => {
  const decoder = new JsonDecoder();

  it("preserves a recorded player UID on the unit definition", () => {
    const manifest = decoder.decodeManifest(toBuffer({
      entities: ["synthetic-player-uid", "", 123].map((playerUid, id) => ({
        id, type: "unit", name: "Synthetic player", side: "WEST", isPlayer: 1, playerUid,
      })),
    }));

    expect(manifest.entities.map((unit) => unit.playerUid)).toEqual(["synthetic-player-uid", undefined, undefined]);
  });

  it("decodes additive player snapshot events", () => {
    const manifest = decoder.decodeManifest(toBuffer({
      worldName: "Altis",
      missionName: "Snapshots",
      endFrame: 100,
      captureDelay: 1,
      events: [[10, "inventorySnapshot", { unitId: 7, weightKg: 31.5, weapons: [] }]],
    }));

    expect(manifest.events).toEqual([{
      frameNum: 10,
      type: "inventorySnapshot",
      payload: { unitId: 7, weightKg: 31.5, weapons: [] },
    }]);
  });

  it("decodes chat with and without its sender and channel", () => {
    const manifest = decoder.decodeManifest(toBuffer({
      worldName: "Altis",
      missionName: "Chat",
      endFrame: 100,
      captureDelay: 1,
      events: [
        [1, "chat", "contact north", "Nosey", "Side"],
        [2, "chat", "legacy copy"],
        [3, "chat", "odd sender", 7, null],
        [4, "chat", { not: "a message" }],
      ],
    }));

    expect(manifest.events).toEqual([
      { frameNum: 1, type: "chat", message: "contact north", fromName: "Nosey", channel: "Side" },
      { frameNum: 2, type: "chat", message: "legacy copy", fromName: "", channel: "" },
      { frameNum: 3, type: "chat", message: "odd sender", fromName: "", channel: "" },
    ]);
  });

  it("decodes additive server FPS events and rejects malformed samples", () => {
    const manifest = decoder.decodeManifest(toBuffer({
      worldName: "Altis",
      missionName: "FPS",
      endFrame: 180,
      captureDelay: 1,
      events: [
        [0, "serverFps", { fps: 47.25 }],
        [60, "serverFps", { fps: "bad" }],
      ],
    }));

    expect(manifest.events).toEqual([{ frameNum: 0, type: "serverFps", fps: 47.25 }]);
  });

  it("decodes additive weather events and rejects samples without overcast", () => {
    const manifest = decoder.decodeManifest(toBuffer({
      worldName: "Altis",
      missionName: "Weather",
      endFrame: 180,
      captureDelay: 1,
      events: [
        [0, "weather", {
          overcast: 0.42,
          rain: 0.1,
          fog: 0.2,
          windSpeed: 3.4,
          windDir: 247,
          humidity: 0.68,
          moonPhase: 0.81,
          temperature: 16.3,
          ace: true,
        }],
        [60, "weather", { rain: 0.5 }],
        [120, "weather", { overcast: "bad" }],
      ],
    }));

    expect(manifest.events).toEqual([{
      frameNum: 0,
      type: "weather",
      payload: {
        overcast: 0.42,
        rain: 0.1,
        fog: 0.2,
        windSpeed: 3.4,
        windDir: 247,
        humidity: 0.68,
        moonPhase: 0.81,
        temperature: 16.3,
        ace: true,
      },
    }]);
  });

  it("decodes additive Zeus events and skips malformed payloads", () => {
    const manifest = decoder.decodeManifest(toBuffer({
      worldName: "Altis",
      missionName: "Zeus",
      endFrame: 100,
      captureDelay: 1,
      events: [
        [2, "zeusEntity", { curatorId: 90, name: "Danny", playerUid: "7656", bodyUnitId: -1 }],
        [4, "zeusCamera", { curatorId: 90, x: 1, y: 2, dir: 90, fov: 0.75 }],
        [8, "zeusRemoteControl", { curatorId: 90, unitId: 7, active: true }],
        [9, "zeusCamera", { x: 1, y: 2 }],
        [12, "zeusPing", { curatorId: 90, unitId: 7, name: "Danny", side: "WEST", x: 3411, y: 9002 }],
        [13, "zeusPing", { unitId: 7, x: 1, y: 2 }],
        [16, "zeusModule", { curatorId: 90, curatorName: "Danny", className: "zen_modules_moduleHeal", displayName: "Heal", category: "ACE", source: "zen", x: 3411, y: 9002, attachedUnitId: 7, attachedName: "Allen" }],
        [17, "zeusModule", { curatorId: 90, displayName: "Heal" }],
      ],
    }));

    expect(manifest.events).toEqual([
      { frameNum: 2, type: "zeusEntity", payload: { curatorId: 90, name: "Danny", playerUid: "7656", bodyUnitId: -1 } },
      { frameNum: 4, type: "zeusCamera", payload: { curatorId: 90, x: 1, y: 2, dir: 90, fov: 0.75 } },
      { frameNum: 8, type: "zeusRemoteControl", payload: { curatorId: 90, unitId: 7, active: true } },
      { frameNum: 12, type: "zeusPing", payload: { curatorId: 90, unitId: 7, name: "Danny", side: "WEST", x: 3411, y: 9002 } },
      { frameNum: 16, type: "zeusModule", payload: { curatorId: 90, curatorName: "Danny", className: "zen_modules_moduleHeal", displayName: "Heal", category: "ACE", source: "zen", x: 3411, y: 9002, attachedUnitId: 7, attachedName: "Allen" } },
    ]);
  });

  it("decodes support events and skips malformed payloads", () => {
    const manifest = decoder.decodeManifest(toBuffer({
      worldName: "Altis",
      missionName: "Support",
      endFrame: 600,
      captureDelay: 1,
      events: [
        [10, "explosion", { x: 3411, y: 9002, ammo: "Sh_155mm_AMOS", name: "155mm HE", radius: 28, power: 180, firerId: 17, vehicleId: 4, side: "WEST", source: "projectile" }],
        // A blast with no radius cannot be drawn and says nothing a hit event does not.
        [11, "explosion", { x: 1, y: 2, ammo: "B_556x45_Ball", name: "5.56", radius: 0 }],
        [20, "serviceEvent", { kind: "refuel", vehicleId: 9, vehicleName: "Hunter", unitId: 3, unitName: "Danny", side: "WEST", x: 1, y: 2, from: 0.12, to: 0.98 }],
        [21, "serviceEvent", { kind: "refuel", vehicleId: 9 }],
        [30, "staticWeapon", { action: "assembled", unitId: 3, unitName: "Danny", side: "WEST", vehicleId: 88, class: "B_HMG_01_high_F", name: "M2 (High)", x: 1, y: 2 }],
        [31, "staticWeapon", { action: "assembled" }],
        [40, "radioTransmission", { unitId: 3, radio: "AN/PRC-152", type: "SW", action: "Start", channel: 1, additional: false, frequency: 69.9, code: "" }],
        // A transmission with no frequency names no net, so it cannot be placed.
        [41, "radioTransmission", { unitId: 3, radio: "AN/PRC-152", type: "SW", action: "Start" }],
      ],
    }));

    expect(manifest.events).toEqual([
      { frameNum: 10, type: "explosion", payload: { x: 3411, y: 9002, ammo: "Sh_155mm_AMOS", name: "155mm HE", radius: 28, power: 180, firerId: 17, vehicleId: 4, side: "WEST", source: "projectile" } },
      { frameNum: 20, type: "serviceEvent", payload: { kind: "refuel", vehicleId: 9, vehicleName: "Hunter", unitId: 3, unitName: "Danny", side: "WEST", x: 1, y: 2, from: 0.12, to: 0.98 } },
      { frameNum: 30, type: "staticWeapon", payload: { action: "assembled", unitId: 3, unitName: "Danny", side: "WEST", vehicleId: 88, class: "B_HMG_01_high_F", name: "M2 (High)", x: 1, y: 2 } },
      { frameNum: 40, type: "radioTransmission", payload: { unitId: 3, radio: "AN/PRC-152", type: "SW", action: "Start", channel: 1, additional: false, frequency: 69.9, code: "" } },
    ]);
  });

  // The recorder writes the blast radius to one decimal rather than rounding to
  // a whole metre, because rounding turned any sub-metre blast into radius 0 and
  // the guard below then discarded the event. Recordings written before that
  // carry plain integers, so both have to read back.
  it("keeps both a legacy integer radius and a fractional one", () => {
    const manifest = decoder.decodeManifest(toBuffer({
      worldName: "Altis",
      missionName: "Radius",
      endFrame: 600,
      captureDelay: 1,
      events: [
        [10, "explosion", { x: 1, y: 2, ammo: "Sh_155mm_AMOS", name: "155mm", radius: 28 }],
        [11, "explosion", { x: 1, y: 2, ammo: "HandGrenade", name: "Grenade", radius: 5.4 }],
        [12, "explosion", { x: 1, y: 2, ammo: "Tiny", name: "Tiny", radius: 0.4 }],
      ],
    }));

    expect(manifest.events.map((e) => (e as { payload: { radius: number } }).payload.radius))
      .toEqual([28, 5.4, 0.4]);
  });

  it("still drops a blast with no drawable radius", () => {
    const manifest = decoder.decodeManifest(toBuffer({
      worldName: "Altis",
      missionName: "Radius",
      endFrame: 600,
      captureDelay: 1,
      events: [
        [10, "explosion", { x: 1, y: 2, radius: 0 }],
        [11, "explosion", { x: 1, y: 2, radius: -3 }],
        [12, "explosion", { x: 1, y: 2 }],
      ],
    }));

    expect(manifest.events).toEqual([]);
  });

  it("skips empty dense-array entity holes", () => {
    const manifest = decoder.decodeManifest(toBuffer({
      worldName: "Altis",
      missionName: "Zeus",
      endFrame: 100,
      captureDelay: 1,
      entities: [
        { id: 0, name: "", side: "", isPlayer: 0, type: "", startFrameNum: 0, positions: null },
        {
          id: 1,
          type: "unit",
          name: "Horacek",
          side: "WEST",
          isPlayer: 0,
          startFrameNum: 0,
          positions: [[[100, 200], 0, 1, 0, "Horacek", 0]],
        },
      ],
    }));

    expect(manifest.entities).toHaveLength(1);
    expect(manifest.entities[0].id).toBe(1);
    expect(manifest.entities[0].name).toBe("Horacek");
  });

  it("passes diff-encoded snapshots through untouched", () => {
    const diff = { unitId: 7, diffOf: 10, set: { ace: { heartRate: 133 } }, unset: ["kat.spo2"] };
    const manifest = decoder.decodeManifest(toBuffer({
      worldName: "Altis",
      missionName: "Snapshots",
      endFrame: 100,
      captureDelay: 1,
      events: [[40, "medicalSnapshot", diff]],
    }));

    expect(manifest.events).toEqual([{ frameNum: 40, type: "medicalSnapshot", payload: diff }]);
  });

  it("skips snapshots that carry no unit id to index them by", () => {
    const manifest = decoder.decodeManifest(toBuffer({
      worldName: "Altis",
      missionName: "Snapshots",
      endFrame: 100,
      captureDelay: 1,
      events: [
        [10, "radioSnapshot", { radios: [] }],
        [20, "radioSnapshot", "not an object"],
      ],
    }));

    expect(manifest.events).toEqual([]);
  });

  it("stamps tfarSettings onto the manifest and keeps them out of the event feed", () => {
    const manifest = decoder.decodeManifest(toBuffer({
      worldName: "Altis",
      missionName: "Snapshots",
      endFrame: 100,
      captureDelay: 1,
      events: [
        [1, "tfarSettings", { terrainInterceptionCoefficient: 12, globalRadioRangeCoef: 0.5, tfarLoaded: true, source: "cba" }],
        [10, "radioSnapshot", { unitId: 7, radios: [] }],
      ],
    }));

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
    const manifest = decoder.decodeManifest(toBuffer({
      worldName: "Altis",
      missionName: "Snapshots",
      endFrame: 100,
      captureDelay: 1,
      events: [
        [1, "tfarSettings", { terrainInterceptionCoefficient: 12, globalRadioRangeCoef: 0.5, tfarLoaded: true, source: "cba" }],
        [1, "acreSettings", { terrainLoss: 0.4, signalModel: 1, acreLoaded: true, source: "cba" }],
        [10, "radioSnapshot", { unitId: 7, radios: [] }],
      ],
    }));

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

  it("decodes a minimal operation", () => {
    const data = {
      worldName: "Altis",
      missionName: "Test Op",
      endFrame: 500,
      captureDelay: 1,
    };

    const manifest = decoder.decodeManifest(toBuffer(data));

    expect(manifest.version).toBe(0);
    expect(manifest.worldName).toBe("Altis");
    expect(manifest.missionName).toBe("Test Op");
    expect(manifest.endFrame).toBe(500);
    expect(manifest.captureDelayMs).toBe(1000);
    expect(manifest.chunkSize).toBe(500);
    expect(manifest.chunkCount).toBe(1);
    expect(manifest.entities).toEqual([]);
    expect(manifest.events).toEqual([]);
    expect(manifest.markers).toEqual([]);
    expect(manifest.times).toEqual([]);
  });

  it("decodes unit entities", () => {
    const data = {
      worldName: "Altis",
      missionName: "Op",
      endFrame: 100,
      captureDelay: 1,
      entities: [
        {
          id: 1,
          type: "unit",
          name: "Player1",
          side: "WEST",
          group: "Alpha 1",
          isPlayer: 1,
          startFrameNum: 0,
          role: "Rifleman",
          positions: [
            [[100, 200], 90, 1, 0, "Player1", 1],
            [[105, 205], 95, 1, 0, "Player1", 1],
          ],
        },
      ],
    };

    const manifest = decoder.decodeManifest(toBuffer(data));
    expect(manifest.entities).toHaveLength(1);

    const entity = manifest.entities[0];
    expect(entity.id).toBe(1);
    expect(entity.type).toBe("man");
    expect(entity.name).toBe("Player1");
    expect(entity.side).toBe("WEST");
    expect(entity.groupName).toBe("Alpha 1");
    expect(entity.isPlayer).toBe(true);
    expect(entity.startFrame).toBe(0);
    expect(entity.endFrame).toBe(1); // startFrame + positions.length - 1
    expect(entity.role).toBe("Rifleman");
  });

  it("leaves a disconnected unit's empty rows absent and keeps the frame index", () => {
    const manifest = decoder.decodeManifest(toBuffer({
      worldName: "Altis",
      missionName: "Reconnect",
      endFrame: 5,
      captureDelay: 1,
      entities: [{
        id: 1,
        type: "unit",
        name: "Reconnector",
        side: "WEST",
        isPlayer: 1,
        startFrameNum: 2,
        positions: [
          [[10, 20], 0, 1, 0, "Reconnector", 1],
          [],
          [],
          [[50, 60], 0, 1, 0, "Reconnector", 1],
        ],
      }],
    }));

    const entity = manifest.entities[0];
    expect(entity.endFrame).toBe(5);
    expect(entity.positions).toHaveLength(4);
    expect(entity.positions?.[0]?.position).toEqual([10, 20]);
    expect(entity.positions?.[1]).toBeUndefined();
    expect(entity.positions?.[2]).toBeUndefined();
    expect(entity.positions?.[3]?.position).toEqual([50, 60]);
  });

  it("treats [null, null] coordinates as missing without creating replay movement and keeps real origin [0, 0]", async () => {
    const { PlaybackEngine } = await import("../../../playback/engine");
    const { MockRenderer } = await import("../../../renderers/mockRenderer");
    const { buildMovementStats } = await import("../../../pages/recording-playback/movement");

    const manifest = decoder.decodeManifest(toBuffer({
      worldName: "Altis",
      missionName: "Missing Coords JSON",
      endFrame: 2,
      captureDelay: 1,
      entities: [
        {
          id: 1, type: "unit", name: "Stationary", side: "WEST", isPlayer: 1, startFrameNum: 0,
          positions: [
            [[100, 200], 0, 1, 0, "Stationary", 1],
            [[null, null], 0, 1, 0, "Stationary", 1],
            [[100, 200], 0, 1, 0, "Stationary", 1],
          ],
        },
        {
          id: 2, type: "unit", name: "OriginWalker", side: "WEST", isPlayer: 1, startFrameNum: 0,
          positions: [
            [[0, 0], 0, 1, 0, "OriginWalker", 1],
            [[10, 0], 0, 1, 0, "OriginWalker", 0],
            [[10, 0], 0, 1],
          ],
        },
      ],
    }));

    const engine = new PlaybackEngine(new MockRenderer());
    try {
      engine.loadRecording(manifest);
      expect(engine.getStateAt(1, 0)?.position).toEqual([100, 200]);
      expect(engine.getStateAt(1, 1)).toBeNull();
      expect(engine.getStateAt(1, 2)?.position).toEqual([100, 200]);
      expect(engine.getStateAt(2, 0)?.position).toEqual([0, 0]);
      expect(engine.getStateAt(2, 0)?.isPlayer).toBe(true);
      expect(engine.getStateAt(2, 1)?.isPlayer).toBe(false);
      expect(engine.getStateAt(2, 2)?.isPlayer).toBeUndefined();

      const movement = await buildMovementStats(engine, { step: 1 });
      expect(movement).toHaveLength(1);
      expect(movement[0].unitId).toBe(2);
      expect(Math.round(movement[0].total)).toBe(10);
    } finally {
      engine.dispose();
    }
  });

  it("preserves Z coordinate in unit positions", () => {
    const data = {
      worldName: "Altis",
      missionName: "Op",
      endFrame: 10,
      captureDelay: 1,
      entities: [
        {
          id: 1,
          type: "unit",
          name: "Pilot",
          side: "WEST",
          startFrameNum: 0,
          positions: [
            [[100, 200, 50.5], 0, 1, 0, "Pilot", 1],   // Z = 50.5
            [[100, 200, 0], 0, 1, 0, "Pilot", 1],       // Z = 0
            [[100, 200], 0, 1, 0, "Pilot", 1],           // no Z
          ],
        },
      ],
    };

    const manifest = decoder.decodeManifest(toBuffer(data));
    const positions = manifest.entities[0].positions!;

    expect(positions[0].position).toEqual([100, 200, 50.5]);
    expect(positions[1].position).toEqual([100, 200, 0]);
    expect(positions[2].position).toEqual([100, 200]);
  });

  it("preserves Z coordinate in vehicle positions", () => {
    const data = {
      worldName: "Altis",
      missionName: "Op",
      endFrame: 10,
      captureDelay: 1,
      entities: [
        {
          id: 5,
          type: "vehicle",
          name: "Ghost Hawk",
          side: "WEST",
          startFrameNum: 0,
          class: "heli",
          positions: [
            [[1000, 2000, 150], 45, 1, [10, 11]],  // Z = 150
            [[1010, 2010], 50, 1, [10]],             // no Z
          ],
        },
      ],
    };

    const manifest = decoder.decodeManifest(toBuffer(data));
    const positions = manifest.entities[0].positions!;

    expect(positions[0].position).toEqual([1000, 2000, 150]);
    expect(positions[1].position).toEqual([1010, 2010]);
  });

  it("detects isInVehicle from vehicle entity ID (not just boolean 1)", () => {
    // In legacy JSON, field[3] for units is 0 (not in vehicle)
    // or a vehicle entity ID (e.g. 17) when riding in that vehicle
    const data = {
      worldName: "Altis",
      missionName: "Op",
      endFrame: 10,
      captureDelay: 1,
      entities: [
        {
          id: 1,
          type: "unit",
          name: "Pilot",
          side: "WEST",
          startFrameNum: 0,
          positions: [
            [[100, 200], 0, 1, 17, "Pilot", 1],   // in vehicle 17
            [[100, 200], 0, 1, 0, "Pilot", 1],     // on foot
            [[100, 200], 0, 1, 1, "Pilot", 1],     // in vehicle 1
          ],
        },
      ],
    };

    const manifest = decoder.decodeManifest(toBuffer(data));
    const positions = manifest.entities[0].positions!;

    expect(positions[0].isInVehicle).toBe(true);
    expect(positions[0].vehicleId).toBe(17);

    expect(positions[1].isInVehicle).toBe(false);
    expect(positions[1].vehicleId).toBeUndefined();

    expect(positions[2].isInVehicle).toBe(true);
    expect(positions[2].vehicleId).toBe(1);
  });

  it("decodes vehicle entities as unknown type", () => {
    const data = {
      worldName: "Altis",
      missionName: "Op",
      endFrame: 50,
      captureDelay: 1,
      entities: [
        {
          id: 10,
          type: "vehicle",
          name: "Humvee",
          side: "WEST",
          group: "Alpha",
          isPlayer: 0,
          startFrameNum: 5,
          class: "B_MRAP_01_F",
          positions: [
            [[300, 400], 180, 1, []],
          ],
        },
      ],
    };

    const manifest = decoder.decodeManifest(toBuffer(data));
    const entity = manifest.entities[0];
    expect(entity.type).toBe("unknown");
    expect(entity.isPlayer).toBe(false);
    expect(entity.startFrame).toBe(5);
    expect(entity.endFrame).toBe(5);
  });

  it("maps vehicle type to correct entity type", () => {
    const types = [
      ["heli", "heli"],
      ["tank", "tank"],
      ["car", "car"],
      ["apc", "apc"],
      ["truck", "truck"],
      ["sea", "ship"],
      ["plane", "plane"],
      ["parachute", "parachute"],
      ["static-weapon", "staticWeapon"],
      ["static-mortar", "staticMortar"],
    ] as const;

    for (const [rawType, expectedType] of types) {
      const data = {
        worldName: "Altis",
        missionName: "Op",
        endFrame: 10,
        captureDelay: 1,
        entities: [
          {
            id: 1,
            type: rawType,
            name: "Veh",
            side: "WEST",
            startFrameNum: 0,
            positions: [[[0, 0], 0, 1, []]],
          },
        ],
      };
      const manifest = decoder.decodeManifest(toBuffer(data));
      expect(manifest.entities[0].type).toBe(expectedType);
    }
  });

  it("decodes vehicle positions with crew IDs", () => {
    const data = {
      worldName: "Altis",
      missionName: "Op",
      endFrame: 10,
      captureDelay: 1,
      entities: [
        {
          id: 5,
          type: "vehicle",
          name: "UH-80 Ghost Hawk",
          side: "WEST",
          startFrameNum: 0,
          class: "heli",
          positions: [
            [[1000, 2000], 45, 1, [10, 11, 12]],
            [[1010, 2010], 50, 1, [10, 11]],
            [[1020, 2020], 55, 1, []],
          ],
        },
      ],
    };

    const manifest = decoder.decodeManifest(toBuffer(data));
    const entity = manifest.entities[0];
    expect(entity.type).toBe("heli");
    expect(entity.positions).toHaveLength(3);
    expect(entity.positions![0].crewIds).toEqual([10, 11, 12]);
    expect(entity.positions![1].crewIds).toEqual([10, 11]);
    expect(entity.positions![2].crewIds).toEqual([]);
  });

  it("expands RLE vehicle positions into dense per-frame array", () => {
    // Vehicle positions with [startFrame, endFrame] at index 4 are RLE-encoded:
    // the same position applies for all frames in the range.
    const data = {
      worldName: "Altis",
      missionName: "Op",
      endFrame: 10,
      captureDelay: 1,
      entities: [
        {
          id: 20,
          type: "vehicle",
          name: "LAAT",
          side: "WEST",
          startFrameNum: 0,
          class: "heli",
          positions: [
            // RLE entry: frames 0-4 (5 frames), stationary
            [[100, 200], 0, 1, [1, 2], [0, 4]],
            // RLE entry: frames 5-7 (3 frames), moved
            [[150, 250], 45, 1, [1], [5, 7]],
            // RLE entry: frames 8-9 (2 frames), moved again
            [[200, 300], 90, 0, [], [8, 9]],
          ],
        },
      ],
    };

    const manifest = decoder.decodeManifest(toBuffer(data));
    const entity = manifest.entities[0];

    // 3 RLE entries expand to 5 + 3 + 2 = 10 per-frame positions
    expect(entity.positions).toHaveLength(10);
    expect(entity.endFrame).toBe(9); // 0 + 10 - 1

    // Frames 0-4: stationary at [100, 200]
    for (let i = 0; i < 5; i++) {
      expect(entity.positions![i].position).toEqual([100, 200]);
      expect(entity.positions![i].direction).toBe(0);
      expect(entity.positions![i].alive).toBe(1);
      expect(entity.positions![i].crewIds).toEqual([1, 2]);
    }

    // Frames 5-7: moved to [150, 250]
    for (let i = 5; i < 8; i++) {
      expect(entity.positions![i].position).toEqual([150, 250]);
      expect(entity.positions![i].direction).toBe(45);
      expect(entity.positions![i].crewIds).toEqual([1]);
    }

    // Frames 8-9: moved to [200, 300], destroyed
    for (let i = 8; i < 10; i++) {
      expect(entity.positions![i].position).toEqual([200, 300]);
      expect(entity.positions![i].alive).toBe(0);
      expect(entity.positions![i].crewIds).toEqual([]);
    }
  });

  it("handles mixed dense and RLE vehicle positions", () => {
    const data = {
      worldName: "Altis",
      missionName: "Op",
      endFrame: 5,
      captureDelay: 1,
      entities: [
        {
          id: 30,
          type: "vehicle",
          name: "Offroad",
          side: "CIV",
          startFrameNum: 0,
          class: "car",
          positions: [
            // Dense entry (no frame range)
            [[100, 200], 0, 1, []],
            // RLE entry: frames 1-3
            [[110, 210], 10, 1, [], [1, 3]],
            // Dense entry (no frame range)
            [[120, 220], 20, 1, []],
          ],
        },
      ],
    };

    const manifest = decoder.decodeManifest(toBuffer(data));
    const entity = manifest.entities[0];

    // 1 dense + 3 RLE + 1 dense = 5
    expect(entity.positions).toHaveLength(5);
    expect(entity.endFrame).toBe(4);
    expect(entity.positions![0].position).toEqual([100, 200]);
    expect(entity.positions![1].position).toEqual([110, 210]);
    expect(entity.positions![2].position).toEqual([110, 210]);
    expect(entity.positions![3].position).toEqual([110, 210]);
    expect(entity.positions![4].position).toEqual([120, 220]);
  });

  it("uses raw.class for vehicle entity type mapping", () => {
    // In legacy JSON, raw.type is always "vehicle" for non-units,
    // while raw.class carries the simplified vehicle class (e.g. "heli", "car")
    const data = {
      worldName: "Altis",
      missionName: "Op",
      endFrame: 10,
      captureDelay: 1,
      entities: [
        {
          id: 1,
          type: "vehicle",
          name: "Orca",
          side: "EAST",
          startFrameNum: 0,
          class: "heli",
          positions: [[[0, 0], 0, 1, []]],
        },
        {
          id: 2,
          type: "vehicle",
          name: "Offroad",
          side: "CIV",
          startFrameNum: 0,
          class: "car",
          positions: [[[0, 0], 0, 1, []]],
        },
      ],
    };

    const manifest = decoder.decodeManifest(toBuffer(data));
    expect(manifest.entities[0].type).toBe("heli");
    expect(manifest.entities[1].type).toBe("car");
  });

  it("decodes entity with framesFired", () => {
    const data = {
      worldName: "Altis",
      missionName: "Op",
      endFrame: 100,
      captureDelay: 1,
      entities: [
        {
          id: 1,
          type: "unit",
          name: "Shooter",
          side: "EAST",
          group: "Bravo",
          isPlayer: 1,
          startFrameNum: 0,
          positions: [[[100, 200], 90, 1, 0, "Shooter", 1]],
          framesFired: [
            [50, [100.5, 200.5]],
            [75, [110.0, 210.0, 5.0]],
          ],
        },
      ],
    };

    const manifest = decoder.decodeManifest(toBuffer(data));
    const entity = manifest.entities[0];
    expect(entity.framesFired).toHaveLength(2);
    expect(entity.framesFired![0][0]).toBe(50);
    expect(entity.framesFired![0][1]).toEqual([100.5, 200.5]);
    expect(entity.framesFired![1][0]).toBe(75);
    expect(entity.framesFired![1][1]).toEqual([110.0, 210.0, 5.0]);
  });

  it("decodes hit/killed events", () => {
    const data = {
      worldName: "Altis",
      missionName: "Op",
      endFrame: 100,
      captureDelay: 1,
      events: [
        [100, "killed", 2, [1, "AK-47"], 150],
        [50, "hit", 3, [1, "M4A1"], 75.5],
      ],
    };

    const manifest = decoder.decodeManifest(toBuffer(data));
    expect(manifest.events).toHaveLength(2);

    const evt0 = manifest.events[0];
    expect(evt0.frameNum).toBe(100);
    expect(evt0.type).toBe("killed");
    if (evt0.type === "killed") {
      expect(evt0.victimId).toBe(2);
      expect(evt0.causedById).toBe(1);
      expect(evt0.weapon).toBe("AK-47");
      expect(evt0.distance).toBe(150);
    }

    const evt1 = manifest.events[1];
    expect(evt1.type).toBe("hit");
    if (evt1.type === "hit") {
      expect(evt1.victimId).toBe(3);
      expect(evt1.distance).toBe(75.5);
    }
  });

  it("decodes connected/disconnected events", () => {
    const data = {
      worldName: "Altis",
      missionName: "Op",
      endFrame: 100,
      captureDelay: 1,
      events: [
        [10, "connected", "PlayerA"],
        [200, "disconnected", "PlayerB"],
      ],
    };

    const manifest = decoder.decodeManifest(toBuffer(data));
    expect(manifest.events).toHaveLength(2);

    const evt0 = manifest.events[0];
    expect(evt0.type).toBe("connected");
    if (evt0.type === "connected") {
      expect(evt0.unitName).toBe("PlayerA");
    }

    const evt1 = manifest.events[1];
    expect(evt1.type).toBe("disconnected");
    if (evt1.type === "disconnected") {
      expect(evt1.unitName).toBe("PlayerB");
    }
  });

  it("decodes counter events", () => {
    const data = {
      worldName: "Altis",
      missionName: "Op",
      endFrame: 100,
      captureDelay: 1,
      events: [
        [30, "counterInit", [10, 20, 30]],
        [50, "respawnTickets", [5, 3]],
      ],
    };

    const manifest = decoder.decodeManifest(toBuffer(data));
    expect(manifest.events).toHaveLength(2);

    const evt0 = manifest.events[0];
    expect(evt0.type).toBe("counterInit");
    if (evt0.type === "counterInit") {
      expect(evt0.data).toEqual([10, 20, 30]);
    }

    const evt1 = manifest.events[1];
    expect(evt1.type).toBe("respawnTickets");
    if (evt1.type === "respawnTickets") {
      expect(evt1.data).toEqual([5, 3]);
    }
  });

  it("decodes endMission event", () => {
    const data = {
      worldName: "Altis",
      missionName: "Op",
      endFrame: 100,
      captureDelay: 1,
      events: [
        [99, "endMission", ["WEST", "Mission Complete"]],
      ],
    };

    const manifest = decoder.decodeManifest(toBuffer(data));
    expect(manifest.events).toHaveLength(1);
    const event = manifest.events[0];
    expect(event.type).toBe("endMission");
    if (event.type === "endMission") {
      expect(event.side).toBe("WEST");
      expect(event.message).toBe("Mission Complete");
    }
  });

  it("decodes endMission with missing data gracefully", () => {
    const data = {
      worldName: "Altis",
      missionName: "Op",
      endFrame: 100,
      captureDelay: 1,
      events: [
        [99, "endMission"],
      ],
    };

    const manifest = decoder.decodeManifest(toBuffer(data));
    expect(manifest.events).toHaveLength(1);
    const event = manifest.events[0];
    if (event.type === "endMission") {
      expect(event.side).toBe("");
      expect(event.message).toBe("");
    }
  });

  it("decodes generalEvent", () => {
    const data = {
      worldName: "Altis",
      missionName: "Op",
      endFrame: 100,
      captureDelay: 1,
      events: [
        [50, "generalEvent", "Wave 3 started"],
      ],
    };

    const manifest = decoder.decodeManifest(toBuffer(data));
    expect(manifest.events).toHaveLength(1);
    const event = manifest.events[0];
    expect(event.type).toBe("generalEvent");
    if (event.type === "generalEvent") {
      expect(event.message).toBe("Wave 3 started");
    }
  });

  it("decodes capturedFlag event", () => {
    const data = {
      worldName: "Altis",
      missionName: "Op",
      endFrame: 100,
      captureDelay: 1,
      events: [
        [40, "capturedFlag", ["PlayerA", "blue"]],
      ],
    };

    const manifest = decoder.decodeManifest(toBuffer(data));
    expect(manifest.events).toHaveLength(1);
    const event = manifest.events[0];
    expect(event.type).toBe("capturedFlag");
    if (event.type === "capturedFlag") {
      expect(event.unitName).toBe("PlayerA");
      expect(event.objectType).toBe("flag");
      expect(event.position).toBeUndefined();
    }
  });

  it("decodes capturedFlag event with position", () => {
    const data = {
      worldName: "Altis",
      missionName: "Op",
      endFrame: 100,
      captureDelay: 1,
      events: [
        [40, "capturedFlag", ["PlayerA", "blue", [3000, 4000, 0], [3010, 4010, 0]]],
      ],
    };

    const manifest = decoder.decodeManifest(toBuffer(data));
    const event = manifest.events[0];
    expect(event.type).toBe("capturedFlag");
    if (event.type === "capturedFlag") {
      expect(event.unitName).toBe("PlayerA");
      expect(event.position).toEqual([3000, 4000]);
    }
  });

  it("decodes captured event", () => {
    const data = {
      worldName: "Altis",
      missionName: "Op",
      endFrame: 100,
      captureDelay: 1,
      events: [
        // Extension format: [objectType, unitName, side, color, [posX, posY, posZ]]
        [35, "captured", ["flag", "PlayerB", "WEST", "#FF0000", [100, 200, 0]]],
      ],
    };

    const manifest = decoder.decodeManifest(toBuffer(data));
    expect(manifest.events).toHaveLength(1);
    const event = manifest.events[0];
    expect(event.type).toBe("captured");
    if (event.type === "captured") {
      expect(event.unitName).toBe("PlayerB");
      expect(event.objectType).toBe("flag");
      expect(event.side).toBe("WEST");
      expect(event.position).toEqual([100, 200]);
    }
  });

  it("decodes terminalHackStarted and terminalHackCanceled events", () => {
    const data = {
      worldName: "Altis",
      missionName: "Op",
      endFrame: 100,
      captureDelay: 1,
      events: [
        [60, "terminalHackStarted", ["Hacker1", "blue", "red", "terminal1"]],
        [70, "terminalHackCanceled", ["Hacker2", "red", "blue", "terminal2"]],
      ],
    };

    const manifest = decoder.decodeManifest(toBuffer(data));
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

  it("filters out unknown event types", () => {
    const data = {
      worldName: "Altis",
      missionName: "Op",
      endFrame: 100,
      captureDelay: 1,
      events: [
        [10, "someUnknownEvent", "data"],
        [20, "killed", 2, [1, "M4"], 100],
      ],
    };

    const manifest = decoder.decodeManifest(toBuffer(data));
    // Unknown event filtered out, only killed remains
    expect(manifest.events).toHaveLength(1);
    expect(manifest.events[0].type).toBe("killed");
  });

  it("filters out invalid event arrays (too short)", () => {
    const data = {
      worldName: "Altis",
      missionName: "Op",
      endFrame: 100,
      captureDelay: 1,
      events: [
        [10], // only 1 element, should be filtered
        [20, "killed", 2, [1, "M4"], 100],
      ],
    };

    const manifest = decoder.decodeManifest(toBuffer(data));
    expect(manifest.events).toHaveLength(1);
    expect(manifest.events[0].type).toBe("killed");
  });

  it("decodes counterSet event", () => {
    const data = {
      worldName: "Altis",
      missionName: "Op",
      endFrame: 100,
      captureDelay: 1,
      events: [
        [25, "counterSet", [42, 7]],
      ],
    };

    const manifest = decoder.decodeManifest(toBuffer(data));
    expect(manifest.events).toHaveLength(1);
    const event = manifest.events[0];
    expect(event.type).toBe("counterSet");
    if (event.type === "counterSet") {
      expect(event.data).toEqual([42, 7]);
    }
  });

  it("decodes markers", () => {
    const data = {
      worldName: "Altis",
      missionName: "Op",
      endFrame: 100,
      captureDelay: 1,
      Markers: [
        [
          "mil_dot",
          "HQ",
          10,
          500,
          -1,
          "#FF0000",
          1, // side index (1+1=2 → "GUER" in MARKER_SIDE_MAP)
          [[10, 500, 600]],
          [100, 100],
          "ICON",
          "Solid",
        ],
      ],
    };

    const manifest = decoder.decodeManifest(toBuffer(data));
    expect(manifest.markers).toHaveLength(1);

    const marker = manifest.markers[0];
    expect(marker.type).toBe("mil_dot");
    expect(marker.text).toBe("HQ");
    expect(marker.shape).toBe("ICON");
    expect(marker.color).toBe("#FF0000");
    expect(marker.player).toBe(-1);
    expect(marker.size).toEqual([100, 100]);
    expect(marker.brush).toBe("Solid");
    expect(marker.positions).toHaveLength(1);
  });

  it("decodes markers with minimal fields", () => {
    const data = {
      worldName: "Altis",
      missionName: "Op",
      endFrame: 100,
      captureDelay: 1,
      Markers: [
        [
          "mil_dot",
          "",
          0,
          100,
          -1,
          "ColorBlue",
          0, // side index (0+1=1 → "EAST")
          [[0, 100, 200]],
        ],
      ],
    };

    const manifest = decoder.decodeManifest(toBuffer(data));
    expect(manifest.markers).toHaveLength(1);

    const marker = manifest.markers[0];
    expect(marker.shape).toBe("ICON"); // default
    expect(marker.side).toBe("EAST");
    expect(marker.size).toBeUndefined();
  });

  it("decodes time samples", () => {
    const data = {
      worldName: "Altis",
      missionName: "Op",
      endFrame: 100,
      captureDelay: 1,
      times: [
        { frameNum: 0, systemTimeUTC: "2025-01-15T12:00:00Z" },
        { frameNum: 100, systemTimeUTC: "2025-01-15T12:05:00Z" },
      ],
    };

    const manifest = decoder.decodeManifest(toBuffer(data));
    expect(manifest.times).toHaveLength(2);
    expect(manifest.times[0]).toEqual({
      frameNum: 0,
      systemTimeUtc: "2025-01-15T12:00:00Z",
    });
  });

  it("decodes per-frame groupName and side from 9-element unit positions", () => {
    const data = {
      worldName: "Altis",
      missionName: "Op",
      endFrame: 10,
      captureDelay: 1,
      entities: [
        {
          id: 1,
          type: "unit",
          name: "Player1",
          side: "WEST",
          group: "Alpha 1",
          isPlayer: 1,
          startFrameNum: 0,
          positions: [
            // 9-element: [pos, dir, alive, inVehicle, name, isPlayer, role, groupID, side]
            [[100, 200], 90, 1, 0, "Player1", 1, "rifleman", "Alpha 1", "WEST"],
            // Side changes mid-mission
            [[105, 205], 95, 1, 0, "Player1", 1, "rifleman", "Bravo 1", "EAST"],
            // Old 7-element format: no group/side
            [[110, 210], 100, 1, 0, "Player1", 1],
          ],
        },
      ],
    };

    const manifest = decoder.decodeManifest(toBuffer(data));
    const positions = manifest.entities[0].positions!;

    expect(positions[0].groupName).toBe("Alpha 1");
    expect(positions[0].side).toBe("WEST");
    expect(positions[0].role).toBe("rifleman");

    expect(positions[1].groupName).toBe("Bravo 1");
    expect(positions[1].side).toBe("EAST");

    // Old format: no per-frame group/side
    expect(positions[2].groupName).toBeUndefined();
    expect(positions[2].side).toBeUndefined();
  });

  it("maps INDEPENDENT to GUER and CIVILIAN to CIV in per-frame side", () => {
    const data = {
      worldName: "Altis",
      missionName: "Op",
      endFrame: 10,
      captureDelay: 1,
      entities: [
        {
          id: 1,
          type: "unit",
          name: "P1",
          side: "GUER",
          startFrameNum: 0,
          positions: [
            [[0, 0], 0, 1, 0, "P1", 0, "", "G1", "INDEPENDENT"],
            [[0, 0], 0, 1, 0, "P1", 0, "", "G2", "CIVILIAN"],
            [[0, 0], 0, 0, 0, "P1", 0, "", "G2", "UNKNOWN"],
          ],
        },
      ],
    };

    const manifest = decoder.decodeManifest(toBuffer(data));
    const positions = manifest.entities[0].positions!;

    expect(positions[0].side).toBe("GUER");
    expect(positions[1].side).toBe("CIV");
    expect(positions[2].side).toBeUndefined();
  });

  it("maps sides correctly", () => {
    const sides = ["WEST", "EAST", "GUER", "CIV"];
    for (const side of sides) {
      const data = {
        worldName: "W",
        missionName: "M",
        endFrame: 1,
        captureDelay: 1,
        entities: [
          {
            id: 1,
            type: "unit",
            name: "T",
            side,
            group: "G",
            isPlayer: 0,
            startFrameNum: 0,
            positions: [[[0, 0], 0, 1, 0, "T", 0]],
          },
        ],
      };

      const manifest = decoder.decodeManifest(toBuffer(data));
      expect(manifest.entities[0].side).toBe(side);
    }
  });

  it("maps unknown side string to CIV", () => {
    const data = {
      worldName: "W",
      missionName: "M",
      endFrame: 1,
      captureDelay: 1,
      entities: [
        {
          id: 1,
          type: "unit",
          name: "T",
          side: "UNKNOWN_SIDE",
          startFrameNum: 0,
          positions: [[[0, 0], 0, 1, 0, "T", 0]],
        },
      ],
    };

    const manifest = decoder.decodeManifest(toBuffer(data));
    expect(manifest.entities[0].side).toBe("CIV");
  });

  it("handles missing optional fields gracefully", () => {
    const data = {
      worldName: "Altis",
      missionName: "Op",
      endFrame: 100,
      captureDelay: 1,
      // No entities, events, Markers, or times
    };

    const manifest = decoder.decodeManifest(toBuffer(data));
    expect(manifest.entities).toEqual([]);
    expect(manifest.events).toEqual([]);
    expect(manifest.markers).toEqual([]);
    expect(manifest.times).toEqual([]);
  });

  it("sets captureDelayMs to captureDelay * 1000", () => {
    const data = {
      worldName: "Altis",
      missionName: "Op",
      endFrame: 100,
      captureDelay: 0.5,
    };

    const manifest = decoder.decodeManifest(toBuffer(data));
    expect(manifest.captureDelayMs).toBe(500);
  });

  it("includes missionAuthor when present", () => {
    const data = {
      worldName: "Altis",
      missionName: "Op",
      missionAuthor: "TestAuthor",
      endFrame: 100,
      captureDelay: 1,
    };

    const manifest = decoder.decodeManifest(toBuffer(data));
    expect(manifest.missionAuthor).toBe("TestAuthor");
  });
});

describe("JsonDecoder.decodeChunk", () => {
  const decoder = new JsonDecoder();

  it("throws an error since JSON does not support chunked loading", () => {
    const buffer = new ArrayBuffer(0);
    expect(() => decoder.decodeChunk(buffer)).toThrow(
      "JSON decoder does not support chunked loading",
    );
  });
});

describe("JsonDecoder - DecoderStrategy interface", () => {
  it("has both required methods", () => {
    const decoder = new JsonDecoder();
    expect(typeof decoder.decodeManifest).toBe("function");
    expect(typeof decoder.decodeChunk).toBe("function");
  });

  it("handles VIRTUAL/LOGIC per-frame side, malformed events/markers, and decodePlayerSnapshots", () => {
    const decoder = new JsonDecoder();
    const data = {
      worldName: "Altis",
      missionName: "Edge",
      endFrame: 10,
      captureDelay: 1,
      entities: [
        {
          id: 1,
          type: "unit",
          name: "Z",
          side: "VIRTUAL",
          startFrameNum: 0,
          positions: [
            [[0, 0], 0, 1, 0, "Z", 0, "", "G", "VIRTUAL"],
            [[0, 0], 0, 1, 0, "Z", 0, "", "G", "LOGIC"],
          ],
        },
      ],
      events: [
        [1, "tfarSettings", {}],
        [1, "acreSettings", {}],
        [1, "explosion", []],
        [1, "radioTransmission", []],
        [1, "serviceEvent", []],
        [1, "zeusEntity", []],
        [1, "zeusModule", []],
        [1, "zeusModule", { curatorId: "bad" }],
        [1, "zeusModule", { curatorId: 1, displayName: 123 }],
        [1, "zeusModule", { curatorId: 1, displayName: "" }],
        [1, "zeusModule", { curatorId: 1, displayName: "M", x: 1, y: "bad" }],
      ],
      Markers: [
        ["short"],
      ],
    };
    const manifest = decoder.decodeManifest(toBuffer(data));
    expect(manifest.entities[0].positions![0].side).toBe("VIRTUAL");
    expect(manifest.entities[0].positions![1].side).toBe("VIRTUAL");
    expect(manifest.events).toHaveLength(0);
    expect(manifest.markers).toHaveLength(0);
    expect(decoder.decodePlayerSnapshots(new ArrayBuffer(0))).toEqual([]);
  });
});

it("defaults omitted fields in older JSON recordings and skips malformed settings", () => {
  const decoder = new JsonDecoder();
  const manifest = decoder.decodeManifest(toBuffer({
    entities: [
      { id: 1, type: "unit", name: "Unit", positions: [[[1, 2]], [[3, 4], 0, 1, 0, ""]] },
      { id: 2, type: "vehicle", name: "Car", positions: [[[5, 6]]] },
      { id: 3, type: "unit", name: "No frames", positions: [] },
    ],
    events: [
      [1, "hit"], [2, "connected"], [3, "counterSet", null], [4, "generalEvent"],
      [5, "capturedFlag"], [6, "captured"], [7, "terminalHackStarted"],
      [8, "tfarSettings", null], [9, "acreSettings", null],
    ],
    Markers: [["dot", "", 0, 1, 0, "ColorRed", 999, [], [9], null]],
  }));
  expect(manifest).toMatchObject({ worldName: "", missionName: "", endFrame: 0, chunkSize: 0, captureDelayMs: 1000 });
  expect(manifest.entities[0]).toMatchObject({ startFrame: 0, endFrame: 1, positions: [
    { direction: 0, alive: 1, isInVehicle: false, name: undefined },
    { direction: 0, alive: 1, isInVehicle: false, name: undefined },
  ] });
  expect(manifest.entities[1].positions?.[0]).toMatchObject({ direction: 0, alive: 1, crewIds: undefined });
  expect(manifest.entities[2].positions).toBeUndefined();
  expect(manifest.events).toEqual([
    { frameNum: 1, type: "hit", victimId: 0, causedById: 0, distance: 0, weapon: "" },
    { frameNum: 2, type: "connected", unitName: "" },
    { frameNum: 3, type: "counterSet", data: [] },
    { frameNum: 4, type: "generalEvent", message: "" },
    { frameNum: 5, type: "capturedFlag", unitName: "", objectType: "flag", position: undefined },
    { frameNum: 6, type: "captured", unitName: "", objectType: "", side: undefined, position: undefined },
    { frameNum: 7, type: "terminalHackStarted", unitName: "" },
  ]);
  expect(manifest.markers[0]).toMatchObject({ shape: "ICON", side: "GLOBAL" });
});

it("extracts laserState and laserOff events into manifest.lasers and ignores malformed payloads", () => {
  const decoder = new JsonDecoder();
  const manifest = decoder.decodeManifest(toBuffer({
    worldName: "Altis",
    missionName: "Laser Op",
    endFrame: 100,
    captureDelay: 1,
    events: [
      [10, "laserState", { id: 1, emitterId: 4, side: "WEST", code: 1688, src: [100, 200, 15], tgt: [500, 600, 25] }],
      [25, "laserState", { id: 1, emitterId: 4, side: "WEST", code: 1555, src: [102, 202, 15], tgt: [520, 620, 25] }],
      [40, "laserOff", { id: 1 }],
      [11, "laserState", { id: -1 }],
      [12, "laserOff", { id: -2 }],
      [15, "connected", "JTAC"],
    ],
  }));

  expect(manifest.lasers).toHaveLength(1);
  expect(manifest.lasers![0]).toMatchObject({
    id: 1,
    emitterId: 4,
    side: "WEST",
    code: 1688,
    startFrame: 10,
    endFrame: 40,
  });
  expect(manifest.lasers![0].keyframes).toHaveLength(2);
  expect(manifest.events).toEqual([{ frameNum: 15, type: "connected", unitName: "JTAC" }]);
});

it("preserves className on vehicles without treating vehicle class category as className", () => {
  const decoder = new JsonDecoder();
  const manifest = decoder.decodeManifest(toBuffer({
    worldName: "Altis",
    missionName: "Heli Op",
    endFrame: 10,
    captureDelay: 1,
    entities: [
      { id: 1, type: "vehicle", class: "heli", className: "ACE_friesGantry", name: "Helicopter", side: "CIV", startFrameNum: 0, positions: [] },
      { id: 2, type: "vehicle", class: "heli", name: "UH-60M", side: "CIV", startFrameNum: 0, positions: [] },
    ],
  }));

  expect(manifest.entities[0].className).toBe("ACE_friesGantry");
  expect(manifest.entities[1].className).toBeUndefined();
});

it("decodes serverVersion and serverCommit metadata when present", () => {
  const decoder = new JsonDecoder();
  const manifest = decoder.decodeManifest(toBuffer({
    worldName: "Altis",
    missionName: "Meta Op",
    endFrame: 10,
    captureDelay: 1,
    serverVersion: "v2.2.0",
    serverCommit: "1234abcd",
  }));
  expect(manifest.serverVersion).toBe("v2.2.0");
  expect(manifest.serverCommit).toBe("1234abcd");
});
