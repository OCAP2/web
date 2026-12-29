import { FRAME_FOREVER, type EventDef, type MissionStructureDef } from "./types";

function parseVec3(raw: unknown): [number, number, number] | null {
  if (!Array.isArray(raw) || raw.length < 3) return null;
  const x = Number(raw[0]);
  const y = Number(raw[1]);
  const z = Number(raw[2]);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return [x, y, z];
}

function normalizeModelPath(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.trim().replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
}

export function parseMissionStructureItem(
  raw: unknown,
  frameNum: number,
): MissionStructureDef | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = Number(obj.id);
  if (!Number.isFinite(id) || id < 0) return null;
  const pos = parseVec3(obj.pos);
  if (!pos) return null;

  const dir = parseVec3(obj.dir) ?? [0, 1, 0];
  const up = parseVec3(obj.up) ?? [0, 0, 1];
  const className = typeof obj.class === "string" ? obj.class.trim() : "";
  const model = normalizeModelPath(obj.model);
  if (!className && !model) return null;

  const rawScale = Number(obj.scale ?? 1);
  const scale = Number.isFinite(rawScale) && rawScale >= 0.05 && rawScale <= 50 ? rawScale : 1;

  const bboxMin = parseVec3(obj.bboxMin) ?? undefined;
  const bboxMax = parseVec3(obj.bboxMax) ?? undefined;

  return {
    id,
    className,
    model,
    positionASL: pos,
    vectorDir: dir,
    vectorUp: up,
    scale,
    bboxMin,
    bboxMax,
    startFrame: Math.max(0, frameNum),
    endFrame: FRAME_FOREVER,
  };
}

export function parseMissionStructurePayload(
  raw: unknown,
  frameNum: number,
): MissionStructureDef[] | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (Array.isArray(obj.structures)) {
    const out: MissionStructureDef[] = [];
    for (const item of obj.structures) {
      const parsed = parseMissionStructureItem(item, frameNum);
      if (parsed) out.push(parsed);
    }
    return out.length > 0 ? out : null;
  }
  const single = parseMissionStructureItem(obj, frameNum);
  return single ? [single] : null;
}

export function parseMissionStructureRemovedPayload(
  raw: unknown,
): { id: number; reason: "deleted" | "destroyed" } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = Number(obj.id);
  if (!Number.isFinite(id) || id < 0) return null;
  const reason = obj.reason === "destroyed" ? "destroyed" : "deleted";
  return { id, reason };
}

/**
 * Extract mission-placed and Zeus-placed static structures from decoded
 * recording events into a compact timeline array, joining any removal or
 * destruction events onto `endFrame`. Strips those metadata events from the
 * visible combat event list.
 */
export function extractMissionStructures(events: EventDef[]): {
  events: EventDef[];
  missionStructures: MissionStructureDef[];
} {
  const byId = new Map<number, MissionStructureDef>();
  const kept: EventDef[] = [];

  for (const ev of events) {
    if (ev.type === "missionStructure") {
      for (const item of ev.structures) {
        if (!byId.has(item.id)) {
          byId.set(item.id, { ...item });
        }
      }
      continue;
    }
    if (ev.type === "missionStructureRemoved") {
      const existing = byId.get(ev.structureId);
      if (existing && existing.endFrame === FRAME_FOREVER) {
        existing.endFrame = ev.frameNum;
        existing.removedReason = ev.reason;
      }
      continue;
    }
    kept.push(ev);
  }

  return {
    events: kept,
    missionStructures: Array.from(byId.values()),
  };
}
