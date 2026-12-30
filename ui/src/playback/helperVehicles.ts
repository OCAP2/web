import type { EntityDef } from "../data/types";

/**
 * Arma 3 / ACE3 internal helper vehicle classes that inherit from
 * `Helicopter_Base_F` (or other `AllVehicles` parents) so Arma's engine can
 * attach fastroping rigs, ropes, or interactions to them. They are never real
 * playable vehicles.
 *
 * Verified against ACE3 `addons/fastroping/CfgVehicles.hpp` and
 * `addons/refuel/CfgVehicles.hpp`:
 * - `ACE_friesBase` / `ACE_friesAnchorBar` / `ACE_friesGantry` / `ACE_friesGantryReverse`
 * - `ace_fastroping_helper`
 * - `ace_refuel_helper`
 */
export const EXCLUDED_HELPER_VEHICLE_CLASSES: ReadonlySet<string> = new Set([
  "ace_friesbase",
  "ace_friesanchorbar",
  "ace_friesgantry",
  "ace_friesgantryreverse",
  "ace_fastroping_helper",
  "ace_refuel_helper",
]);

/**
 * Returns true when an entity definition represents a dummy helper vehicle
 * (such as ACE3 FRIES / fastroping rope anchors and helpers) that should be
 * excluded from playback rendering and vehicle listings.
 *
 * - Units (`man` / `zeus`) are never excluded.
 * - When `className` is recorded (native v2 protobuf or JSON with `className`),
 *   matching is exact against `EXCLUDED_HELPER_VEHICLE_CLASSES`, so real
 *   helicopters with known classnames are never affected.
 * - In legacy v1 recordings without vehicle `className`, ACE3 fastroping/FRIES
 *   helpers inherit `Helicopter_Base_F`'s generic `displayName = "Helicopter"`
 *   with `type = "heli"` and zero crew capacity; real Arma 3 helicopters set
 *   their own aircraft display name. As an extra safeguard, any in-memory
 *   entity that ever carries crew is kept.
 */
export function isExcludedHelperVehicle(def: EntityDef): boolean {
  if (def.type === "man" || def.type === "zeus") return false;

  const className = def.className?.trim().toLowerCase();
  if (className) {
    return EXCLUDED_HELPER_VEHICLE_CLASSES.has(className);
  }

  if (def.type === "heli" && def.name.trim().toLowerCase() === "helicopter") {
    const hasCrew = def.positions?.some((state) => (state.crewIds?.length ?? 0) > 0) ?? false;
    return !hasCrew;
  }

  return false;
}
