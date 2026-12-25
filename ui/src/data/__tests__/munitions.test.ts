import { describe, it, expect, vi, afterEach } from "vitest";

import {
  CATEGORY_DEFAULTS,
  MunitionsCatalogIndex,
  deriveBlastRadii,
  effectiveBallisticSpeed,
  normalizeIconName,
  resolveExplosionPayload,
  type BallisticEntry,
  type MunitionsCatalog,
} from "../munitions";
import { ApiClient } from "../apiClient";
import type { ExplosionPayload } from "../types";

const SAMPLE_CATALOG: MunitionsCatalog = {
  schemaVersion: 1,
  sourceCount: 1,
  munitionCount: 5,
  ballisticCount: 2,
  munitions: [
    {
      ammo: "G_40mm_HE",
      displayName: "40 mm HE Grenade Round",
      aliases: ["40mm HE Grenade Round (L123)"],
      magazines: ["1Rnd_HE_Grenade_shell", "3Rnd_HE_Grenade_shell"],
      icons: ["gear_ugl_slug_ca"],
      category: "ugl",
      simulation: "shotShell",
      indirectHit: 8,
      indirectHitRange: 6,
      explosive: 1,
      tags: ["he", "ugl"],
      coreRadius: 6,
      blastRadius: 15,
    },
    {
      ammo: "DemoCharge_Remote_Ammo",
      displayName: "M112 Demolition Block",
      magazines: ["DemoCharge_Remote_Mag"],
      icons: ["gear_c4_charge_small_ca"],
      category: "explosive",
      simulation: "shotMine",
      indirectHit: 1000,
      indirectHitRange: 5,
      explosive: 1,
      tags: ["he"],
      coreRadius: 5,
      blastRadius: 17.5,
    },
    {
      ammo: "R_PG32V_F",
      displayName: "RPG-42 Rocket",
      magazines: ["RPG32_F"],
      icons: ["gear_rpg32_rocket_ca"],
      category: "rocket",
      simulation: "shotRocket",
      indirectHit: 20,
      indirectHitRange: 4,
      explosive: 0.4,
      tags: ["heat"],
      coreRadius: 4,
      blastRadius: 8,
    },
    {
      ammo: "Sh_82mm_AMOS",
      displayName: "82mm HE Mortar",
      category: "mortar",
      simulation: "shotShell",
      indirectHit: 120,
      indirectHitRange: 18,
      explosive: 0.9,
      aceFrag: { enabled: 1, metal: 3000, charge: 420 },
      coreRadius: 18,
      blastRadius: 52.8,
    },
    {
      ammo: "SmokeShell",
      displayName: "M83 Smoke Grenade (White)",
      category: "non_explosive",
      simulation: "shotSmokeX",
      icons: ["gear_smokegrenade_white_ca"],
      coreRadius: 0,
      blastRadius: 0,
    },
  ],
  ballistics: [
    {
      ammo: "B_556x45_Ball",
      displayName: "5.56mm NATO",
      initSpeed: 900,
      airFriction: -0.0012,
      magazines: ["30Rnd_556_Std", "30Rnd_556_Sub"],
      weapons: ["arifle_MX_F", "arifle_Carbine_F"],
      aliases: ["MX 6.5mm"],
      magazineSpeeds: { "30rnd_556_sub": 300 },
      weaponSpeeds: { arifle_mx_f: 950, arifle_carbine_f: -1.1 },
    },
    {
      ammo: "B_Invalid_Zero",
      initSpeed: 0,
    },
  ],
};

function makePayload(overrides: Partial<ExplosionPayload> = {}): ExplosionPayload {
  return {
    x: 1000,
    y: 2000,
    ammo: "G_40mm_HE",
    name: "G_40mm_HE",
    radius: 6,
    power: 8,
    firerId: 10,
    vehicleId: -1,
    side: "WEST",
    source: "projectile",
    ...overrides,
  };
}

describe("normalizeIconName", () => {
  it("extracts bare lowercase stem from Arma paths and magIcons prefixes", () => {
    expect(normalizeIconName("magIcons/gear_M67_CA.paa")).toBe("gear_m67_ca");
    expect(normalizeIconName("\\A3\\ui\\icon_rocket.png")).toBe("icon_rocket");
    expect(normalizeIconName("  ")).toBe("");
    expect(normalizeIconName(undefined)).toBe("");
    expect(normalizeIconName("/")).toBe("");
  });
});

describe("deriveBlastRadii", () => {
  it("returns zeros for non-positive or non-finite core radii", () => {
    expect(deriveBlastRadii(0, 10, 1, "grenade")).toEqual({ blastRadius: 0, fragRadius: 0 });
    expect(deriveBlastRadii(Number.NaN, 10, 1, "grenade")).toEqual({ blastRadius: 0, fragRadius: 0 });
  });

  it("scales outer radius by power, tapers large ordnance, and honours HEAT / low-explosive / ACE frag", () => {
    const u = deriveBlastRadii(6, 8, 1, "ugl", ["he", "ugl"]);
    expect(u.blastRadius).toBe(15);

    const heat = deriveBlastRadii(4, 20, 0.4, "rocket", ["heat"]);
    expect(heat.blastRadius).toBe(8);

    const lowExp = deriveBlastRadii(3, 12, 0.2, "explosive_ammo", []);
    expect(lowExp.blastRadius).toBe(5.4);

    const large = deriveBlastRadii(45, 180, 0.9, "rocket", ["he"]);
    expect(large.blastRadius).toBeGreaterThan(45);
    expect(large.blastRadius).toBeLessThan(120);

    const mortar = deriveBlastRadii(18, 120, 0.9, "mortar", ["he"], {
      enabled: 1,
      metal: 3000,
      charge: 420,
    });
    expect(mortar.fragRadius).toBeGreaterThan(18);
    expect(mortar.blastRadius).toBeGreaterThanOrEqual(mortar.fragRadius);

    // ACE frag with force=1 and large frag exceeding blast clamps blast up to fragRadius.
    const forcedFrag = deriveBlastRadii(5, 10, 0.5, "grenade", [], {
      force: 1,
      metal: 5000,
      charge: 500,
    });
    expect(forcedFrag.blastRadius).toBe(forcedFrag.fragRadius);

    // Frag tag forces frag bump even on rocket category.
    const fragRocket = deriveBlastRadii(5, 10, 1, "rocket", ["frag"]);
    expect(fragRocket.blastRadius).toBeGreaterThanOrEqual(11.5);

    // Non-AT mine gets frag bump; AT mine does not.
    const mine = deriveBlastRadii(6, 10, 1, "mine", []);
    expect(mine.blastRadius).toBeGreaterThanOrEqual(13.8);
    const atMine = deriveBlastRadii(6, 10, 1, "mine", ["at"]);
    expect(atMine.blastRadius).toBe(12);

    // No power uses base 2x multiplier.
    const noPower = deriveBlastRadii(5, 0, 0, "explosive_ammo", []);
    expect(noPower.blastRadius).toBe(10);
    expect(CATEGORY_DEFAULTS.grenade.blastRadius).toBe(15);
  });
});

describe("effectiveBallisticSpeed", () => {
  const entry: BallisticEntry = {
    ammo: "B_556x45_Ball",
    initSpeed: 900,
    magazineSpeeds: { "30rnd_556_sub": 300 },
    weaponSpeeds: { arifle_override: 950, arifle_mult: -1.1 },
  };

  it("applies magazine overrides and Arma weapon initSpeed overrides/multipliers", () => {
    expect(effectiveBallisticSpeed(entry)).toBe(900);
    expect(effectiveBallisticSpeed(entry, undefined, "30Rnd_556_Sub")).toBe(300);
    expect(effectiveBallisticSpeed(entry, "arifle_Override", "30Rnd_556_Sub")).toBe(950);
    expect(effectiveBallisticSpeed(entry, "arifle_Mult", "30Rnd_556_Sub")).toBe(330);
    expect(effectiveBallisticSpeed(entry, "arifle_Mult", "30Rnd_556_Std")).toBe(990);
    expect(effectiveBallisticSpeed(entry, "unknown", "unknown")).toBe(900);
  });
});

describe("MunitionsCatalogIndex", () => {
  const index = new MunitionsCatalogIndex(SAMPLE_CATALOG);

  it("resolves explosives by ammo, magazine, display name, alias, Weapon - Magazine label, and icon", () => {
    expect(index.size).toBe(5);
    expect(index.resolve("g_40mm_he")?.displayName).toBe("40 mm HE Grenade Round");
    expect(index.resolve("1Rnd_HE_Grenade_shell")?.ammo).toBe("G_40mm_HE");
    expect(index.resolve(undefined, "M203 - 40mm HE Grenade Round (L123)")?.ammo).toBe("G_40mm_HE");
    expect(index.resolve(undefined, "Launcher - RPG32_F")?.ammo).toBe("R_PG32V_F");
    expect(index.resolve(undefined, "Launcher - G_40mm_HE")?.ammo).toBe("G_40mm_HE");
    expect(index.resolve(undefined, "M112 Demolition Block")?.ammo).toBe("DemoCharge_Remote_Ammo");
    expect(index.resolve(undefined, "1Rnd_HE_Grenade_shell")?.ammo).toBe("G_40mm_HE");
    expect(index.resolve(undefined, "G_40mm_HE")?.ammo).toBe("G_40mm_HE");
    expect(index.resolve(undefined, "Prefix - ")?.ammo).toBeUndefined();
    expect(index.resolve(undefined, undefined, "magIcons/gear_C4_charge_small_CA.paa")?.ammo).toBe("DemoCharge_Remote_Ammo");
    expect(index.resolve("unknown", "unknown", "magIcons/none.paa")).toBeUndefined();
  });

  it("resolves ballistics by ammo, magazine, weapon, and display/alias while ignoring zero-speed entries", () => {
    expect(index.ballisticSize).toBe(1);
    expect(index.resolveBallistic(undefined, undefined, "B_556x45_Ball")?.initSpeed).toBe(900);
    expect(index.resolveBallistic(undefined, "30Rnd_556_Sub")?.ammo).toBe("B_556x45_Ball");
    expect(index.resolveBallistic("arifle_MX_F")?.ammo).toBe("B_556x45_Ball");
    expect(index.resolveBallistic(undefined, undefined, undefined, "MX 6.5mm")?.ammo).toBe("B_556x45_Ball");
    expect(index.resolveBallistic(undefined, undefined, undefined, "5.56mm NATO")?.ammo).toBe("B_556x45_Ball");
    expect(index.resolveBallistic("nope", "nope", "nope", "nope")).toBeUndefined();
    expect(index.resolveBallistic()).toBeUndefined();
  });

  it("returns undefined for an empty or null catalog", () => {
    const empty = new MunitionsCatalogIndex(null);
    expect(empty.size).toBe(0);
    expect(empty.ballisticSize).toBe(0);
    expect(empty.resolve("G_40mm_HE")).toBeUndefined();
    expect(empty.resolveBallistic("arifle_MX_F")).toBeUndefined();
  });
});

describe("resolveExplosionPayload", () => {
  const index = new MunitionsCatalogIndex(SAMPLE_CATALOG);

  it("replaces raw classname with catalog displayName and computes outerRadius", () => {
    const resolved = resolveExplosionPayload(makePayload(), index);
    expect(resolved.name).toBe("40 mm HE Grenade Round");
    expect(resolved.radius).toBe(6);
    expect(resolved.outerRadius).toBe(15);
    expect(resolved.category).toBe("ugl");
  });

  it("leaves recorded payload untouched when server disables catalog explosive enrichment", () => {
    const disabled = new MunitionsCatalogIndex({
      ...SAMPLE_CATALOG,
      features: { explosives: false, ballistics: true },
    });
    const raw = makePayload();
    expect(resolveExplosionPayload(raw, disabled)).toBe(raw);
  });

  it("preserves explicit human-readable names and falls back cleanly without a catalog", () => {
    const custom = resolveExplosionPayload(
      makePayload({ ammo: "Custom_Unknown_Rocket", name: "Custom Rocket", radius: 5, power: 20 }),
      null,
    );
    expect(custom.name).toBe("Custom Rocket");
    expect(custom.radius).toBe(5);
    expect(custom.outerRadius).toBeGreaterThan(5);
    expect(custom.category).toBe("rocket");

    // Uses catalog coreRadius and indirectHit when payload omits them.
    const fromCat = resolveExplosionPayload(
      makePayload({ ammo: "DemoCharge_Remote_Ammo", name: "", radius: 0, power: 0 }),
      index,
    );
    expect(fromCat.radius).toBe(5);
    expect(fromCat.outerRadius).toBeGreaterThan(10);
    expect(fromCat.name).toBe("M112 Demolition Block");

    // Zero radius with no match is returned unchanged.
    const zero = resolveExplosionPayload(makePayload({ ammo: "Missing", radius: 0 }), null);
    expect(zero.radius).toBe(0);

    // Covers category inference branches without a catalog.
    for (const [ammo, want] of [
      ["DemoCharge_X", "explosive"],
      ["APERSMine_X", "mine"],
      ["G_40mm_X", "ugl"],
      ["Bo_GBU12", "bomb"],
      ["Sh_82mm_X", "mortar"],
      ["Sh_155mm_X", "shell"],
      ["M_Hellfire_X", "missile"],
      ["GrenadeHand_X", "grenade"],
      ["B_30mm_HE", "explosive_ammo"],
    ] as const) {
      expect(resolveExplosionPayload(makePayload({ ammo, name: ammo, radius: 4 }), null).category).toBe(want);
    }
  });
});

describe("ApiClient.getMunitionsCatalog", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("fetches /api/v1/munitions and returns null on network or HTTP failure", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify(SAMPLE_CATALOG), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockRejectedValueOnce(new Error("offline"));

    const api = new ApiClient("http://localhost:5000/ocap");
    const cat = await api.getMunitionsCatalog();
    expect(cat?.munitionCount).toBe(5);
    expect(fetchSpy.mock.calls[0][0]).toBe("http://localhost:5000/ocap/api/v1/munitions");

    const fallback = await api.getMunitionsCatalog();
    expect(fallback).toBeNull();
  });
});
