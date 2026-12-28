import { basePath } from "../../data/basePath";
import type { BriefingMarkerDef } from "../renderer.types";

export function briefingIcon(def: BriefingMarkerDef) {
  const iconUrl = def.type.includes("magIcons")
    ? `${basePath}images/markers/${def.type.toLowerCase()}.png`
    : `${basePath}images/markers/${def.type}/${def.color}.png`;
  const iconSize: [number, number] = def.size
    ? [def.size[0] * 35, def.size[1] * 35]
    : [35, 35];
  return { iconUrl, iconSize };
}
