import { describe, it, expect } from "vitest";
import type { EntityDef } from "../../data/types";
import {
  EXCLUDED_HELPER_VEHICLE_CLASSES,
  isExcludedHelperVehicle,
} from "../helperVehicles";

function makeEntity(overrides: Partial<EntityDef> = {}): EntityDef {
  return {
    id: 1,
    type: "heli",
    name: "UH-60M",
    side: "CIV",
    groupName: "",
    isPlayer: false,
    startFrame: 0,
    endFrame: 100,
    ...overrides,
  };
}

describe("isExcludedHelperVehicle", () => {
  it("never excludes man or zeus units regardless of name or className", () => {
    expect(isExcludedHelperVehicle(makeEntity({ type: "man", name: "Helicopter" }))).toBe(false);
    expect(
      isExcludedHelperVehicle(
        makeEntity({ type: "man", name: "Player", className: "ace_fastroping_helper" }),
      ),
    ).toBe(false);
    expect(isExcludedHelperVehicle(makeEntity({ type: "zeus", name: "Helicopter" }))).toBe(false);
  });

  it("excludes all known ACE3 FRIES, fastroping, and refuel helper classnames (case-insensitive)", () => {
    for (const cls of [
      "ACE_friesBase",
      "ACE_friesAnchorBar",
      "ACE_friesGantry",
      "ACE_friesGantryReverse",
      "ace_fastroping_helper",
      "ACE_fastroping_helper",
      "ace_refuel_helper",
    ]) {
      expect(EXCLUDED_HELPER_VEHICLE_CLASSES.has(cls.toLowerCase())).toBe(true);
      expect(
        isExcludedHelperVehicle(makeEntity({ type: "heli", name: "Helicopter", className: cls })),
      ).toBe(true);
      expect(
        isExcludedHelperVehicle(makeEntity({ type: "unknown", name: "Refuel Helper", className: `  ${cls}  ` })),
      ).toBe(true);
    }
  });

  it("keeps real helicopters when a non-helper className is recorded even if displayName is Helicopter", () => {
    expect(
      isExcludedHelperVehicle(makeEntity({ type: "heli", name: "UH-60M", className: "B_Heli_Transport_01_F" })),
    ).toBe(false);
    expect(
      isExcludedHelperVehicle(makeEntity({ type: "heli", name: "Helicopter", className: "Custom_Heli_F" })),
    ).toBe(false);
  });

  it("excludes legacy v1 dummy Helicopter entities without className and without crew", () => {
    expect(isExcludedHelperVehicle(makeEntity({ type: "heli", name: "Helicopter" }))).toBe(true);
    expect(isExcludedHelperVehicle(makeEntity({ type: "heli", name: "  helicopter  ", className: "   " }))).toBe(true);
    expect(
      isExcludedHelperVehicle(
        makeEntity({
          type: "heli",
          name: "Helicopter",
          positions: [
            { position: [100, 200, 20], direction: 0, alive: 1 },
            { position: [100, 200, 20], direction: 0, alive: 1, crewIds: [] },
          ],
        }),
      ),
    ).toBe(true);
  });

  it("keeps legacy v1 real helicopters and any occupied Helicopter entity", () => {
    expect(isExcludedHelperVehicle(makeEntity({ type: "heli", name: "UH-60M" }))).toBe(false);
    expect(isExcludedHelperVehicle(makeEntity({ type: "heli", name: "MH-9 Hummingbird" }))).toBe(false);
    expect(isExcludedHelperVehicle(makeEntity({ type: "car", name: "Helicopter" }))).toBe(false);
    expect(
      isExcludedHelperVehicle(
        makeEntity({
          type: "heli",
          name: "Helicopter",
          positions: [
            { position: [100, 200, 20], direction: 0, alive: 1, crewIds: [7] },
          ],
        }),
      ),
    ).toBe(false);
  });
});
