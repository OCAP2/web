import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../../../data/apiClient";
import {
  Chunk as PbChunk,
  EntityType as PbEntityType,
  Manifest as PbManifest,
  Side as PbSide,
} from "../../../data/decoders/generated/ocap.pb";
import type { Recording } from "../../../data/types";
import { PlaybackEngine } from "../../../playback/engine";
import { ChatEvent } from "../../../playback/events/chatEvent";
import { MarkerManager } from "../../../playback/markerManager";
import { MockRenderer } from "../../../renderers/mockRenderer";
import { loadRecording } from "../loadRecording";

const engines: PlaybackEngine[] = [];
afterEach(() => {
  for (const engine of engines) engine.dispose();
  engines.length = 0;
});

const buffer = (bytes: Uint8Array): ArrayBuffer => new Uint8Array(bytes).buffer;

/**
 * A converted recording's chat as the server's converter writes it: the fields
 * as JSON in the event message (see TestConvertKeepsChat in internal/storage).
 * The last event comes from a conversion that kept only the channel.
 */
const convertedChat = [
  { frameNum: 2, type: "chat", message: '{"message":"Moving up","fromName":"Nosey","channel":"Side"}' },
  { frameNum: 3, type: "chat", message: '{"message":"#login ********","fromName":"Nosey","channel":"Global"}' },
  // Converted before the server masked passwords, from a JSON upload.
  { frameNum: 4, type: "chat", message: '{"message":"#LOGIN synthetic-password","fromName":"Nomad","channel":"Global"}' },
  { frameNum: 5, type: "chat", message: "Side" },
];

async function loadConverted(): Promise<PlaybackEngine> {
  const raw = PbManifest.fromPartial({
    version: 1, worldName: "altis", missionName: "Converted chat", endFrame: 9,
    chunkSize: 300, chunkCount: 1, captureDelayMs: 1000,
    entities: [{ id: 1, type: PbEntityType.ENTITY_TYPE_UNIT, name: "Nosey", side: PbSide.SIDE_WEST, isPlayer: true, startFrame: 0, endFrame: 9 }],
    events: convertedChat,
  });
  const api = {
    getWorldConfig: vi.fn(async () => ({ worldName: "altis", worldSize: 30720, minZoom: 0, maxZoom: 6 })),
    getManifest: vi.fn(async () => buffer(PbManifest.encode(raw).finish())),
    getChunk: vi.fn(async () => buffer(PbChunk.encode(PbChunk.fromPartial({
      startFrame: 0, frameCount: 10,
      frames: Array.from({ length: 10 }, (_, frameNum) => ({ frameNum, entities: [{ entityId: 1, posX: frameNum, posY: 0, alive: 1 }] })),
    })).finish())),
  } as unknown as ApiClient;
  const rec: Recording = {
    id: "43", filename: "converted-chat", worldName: "altis", missionName: "Converted chat",
    storageFormat: "protobuf", date: "2026-12-01", missionDuration: 10,
  };
  const renderer = new MockRenderer();
  const engine = new PlaybackEngine(renderer);
  engines.push(engine);
  await loadRecording(api, engine, new MarkerManager(renderer), rec);
  return engine;
}

describe("converted recording chat", () => {
  it("plays back the chat a conversion carried, with passwords masked", async () => {
    const engine = await loadConverted();
    const chat = engine.eventManager.getAll().filter((event): event is ChatEvent => event instanceof ChatEvent);
    expect(chat.map((event) => [event.frameNum, event.fromName, event.channel, event.message])).toEqual([
      [2, "Nosey", "Side", "Moving up"],
      [3, "Nosey", "Global", "#login ********"],
      [4, "Nomad", "Global", "#LOGIN ********"],
    ]);
    expect(JSON.stringify(chat)).not.toContain("synthetic-password");
  });
});
