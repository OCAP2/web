import {
  FRAME_FOREVER,
  type EventDef,
  type MissionStructureDef,
  type TerrainHideZoneDef,
} from "./types";

/** Bitmask constants matching Arma 3 ModuleHideTerrainObjects_F #filter. */
export const TERRAIN_HIDE_BUILDING = 1;
export const TERRAIN_HIDE_WALL = 2;
export const TERRAIN_HIDE_VEGETATION = 4;
export const TERRAIN_HIDE_MISC = 8;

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

export function parseTerrainHideZonePayload(
  raw: unknown,
  frameNum: number,
): TerrainHideZoneDef | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.pos) || obj.pos.length < 2) return null;
  const x = Number(obj.pos[0]);
  const y = Number(obj.pos[1]);
  const a = Number(obj.a);
  const b = Number(obj.b);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) {
    return null;
  }
  const rawAngle = Number(obj.angle ?? 0);
  const angle = Number.isFinite(rawAngle) ? rawAngle : 0;
  const rawFilter = Number(obj.filter ?? 15);
  const filter = Number.isFinite(rawFilter) ? Math.trunc(rawFilter) : 15;
  if (filter <= 0) return null;
  return {
    frameNum: Math.max(0, frameNum),
    pos: [x, y],
    a,
    b,
    angle,
    rect: obj.rect === true,
    filter,
    hide: obj.hide !== false,
  };
}

/**
 * Build a stable change-detection signature for a terrain hide-zone list,
 * covering every field that affects zone geometry, filtering, or hide/show state.
 */
export function terrainHideZonesSignature(zones: readonly TerrainHideZoneDef[]): string {
  return zones
    .map(
      (z) =>
        `${z.frameNum}:${z.pos[0]},${z.pos[1]}:${z.a}x${z.b}:${z.angle}:${z.rect ? 1 : 0}:${z.filter}:${z.hide ? 1 : 0}`,
    )
    .join("|");
}

/**
 * Evaluate whether a baked terrain object at Arma world position (x, y)
 * belonging to `categoryMask` is hidden by active terrainHideZone entries.
 * Zones are applied in order so a later Zeus "Show" (`hide: false`) overrides
 * an earlier hide zone.
 */
export function isPointHiddenByZones(
  x: number,
  y: number,
  categoryMask: number,
  zones: readonly TerrainHideZoneDef[],
): boolean {
  let hidden = false;
  for (let i = 0; i < zones.length; i++) {
    const z = zones[i];
    if ((z.filter & categoryMask) === 0) continue;
    const dx = x - z.pos[0];
    const dy = y - z.pos[1];
    const maxR = Math.max(z.a, z.b) * (z.rect ? 1.42 : 1.0);
    if (Math.abs(dx) > maxR || Math.abs(dy) > maxR) continue;
    let lx = dx;
    let ly = dy;
    if (z.angle !== 0) {
      const rad = (z.angle * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      lx = dx * cos - dy * sin;
      ly = dx * sin + dy * cos;
    }
    const inside = z.rect
      ? Math.abs(lx) <= z.a && Math.abs(ly) <= z.b
      : (lx * lx) / (z.a * z.a) + (ly * ly) / (z.b * z.b) <= 1;
    if (inside) {
      hidden = z.hide;
    }
  }
  return hidden;
}

/**
 * Extract mission-placed and Zeus-placed static structures and terrain hide
 * zones from decoded recording events into compact timeline arrays, joining
 * any removal or destruction events onto `endFrame`. Strips those metadata
 * events from the visible combat event list.
 */
export function extractMissionStructures(events: EventDef[]): {
  events: EventDef[];
  missionStructures: MissionStructureDef[];
  terrainHideZones: TerrainHideZoneDef[];
} {
  const byId = new Map<number, MissionStructureDef>();
  const terrainHideZones: TerrainHideZoneDef[] = [];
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
    if (ev.type === "terrainHideZone") {
      terrainHideZones.push(ev.zone);
      continue;
    }
    kept.push(ev);
  }

  terrainHideZones.sort((a, b) => a.frameNum - b.frameNum);

  return {
    events: kept,
    missionStructures: Array.from(byId.values()),
    terrainHideZones,
  };
}
