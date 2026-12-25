import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { loadRecording } from "../loadRecording";
import type { Recording, WorldConfig, Manifest } from "../../../data/types";
import { ApiError, type ApiClient } from "../../../data/apiClient";
import type { PlaybackEngine } from "../../../playback/engine";
import type { MarkerManager } from "../../../playback/markerManager";
import { ChunkManager } from "../../../data/chunkManager";
import { JsonDecoder } from "../../../data/decoders/jsonDecoder";
import { ProtobufDecoder } from "../../../data/decoders/protobufDecoder";
import { ProtobufDecoderV2 } from "../../../data/decoders/protobufDecoderV2";

// ─── Mock modules ───

// We need mocks that act as constructors.
// vi.mock returns a factory whose replacement must be usable with `new`.

const mockChunkMgr = {
  loadManifest: vi.fn(),
  loadChunk: vi.fn(),
};

vi.mock("../../../data/chunkManager", () => {
  return {
    ChunkManager: vi.fn().mockImplementation(function () {
      return mockChunkMgr;
    }),
  };
});

const mockJsonDecoder = {
  decodeManifest: vi.fn(),
};

vi.mock("../../../data/decoders/jsonDecoder", () => {
  return {
    JsonDecoder: vi.fn().mockImplementation(function () {
      return mockJsonDecoder;
    }),
  };
});

vi.mock("../../../data/decoders/protobufDecoder", () => {
  return {
    ProtobufDecoder: vi.fn().mockImplementation(function () {
      return {};
    }),
  };
});

vi.mock("../../../data/decoders/protobufDecoderV2", () => {
  return {
    ProtobufDecoderV2: vi.fn().mockImplementation(function () {
      return {};
    }),
  };
});

// ─── Helpers ───

function makeWorldConfig(overrides: Partial<WorldConfig> = {}): WorldConfig {
  return {
    worldName: "Altis",
    worldSize: 30720,
    maxZoom: 6,
    minZoom: 0,
    ...overrides,
  };
}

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
    extensionVersion: "1.2.3",
    addonVersion: "4.5.6",
    ...overrides,
  };
}

function makeRecording(overrides: Partial<Recording> = {}): Recording {
  return {
    id: "42",
    worldName: "Altis",
    missionName: "Test Mission",
    missionDuration: 3600,
    date: "2024-01-15",
    filename: "test-recording",
    ...overrides,
  };
}

/** What the server answers for a .json.gz it could not check. */
const gzipHeldBack = new ApiError(
  "GET /data/test-recording.json.gz failed: 503 Service Unavailable — recording temporarily unavailable",
  503,
  "Service Unavailable",
  "recording temporarily unavailable",
);

/** Most recordings have no plain .json. */
const noPlainJson = new ApiError("GET /data/test-recording.json failed: 404 Not Found", 404, "Not Found");

function makeMockApi(worldConfig: WorldConfig, recordingData?: ArrayBuffer): ApiClient {
  return {
    getWorldConfig: vi.fn().mockResolvedValue(worldConfig),
    getRecordingData: vi.fn().mockResolvedValue(recordingData ?? new ArrayBuffer(0)),
    getRecordingPlainData: vi.fn().mockRejectedValue(noPlainJson),
  } as unknown as ApiClient;
}

function makeMockEngine(): PlaybackEngine {
  return {
    loadRecording: vi.fn(),
    setWorldConfig: vi.fn(),
    entityManager: {
      getEntity: vi.fn().mockReturnValue(null),
    },
  } as unknown as PlaybackEngine;
}

function makeMockMarkerManager(): MarkerManager {
  return {
    loadMarkers: vi.fn(),
  } as unknown as MarkerManager;
}

// ─── Tests ───

describe("loadRecording", () => {
  let world: WorldConfig;
  let api: ApiClient;
  let engine: PlaybackEngine;
  let markerManager: MarkerManager;

  beforeEach(() => {
    vi.clearAllMocks();

    world = makeWorldConfig();
    api = makeMockApi(world);
    engine = makeMockEngine();
    markerManager = makeMockMarkerManager();
  });

  // ─── JSON path ───

  describe("JSON storage format", () => {
    it("fetches world config and recording data", async () => {
      const manifest = makeManifest();
      mockJsonDecoder.decodeManifest.mockReturnValue(manifest);

      const rec = makeRecording({ storageFormat: "json" });
      await loadRecording(api, engine, markerManager, rec);

      expect(api.getWorldConfig).toHaveBeenCalledWith("Altis");
      expect(api.getRecordingData).toHaveBeenCalledWith("test-recording");
      expect(api.getRecordingPlainData).not.toHaveBeenCalled();
    });

    it("falls back to a null munitions catalog when the catalog request rejects", async () => {
      const manifest = makeManifest();
      mockJsonDecoder.decodeManifest.mockReturnValue(manifest);
      const setMunitionsCatalog = vi.fn();
      (engine as unknown as { setMunitionsCatalog: typeof setMunitionsCatalog }).setMunitionsCatalog = setMunitionsCatalog;
      (api as unknown as { getMunitionsCatalog: () => Promise<unknown> }).getMunitionsCatalog = vi
        .fn()
        .mockRejectedValue(new Error("munitions endpoint unavailable"));

      const rec = makeRecording({ storageFormat: "json" });
      await loadRecording(api, engine, markerManager, rec);

      expect(setMunitionsCatalog).toHaveBeenCalledWith(null);
      expect(engine.loadRecording).toHaveBeenCalledWith(manifest);
    });

    it("creates a JsonDecoder and decodes the manifest", async () => {
      const manifest = makeManifest();
      mockJsonDecoder.decodeManifest.mockReturnValue(manifest);

      const rec = makeRecording({ storageFormat: "json" });
      await loadRecording(api, engine, markerManager, rec);

      expect(JsonDecoder).toHaveBeenCalledOnce();
      expect(mockJsonDecoder.decodeManifest).toHaveBeenCalledOnce();
    });

    it("calls engine.loadRecording with manifest (no chunkManager)", async () => {
      const manifest = makeManifest();
      mockJsonDecoder.decodeManifest.mockReturnValue(manifest);

      const rec = makeRecording({ storageFormat: "json" });
      await loadRecording(api, engine, markerManager, rec);

      expect(engine.loadRecording).toHaveBeenCalledWith(manifest);
    });

    it("loads markers with entity name lookup", async () => {
      const manifest = makeManifest({
        markers: [
          {
            shape: "ICON",
            type: "mil_dot",
            side: "WEST",
            color: "#0000ff",
            positions: [[0, 100, 200, 0, 0, 1]],
            player: 1,
            alpha: 1,
            startFrame: 0,
            endFrame: 99,
          },
        ],
      });
      mockJsonDecoder.decodeManifest.mockReturnValue(manifest);

      const mockEntity = { name: "Player1" };
      (engine.entityManager.getEntity as ReturnType<typeof vi.fn>).mockReturnValue(mockEntity);

      const rec = makeRecording({ storageFormat: "json" });
      await loadRecording(api, engine, markerManager, rec);

      expect(markerManager.loadMarkers).toHaveBeenCalledOnce();
      const [markers, nameLookup] = (markerManager.loadMarkers as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(markers).toBe(manifest.markers);

      // Test the name lookup function
      const name = nameLookup(1);
      expect(name).toBe("Player1");
      expect(engine.entityManager.getEntity).toHaveBeenCalledWith(1);
    });

    it("name lookup returns null for missing entity", async () => {
      const manifest = makeManifest();
      mockJsonDecoder.decodeManifest.mockReturnValue(manifest);

      (engine.entityManager.getEntity as ReturnType<typeof vi.fn>).mockReturnValue(null);

      const rec = makeRecording({ storageFormat: "json" });
      await loadRecording(api, engine, markerManager, rec);

      const [, nameLookup] = (markerManager.loadMarkers as ReturnType<typeof vi.fn>).mock.calls[0];
      const name = nameLookup(999);
      expect(name).toBeNull();
    });

    it("returns correct LoadResult", async () => {
      const manifest = makeManifest({
        extensionVersion: "1.2.3",
        addonVersion: "4.5.6",
      });
      mockJsonDecoder.decodeManifest.mockReturnValue(manifest);

      const rec = makeRecording({
        id: "42",
        missionName: "Test Mission",
        filename: "test-recording",
      });
      const result = await loadRecording(api, engine, markerManager, rec);

      expect(result).toEqual({
        worldConfig: world,
        missionName: "Test Mission",
        recordingId: "42",
        recordingFilename: "test-recording",
        extensionVersion: "1.2.3",
        addonVersion: "4.5.6",
      });
    });

    it("uses String(rec.id) when filename is undefined", async () => {
      const manifest = makeManifest();
      mockJsonDecoder.decodeManifest.mockReturnValue(manifest);

      const rec = makeRecording({ filename: undefined });
      const result = await loadRecording(api, engine, markerManager, rec);

      expect(api.getRecordingData).toHaveBeenCalledWith("42");
      expect(result.recordingFilename).toBe("42");
    });

    it("handles undefined storageFormat (defaults to JSON path)", async () => {
      const manifest = makeManifest();
      mockJsonDecoder.decodeManifest.mockReturnValue(manifest);

      const rec = makeRecording({ storageFormat: undefined });
      await loadRecording(api, engine, markerManager, rec);

      expect(JsonDecoder).toHaveBeenCalledOnce();
      expect(api.getRecordingData).toHaveBeenCalled();
    });

    describe("when the .json.gz does not load", () => {
      const json = makeRecording({ storageFormat: "json" });
      let warn: ReturnType<typeof vi.spyOn>;

      beforeEach(() => {
        warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      });
      afterEach(() => {
        warn.mockRestore();
      });

      it("plays the plain .json", async () => {
        const plain = new Uint8Array([7]).buffer;
        const manifest = makeManifest({ missionName: "From .json" });
        vi.mocked(api.getRecordingData).mockRejectedValueOnce(gzipHeldBack);
        vi.mocked(api.getRecordingPlainData).mockResolvedValueOnce(plain);
        mockJsonDecoder.decodeManifest.mockReturnValueOnce(manifest);

        await loadRecording(api, engine, markerManager, json);

        expect(api.getRecordingPlainData).toHaveBeenCalledWith("test-recording");
        expect(mockJsonDecoder.decodeManifest.mock.calls).toEqual([[plain]]);
        expect(vi.mocked(engine.loadRecording).mock.calls).toEqual([[manifest]]);
        expect(vi.mocked(markerManager.loadMarkers).mock.calls[0][0]).toBe(manifest.markers);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('"test-recording" from its .json'), gzipHeldBack);
      });

      it("plays the plain .json when the .json.gz does not decode", async () => {
        const broken = new SyntaxError("Unexpected end of JSON input");
        const manifest = makeManifest({ missionName: "From .json" });
        vi.mocked(api.getRecordingPlainData).mockResolvedValueOnce(new ArrayBuffer(1));
        mockJsonDecoder.decodeManifest
          .mockImplementationOnce(() => {
            throw broken;
          })
          .mockReturnValueOnce(manifest);

        await loadRecording(api, engine, markerManager, json);

        expect(vi.mocked(engine.loadRecording).mock.calls).toEqual([[manifest]]);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('"test-recording"'), broken);
      });

      it("fails with the .json.gz's error when the plain .json does not load either", async () => {
        vi.mocked(api.getRecordingData).mockRejectedValueOnce(gzipHeldBack);

        await expect(loadRecording(api, engine, markerManager, json)).rejects.toBe(gzipHeldBack);

        expect(api.getRecordingPlainData).toHaveBeenCalledWith("test-recording");
        expect(engine.loadRecording).not.toHaveBeenCalled();
        expect(markerManager.loadMarkers).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('"test-recording"'), noPlainJson);
      });
    });
  });

  // ─── Protobuf path ───

  describe("protobuf storage format", () => {
    it.each([undefined, 1, 2])("selects the decoder for schema version %s", async (schemaVersion) => {
      const manifest = makeManifest({ version: schemaVersion ?? 1 });
      mockChunkMgr.loadManifest.mockResolvedValue(manifest);
      mockChunkMgr.loadChunk.mockResolvedValue(undefined);

      await loadRecording(api, engine, markerManager, makeRecording({
        storageFormat: "protobuf",
        schemaVersion,
      }));

      const selected = schemaVersion === 2 ? ProtobufDecoderV2 : ProtobufDecoder;
      const other = schemaVersion === 2 ? ProtobufDecoder : ProtobufDecoderV2;
      expect(selected).toHaveBeenCalledOnce();
      expect(other).not.toHaveBeenCalled();
      expect(ChunkManager).toHaveBeenCalledWith(vi.mocked(selected).mock.results[0].value, api);
      expect(mockChunkMgr.loadChunk).toHaveBeenCalledWith(0);
      expect(engine.loadRecording).toHaveBeenCalledWith(manifest, mockChunkMgr);
    });

    it("creates ProtobufDecoder and ChunkManager", async () => {
      const manifest = makeManifest();
      mockChunkMgr.loadManifest.mockResolvedValue(manifest);
      mockChunkMgr.loadChunk.mockResolvedValue(undefined);

      const rec = makeRecording({ storageFormat: "protobuf" });
      await loadRecording(api, engine, markerManager, rec);

      expect(ProtobufDecoder).toHaveBeenCalledOnce();
      expect(ChunkManager).toHaveBeenCalledOnce();
    });

    it("loads manifest and chunk 0 via ChunkManager", async () => {
      const manifest = makeManifest();
      mockChunkMgr.loadManifest.mockResolvedValue(manifest);
      mockChunkMgr.loadChunk.mockResolvedValue(undefined);

      const rec = makeRecording({ storageFormat: "protobuf", filename: "my-recording" });
      await loadRecording(api, engine, markerManager, rec);

      expect(mockChunkMgr.loadManifest).toHaveBeenCalledWith("my-recording");
      expect(mockChunkMgr.loadChunk).toHaveBeenCalledWith(0);
    });

    it("calls engine.loadRecording with manifest and chunkManager", async () => {
      const manifest = makeManifest();
      mockChunkMgr.loadManifest.mockResolvedValue(manifest);
      mockChunkMgr.loadChunk.mockResolvedValue(undefined);

      const rec = makeRecording({ storageFormat: "protobuf" });
      await loadRecording(api, engine, markerManager, rec);

      expect(engine.loadRecording).toHaveBeenCalledWith(manifest, mockChunkMgr);
    });

    it("returns correct LoadResult for protobuf path", async () => {
      const manifest = makeManifest({
        extensionVersion: "2.0.0",
        addonVersion: "3.0.0",
      });
      mockChunkMgr.loadManifest.mockResolvedValue(manifest);
      mockChunkMgr.loadChunk.mockResolvedValue(undefined);

      const rec = makeRecording({ storageFormat: "protobuf" });
      const result = await loadRecording(api, engine, markerManager, rec);

      expect(result).toEqual({
        worldConfig: world,
        missionName: "Test Mission",
        recordingId: "42",
        recordingFilename: "test-recording",
        extensionVersion: "2.0.0",
        addonVersion: "3.0.0",
      });
    });
  });

  // ─── Protobuf that does not load ───

  describe("protobuf that does not load", () => {
    const heldBack = new ApiError(
      "GET /data/test-recording/manifest.pb failed: 503 Service Unavailable — recording temporarily unavailable",
      503,
      "Service Unavailable",
      "recording temporarily unavailable",
    );
    const protobuf = makeRecording({ storageFormat: "protobuf", schemaVersion: 2 });
    let warn: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    });
    afterEach(() => {
      warn.mockRestore();
    });

    it("plays the recording from its JSON when the manifest is held back", async () => {
      const json = makeManifest({ extensionVersion: "json", addonVersion: "json" });
      mockChunkMgr.loadManifest.mockRejectedValueOnce(heldBack);
      mockJsonDecoder.decodeManifest.mockReturnValueOnce(json);

      const result = await loadRecording(api, engine, markerManager, protobuf);

      expect(api.getRecordingData).toHaveBeenCalledWith("test-recording");
      expect(mockChunkMgr.loadChunk).not.toHaveBeenCalled();
      expect(vi.mocked(engine.loadRecording).mock.calls).toEqual([[json]]);
      expect(vi.mocked(markerManager.loadMarkers).mock.calls[0][0]).toBe(json.markers);
      expect(result).toMatchObject({ recordingFilename: "test-recording", extensionVersion: "json", addonVersion: "json" });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('"test-recording"'), heldBack);
    });

    it("plays the recording from its JSON when the first chunk does not load", async () => {
      const json = makeManifest({ missionName: "From JSON" });
      mockChunkMgr.loadManifest.mockResolvedValueOnce(makeManifest());
      mockChunkMgr.loadChunk.mockRejectedValueOnce(new Error("chunk 0 failed"));
      mockJsonDecoder.decodeManifest.mockReturnValueOnce(json);

      await loadRecording(api, engine, markerManager, protobuf);

      expect(mockChunkMgr.loadChunk).toHaveBeenCalledWith(0);
      expect(vi.mocked(engine.loadRecording).mock.calls).toEqual([[json]]);
    });

    it("plays the recording from its plain .json when the .json.gz is held back too", async () => {
      const plain = new Uint8Array([7]).buffer;
      const json = makeManifest({ missionName: "From .json" });
      mockChunkMgr.loadManifest.mockRejectedValueOnce(heldBack);
      vi.mocked(api.getRecordingData).mockRejectedValueOnce(gzipHeldBack);
      vi.mocked(api.getRecordingPlainData).mockResolvedValueOnce(plain);
      mockJsonDecoder.decodeManifest.mockReturnValueOnce(json);

      await loadRecording(api, engine, markerManager, protobuf);

      expect(api.getRecordingPlainData).toHaveBeenCalledWith("test-recording");
      expect(mockJsonDecoder.decodeManifest.mock.calls).toEqual([[plain]]);
      expect(vi.mocked(engine.loadRecording).mock.calls).toEqual([[json]]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("its protobuf did not load"), heldBack);
    });

    it("fails with the protobuf's error when the JSON does not load either", async () => {
      const missing = new ApiError("GET /data/test-recording.json.gz failed: 404 Not Found", 404, "Not Found");
      mockChunkMgr.loadManifest.mockRejectedValueOnce(heldBack);
      vi.mocked(api.getRecordingData).mockRejectedValueOnce(missing);

      await expect(loadRecording(api, engine, markerManager, protobuf)).rejects.toBe(heldBack);

      expect(api.getRecordingPlainData).toHaveBeenCalledWith("test-recording");
      expect(engine.loadRecording).not.toHaveBeenCalled();
      expect(markerManager.loadMarkers).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('"test-recording"'), missing);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('"test-recording"'), noPlainJson);
    });

    it("fails with the protobuf's error when the JSON does not decode", async () => {
      mockChunkMgr.loadManifest.mockRejectedValueOnce(heldBack);
      mockJsonDecoder.decodeManifest.mockImplementationOnce(() => {
        throw new SyntaxError("Unexpected end of JSON input");
      });

      await expect(loadRecording(api, engine, markerManager, protobuf)).rejects.toBe(heldBack);

      expect(engine.loadRecording).not.toHaveBeenCalled();
    });
  });

  // ─── onWorldResolved callback ───

  describe("onWorldResolved callback", () => {
    it("calls onWorldResolved with world config before loading", async () => {
      const manifest = makeManifest();
      mockJsonDecoder.decodeManifest.mockReturnValue(manifest);

      const onWorldResolved = vi.fn();
      const rec = makeRecording();
      await loadRecording(api, engine, markerManager, rec, onWorldResolved);

      expect(onWorldResolved).toHaveBeenCalledWith(world);
    });

    it("works without onWorldResolved callback (optional)", async () => {
      const manifest = makeManifest();
      mockJsonDecoder.decodeManifest.mockReturnValue(manifest);

      const rec = makeRecording();
      // Should not throw when onWorldResolved is undefined
      const result = await loadRecording(api, engine, markerManager, rec);
      expect(result.worldConfig).toEqual(world);
    });
  });

  // ─── Manifest version fields ───

  describe("version fields", () => {
    it("returns undefined extensionVersion when manifest has none", async () => {
      const manifest = makeManifest({
        extensionVersion: undefined,
        addonVersion: undefined,
      });
      mockJsonDecoder.decodeManifest.mockReturnValue(manifest);

      const rec = makeRecording();
      const result = await loadRecording(api, engine, markerManager, rec);

      expect(result.extensionVersion).toBeUndefined();
      expect(result.addonVersion).toBeUndefined();
    });
  });
});
