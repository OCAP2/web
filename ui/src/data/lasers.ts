import {
  FRAME_FOREVER,
  type ActiveLaser,
  type EventDef,
  type LaserKeyframe,
  type LaserTrack,
  type Side,
} from "./types";

function parseVec3(raw: unknown): [number, number, number] | null {
  if (!Array.isArray(raw) || raw.length < 2) return null;
  const x = Number(raw[0]);
  const y = Number(raw[1]);
  const z = raw.length >= 3 ? Number(raw[2]) : 0;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return [x, y, z];
}

function parseObject(raw: unknown): Record<string, unknown> | null {
  let candidate = raw;
  if (typeof candidate === "string") {
    try {
      candidate = JSON.parse(candidate);
    } catch {
      return null;
    }
  }
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return null;
  }
  return candidate as Record<string, unknown>;
}

function normalizeLaserSide(raw: unknown): Side | undefined {
  if (typeof raw !== "string") return undefined;
  switch (raw.trim().toUpperCase()) {
    case "WEST":
    case "BLUFOR":
      return "WEST";
    case "EAST":
    case "OPFOR":
      return "EAST";
    case "GUER":
    case "INDEPENDENT":
    case "IND":
      return "GUER";
    case "CIV":
    case "CIVILIAN":
      return "CIV";
    case "VIRTUAL":
    case "LOGIC":
      return "VIRTUAL";
    default:
      return undefined;
  }
}

export function parseLaserStatePayload(
  raw: unknown,
  frameNum: number,
): { id: number; keyframe: LaserKeyframe } | null {
  const obj = parseObject(raw);
  if (!obj) return null;

  const id = Number(obj.id);
  if (!Number.isInteger(id) || id < 0) return null;

  const sourcePos = parseVec3(obj.src);
  const targetPos = parseVec3(obj.tgt);
  if (!sourcePos || !targetPos) return null;

  const keyframe: LaserKeyframe = {
    frameNum: Math.max(0, Math.floor(frameNum)),
    sourcePos,
    targetPos,
  };

  if (obj.emitterId !== undefined && obj.emitterId !== null) {
    const emitterId = Number(obj.emitterId);
    if (Number.isInteger(emitterId) && emitterId >= 0) {
      keyframe.emitterId = emitterId;
    }
  }

  if (obj.code !== undefined && obj.code !== null) {
    const code = Number(obj.code);
    if (Number.isInteger(code) && code > 0) {
      keyframe.code = code;
    }
  }

  const side = normalizeLaserSide(obj.side);
  if (side) keyframe.side = side;

  return { id, keyframe };
}

export function parseLaserOffPayload(raw: unknown): { id: number } | null {
  const obj = parseObject(raw);
  if (!obj) return null;

  const id = Number(obj.id);
  if (!Number.isInteger(id) || id < 0) return null;
  return { id };
}

/**
 * Extract laser designator tracks from decoded recording events into compact
 * per-beam timelines, stripping `laserState` and `laserOff` metadata events
 * from the visible combat event list.
 */
export function extractLaserTracks(events: EventDef[]): {
  events: EventDef[];
  lasers: LaserTrack[];
} {
  const activeById = new Map<number, LaserTrack>();
  const finished: LaserTrack[] = [];
  const kept: EventDef[] = [];

  for (const ev of events) {
    if (ev.type === "laserState") {
      let track = activeById.get(ev.laserId);
      if (!track) {
        track = {
          id: ev.laserId,
          emitterId: ev.keyframe.emitterId,
          side: ev.keyframe.side,
          code: ev.keyframe.code,
          startFrame: ev.keyframe.frameNum,
          endFrame: FRAME_FOREVER,
          keyframes: [ev.keyframe],
        };
        activeById.set(ev.laserId, track);
      } else {
        const last = track.keyframes[track.keyframes.length - 1];
        if (last && last.frameNum === ev.keyframe.frameNum) {
          track.keyframes[track.keyframes.length - 1] = ev.keyframe;
        } else {
          track.keyframes.push(ev.keyframe);
        }
        if (ev.keyframe.frameNum < track.startFrame) {
          track.startFrame = ev.keyframe.frameNum;
        }
        if (track.emitterId === undefined && ev.keyframe.emitterId !== undefined) {
          track.emitterId = ev.keyframe.emitterId;
        }
        if (track.side === undefined && ev.keyframe.side !== undefined) {
          track.side = ev.keyframe.side;
        }
        if (track.code === undefined && ev.keyframe.code !== undefined) {
          track.code = ev.keyframe.code;
        }
      }
      continue;
    }

    if (ev.type === "laserOff") {
      const track = activeById.get(ev.laserId);
      if (track) {
        track.endFrame = Math.max(track.startFrame, ev.frameNum);
        finished.push(track);
        activeById.delete(ev.laserId);
      }
      continue;
    }

    kept.push(ev);
  }

  const lasers = [...finished, ...activeById.values()];
  for (const track of lasers) {
    if (track.keyframes.length > 1) {
      track.keyframes.sort((a, b) => a.frameNum - b.frameNum);
      track.startFrame = track.keyframes[0].frameNum;
    }
  }
  lasers.sort((a, b) => a.startFrame - b.startFrame || a.id - b.id);

  return { events: kept, lasers };
}

/**
 * Sample every laser designator active at `frameNum`, using the latest recorded
 * keyframe at or before `frameNum` (zero-order hold matching the addon's
 * delta-compressed state stream).
 */
export function sampleActiveLasers(
  lasers: readonly LaserTrack[],
  frameNum: number,
): ActiveLaser[] {
  if (lasers.length === 0) return [];
  const active: ActiveLaser[] = [];

  for (const track of lasers) {
    if (frameNum < track.startFrame) continue;
    if (track.endFrame !== FRAME_FOREVER && frameNum >= track.endFrame) continue;
    const kfs = track.keyframes;
    if (kfs.length === 0) continue;

    // Binary search for the last keyframe with kf.frameNum <= frameNum.
    let lo = 0;
    let hi = kfs.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (kfs[mid].frameNum <= frameNum) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    const kf = kfs[lo];
    active.push({
      id: track.id,
      emitterId: kf.emitterId ?? track.emitterId,
      side: kf.side ?? track.side,
      code: kf.code ?? track.code,
      sourcePos: kf.sourcePos,
      targetPos: kf.targetPos,
    });
  }

  return active;
}

/** Format a compact map label for an active laser target. */
export function formatLaserLabel(code?: number, emitterName?: string): string {
  const cleanName = emitterName?.trim() ?? "";
  const prefix = code && code > 0 ? `LASER ${code}` : "LASER";
  return cleanName ? `${prefix} - ${cleanName}` : prefix;
}
