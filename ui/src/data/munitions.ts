import {
  FRAME_FOREVER,
  type ExplosionPayload,
  type MarkerDef,
} from "./types";
import { parseMarkerPosition } from "../playback/markerManager";

export type MunitionCategory =
  | ""
  | "grenade"
  | "ugl"
  | "rocket"
  | "missile"
  | "mine"
  | "explosive"
  | "mortar"
  | "shell"
  | "bomb"
  | "explosive_ammo"
  | "non_explosive";

export interface MunitionACEFrag {
  enabled?: number;
  force?: number;
  skip?: number;
  metal?: number;
  charge?: number;
  gurneyC?: number;
  gurneyK?: number;
}

export interface MunitionEntry {
  ammo: string;
  displayName?: string;
  aliases?: string[];
  magazines?: string[];
  icons?: string[];
  category?: MunitionCategory;
  simulation?: string;
  submunition?: string;
  hit?: number;
  indirectHit?: number;
  indirectHitRange?: number;
  explosive?: number;
  caliber?: number;
  mineTrigger?: string;
  dangerRadiusHit?: number;
  suppressionRadiusHit?: number;
  aceFrag?: MunitionACEFrag;
  tags?: string[];
  mod?: string;
  modDir?: string;
  addons?: string[];
  coreRadius?: number;
  blastRadius?: number;
  fragRadius?: number;
}

export interface MunitionsFeatures {
  explosives: boolean;
  ballistics: boolean;
}

export interface BallisticEntry {
  ammo: string;
  displayName?: string;
  initSpeed: number;
  airFriction?: number;
  caliber?: number;
  subsonic?: boolean;
  simulation?: string;
  magazines?: string[];
  weapons?: string[];
  aliases?: string[];
}

export interface MunitionsCatalog {
  schemaVersion: number;
  generatedAt?: string;
  features?: MunitionsFeatures;
  sourceCount: number;
  munitionCount: number;
  ballisticCount?: number;
  munitions: MunitionEntry[];
  ballistics?: BallisticEntry[];
}

export interface DefaultRadii {
  coreRadius: number;
  blastRadius: number;
}

/**
 * Built-in Arma 3 fallback radii (metres) used when no catalog is configured
 * or when a munition has no catalog match.
 */
export const CATEGORY_DEFAULTS: Record<Exclude<MunitionCategory, "" | "non_explosive">, DefaultRadii> = {
  grenade: { coreRadius: 6, blastRadius: 15 },
  ugl: { coreRadius: 6, blastRadius: 15 },
  rocket: { coreRadius: 5, blastRadius: 13 },
  missile: { coreRadius: 8, blastRadius: 20 },
  mine: { coreRadius: 6, blastRadius: 16 },
  explosive: { coreRadius: 6, blastRadius: 20 },
  mortar: { coreRadius: 16, blastRadius: 38 },
  shell: { coreRadius: 20, blastRadius: 48 },
  bomb: { coreRadius: 28, blastRadius: 65 },
  explosive_ammo: { coreRadius: 4, blastRadius: 10 },
};

const PROJECTILE_MARKER_TYPES = new Set(["Minefield", "mil_triangle"]);
const DEDUP_FRAME_WINDOW = 3;
const DEDUP_DISTANCE_M = 100;

const NON_EXPLOSIVE_PATTERNS = [
  "smoke",
  "flare",
  "chemlight",
  "ir strobe",
  "flashbang",
  "stun",
  "m84",
  "m7a3",
  "cs gas",
  "tear gas",
  "lwircm",
  "chaff",
  "countermeasure",
  "decoy",
  "practice",
  "training",
  "dummy",
  "blank",
  "rdg-2",
  "rdg2",
  "grd-40",
  "grd40",
  "an-m8",
  "m18 smoke",
  "m83",
  "nsp-d",
  "nspd",
  "illumination",
  "illum",
];

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function roundTenths(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return 0;
  return Math.round(v * 10) / 10;
}

function normalizeNameKey(raw: string | undefined): string {
  if (!raw) return "";
  return raw.trim().replace(/\s+/g, " ").toLowerCase();
}

export function normalizeIconName(raw: string | undefined): string {
  if (!raw) return "";
  const cleaned = raw.trim().replace(/\\/g, "/");
  if (!cleaned) return "";
  const base = cleaned.slice(cleaned.lastIndexOf("/") + 1).toLowerCase();
  if (!base || base === ".") return "";
  return base.replace(/\.(paa|png|jpg|svg)$/, "");
}

function containsAny(haystack: string, needles: readonly string[]): boolean {
  for (const n of needles) {
    if (haystack.includes(n)) return true;
  }
  return false;
}

function isFragCategory(category: MunitionCategory, tags: readonly string[]): boolean {
  if (tags.includes("frag")) return true;
  if (category === "grenade" || category === "ugl" || category === "mortar") {
    return !tags.includes("heat");
  }
  if (category === "mine") {
    return !tags.includes("at");
  }
  return false;
}

/**
 * Compute effective outer blast radius and optional fragmentation radius (metres)
 * from core indirectHitRange and munition metadata. Mirrors internal/munitions
 * DeriveBlastRadii so server-compiled catalogs and client-side fallbacks agree.
 */
export function deriveBlastRadii(
  coreRadius: number,
  indirectHit: number,
  explosive: number,
  category: MunitionCategory,
  tags: readonly string[] = [],
  frag?: MunitionACEFrag,
): { blastRadius: number; fragRadius: number } {
  if (!Number.isFinite(coreRadius) || coreRadius <= 0) {
    return { blastRadius: 0, fragRadius: 0 };
  }

  let mult = 2.0;
  if (Number.isFinite(indirectHit) && indirectHit > 0) {
    mult = clamp(Math.sqrt(indirectHit / 2.5), 1.6, 3.5);
  }

  if (coreRadius > 20) {
    const taper = clamp(20 / coreRadius, 0.25, 1.0);
    mult = 1.35 + (mult - 1.35) * taper;
  }

  if (
    tags.includes("heat") &&
    !tags.includes("hedp") &&
    !tags.includes("he") &&
    !tags.includes("frag")
  ) {
    mult = Math.min(mult, 2.0);
  }

  if (explosive > 0 && explosive < 0.35 && indirectHit < 15) {
    mult = Math.min(mult, 1.8);
  }

  let blast = coreRadius * mult;
  let fragRadius = 0;

  if (
    frag &&
    !frag.skip &&
    ((frag.enabled ?? 0) > 0 || (frag.force ?? 0) > 0) &&
    (frag.metal ?? 0) > 0 &&
    (frag.charge ?? 0) > 0
  ) {
    const est = 6.0 * Math.pow(frag.charge!, 0.28) * Math.pow(frag.metal! / 100.0, 0.14);
    fragRadius = clamp(est, coreRadius * 1.5, 90);
  } else if (isFragCategory(category, tags) && indirectHit >= 5) {
    let minOuter = coreRadius * 2.3;
    if (category === "grenade" || category === "ugl") {
      minOuter = Math.max(minOuter, 15);
    }
    blast = Math.max(blast, minOuter);
  }

  if (fragRadius > blast) blast = fragRadius;
  if (blast < coreRadius) blast = coreRadius;

  return {
    blastRadius: roundTenths(blast),
    fragRadius: roundTenths(fragRadius),
  };
}

/**
 * Case-insensitive runtime index over an optional munitions catalog.
 */
export class MunitionsCatalogIndex {
  private readonly byAmmo = new Map<string, MunitionEntry>();
  private readonly byMagazine = new Map<string, MunitionEntry>();
  private readonly byName = new Map<string, MunitionEntry>();
  private readonly byIcon = new Map<string, MunitionEntry>();
  private readonly ballisticByAmmo = new Map<string, BallisticEntry>();
  private readonly ballisticByMag = new Map<string, BallisticEntry>();
  private readonly ballisticByWeapon = new Map<string, BallisticEntry>();
  private readonly ballisticByAlias = new Map<string, BallisticEntry>();
  readonly features: MunitionsFeatures;

  constructor(catalog: MunitionsCatalog | null | undefined) {
    this.features = {
      explosives: catalog?.features?.explosives ?? true,
      ballistics: catalog?.features?.ballistics ?? true,
    };

    for (const entry of catalog?.munitions ?? []) {
      const ammoKey = entry.ammo?.trim().toLowerCase();
      if (ammoKey) this.byAmmo.set(ammoKey, entry);

      for (const mag of entry.magazines ?? []) {
        const key = mag.trim().toLowerCase();
        if (key && !this.byMagazine.has(key)) this.byMagazine.set(key, entry);
      }

      const nameKey = normalizeNameKey(entry.displayName);
      if (nameKey && !this.byName.has(nameKey)) this.byName.set(nameKey, entry);

      for (const alias of entry.aliases ?? []) {
        const key = normalizeNameKey(alias);
        if (key && !this.byName.has(key)) this.byName.set(key, entry);
      }

      for (const icon of entry.icons ?? []) {
        const key = normalizeIconName(icon);
        if (key && !this.byIcon.has(key)) this.byIcon.set(key, entry);
      }
    }

    for (const b of catalog?.ballistics ?? []) {
      if (!Number.isFinite(b.initSpeed) || b.initSpeed <= 0) continue;
      const ammoKey = b.ammo?.trim().toLowerCase();
      if (ammoKey) this.ballisticByAmmo.set(ammoKey, b);

      for (const mag of b.magazines ?? []) {
        const key = mag.trim().toLowerCase();
        if (key && !this.ballisticByMag.has(key)) this.ballisticByMag.set(key, b);
      }

      for (const weap of b.weapons ?? []) {
        const key = weap.trim().toLowerCase();
        if (key && !this.ballisticByWeapon.has(key)) this.ballisticByWeapon.set(key, b);
      }

      const nameKey = normalizeNameKey(b.displayName);
      if (nameKey && !this.ballisticByAlias.has(nameKey)) this.ballisticByAlias.set(nameKey, b);

      for (const alias of b.aliases ?? []) {
        const key = normalizeNameKey(alias);
        if (key && !this.ballisticByAlias.has(key)) this.ballisticByAlias.set(key, b);
      }
    }
  }

  get size(): number {
    return this.byAmmo.size;
  }

  get ballisticSize(): number {
    return this.ballisticByAmmo.size;
  }

  resolveBallistic(
    weapon?: string,
    magazine?: string,
    ammo?: string,
    displayName?: string,
  ): BallisticEntry | undefined {
    if (this.ballisticByAmmo.size === 0) return undefined;

    const ammoKey = ammo?.trim().toLowerCase();
    if (ammoKey) {
      const hit = this.ballisticByAmmo.get(ammoKey);
      if (hit) return hit;
    }

    const magKey = magazine?.trim().toLowerCase();
    if (magKey) {
      const hit = this.ballisticByMag.get(magKey);
      if (hit) return hit;
    }

    const weapKey = weapon?.trim().toLowerCase();
    if (weapKey) {
      const hit = this.ballisticByWeapon.get(weapKey);
      if (hit) return hit;
    }

    const nameKey = normalizeNameKey(displayName);
    if (nameKey) {
      const hit = this.ballisticByAlias.get(nameKey);
      if (hit) return hit;
    }

    return undefined;
  }

  resolve(ammo?: string, displayOrMarkerText?: string, icon?: string): MunitionEntry | undefined {
    if (this.byAmmo.size === 0) return undefined;

    const ammoKey = ammo?.trim().toLowerCase();
    if (ammoKey) {
      const hit = this.byAmmo.get(ammoKey) ?? this.byMagazine.get(ammoKey);
      if (hit) return hit;
    }

    const text = displayOrMarkerText?.trim();
    if (text) {
      const lower = text.toLowerCase();
      const exact =
        this.byAmmo.get(lower) ??
        this.byMagazine.get(lower) ??
        this.byName.get(normalizeNameKey(text));
      if (exact) return exact;

      // Projectile markers often format labels as "<Weapon> - <Magazine>".
      const sep = text.lastIndexOf(" - ");
      if (sep >= 0) {
        const right = text.slice(sep + 3).trim();
        if (right) {
          const hit =
            this.byName.get(normalizeNameKey(right)) ??
            this.byMagazine.get(right.toLowerCase()) ??
            this.byAmmo.get(right.toLowerCase());
          if (hit) return hit;
        }
      }
    }

    const iconKey = normalizeIconName(icon);
    if (iconKey) {
      return this.byIcon.get(iconKey);
    }

    return undefined;
  }
}

function inferCategoryFromText(ammo: string, name: string): MunitionCategory {
  const combined = `${ammo} ${name}`.toLowerCase();
  if (containsAny(combined, ["satchel", "democharge", "demolition", "c4", "m112", "m183", "ied", "breach"])) {
    return "explosive";
  }
  if (containsAny(combined, ["mine", "claymore", "slam", "m18a1"])) {
    return "mine";
  }
  if (containsAny(combined, ["40mm", "vog25", "vog-25", "gp25", "gp-25", "m203", "m320", "m433", "m406", "g_40mm", "ugl"])) {
    return "ugl";
  }
  if (containsAny(combined, ["gbu", "mk82", "mk84", "fab_", "fab-", "kab_", "cbu", "bomb"])) {
    return "bomb";
  }
  if (containsAny(combined, ["mortar", "82mm", "81mm", "60mm"])) {
    return "mortar";
  }
  if (containsAny(combined, ["155mm", "152mm", "122mm", "105mm", "125mm", "120mm", "artillery", "howitzer"])) {
    return "shell";
  }
  if (containsAny(combined, ["hydra", "rpg", "maaws", "m72", "m136", "at4", "smaw", "rocket", "panzerfaust"])) {
    return "rocket";
  }
  if (containsAny(combined, ["hellfire", "agm-114", "agm114", "javelin", "tow", "atgm", "dagr", "9m113", "9m133", "missile"])) {
    return "missile";
  }
  if (containsAny(combined, ["grenade", "m67", "rgd", "rgn", "rgo", "f1"])) {
    return "grenade";
  }
  return "explosive_ammo";
}

/**
 * Enrich a recorded explosion payload using the optional munitions catalog.
 * Preserves recorded radius and power, computes an improved outer blast radius,
 * and substitutes a human-readable display name when the recording only stored
 * a raw CfgAmmo classname.
 */
export function resolveExplosionPayload(
  payload: ExplosionPayload,
  catalog?: MunitionsCatalogIndex | null,
): ExplosionPayload {
  const entry = catalog?.resolve(payload.ammo, payload.name);
  const coreRadius =
    Number.isFinite(payload.radius) && payload.radius > 0
      ? payload.radius
      : entry?.coreRadius ?? 0;

  if (coreRadius <= 0) return payload;

  const category: MunitionCategory =
    entry?.category && entry.category !== "non_explosive"
      ? entry.category
      : inferCategoryFromText(payload.ammo ?? "", payload.name ?? "");

  const power =
    Number.isFinite(payload.power) && payload.power > 0
      ? payload.power
      : entry?.indirectHit ?? 0;

  const { blastRadius } = deriveBlastRadii(
    coreRadius,
    power,
    entry?.explosive ?? 0,
    category,
    entry?.tags ?? [],
    entry?.aceFrag,
  );

  // Use catalog displayName when the event has no name or only its raw ammo class.
  const rawName = (payload.name ?? "").trim();
  const isRawClass =
    !rawName || rawName.toLowerCase() === (payload.ammo ?? "").trim().toLowerCase();
  const resolvedName =
    isRawClass && entry?.displayName && entry.displayName.toLowerCase() !== (payload.ammo ?? "").trim().toLowerCase()
      ? entry.displayName
      : payload.name;

  return {
    ...payload,
    name: resolvedName,
    radius: roundTenths(coreRadius),
    outerRadius: Math.max(roundTenths(coreRadius), blastRadius),
    category,
  };
}

/**
 * Fallback explosive classification for projectile/mine markers when no catalog
 * entry matches. Strictly excludes smoke, flares, countermeasures, and stun
 * grenades so non-explosive markers never produce blast circles.
 */
export function classifyMarkerFallback(
  markerType: string,
  markerText: string,
): { category: Exclude<MunitionCategory, "" | "non_explosive">; coreRadius: number; blastRadius: number } | null {
  const trimmed = markerText.trim();
  // Empty magazine side after "<Weapon> - " (e.g. aircraft countermeasures).
  if (trimmed.endsWith(" -") || trimmed.endsWith("-")) return null;

  const combined = `${markerType} ${trimmed}`.toLowerCase();
  if (containsAny(combined, NON_EXPLOSIVE_PATTERNS)) {
    return null;
  }

  let category: Exclude<MunitionCategory, "" | "non_explosive"> | null = null;

  if (containsAny(combined, ["m112", "c4", "satchel", "demolition", "demo charge", "democharge", "ied", "breach", "m183"])) {
    category = "explosive";
  } else if (markerType === "Minefield" || containsAny(combined, ["mine", "claymore", "slam", "m18a1"])) {
    category = "mine";
  } else if (containsAny(combined, ["40mm", "vog25", "vog-25", "gp-25", "gp25", "m203", "m320", "m433", "m406", "ugl"])) {
    category = "ugl";
  } else if (containsAny(combined, ["gbu", "mk82", "mk84", "fab-", "fab_", "kab-", "bomb"])) {
    category = "bomb";
  } else if (containsAny(combined, ["mortar", "82mm", "81mm", "60mm"])) {
    category = "mortar";
  } else if (containsAny(combined, ["155mm", "152mm", "122mm", "105mm", "artillery", "howitzer"])) {
    category = "shell";
  } else if (containsAny(combined, ["hydra", "rpg", "pg-7", "og-7", "tbg-7", "maaws", "m72", "m136", "at4", "smaw", "rocket", "panzerfaust"])) {
    category = "rocket";
  } else if (containsAny(combined, ["hellfire", "agm-114", "agm114", "javelin", "tow", "atgm", "dagr", "9m113", "9m133", "missile"])) {
    category = "missile";
  } else if (containsAny(combined, ["m67", "rgd", "rgn", "rgo", "f1", "frag", "hand grenade", "grenade"])) {
    category = "grenade";
  }

  if (!category) return null;
  const def = CATEGORY_DEFAULTS[category];
  return { category, coreRadius: def.coreRadius, blastRadius: def.blastRadius };
}

export interface DerivedMarkerExplosion {
  frameNum: number;
  payload: ExplosionPayload;
}

function isProjectileMarker(def: MarkerDef): boolean {
  if (def.shape !== "ICON" || def.side !== "GLOBAL") return false;
  return def.type.includes("magIcons") || PROJECTILE_MARKER_TYPES.has(def.type);
}

function markerDisplayLabel(text: string): string {
  const trimmed = text.trim();
  const sep = trimmed.lastIndexOf(" - ");
  if (sep >= 0) {
    const right = trimmed.slice(sep + 3).trim();
    if (right) return right;
  }
  return trimmed;
}

/**
 * Derive detonation events from explosive projectile/mine markers that ended
 * without a recorded explosion event nearby (covering older recordings without
 * native explosion events and placed explosives whose Explode EH did not fire).
 */
export function deriveMarkerExplosions(
  markers: readonly MarkerDef[],
  existing: ReadonlyArray<{ frameNum: number; payload: ExplosionPayload }>,
  catalog?: MunitionsCatalogIndex | null,
  getEntitySide?: (id: number) => string | undefined,
): DerivedMarkerExplosion[] {
  const derived: DerivedMarkerExplosion[] = [];

  for (const def of markers) {
    if (!isProjectileMarker(def)) continue;
    if (def.endFrame === FRAME_FOREVER || def.endFrame < 0) continue;
    if (def.positions.length === 0) continue;

    const last = parseMarkerPosition(def.positions[def.positions.length - 1]);
    const [x, y] = last.position;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;

    // Skip if a recorded explosion already covers this detonation.
    const alreadyRecorded = existing.some(
      (ev) =>
        Math.abs(ev.frameNum - def.endFrame) <= DEDUP_FRAME_WINDOW &&
        Math.hypot(ev.payload.x - x, ev.payload.y - y) <= DEDUP_DISTANCE_M,
    );
    if (alreadyRecorded) continue;

    const rawText = def.text ?? "";
    // Trailing empty magazine after "<Weapon> - " (e.g. countermeasures) is non-explosive.
    const trimmedText = rawText.trim();
    if (trimmedText.endsWith(" -") || trimmedText.endsWith("-")) continue;

    const entry = catalog?.resolve(undefined, rawText, def.type);
    if (entry?.category === "non_explosive") continue;

    let coreRadius: number;
    let outerRadius: number;
    let power = 0;
    let category: MunitionCategory;
    let ammo = "";
    let name = markerDisplayLabel(rawText);

    if (entry && (entry.coreRadius ?? 0) > 0) {
      coreRadius = entry.coreRadius!;
      outerRadius = entry.blastRadius ?? coreRadius;
      power = entry.indirectHit ?? 0;
      category = entry.category ?? "explosive_ammo";
      ammo = entry.ammo;
      if (entry.displayName) name = entry.displayName;
    } else {
      const fallback = classifyMarkerFallback(def.type, rawText);
      if (!fallback) continue;
      coreRadius = fallback.coreRadius;
      outerRadius = fallback.blastRadius;
      category = fallback.category;
    }

    const side = def.player >= 0 ? (getEntitySide?.(def.player) ?? "") : "";
    const source = category === "mine" || category === "explosive" ? "explosive" : "projectile";

    derived.push({
      frameNum: def.endFrame,
      payload: {
        x: Math.round(x),
        y: Math.round(y),
        ammo,
        name: name || def.type,
        radius: roundTenths(coreRadius),
        outerRadius: roundTenths(Math.max(coreRadius, outerRadius)),
        power: Math.round(power),
        firerId: def.player,
        vehicleId: -1,
        side,
        source,
        category,
      },
    });
  }

  return derived;
}
