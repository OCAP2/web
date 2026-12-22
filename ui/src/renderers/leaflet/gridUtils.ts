/**
 * Pure utility functions for coordinate grid computation.
 * These are extracted from the grid overlay for testability.
 */

/**
 * Major + optional minor grid intervals for a given zoom level.
 */
export interface GridLevels {
  major: number;
  minor: number | null;
}

export interface GridCell {
  x: number;
  y: number;
  size: number;
}

export interface GridBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

/** Use the actual projection scale and leave room for a six-digit grid reference. */
export function getGridLevelsForScale(pixelsPerMeter: number): GridLevels {
  if (pixelsPerMeter * 100 >= 72) return { major: 1000, minor: 100 };
  if (pixelsPerMeter * 1000 >= 72) return { major: 10000, minor: 1000 };
  return { major: 10000, minor: null };
}

export function gridCellAt(x: number, y: number, size: number, worldSize: number): GridCell | undefined {
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= worldSize || y >= worldSize) return;
  return { x: Math.floor(x / size) * size, y: Math.floor(y / size) * size, size };
}

export function isGridCell(cell: GridCell): boolean {
  return [100, 1000, 10000].includes(cell.size) &&
    Number.isSafeInteger(cell.x) && Number.isSafeInteger(cell.y) &&
    cell.x >= 0 && cell.y >= 0 && cell.x % cell.size === 0 && cell.y % cell.size === 0;
}

export function formatGridCell(cell: GridCell): string {
  return `${formatCoordLabel(cell.x, cell.size)} ${formatCoordLabel(cell.y, cell.size)}`;
}

/** Label each visible square, including squares intersecting the viewport edge. */
export function visibleGridLabels(bounds: GridBounds, size: number, worldSize: number, pixelsPerMeter: number) {
  const minX = Math.max(0, bounds.minX);
  const maxX = Math.min(worldSize, bounds.maxX);
  const minY = Math.max(0, bounds.minY);
  const maxY = Math.min(worldSize, bounds.maxY);
  const labels: { text: string; position: [number, number] }[] = [];
  for (let x = Math.floor(minX / size) * size; x < maxX; x += size) {
    const left = Math.max(x, minX);
    const right = Math.min(x + size, maxX);
    for (let y = Math.floor(minY / size) * size; y < maxY; y += size) {
      const bottom = Math.max(y, minY);
      const top = Math.min(y + size, maxY);
      if ((top - bottom) * pixelsPerMeter < 24) continue;
      const text = formatGridCell({ x, y, size });
      if ((right - left) * pixelsPerMeter < text.length * 8.5 + 10) continue;
      labels.push({ text, position: [(left + right) / 2, (bottom + top) / 2] });
    }
  }
  return labels;
}

/**
 * Format a coordinate value as a human-readable label.
 * Values >= 1000m are shown in km, otherwise in meters.
 */
export function formatGridLabel(meters: number): string {
  if (meters >= 1000) {
    return `${(meters / 1000).toFixed(0)}km`;
  }
  return `${meters.toFixed(0)}m`;
}

/**
 * Format a grid coordinate label using Arma 3's grid reference convention.
 *
 * Each grid level adds one digit of precision:
 * - 10km (10000m): 1 digit  → "0", "1", "2", "3"
 * - 1km  (1000m):  2 digits → "00", "01", ... "30"
 * - 100m:          3 digits → "000", "001", ... "307"
 */
export function formatCoordLabel(value: number, interval: number): string {
  switch (interval) {
    case 10000:
      return String(value / 10000);
    case 1000:
      return String(value / 1000).padStart(2, "0");
    case 100:
      return String(value / 100).padStart(3, "0");
    default:
      return String(value);
  }
}

/**
 * Compute the positions of grid lines within given bounds,
 * snapped to the specified interval.
 *
 * @param bounds - The visible area in Arma coordinates
 * @param interval - Grid spacing in Arma meters
 * @returns Arrays of x and y positions where grid lines should be drawn
 */
export function computeGridLines(
  bounds: GridBounds,
  interval: number,
  worldSize = Infinity,
): { x: number[]; y: number[] } {
  const startX = Math.floor(bounds.minX / interval) * interval;
  const endX = Math.min(worldSize, Math.ceil(bounds.maxX / interval) * interval);
  const startY = Math.floor(bounds.minY / interval) * interval;
  const endY = Math.min(worldSize, Math.ceil(bounds.maxY / interval) * interval);

  const x: number[] = [];
  for (let v = startX; v <= endX; v += interval) {
    x.push(v);
  }

  const y: number[] = [];
  for (let v = startY; v <= endY; v += interval) {
    y.push(v);
  }

  return { x, y };
}
