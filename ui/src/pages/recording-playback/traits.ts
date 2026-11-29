import type { UnitTraits } from "../../data/types";

/**
 * One line in the profile card's Traits tab. `labelKey` is a locale key, or the
 * custom trait's own name (t() hands an unknown key straight back). A "level"
 * field is a small integer the card resolves through `levelKeys`.
 */
export interface TraitField {
  id: string;
  labelKey: string;
  kind: "bool" | "number" | "level" | "text";
  value: unknown;
  levelKeys?: readonly string[];
  /**
   * For an ACE level, the level the Eden attribute's "Default" gives this unit,
   * when known. A level equal to it is "Default", not an explicit setting.
   */
  classLevel?: number;
  /** Coefficients are shown as multipliers. */
  multiplier?: boolean;
}

export interface TraitGroup {
  id: "engine" | "ace" | "coefficients" | "custom";
  titleKey: string;
  fields: TraitField[];
}

export interface TraitDelta extends TraitField {
  from: unknown;
  to: unknown;
  /** `classLevel` as it was in the earlier snapshot. */
  fromClassLevel?: number;
}

const ACE_MEDIC_LEVELS = ["profile_none", "profile_trait_medic", "profile_trait_doctor"] as const;
const ACE_ENGINEER_LEVELS = [
  "profile_none",
  "profile_trait_engineer",
  "profile_trait_engineer_advanced",
] as const;

const ENGINE_FLAGS: ReadonlyArray<[keyof UnitTraits, string]> = [
  ["medic", "profile_trait_medic"],
  ["engineer", "profile_trait_engineer"],
  ["explosiveSpecialist", "profile_trait_eod"],
  ["uavHacker", "profile_trait_uav"],
];

const COEFFICIENTS: ReadonlyArray<[keyof UnitTraits, string]> = [
  ["loadCoef", "profile_trait_load_coef"],
  ["camouflageCoef", "profile_trait_camo_coef"],
  ["audibleCoef", "profile_trait_audible_coef"],
  ["staminaDrainCoef", "profile_trait_stamina_drain_coef"],
];

/**
 * Every trait the recording carries, grouped the way the tab shows them. Only
 * groups with at least one field are returned, so a vanilla recording has no
 * ACE section and a unit without custom traits has no custom section.
 */
export function traitGroups(traits: UnitTraits | undefined): TraitGroup[] {
  if (!traits) return [];
  const groups: TraitGroup[] = [];

  const engine: TraitField[] = [];
  for (const [key, labelKey] of ENGINE_FLAGS) {
    const value = traits[key];
    if (typeof value === "boolean") engine.push({ id: key, labelKey, kind: "bool", value });
  }
  if (engine.length) groups.push({ id: "engine", titleKey: "profile_traits_engine", fields: engine });

  const ace: TraitField[] = [];
  if (typeof traits.ace?.medic === "number") {
    ace.push({
      id: "ace.medic",
      labelKey: "profile_trait_ace_medic",
      kind: "level",
      value: traits.ace.medic,
      levelKeys: ACE_MEDIC_LEVELS,
      classLevel: defaultLevel(traits.ace.medic, traits.ace.medicDefault, traits.medic),
    });
  }
  if (typeof traits.ace?.engineer === "number") {
    ace.push({
      id: "ace.engineer",
      labelKey: "profile_trait_ace_engineer",
      kind: "level",
      value: traits.ace.engineer,
      levelKeys: ACE_ENGINEER_LEVELS,
      classLevel: defaultLevel(traits.ace.engineer, traits.ace.engineerDefault, traits.engineer),
    });
  }
  if (typeof traits.ace?.eod === "boolean") {
    ace.push({ id: "ace.eod", labelKey: "profile_trait_ace_eod", kind: "bool", value: traits.ace.eod });
  }
  if (ace.length) groups.push({ id: "ace", titleKey: "profile_traits_ace", fields: ace });

  const customEntries = Object.entries(traits.custom ?? {});
  // Older recorder payloads put this built-in coefficient under custom.
  const legacyStaminaDrain = customEntries.find(
    ([name, value]) => name.toLowerCase() === "staminadraincoef" && typeof value === "number" && Number.isFinite(value),
  );
  const coefficients: TraitField[] = [];
  for (const [key, labelKey] of COEFFICIENTS) {
    const value = traits[key] ?? (key === "staminaDrainCoef" ? legacyStaminaDrain?.[1] : undefined);
    if (typeof value === "number" && Number.isFinite(value)) {
      coefficients.push({ id: key, labelKey, kind: "number", value, multiplier: true });
    }
  }
  if (coefficients.length) groups.push({ id: "coefficients", titleKey: "profile_traits_coefficients", fields: coefficients });

  const custom: TraitField[] = [];
  for (const [name, value] of customEntries) {
    if (name === legacyStaminaDrain?.[0]) continue;
    custom.push({
      id: `custom:${name}`,
      labelKey: name,
      kind: typeof value === "boolean" ? "bool" : typeof value === "number" ? "number" : "text",
      value,
    });
  }
  if (custom.length) groups.push({ id: "custom", titleKey: "profile_traits_custom", fields: custom });

  return groups;
}

/**
 * The recorder states whether the level is the class's. Older recordings do not,
 * and the engine trait stands in: ACE's Eden attributes store nothing when the
 * level equals it. That guess misses an engineer class, because ace_repair
 * clears its engine trait at init.
 */
function defaultLevel(level: number, isDefault: boolean | undefined, engineFlag: boolean | undefined): number | undefined {
  if (typeof isDefault === "boolean") return isDefault ? level : undefined;
  return typeof engineFlag === "boolean" ? Number(engineFlag) : undefined;
}

/** The short label of a "level" field, as a locale key. */
export function traitLevelKey(field: TraitField, value: unknown): string | undefined {
  if (!field.levelKeys) return undefined;
  const index = Number(value);
  return field.levelKeys[Math.max(0, Math.min(field.levelKeys.length - 1, Number.isFinite(index) ? index : 0))];
}

/**
 * Whether a level is only the one the unit's class grants: the ACE attribute
 * was left on Default (or set to the same level, which ACE cannot tell apart).
 */
export function isClassDefaultLevel(field: TraitField, value: unknown, classLevel = field.classLevel): boolean {
  return field.kind === "level" && classLevel !== undefined && Number(value) === classLevel;
}

/** Keep the recorded precision so different coefficients stay distinct in comparisons. */
export function formatMultiplier(value: unknown): string {
  const n = Number(value);
  return Number.isFinite(n) ? `×${n}` : String(value);
}

/** Fields whose shown value differs between the two snapshots, in tab order. */
export function diffTraits(from: UnitTraits | undefined, to: UnitTraits | undefined): TraitDelta[] {
  const before = new Map<string, TraitField>();
  for (const group of traitGroups(from)) for (const field of group.fields) before.set(field.id, field);
  const result: TraitDelta[] = [];
  for (const group of traitGroups(to)) {
    for (const field of group.fields) {
      const prev = before.get(field.id);
      before.delete(field.id);
      if (
        prev &&
        prev.value === field.value &&
        isClassDefaultLevel(prev, prev.value) === isClassDefaultLevel(field, field.value)
      ) {
        continue;
      }
      result.push({ ...field, from: prev?.value, to: field.value, fromClassLevel: prev?.classLevel });
    }
  }
  for (const field of before.values()) {
    result.push({ ...field, from: field.value, to: undefined, fromClassLevel: field.classLevel });
  }
  return result;
}
