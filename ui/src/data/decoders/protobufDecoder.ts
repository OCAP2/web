import type { ArmaCoord } from "../../utils/coordinates";
import {
  FRAME_FOREVER,
  type AliveState,
  type ChunkData,
  type EntityDef as AppEntityDef,
  type EntityState as AppEntityState,
  type EntityType,
  type EventDef,
  type Manifest as AppManifest,
  type MarkerDef as AppMarkerDef,
  type Side,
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
import {
  Manifest as PbManifest,
  Chunk as PbChunk,
  PlayerSnapshotSeries as PbPlayerSnapshotSeries,
  EntityType as PbEntityType,
  Side as PbSide,
  type EntityDef as PbEntityDef,
  type EntityState as PbEntityState,
  type Event as PbEvent,
  type MarkerDef as PbMarkerDef,
  type MarkerPosition as PbMarkerPosition,
} from "./generated/ocap.pb";

// ───────── Enum mapping ─────────

const ENTITY_SIDE_MAP: Record<number, Side> = {
  [PbSide.SIDE_WEST]: "WEST",
  [PbSide.SIDE_EAST]: "EAST",
  [PbSide.SIDE_GUER]: "GUER",
  [PbSide.SIDE_CIV]: "CIV",
};

const MARKER_SIDE_MAP: Record<number, string> = {
  ...ENTITY_SIDE_MAP,
  [PbSide.SIDE_GLOBAL]: "GLOBAL",
};

function mapVehicleClass(vehicleClass: string): EntityType {
  switch (vehicleClass) {
    case "car": return "car";
    case "tank": return "tank";
    case "apc": return "apc";
    case "truck": return "truck";
    case "sea": return "ship";
    case "heli": return "heli";
    case "plane": return "plane";
    case "parachute": return "parachute";
    case "static-weapon": return "staticWeapon";
    case "static-mortar": return "staticMortar";
    default: return "unknown";
  }
}

/** Map a raw side string (from per-frame protobuf field) to the canonical Side type. */
function mapSideString(raw: string): Side {
  switch (raw) {
    case "WEST": return "WEST";
    case "EAST": return "EAST";
    case "GUER":
    case "INDEPENDENT": return "GUER";
    case "CIV":
    case "CIVILIAN": return "CIV";
    case "VIRTUAL":
    case "LOGIC": return "VIRTUAL";
    default: return "CIV";
  }
}

// ───────── Conversion helpers ─────────

function convertEntityDef(pb: PbEntityDef): AppEntityDef {
  let entityType: EntityType;
  if (pb.type === PbEntityType.ENTITY_TYPE_UNIT) {
    entityType = "man";
  } else if (pb.type === PbEntityType.ENTITY_TYPE_VEHICLE && pb.vehicleClass) {
    entityType = mapVehicleClass(pb.vehicleClass);
  } else {
    entityType = "unknown";
  }

  const def: AppEntityDef = {
    id: pb.id,
    type: entityType,
    name: pb.name,
    side: ENTITY_SIDE_MAP[pb.side] ?? "CIV",
    groupName: pb.groupName,
    isPlayer: pb.isPlayer,
    startFrame: pb.startFrame,
    endFrame: pb.endFrame,
  };
  if (pb.playerUid) def.playerUid = pb.playerUid;
  if (pb.role) def.role = pb.role;
  if (pb.framesFired.length > 0) {
    def.framesFired = pb.framesFired.map((ff) => [
      ff.frameNum,
      (ff.posZ !== 0 ? [ff.posX, ff.posY, ff.posZ] : [ff.posX, ff.posY]) as ArmaCoord,
    ]);
  }
  return def;
}

function convertEntityState(pb: PbEntityState, playerControlRecorded: boolean): AppEntityState {
  const state: AppEntityState = {
    position: [pb.posX, pb.posY, pb.posZ] as ArmaCoord,
    direction: pb.direction,
    alive: (pb.alive & 0x3) as AliveState,
  };
  if (pb.name) state.name = pb.name;
  if (pb.crewIds.length > 0) state.crewIds = [...pb.crewIds];
  if (pb.vehicleId) state.vehicleId = pb.vehicleId;
  if (pb.isInVehicle) state.isInVehicle = pb.isInVehicle;
  if (pb.isPlayer) state.isPlayer = true;
  else if (playerControlRecorded && !pb.playerFlagMissing) state.isPlayer = false;
  if (pb.groupName) state.groupName = pb.groupName;
  if (pb.side && pb.side !== "UNKNOWN") state.side = mapSideString(pb.side);
  return state;
}

export function convertEvent(pb: PbEvent): EventDef | null {
  const { frameNum, type } = pb;

  switch (type) {
    case "hit":
    case "killed":
      return {
        frameNum,
        type,
        victimId: pb.targetId,
        causedById: pb.sourceId,
        distance: pb.distance,
        weapon: pb.weapon,
      };
    case "connected":
    case "disconnected":
      return { frameNum, type, unitName: pb.message };
    case "respawnTickets":
    case "counterInit":
    case "counterSet":
      return {
        frameNum,
        type,
        data: pb.message ? pb.message.split(",").map(Number) : [],
      };
    case "endMission":
      return {
        frameNum,
        type,
        side: pb.side,
        message: pb.message,
      };
    case "generalEvent":
      return { frameNum, type, message: pb.message };
    case "inventorySnapshot":
    case "medicalSnapshot":
    case "staminaSnapshot":
    case "radioSnapshot": {
      try {
        // Either a full snapshot or a diff against an earlier frame; both are keyed by unitId.
        const payload = JSON.parse(pb.message);
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
        if (typeof payload.unitId !== "number") return null;
        return { frameNum, type, payload } as EventDef;
      } catch {
        return null;
      }
    }
    case "tfarSettings": {
      try {
        const payload = parseTfarSettingsPayload(JSON.parse(pb.message));
        if (!payload) return null;
        return { frameNum, type, payload };
      } catch {
        return null;
      }
    }
    case "acreSettings": {
      try {
        const payload = parseAcreSettingsPayload(JSON.parse(pb.message));
        if (!payload) return null;
        return { frameNum, type, payload };
      } catch {
        return null;
      }
    }
    case "missionStructure":
    case "missionStructures": {
      try {
        const structures = parseMissionStructurePayload(JSON.parse(pb.message), frameNum);
        if (!structures) return null;
        return { frameNum, type: "missionStructure", structures };
      } catch {
        return null;
      }
    }
    case "missionStructureRemoved": {
      try {
        const removed = parseMissionStructureRemovedPayload(JSON.parse(pb.message));
        if (!removed) return null;
        return {
          frameNum,
          type: "missionStructureRemoved",
          structureId: removed.id,
          reason: removed.reason,
        };
      } catch {
        return null;
      }
    }
    case "terrainHideZone": {
      try {
        const zone = parseTerrainHideZonePayload(JSON.parse(pb.message), frameNum);
        if (!zone) return null;
        return { frameNum, type: "terrainHideZone", zone };
      } catch {
        return null;
      }
    }
    case "laserState": {
      const parsed = parseLaserStatePayload(pb.message, frameNum);
      if (!parsed) return null;
      return {
        frameNum,
        type: "laserState",
        laserId: parsed.id,
        keyframe: parsed.keyframe,
      };
    }
    case "laserOff": {
      const parsed = parseLaserOffPayload(pb.message);
      if (!parsed) return null;
      return {
        frameNum,
        type: "laserOff",
        laserId: parsed.id,
      };
    }
    case "serverFps": {
      try {
        const payload = JSON.parse(pb.message) as { fps?: unknown };
        if (typeof payload?.fps !== "number" || !Number.isFinite(payload.fps) || payload.fps < 0) return null;
        return { frameNum, type, fps: payload.fps };
      } catch {
        return null;
      }
    }
    case "weather": {
      try {
        const payload = parseWeatherPayload(JSON.parse(pb.message));
        if (!payload) return null;
        return { frameNum, type, payload };
      } catch {
        return null;
      }
    }
    case "explosion": {
      try {
        const payload = JSON.parse(pb.message);
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
        if (typeof payload.radius !== "number" || !Number.isFinite(payload.radius) || payload.radius <= 0) return null;
        return { frameNum, type, payload } as EventDef;
      } catch {
        return null;
      }
    }
    case "radioTransmission": {
      try {
        const payload = JSON.parse(pb.message);
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
        if (typeof payload.frequency !== "number" || !Number.isFinite(payload.frequency)) return null;
        return { frameNum, type, payload } as EventDef;
      } catch {
        return null;
      }
    }
    case "serviceEvent":
    case "staticWeapon": {
      try {
        const payload = JSON.parse(pb.message);
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
        if (typeof payload.unitId !== "number") return null;
        return { frameNum, type, payload } as EventDef;
      } catch {
        return null;
      }
    }
    case "zeusEntity":
    case "zeusRemoteControl":
    case "zeusCamera":
    case "zeusPing": {
      try {
        const payload = JSON.parse(pb.message);
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
        if (typeof payload.curatorId !== "number") return null;
        return { frameNum, type, payload } as EventDef;
      } catch {
        return null;
      }
    }
    case "zeusModule": {
      try {
        const payload = JSON.parse(pb.message);
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
        if (typeof payload.curatorId !== "number") return null;
        if (typeof payload.displayName !== "string" || !payload.displayName) return null;
        if (typeof payload.x !== "number" || typeof payload.y !== "number") return null;
        return { frameNum, type, payload } as EventDef;
      } catch {
        return null;
      }
    }
    case "capturedFlag":
      return {
        frameNum,
        type,
        objectType: pb.objectType || "flag",
        unitName: pb.unitName || "",
        position: pb.posX || pb.posY ? [pb.posX, pb.posY] as [number, number] : undefined,
      };
    case "captured":
    case "contested":
      return {
        frameNum,
        type,
        objectType: pb.objectType || "",
        unitName: pb.unitName || "",
        side: pb.side || undefined,
        position: pb.posX || pb.posY ? [pb.posX, pb.posY] as [number, number] : undefined,
      };
    case "terminalHackStarted":
    case "terminalHackCanceled":
      return { frameNum, type, unitName: pb.message };
    case "chat": {
      // Conversion carries the fields as JSON. Recordings converted before it
      // did hold only the channel and are skipped.
      try {
        const payload = JSON.parse(pb.message) as { message?: unknown; fromName?: unknown; channel?: unknown } | null;
        if (!payload || typeof payload.message !== "string") return null;
        return {
          frameNum,
          type,
          message: payload.message,
          fromName: typeof payload.fromName === "string" ? payload.fromName : "",
          channel: typeof payload.channel === "string" ? payload.channel : "",
        };
      } catch {
        return null;
      }
    }
    default:
      return null;
  }
}

function convertMarkerPosition(pb: PbMarkerPosition): [number, ...any] {
  // Output JSON-style format: [frame, pos, dir, alpha, text, color, size, type, brush]
  // so markerManager.parseMarkerPosition handles both JSON and protobuf identically.
  const pos: any[] = [pb.frameNum];

  if (pb.lineCoords.length > 0) {
    // Convert flat lineCoords to nested [[x1,y1], [x2,y2], ...]
    const points: number[][] = [];
    for (let i = 0; i < pb.lineCoords.length - 1; i += 2) {
      points.push([pb.lineCoords[i], pb.lineCoords[i + 1]]);
    }
    pos.push(points);
  } else {
    pos.push([pb.posX, pb.posY, pb.posZ]);
  }

  pos.push(pb.direction, pb.alpha);

  // Append style overrides if any field is non-default
  if (pb.text || pb.color || pb.type || pb.brush || pb.size.length > 0) {
    pos.push(pb.text);
    pos.push(pb.color);
    pos.push(pb.size.length >= 2 ? [pb.size[0], pb.size[1]] : undefined);
    pos.push(pb.type);
    pos.push(pb.brush);
  }

  return pos as [number, ...any];
}

function convertMarkerDef(pb: PbMarkerDef): AppMarkerDef {
  const positions = pb.positions.map(convertMarkerPosition);
  const alpha = pb.positions.length > 0 ? pb.positions[0].alpha : 1;
  const side = MARKER_SIDE_MAP[pb.side] ?? String(pb.side);

  const marker: AppMarkerDef = {
    shape: (pb.shape || "ICON") as AppMarkerDef["shape"],
    type: pb.type,
    side,
    color: pb.color,
    positions,
    player: pb.playerId,
    alpha,
    startFrame: pb.startFrame,
    endFrame: pb.endFrame === 0 ? FRAME_FOREVER : pb.endFrame,
  };
  if (pb.text) marker.text = pb.text;
  if (pb.size.length >= 2) marker.size = [pb.size[0], pb.size[1]];
  if (pb.brush) marker.brush = pb.brush;
  return marker;
}

// ───────── Public decoder ─────────

export class ProtobufDecoder implements DecoderStrategy {
  private readonly playerControlRecorded = new Set<number>();

  decodeManifest(buffer: ArrayBuffer): AppManifest {
    const pb = PbManifest.decode(new Uint8Array(buffer));
    this.playerControlRecorded.clear();
    for (const raw of pb.entities) {
      if (raw.playerControlRecorded) this.playerControlRecorded.add(raw.id);
    }
    const radioExtracted = extractRadioPropagation(
      pb.events.map(convertEvent).filter((e): e is EventDef => e !== null),
    );
    const extractedStructures = extractMissionStructures(radioExtracted.events);
    const extractedLasers = extractLaserTracks(extractedStructures.events);

    return {
      version: pb.version,
      worldName: pb.worldName,
      missionName: pb.missionName,
      endFrame: pb.endFrame,
      chunkSize: pb.chunkSize,
      captureDelayMs: pb.captureDelayMs,
      chunkCount: pb.chunkCount,
      entities: pb.entities
        .filter((raw) => Boolean(raw.name) || raw.type !== PbEntityType.ENTITY_TYPE_UNKNOWN)
        .map(convertEntityDef),
      events: extractedLasers.events,
      markers: pb.markers.map(convertMarkerDef),
      times: pb.times.map((t) => ({
        frameNum: t.frameNum,
        systemTimeUtc: t.systemTimeUtc,
        date: t.date || undefined,
        timeMultiplier: t.timeMultiplier || undefined,
      })),
      extensionVersion: pb.extensionVersion || undefined,
      addonVersion: pb.addonVersion || undefined,
      serverVersion: pb.serverVersion || undefined,
      serverCommit: pb.serverCommit || undefined,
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
      snapshotUnitIds: pb.snapshotUnitIds,
    };
  }

  /**
   * Decode one player's snapshot sidecar (snapshots/<unitId>.pb). The events are
   * the same shape the manifest carries, so they go through convertEvent
   * unchanged and the diff chain rebuilds exactly as it does for a recording
   * that still keeps its snapshots in the manifest.
   */
  decodePlayerSnapshots(buffer: ArrayBuffer): EventDef[] {
    const pb = PbPlayerSnapshotSeries.decode(new Uint8Array(buffer));
    return pb.events.map(convertEvent).filter((e): e is EventDef => e !== null);
  }

  decodeChunk(buffer: ArrayBuffer): ChunkData {
    const pb = PbChunk.decode(new Uint8Array(buffer));

    const entities = new Map<number, AppEntityState[]>();
    for (const frame of pb.frames) {
      const idx = frame.frameNum - pb.startFrame;
      for (const raw of frame.entities) {
        if (raw.positionMissing) continue;
        let arr = entities.get(raw.entityId);
        if (!arr) {
          arr = new Array(pb.frameCount);
          entities.set(raw.entityId, arr);
        }
        arr[idx] = convertEntityState(raw, this.playerControlRecorded.has(raw.entityId));
      }
    }

    return { entities };
  }
}
