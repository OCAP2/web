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
  it("picks primary weapon and loaded magazine, falling back to handgun/first weapon", () => {
    expect(activeWeaponFromInventory(undefined)).toEqual({});
    const inv = {
      unitId: 1,
      weapons: [
        { slot: "handgun", class: "hgun_P07_F", name: "P07", attachments: [] },
        { slot: "primary", class: "arifle_MX_F", name: "MX 6.5mm", attachments: [] },
      ],
      magazines: [
        { cat: "grenades", class: "HandGrenade", name: "M67", count: 2, loadedCount: 0, totalRounds: 2 },
        { cat: "magazines", class: "30Rnd_65x39_caseless_mag", name: "6.5mm Mag", count: 5, loadedCount: 1, totalRounds: 150 },
      ],
    } as unknown as InventorySnapshot;
    expect(activeWeaponFromInventory(inv)).toEqual({
      weaponClass: "arifle_MX_F",
      weaponName: "MX 6.5mm",
      magazineClass: "30Rnd_65x39_caseless_mag",
    });

    const handgunOnly = {
      unitId: 2,
      weapons: [{ slot: "handgun", class: "hgun_P07_F", name: "P07", attachments: [] }],
      magazines: [{ cat: "magazines", class: "16Rnd_9x21_Mag", name: "9mm", count: 2, loadedCount: 0, totalRounds: 32 }],
    } as unknown as InventorySnapshot;
    expect(activeWeaponFromInventory(handgunOnly)).toEqual({
      weaponClass: "hgun_P07_F",
      weaponName: "P07",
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
});
