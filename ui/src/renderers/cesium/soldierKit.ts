import type { InventorySnapshot, RadioSnapshot } from "../../data/types";

export type SoldierWeaponCategory = "pistol" | "rifle" | "marksman" | "mg";

export type SoldierStance = "stand" | "crouch" | "prone";

export interface SoldierKit {
  weapon: SoldierWeaponCategory;
  hasLauncher: boolean;
  hasRtoBackpack: boolean;
}

const DEFAULT_KIT: SoldierKit = {
  weapon: "rifle",
  hasLauncher: false,
  hasRtoBackpack: false,
};

// Excludes ACE CSW carry bags/tripods/mortar tubes and KAT stretchers sitting in launcher slot.
const LAUNCHER_EXCLUDE_RE =
  /(?:^|_)(?:ace_csw|dzn_mg_tripod|kat_carrystretcherbag|uk3cb_baf_tripod|uk3cb_baf_l16|uk3cb_baf_l111a1|uk3cb_baf_l134a1|uk3cb_baf_m6)(?:_|$)|_carry$/i;

const LAUNCHER_RE =
  /(?:^launch_|rpg[-_ ]?\d*|nlaw|javelin|fgm[-_ ]?148|stinger|fim[-_ ]?92|igla|strela|verba|9k3\d+|maaws|mraws|carl[_ ]?gustav|carl[_ ]?gustaf|m136|at[-_ ]?4|m72|smaw|vorona|titan|alamut|pcml|panzerfaust|pzf[-_ ]?3|bunkerfaust|fliegerfaust|rgw[-_ ]?90|panzerschreck|bazooka|piat|saaws|saeghe|spike|dragon_super|rshg[-_ ]?2|\bm80\b|\blaw\b)/i;

// Excludes EOD jammers (e.g. tfr_ilbe_eodJammer_*) which share ILBE prefix but are not LR radios.
const RTO_EXCLUDE_RE = /eodjammer|eod[_ ]?jammer/i;

const RTO_BACKPACK_RE =
  /(?:^(?:tfar_|tf_|frxa_tf_|tfw_ilbe_|ysa_ilbe_|tfr_ilbe_|acre_prc117|acre_prc77|acre_sem70|b_radiobag_|pracs_rto_)|^rhs_r148$|^usm_pack_.*prc|uk3cb_baf_b_bergen_.*_(?:jtac|sl|radio)(?:_|$)|rt[-_]?1523|mr[-_]?3000|mr[-_]?6000|an[-_]?prc[-_]?117|an[-_]?prc[-_]?119|an[-_]?prc[-_]?155|an[-_]?prc[-_]?77|an[-_]?arc[-_]?164|an[-_]?arc[-_]?210|bussole|sem[-_]?70|sem[-_]?52|r[-_]?148|r[-_]?159|r[-_]?163|r[-_]?107|(?:^|[_ -])rto(?:$|[_ -])|(?:^|[_ -])jtac(?:$|[_ -])|(?:^|[_ -])fac(?:$|[_ -])|radiobag|radiopack|radio_pack|manpack)/i;

// Excludes CZ 805 / CZ BREN 2 / MS assault rifles from matching WW2 Bren LMG.
const MG_EXCLUDE_RE = /(?:cz[_ ]?(?:805|807)?[_ ]?bren|bren[_ ]?(?:2|805|807|ms))/i;

const MG_RE =
  /(?:^lmg_|^mmg_|^hmg_|m249|m240|mk[-_ ]?48|mk[-_ ]?200|pkm|pkp|rpk[-_ ]?\d*|rpd|\bmg[-_ ]?3\b|\bmg[-_ ]?4\b|\bmg[-_ ]?5\b|mg[-_ ]?34|mg[-_ ]?42|\bbren\b|dp[-_]?27|dp[-_]?28|dt[-_]?29|\bm60\b|negev|zafir|navid|spmg|lwmmg|lim[-_]?85|minimi|ultimax|lewis|ukm[-_]?2000|uk[-_ ]?59|fn[_ ]?mag|\bm84\b|l110|l7a2|l86|lsat|m27[_ ]?iar|\blsw\b|mx_sw|spar_02|hk121|bar1918|m1918|fg42|vickers|browning|m1919|chauchat|sg43)/i;

const MARKSMAN_RE =
  /(?:(?:^|_)srifle_|\bdmr\b|\bebr\b|m110|sr[-_]?25|\bsvdm?\b|\bsvu\b|sv[-_]?98|\bvss\b|vintorez|\bm24\b|\bm40\b|m200|m2010|xm2010|gm6|as50|m107|m82a1|awm|l115|l118|l129|l135|l96|psg1|\bg28\b|\bg29\b|\bg82\b|mk11|mk12|mk14|mk18[_ ]?abr|rahim|asp[-_]?1|k98|kar98|mosin|lee[_ ]?enfield|\benfield\b|\bsks\b|\bm14\b|\bm21\b|\bm39\b|qbu[-_]?88|qbu[-_]?191|rsass|spar_03|hk417|cz550|cz750|t5000|orsis|dvl|barrett|cheytac|cyrus|noreen|alex338|\bbor\b|\blrr\b|sniper|marksman|\bspr\b|garand|m1903|springfield|arisaka|carcano|gewehr|g43)/i;

const HANDGUN_EXCLUDE_RE =
  /(?:^ace_vm[hm]3$|^hgun_esd_01|^rhs_weap_m320$|^rhs_weap_tr8$|^rod$|axe|crowbar|knife|bat_|pipe_aluminium|police_bat|sashka|shovel|brassknuckles|katana|smallhammer|sword|survival_weapon|club|bayonet|gasmaskcarrier)/i;

const PISTOL_RE =
  /(?:(?:^|_)hgun_|pistol|revolver|glock|m1911|1911|beretta|\bm9\b|makarov|\bpmm?\b|tt[-_ ]?33|tokarev|cz\s*75|cz\s*99|p226|p07|\bp12\b|\bp8\b|p2a1|p320|\busp\b|mk23|fn57|five[-_]?seven|rook40|acpc2|6p53|6p9|\bpya\b|l105|l107|l117|l131|l9a1|wist94|rsp30|deagle|luger|walther|ppk|p38|nagant|type94|signal_pistol|flaregun)/i;

// Excludes vehicle-mounted turrets/cannons when inspecting hit/killed/fired weapon strings.
const VEHICLE_WEAPON_RE =
  /(?:dshkm|kord|nsvt?|pktm?|m2hb|browning\s*m2|gau[-_ ]?\d+|mk[-_ ]?19|ags[-_ ]?\d+|zu[-_ ]?23|zsu|2a42|2a72|2a46|autocannon|cannon|coax|turret|minigun|m134|vulcan|\bhmg\b|\bgmg\b|m256|l44|m242|bushmaster|shilka|mortar|howitzer|artillery|bomb|missile\s*pod|hydra|s[-_ ]?8|s[-_ ]?5|hellfire|vikhr|tow\b|kornet|konkurs|metis|fagot)/i;

// Excludes ammo-bearers / assistant roles (e.g. LOP_ChDKZ_Infantry_MG_Asst, "Machine Gunner Assistant", "AT Assistant").
const ASSISTANT_ROLE_RE =
  /(?:^|[\s\-_/([\]])(?:asst|assistant|asistent|ammo\s*bearer|nosič|nosic|aat|amg|aar|a_at|a_mg|a_ar|a_aa)(?:$|[\s\-_/)\]\d])/i;

// Role-string and AI unit classname patterns (Vanilla, CUP, RHS, LOP, UK3CB, PRACS, TFR, EN/CS).
const ROLE_RTO_RE =
  /(?:^|[\s\-_/([\]@])(?:rto|jtac|fac|radista|spojař|spojar|radio\s*(?:op|operator)|radiooperator|radioman|signaller|signalman|comms|signals?|fso|forward\s*air\s*controller)(?:$|[\s\-_/)\]@])/i;

const ROLE_LAUNCHER_RE =
  /(?:^|[\s\-_/([\]@])(?:at|hat|mat|lat|aa|anti[- ]?(?:tank|air|aircraft|armor|armour)|antitank|antiair|missile\s*specialist|raketometčík|raketometcik|protitank\w*|protipancéř\w*|protipancer\w*|rpg[-_ ]?\d*|javelin|stinger|igla|strela|maaws|nlaw|at[-_ ]?4|m136|m72|panzerfaust|launcher)(?:$|[\s\-_/)\]@\d])/i;

const ROLE_MG_RE =
  /(?:^|[\s\-_/([\]@])(?:mg|mmg|lmg|hmg|ar|auto(?:matic)?\s*rifleman|autorifleman|machine\s*gunner|machinegunner|heavy\s*gunner|heavygunner|saw|kulometčík|kulometcik|pkm|pkp|rpk\d*|mg[-_ ]?42|mg[-_ ]?3|m249|m240|mk48)(?:$|[\s\-_/)\]@\d])/i;

const ROLE_MARKSMAN_RE =
  /(?:^|[\s\-_/([\]@])(?:mx|mrk|dmr|sniper|marksman|sharpshooter|spotter|ghillie|svd|odstřelovač|odstrelovac|přesný\s*střelec|presny\s*strelec)(?:$|[\s\-_/)\]@\d])|_m(?:_(?:f|ghex_f|tna_f|wdl_f|ard_f|d|w|o|b|i))?$/i;

const ROLE_PISTOL_RE =
  /(?:^|[\s\-_/([\]@])(?:pilot|helipilot|heli[-_ ]?pilot|fighter\s*pilot|jet\s*pilot|co[- ]?pilot|vip)(?:$|[\s\-_/)\]@])/i;

export function normalizeStance(raw?: string | number | null): SoldierStance {
  if (raw === 3) return "prone";
  if (raw === 2) return "crouch";
  if (typeof raw !== "string" || !raw) return "stand";
  const u = raw.trim().toUpperCase();
  if (u === "PRONE" || u === "DOWN" || u === "3") return "prone";
  if (u === "CROUCH" || u === "CROUCHED" || u === "MIDDLE" || u === "2") return "crouch";
  return "stand";
}

/**
 * Resolve canonical stance string ("STAND" | "CROUCH" | "PRONE") from a
 * `staminaSnapshot.vanilla.stance` code (1 = Stand, 2 = Crouch, 3 = Prone,
 * 0 = Unknown) or string value.
 */
export function resolveStaminaStance(raw?: string | number | null): string | undefined {
  if (raw === undefined || raw === null || raw === 0 || raw === "0") return undefined;
  const s = normalizeStance(raw);
  if (s === "prone") return "PRONE";
  if (s === "crouch") return "CROUCH";
  return "STAND";
}

export function classifyWeapon(cls: string, displayName?: string): SoldierWeaponCategory {
  const text = displayName ? `${cls} ${displayName}` : cls;
  if (MG_RE.test(text) && !MG_EXCLUDE_RE.test(text)) return "mg";
  if (MARKSMAN_RE.test(text)) return "marksman";
  if (PISTOL_RE.test(text) && !HANDGUN_EXCLUDE_RE.test(cls)) return "pistol";
  return "rifle";
}

export function isLauncherWeapon(cls: string, slot?: string, displayName?: string): boolean {
  if (!cls && !displayName) return false;
  if (LAUNCHER_EXCLUDE_RE.test(cls)) return false;
  if (slot === "secondary" || slot === "launcher") return true;
  const text = displayName ? `${cls} ${displayName}` : cls;
  return LAUNCHER_RE.test(text);
}

export function isRtoBackpack(cls?: string, displayName?: string): boolean {
  if (!cls && !displayName) return false;
  const text = `${cls ?? ""} ${displayName ?? ""}`;
  if (RTO_EXCLUDE_RE.test(text)) return false;
  return RTO_BACKPACK_RE.test(text);
}

/**
 * Derive a soldier's modular 3D kit from live InventorySnapshot / RadioSnapshot
 * when available, falling back cleanly to observed infantry weapons (framesFired /
 * hit / killed events), recorded role strings, and AI unit classnames.
 */
export function resolveSoldierKit(
  inventory?: InventorySnapshot | null,
  radio?: RadioSnapshot | null,
  role?: string | null,
  className?: string | null,
  observedWeapons?: readonly string[] | null,
): SoldierKit {
  if (!inventory && !radio && !role && !className && (!observedWeapons || observedWeapons.length === 0)) {
    return DEFAULT_KIT;
  }

  let weapon: SoldierWeaponCategory = "rifle";
  let hasLauncher = false;
  let hasRtoBackpack = false;

  if (radio?.radios?.some((r) => (r.type ?? "").toUpperCase() === "LR")) {
    hasRtoBackpack = true;
  }

  if (inventory) {
    if (!hasRtoBackpack && inventory.backpack) {
      hasRtoBackpack = isRtoBackpack(inventory.backpack.class, inventory.backpack.name);
    }
    const weapons = inventory.weapons ?? [];
    let primary: (typeof weapons)[number] | undefined;
    let handgun: (typeof weapons)[number] | undefined;
    for (const w of weapons) {
      const slot = (w.slot ?? "").toLowerCase();
      if (isLauncherWeapon(w.class, slot, w.name)) {
        hasLauncher = true;
      } else if (slot === "primary") {
        primary = w;
      } else if (slot === "handgun" && !HANDGUN_EXCLUDE_RE.test(w.class)) {
        handgun = w;
      }
    }
    if (primary) {
      weapon = classifyWeapon(primary.class, primary.name);
    } else if (handgun) {
      weapon = "pistol";
    }
    return { weapon, hasLauncher, hasRtoBackpack };
  }

  // Fallback for AI units and recordings without player inventory snapshots:
  // 1. Observed infantry weapons from v2 framesFired or hit/killed events.
  let observedPrimary: SoldierWeaponCategory | null = null;
  let observedPistol = false;
  if (observedWeapons && observedWeapons.length > 0) {
    for (const rawWep of observedWeapons) {
      if (!rawWep) continue;
      // Strip bracketed magazine suffix (e.g. "PKM [100rnd PKM 57-N-323S]" -> "PKM").
      const wep = rawWep.split("[")[0]?.trim() || rawWep;
      if (!wep || VEHICLE_WEAPON_RE.test(wep)) continue;
      if (isLauncherWeapon(wep)) {
        hasLauncher = true;
        continue;
      }
      const cat = classifyWeapon(wep);
      if (cat === "mg" || cat === "marksman") {
        observedPrimary = cat;
      } else if (cat === "pistol") {
        observedPistol = true;
      } else if (observedPrimary === null) {
        observedPrimary = "rifle";
      }
    }
  }

  if (observedPrimary) {
    weapon = observedPrimary;
  } else if (observedPistol) {
    weapon = "pistol";
  }

  // 2. Role string (getUnitType / roleDescription / displayName) + AI unit classname.
  const identity = [role ?? "", className ?? ""].filter(Boolean).join(" ");
  if (identity) {
    if (!hasRtoBackpack && ROLE_RTO_RE.test(identity)) {
      hasRtoBackpack = true;
    }
    const isAssistant = ASSISTANT_ROLE_RE.test(identity);
    if (!isAssistant) {
      if (!hasLauncher && ROLE_LAUNCHER_RE.test(identity)) {
        hasLauncher = true;
      }
      if (!observedPrimary) {
        if (ROLE_MG_RE.test(identity)) weapon = "mg";
        else if (ROLE_MARKSMAN_RE.test(identity)) weapon = "marksman";
        else if (!observedPistol && ROLE_PISTOL_RE.test(identity)) weapon = "pistol";
      }
    }
  }

  return { weapon, hasLauncher, hasRtoBackpack };
}
