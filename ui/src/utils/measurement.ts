import type { ArmaCoord } from "./coordinates";
import { distance2D } from "./math";

/** Forward infantry pace estimates from the UNITAF Arma 3 movement table.
 * https://unitedtaskforce.net/force-manual/passages/607/moving-targets-calculation
 */
export const INFANTRY_PACES = [
  { label: "measurement_walk", metersPerSecond: 1.4 },
  { label: "measurement_combat_pace", metersPerSecond: 3 },
  { label: "measurement_run", metersPerSecond: 3.9 },
  { label: "measurement_sprint", metersPerSecond: 5 },
] as const;

export function polylineDistance(points: readonly ArmaCoord[]): number {
  let distance = 0;
  for (let i = 1; i < points.length; i++) {
    distance += distance2D(points[i - 1], points[i]);
  }
  return distance;
}

export function formatMeasurementDistance(meters: number): string {
  return meters >= 1000 ? `${(meters / 1000).toFixed(3)} km` : `${Math.round(meters)} m`;
}
