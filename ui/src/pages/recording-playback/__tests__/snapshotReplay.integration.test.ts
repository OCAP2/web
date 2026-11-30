import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../../../data/apiClient";
import {
  Chunk,
  EntityType,
  Manifest,
  PlayerSnapshotSeries,
  Side,
} from "../../../data/decoders/generated/ocap.pb";
import type { InventorySnapshot, Recording } from "../../../data/types";
import { PlaybackEngine } from "../../../playback/engine";
import { MarkerManager } from "../../../playback/markerManager";
import { MockRenderer } from "../../../renderers/mockRenderer";
import { exportAceArsenal, exportVanillaArsenal } from "../arsenalExport";
import { categorizeGearItems, filledGearCategories } from "../gearCategories";
import { loadRecording } from "../loadRecording";

const recording: Recording = {
  id: "1", filename: "snapshot-replay", missionName: "Snapshot replay",
  worldName: "altis", missionDuration: 3, date: "2026-01-01",
};
const unitId = 7;
const unitName = "Synthetic player";
const base: InventorySnapshot = {
  unitId, load: 0.2,
  uniform: { class: "", items: [] },
  vest: { class: "", items: [] },
  backpack: {
    class: "B_AssaultPack_khk",
    items: [
      { class: "FirstAidKit", cat: "medical", count: 1 },
      { class: "SmokeShell", cat: "grenades", count: 1 },
    ],
  },
  headgear: { class: "" },
  goggles: { class: "" },
  weapons: [{ class: "Binocular", slot: "binocular", attachments: [] }],
  magazines: [],
  assignedItems: [{ class: "ItemMap" }, { class: "TFAR_anprc152_1" }, { class: "Binocular" }],
};
const changed: InventorySnapshot = {
  ...base,
  backpack: { ...base.backpack, items: [{ class: "FirstAidKit", cat: "medical", count: 2 }] },
};
const bytes = (data: Uint8Array): ArrayBuffer => new Uint8Array(data).buffer;
const engines: PlaybackEngine[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) engine.dispose();
});

async function open(api: Partial<ApiClient>, format: Recording["storageFormat"]) {
  const renderer = new MockRenderer();
  const engine = new PlaybackEngine(renderer);
  engines.push(engine);
  const world = {
    worldName: recording.worldName, worldSize: 30720, minZoom: 0, maxZoom: 6,
  };
  await loadRecording(
    { getWorldConfig: async () => world, ...api } as ApiClient,
    engine, new MarkerManager(renderer), { ...recording, storageFormat: format },
  );
  return engine;
}

describe("player snapshots through recording replay", () => {
  it("replays a lazy protobuf diff sidecar like the original full JSON snapshots", async () => {
    const original = await open({
      getRecordingData: async () => bytes(new TextEncoder().encode(JSON.stringify({
        worldName: recording.worldName, missionName: recording.missionName, endFrame: 3,
        entities: [{
          id: unitId, type: "unit", name: unitName, side: "WEST", startFrameNum: 0,
          positions: Array.from({ length: 4 }, () => [[100, 200], 0, 1, 0, unitName, 1]),
        }],
        events: [
          [1, "inventorySnapshot", base],
          [2, "inventorySnapshot", base],
          [3, "inventorySnapshot", changed],
        ],
      }))),
    }, "json");

    const sidecar = PlayerSnapshotSeries.encode(PlayerSnapshotSeries.fromPartial({
      unitId,
      events: [
        { frameNum: 1, type: "inventorySnapshot", message: JSON.stringify(base) },
        { frameNum: 3, type: "inventorySnapshot", message: JSON.stringify({
          unitId,
          diffOf: 1,
          set: { backpack: { items: {
            $key: "class", put: [{ class: "FirstAidKit", count: 2 }], del: ["SmokeShell"],
          } } },
        }) },
      ],
    })).finish();
    const getPlayerSnapshots = vi.fn(async () => bytes(sidecar));
    const converted = await open({
      getManifest: async () => bytes(Manifest.encode(Manifest.fromPartial({
        version: 1, worldName: recording.worldName, missionName: recording.missionName,
        endFrame: 3, chunkCount: 1, chunkSize: 4, captureDelayMs: 1000,
        snapshotUnitIds: [unitId],
        entities: [{
          id: unitId, type: EntityType.ENTITY_TYPE_UNIT, side: Side.SIDE_WEST,
          name: unitName, startFrame: 0, endFrame: 3, isPlayer: true,
        }],
      })).finish()),
      getChunk: async () => bytes(Chunk.encode(Chunk.fromPartial({
        frameCount: 4,
        frames: Array.from({ length: 4 }, (_, frameNum) => ({
          frameNum, entities: [{ entityId: unitId, posX: 100, posY: 200, alive: 1 }],
        })),
      })).finish()),
      getPlayerSnapshots,
    }, "protobuf");

    expect(getPlayerSnapshots).not.toHaveBeenCalled();
    await Promise.all([
      converted.ensurePlayerSnapshots(unitId),
      converted.ensurePlayerSnapshots(unitId),
    ]);
    expect(getPlayerSnapshots).toHaveBeenCalledExactlyOnceWith(recording.filename, unitId);

    for (const [frame, expected] of [undefined, base, base, changed].entries()) {
      const read = (engine: PlaybackEngine) =>
        engine.eventManager.getPlayerSnapshots(unitId, frame).get("inventorySnapshot")?.payload;
      expect(read(original)).toEqual(expected);
      expect(read(converted)).toEqual(expected);
    }

    const gear = converted.eventManager.getPlayerSnapshots(unitId, 3).get("inventorySnapshot")?.payload as InventorySnapshot;
    expect(filledGearCategories(categorizeGearItems(gear.backpack.items))).toEqual(["medical"]);
    const vanilla = exportVanillaArsenal(gear);
    expect(vanilla.split("\n")[0]).toBe('comment "Exported from OCAP";');
    expect(vanilla.split("\n")).not.toContain("");
    expect(vanilla).toContain('this linkItem "TFAR_anprc152";');
    expect(vanilla).toContain('this linkItem "Binocular";');
    expect(vanilla).not.toContain("SmokeShell");
    const [loadout, extended] = JSON.parse(exportAceArsenal(gear));
    expect(loadout[5]).toEqual(["B_AssaultPack_khk", [["FirstAidKit", 2]]]);
    expect(loadout[8][0]).toBe("Binocular");
    expect(loadout[9]).toEqual(["ItemMap", "", "TFAR_anprc152", "", "", ""]);
    expect(extended).toEqual([]);
  });
});
