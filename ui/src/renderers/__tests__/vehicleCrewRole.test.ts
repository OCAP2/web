import { describe, it, expect, vi } from "vitest";
import {
  crewRoleIconSvg,
  drawCrewRoleIcon,
  resolveVehicleCrewRole,
  sortCrewMembers,
  VEHICLE_CREW_ROLE_I18N_KEYS,
  VEHICLE_CREW_ROLE_LABELS,
  VEHICLE_CREW_ROLE_ORDER,
  type VehicleCrewRole,
} from "../vehicleCrewRole";

const ALL_ROLES: VehicleCrewRole[] = ["driver", "gunner", "commander", "loader", "passenger"];

describe("resolveVehicleCrewRole", () => {
  it("returns undefined for missing, empty, or unknown roles", () => {
    expect(resolveVehicleCrewRole()).toBeUndefined();
    expect(resolveVehicleCrewRole("")).toBeUndefined();
    expect(resolveVehicleCrewRole("   ")).toBeUndefined();
    expect(resolveVehicleCrewRole("spectator")).toBeUndefined();
  });

  it("maps direct Arma 3 fullCrew and explicit role strings", () => {
    expect(resolveVehicleCrewRole("driver")).toBe("driver");
    expect(resolveVehicleCrewRole("DRIVER")).toBe("driver");
    expect(resolveVehicleCrewRole("pilot")).toBe("driver");
    expect(resolveVehicleCrewRole("co-pilot")).toBe("driver");
    expect(resolveVehicleCrewRole("commander")).toBe("commander");
    expect(resolveVehicleCrewRole("gunner")).toBe("gunner");
    expect(resolveVehicleCrewRole("loader")).toBe("loader");
    expect(resolveVehicleCrewRole("cargo")).toBe("passenger");
    expect(resolveVehicleCrewRole("passenger")).toBe("passenger");
  });

  it("disambiguates Arma 3 secondary Turret seats using unitRole candidates", () => {
    expect(resolveVehicleCrewRole("Turret", "Tank Loader")).toBe("loader");
    expect(resolveVehicleCrewRole("Turret", "Vehicle Commander")).toBe("commander");
    expect(resolveVehicleCrewRole("Turret", "Co-Pilot")).toBe("driver");
    expect(resolveVehicleCrewRole("Turret", "Pilot")).toBe("driver");
    expect(resolveVehicleCrewRole("Turret", "Door Gunner")).toBe("gunner");
    expect(resolveVehicleCrewRole("Turret", "")).toBe("gunner");
    expect(resolveVehicleCrewRole("Turret")).toBe("gunner");
    // Checks all candidates when per-frame role is generic and manifest role has the keyword (and vice versa)
    expect(resolveVehicleCrewRole("Turret", "Man", "Tank Loader")).toBe("loader");
    expect(resolveVehicleCrewRole("Turret", "Tank Loader", "Crewman")).toBe("loader");
    expect(resolveVehicleCrewRole("Turret", "", "Vehicle Commander")).toBe("commander");
    expect(resolveVehicleCrewRole("Turret", undefined, "Co-Pilot")).toBe("driver");
  });
});

describe("sortCrewMembers", () => {
  it("orders crew by seat priority and preserves relative order for ties", () => {
    const input = [
      { name: "Unknown1" },
      { name: "Pax1", role: "passenger" as const },
      { name: "Loader1", role: "loader" as const },
      { name: "Gunner1", role: "gunner" as const },
      { name: "Cmd1", role: "commander" as const },
      { name: "Driver1", role: "driver" as const },
      { name: "Pax2", role: "passenger" as const },
      { name: "Unknown2" },
    ];
    const sorted = sortCrewMembers(input);
    expect(sorted.map((m) => m.name)).toEqual([
      "Driver1",
      "Cmd1",
      "Gunner1",
      "Loader1",
      "Pax1",
      "Pax2",
      "Unknown1",
      "Unknown2",
    ]);
    // Does not mutate input
    expect(input[0].name).toBe("Unknown1");
  });
});

describe("crew role metadata and icons", () => {
  it("defines order, label, and i18n key for every role", () => {
    for (const role of ALL_ROLES) {
      expect(typeof VEHICLE_CREW_ROLE_ORDER[role]).toBe("number");
      expect(VEHICLE_CREW_ROLE_LABELS[role].length).toBeGreaterThan(0);
      expect(VEHICLE_CREW_ROLE_I18N_KEYS[role]).toBe(`vehicle_role_${role}`);
    }
  });

  it("draws distinct vector paths on Canvas2D for all 5 roles", () => {
    for (const role of ALL_ROLES) {
      const ctx = {
        beginPath: vi.fn(),
        arc: vi.fn(),
        moveTo: vi.fn(),
        lineTo: vi.fn(),
        closePath: vi.fn(),
        stroke: vi.fn(),
        fill: vi.fn(),
        strokeStyle: "",
        fillStyle: "",
        lineWidth: 0,
        lineCap: "butt",
        lineJoin: "miter",
      } as unknown as CanvasRenderingContext2D;

      drawCrewRoleIcon(ctx, role, 10, 20, 12, "#ffffff");

      expect(ctx.strokeStyle).toBe("#ffffff");
      expect(ctx.fillStyle).toBe("#ffffff");
      expect(ctx.lineCap).toBe("butt");
      expect(ctx.lineJoin).toBe("miter");
      expect(ctx.beginPath).toHaveBeenCalled();
      if (role === "loader") {
        expect(ctx.fill).toHaveBeenCalledTimes(3);
        expect(ctx.closePath).toHaveBeenCalledTimes(3);
      } else {
        expect(ctx.stroke).toHaveBeenCalled();
      }
    }
  });

  it("generates inline SVG icons with role attributes for all 5 roles", () => {
    for (const role of ALL_ROLES) {
      const svg = crewRoleIconSvg(role);
      expect(svg).toContain(`data-role="${role}"`);
      expect(svg).toContain('viewBox="0 0 16 16"');
      expect(svg).toContain("</svg>");
    }
  });
});
