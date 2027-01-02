import { describe, expect, it } from "vitest";
import { ProtobufDecoderV2 } from "../protobufDecoderV2";

import {
  Manifest as PbManifest,
  Chunk as PbChunk,
  Side as PbSide,
} from "../generated/v2/ocap_v2";

// ─── Helper: encode a protobuf message to ArrayBuffer ───

function encodePb<T>(msg: { encode: (m: T) => { finish: () => Uint8Array }; fromPartial: (o: any) => T }, data: any): ArrayBuffer {
  const bytes = msg.encode(msg.fromPartial(data)).finish();
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

// ─── Manifest decoding tests ───

describe("ProtobufDecoderV2.decodeManifest", () => {
  const decoder = new ProtobufDecoderV2();

  it("decodes a minimal v2 manifest", () => {
    const buffer = encodePb(PbManifest, {
      version: 2,
      world: { worldName: "Altis", worldSize: 30720 },
      mission: { missionName: "Test Op", extensionVersion: "5.0.0" },
      frameCount: 1000,
      chunkSize: 300,
      captureDelayMs: 1000,
      chunkCount: 4,
    });

    const manifest = decoder.decodeManifest(buffer);

    expect(manifest.version).toBe(2);
    expect(manifest.worldName).toBe("Altis");
    expect(manifest.missionName).toBe("Test Op");
    expect(manifest.endFrame).toBe(999);
    expect(manifest.chunkSize).toBe(300);
    expect(manifest.captureDelayMs).toBe(1000);
    expect(manifest.chunkCount).toBe(4);
    expect(manifest.entities).toEqual([]);
    expect(manifest.events).toEqual([]);
    expect(manifest.markers).toEqual([]);
    expect(manifest.times).toEqual([]);
    expect(manifest.extensionVersion).toBe("5.0.0");
  });

  it("decodes soldier definitions", () => {
    const buffer = encodePb(PbManifest, {
      version: 2,
      world: { worldName: "Altis" },
      mission: { missionName: "Op" },
      frameCount: 1000,
      chunkSize: 300,
      captureDelayMs: 1000,
      chunkCount: 4,
      soldiers: [{
        id: 42,
        name: "Player1",
        side: PbSide.SIDE_WEST,
        groupName: "Alpha 1",
        role: "Rifleman",
        startFrame: 0,
        endFrame: 999,
        isPlayer: true,
        className: "B_Soldier_F",
        playerUid: "synthetic-player-uid",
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
    expect(entity.isPlayer).toBe(true);
    expect(entity.playerUid).toBe("synthetic-player-uid");
  });

  it("decodes vehicle definitions", () => {
    const buffer = encodePb(PbManifest, {
      version: 2,
      world: { worldName: "Altis" },
      mission: { missionName: "Op" },
      frameCount: 100,
      chunkSize: 100,
      captureDelayMs: 1000,
      chunkCount: 1,
      vehicles: [
        {
          id: 5,
          name: "Hunter",
          vehicleClass: "car",
          startFrame: 0,
          endFrame: 100,
        },
        {
          id: 6,
          name: "Helicopter",
          vehicleClass: "heli",
          className: "ace_fastroping_helper",
          startFrame: 10,
          endFrame: 50,
        },
      ],
    });

    const manifest = decoder.decodeManifest(buffer);
    expect(manifest.entities).toHaveLength(2);
    expect(manifest.entities[0].type).toBe("car");
    expect(manifest.entities[0].name).toBe("Hunter");
    expect(manifest.entities[0].className).toBeUndefined();
    expect(manifest.entities[1].type).toBe("heli");
    expect(manifest.entities[1].name).toBe("Helicopter");
    expect(manifest.entities[1].className).toBe("ace_fastroping_helper");
  });

  it("decodes v2 world metadata", () => {
    const buffer = encodePb(PbManifest, {
      version: 2,
      world: {
        worldName: "Altis",
        worldSize: 30720,
        latitude: -35.09,
        longitude: 16.81,
        author: "BIS",
        displayName: "Altis",
      },
      mission: { missionName: "Op" },
      frameCount: 100,
      chunkSize: 100,
      captureDelayMs: 1000,
      chunkCount: 1,
    });

    const manifest = decoder.decodeManifest(buffer);
    expect(manifest.world).toBeDefined();
    expect(manifest.world!.worldSize).toBeCloseTo(30720);
    expect(manifest.world!.latitude).toBeCloseTo(-35.09, 1);
    expect(manifest.world!.longitude).toBeCloseTo(16.81, 1);
  });

  it("decodes v2 mission metadata", () => {
    const buffer = encodePb(PbManifest, {
      version: 2,
      world: { worldName: "Altis" },
      mission: {
        missionName: "Op",
        serverName: "TestServer",
        briefingName: "Briefing",
        playableSlots: { west: 10, east: 8, independent: 4, civilian: 2 },
        sideFriendly: { eastWest: false, eastIndependent: true, westIndependent: false },
        addons: [{ name: "CBA_A3", workshopId: "450814997" }],
      },
      frameCount: 100,
      chunkSize: 100,
      captureDelayMs: 1000,
      chunkCount: 1,
    });

    const manifest = decoder.decodeManifest(buffer);
    expect(manifest.mission).toBeDefined();
    expect(manifest.mission!.serverName).toBe("TestServer");
    expect(manifest.mission!.briefingName).toBe("Briefing");
    expect(manifest.mission!.playableSlots?.west).toBe(10);
    expect(manifest.mission!.sideFriendly?.eastIndependent).toBe(true);
    expect(manifest.mission!.addons).toHaveLength(1);
    expect(manifest.mission!.addons![0].name).toBe("CBA_A3");
  });

  it("decodes kill events", () => {
    const buffer = encodePb(PbManifest, {
      version: 2,
      world: { worldName: "Altis" },
      mission: { missionName: "Op" },
      frameCount: 500,
      chunkSize: 300,
      captureDelayMs: 1000,
      chunkCount: 2,
      events: [{
        frameNum: 100,
        kill: {
          victimSoldierId: 2,
          killerSoldierId: 1,
          weaponName: "arifle_MX_F",
          eventText: "Player1 killed Player2",
          distance: 150.0,
        },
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
      expect(event.weapon).toBe("Player1 killed Player2");
      expect(event.distance).toBeCloseTo(150.0);
    }
  });

  it("distinguishes an unidentified killer from soldier zero on the wire", () => {
    const manifest = decoder.decodeManifest(encodePb(PbManifest, {
      version: 2,
      events: [false, true, undefined].map((hasKillerSoldier, frameNum) => ({
        frameNum, kill: { victimSoldierId: 1, killerSoldierId: 0, hasKillerSoldier },
      })),
    }));

    expect(manifest.events.map((event) => event.type === "killed" && event.causedById))
      .toEqual([0xffffffff, 0, 0]);
  });

  it("decodes connect/disconnect events", () => {
    const buffer = encodePb(PbManifest, {
      version: 2,
      world: { worldName: "Altis" },
      mission: { missionName: "Op" },
      frameCount: 500,
      chunkSize: 300,
      captureDelayMs: 1000,
      chunkCount: 2,
      events: [
        { frameNum: 50, connect: { unitName: "Player1", isConnect: true } },
        { frameNum: 200, connect: { unitName: "Player2", isConnect: false } },
      ],
    });

    const manifest = decoder.decodeManifest(buffer);
    expect(manifest.events).toHaveLength(2);

    expect(manifest.events[0].type).toBe("connected");
    if (manifest.events[0].type === "connected") {
      expect(manifest.events[0].unitName).toBe("Player1");
    }

    expect(manifest.events[1].type).toBe("disconnected");
    if (manifest.events[1].type === "disconnected") {
      expect(manifest.events[1].unitName).toBe("Player2");
    }
  });

  it("decodes captured/contested sector events with typed fields", () => {
    const buffer = encodePb(PbManifest, {
      version: 2,
      world: { worldName: "Altis" },
      mission: { missionName: "Op" },
      frameCount: 500,
      chunkSize: 300,
      captureDelayMs: 1000,
      chunkCount: 2,
      events: [
        { frameNum: 100, general: { name: "captured", objectType: "Sector_A", unitName: "Squad 1", side: "WEST" } },
        { frameNum: 200, general: { name: "contested", objectType: "Sector_B", unitName: "Squad 2", side: "EAST" } },
        { frameNum: 300, general: { name: "capturedFlag", objectType: "flag", unitName: "Player1" } },
      ],
    });

    const manifest = decoder.decodeManifest(buffer);
    expect(manifest.events).toHaveLength(3);

    const captured = manifest.events[0];
    expect(captured.type).toBe("captured");
    if (captured.type === "captured") {
      expect(captured.objectType).toBe("Sector_A");
      expect(captured.unitName).toBe("Squad 1");
      expect(captured.side).toBe("WEST");
    }

    const contested = manifest.events[1];
    expect(contested.type).toBe("contested");
    if (contested.type === "contested") {
      expect(contested.objectType).toBe("Sector_B");
      expect(contested.unitName).toBe("Squad 2");
      expect(contested.side).toBe("EAST");
    }

    const flag = manifest.events[2];
    expect(flag.type).toBe("capturedFlag");
    if (flag.type === "capturedFlag") {
      expect(flag.objectType).toBe("flag");
      expect(flag.unitName).toBe("Player1");
    }
  });

  it("decodes chat as its own event type, not a general mission event", () => {
    const buffer = encodePb(PbManifest, {
      version: 2,
      world: { worldName: "Altis" },
      mission: { missionName: "Op" },
      frameCount: 500,
      chunkSize: 300,
      captureDelayMs: 1000,
      chunkCount: 2,
      events: [
        { frameNum: 350, chat: { soldierId: 131, channel: "Vehicle", fromName: "Driver (Player1)", message: "Engine starting...", playerUid: "1" } },
      ],
    });

    const manifest = decoder.decodeManifest(buffer);
    expect(manifest.events).toEqual([
      { frameNum: 350, type: "chat", channel: "Vehicle", fromName: "Driver (Player1)", message: "Engine starting..." },
    ]);
  });

  it("decodes time samples", () => {
    const buffer = encodePb(PbManifest, {
      version: 2,
      world: { worldName: "Altis" },
      mission: { missionName: "Op" },
      frameCount: 500,
      chunkSize: 300,
      captureDelayMs: 1000,
      chunkCount: 2,
      times: [{ frameNum: 0, systemTimeUtc: "2025-01-15T12:00:00Z" }],
    });

    const manifest = decoder.decodeManifest(buffer);
    expect(manifest.times).toHaveLength(1);
    expect(manifest.times[0].systemTimeUtc).toBe("2025-01-15T12:00:00Z");
  });

  it("does not duplicate fps/weather when native general events exist", () => {
    const buffer = encodePb(PbManifest, {
      version: 2,
      world: { worldName: "Altis" },
      mission: { missionName: "Op" },
      frameCount: 500,
      chunkSize: 300,
      captureDelayMs: 1000,
      chunkCount: 2,
      events: [
        { frameNum: 10, general: { name: "serverFps", message: JSON.stringify({ fps: 45 }) } },
        { frameNum: 60, general: { name: "weather", message: JSON.stringify({ overcast: 0.4, windSpeed: 5.1 }) } },
        { frameNum: 20, telemetry: { fpsAverage: 50, weather: { fog: 0.1, overcast: 0.5, rain: 0.2 } } },
      ],
    });

    const manifest = decoder.decodeManifest(buffer);
    expect(manifest.events.filter((e) => e.type === "serverFps")).toHaveLength(1);
    expect(manifest.events.filter((e) => e.type === "weather")).toHaveLength(1);
  });

  it("synthesizes fps/weather from telemetry when no native events exist", () => {
    const buffer = encodePb(PbManifest, {
      version: 2,
      world: { worldName: "Altis" },
      mission: { missionName: "Op" },
      frameCount: 500,
      chunkSize: 300,
      captureDelayMs: 1000,
      chunkCount: 2,
      events: [
        { frameNum: 20, telemetry: { fpsAverage: 50, weather: { fog: 0.1, overcast: 0.5, rain: 0.2 } } },
      ],
    });

    const manifest = decoder.decodeManifest(buffer);
    expect(manifest.events.filter((e) => e.type === "serverFps")).toHaveLength(1);
    expect(manifest.events.filter((e) => e.type === "weather")).toHaveLength(1);
  });
});

// ─── Chunk decoding tests ───

describe("ProtobufDecoderV2.decodeChunk", () => {
  const decoder = new ProtobufDecoderV2();

  it("decodes a chunk with soldier and vehicle states", () => {
    const buffer = encodePb(PbChunk, {
      index: 0,
      startFrame: 0,
      frameCount: 2,
      frames: [
        {
          frameNum: 0,
          soldiers: [{
            id: 1,
            position: { x: 100.0, y: 200.0, z: 10.0 },
            bearing: 90,
            lifestate: 1,
            name: "Player1",
            isPlayer: true,
            groupName: "Alpha",
            side: "WEST",
          }],
          vehicles: [{
            id: 10,
            position: { x: 300.0, y: 400.0, z: 5.0 },
            bearing: 180,
            alive: true,
            crewIds: [1],
            fuel: 0.75,
            side: "WEST",
          }],
        },
        {
          frameNum: 1,
          soldiers: [{
            id: 1,
            position: { x: 105.0, y: 205.0, z: 10.0 },
            bearing: 95,
            lifestate: 1,
          }],
        },
      ],
    });

    const chunk = decoder.decodeChunk(buffer);

    // Soldier states
    const soldierStates = chunk.entities.get(1);
    expect(soldierStates).toBeDefined();
    expect(soldierStates).toHaveLength(2);
    expect(soldierStates![0].position).toEqual([100.0, 200.0, 10.0]);
    expect(soldierStates![0].direction).toBe(90);
    expect(soldierStates![0].alive).toBe(1);
    expect(soldierStates![0].groupName).toBe("Alpha");
    expect(soldierStates![0].side).toBe("WEST");

    // Vehicle states
    const vehicleStates = chunk.entities.get(10);
    expect(vehicleStates).toBeDefined();
    expect(vehicleStates).toHaveLength(2);
    expect(vehicleStates![0].position).toEqual([300.0, 400.0, 5.0]);
    expect(vehicleStates![0].alive).toBe(1);
    expect(vehicleStates![0].crewIds).toEqual([1]);
    expect(vehicleStates![0].fuel).toBeCloseTo(0.75);
    expect(vehicleStates![1]).toEqual(vehicleStates![0]); // unchanged state carries forward
  });

  it("breaks carry-forward across disconnect gaps and resumes on reconnect", () => {
    const buffer = encodePb(PbChunk, {
      index: 0,
      startFrame: 0,
      frameCount: 5,
      frames: [
        {
          frameNum: 0,
          soldiers: [{
            id: 1,
            position: { x: 10, y: 20, z: 0 },
            bearing: 90,
            lifestate: 1,
            name: "Player1",
            isPlayer: true,
            side: "WEST",
          }],
        },
        { frameNum: 2, soldiers: [{ id: 1 }] },
        { frameNum: 3, soldiers: [{ id: 1 }] },
        {
          frameNum: 4,
          soldiers: [{
            id: 1,
            position: { x: 50, y: 60, z: 0 },
            bearing: 180,
            lifestate: 1,
            name: "Player1",
            isPlayer: true,
            side: "WEST",
          }],
        },
      ],
    });

    const chunk = decoder.decodeChunk(buffer);
    const states = chunk.entities.get(1)!;
    expect(states[0]?.position).toEqual([10, 20, 0]);
    expect(states[1]?.position).toEqual([10, 20, 0]);
    expect(states[2]).toBeUndefined();
    expect(states[3]).toBeUndefined();
    expect(states[4]?.position).toEqual([50, 60, 0]);
  });

  it("maps VIRTUAL/LOGIC per-frame sides to the VIRTUAL faction (backport parity with v1)", () => {
    const buffer = encodePb(PbChunk, {
      index: 0,
      startFrame: 0,
      frameCount: 2,
      frames: [
        {
          frameNum: 0,
          soldiers: [{
            id: 1,
            position: { x: 0, y: 0, z: 0 },
            bearing: 0,
            lifestate: 1,
            side: "VIRTUAL",
          }, {
            id: 2,
            position: { x: 0, y: 0, z: 0 },
            bearing: 0,
            lifestate: 1,
            side: "LOGIC",
          }],
        },
      ],
    });

    const chunk = decoder.decodeChunk(buffer);
    expect(chunk.entities.get(1)![0].side).toBe("VIRTUAL");
    expect(chunk.entities.get(2)![0].side).toBe("VIRTUAL");
  });

  it("decodes v2 soldier extensions", () => {
    const buffer = encodePb(PbChunk, {
      index: 0,
      startFrame: 0,
      frameCount: 1,
      frames: [{
        frameNum: 0,
        soldiers: [{
          id: 1,
          position: { x: 100.0, y: 200.0, z: 10.0 },
          bearing: 90,
          lifestate: 1,
          vehicleRole: "driver",
          stance: "CROUCH",
          hasStableVitals: true,
          isDraggedCarried: false,
          scores: {
            infantryKills: 2,
            vehicleKills: 1,
            armorKills: 0,
            airKills: 0,
            deaths: 0,
            totalScore: 5,
          },
        }],
      }],
    });

    const chunk = decoder.decodeChunk(buffer);
    const state = chunk.entities.get(1)![0];
    expect(state.vehicleRole).toBe("driver");
    expect(state.stance).toBe("CROUCH");
    expect(state.hasStableVitals).toBe(true);
    expect(state.scores).toBeDefined();
    expect(state.scores!.infantryKills).toBe(2);
    expect(state.scores!.totalScore).toBe(5);
  });

  it("decodes v2 vehicle extensions", () => {
    const buffer = encodePb(PbChunk, {
      index: 0,
      startFrame: 0,
      frameCount: 1,
      frames: [{
        frameNum: 0,
        vehicles: [{
          id: 10,
          position: { x: 300.0, y: 400.0, z: 5.0 },
          bearing: 180,
          alive: true,
          fuel: 0.6,
          damage: 0.2,
          locked: true,
          engineOn: true,
          turretAzimuth: 45.0,
          turretElevation: -5.0,
        }],
      }],
    });

    const chunk = decoder.decodeChunk(buffer);
    const state = chunk.entities.get(10)![0];
    expect(state.fuel).toBeCloseTo(0.6);
    expect(state.damage).toBeCloseTo(0.2);
    expect(state.locked).toBe(true);
    expect(state.engineOn).toBe(true);
    expect(state.turretAzimuth).toBeCloseTo(45.0);
    expect(state.turretElevation).toBeCloseTo(-5.0);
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
  it("maps every vehicle class to its entity type (v2)", () => {
    const classes: Array<[string, string]> = [
      ["car", "car"],
      ["tank", "tank"],
      ["apc", "apc"],
      ["truck", "truck"],
      ["sea", "ship"],
      ["heli", "heli"],
      ["plane", "plane"],
      ["parachute", "parachute"],
      ["static-weapon", "staticWeapon"],
      ["static-mortar", "staticMortar"],
      ["something-unknown", "unknown"],
    ];
    const byClass = encodePb(PbManifest, {
      version: 2,
      world: { worldName: "Altis" },
      mission: { missionName: "Op" },
      frameCount: 1,
      chunkSize: 1,
      captureDelayMs: 1000,
      chunkCount: 1,
      vehicles: classes.map(([vehicleClass], i) => ({
        id: i + 1,
        name: vehicleClass,
        vehicleClass,
        startFrame: 0,
        endFrame: 1,
      })),
    });
    const manifest = new ProtobufDecoderV2().decodeManifest(byClass);
    expect(manifest.entities).toHaveLength(classes.length);
    for (const [vehicleClass, expected] of classes) {
      const e = manifest.entities.find((x) => x.name === vehicleClass);
      expect(e?.type).toBe(expected);
    }
  });
});

// ─── DecoderStrategy interface compliance ───

describe("DecoderStrategy interface", () => {
  it("ProtobufDecoderV2 has both required methods", () => {
    const decoder = new ProtobufDecoderV2();
    expect(typeof decoder.decodeManifest).toBe("function");
    expect(typeof decoder.decodeChunk).toBe("function");
  });

  it("handles v2 hit/endMission/telemetry/chat events, marker size/brush, and empty snapshot buffer", () => {
    const decoder = new ProtobufDecoderV2();
    const manifestBuf = encodePb(PbManifest, {
      version: 2,
      world: { worldName: "Altis" },
      mission: { missionName: "Op" },
      frameCount: 5,
      chunkSize: 5,
      captureDelayMs: 1000,
      chunkCount: 1,
      soldiers: [{
        id: 1,
        name: "S1",
        role: "Rifleman",
        framesFired: [
          { frameNum: 1, endPos: { x: 10, y: 20, z: 0 } },
          { frameNum: 2, endPos: { x: 30, y: 40, z: 0 }, weapon: "arifle_MX_F", magazine: "30Rnd_65x39_caseless_mag" },
        ],
      }],
      vehicles: [{
        id: 2,
        name: "V1",
        vehicleClass: "car",
        startFrame: 0,
        endFrame: 5,
      }],
      events: [
        { frameNum: 1, hit: { victimIsVehicle: false, victimSoldierId: 1, shooterIsVehicle: false, shooterSoldierId: 1, distance: 5, weaponName: "Rifle" } },
        { frameNum: 2, endMission: { side: "WEST", message: "Win" } },
        { frameNum: 3, telemetry: { fps: 60 } },
        { frameNum: 4, chat: { channel: "Global", fromName: "S1", message: "Hi" } },
        { frameNum: 5 }, // empty oneof -> returns null
      ],
      markers: [{
        shape: "RECTANGLE",
        type: "hd_dot",
        side: 0,
        color: "ColorRed",
        text: "Zone",
        size: [50, 50],
        brush: "Solid",
        positions: [{ frameNum: 0, position: { x: 10, y: 20, z: 0 }, alpha: 1 }],
      }],
    });
    const manifest = decoder.decodeManifest(manifestBuf);
    expect(manifest.entities[0].framesFired).toEqual([
      [1, [10, 20, 0]],
      [2, [30, 40, 0], "arifle_MX_F", "30Rnd_65x39_caseless_mag"],
    ]);
    expect(manifest.events.some((e) => e.type === "hit")).toBe(true);
    expect(manifest.events.some((e) => e.type === "endMission")).toBe(true);
    expect(manifest.events.some((e) => e.type === "chat")).toBe(true);
    expect(manifest.markers[0].text).toBe("Zone");
    expect(manifest.markers[0].size).toEqual([50, 50]);
    expect(manifest.markers[0].brush).toBe("Solid");

    // All side strings in chunk
    const chunkBuf = encodePb(PbChunk, {
      index: 0,
      startFrame: 0,
      frameCount: 1,
      frames: [{
        frameNum: 0,
        soldiers: [
          { id: 1, side: "EAST" },
          { id: 2, side: "GUER" },
          { id: 3, side: "INDEPENDENT" },
          { id: 4, side: "CIV" },
          { id: 5, side: "CIVILIAN" },
          { id: 6, side: "UNKNOWN" },
          { id: 7, side: "INVALID" },
        ],
      }],
    });
    const chunk = decoder.decodeChunk(chunkBuf);
    expect(chunk.entities.get(1)![0].side).toBe("EAST");
    expect(chunk.entities.get(2)![0].side).toBe("GUER");
    expect(chunk.entities.get(3)![0].side).toBe("GUER");
    expect(chunk.entities.get(4)![0].side).toBe("CIV");
    expect(chunk.entities.get(5)![0].side).toBe("CIV");
    expect(chunk.entities.get(6)![0].side).toBeUndefined();
    expect(chunk.entities.get(7)![0].side).toBe("CIV");
  });
});

it("decodes vehicle combat events, mission author and telemetry with sparse markers", () => {
  const decoder = new ProtobufDecoderV2();
  const manifest = decoder.decodeManifest(encodePb(PbManifest, {
    mission: { missionName: "Op", author: "Maker" },
    soldiers: [{ id: 1, name: "Unit" }],
    events: [
      { frameNum: 1, kill: { victimIsVehicle: true, victimVehicleId: 2, killerIsVehicle: true, killerVehicleId: 3, weaponName: "Cannon" } },
      { frameNum: 2, hit: { victimIsVehicle: true, victimVehicleId: 2, shooterIsVehicle: true, shooterVehicleId: 3 } },
      { frameNum: 3, telemetry: { globalCounts: { unitsAlive: 3 }, weather: { overcast: NaN } } },
    ],
    markers: [{ side: 99 }, { positions: [{ hasStyle: true, size: [1] }] }],
  }));
  expect(manifest.missionAuthor).toBe("Maker");
  expect(manifest.entities[0].role).toBeUndefined();
  expect(manifest.events).toMatchObject([
    { frameNum: 1, type: "killed", victimId: 2, causedById: 3, weapon: "Cannon" },
    { frameNum: 2, type: "hit", victimId: 2, causedById: 3 },
    { frameNum: 3, type: "serverFps" },
  ]);
  expect(manifest.telemetry?.[0].globalCounts?.unitsAlive).toBe(3);
  expect(manifest.markers[0]).toMatchObject({ side: "99", shape: "ICON", alpha: 1, positions: [] });
  expect(manifest.markers[1].positions[0][1]).toEqual([0, 0, 0]);
  expect(manifest.markers[1].positions[0][6]).toBeUndefined();
});

it("expands sparse states and advances vehicles that update in the same chunk", () => {
  const chunk = new ProtobufDecoderV2().decodeChunk(encodePb(PbChunk, {
    startFrame: 0,
    frameCount: 3,
    frames: [
      { frameNum: 0, soldiers: [{ id: 1, vehicleId: 2, isDraggedCarried: true }], vehicles: [{ id: 2, alive: true }] },
      { frameNum: 2, vehicles: [{ id: 2, alive: false }] },
    ],
  }));
  expect(chunk.entities.get(1)?.[2]).toMatchObject({ vehicleId: 2, isDraggedCarried: true });
  expect(chunk.entities.get(2)?.map((state) => state.alive)).toEqual([1, 1, 0]);
});

it("extracts missionStructure and missionStructureRemoved from v2 general events", () => {
  const decoder = new ProtobufDecoderV2();
  const manifest = decoder.decodeManifest(encodePb(PbManifest, {
    version: 2,
    world: { worldName: "Altis" },
    mission: { missionName: "V2 Structure Op", serverVersion: "v2.2.0", serverCommit: "cafebabe" },
    frameCount: 200,
    chunkSize: 100,
    captureDelayMs: 1000,
    chunkCount: 2,
    events: [
      {
        frameNum: 1,
        general: {
          name: "missionStructure",
          message: JSON.stringify({
            id: 7,
            class: "Land_Cargo_HQ_V1_F",
            model: "\\A3/Structures_F/Mil/Cargo/Cargo_HQ_V1_F.p3d",
            pos: [500, 600, 12],
            dir: [1, 0, 0],
            up: [0, 0, 1],
          }),
        },
      },
      {
        frameNum: 80,
        general: {
          name: "missionStructureRemoved",
          message: JSON.stringify({ id: 7, reason: "destroyed" }),
        },
      },
      {
        frameNum: 10,
        general: {
          name: "connected",
          message: "Player1",
        },
      },
    ],
  }));

  expect(manifest.serverVersion).toBe("v2.2.0");
  expect(manifest.serverCommit).toBe("cafebabe");
  expect(manifest.missionStructures).toHaveLength(1);
  expect(manifest.missionStructures![0]).toMatchObject({
    id: 7,
    className: "Land_Cargo_HQ_V1_F",
    model: "a3/structures_f/mil/cargo/cargo_hq_v1_f.p3d",
    positionASL: [500, 600, 12],
    startFrame: 1,
    endFrame: 80,
    removedReason: "destroyed",
  });
  expect(manifest.events).toHaveLength(1);
  expect(manifest.events[0].type).toBe("connected");
});

it("extracts laserState and laserOff from v2 general events", () => {
  const decoder = new ProtobufDecoderV2();
  const manifest = decoder.decodeManifest(encodePb(PbManifest, {
    version: 2,
    world: { worldName: "Altis" },
    mission: { missionName: "V2 Laser Op" },
    frameCount: 200,
    chunkSize: 100,
    captureDelayMs: 1000,
    chunkCount: 2,
    events: [
      {
        frameNum: 5,
        general: {
          name: "laserState",
          message: JSON.stringify({
            id: 2,
            emitterId: 12,
            side: "WEST",
            code: 1688,
            src: [300, 400, 20],
            tgt: [900, 1000, 35],
          }),
        },
      },
      {
        frameNum: 60,
        general: {
          name: "laserOff",
          message: JSON.stringify({ id: 2 }),
        },
      },
      {
        frameNum: 10,
        general: {
          name: "connected",
          message: "JTAC",
        },
      },
    ],
  }));

  expect(manifest.lasers).toHaveLength(1);
  expect(manifest.lasers![0]).toMatchObject({
    id: 2,
    emitterId: 12,
    side: "WEST",
    code: 1688,
    startFrame: 5,
    endFrame: 60,
  });
  expect(manifest.events).toHaveLength(1);
  expect(manifest.events[0].type).toBe("connected");
});
