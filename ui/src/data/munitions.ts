import type { ExplosionPayload } from "./types";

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
  magazineSpeeds?: Record<string, number>;
  weaponSpeeds?: Record<string, number>;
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
 * Compute effective muzzle velocity (m/s) for a ballistic entry given optional
 * weapon and magazine classnames, applying per-magazine overrides and Arma 3
 * CfgWeapons initSpeed semantics (positive = override, negative = multiplier).
 */
export function effectiveBallisticSpeed(
  entry: BallisticEntry,
  weapon?: string,
  magazine?: string,
): number {
  let speed = entry.initSpeed;
  const magKey = normalizeNameKey(magazine);
  if (magKey && entry.magazineSpeeds) {
    const magSpeed = entry.magazineSpeeds[magKey];
    if (typeof magSpeed === "number" && Number.isFinite(magSpeed) && magSpeed > 0) {
      speed = magSpeed;
    }
  }
  const weapKey = normalizeNameKey(weapon);
  if (weapKey && entry.weaponSpeeds) {
    const weapSpeed = entry.weaponSpeeds[weapKey];
    if (typeof weapSpeed === "number" && Number.isFinite(weapSpeed) && weapSpeed !== 0) {
      if (weapSpeed > 0) {
        return roundTenths(weapSpeed);
      }
      return roundTenths(speed * -weapSpeed);
    }
  }
  return roundTenths(speed);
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
  private readonly ballisticEntriesByWeapon = new Map<string, Set<BallisticEntry>>();
  private readonly ballisticByAlias = new Map<string, BallisticEntry>();
  readonly features: MunitionsFeatures;

  constructor(catalog: MunitionsCatalog | null | undefined) {
    this.features = {
      explosives: catalog?.features?.explosives ?? true,
      ballistics: catalog?.features?.ballistics ?? true,
    };

    for (const entry of catalog?.munitions ?? []) {
      const ammoKey = entry.ammo.trim().toLowerCase();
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
      const ammoKey = b.ammo.trim().toLowerCase();
      if (ammoKey) this.ballisticByAmmo.set(ammoKey, b);

      for (const mag of b.magazines ?? []) {
        const key = mag.trim().toLowerCase();
        if (key && !this.ballisticByMag.has(key)) this.ballisticByMag.set(key, b);
      }

      for (const weap of b.weapons ?? []) {
        const key = weap.trim().toLowerCase();
        if (!key) continue;
        if (!this.ballisticByWeapon.has(key)) this.ballisticByWeapon.set(key, b);
        let set = this.ballisticEntriesByWeapon.get(key);
        if (!set) {
          set = new Set();
          this.ballisticEntriesByWeapon.set(key, set);
        }
        set.add(b);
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

  /**
   * Whether the catalog links `magazineClass` to a ballistic ammo entry that
   * `weaponClass` can fire. Prevents an unrelated loaded magazine (such as a
   * pistol, UGL, or launcher round) from overriding a primary rifle's speed.
   */
  isMagazineCompatibleWithWeapon(weaponClass?: string, magazineClass?: string): boolean {
    const weapKey = weaponClass?.trim().toLowerCase();
    const magKey = magazineClass?.trim().toLowerCase();
    if (!weapKey || !magKey) return false;
    const entries = this.ballisticEntriesByWeapon.get(weapKey);
    if (!entries) return false;
    const magEntry = this.ballisticByMag.get(magKey);
    return !!magEntry && entries.has(magEntry);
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
      const hit =
        this.ballisticByMag.get(magKey) ??
        this.ballisticByAlias.get(normalizeNameKey(magazine));
      if (hit) return hit;
    }

    const weapKey = weapon?.trim().toLowerCase();
    if (weapKey) {
      const hit =
        this.ballisticByWeapon.get(weapKey) ??
        this.ballisticByAlias.get(normalizeNameKey(weapon));
      if (hit) return hit;
    }

    const nameKey = normalizeNameKey(displayName);
    if (nameKey) {
      return this.ballisticByAlias.get(nameKey);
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

      // Labels formatted as "<Weapon> - <Magazine>".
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
  if (containsAny(combined, ["satchel", "democharge", "demolition", "c4", "m112", "m183", "breach"])) {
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
  if (containsAny(combined, ["grenade", "m67", "rgd", "rgn", "rgo"])) {
    return "grenade";
  }
  return "explosive_ammo";
}

/**
 * Enrich a recorded explosion payload using the optional munitions catalog.
 * When the server disables catalog explosive enrichment (`features.explosives === false`),
 * the recorded payload is preserved as-is so recorded blast circles still render.
 */
export function resolveExplosionPayload(
  payload: ExplosionPayload,
  catalog?: MunitionsCatalogIndex | null,
): ExplosionPayload {
  if (catalog && !catalog.features.explosives) return payload;

  const entry = catalog?.resolve(payload.ammo, payload.name);
  const coreRadius =
    Number.isFinite(payload.radius) && payload.radius > 0
      ? payload.radius
      : entry?.coreRadius ?? 0;

  if (coreRadius <= 0) return payload;

  const category: MunitionCategory =
    entry?.category && entry.category !== "non_explosive"
      ? entry.category
      : inferCategoryFromText(payload.ammo, payload.name);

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
  const ammoLower = (payload.ammo ?? "").trim().toLowerCase();
  const isRawClass = !rawName || rawName.toLowerCase() === ammoLower;
  const resolvedName =
    isRawClass && entry?.displayName && entry.displayName.toLowerCase() !== ammoLower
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
