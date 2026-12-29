import type { CesiumModule } from "./cesiumLoader";
import type { Scene } from "cesium";
import type { ArmaCoord } from "../../utils/coordinates";
import type { LocalWorldFrame } from "./coordinates";
import type { CesiumTerrainManager } from "./terrain";

export interface TerrainPickResult {
  arma: ArmaCoord;
  elevation: number;
}

export interface EntityPickResult {
  entityId: number;
}

/**
 * Compute a terrain-or-water intersection for a viewport pixel `(x, y)` using
 * the camera ray intersected directly against the local terrain triangles and
 * sea plane, ignoring roofs, units, and labels.
 */
export function pickTerrainAtPixel(
  Cesium: CesiumModule,
  scene: Scene,
  frame: LocalWorldFrame,
  terrain: CesiumTerrainManager,
  pixelX: number,
  pixelY: number,
): TerrainPickResult | null {
  const ray = scene.camera.getPickRay(new Cesium.Cartesian2(pixelX, pixelY));
  if (!ray) return null;
  const origin = frame.fixedToArma(ray.origin);
  const dir = frame.fixedDirectionToLocal(ray.direction);
  const hit = terrain.raycastTerrainOrSea(origin, dir);
  if (!hit) return null;
  return { arma: [hit[0], hit[1]], elevation: hit[2] };
}

/**
 * Pick an entity ID at viewport pixel `(x, y)` via `scene.pick` unless
 * terrain-only picking is active.
 */
export function pickEntityAtPixel(
  Cesium: CesiumModule,
  scene: Scene,
  pixelX: number,
  pixelY: number,
  terrainOnly: boolean,
): EntityPickResult | null {
  if (terrainOnly) return null;
  try {
    const picked = scene.pick(new Cesium.Cartesian2(pixelX, pixelY));
    if (!picked) return null;
    const id = (picked as { id?: unknown; primitive?: { id?: unknown } }).id
      ?? (picked as { primitive?: { id?: unknown } }).primitive?.id;
    if (typeof id === "object" && id !== null && "ocapEntityId" in id) {
      const entityId = (id as { ocapEntityId: unknown }).ocapEntityId;
      if (typeof entityId === "number") return { entityId };
    }
  } catch {
    // Picking can throw if WebGL context is lost.
  }
  return null;
}
