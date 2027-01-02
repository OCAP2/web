import type { Manifest, Recording, WorldConfig } from "../../data/types";
import type { ApiClient } from "../../data/apiClient";
import { JsonDecoder } from "../../data/decoders/jsonDecoder";
import { ProtobufDecoder } from "../../data/decoders/protobufDecoder";
import { ProtobufDecoderV2 } from "../../data/decoders/protobufDecoderV2";
import { ChunkManager } from "../../data/chunkManager";
import type { PlaybackEngine } from "../../playback/engine";
import type { MarkerManager } from "../../playback/markerManager";

export interface LoadResult {
  worldConfig: WorldConfig;
  missionName: string;
  recordingId: string;
  recordingFilename: string;
  extensionVersion?: string;
  addonVersion?: string;
  serverVersion?: string;
  serverCommit?: string;
}

export async function loadRecording(
  api: ApiClient,
  engine: PlaybackEngine,
  markerManager: MarkerManager,
  rec: Recording,
  onWorldResolved?: (world: WorldConfig) => void,
): Promise<LoadResult> {
  const munitionsPromise =
    typeof api.getMunitionsCatalog === "function"
      ? api.getMunitionsCatalog().catch(() => null)
      : Promise.resolve(null);

  const [world, munitionsCatalog] = await Promise.all([
    api.getWorldConfig(rec.worldName),
    munitionsPromise,
  ]);

  // Notify caller so the renderer can be initialized before
  // engine.loadRecording triggers snapshot effects.
  onWorldResolved?.(world);
  engine.setWorldConfig(world);
  engine.setMunitionsCatalog?.(munitionsCatalog);

  const filename = rec.filename ?? String(rec.id);
  let manifest: Manifest;
  if (rec.storageFormat === "protobuf") {
    manifest = await loadProtobuf(api, engine, filename, rec.schemaVersion ?? 1);
  } else {
    manifest = await fetchJson(api, filename);
    engine.loadRecording(manifest);
  }

  markerManager.loadMarkers(manifest.markers, (id) => {
    const entity = engine.entityManager.getEntity(id);
    return entity?.name ?? null;
  });

  return {
    worldConfig: world,
    missionName: rec.missionName,
    recordingId: rec.id,
    recordingFilename: filename,
    extensionVersion: manifest.extensionVersion,
    addonVersion: manifest.addonVersion,
    serverVersion: manifest.serverVersion ?? rec.serverVersion,
    serverCommit: manifest.serverCommit ?? rec.serverCommit,
  };
}

/**
 * Fetches and decodes a recording's v1 JSON: the `.json.gz`, or the plain
 * `.json` when that does not load, the order the server reads them in. The
 * server checks each for #login passwords and serves it on its own, so a
 * `.json` still plays when the `.json.gz` beside it is damaged or held back.
 * When neither loads, the `.json.gz`'s error stands.
 */
async function fetchJson(api: ApiClient, filename: string): Promise<Manifest> {
  const decoder = new JsonDecoder();
  try {
    return decoder.decodeManifest(await api.getRecordingData(filename));
  } catch (err) {
    let manifest: Manifest;
    try {
      manifest = decoder.decodeManifest(await api.getRecordingPlainData(filename));
    } catch (plainErr) {
      console.warn(`The .json of recording "${filename}" did not load either:`, plainErr);
      throw err;
    }
    console.warn(`Playing recording "${filename}" from its .json; its .json.gz did not load:`, err);
    return manifest;
  }
}

/**
 * Loads a protobuf recording, its chunks on demand. The server checks each
 * format of a recording for #login passwords and serves it on its own, holding
 * back one it cannot check. A protobuf that does not load plays from the v1
 * JSON instead: the source a converted recording keeps, or the copy of a
 * streamed one, which the server exports on request when there is none. When
 * that fails too, the protobuf's error stands.
 */
async function loadProtobuf(
  api: ApiClient,
  engine: PlaybackEngine,
  filename: string,
  schemaVersion: number,
): Promise<Manifest> {
  const decoder = schemaVersion >= 2 ? new ProtobufDecoderV2() : new ProtobufDecoder();
  const chunkMgr = new ChunkManager(decoder, api);
  let manifest: Manifest;
  try {
    manifest = await chunkMgr.loadManifest(filename);
    await chunkMgr.loadChunk(0);
  } catch (err) {
    let copy: Manifest;
    try {
      copy = await fetchJson(api, filename);
    } catch (copyErr) {
      console.warn(`The JSON of recording "${filename}" did not load either:`, copyErr);
      throw err;
    }
    console.warn(`Playing recording "${filename}" from its JSON; its protobuf did not load:`, err);
    engine.loadRecording(copy);
    return copy;
  }
  engine.loadRecording(manifest, chunkMgr);
  return manifest;
}
