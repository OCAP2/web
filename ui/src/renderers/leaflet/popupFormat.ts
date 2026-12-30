import type { CrewInfo } from "../renderer.types";
import { crewRoleIconSvg, VEHICLE_CREW_ROLE_LABELS } from "../vehicleCrewRole";

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Format entity name + optional crew info as HTML for Leaflet popups. */
export function formatPopupContent(name: string, crew?: CrewInfo): string {
  if (!crew) return escapeHtml(name);
  if (crew.count === 0) {
    return `${escapeHtml(name)} <i>(0)</i>`;
  }
  if (crew.names.length === 0) {
    return `${escapeHtml(name)} <i>(${crew.count})</i>`;
  }
  const hasRoles = Boolean(crew.members && crew.members.some((m) => m.role !== undefined));
  const crewHtml = hasRoles
    ? crew.members!
        .map((m) => {
          const escaped = escapeHtml(m.name);
          if (!m.role) return `<span class="ocap-crew-member">${escaped}</span>`;
          return (
            `<span class="ocap-crew-member">${crewRoleIconSvg(m.role)}${escaped} ` +
            `<span style="opacity:0.75">(${VEHICLE_CREW_ROLE_LABELS[m.role]})</span></span>`
          );
        })
        .join("<br>")
    : crew.names.map(escapeHtml).join("<br>");
  return `<u>${escapeHtml(name)}</u> <i>(${crew.count})</i><br>${crewHtml}`;
}
