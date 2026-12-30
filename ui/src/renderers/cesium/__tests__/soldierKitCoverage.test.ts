import { describe, expect, it } from "vitest";
import {
  classifyWeapon,
  isLauncherWeapon,
  isRtoBackpack,
  normalizeStance,
  resolveSoldierKit,
  resolveStaminaStance,
} from "../soldierKit";
import type { InventorySnapshot, RadioSnapshot, RadioSnapshotEntry } from "../../../data/types";

function makeRadio(entries: Array<Partial<RadioSnapshotEntry>>): RadioSnapshot {
  return {
    unitId: 1,
    radios: entries.map((e) => ({
      class: e.class ?? "generic_radio",
      mod: e.mod ?? "tfar",
      type: e.type ?? "SR",
      channel: e.channel ?? 1,
      frequency: e.frequency ?? 40.0,
      code: e.code ?? "_bluefor",
      rangeMeters: e.rangeMeters ?? 5000,
      additional: e.additional ?? false,
      ...e,
    })),
  };
}

function makeInventory(overrides: {
  backpack?: { class: string; name?: string };
  weapons?: Array<{ class: string; name?: string; slot?: string }>;
}): InventorySnapshot {
  return {
    unitId: 1,
    load: 0,
    uniform: { class: "U_B_CombatUniform", items: [] },
    vest: { class: "V_PlateCarrier1", items: [] },
    backpack: overrides.backpack
      ? { class: overrides.backpack.class, name: overrides.backpack.name, items: [] }
      : { class: "", items: [] },
    headgear: { class: "" },
    goggles: { class: "" },
    weapons: (overrides.weapons ?? []).map((w) => ({
      class: w.class,
      name: w.name,
      slot: w.slot ?? "",
      attachments: [],
    })),
    assignedItems: [],
    magazines: [],
  } as InventorySnapshot;
}

describe("normalizeStance & resolveStaminaStance", () => {
  it("normalizes missing, numeric, uppercase, lowercase, and unknown stances", () => {
    expect(normalizeStance()).toBe("stand");
    expect(normalizeStance(null)).toBe("stand");
    expect(normalizeStance("")).toBe("stand");
    expect(normalizeStance(0)).toBe("stand");
    expect(normalizeStance(1)).toBe("stand");
    expect(normalizeStance(2)).toBe("crouch");
    expect(normalizeStance(3)).toBe("prone");
    expect(normalizeStance("2")).toBe("crouch");
    expect(normalizeStance("3")).toBe("prone");
    expect(normalizeStance("PRONE")).toBe("prone");
    expect(normalizeStance("prone")).toBe("prone");
    expect(normalizeStance("DOWN")).toBe("prone");
    expect(normalizeStance("CROUCH")).toBe("crouch");
    expect(normalizeStance("crouch")).toBe("crouch");
    expect(normalizeStance("crouched")).toBe("crouch");
    expect(normalizeStance("MIDDLE")).toBe("crouch");
    expect(normalizeStance("STAND")).toBe("stand");
    expect(normalizeStance("unknown")).toBe("stand");

    expect(resolveStaminaStance()).toBeUndefined();
    expect(resolveStaminaStance(null)).toBeUndefined();
    expect(resolveStaminaStance(0)).toBeUndefined();
    expect(resolveStaminaStance("0")).toBeUndefined();
    expect(resolveStaminaStance(1)).toBe("STAND");
    expect(resolveStaminaStance(2)).toBe("CROUCH");
    expect(resolveStaminaStance(3)).toBe("PRONE");
    expect(resolveStaminaStance("CROUCH")).toBe("CROUCH");
    expect(resolveStaminaStance("PRONE")).toBe("PRONE");
  });
});

describe("classifyWeapon", () => {
  it("classifies MGs, marksman rifles, pistols, and rifles with exclusions", () => {
    expect(classifyWeapon("LMG_Mk200_F")).toBe("mg");
    expect(classifyWeapon("custom_wep", "PKM LMG")).toBe("mg");
    expect(classifyWeapon("rhs_weap_m249_pip")).toBe("mg");
    // CZ Bren assault rifles are excluded from WW2 Bren LMG match.
    expect(classifyWeapon("CZ_805_Bren_A1")).toBe("rifle");
    expect(classifyWeapon("bren_2_ms")).toBe("rifle");

    expect(classifyWeapon("srifle_DMR_01_F")).toBe("marksman");
    expect(classifyWeapon("SVD")).toBe("marksman");
    expect(classifyWeapon("custom_rifle", "M14 EBR")).toBe("marksman");

    expect(classifyWeapon("hgun_P07_F")).toBe("pistol");
    expect(classifyWeapon("rhsusf_weap_glock17g4")).toBe("pistol");
    expect(classifyWeapon("custom_sidearm", "M1911")).toBe("pistol");
    // Non-lethal / melee / signal items excluded from pistol category.
    expect(classifyWeapon("hgun_esd_01_F")).toBe("rifle");
    expect(classifyWeapon("rhs_weap_m320")).toBe("rifle");
    expect(classifyWeapon("ace_vmh3")).toBe("rifle");

    expect(classifyWeapon("arifle_MX_F")).toBe("rifle");
    expect(classifyWeapon("arifle_AKM_F", "AKM")).toBe("rifle");
  });
});

describe("isLauncherWeapon", () => {
  it("detects launchers by slot, classname, and displayName while respecting exclusions", () => {
    expect(isLauncherWeapon("")).toBe(false);
    expect(isLauncherWeapon("", undefined, "")).toBe(false);

    // CSW carry bags, tripods, and stretchers are excluded even if slot is secondary.
    expect(isLauncherWeapon("ace_csw_m2_carry", "secondary")).toBe(false);
    expect(isLauncherWeapon("dzn_mg_tripod", "launcher")).toBe(false);
    expect(isLauncherWeapon("kat_carryStretcherBag_01", "launcher")).toBe(false);
    expect(isLauncherWeapon("custom_tube_carry", "launcher")).toBe(false);

    expect(isLauncherWeapon("custom_item", "secondary")).toBe(true);
    expect(isLauncherWeapon("custom_item", "launcher")).toBe(true);
    expect(isLauncherWeapon("launch_NLAW_F")).toBe(true);
    expect(isLauncherWeapon("rhs_weap_rpg7")).toBe(true);
    expect(isLauncherWeapon("custom_tube", undefined, "M136 AT4")).toBe(true);
    expect(isLauncherWeapon("arifle_MX_F", "primary")).toBe(false);
  });
});

describe("isRtoBackpack", () => {
  it("detects radio backpacks by class or displayName and excludes EOD jammers", () => {
    expect(isRtoBackpack()).toBe(false);
    expect(isRtoBackpack("", "")).toBe(false);
    expect(isRtoBackpack("ilbe_eodJammer_olive")).toBe(false);
    expect(isRtoBackpack("B_AssaultPack_blk", "EOD Jammer")).toBe(false);

    expect(isRtoBackpack("TFAR_rt1523g_big")).toBe(true);
    expect(isRtoBackpack("B_RadioBag_01_wdl_F")).toBe(true);
    expect(isRtoBackpack("acre_prc117f_bag")).toBe(true);
    expect(isRtoBackpack("rhs_r148")).toBe(true);
    expect(isRtoBackpack("UK3CB_BAF_B_Bergen_MTP_JTAC_H_A")).toBe(true);
    expect(isRtoBackpack(undefined, "AN/PRC-117F Manpack")).toBe(true);
    expect(isRtoBackpack("B_AssaultPack_khk", "Assault Pack")).toBe(false);
  });
});

describe("resolveSoldierKit", () => {
  it("returns default kit when no inputs are provided", () => {
    expect(resolveSoldierKit()).toEqual({
      weapon: "rifle",
      hasLauncher: false,
      hasRtoBackpack: false,
    });
    expect(resolveSoldierKit(null, null, null, null, [])).toEqual({
      weapon: "rifle",
      hasLauncher: false,
      hasRtoBackpack: false,
    });
  });

  it("uses live inventory and radio snapshots when available", () => {
    const lrRadio = makeRadio([{ class: "rt1523g", type: "LR" }]);
    const srRadio = makeRadio([{ class: "prc152", type: "SR" }]);
    const untypedRadio = {
      unitId: 1,
      radios: [{ class: "generic", mod: "tfar", channel: 1, frequency: 50, code: "", rangeMeters: 0, additional: false }],
    } as unknown as RadioSnapshot;
    const emptyRadio = makeRadio([]);

    // Primary MG + launcher + LR radio (skips backpack lookup because LR radio already set flag).
    const invFull = makeInventory({
      backpack: { class: "B_AssaultPack_khk", name: "Assault Pack" },
      weapons: [
        { class: "LMG_Mk200_F", name: "Mk200", slot: "primary" },
        { class: "launch_NLAW_F", name: "PCML", slot: "secondary" },
        { class: "hgun_P07_F", name: "P07", slot: "handgun" },
      ],
    });
    expect(resolveSoldierKit(invFull, lrRadio)).toEqual({
      weapon: "mg",
      hasLauncher: true,
      hasRtoBackpack: true,
    });

    // RTO detected from backpack when radio snapshot only has SR / missing type / no radios.
    const invRtoHandgun = makeInventory({
      backpack: { class: "B_RadioBag_01_wdl_F", name: "Radio Bag" },
      weapons: [
        { class: "hgun_esd_01_F", name: "Spectrum Device", slot: "handgun" },
        { class: "hgun_ACPC2_F", name: "ACP-C2", slot: "handgun" },
        { class: "Binocular", name: "Binoculars" },
      ],
    });
    expect(resolveSoldierKit(invRtoHandgun, srRadio)).toEqual({
      weapon: "pistol",
      hasLauncher: false,
      hasRtoBackpack: true,
    });
    expect(resolveSoldierKit(invRtoHandgun, untypedRadio).hasRtoBackpack).toBe(true);
    expect(resolveSoldierKit(invRtoHandgun, emptyRadio).hasRtoBackpack).toBe(true);

    // Inventory with missing weapons array defaults to rifle.
    expect(resolveSoldierKit({} as InventorySnapshot, null)).toEqual({
      weapon: "rifle",
      hasLauncher: false,
      hasRtoBackpack: false,
    });

    // Weapon entry with undefined slot exercises the nullish-coalescing slot fallback.
    const invUndefinedSlot = {
      unitId: 1,
      load: 0,
      uniform: { class: "U_B_CombatUniform", items: [] },
      vest: { class: "V_PlateCarrier1", items: [] },
      backpack: { class: "", items: [] },
      headgear: { class: "" },
      goggles: { class: "" },
      weapons: [{ class: "launch_NLAW_F", name: "PCML", slot: undefined, attachments: [] }],
      assignedItems: [],
      magazines: [],
    } as unknown as InventorySnapshot;
    expect(resolveSoldierKit(invUndefinedSlot, null)).toEqual({
      weapon: "rifle",
      hasLauncher: true,
      hasRtoBackpack: false,
    });
  });

  it("derives kit from observed weapons with bracket stripping and vehicle-weapon filtering", () => {
    // Magazine suffix stripped, vehicle weapon ignored, launcher detected, MG not overwritten by later rifle.
    expect(
      resolveSoldierKit(null, null, null, null, [
        "",
        "Browning M2HB",
        "rhs_weap_rpg7 [PG-7V]",
        "PKM [100rnd PKM]",
        "arifle_AKM_F",
        "   ",
        "[mag_only]",
      ]),
    ).toEqual({
      weapon: "mg",
      hasLauncher: true,
      hasRtoBackpack: false,
    });

    // Marksman observed weapon wins over rifle and pistol.
    expect(resolveSoldierKit(null, null, null, null, ["hgun_P07_F", "srifle_EBR_F"])).toEqual({
      weapon: "marksman",
      hasLauncher: false,
      hasRtoBackpack: false,
    });

    // Pistol-only observed weapons select pistol.
    expect(resolveSoldierKit(null, null, null, null, ["rhsusf_weap_glock17g4"])).toEqual({
      weapon: "pistol",
      hasLauncher: false,
      hasRtoBackpack: false,
    });
  });

  it("falls back to role strings and AI classnames while excluding assistant roles", () => {
    expect(resolveSoldierKit(null, null, "Radio Operator (JTAC)", null)).toEqual({
      weapon: "rifle",
      hasLauncher: false,
      hasRtoBackpack: true,
    });
    expect(resolveSoldierKit(null, null, "AT Specialist", null)).toEqual({
      weapon: "rifle",
      hasLauncher: true,
      hasRtoBackpack: false,
    });
    expect(resolveSoldierKit(null, null, "Machine Gunner", null)).toEqual({
      weapon: "mg",
      hasLauncher: false,
      hasRtoBackpack: false,
    });
    expect(resolveSoldierKit(null, null, null, "B_Soldier_M_F")).toEqual({
      weapon: "marksman",
      hasLauncher: false,
      hasRtoBackpack: false,
    });
    expect(resolveSoldierKit(null, null, "Heli Pilot", null)).toEqual({
      weapon: "pistol",
      hasLauncher: false,
      hasRtoBackpack: false,
    });

    // Assistant roles must NOT receive MG/launcher/marksman/pistol flags from role inference.
    expect(resolveSoldierKit(null, null, "Machine Gunner Assistant", "LOP_Infantry_MG_Asst")).toEqual({
      weapon: "rifle",
      hasLauncher: false,
      hasRtoBackpack: false,
    });
    expect(resolveSoldierKit(null, null, "AT Ammo Bearer", null)).toEqual({
      weapon: "rifle",
      hasLauncher: false,
      hasRtoBackpack: false,
    });

    // Observed primary weapon takes precedence over conflicting role string.
    expect(resolveSoldierKit(null, null, "Machine Gunner", null, ["arifle_MX_F"])).toEqual({
      weapon: "rifle",
      hasLauncher: false,
      hasRtoBackpack: false,
    });

    // Radio LR flag + existing observed pistol do not get overwritten by role fallback.
    const lrRadio = makeRadio([{ class: "prc117f", type: "LR", frequency: 35.0 }]);
    expect(resolveSoldierKit(null, lrRadio, "Heli Pilot", null, ["hgun_P07_F"])).toEqual({
      weapon: "pistol",
      hasLauncher: false,
      hasRtoBackpack: true,
    });

    // Role fallback still sets launcher when not observed, and skips setting it when already true.
    expect(resolveSoldierKit(null, null, "Rifleman (AT)", null, ["launch_MRAWS_green_F"])).toEqual({
      weapon: "rifle",
      hasLauncher: true,
      hasRtoBackpack: false,
    });
  });
});
