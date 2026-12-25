import type { EntityType, InventorySnapshot } from "../data/types";
import { effectiveBallisticSpeed, type MunitionsCatalogIndex } from "../data/munitions";

/** Default infantry rifle muzzle velocity (m/s) when no catalog or weapon hint matches. */
export const DEFAULT_BULLET_SPEED_MPS = 820;

/** Default Arma 3 bullet aerodynamic drag coefficient (m^-1). */
export const DEFAULT_AIR_FRICTION = -0.0011;

/** Minimum/maximum extrapolated flight duration (mission seconds). */
export const MIN_FLIGHT_TIME_SEC = 0.04;
export const MAX_FLIGHT_TIME_SEC = 15;

export interface ShotBallistics {
  speedMps: number;
  airFriction: number;
  source: "catalog" | "default";
}

export interface ShotBallisticsQuery {
  weaponClass?: string;
  magazineClass?: string;
  weaponName?: string;
  entityType?: EntityType | string;
  catalog?: MunitionsCatalogIndex | null;
}

/**
 * Whether enough playback metadata exists to run advanced ballistic trajectory
 * extrapolation. Works even when the server has no munitions catalog installed,
 * as long as capture timing is valid and the server has not disabled ballistics.
 */
export function hasTrajectoryMetadata(
  captureDelayMs: number,
  catalog?: MunitionsCatalogIndex | null,
): boolean {
  if (!Number.isFinite(captureDelayMs) || captureDelayMs <= 0) return false;
  if (catalog && !catalog.features.ballistics) return false;
  return true;
}

/**
 * Extract the shooter's active weapon and a catalog-compatible loaded magazine
 * from an inventory snapshot (preferring primary rifle/MG, then handgun, then
 * secondary). A magazine is only paired with a known weapon when the catalog
 * links them so an unrelated loaded pistol, UGL, or launcher magazine never
 * hijacks the primary weapon's muzzle velocity.
 */
export function activeWeaponFromInventory(
  inv: InventorySnapshot | undefined,
  catalog?: MunitionsCatalogIndex | null,
): { weaponClass?: string; weaponName?: string; magazineClass?: string } {
  if (!inv) return {};
  const weapons = inv.weapons ?? [];
  const primary =
    weapons.find((w) => w.slot === "primary") ??
    weapons.find((w) => w.slot === "handgun") ??
    weapons[0];

  const weaponClass = primary?.class || undefined;
  const weaponName = primary?.name || undefined;

  const mags = (inv.magazines ?? []).filter((m) => m.cat === "magazines" && !!m.class);
  const loadedMags = mags.filter((m) => (m.loadedCount ?? 0) > 0);
  const candidates = loadedMags.length > 0 ? loadedMags : mags;

  let magazineClass: string | undefined;
  if (weaponClass) {
    if (catalog) {
      const compatible = candidates.find((m) =>
        catalog.isMagazineCompatibleWithWeapon(weaponClass, m.class),
      );
      magazineClass = compatible?.class || undefined;
    }
  } else {
    magazineClass = candidates[0]?.class || undefined;
  }

  return { weaponClass, weaponName, magazineClass };
}

/**
 * Parse OCAP hit/kill combat weapon text formatted as `"weapon [magazine]"`,
 * `"vehicle: weapon [magazine]"`, or plain `"weapon"` into weapon and magazine
 * display names for catalog and heuristic lookup.
 */
export function parseCombatWeaponText(
  raw: string | undefined,
): { weapon?: string; magazine?: string } {
  const trimmed = raw?.trim();
  if (!trimmed) return {};

  // Strip optional "<vehicle>: " prefix when it precedes any "[magazine]" suffix.
  let text = trimmed;
  const bracketIdx = text.indexOf("[");
  const colonIdx = text.indexOf(": ");
  if (colonIdx > 0 && (bracketIdx < 0 || colonIdx < bracketIdx)) {
    const afterColon = text.slice(colonIdx + 2).trim();
    if (afterColon) text = afterColon;
  }

  const match = /^(.*?)\s*\[([^\]]+)\]\s*$/.exec(text);
  if (match) {
    const weapon = match[1].trim() || undefined;
    const magazine = match[2].trim() || undefined;
    return { weapon, magazine };
  }

  return { weapon: text };
}

function containsAny(text: string, patterns: readonly string[]): boolean {
  for (const p of patterns) {
    if (text.includes(p)) return true;
  }
  return false;
}

/**
 * Resolve bullet muzzle velocity (m/s) and Arma 3 airFriction for one shot.
 * Uses the optional munitions catalog when matched, otherwise falls back to
 * vehicle/weapon-class heuristics and Arma 3 infantry rifle defaults.
 */
export function resolveShotBallistics(query: ShotBallisticsQuery): ShotBallistics {
  const { weaponClass, magazineClass, weaponName, entityType, catalog } = query;

  const entry = catalog?.resolveBallistic(weaponClass, magazineClass, undefined, weaponName);
  if (entry) {
    const speedMps = effectiveBallisticSpeed(entry, weaponClass, magazineClass);
    if (speedMps > 0) {
      return {
        speedMps,
        airFriction:
          typeof entry.airFriction === "number" && Number.isFinite(entry.airFriction)
            ? entry.airFriction
            : DEFAULT_AIR_FRICTION,
        source: "catalog",
      };
    }
  }

  // Fallback by vehicle/entity type when shooter is a vehicle or static weapon.
  switch (entityType) {
    case "tank":
      return { speedMps: 1550, airFriction: -0.00025, source: "default" };
    case "apc":
      return { speedMps: 1050, airFriction: -0.00055, source: "default" };
    case "heli":
    case "plane":
      return { speedMps: 1000, airFriction: -0.0006, source: "default" };
    case "staticMortar":
      return { speedMps: 220, airFriction: -0.0004, source: "default" };
    case "staticWeapon":
      return { speedMps: 900, airFriction: -0.0008, source: "default" };
  }

  // Fallback by weapon / magazine naming hints when no catalog match exists.
  const combined = `${weaponClass ?? ""} ${magazineClass ?? ""} ${weaponName ?? ""}`.toLowerCase();
  if (combined.trim()) {
    if (containsAny(combined, ["subsonic", "9x39", "vss", "asval", "_val"])) {
      return { speedMps: 295, airFriction: -0.0015, source: "default" };
    }
    if (containsAny(combined, ["glock", "m9", "pistol", "hgun", "mp5", "mp7", "evo", "smg", "9x19", "9mm", "45acp", "makarov", "ump", "skorpion", "pp19", "vityaz"])) {
      return { speedMps: 380, airFriction: -0.0016, source: "default" };
    }
    if (containsAny(combined, ["shotgun", "m870", "m1014", "benelli", "saiga", "12g", "buck"])) {
      return { speedMps: 400, airFriction: -0.0022, source: "default" };
    }
    if (containsAny(combined, ["m14", "mk14", "sr25", "m110", "scar_h", "fn_fal", "m240", "pkm", "pkp", "mg3", "762x51", "762x54", "dmr", "ebr"])) {
      return { speedMps: 835, airFriction: -0.00095, source: "default" };
    }
    if (containsAny(combined, ["m4", "m16", "hk416", "mk18", "ak74", "ak12", "cz805", "bren", "m249", "minimi", "556", "545", "65x39"])) {
      return { speedMps: 880, airFriction: -0.0011, source: "default" };
    }
    if (containsAny(combined, ["m107", "m82", "barrett", "cheytac", "338", "127", "ksvk", "lynx", "m200", "awm", "l115", "m24", "svd", "sniper"])) {
      return { speedMps: 920, airFriction: -0.0007, source: "default" };
    }
    if (containsAny(combined, ["akm", "ak47", "ak_47", "ak-47", "762x39", "rpk"])) {
      return { speedMps: 715, airFriction: -0.0012, source: "default" };
    }
  }

  return {
    speedMps: DEFAULT_BULLET_SPEED_MPS,
    airFriction: DEFAULT_AIR_FRICTION,
    source: "default",
  };
}

/**
 * Analytical distance (metres) travelled in `tSec` under Arma 3 quadratic drag
 * (`a = airFriction * v^2`, where `airFriction <= 0`):
 *   d(t) = ln(1 + k * v0 * t) / k   with k = -airFriction.
 */
export function ballisticDistanceAtTime(
  speedMps: number,
  airFriction: number,
  tSec: number,
): number {
  if (!Number.isFinite(speedMps) || speedMps <= 0 || !Number.isFinite(tSec) || tSec <= 0) {
    return 0;
  }
  const k = Number.isFinite(airFriction) && airFriction < 0 ? -airFriction : 0;
  if (k <= 1e-7) {
    return speedMps * tSec;
  }
  return Math.log(1 + k * speedMps * tSec) / k;
}

/**
 * Analytical total time of flight (mission seconds) for a projectile to cover
 * `distanceMeters` under Arma 3 drag, clamped to `[MIN_FLIGHT_TIME_SEC, MAX_FLIGHT_TIME_SEC]`.
 */
export function ballisticFlightTime(
  distanceMeters: number,
  speedMps: number,
  airFriction: number,
): number {
  if (!Number.isFinite(distanceMeters) || distanceMeters <= 0 || !Number.isFinite(speedMps) || speedMps <= 0) {
    return MIN_FLIGHT_TIME_SEC;
  }
  const k = Number.isFinite(airFriction) && airFriction < 0 ? -airFriction : 0;
  let t: number;
  if (k <= 1e-7) {
    t = distanceMeters / speedMps;
  } else {
    const exponent = Math.min(k * distanceMeters, 6);
    t = (Math.exp(exponent) - 1) / (k * speedMps);
  }
  return Math.min(MAX_FLIGHT_TIME_SEC, Math.max(MIN_FLIGHT_TIME_SEC, t));
}

/**
 * Fraction [0, 1] of the shot path covered after `elapsedSec` mission seconds.
 */
export function ballisticProgress(
  elapsedSec: number,
  distanceMeters: number,
  speedMps: number,
  airFriction: number,
): number {
  if (!Number.isFinite(elapsedSec) || elapsedSec <= 0) return 0;
  if (!Number.isFinite(distanceMeters) || distanceMeters <= 0) return 1;
  const d = ballisticDistanceAtTime(speedMps, airFriction, elapsedSec);
  if (d >= distanceMeters) return 1;
  return Math.max(0, Math.min(1, d / distanceMeters));
}
