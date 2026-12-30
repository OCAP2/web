export type VehicleCrewRole = "driver" | "gunner" | "commander" | "loader" | "passenger";

/** Display sort priority matching Arma 3 vehicle seat order. */
export const VEHICLE_CREW_ROLE_ORDER: Record<VehicleCrewRole, number> = {
  driver: 0,
  commander: 1,
  gunner: 2,
  loader: 3,
  passenger: 4,
};

/** Concise English labels for map canvas, popup, and 3D labels. */
export const VEHICLE_CREW_ROLE_LABELS: Record<VehicleCrewRole, string> = {
  driver: "Driver",
  gunner: "Gunner",
  commander: "Commander",
  loader: "Loader",
  passenger: "Passenger",
};

/** Translation keys for localized UI surfaces (e.g. ORBAT tab). */
export const VEHICLE_CREW_ROLE_I18N_KEYS: Record<VehicleCrewRole, string> = {
  driver: "vehicle_role_driver",
  gunner: "vehicle_role_gunner",
  commander: "vehicle_role_commander",
  loader: "vehicle_role_loader",
  passenger: "vehicle_role_passenger",
};

const LOADER_ROLE_RE = /\bloader\b/i;
const COMMANDER_ROLE_RE = /\bcommander\b/i;
const PILOT_ROLE_RE = /\b(co-?pilot|pilot)\b/i;

/**
 * Normalize a recorded Arma 3 `CBA_fnc_vehicleRole` (`fullCrew` role string)
 * into one of the five canonical vehicle crew position types.
 *
 * Returns `undefined` when `vehicleRole` is absent (e.g. legacy v1 recordings)
 * or unrecognized so callers do not fabricate seat assignments.
 *
 * Arma 3 reports secondary turrets (tank loaders, door gunners, co-pilots) as
 * `"Turret"`, so all available unit role strings (e.g. per-frame `state.role`
 * and manifest `entity.role`) are checked in order for a seat keyword before
 * defaulting to `"gunner"`.
 */
export function resolveVehicleCrewRole(
  vehicleRole?: string,
  ...unitRoles: Array<string | undefined>
): VehicleCrewRole | undefined {
  const raw = vehicleRole?.trim().toLowerCase();
  if (!raw) return undefined;

  if (raw === "driver" || raw.includes("pilot")) return "driver";
  if (raw === "commander") return "commander";
  if (raw === "gunner") return "gunner";
  if (raw === "loader") return "loader";
  if (raw === "cargo" || raw === "passenger") return "passenger";

  if (raw === "turret") {
    for (const candidate of unitRoles) {
      const role = candidate?.trim() ?? "";
      if (!role) continue;
      if (LOADER_ROLE_RE.test(role)) return "loader";
      if (COMMANDER_ROLE_RE.test(role)) return "commander";
      if (PILOT_ROLE_RE.test(role)) return "driver";
    }
    return "gunner";
  }

  return undefined;
}

/** Return a copy of crew members ordered by vehicle seat priority (stable for ties). */
export function sortCrewMembers<T extends { role?: VehicleCrewRole }>(members: readonly T[]): T[] {
  return [...members].sort((a, b) => {
    const orderA = a.role ? VEHICLE_CREW_ROLE_ORDER[a.role] : 99;
    const orderB = b.role ? VEHICLE_CREW_ROLE_ORDER[b.role] : 99;
    return orderA - orderB;
  });
}

/**
 * Draw a crisp 16x16-grid vector icon for a vehicle crew position directly
 * onto a 2D canvas context inside the `[x, y, size, size]` box.
 */
export function drawCrewRoleIcon(
  ctx: CanvasRenderingContext2D,
  role: VehicleCrewRole,
  x: number,
  y: number,
  size: number,
  color: string,
): void {
  const s = size / 16;
  const px = (v: number) => x + v * s;
  const py = (v: number) => y + v * s;

  const prevCap = ctx.lineCap;
  const prevJoin = ctx.lineJoin;
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = Math.max(1, 1.45 * s);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  switch (role) {
    case "driver": {
      // Steering wheel: outer rim, 3 spokes, center hub.
      ctx.beginPath();
      ctx.arc(px(8), py(8), 6.0 * s, 0, Math.PI * 2);
      ctx.moveTo(px(2.4), py(7.5));
      ctx.lineTo(px(6.5), py(8.1));
      ctx.moveTo(px(13.6), py(7.5));
      ctx.lineTo(px(9.5), py(8.1));
      ctx.moveTo(px(8), py(9.5));
      ctx.lineTo(px(8), py(13.9));
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(px(8), py(8), 1.6 * s, 0, Math.PI * 2);
      ctx.fill();
      break;
    }
    case "gunner": {
      // Crosshair: reticle circle, 4 outer ticks, center aim dot.
      ctx.beginPath();
      ctx.arc(px(8), py(8), 4.6 * s, 0, Math.PI * 2);
      ctx.moveTo(px(8), py(1.2));
      ctx.lineTo(px(8), py(4.4));
      ctx.moveTo(px(8), py(11.6));
      ctx.lineTo(px(8), py(14.8));
      ctx.moveTo(px(1.2), py(8));
      ctx.lineTo(px(4.4), py(8));
      ctx.moveTo(px(11.6), py(8));
      ctx.lineTo(px(14.8), py(8));
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(px(8), py(8), 1.15 * s, 0, Math.PI * 2);
      ctx.fill();
      break;
    }
    case "commander": {
      // Binoculars: twin objective lenses, tapered barrels, center bridge.
      ctx.beginPath();
      ctx.arc(px(4.6), py(10.4), 2.9 * s, 0, Math.PI * 2);
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(px(11.4), py(10.4), 2.9 * s, 0, Math.PI * 2);
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(px(2.6), py(8.2));
      ctx.lineTo(px(3.8), py(3.2));
      ctx.lineTo(px(6.2), py(3.2));
      ctx.lineTo(px(6.6), py(7.8));
      ctx.moveTo(px(9.4), py(7.8));
      ctx.lineTo(px(9.8), py(3.2));
      ctx.lineTo(px(12.2), py(3.2));
      ctx.lineTo(px(13.4), py(8.2));
      ctx.moveTo(px(6.4), py(6.2));
      ctx.lineTo(px(9.6), py(6.2));
      ctx.stroke();
      break;
    }
    case "loader": {
      // Ammo cartridge: pointed bullet tip, shell casing, extractor rim.
      ctx.beginPath();
      ctx.moveTo(px(8), py(1.3));
      ctx.lineTo(px(10.5), py(5.1));
      ctx.lineTo(px(5.5), py(5.1));
      ctx.closePath();
      ctx.fill();

      ctx.beginPath();
      ctx.moveTo(px(5.4), py(6.0));
      ctx.lineTo(px(10.6), py(6.0));
      ctx.lineTo(px(10.6), py(12.6));
      ctx.lineTo(px(5.4), py(12.6));
      ctx.closePath();
      ctx.fill();

      ctx.beginPath();
      ctx.moveTo(px(4.5), py(13.4));
      ctx.lineTo(px(11.5), py(13.4));
      ctx.lineTo(px(11.5), py(14.8));
      ctx.lineTo(px(4.5), py(14.8));
      ctx.closePath();
      ctx.fill();
      break;
    }
    case "passenger": {
      // Passenger seat: reclined backrest, cushion, front leg, pedestal base.
      ctx.beginPath();
      ctx.moveTo(px(4.2), py(2.4));
      ctx.lineTo(px(5.8), py(10.2));
      ctx.lineTo(px(12.2), py(10.2));
      ctx.lineTo(px(12.8), py(13.8));
      ctx.moveTo(px(6.4), py(10.2));
      ctx.lineTo(px(6.4), py(13.8));
      ctx.moveTo(px(4.4), py(13.8));
      ctx.lineTo(px(9.4), py(13.8));
      ctx.stroke();
      break;
    }
  }
  ctx.lineCap = prevCap;
  ctx.lineJoin = prevJoin;
}

const SVG_ICON_BODY: Record<VehicleCrewRole, string> = {
  driver:
    '<circle cx="8" cy="8" r="6" stroke="currentColor" stroke-width="1.5"/>' +
    '<path d="M2.4 7.5 6.5 8.1M13.6 7.5 9.5 8.1M8 9.5V13.9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>' +
    '<circle cx="8" cy="8" r="1.6" fill="currentColor"/>',
  gunner:
    '<circle cx="8" cy="8" r="4.6" stroke="currentColor" stroke-width="1.5"/>' +
    '<path d="M8 1.2v3.2M8 11.6v3.2M1.2 8h3.2M11.6 8h3.2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>' +
    '<circle cx="8" cy="8" r="1.15" fill="currentColor"/>',
  commander:
    '<circle cx="4.6" cy="10.4" r="2.9" stroke="currentColor" stroke-width="1.5"/>' +
    '<circle cx="11.4" cy="10.4" r="2.9" stroke="currentColor" stroke-width="1.5"/>' +
    '<path d="M2.6 8.2 3.8 3.2h2.4l.4 4.6M9.4 7.8l.4-4.6h2.4l1.2 5M6.4 6.2h3.2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>',
  loader:
    '<path d="M8 1.3 10.5 5.1h-5z" fill="currentColor"/>' +
    '<rect x="5.4" y="6" width="5.2" height="6.6" fill="currentColor"/>' +
    '<rect x="4.5" y="13.4" width="7" height="1.4" fill="currentColor"/>',
  passenger:
    '<path d="M4.2 2.4 5.8 10.2h6.4l.6 3.6M6.4 10.2v3.6M4.4 13.8h5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>',
};

/** Inline SVG icon string for Leaflet HTML popups. */
export function crewRoleIconSvg(role: VehicleCrewRole): string {
  return (
    `<svg class="ocap-crew-role-icon" data-role="${role}" width="12" height="12" viewBox="0 0 16 16" ` +
    'fill="none" aria-hidden="true" style="display:inline-block;vertical-align:-2px;margin-right:4px;opacity:0.88">' +
    `${SVG_ICON_BODY[role]}</svg>`
  );
}
