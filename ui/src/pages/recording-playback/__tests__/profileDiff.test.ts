import { describe, expect, it } from "vitest";
import type { InventorySnapshot, MedicalSnapshot, RadioSnapshot, StaminaSnapshot } from "../../../data/types";
import {
  diffGear,
  diffMedical,
  diffRadios,
  diffStamina,
  gearDiffIsEmpty,
  medicalDiffIsEmpty,
  metricDelta,
  radioDiffIsEmpty,
} from "../profileDiff";

function inventory(overrides: Partial<InventorySnapshot> = {}): InventorySnapshot {
  return {
    unitId: 1,
    load: 0.4,
    weapons: [],
    magazines: [],
    assignedItems: [],
    uniform: { class: "u", items: [] },
    vest: { class: "v", items: [] },
    backpack: { class: "b", items: [] },
    headgear: { class: "" },
    goggles: { class: "" },
    ...overrides,
  };
}

describe("diffGear", () => {
  it("summarizes ammo spent as a net magazine change with round counts", () => {
    const from = inventory({
      magazines: [{ class: "30Rnd", cat: "magazines", count: 5, totalRounds: 120 }],
      vest: {
        class: "v",
        items: [{ class: "30Rnd", count: 4 }],
      },
    });
    const to = inventory({
      magazines: [{ class: "30Rnd", cat: "magazines", count: 3, totalRounds: 47 }],
      vest: {
        class: "v",
        items: [{ class: "30Rnd", count: 2 }],
      },
    });

    const diff = diffGear(from, to);
    expect(diff.net).toEqual([
      expect.objectContaining({
        class: "30Rnd",
        fromCount: 5,
        toCount: 3,
        fromRounds: 120,
        toRounds: 47,
        polarity: "changed",
      }),
    ]);
    expect(diff.moved).toEqual([]);
  });

  it("treats a pocket-to-pocket shuffle with the same count as a move, not a gain/loss", () => {
    const from = inventory({
      vest: {
        class: "v",
        items: [{ class: "ACE_MapTools", count: 1 }],
      },
    });
    const to = inventory({
      backpack: {
        class: "b",
        items: [{ class: "ACE_MapTools", count: 1 }],
      },
    });

    const diff = diffGear(from, to);
    expect(diff.net).toEqual([]);
    expect(diff.moved).toEqual([
      { class: "ACE_MapTools", name: "Map Tools", count: 1, from: "vest", to: "backpack" },
    ]);
    expect(diff.locations.every((location) => location.items.length === 0)).toBe(true);
  });

  it("reports a weapon swap on the same slot", () => {
    const diff = diffGear(
      inventory({
        weapons: [{ class: "arifle_MX", slot: "primary", attachments: [] }],
      }),
      inventory({
        weapons: [{ class: "arifle_AK12", slot: "primary", attachments: [] }],
      }),
    );

    expect(diff.weapons).toEqual([
      expect.objectContaining({
        slot: "primary",
        fromName: "Arifle MX",
        toName: "Arifle AK12",
        polarity: "changed",
      }),
    ]);
  });

  it("is empty when the reconstructed kit did not change", () => {
    const kit = inventory({
      magazines: [{ class: "30Rnd", cat: "magazines", count: 2, totalRounds: 60 }],
      vest: { class: "v", items: [{ class: "30Rnd", count: 2 }] },
    });
    expect(gearDiffIsEmpty(diffGear(kit, kit))).toBe(true);
  });
});

describe("diffMedical", () => {
  it("keeps vitals that only jitter below display precision out of the diff", () => {
    const from: MedicalSnapshot = {
      unitId: 1,
      vanilla: { damage: 0 },
      ace: { bloodVolume: 5.101, heartRate: 80.2, pain: 0.201 },
    };
    const to: MedicalSnapshot = {
      unitId: 1,
      vanilla: { damage: 0 },
      ace: { bloodVolume: 5.104, heartRate: 80.4, pain: 0.204 },
    };
    expect(medicalDiffIsEmpty(diffMedical(from, to))).toBe(true);
  });

  it("surfaces new activity-log lines and body-part treatments", () => {
    const from: MedicalSnapshot = {
      unitId: 1,
      vanilla: { damage: 0 },
      ace: { bloodVolume: 6, heartRate: 80 },
      bodyParts: [{ part: "body", damage: 0.1, items: [] }],
      activity: [{ time: "10:00", text: "Checked pulse" }],
    };
    const to: MedicalSnapshot = {
      unitId: 1,
      vanilla: { damage: 0 },
      ace: { bloodVolume: 5.2, heartRate: 130 },
      bodyParts: [
        {
          part: "body",
          damage: 0.45,
          items: [{ kind: "bandage", name: "Bandaged wound", count: 1 }],
        },
      ],
      activity: [
        { time: "10:00", text: "Checked pulse" },
        { time: "10:02", text: "Applied packing bandage" },
      ],
    };

    const diff = diffMedical(from, to);
    expect(diff.fields.some((field) => field.labelKey === "profile_blood")).toBe(true);
    expect(diff.fields.some((field) => field.labelKey === "profile_heart_rate")).toBe(true);
    expect(diff.bodyParts[0]?.items[0]?.name).toBe("Bandaged wound");
    expect(diff.activity).toEqual([{ time: "10:02", text: "Applied packing bandage" }]);
  });
});

describe("diffStamina", () => {
  it("diffs load-adjusted weight after rounding to one decimal", () => {
    const from: StaminaSnapshot = { unitId: 1, vanilla: { massUnits: 545, load: 0.545 } };
    const to: StaminaSnapshot = { unitId: 1, vanilla: { massUnits: 400, load: 0.4 } };
    const fields = diffStamina(from, to);
    expect(fields.some((field) => field.labelKey === "profile_carried_weight")).toBe(true);
    expect(fields.some((field) => field.labelKey === "profile_load")).toBe(true);
  });
});

describe("diffRadios", () => {
  it("treats a frequency change on the same radio as a change, not a swap", () => {
    const radio = (frequency: number): RadioSnapshot => ({
      unitId: 1,
      radios: [
        {
          class: "TFAR_anprc152_1",
          mod: "TFAR",
          type: "SW",
          channel: 1,
          frequency,
          code: "enc",
          rangeMeters: 5000,
          additional: false,
        },
      ],
    });

    const diff = diffRadios(radio(472.8), radio(101));
    expect(diff.radios).toHaveLength(1);
    expect(diff.radios[0]?.polarity).toBe("changed");
    expect(diff.radios[0]?.fields.some((field) => field.labelKey === "profile_diff_frequency")).toBe(true);
  });

  it("handles added and removed radios and radioDiffIsEmpty", () => {
    expect(radioDiffIsEmpty({ radios: [] })).toBe(true);
    const rA: RadioSnapshot = {
      unitId: 1,
      radios: [{ class: "TFAR_anprc152_1", mod: "TFAR", type: "SW", channel: 1, frequency: 50, code: "", rangeMeters: 5000, additional: false }],
    };
    const rB: RadioSnapshot = {
      unitId: 1,
      radios: [{ class: "TFAR_rt1523g_1", mod: "TFAR", type: "LR", channel: 2, frequency: 30, code: "", rangeMeters: 5000, additional: false }],
    };
    const diff = diffRadios(rA, rB);
    expect(radioDiffIsEmpty(diff)).toBe(false);
    expect(diff.radios.some((r) => r.polarity === "added")).toBe(true);
    expect(diff.radios.some((r) => r.polarity === "removed")).toBe(true);
  });
});

describe("profileDiff extra helpers and edge cases", () => {
  it("metricDelta covers undefined, zero delta, and non-zero delta", () => {
    expect(metricDelta(undefined, undefined)).toBeUndefined();
    expect(metricDelta(5, 5)).toBeUndefined();
    expect(metricDelta(undefined, 3.456, 1)).toBe(3.5);
    expect(metricDelta(10, 7)).toBe(-3);
  });

  it("diffGear covers weapon attachment diffs, unchanged weapons, and empty containers", () => {
    const from = inventory({
      uniform: { class: "U_B_CombatUniform_mcam", items: [{ class: "FirstAidKit", count: 1 }] },
      weapons: [
        { slot: "primary", class: "arifle_MX_F", attachments: [{ class: "optic_Aco" }] },
        { slot: "handgun", class: "hgun_P07_F", attachments: [] },
        { slot: "", class: "Binocular", attachments: [] },
      ],
      assignedItems: [{ class: "ItemMap" }],
    });
    const to = inventory({
      uniform: { class: "U_B_CombatUniform_mcam", items: [{ class: "" }, { class: "FirstAidKit", count: 2 }] },
      weapons: [
        { slot: "primary", class: "arifle_MX_F", attachments: [{ class: "optic_Hamr" }] },
        { slot: "handgun", class: "hgun_P07_F", attachments: [] },
      ],
      assignedItems: [{ class: "ItemMap" }, { class: "ItemCompass" }],
    });
    const diff = diffGear(from, to);
    expect(diff.weapons.some((w) => w.slot === "primary" && w.attachments.length > 0)).toBe(true);
    expect(diff.weapons.some((w) => w.slot === "handgun")).toBe(false);
    expect(diff.weapons.some((w) => w.slot === "Binocular" && w.polarity === "removed")).toBe(true);
  });

  it("covers all remaining branches in profileDiff", () => {
    // Undefined inventories, undefined arrays, duplicate items & attachments, name fallbacks
    expect(gearDiffIsEmpty(diffGear(undefined, undefined))).toBe(true);
    expect(
      gearDiffIsEmpty({
        net: [],
        moved: [],
        equipped: [],
        weapons: [],
        locations: [{ location: "uniform", items: [], container: { polarity: "added", slotKey: "profile_uniform", fromName: "", toName: "U" } }],
      }),
    ).toBe(false);
    expect(
      gearDiffIsEmpty({
        net: [],
        moved: [],
        equipped: [],
        weapons: [],
        locations: [{ location: "uniform", items: [{ polarity: "added", class: "x", name: "x", fromCount: 0, toCount: 1 }] }],
      }),
    ).toBe(false);

    const gA = {
      unitId: 1,
      uniform: {
        class: "U1",
        items: [
          { class: "MedKit", count: 1 },
          { class: "MedKit", count: 2 }, // duplicate same location -> 142-143
          { class: "RemovedBandage", count: 1 },
          { class: "MovedA", count: 1 },
          { class: "MovedB", count: 1 },
          { class: "SplitItem", count: 2 },
          { class: "SplitA", count: 2 },
        ],
      },
      vest: { class: "V1", items: [{ class: "SplitItem", count: 1 }, { class: "SplitA", count: 1 }] },
      magazines: [
        { class: "" },
        { class: "30Rnd_Mag", count: 1, totalRounds: undefined }, // loaded mag -> 335 name fallback
      ],
      weapons: [{ slot: "primary", class: "R1", attachments: [{ class: "" }, { class: "optic_same" }] }],
    } as unknown as InventorySnapshot;

    const gB = {
      unitId: 1,
      headgear: { class: "H_New" }, // empty -> H_New
      goggles: undefined,
      uniform: {
        class: "U2",
        items: [{ class: "SplitItem", count: 1 }, { class: "SplitA", count: 1 }], // 2 items changed -> location.items sort (409)
      },
      backpack: {
        class: "B2",
        items: [
          { class: "MovedA", count: 1 },
          { class: "MovedB", count: 1 },
        ],
      },
      magazines: undefined, // hits magazineClassSet(undefined) at line 19
      weapons: [{ slot: "primary", class: "R1", attachments: [{ class: "optic_same" }] }],
    } as unknown as InventorySnapshot;

    const gd = diffGear(gA, gB);
    expect(gd.moved.map((m) => m.class)).toEqual(["MovedA", "MovedB"]);
    expect(gd.net.some((n) => n.class === "RemovedBandage" && n.polarity === "removed")).toBe(true);
    expect(gd.net.some((n) => n.class === "30Rnd_Mag")).toBe(true);

    // Magazine changed in both loaded & vest so `loaded` location appears in diff.locations (line 411)
    expect(
      diffGear(
        {
          unitId: 1,
          magazines: [{ class: "30Rnd_Mag", count: 1 }],
        } as unknown as InventorySnapshot,
        {
          unitId: 1,
          vest: { class: "V", items: [{ class: "30Rnd_Mag", count: 2 }] },
          magazines: [{ class: "30Rnd_Mag", count: 2 }],
        } as unknown as InventorySnapshot,
      ).locations.some((loc) => loc.location === "loaded" && loc.container === undefined),
    ).toBe(true);

    // Split item removed from both uniform & vest so `fromStock.find` runs (line 404)
    expect(
      diffGear(
        {
          unitId: 1,
          uniform: { class: "U", items: [{ class: "SplitGone", count: 1 }] },
          vest: { class: "V", items: [{ class: "SplitGone", count: 1 }] },
        } as unknown as InventorySnapshot,
        { unitId: 1 } as unknown as InventorySnapshot,
      ).locations.some((loc) => loc.location === "vest" && loc.items.some((i) => i.class === "SplitGone")),
    ).toBe(true);

    // Loaded mag count-only difference & class with empty name fallback
    const gdMagOnly = diffGear(
      { unitId: 1, magazines: [{ class: "EmptyMagOnly", count: 1 }] } as unknown as InventorySnapshot,
      { unitId: 1, magazines: [] } as unknown as InventorySnapshot,
    );
    expect(gdMagOnly.net[0]?.name).toBe("Empty Mag Only");

    // Medical: duplicate treatments, unchanged treatment, bp non-array vs array, undefined medical
    expect(medicalDiffIsEmpty(diffMedical(undefined, undefined))).toBe(true);
    const mFrom: MedicalSnapshot = {
      unitId: 1,
      vanilla: { damage: 0.1 },
      ace: { bloodVolume: 6, heartRate: 80, pain: 0, bloodPressure: "invalid" as unknown as [number, number] },
      kat: { spo2: 98 },
      bodyParts: [
        {
          part: "head",
          damage: 0,
          items: [
            { kind: "bandage", name: "Elastic", count: 1 },
            { kind: "bandage", name: "Elastic", count: 1 }, // unchanged after sum? no let's also add an unchanged treatment in system
          ],
        },
      ],
      treatments: [
        { kind: "drug", name: "Morphine", count: 2 },
        { kind: "drug", name: "Epinephrine" },
        { kind: "drug", name: "Epinephrine" },
        { kind: "iv", name: "Saline", detail: "500ml", count: 1 },
      ],
    };
    const mTo: MedicalSnapshot = {
      unitId: 1,
      vanilla: { damage: 0.1 },
      ace: { bloodVolume: 6, heartRate: 80, pain: 0, bloodPressure: [80, 120] },
      kat: { spo2: 98 },
      treatments: [
        { kind: "drug", name: "Morphine", count: 2 }, // unchanged count -> 506
        { kind: "drug", name: "Epinephrine" },
        { kind: "iv", name: "", detail: "500ml", count: 2 }, // empty to.name -> falls back to from.name (502)!
      ],
    };
    const mDiff = diffMedical(mFrom, mTo);
    expect(mDiff.fields.some((f) => f.labelKey === "profile_blood_pressure")).toBe(true);
    expect(mDiff.treatments.some((tr) => tr.name === "Morphine")).toBe(false);
    expect(mDiff.treatments.some((tr) => tr.name === "Saline")).toBe(true);
    // Reverse BP direction + AddedMag only in to.magazines
    expect(
      diffGear(
        { unitId: 1 } as unknown as InventorySnapshot,
        { unitId: 1, magazines: [{ class: "AddedMag", count: 1 }] } as unknown as InventorySnapshot,
      ).net.some((n) => n.class === "AddedMag" && n.polarity === "added"),
    ).toBe(true);
    expect(
      diffMedical(
        { unitId: 1, vanilla: {}, ace: { bloodPressure: [80, 120] } },
        { unitId: 1, vanilla: {} },
      ).fields.some((f) => f.labelKey === "profile_blood_pressure"),
    ).toBe(true);

    // diffStamina with ace present vs absent (638-639)
    const stAce: StaminaSnapshot = {
      unitId: 1,
      vanilla: { stamina: 18, staminaMax: 20, load: 0.2, fatigue: 0.1 },
      ace: { anaerobicReserve: 0.8, aerobicReserve: 0.9, muscleDamage: 0, performanceFactor: 1 },
    };
    const stVanilla: StaminaSnapshot = {
      unitId: 1,
      vanilla: { stamina: 10, staminaMax: 20, load: 0.4, fatigue: 0.3 },
    };
    const stFields = diffStamina(stAce, stVanilla);
    expect(stFields.some((f) => f.labelKey === "profile_sprint_reserve")).toBe(true);
    expect(stFields.some((f) => f.labelKey === "profile_fatigue")).toBe(true);
    expect(diffStamina(stVanilla, stAce).length).toBeGreaterThan(0);

    // diffRadios with additional:true & empty class (648) + metricDelta to === undefined (704)
    const rAdd: RadioSnapshot = {
      unitId: 1,
      radios: [{ class: "", mod: "ACRE", type: "SW", channel: 1, frequency: 30, code: "", rangeMeters: 5000, additional: true }],
    };
    expect(diffRadios(undefined, rAdd).radios).toHaveLength(1);
    expect(metricDelta(5, undefined)).toBe(-5);
  });
});
