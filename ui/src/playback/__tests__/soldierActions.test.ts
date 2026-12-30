import { describe, expect, it } from "vitest";
import { classifySoldierProjectileAction } from "../soldierActions";

describe("classifySoldierProjectileAction", () => {
  it("classifies frag, flash, and smoke grenades into shared grenade throw action", () => {
    expect(classifySoldierProjectileAction("magIcons/g_m67_ca.paa")).toBe("grenade");
    expect(classifySoldierProjectileAction("magIcons/gear_M67_CA.paa")).toBe("grenade");
    expect(classifySoldierProjectileAction("magIcons/ACE_m84_x_ca.paa")).toBe("grenade");
    expect(classifySoldierProjectileAction("magIcons/rdg2_white_ca.paa")).toBe("grenade");
    expect(classifySoldierProjectileAction("magIcons/rhs_rgn_ca.paa")).toBe("grenade");
    expect(classifySoldierProjectileAction("magIcons/rgd5_ca.paa")).toBe("grenade");
    expect(classifySoldierProjectileAction("magIcons/rhs_nspd_ca.paa")).toBe("grenade");
    expect(classifySoldierProjectileAction("magIcons/gear_smokegrenade_white_ca.paa")).toBe("grenade");
    expect(classifySoldierProjectileAction("magIcons/gear_smokegrenade_blue_ca.paa")).toBe("grenade");
    expect(classifySoldierProjectileAction("magIcons/g_an_m8hc_ca.paa")).toBe("grenade");
    expect(classifySoldierProjectileAction("magIcons/custom.paa", "M18 Smoke (Green)")).toBe("grenade");
  });

  it("classifies AT/AA rockets and missiles into launcher fire action", () => {
    expect(classifySoldierProjectileAction("magIcons/rpg26rocket_ca.paa")).toBe("launcher");
    expect(classifySoldierProjectileAction("magIcons/m_m136_ca.paa")).toBe("launcher");
    expect(classifySoldierProjectileAction("magIcons/rhs_rpg7_PG7VL_mag_ca.paa")).toBe("launcher");
    expect(classifySoldierProjectileAction("magIcons/icon_rocket_MRAWS_HEAT_F_ca.paa")).toBe("launcher");
    expect(classifySoldierProjectileAction("magIcons/rhs_rpg7_OG7V_mag_ca.paa")).toBe("launcher");
    expect(classifySoldierProjectileAction("magIcons/rhs_rpg7_TBG7V_mag_ca.paa")).toBe("launcher");
    expect(classifySoldierProjectileAction("magIcons/gear_rpg32_rocket_ca.paa")).toBe("launcher");
    expect(classifySoldierProjectileAction("magIcons/custom.paa", "FGM-148 Javelin")).toBe("launcher");
  });

  it("excludes placed explosives, mines, 40mm UGL rounds, and empty/unknown markers", () => {
    expect(classifySoldierProjectileAction("")).toBeNull();
    expect(classifySoldierProjectileAction("magIcons/gear_c4_charge_small_CA.paa")).toBeNull();
    expect(classifySoldierProjectileAction("magIcons/rhsusf_explosive_m112x1_ca.paa")).toBeNull();
    expect(classifySoldierProjectileAction("magIcons/rhs_vog25_ca.paa")).toBeNull();
    expect(classifySoldierProjectileAction("magIcons/gear_UGL_Smokeshell_red_CA.paa")).toBeNull();
    expect(classifySoldierProjectileAction("magIcons/gear_UGL_slug_CA.paa")).toBeNull();
    expect(classifySoldierProjectileAction("magIcons/rhs_gd40dm_white_ca.paa")).toBeNull();
    expect(classifySoldierProjectileAction("magIcons/rhs_icon_m443_ca.paa")).toBeNull();
    expect(classifySoldierProjectileAction("magIcons/gear_UGL_Flare_Green_CA.paa")).toBeNull();
    expect(classifySoldierProjectileAction("magIcons/gear_small_CA.paa")).toBeNull();
  });
});
