import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient, ApiError, setAuthToken } from "../../../data/apiClient";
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
  setAuthToken(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/**
 * The v1 JSON of a streamed recording as a browser hands it over, its gzip
 * content coding undone. The server checked it before serving it, so its chat
 * is masked.
 */
const recordingJson = JSON.stringify({
  worldName: "altis",
  missionName: "Held back",
  endFrame: 9,
  captureDelay: 1,
  entities: [{
    id: 0, type: "unit", name: "Nosey", side: "WEST", group: "Alpha 1-1", isPlayer: 1, startFrameNum: 0,
    positions: Array.from({ length: 10 }, (_, frame) => [[100 + frame, 200], 90, 1, 0, "Nosey", 1]),
  }],
  events: [[3, "chat", "#login ********", "Nosey", "Global"], [4, "chat", "moving up", "Nosey", "Side"]],
});

/** A recording the server lists as streamed to protobuf. */
const streamed: Recording = {
  id: "44", filename: "held-back", worldName: "altis", missionName: "Held back",
  storageFormat: "protobuf", schemaVersion: 2, date: "2026-12-01", missionDuration: 10,
};

/** Answers fetch as the server's data route would, by path; anything else is not found. */
function serveData(files: Record<string, () => Response>) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    const respond = files[String(input)];
    return respond ? respond() : new Response("404 page not found\n", { status: 404, statusText: "Not Found" });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** The server's answer for a file it could not check for #login passwords. */
const heldBack = () =>
  new Response("recording temporarily unavailable\n", { status: 503, statusText: "Service Unavailable" });

async function open(api: ApiClient): Promise<PlaybackEngine> {
  vi.spyOn(api, "getWorldConfig").mockResolvedValue({ worldName: "altis", worldSize: 30720, minZoom: 0, maxZoom: 6 });
  vi.spyOn(api, "getMunitionsCatalog").mockResolvedValue(null);
  const renderer = new MockRenderer();
  const engine = new PlaybackEngine(renderer);
  engines.push(engine);
  await loadRecording(api, engine, new MarkerManager(renderer), streamed);
  return engine;
}

describe("a protobuf recording whose manifest the server holds back", () => {
  it("plays from its JSON", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchMock = serveData({
      "/ocap/data/held-back/manifest.pb": heldBack,
      "/ocap/data/held-back.json.gz": () => new Response(recordingJson, { headers: { "Content-Type": "application/json" } }),
    });

    const engine = await open(new ApiClient("/ocap"));

    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      "/ocap/data/held-back/manifest.pb",
      "/ocap/data/held-back.json.gz",
    ]);
    expect(engine.endFrame()).toBe(9);
    expect(engine.entityManager.getEntity(0)?.name).toBe("Nosey");
    const chat = engine.eventManager.getAll().filter((event): event is ChatEvent => event instanceof ChatEvent);
    expect(chat.map((event) => [event.frameNum, event.message])).toEqual([[3, "#login ********"], [4, "moving up"]]);
  });

  it("plays from its plain .json, as a viewer, when its .json.gz is held back too", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    setAuthToken("synthetic-viewer-token");
    const fetchMock = serveData({
      "/ocap/data/held-back/manifest.pb": heldBack,
      "/ocap/data/held-back.json.gz": heldBack,
      "/ocap/data/held-back.json": () => new Response(recordingJson, { headers: { "Content-Type": "application/json" } }),
    });

    const engine = await open(new ApiClient("/ocap"));

    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      "/ocap/data/held-back/manifest.pb",
      "/ocap/data/held-back.json.gz",
      "/ocap/data/held-back.json",
    ]);
    expect(fetchMock.mock.calls[2][1]?.headers).toEqual({ Authorization: "Bearer synthetic-viewer-token" });
    expect(engine.endFrame()).toBe(9);
    const chat = engine.eventManager.getAll().filter((event): event is ChatEvent => event instanceof ChatEvent);
    expect(chat.map((event) => [event.frameNum, event.message])).toEqual([[3, "#login ********"], [4, "moving up"]]);
  });

  it("fails with the manifest's error when its JSON does not load either", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchMock = serveData({
      "/ocap/data/held-back/manifest.pb": heldBack,
      "/ocap/data/held-back.json.gz": heldBack,
    });

    const failure = open(new ApiClient("/ocap"));

    await expect(failure).rejects.toBeInstanceOf(ApiError);
    await expect(failure).rejects.toMatchObject({ status: 503, detail: "recording temporarily unavailable\n" });
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      "/ocap/data/held-back/manifest.pb",
      "/ocap/data/held-back.json.gz",
      "/ocap/data/held-back.json",
    ]);
  });
});
