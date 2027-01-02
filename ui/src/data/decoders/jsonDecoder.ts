import type { ArmaCoord } from "../../utils/coordinates";
import type {
  AliveState,
  ChunkData,
  EntityDef,
  EntityState,
  EntityType,
  EventDef,
  Manifest,
  MarkerDef,
  Side,
} from "../types";
import type { DecoderStrategy } from "./decoder.interface";
import {
  extractRadioPropagation,
  parseAcreSettingsPayload,
  parseTfarSettingsPayload,
} from "../radioPropagation";
import {
  extractMissionStructures,
  parseMissionStructurePayload,
  parseMissionStructureRemovedPayload,
  parseTerrainHideZonePayload,
} from "../missionStructures";
import {
  extractLaserTracks,
  parseLaserOffPayload,
  parseLaserStatePayload,
} from "../lasers";
import { parseWeatherPayload } from "../weather";
import { resolveMissionName } from "./missionName";

// ───────── Legacy JSON shape ─────────

/**
 * Raw entity as it appears in legacy JSON files.
 * Units have positions like [[pos, dir, alive, isInVehicle, name, isPlayer], ...]
 * Vehicles have positions like [[pos, dir, alive, crew, frames?], ...]
 */
interface RawJsonEntity {
  id: number;
  type: string; // "unit" | "vehicle"
  name: string;
  side: string; // "WEST" | "EAST" | "GUER" | "CIV"
  group?: string;
  isPlayer?: number; // 0 or 1
  playerUid?: string;
  startFrameNum: number;
  role?: string;
  class?: string; // vehicle class (or unit classname if present)
  className?: string;
  positions: unknown[][];
  framesFired?: Array<[number, number[]]>;
}

/**
 * Events in legacy JSON are arrays:
 * hit/killed: [frameNum, type, victimId, [causedById, weapon], distance]
 * connected/disconnected: [frameNum, type, unitName]
 * counter events: [frameNum, type, data[]]
 */
type RawJsonEvent = unknown[];

/**
 * Markers in legacy JSON are arrays:
 * [type, text, startFrame, endFrame, player, color, side(number), positions, size?, shape?, brush?]
 */
type RawJsonMarker = unknown[];

/** Top-level legacy JSON operation structure. */
interface RawJsonOperation {
  worldName: string;
  missionName: string;
  briefingName?: string;
  onLoadName?: string;
  missionAuthor?: string;
  endFrame: number;
  captureDelay: number;
  extensionVersion?: string;
  addonVersion?: string;
  serverVersion?: string;
  serverCommit?: string;
  entities?: RawJsonEntity[];
  events?: RawJsonEvent[];
  Markers?: RawJsonMarker[];
  times?: Array<{ frameNum: number; systemTimeUTC: string; date?: string; timeMultiplier?: number }>;
}

// ───────── Side index lookup ─────────

// Offset used in legacy JSON: arrSide = ["GLOBAL", "EAST", "WEST", "GUER", "CIV"]
// markerJSON[6] + 1 is the index into arrSide
const MARKER_SIDE_MAP: string[] = ["GLOBAL", "EAST", "WEST", "GUER", "CIV"];

// ───────── Conversion helpers ─────────

function hasFiniteCoords(pos: unknown): pos is number[] {
  return Array.isArray(pos) && pos.length >= 2 && Number.isFinite(pos[0]) && Number.isFinite(pos[1]);
}

function toArmaCoord(pos: number[]): ArmaCoord {
  return pos.length > 2 && Number.isFinite(pos[2]) ? [pos[0], pos[1], pos[2]] : [pos[0], pos[1]];
}

function mapEntityType(rawType: string): EntityType {
  switch (rawType) {
    case "unit":
      return "man";
    case "car":
      return "car";
    case "tank":
      return "tank";
    case "apc":
      return "apc";
    case "truck":
      return "truck";
    case "sea":
      return "ship";
    case "heli":
      return "heli";
    case "plane":
      return "plane";
    case "parachute":
      return "parachute";
    case "static-weapon":
      return "staticWeapon";
    case "static-mortar":
      return "staticMortar";
    default:
      return "unknown";
  }
}

function mapSide(rawSide: string): Side {
  switch (rawSide) {
    case "WEST":
      return "WEST";
    case "EAST":
      return "EAST";
    case "GUER":
    case "INDEPENDENT":
      return "GUER";
    case "CIV":
    case "CIVILIAN":
      return "CIV";
    case "VIRTUAL":
    case "LOGIC":
      return "VIRTUAL";
    default:
      return "CIV";
  }
}

function convertUnitPosition(frame: unknown[]): EntityState {
  const pos = frame[0] as number[];
  const dir = (frame[1] as number) ?? 0;
  const alive = (frame[2] as AliveState) ?? 1;
  // field[3] is 0 when not in vehicle, or the vehicle entity ID when in one
  const vehicleField = typeof frame[3] === "number" ? frame[3] : 0;
  const isInVehicle = vehicleField !== 0;
  const name = typeof frame[4] === "string" ? frame[4] : undefined;
  const isPlayerField = frame[5];
  const isPlayer =
    isPlayerField === 1 || isPlayerField === true
      ? true
      : isPlayerField === 0 || isPlayerField === false
        ? false
        : undefined;
  // field[6] is currentRole, field[7] is groupID, field[8] is side
  const groupName = typeof frame[7] === "string" ? frame[7] : undefined;
  const rawSide = typeof frame[8] === "string" ? frame[8] : undefined;
  const role = typeof frame[6] === "string" ? frame[6] : undefined;
  const state: EntityState = {
    position: toArmaCoord(pos),
    direction: dir,
    alive,
    isInVehicle,
    vehicleId: isInVehicle ? vehicleField : undefined,
    name: name || undefined,
  };
  if (isPlayer !== undefined) state.isPlayer = isPlayer;
  if (role) state.role = role;
  if (groupName) state.groupName = groupName;
  if (rawSide && rawSide !== "UNKNOWN") state.side = mapSide(rawSide);
  return state;
}

function convertVehiclePosition(frame: unknown[]): EntityState {
  const pos = frame[0] as number[];
  const dir = (frame[1] as number) ?? 0;
  const alive = (frame[2] as AliveState) ?? 1;
  const crewIds = Array.isArray(frame[3]) ? (frame[3] as number[]) : undefined;
  return {
    position: toArmaCoord(pos),
    direction: dir,
    alive,
    crewIds,
  };
}

function convertEntity(raw: RawJsonEntity): EntityDef {
  const isUnit = raw.type === "unit";
  const def: EntityDef = {
    id: raw.id,
    type: mapEntityType(isUnit ? raw.type : (raw.class ?? raw.type)),
    name: raw.name,
    side: mapSide(raw.side),
    groupName: raw.group ?? "",
    isPlayer: raw.isPlayer === 1,
    startFrame: raw.startFrameNum ?? 0,
    endFrame: 0, // JSON format doesn't have explicit endFrame per entity
    role: raw.role,
  };
  if (typeof raw.playerUid === "string" && raw.playerUid) def.playerUid = raw.playerUid;
  if (typeof raw.className === "string" && raw.className) {
    def.className = raw.className;
  } else if (isUnit && typeof raw.class === "string" && raw.class) {
    def.className = raw.class;
  }

  // Parse positions into EntityState array
  if (raw.positions && raw.positions.length > 0) {
    if (isUnit) {
      // Units: dense format — one position per frame. A row without finite
      // coordinates is a disconnected or unpositioned frame and stays a hole,
      // which playback treats as absent.
      def.endFrame = def.startFrame + raw.positions.length - 1;
      const positions: EntityState[] = new Array(raw.positions.length);
      raw.positions.forEach((frame, i) => {
        if (Array.isArray(frame) && hasFiniteCoords(frame[0])) positions[i] = convertUnitPosition(frame);
      });
      def.positions = positions;
    } else {
      // Vehicles: may use RLE format with [startFrame, endFrame] at index 4.
      // Each RLE entry covers a contiguous frame range with identical state.
      // Expand into one EntityState per frame to match the dense indexing
      // the playback engine expects (positions[relativeFrame]).
      const expanded: EntityState[] = [];
      for (const frame of raw.positions) {
        const state = convertVehiclePosition(frame);
        const frameRange = frame[4];
        if (Array.isArray(frameRange) && frameRange.length >= 2) {
          const rangeStart = frameRange[0] as number;
          const rangeEnd = frameRange[1] as number;
          for (let f = rangeStart; f <= rangeEnd; f++) {
            expanded.push(state);
          }
        } else {
          // Dense: single frame (no frame range field)
          expanded.push(state);
        }
      }
      def.positions = expanded;
      def.endFrame = def.startFrame + expanded.length - 1;
    }
  }

  // Convert framesFired: legacy format is [frameNum, [x, y]] or [frameNum, [x, y, z]]
  if (raw.framesFired && raw.framesFired.length > 0) {
    def.framesFired = raw.framesFired.map((ff) => {
      const frameNum = ff[0] as number;
      const coords = ff[1] as number[];
      const pos: ArmaCoord =
        coords.length >= 3 && coords[2] !== 0
          ? [coords[0], coords[1], coords[2]]
          : [coords[0], coords[1]];
      return [frameNum, pos];
    });
  }

  return def;
}

function convertEvent(raw: RawJsonEvent): EventDef | null {
  if (!Array.isArray(raw) || raw.length < 2) return null;

  const frameNum = raw[0] as number;
  const type = raw[1] as string;

  switch (type) {
    case "hit":
    case "killed": {
      const victimId = (raw[2] as number) ?? 0;
      const causedByInfo = raw[3] as [number, string] | undefined;
      const distance = (raw[4] as number) ?? 0;
      return {
        frameNum,
        type,
        victimId,
        causedById: causedByInfo?.[0] ?? 0,
        distance,
        weapon: causedByInfo?.[1] ?? "",
      };
    }
    case "connected":
    case "disconnected":
      return {
        frameNum,
        type,
        unitName: (raw[2] as string) ?? "",
      };
    case "respawnTickets":
    case "counterInit":
    case "counterSet":
      return {
        frameNum,
        type,
        data: Array.isArray(raw[2]) ? (raw[2] as number[]) : [],
      };
    case "endMission": {
      const endData = raw[2] as [string, string] | undefined;
      return {
        frameNum,
        type,
        side: endData?.[0] ?? "",
        message: endData?.[1] ?? "",
      };
    }
    case "generalEvent":
      return {
        frameNum,
        type,
        message: (raw[2] as string) ?? "",
      };
    case "capturedFlag": {
      // deprecated: [frameNum, "capturedFlag", [unitName, unitColor, objectPos, unitPos]]
      const capData = raw[2] as unknown[] | undefined;
      const capFlagPos = capData?.find((v): v is number[] => Array.isArray(v) && v.length >= 2 && typeof v[0] === "number") as number[] | undefined;
      return {
        frameNum,
        type,
        unitName: String(capData?.[0] ?? ""),
        objectType: "flag",
        position: capFlagPos ? [capFlagPos[0], capFlagPos[1]] as [number, number] : undefined,
      };
    }
    case "captured":
    case "contested": {
      // Extension format: [frameNum, "captured", [objectType, unitName, side, [posX, posY, posZ]]]
      const capData = raw[2] as unknown[] | undefined;
      const capPos = capData?.find((v): v is number[] => Array.isArray(v) && v.length >= 2 && typeof v[0] === "number") as number[] | undefined;
      const maybeSide = capData?.[2];
      return {
        frameNum,
        type,
        unitName: String(capData?.[1] ?? ""),
        objectType: String(capData?.[0] ?? ""),
        side: typeof maybeSide === "string" ? maybeSide : undefined,
        position: capPos ? [capPos[0], capPos[1]] as [number, number] : undefined,
      };
    }
    case "chat": {
      // [frameNum, "chat", message, fromName, channel]; copies written before
      // the sender was added end at the message.
      if (typeof raw[2] !== "string") return null;
      return {
        frameNum,
        type,
        message: raw[2],
        fromName: typeof raw[3] === "string" ? raw[3] : "",
        channel: typeof raw[4] === "string" ? raw[4] : "",
      };
    }
    case "terminalHackStarted":
    case "terminalHackCanceled": {
      // [frameNum, type, [unitName, unitColor, terminalColor, terminalID, ...]]
      const hackData = raw[2] as string[] | undefined;
      return {
        frameNum,
        type,
        unitName: hackData?.[0] ?? "",
      };
    }
    case "inventorySnapshot":
    case "medicalSnapshot":
    case "staminaSnapshot":
    case "radioSnapshot": {
      // Either a full snapshot or a diff against an earlier frame; both are keyed by unitId.
      const payload = raw[2];
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
      if (typeof (payload as { unitId?: unknown }).unitId !== "number") return null;
      return { frameNum, type, payload } as EventDef;
    }
    case "tfarSettings": {
      const payload = parseTfarSettingsPayload(raw[2]);
      if (!payload) return null;
      return { frameNum, type, payload };
    }
    case "acreSettings": {
      const payload = parseAcreSettingsPayload(raw[2]);
      if (!payload) return null;
      return { frameNum, type, payload };
    }
    case "serverFps": {
      const fps = (raw[2] as { fps?: unknown } | undefined)?.fps;
      if (typeof fps !== "number" || !Number.isFinite(fps) || fps < 0) return null;
      return { frameNum, type, fps };
    }
    case "weather": {
      const payload = parseWeatherPayload(raw[2]);
      if (!payload) return null;
      return { frameNum, type, payload };
    }
    case "missionStructure":
    case "missionStructures": {
      const structures = parseMissionStructurePayload(raw[2], frameNum);
      if (!structures) return null;
      return { frameNum, type: "missionStructure", structures };
    }
    case "missionStructureRemoved": {
      const removed = parseMissionStructureRemovedPayload(raw[2]);
      if (!removed) return null;
      return {
        frameNum,
        type: "missionStructureRemoved",
        structureId: removed.id,
        reason: removed.reason,
      };
    }
    case "terrainHideZone": {
      const zone = parseTerrainHideZonePayload(raw[2], frameNum);
      if (!zone) return null;
      return { frameNum, type: "terrainHideZone", zone };
    }
    case "laserState": {
      const parsed = parseLaserStatePayload(raw[2], frameNum);
      if (!parsed) return null;
      return {
        frameNum,
        type: "laserState",
        laserId: parsed.id,
        keyframe: parsed.keyframe,
      };
    }
    case "laserOff": {
      const parsed = parseLaserOffPayload(raw[2]);
      if (!parsed) return null;
      return {
        frameNum,
        type: "laserOff",
        laserId: parsed.id,
      };
    }
    case "explosion": {
      const payload = raw[2];
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
      const radius = (payload as { radius?: unknown }).radius;
      if (typeof radius !== "number" || !Number.isFinite(radius) || radius <= 0) return null;
      return { frameNum, type, payload } as EventDef;
    }
    case "radioTransmission": {
      const payload = raw[2];
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
      const frequency = (payload as { frequency?: unknown }).frequency;
      // A transmission with no frequency names no net, so it can neither be
      // grouped nor resolved to receivers.
      if (typeof frequency !== "number" || !Number.isFinite(frequency)) return null;
      return { frameNum, type, payload } as EventDef;
    }
    case "serviceEvent":
    case "staticWeapon": {
      const payload = raw[2];
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
      if (typeof (payload as { unitId?: unknown }).unitId !== "number") return null;
      return { frameNum, type, payload } as EventDef;
    }
    case "zeusEntity":
    case "zeusRemoteControl":
    case "zeusCamera":
    case "zeusPing": {
      const payload = raw[2];
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
      if (typeof (payload as { curatorId?: unknown }).curatorId !== "number") return null;
      return { frameNum, type, payload } as EventDef;
    }
    case "zeusModule": {
      const payload = raw[2];
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
      if (typeof (payload as { curatorId?: unknown }).curatorId !== "number") return null;
      if (typeof (payload as { displayName?: unknown }).displayName !== "string") return null;
      if (!(payload as { displayName: string }).displayName) return null;
      if (typeof (payload as { x?: unknown }).x !== "number") return null;
      if (typeof (payload as { y?: unknown }).y !== "number") return null;
      return { frameNum, type, payload } as EventDef;
    }
    default:
      // Unknown event types: skip
      return null;
  }
}

function convertMarker(raw: RawJsonMarker): MarkerDef | null {
  if (!Array.isArray(raw) || raw.length < 8) return null;

  const type = raw[0] as string;
  const text = raw[1] as string;
  const startFrame = raw[2] as number;
  const endFrame = raw[3] as number;
  const player = raw[4] as number;
  const color = raw[5] as string;
  const sideIndex = (raw[6] as number) + 1;
  const side = MARKER_SIDE_MAP[sideIndex] ?? "GLOBAL";
  const positions = raw[7] as Array<[number, ...unknown[]]>;

  let shape: MarkerDef["shape"] = "ICON";
  let brush: string | undefined;
  let size: [number, number] | undefined;

  if (raw.length > 8) {
    const rawSize = raw[8];
    if (Array.isArray(rawSize) && rawSize.length >= 2) {
      size = [rawSize[0] as number, rawSize[1] as number];
    }
  }
  if (raw.length > 9) {
    shape = (raw[9] as string as MarkerDef["shape"]) ?? "ICON";
  }
  if (raw.length > 10) {
    brush = raw[10] as string;
  }

  // Determine alpha from first position entry if available
  // Legacy marker positions: [frameNum, [x,y] or [x,y,z], direction?, alpha?, ...]
  const alpha = 1;

  const marker: MarkerDef = {
    shape,
    type,
    side,
    color,
    positions,
    player,
    alpha,
    startFrame,
    endFrame,
  };
  if (text) marker.text = text;
  if (size) marker.size = size;
  if (brush) marker.brush = brush;
  return marker;
}

// ───────── Public decoder ─────────

export class JsonDecoder implements DecoderStrategy {
  decodeManifest(buffer: ArrayBuffer): Manifest {
    const text = new TextDecoder().decode(buffer);
    const data: RawJsonOperation = JSON.parse(text);

    const entities: EntityDef[] = (data.entities ?? [])
      .filter((raw) => Boolean(raw?.type) || Boolean(raw?.name))
      .map(convertEntity);
    const radioExtracted = extractRadioPropagation(
      (data.events ?? [])
        .map(convertEvent)
        .filter((e): e is EventDef => e !== null),
    );
    const extractedStructures = extractMissionStructures(radioExtracted.events);
    const extractedLasers = extractLaserTracks(extractedStructures.events);
    const markers: MarkerDef[] = (data.Markers ?? [])
      .map(convertMarker)
      .filter((m): m is MarkerDef => m !== null);
    const times = (data.times ?? []).map((t) => ({
      frameNum: t.frameNum,
      systemTimeUtc: t.systemTimeUTC,
      date: t.date || undefined,
      timeMultiplier: t.timeMultiplier || undefined,
    }));

    return {
      version: 0,
      worldName: data.worldName ?? "",
      missionName: resolveMissionName(data.missionName, data.briefingName, data.onLoadName),
      missionAuthor: data.missionAuthor,
      endFrame: data.endFrame ?? 0,
      chunkSize: data.endFrame ?? 0,
      captureDelayMs: (data.captureDelay ?? 1) * 1000,
      chunkCount: 1,
      entities,
      events: extractedLasers.events,
      markers,
      times,
      extensionVersion: data.extensionVersion,
      addonVersion: data.addonVersion,
      serverVersion: data.serverVersion || undefined,
      serverCommit: data.serverCommit || undefined,
      radioPropagation: radioExtracted.radioPropagation,
      acrePropagation: radioExtracted.acrePropagation,
      missionStructures:
        extractedStructures.missionStructures.length > 0
          ? extractedStructures.missionStructures
          : undefined,
      terrainHideZones:
        extractedStructures.terrainHideZones.length > 0
          ? extractedStructures.terrainHideZones
          : undefined,
      lasers: extractedLasers.lasers.length > 0 ? extractedLasers.lasers : undefined,
    };
  }

  decodeChunk(_buffer: ArrayBuffer): ChunkData {
    throw new Error(
      "JSON decoder does not support chunked loading. " +
        "The entire operation is contained in the manifest.",
    );
  }

  /**
   * A JSON recording carries its player snapshots inline with every other
   * event, so there is no sidecar to read and nothing to add.
   */
  decodePlayerSnapshots(_buffer: ArrayBuffer): EventDef[] {
    return [];
  }
}
