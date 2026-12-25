import { describe, it, expect } from "vitest";

import {
  DEFAULT_AIR_FRICTION,
  DEFAULT_BULLET_SPEED_MPS,
  MAX_FLIGHT_TIME_SEC,
  MIN_FLIGHT_TIME_SEC,
  activeWeaponFromInventory,
  ballisticDistanceAtTime,
  ballisticFlightTime,
  ballisticProgress,
  hasTrajectoryMetadata,
  parseCombatWeaponText,
  resolveShotBallistics,
} from "../ballistics";
import { MunitionsCatalogIndex } from "../../data/munitions";
import type { InventorySnapshot } from "../../data/types";

describe("ballistics kinematics", () => {
  it("computes linear distance when airFriction is zero and decelerated distance with negative drag", () => {
    expect(ballisticDistanceAtTime(800, 0, 0.5)).toBeCloseTo(400, 5);
    const withDrag = ballisticDistanceAtTime(800, -0.001, 0.5);
    expect(withDrag).toBeGreaterThan(300);
    expect(withDrag).toBeLessThan(400);

    expect(ballisticDistanceAtTime(0, -0.001, 1)).toBe(0);
    expect(ballisticDistanceAtTime(800, -0.001, 0)).toBe(0);
    expect(ballisticDistanceAtTime(Number.NaN, -0.001, 1)).toBe(0);
  });

  it("computes analytical flight time and clamps to [MIN_FLIGHT_TIME_SEC, MAX_FLIGHT_TIME_SEC]", () => {
    expect(ballisticFlightTime(400, 800, 0)).toBeCloseTo(0.5, 5);
    const dragged = ballisticFlightTime(400, 800, -0.001);
    expect(dragged).toBeGreaterThan(0.5);
    expect(dragged).toBeLessThan(1.0);

    // Zero/invalid distance or speed falls back to minimum flight time.
    expect(ballisticFlightTime(0, 800, -0.001)).toBe(MIN_FLIGHT_TIME_SEC);
    expect(ballisticFlightTime(100, 0, -0.001)).toBe(MIN_FLIGHT_TIME_SEC);
    // Point-blank clamps to minimum.
    expect(ballisticFlightTime(1, 1000, -0.001)).toBe(MIN_FLIGHT_TIME_SEC);
    // Extreme distance clamps to maximum.
    expect(ballisticFlightTime(100000, 100, -0.002)).toBe(MAX_FLIGHT_TIME_SEC);
  });

  it("returns normalized [0, 1] progress along the shot path", () => {
    expect(ballisticProgress(0, 500, 800, -0.001)).toBe(0);
    expect(ballisticProgress(-0.1, 500, 800, -0.001)).toBe(0);
    expect(ballisticProgress(0.2, 0, 800, -0.001)).toBe(1);
    const mid = ballisticProgress(0.25, 500, 800, 0);
    expect(mid).toBeCloseTo(0.4, 5);
    expect(ballisticProgress(2.0, 500, 800, 0)).toBe(1);
  });
});

describe("hasTrajectoryMetadata", () => {
  it("enables advanced trajectories by default when captureDelayMs is valid, even without a catalog", () => {
    expect(hasTrajectoryMetadata(1000, null)).toBe(true);
    expect(hasTrajectoryMetadata(1000, undefined)).toBe(true);
    expect(hasTrajectoryMetadata(0, null)).toBe(false);
    expect(hasTrajectoryMetadata(Number.NaN, null)).toBe(false);
  });

  it("respects server ballistics feature toggle", () => {
    const disabled = new MunitionsCatalogIndex({
      schemaVersion: 1,
      features: { explosives: true, ballistics: false },
      sourceCount: 0,
      munitionCount: 0,
      munitions: [],
    });
    expect(hasTrajectoryMetadata(1000, disabled)).toBe(false);

    const enabled = new MunitionsCatalogIndex({
      schemaVersion: 1,
      features: { explosives: true, ballistics: true },
      sourceCount: 0,
      munitionCount: 0,
      munitions: [],
    });
    expect(hasTrajectoryMetadata(1000, enabled)).toBe(true);
  });
});

describe("activeWeaponFromInventory", () => {
  const catalog = new MunitionsCatalogIndex({
    schemaVersion: 1,
    sourceCount: 1,
    munitionCount: 0,
    ballisticCount: 3,
    munitions: [],
    ballistics: [
      {
        ammo: "G_40mm_HE",
        initSpeed: 80,
        magazines: ["1Rnd_HE_Grenade_shell"],
      },
      {
        ammo: "B_65x39_Caseless",
        initSpeed: 800,
        weapons: ["arifle_MX_GL_F", "arifle_MX_F"],
        magazines: ["30Rnd_65x39_caseless_mag", "30Rnd_65x39_subsonic_mag"],
        magazineSpeeds: { "30rnd_65x39_subsonic_mag": 300 },
        weaponSpeeds: { arifle_mx_f: -1.05 },
      },
      {
        ammo: "B_9x21_Ball",
        initSpeed: 370,
        weapons: ["hgun_P07_F"],
        magazines: ["16Rnd_9x21_Mag"],
      },
    ],
  });

  it("picks primary weapon and only pairs a catalog-compatible loaded magazine (preventing UGL/pistol hijack)", () => {
    expect(activeWeaponFromInventory(undefined, catalog)).toEqual({});

    // MX 3GL with loaded 40mm UGL listed BEFORE loaded 6.5mm rifle magazine:
    // must pick the rifle's 6.5mm magazine (800 m/s), NOT the 40mm UGL (80 m/s).
    const mx3gl = {
      unitId: 1,
      weapons: [
        { slot: "handgun", class: "hgun_P07_F", name: "P07", attachments: [] },
        { slot: "primary", class: "arifle_MX_GL_F", name: "MX 3GL", attachments: [] },
      ],
      magazines: [
        { cat: "grenades", class: "HandGrenade", name: "M67", count: 2, loadedCount: 0, totalRounds: 2 },
        { cat: "magazines", class: "1Rnd_HE_Grenade_shell", name: "40mm HE", count: 3, loadedCount: 1, totalRounds: 3 },
        { cat: "magazines", class: "30Rnd_65x39_caseless_mag", name: "6.5mm Mag", count: 5, loadedCount: 1, totalRounds: 150 },
      ],
    } as unknown as InventorySnapshot;
    const picked = activeWeaponFromInventory(mx3gl, catalog);
    expect(picked).toEqual({
      weaponClass: "arifle_MX_GL_F",
      weaponName: "MX 3GL",
      magazineClass: "30Rnd_65x39_caseless_mag",
    });
    expect(resolveShotBallistics({ ...picked, catalog }).speedMps).toBe(800);

    // MX 3GL with ONLY an unrelated loaded 40mm UGL round: omit magazine so weapon resolves (800 m/s).
    const onlyUglLoaded = {
      unitId: 1,
      weapons: [{ slot: "primary", class: "arifle_MX_GL_F", name: "MX 3GL", attachments: [] }],
      magazines: [{ cat: "magazines", class: "1Rnd_HE_Grenade_shell", name: "40mm HE", count: 3, loadedCount: 1, totalRounds: 3 }],
    } as unknown as InventorySnapshot;
    const pickedOnlyUgl = activeWeaponFromInventory(onlyUglLoaded, catalog);
    expect(pickedOnlyUgl.magazineClass).toBeUndefined();
    expect(resolveShotBallistics({ ...pickedOnlyUgl, catalog }).speedMps).toBe(800);

    // Without a catalog, do not attach an unverified magazine to a known weapon.
    expect(activeWeaponFromInventory(onlyUglLoaded, null)).toEqual({
      weaponClass: "arifle_MX_GL_F",
      weaponName: "MX 3GL",
      magazineClass: undefined,
    });

    // Subsonic magazine linked to primary rifle resolves its per-magazine speed * weapon multiplier.
    const subsonic = {
      unitId: 2,
      weapons: [{ slot: "primary", class: "arifle_MX_F", name: "MX", attachments: [] }],
      magazines: [{ cat: "magazines", class: "30Rnd_65x39_subsonic_mag", name: "6.5mm Sub", count: 2, loadedCount: 1, totalRounds: 60 }],
    } as unknown as InventorySnapshot;
    const subPicked = activeWeaponFromInventory(subsonic, catalog);
    expect(resolveShotBallistics({ ...subPicked, catalog }).speedMps).toBe(315);

    // Handgun-only with compatible unloaded magazine.
    const handgunOnly = {
      unitId: 3,
      weapons: [{ slot: "handgun", class: "hgun_P07_F", name: "P07", attachments: [] }],
      magazines: [{ cat: "magazines", class: "16Rnd_9x21_Mag", name: "9mm", count: 2, loadedCount: 0, totalRounds: 32 }],
    } as unknown as InventorySnapshot;
    expect(activeWeaponFromInventory(handgunOnly, catalog)).toEqual({
      weaponClass: "hgun_P07_F",
      weaponName: "P07",
      magazineClass: "16Rnd_9x21_Mag",
    });

    // Inventory with no weapon entries falls back to the first magazine.
    const magsOnly = {
      unitId: 4,
      weapons: [],
      magazines: [{ cat: "magazines", class: "16Rnd_9x21_Mag", name: "9mm", count: 1, loadedCount: 1, totalRounds: 16 }],
    } as unknown as InventorySnapshot;
    expect(activeWeaponFromInventory(magsOnly, catalog)).toEqual({
      weaponClass: undefined,
      weaponName: undefined,
      magazineClass: "16Rnd_9x21_Mag",
    });
  });
});

describe("resolveShotBallistics", () => {
  const catalog = new MunitionsCatalogIndex({
    schemaVersion: 1,
    sourceCount: 1,
    munitionCount: 0,
    ballisticCount: 2,
    munitions: [],
    ballistics: [
      {
        ammo: "B_9x19_Ball",
        displayName: "9x19mm",
        initSpeed: 375,
        airFriction: -0.0015,
        weapons: ["ACR_A3_smg_EVO"],
        magazines: ["ACR_A3_30Rnd_9x19_EVO"],
        aliases: ["CZ Scorpion EVO"],
      },
      {
        ammo: "B_556x45_Ball",
        initSpeed: 890,
        magazines: ["30Rnd_556x45_Stanag"],
      },
    ],
  });

  it("resolves exact muzzle velocity and drag from the catalog when matched", () => {
    expect(resolveShotBallistics({ weaponClass: "ACR_A3_smg_EVO", catalog })).toEqual({
      speedMps: 375,
      airFriction: -0.0015,
      source: "catalog",
    });
    // Catalog entry without explicit airFriction uses default drag.
    expect(resolveShotBallistics({ magazineClass: "30Rnd_556x45_Stanag", catalog })).toEqual({
      speedMps: 890,
      airFriction: DEFAULT_AIR_FRICTION,
      source: "catalog",
    });
  });

  it("falls back to vehicle and weapon heuristics when no catalog matches", () => {
    expect(resolveShotBallistics({ entityType: "tank" }).speedMps).toBe(1550);
    expect(resolveShotBallistics({ entityType: "apc" }).speedMps).toBe(1050);
    expect(resolveShotBallistics({ entityType: "heli" }).speedMps).toBe(1000);
    expect(resolveShotBallistics({ entityType: "staticMortar" }).speedMps).toBe(220);
    expect(resolveShotBallistics({ entityType: "staticWeapon" }).speedMps).toBe(900);

    expect(resolveShotBallistics({ weaponClass: "arifle_ASVAL_subsonic" }).speedMps).toBe(295);
    expect(resolveShotBallistics({ weaponClass: "rhsusf_weap_glock17g4" }).speedMps).toBe(380);
    expect(resolveShotBallistics({ weaponClass: "rhs_weap_M590_shotgun" }).speedMps).toBe(400);
    expect(resolveShotBallistics({ weaponClass: "srifle_M107" }).speedMps).toBe(920);
    expect(resolveShotBallistics({ weaponClass: "rhs_weap_akm" }).speedMps).toBe(715);
    expect(resolveShotBallistics({ weaponClass: "rhs_weap_m240B" }).speedMps).toBe(835);
    expect(resolveShotBallistics({ weaponClass: "rhs_weap_m4a1" }).speedMps).toBe(880);

    expect(resolveShotBallistics({})).toEqual({
      speedMps: DEFAULT_BULLET_SPEED_MPS,
      airFriction: DEFAULT_AIR_FRICTION,
      source: "default",
    });
  });

  it("parses OCAP combat weapon strings and resolves display-name magazine and weapon overrides", () => {
    expect(parseCombatWeaponText(undefined)).toEqual({});
    expect(parseCombatWeaponText("   ")).toEqual({});
    expect(parseCombatWeaponText("AS Val 9x39")).toEqual({ weapon: "AS Val 9x39" });
    expect(parseCombatWeaponText("MXC 6.5 mm [5.56 mm 30Rnd Mag]")).toEqual({
      weapon: "MXC 6.5 mm",
      magazine: "5.56 mm 30Rnd Mag",
    });
    expect(parseCombatWeaponText("M1A2 Abrams: 120mm Cannon [M829 APFSDS]")).toEqual({
      weapon: "120mm Cannon",
      magazine: "M829 APFSDS",
    });
    expect(parseCombatWeaponText("[OnlyMag]")).toEqual({
      weapon: undefined,
      magazine: "OnlyMag",
    });

    const displayCat = new MunitionsCatalogIndex({
      schemaVersion: 1,
      sourceCount: 1,
      munitionCount: 0,
      ballisticCount: 1,
      munitions: [],
      ballistics: [
        {
          ammo: "B_556x45_Ball",
          displayName: "5.56 mm 30Rnd Mag",
          initSpeed: 920,
          airFriction: -0.0011,
          magazines: ["30Rnd_556_Std", "30Rnd_556_Sub"],
          weapons: ["arifle_MXC_F"],
          aliases: ["5.56 mm 30Rnd Sub", "MXC 6.5 mm"],
          magazineSpeeds: { "30rnd_556_sub": 310, "5.56 mm 30rnd sub": 310 },
          weaponSpeeds: { arifle_mxc_f: -0.8, "mxc 6.5 mm": -0.8 },
        },
      ],
    });

    // Native v2 display names apply both magazineSpeeds and weaponSpeeds.
    expect(resolveShotBallistics({
      weaponClass: "MXC 6.5 mm",
      magazineClass: "5.56 mm 30Rnd Mag",
      catalog: displayCat,
    }).speedMps).toBe(736);
    expect(resolveShotBallistics({
      weaponClass: "MXC 6.5 mm",
      magazineClass: "5.56 mm 30Rnd Sub",
      catalog: displayCat,
    }).speedMps).toBe(248);

    // Parsed combat event string resolves the exact same catalog speed.
    const parsed = parseCombatWeaponText("MXC 6.5 mm [5.56 mm 30Rnd Sub]");
    expect(resolveShotBallistics({
      weaponClass: parsed.weapon,
      magazineClass: parsed.magazine,
      weaponName: parsed.weapon,
      catalog: displayCat,
    }).speedMps).toBe(248);
  });
});
