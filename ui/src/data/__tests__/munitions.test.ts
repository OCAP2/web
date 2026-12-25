import { describe, it, expect, vi, afterEach } from "vitest";

import {
  CATEGORY_DEFAULTS,
  MunitionsCatalogIndex,
  classifyMarkerFallback,
  deriveBlastRadii,
  deriveMarkerExplosions,
  normalizeIconName,
  resolveExplosionPayload,
  type MunitionsCatalog,
} from "../munitions";
import { ApiClient } from "../apiClient";
import { FRAME_FOREVER, type ExplosionPayload, type MarkerDef } from "../types";

const SAMPLE_CATALOG: MunitionsCatalog = {
  schemaVersion: 1,
  sourceCount: 1,
  munitionCount: 5,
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

function makeMarker(overrides: Partial<MarkerDef> = {}): MarkerDef {
  return {
    shape: "ICON",
    type: "magIcons/gear_c4_charge_small_CA.paa",
    text: "M112 Demolition Block",
    side: "GLOBAL",
    color: "D96600",
    player: 23,
    alpha: 1,
    startFrame: 100,
    endFrame: 200,
    positions: [[100, [1050, 2050, 10], 0, 1]],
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

    // No power uses base 2x multiplier; mine non-AT frag bump.
    const mine = deriveBlastRadii(6, 10, 1, "mine", []);
    expect(mine.blastRadius).toBeGreaterThanOrEqual(13.8);
    const noPower = deriveBlastRadii(5, 0, 0, "explosive_ammo", []);
    expect(noPower.blastRadius).toBe(10);
  });
});

describe("MunitionsCatalogIndex", () => {
  const index = new MunitionsCatalogIndex(SAMPLE_CATALOG);

  it("resolves by ammo, magazine, display name, alias, Weapon - Magazine label, and icon", () => {
    expect(index.size).toBe(5);
    expect(index.resolve("g_40mm_he")?.displayName).toBe("40 mm HE Grenade Round");
    expect(index.resolve("1Rnd_HE_Grenade_shell")?.ammo).toBe("G_40mm_HE");
    expect(index.resolve(undefined, "M203 - 40mm HE Grenade Round (L123)")?.ammo).toBe("G_40mm_HE");
    expect(index.resolve(undefined, "Launcher - RPG32_F")?.ammo).toBe("R_PG32V_F");
    expect(index.resolve(undefined, "M112 Demolition Block")?.ammo).toBe("DemoCharge_Remote_Ammo");
    expect(index.resolve(undefined, undefined, "magIcons/gear_C4_charge_small_CA.paa")?.ammo).toBe("DemoCharge_Remote_Ammo");
    expect(index.resolve("unknown", "unknown", "magIcons/none.paa")).toBeUndefined();
  });

  it("returns undefined for an empty or null catalog", () => {
    const empty = new MunitionsCatalogIndex(null);
    expect(empty.size).toBe(0);
    expect(empty.resolve("G_40mm_HE")).toBeUndefined();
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

describe("classifyMarkerFallback", () => {
  it("excludes smoke, flares, stun grenades, countermeasures, and trailing dashes", () => {
    expect(classifyMarkerFallback("mil_triangle", "UH-60M LWIRCM - ")).toBeNull();
    expect(classifyMarkerFallback("magIcons/rdg2.paa", "Grenade - RDG-2 (White)")).toBeNull();
    expect(classifyMarkerFallback("magIcons/smoke.paa", "Smoke Grenade - M83 Smoke Grenade (White)")).toBeNull();
    expect(classifyMarkerFallback("magIcons/flare.paa", "M203 - M661 Illumination Flare (Green)")).toBeNull();
    expect(classifyMarkerFallback("magIcons/m84.paa", "Grenade - M84 Stun Grenade")).toBeNull();
    expect(classifyMarkerFallback("mil_triangle", "Mystery Unknown Object")).toBeNull();
  });

  it("classifies all explosive munition families with built-in defaults", () => {
    expect(classifyMarkerFallback("magIcons/c4.paa", "M112 Demolition Block")).toEqual({
      category: "explosive",
      ...CATEGORY_DEFAULTS.explosive,
    });
    expect(classifyMarkerFallback("Minefield", "Unknown")).toEqual({
      category: "mine",
      ...CATEGORY_DEFAULTS.mine,
    });
    expect(classifyMarkerFallback("magIcons/ugl.paa", "GP-25 - VOG25")?.category).toBe("ugl");
    expect(classifyMarkerFallback("mil_triangle", "GBU-12")?.category).toBe("bomb");
    expect(classifyMarkerFallback("mil_triangle", "82mm Mortar")?.category).toBe("mortar");
    expect(classifyMarkerFallback("mil_triangle", "155mm Artillery")?.category).toBe("shell");
    expect(classifyMarkerFallback("magIcons/rpg.paa", "RPG-32 - RPG-42 Rocket")?.category).toBe("rocket");
    expect(classifyMarkerFallback("mil_triangle", "AGM-114L Hellfire")?.category).toBe("missile");
    expect(classifyMarkerFallback("magIcons/rgn.paa", "RGN")?.category).toBe("grenade");
  });
});

describe("deriveMarkerExplosions", () => {
  const index = new MunitionsCatalogIndex(SAMPLE_CATALOG);

  it("derives detonations for unmatched explosive markers and skips non-explosives & duplicates", () => {
    const markers: MarkerDef[] = [
      // Unmatched M112 explosive -> should derive via catalog.
      makeMarker(),
      // Active un-detonated charge -> skipped.
      makeMarker({ endFrame: FRAME_FOREVER }),
      // Smoke grenade -> catalog marks non_explosive -> skipped.
      makeMarker({
        type: "magIcons/gear_smokegrenade_white_ca.paa",
        text: "Smoke Grenade - M83 Smoke Grenade (White)",
        endFrame: 210,
      }),
      // Countermeasure with trailing dash -> skipped.
      makeMarker({ type: "mil_triangle", text: "UH-60M LWIRCM - ", endFrame: 220 }),
      // Unmatched grenade without catalog entry -> uses fallback defaults.
      makeMarker({
        type: "magIcons/rhs_rgn_ca.paa",
        text: "RGN",
        endFrame: 230,
        positions: [[229, [3000, 4000, 0], 0, 1]],
      }),
      // Already covered by an existing explosion event -> deduplicated.
      makeMarker({
        type: "magIcons/gear_rpg32_rocket_ca.paa",
        text: "RPG-32 - RPG-42 Rocket",
        endFrame: 300,
        positions: [[299, [5000, 6000, 0], 0, 1]],
      }),
      // Non-projectile briefing marker -> skipped.
      makeMarker({ shape: "ELLIPSE", endFrame: 250 }),
      // Empty positions -> skipped.
      makeMarker({ positions: [], endFrame: 260 }),
    ];

    const existing = [
      { frameNum: 301, payload: makePayload({ x: 5010, y: 6010 }) },
    ];

    const derived = deriveMarkerExplosions(markers, existing, index, (id) =>
      id === 23 ? "WEST" : undefined,
    );

    expect(derived).toHaveLength(2);
    expect(derived[0].frameNum).toBe(200);
    expect(derived[0].payload.ammo).toBe("DemoCharge_Remote_Ammo");
    expect(derived[0].payload.name).toBe("M112 Demolition Block");
    expect(derived[0].payload.source).toBe("explosive");
    expect(derived[0].payload.side).toBe("WEST");
    expect(derived[0].payload.outerRadius).toBeGreaterThan(derived[0].payload.radius);

    expect(derived[1].frameNum).toBe(230);
    expect(derived[1].payload.name).toBe("RGN");
    expect(derived[1].payload.radius).toBe(CATEGORY_DEFAULTS.grenade.coreRadius);
    expect(derived[1].payload.outerRadius).toBe(CATEGORY_DEFAULTS.grenade.blastRadius);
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
