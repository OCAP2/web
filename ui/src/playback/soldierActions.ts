/**
 * Classify OCAP projectile markers (`magIcons/...` + magazine/weapon label) into
 * soldier 3D action animations:
 *   - `"grenade"`: hand-thrown frag, HE, flash/stun, and smoke grenades (shared throw anim)
 *   - `"launcher"`: shoulder-fired AT/AA rocket & missile launchers (switch + backblast anim)
 *   - `null`: placed explosives (C4/mines/satchels), underbarrel 40mm UGL rounds, or unknown
 */
export type SoldierProjectileAction = "grenade" | "launcher";

const PLACED_OR_UGL_RE =
  /(?:^|[\s\-_/])(?:ugl|vog[-_ ]?\d*|gp[-_ ]?(?:25|30)|gd40|40mm|m406|m433|m443|m71[3-6]|gl_|slug|buckshot|c4|m112|claymore|satchel|charge|explosive|demoblock|ied|mine|slam|apers|atmine|tripwire)(?:$|[\s\-_/.]|(?=[a-z0-9]*_ca))/i;

const LAUNCHER_PROJ_RE =
  /(?:rpg[-_ ]?\d*|m136|at[-_ ]?4|maaws|mraws|nlaw|javelin|stinger|igla|strela|smaw|panzerfaust|pzf[-_ ]?\d*|rgw[-_ ]?\d*|titan|vorona|alamut|pcml|carl[_ ]?gusta[vf]|rocket|missile|m72|\blaw\b|pg[-_ ]?(?:7|18|26)|og[-_ ]?7|tbg[-_ ]?7|9k3\d+|fim[-_ ]?92|fgm[-_ ]?148|shmel|rshg[-_ ]?\d*|saaws|bazooka|piat|panzerschreck)/i;

const GRENADE_PROJ_RE =
  /(?:grenade|smoke|m67|rgd[-_ ]?\d*|rgn|rgo|m84|m18|m83|an[-_ ]?m8|rdg[-_ ]?\d*|nspd|stun|flash|chemlight|ir[-_ ]?strobe|frag|l2a2|dm51|hg85|f1(?=[_.\s-]|$))/i;

export function classifySoldierProjectileAction(
  markerType: string,
  markerText?: string,
): SoldierProjectileAction | null {
  const combined = markerText ? `${markerType} ${markerText}` : markerType;
  if (!combined) return null;
  if (PLACED_OR_UGL_RE.test(combined)) return null;
  if (LAUNCHER_PROJ_RE.test(combined)) return "launcher";
  if (GRENADE_PROJ_RE.test(combined)) return "grenade";
  return null;
}
