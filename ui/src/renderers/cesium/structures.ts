import type { CesiumModule } from "./cesiumLoader";
import type { Model, Primitive, Scene } from "cesium";
import { getAuthToken } from "../../data/apiClient";
import { basePath } from "../../data/basePath";
import type { MissionStructureDef, TerrainHideZoneDef, WorldConfig } from "../../data/types";
import {
  isPointHiddenByZones,
  TERRAIN_HIDE_BUILDING,
  TERRAIN_HIDE_MISC,
  TERRAIN_HIDE_WALL,
} from "../../data/missionStructures";
import type { Briefing3DRecord } from "../map3d.types";
import { orthonormalBasisFromDirUp, type LocalWorldFrame } from "./coordinates";
import type { CesiumTerrainManager } from "./terrain";
import { createSurfaceAppearance } from "./surfaceAppearance";

interface CatalogPublicModel {
  key: string;
  glbHash: string;
  triangles?: number;
  sizeM: [number, number, number];
  pivot: string;
}

interface BuildingCatalogResponse {
  schemaVersion: number;
  packCount: number;
  modelCount: number;
  models: Record<string, CatalogPublicModel>;
}

interface PlacementIndex {
  schemaVersion: number;
  worldId: string;
  worldSize: number;
  cellSizeM: number;
  totalInstances: number;
  uniqueModels: number;
  cells: string[];
}

interface BuildingPlacement {
  id: string;
  key: string;
  positionASL: [number, number, number];
  rotationXYZW: [number, number, number, number];
  scale: [number, number, number];
  height?: number;
  footprintCenter?: [number, number] | null;
  kind?: "rock" | "building";
}

interface DecodedGlbMesh {
  positions: Float32Array;
  normals: Float32Array;
  colors: Uint8Array;
  indices: Uint16Array | Uint32Array;
}

type CatalogTierState = "idle" | "loading" | "ready";
type CatalogTierName = "landmark" | "building" | "wall" | "hugeRock" | "detailRock";

interface CatalogTierItem {
  p: BuildingPlacement;
  glbHash: string;
}

interface CatalogCellRecord {
  landmarkPrim: Primitive | null;
  buildingPrim: Primitive | null;
  wallPrim: Primitive | null;
  hugeRockPrim: Primitive | null;
  detailRockPrim: Primitive | null;
  landmarkState: CatalogTierState;
  buildingState: CatalogTierState;
  wallState: CatalogTierState;
  hugeRockState: CatalogTierState;
  detailRockState: CatalogTierState;
  landmarks: CatalogTierItem[];
  buildings: CatalogTierItem[];
  walls: CatalogTierItem[];
  hugeRocks: CatalogTierItem[];
  detailRocks: CatalogTierItem[];
  coveredLandmarks: BuildingPlacement[];
  coveredBuildings: BuildingPlacement[];
  coveredWalls: BuildingPlacement[];
  exagBuilt: number;
  lastUsed: number;
}

const CATALOG_LANDMARK_EDGE_M = 1350;
const CATALOG_BUILDING_EDGE_M = 900;
const CATALOG_WALL_EDGE_M = 340;
const ROCK_HUGE_EDGE_M = 1350;
const ROCK_DETAIL_EDGE_M = 420;
const CELL_EDGE_EXIT_MUL = 1.15;
const ROCK_MAX_PER_CELL = 400;
const CATALOG_MAX_CACHED_CELLS = 28;
const MAX_CONCURRENT_GLB_FETCHES = 8;
const MAX_CONCURRENT_CELL_FETCHES = 6;
const CAM_DIST_WALL_MAX_M = 750;
const CAM_DIST_WALL_EXIT_M = 865;
const CAM_DIST_CLOSE_M = 950;
const CAM_DIST_CLOSE_EXIT_M = 1090;
const CAM_DIST_MID_M = 1750;
const CAM_DIST_MID_EXIT_M = 2010;
const CAM_DIST_LANDMARK_MAX_M = 3000;
const CAM_DIST_LANDMARK_EXIT_M = 3450;
const CAM_DIST_ROCK_HUGE_MAX_M = 2800;
const CAM_DIST_ROCK_HUGE_EXIT_M = 3220;
const PROCEDURAL_CELL_M = 1024;

const TRENCH_TYPES = new Set([
  "trench_small",
  "trench_big",
  "trench_short",
  "trench_long",
  "trench_giant",
  "trench_vehicle",
]);

function resolveTrenchModelName(markerType: string): string | null {
  const t = markerType.toLowerCase();
  if (TRENCH_TYPES.has(t)) return t;
  if (t === "trench") return "trench_small";
  return null;
}

/**
 * Build fetch options for viewer-gated `/api/v1/buildings/*` endpoints.
 * Attaches the viewer Bearer token when authenticated and avoids browser
 * `force-cache` so authenticated responses align with `private, no-store`.
 */
export function buildingApiFetchInit(publicCache: RequestCache): RequestInit {
  const token = getAuthToken();
  if (token) {
    return {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
    };
  }
  return { cache: publicCache };
}

function normalizeCatalogKey(key: string): string {
  return key.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
}

function isRockPlacement(p: BuildingPlacement): boolean {
  if (p.kind === "rock") return true;
  const k = p.key.toLowerCase();
  return k.includes("/rocks") || k.includes("/rock/");
}

function isFlatGroundProp(normKey: string, heightM: number): boolean {
  if (heightM < 0.55) return true;
  return (
    normKey.includes("/pavements/") ||
    normKey.includes("sidewalk_") ||
    normKey.includes("concretekerb_") ||
    normKey.includes("kerb_") ||
    normKey.includes("gardenpavement_") ||
    normKey.includes("runway_")
  );
}

/**
 * Lightweight zero-dependency GLB mesh decoder for our untextured vertex-colored
 * catalog meshes (`POSITION`, `NORMAL`, `COLOR_0`, `indices`) so hundreds of
 * large tactical boulders can be merged into 1 draw call per 512m cell.
 */
function decodeSimpleGlbMesh(buffer: ArrayBuffer): DecodedGlbMesh | null {
  if (buffer.byteLength < 20) return null;
  const view = new DataView(buffer);
  if (view.getUint32(0, true) !== 0x46546c67) return null; // "glTF"
  const jsonLen = view.getUint32(12, true);
  if (view.getUint32(16, true) !== 0x4e4f534a) return null; // "JSON"
  const jsonStart = 20;
  const jsonEnd = jsonStart + jsonLen;
  if (jsonEnd + 8 > buffer.byteLength) return null;

  const jsonText = new TextDecoder().decode(new Uint8Array(buffer, jsonStart, jsonLen));
  const gltf = JSON.parse(jsonText) as {
    meshes?: Array<{ primitives?: Array<{ attributes?: Record<string, number>; indices?: number }> }>;
    accessors?: Array<{ bufferView?: number; byteOffset?: number; componentType?: number; count?: number }>;
    bufferViews?: Array<{ byteOffset?: number; byteLength?: number }>;
  };

  const binLen = view.getUint32(jsonEnd, true);
  if (view.getUint32(jsonEnd + 4, true) !== 0x004e4942) return null; // "BIN\0"
  const binStart = jsonEnd + 8;
  if (binStart + binLen > buffer.byteLength) return null;

  const prim = gltf.meshes?.[0]?.primitives?.[0];
  const accessors = gltf.accessors;
  const bufferViews = gltf.bufferViews;
  if (!prim?.attributes || prim.indices === undefined || !accessors || !bufferViews) return null;

  const readAcc = (accIdx: number) => {
    const acc = accessors[accIdx];
    if (!acc || acc.bufferView === undefined || !acc.count) return null;
    const bv = bufferViews[acc.bufferView];
    if (!bv) return null;
    const byteOffset = binStart + (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
    return { acc, byteOffset };
  };

  const posInfo = readAcc(prim.attributes.POSITION);
  const normInfo = readAcc(prim.attributes.NORMAL);
  const colInfo = readAcc(prim.attributes.COLOR_0);
  const idxInfo = readAcc(prim.indices);
  if (!posInfo || !normInfo || !colInfo || !idxInfo) return null;

  const vCount = posInfo.acc.count!;
  const iCount = idxInfo.acc.count!;
  const positions = new Float32Array(buffer.slice(posInfo.byteOffset, posInfo.byteOffset + vCount * 12));
  const normals = new Float32Array(buffer.slice(normInfo.byteOffset, normInfo.byteOffset + vCount * 12));
  const colors = new Uint8Array(buffer.slice(colInfo.byteOffset, colInfo.byteOffset + vCount * 4));
  const isU32 = idxInfo.acc.componentType === 5125;
  const indices = isU32
    ? new Uint32Array(buffer.slice(idxInfo.byteOffset, idxInfo.byteOffset + iCount * 4))
    : new Uint16Array(buffer.slice(idxInfo.byteOffset, idxInfo.byteOffset + iCount * 2));

  return { positions, normals, colors, indices };
}

export interface RawHouseFeature {
  ring: Array<[number, number]>;
  height: number;
  color: [number, number, number];
  approxTag: "gable" | "hangar" | "parapet" | "extrusion";
}

interface OrientedBox {
  cx: number;
  cy: number;
  ux: number; // unit major axis
  uy: number;
  vx: number; // unit minor axis
  vy: number;
  length: number;
  width: number;
  fillRatio: number;
}

export type BuildingRenderMode = "none" | "extrusion" | "roofed" | "catalog";

async function inflateGzipText(bytes: Uint8Array): Promise<string> {
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b && typeof DecompressionStream !== "undefined") {
    const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"));
    const buf = await new Response(stream).arrayBuffer();
    return new TextDecoder().decode(buf);
  }
  return new TextDecoder().decode(bytes);
}

function polygonAreaSigned(ring: Array<[number, number]>): number {
  let sum = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum * 0.5;
}

/**
 * Fit an edge-aligned minimum-area bounding rectangle to a simple polygon ring.
 */
function fitOrientedBox(ring: Array<[number, number]>): OrientedBox | null {
  if (ring.length < 3 || ring.length > 12) return null;
  const polyArea = Math.abs(polygonAreaSigned(ring));
  if (polyArea < 4) return null;

  let bestArea = Infinity;
  let best: OrientedBox | null = null;

  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    const ex = b[0] - a[0];
    const ey = b[1] - a[1];
    const len = Math.hypot(ex, ey);
    if (len < 1e-4) continue;
    const ux = ex / len;
    const uy = ey / len;
    const vx = -uy;
    const vy = ux;

    let minU = Infinity;
    let maxU = -Infinity;
    let minV = Infinity;
    let maxV = -Infinity;
    for (const [px, py] of ring) {
      const pu = px * ux + py * uy;
      const pv = px * vx + py * vy;
      if (pu < minU) minU = pu;
      if (pu > maxU) maxU = pu;
      if (pv < minV) minV = pv;
      if (pv > maxV) maxV = pv;
    }
    const spanU = maxU - minU;
    const spanV = maxV - minV;
    const area = spanU * spanV;
    if (area > 0 && area < bestArea) {
      bestArea = area;
      const midU = (minU + maxU) * 0.5;
      const midV = (minV + maxV) * 0.5;
      const cx = midU * ux + midV * vx;
      const cy = midU * uy + midV * vy;
      if (spanU >= spanV) {
        best = { cx, cy, ux, uy, vx, vy, length: spanU, width: spanV, fillRatio: polyArea / area };
      } else {
        best = { cx, cy, ux: vx, uy: vy, vx: -ux, vy: -uy, length: spanV, width: spanU, fillRatio: polyArea / area };
      }
    }
  }
  return best;
}

/**
 * Simple ear-clipping triangulation for 2D CCW polygons (footprints).
 */
function triangulatePolygon2D(ring: Array<[number, number]>): number[] {
  const n = ring.length;
  if (n < 3) return [];
  if (n === 3) return [0, 1, 2];

  const indices = Array.from({ length: n }, (_, i) => i);
  const tris: number[] = [];

  const cross = (a: [number, number], b: [number, number], c: [number, number]) =>
    (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);

  const pointInTri = (
    p: [number, number],
    a: [number, number],
    b: [number, number],
    c: [number, number],
  ) => {
    const c1 = cross(a, b, p);
    const c2 = cross(b, c, p);
    const c3 = cross(c, a, p);
    return c1 >= -1e-6 && c2 >= -1e-6 && c3 >= -1e-6;
  };

  let guard = n * n;
  while (indices.length > 3 && guard-- > 0) {
    let earFound = false;
    for (let i = 0; i < indices.length; i++) {
      const iPrev = indices[(i + indices.length - 1) % indices.length];
      const iCurr = indices[i];
      const iNext = indices[(i + 1) % indices.length];
      const a = ring[iPrev];
      const b = ring[iCurr];
      const c = ring[iNext];
      if (cross(a, b, c) <= 1e-6) continue;

      let contains = false;
      for (const other of indices) {
        if (other === iPrev || other === iCurr || other === iNext) continue;
        if (pointInTri(ring[other], a, b, c)) {
          contains = true;
          break;
        }
      }
      if (!contains) {
        tris.push(iPrev, iCurr, iNext);
        indices.splice(i, 1);
        earFound = true;
        break;
      }
    }
    if (!earFound) break;
  }
  if (indices.length === 3) {
    tris.push(indices[0], indices[1], indices[2]);
  }
  return tris;
}

class MeshBuilder {
  positions: number[] = [];
  normals: number[] = [];
  colors: number[] = [];
  indices: number[] = [];

  addTri(
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number],
    rgba: [number, number, number, number],
  ): void {
    const e1x = b[0] - a[0];
    const e1y = b[1] - a[1];
    const e1z = b[2] - a[2];
    const e2x = c[0] - a[0];
    const e2y = c[1] - a[1];
    const e2z = c[2] - a[2];
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    const len = Math.hypot(nx, ny, nz);
    if (len < 1e-7) return;
    const ux = nx / len;
    const uy = ny / len;
    const uz = nz / len;

    const base = this.positions.length / 3;
    for (const p of [a, b, c]) {
      this.positions.push(p[0], p[1], p[2]);
      this.normals.push(ux, uy, uz);
      this.colors.push(rgba[0], rgba[1], rgba[2], rgba[3]);
    }
    this.indices.push(base, base + 1, base + 2);
  }

  addQuad(
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number],
    d: [number, number, number],
    rgba: [number, number, number, number],
  ): void {
    this.addTri(a, b, c, rgba);
    this.addTri(a, c, d, rgba);
  }
}

/**
 * First-pass building renderer for CesiumJS.
 *
 * Loads building footprints (`tiles/houses.geojson.gz`), extends foundations
 * below sloped terrain, and batches geometry by spatial cells in either:
 * - `extrusion` mode (Cesium base): flat-topped extrusions matching MapLibre
 * - `roofed` mode (Cesium models): procedural shallow gables, long pitched
 *   hangars, flat parapets for simple footprints, conservative extrusions for
 *   walls, sheds, and irregular outlines.
 */
export class CesiumBuildingManager {
  private readonly Cesium: CesiumModule;
  private readonly scene: Scene;
  private readonly frame: LocalWorldFrame;
  private readonly terrain: CesiumTerrainManager;
  private readonly onDirty: () => void;

  private features: RawHouseFeature[] = [];
  private loadedUrl = "";
  private tileBaseUrl = "";
  private mode: BuildingRenderMode = "none";
  private featuresByCell = new Map<
    string,
    Array<{ feat: RawHouseFeature; idx: number; cx: number; cy: number }>
  >();
  private cellPrimitives = new Map<string, Primitive>();
  private catalogModels = new Map<string, CatalogPublicModel>();
  private placementIndex: PlacementIndex | null = null;
  private validPlacementCells = new Set<string>();
  private loadedCells = new Map<string, BuildingPlacement[]>();
  private loadingCells = new Set<string>();
  private missionStructures: readonly MissionStructureDef[] = [];
  private missionStructuresSig = "";
  private terrainHideZones: readonly TerrainHideZoneDef[] = [];
  private terrainHideZonesSig = "";
  private missionCatalogModels = new Map<
    number,
    { model: Model | null; loading: boolean; failed: boolean; exagBuilt: number; glbHash: string }
  >();
  private missionProxyPrimitive: Primitive | null = null;
  private trenchMeshCache = new Map<string, Promise<DecodedGlbMesh | null>>();
  private trenchMeshResolved = new Map<string, DecodedGlbMesh | null>();
  private trenchPrimitive: Primitive | null = null;
  private lastTrenchSig = "";
  private texturesEnabled = true;
  private glbBlobUrls = new Map<string, Promise<string | null>>();
  private decodedCatalogMeshes = new Map<string, Promise<DecodedGlbMesh | null>>();
  private glbFetchInflight = 0;
  private glbFetchQueue: Array<{ priority: number; run: () => void }> = [];
  private cellFetchInflight = 0;
  private cellFetchQueue: string[] = [];
  private catalogCells = new Map<string, CatalogCellRecord>();
  private activeLandmarkCells = new Set<string>();
  private activeBuildingCells = new Set<string>();
  private activeWallCells = new Set<string>();
  private activeHugeRockCells = new Set<string>();
  private activeDetailRockCells = new Set<string>();
  private pendingCellBuilds: Array<() => void> = [];
  private cellBuildRafId: number | null = null;
  private catalogUseClock = 0;
  private catalogCellGen = 0;
  private createdObjectUrls: string[] = [];
  private rebuildGen = 0;
  private rebuildRafId: number | null = null;
  private activeCatalogCount = 0;
  private dirtyProceduralCells = new Set<string>();
  private coverageSyncTimerId: ReturnType<typeof setTimeout> | null = null;
  private coverageBuckets = new Map<string, Array<{ x: number; y: number; r: number }>>();
  private coverageBucketsDirty = true;
  private lastCameraTarget: [number, number] = [-99999, -99999];
  private lastCameraEye: [number, number] = [-99999, -99999];
  private lastCameraFwd: [number, number] = [0, 0];
  private lastCameraDist = 400;
  private tierLandmarksOn = false;
  private tierBuildingsOn = false;
  private tierWallsOn = false;
  private tierHugeRocksOn = false;
  private tierDetailRocksOn = false;
  private disposed = false;

  constructor(
    Cesium: CesiumModule,
    scene: Scene,
    frame: LocalWorldFrame,
    terrain: CesiumTerrainManager,
    onDirty: () => void,
  ) {
    this.Cesium = Cesium;
    this.scene = scene;
    this.frame = frame;
    this.terrain = terrain;
    this.onDirty = onDirty;
  }

  getCount(): number {
    if (this.mode === "none") return 0;
    return (this.placementIndex?.totalInstances || this.features.length) + this.missionStructures.length;
  }

  getActiveCatalogCount(): number {
    let missionGlbs = 0;
    for (const rec of this.missionCatalogModels.values()) {
      if (rec.model?.show) missionGlbs++;
    }
    return this.activeCatalogCount + missionGlbs;
  }

  getMode(): BuildingRenderMode {
    if (this.mode === "roofed" && this.hasCatalog()) return "catalog";
    return this.mode;
  }

  hasCatalog(): boolean {
    return this.catalogModels.size > 0 && this.placementIndex !== null;
  }

  setTexturesEnabled(enabled: boolean): void {
    if (this.texturesEnabled === enabled) return;
    this.texturesEnabled = enabled;
    const bldApp = createSurfaceAppearance(this.Cesium, this.scene, "building", enabled);
    const rockApp = createSurfaceAppearance(this.Cesium, this.scene, "rock", enabled);
    for (const rec of this.catalogCells.values()) {
      if (rec.landmarkPrim) rec.landmarkPrim.appearance = bldApp;
      if (rec.buildingPrim) rec.buildingPrim.appearance = bldApp;
      if (rec.wallPrim) rec.wallPrim.appearance = bldApp;
      if (rec.hugeRockPrim) rec.hugeRockPrim.appearance = rockApp;
      if (rec.detailRockPrim) rec.detailRockPrim.appearance = rockApp;
    }
    for (const prim of this.cellPrimitives.values()) {
      prim.appearance = bldApp;
    }
    if (this.missionProxyPrimitive) {
      this.missionProxyPrimitive.appearance = bldApp;
    }
    if (this.trenchPrimitive) {
      this.trenchPrimitive.appearance = rockApp;
    }
    this.onDirty();
  }

  private ensureTrenchMesh(modelName: string): DecodedGlbMesh | null {
    if (this.trenchMeshResolved.has(modelName)) {
      return this.trenchMeshResolved.get(modelName) ?? null;
    }
    if (this.trenchMeshCache.has(modelName)) return null;
    const origin = typeof window !== "undefined" ? window.location.origin : "http://localhost";
    const absBase = new URL(basePath, origin).href.replace(/\/$/, "");
    const url = `${absBase}/models/trenches/${modelName}.glb`;
    const p = fetch(url, { cache: "force-cache" })
      .then(async (res) => {
        if (!res.ok || this.disposed) return null;
        const buf = await res.arrayBuffer();
        if (this.disposed) return null;
        return decodeSimpleGlbMesh(buf);
      })
      .catch(() => null)
      .then((mesh) => {
        if (!this.disposed) {
          this.trenchMeshResolved.set(modelName, mesh);
          this.lastTrenchSig = "";
          this.onDirty();
        }
        return mesh;
      });
    this.trenchMeshCache.set(modelName, p);
    return null;
  }

  /**
   * Render player-built ACE / GRAD trenches from active briefing markers as
   * one batched 3D `Cesium.Primitive` (0 draw calls when a recording has none).
   */
  syncTrenches(briefingMarkers: Briefing3DRecord[]): void {
    if (this.disposed) return;
    if (this.mode === "none") {
      if (this.trenchPrimitive) {
        this.scene.primitives.remove(this.trenchPrimitive);
        this.trenchPrimitive = null;
      }
      this.lastTrenchSig = "";
      return;
    }

    const active: Array<{ model: string; x: number; y: number; dir: number; mesh: DecodedGlbMesh }> = [];
    const exag = this.terrain.getExaggeration();
    let sig = `${exag.toFixed(2)}|${this.texturesEnabled ? 1 : 0}`;
    for (let i = 0; i < briefingMarkers.length; i++) {
      const rec = briefingMarkers[i];
      const st = rec.state;
      if (!st || st.alpha <= 0) continue;
      const model = resolveTrenchModelName(rec.def.type);
      if (!model) continue;
      const mesh = this.ensureTrenchMesh(model);
      if (!mesh) continue;
      active.push({ model, x: st.position[0], y: st.position[1], dir: st.direction, mesh });
      sig += `;${model}:${Math.round(st.position[0] * 10)},${Math.round(st.position[1] * 10)},${Math.round(st.direction)}`;
    }

    if (sig === this.lastTrenchSig) return;
    this.lastTrenchSig = sig;

    if (this.trenchPrimitive) {
      this.scene.primitives.remove(this.trenchPrimitive);
      this.trenchPrimitive = null;
    }
    if (active.length === 0) return;

    let totalVerts = 0;
    let totalIndices = 0;
    for (const item of active) {
      totalVerts += item.mesh.positions.length / 3;
      totalIndices += item.mesh.indices.length;
    }
    if (totalVerts === 0 || totalIndices === 0) return;

    const C = this.Cesium;
    const positions = new Float64Array(totalVerts * 3);
    const normals = new Float32Array(totalVerts * 3);
    const colors = new Uint8Array(totalVerts * 4);
    const indices = totalVerts > 65535 ? new Uint32Array(totalIndices) : new Uint16Array(totalIndices);

    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    let vCursor = 0;
    let iCursor = 0;

    for (const item of active) {
      const groundZ = Math.max(0, this.terrain.sampleRenderedHeight(item.x, item.y));
      const [ox, oy, oz] = this.frame.armaToLocal(item.x, item.y, groundZ);
      const rad = -(item.dir * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const srcPos = item.mesh.positions;
      const srcNorm = item.mesh.normals;
      const srcCol = item.mesh.colors;
      const vCount = srcPos.length / 3;
      const baseVertex = vCursor;

      for (let v = 0; v < vCount; v++) {
        // glTF (gx, gy, gz) -> ENU (gx, -gz, gy), then rotate clockwise by heading around +Z
        const lx = srcPos[v * 3];
        const ly = -srcPos[v * 3 + 2];
        const lz = srcPos[v * 3 + 1];
        const px = ox + lx * cos - ly * sin;
        const py = oy + lx * sin + ly * cos;
        const pz = oz + lz;
        positions[vCursor * 3] = px;
        positions[vCursor * 3 + 1] = py;
        positions[vCursor * 3 + 2] = pz;
        if (px < minX) minX = px;
        if (py < minY) minY = py;
        if (pz < minZ) minZ = pz;
        if (px > maxX) maxX = px;
        if (py > maxY) maxY = py;
        if (pz > maxZ) maxZ = pz;

        const nlx = srcNorm[v * 3];
        const nly = -srcNorm[v * 3 + 2];
        const nlz = srcNorm[v * 3 + 1];
        const rnx = nlx * cos - nly * sin;
        const rny = nlx * sin + nly * cos;
        const rnLen = Math.hypot(rnx, rny, nlz);
        normals[vCursor * 3] = rnLen > 1e-6 ? rnx / rnLen : 0;
        normals[vCursor * 3 + 1] = rnLen > 1e-6 ? rny / rnLen : 0;
        normals[vCursor * 3 + 2] = rnLen > 1e-6 ? nlz / rnLen : 1;

        colors[vCursor * 4] = Math.round(srcCol[v * 4] * 0.84);
        colors[vCursor * 4 + 1] = Math.round(srcCol[v * 4 + 1] * 0.84);
        colors[vCursor * 4 + 2] = Math.round(srcCol[v * 4 + 2] * 0.84);
        colors[vCursor * 4 + 3] = 255;
        vCursor++;
      }

      const srcIdx = item.mesh.indices;
      for (let k = 0; k < srcIdx.length; k++) {
        indices[iCursor++] = baseVertex + srcIdx[k];
      }
    }

    const attrs = new C.GeometryAttributes();
    attrs.position = new C.GeometryAttribute({
      componentDatatype: C.ComponentDatatype.DOUBLE,
      componentsPerAttribute: 3,
      values: positions,
    });
    attrs.normal = new C.GeometryAttribute({
      componentDatatype: C.ComponentDatatype.FLOAT,
      componentsPerAttribute: 3,
      values: normals,
    });
    attrs.color = new C.GeometryAttribute({
      componentDatatype: C.ComponentDatatype.UNSIGNED_BYTE,
      componentsPerAttribute: 4,
      normalize: true,
      values: colors,
    });
    const geom = new C.Geometry({
      attributes: attrs,
      indices,
      primitiveType: C.PrimitiveType.TRIANGLES,
      boundingSphere: C.BoundingSphere.fromCornerPoints(
        new C.Cartesian3(minX, minY, minZ),
        new C.Cartesian3(maxX, maxY, maxZ),
      ),
    });
    this.trenchPrimitive = new C.Primitive({
      geometryInstances: new C.GeometryInstance({
        geometry: geom,
        modelMatrix: this.frame.enuToFixed,
      }),
      appearance: createSurfaceAppearance(C, this.scene, "rock", this.texturesEnabled),
      asynchronous: false,
      allowPicking: false,
      releaseGeometryInstances: true,
    });
    this.scene.primitives.add(this.trenchPrimitive);
  }

  private resolveCatalogAssetUrl(glbHash: string): string {
    const origin = typeof window !== "undefined" ? window.location.origin : "http://localhost";
    const absBase = new URL(basePath, origin).href.replace(/\/$/, "");
    return `${absBase}/api/v1/buildings/assets/${glbHash}.glb`;
  }

  private getCachedGlbUrl(glbHash: string): Promise<string | null> {
    const existing = this.glbBlobUrls.get(glbHash);
    if (existing) return existing;
    const url = this.resolveCatalogAssetUrl(glbHash);
    const p = fetch(url, buildingApiFetchInit("force-cache"))
      .then(async (res) => {
        if (!res.ok || this.disposed) return null;
        const blob = await res.blob();
        if (this.disposed) return null;
        const objUrl = URL.createObjectURL(blob);
        this.createdObjectUrls.push(objUrl);
        return objUrl;
      })
      .catch(() => null);
    this.glbBlobUrls.set(glbHash, p);
    return p;
  }

  private enqueueGlbFetch<T>(priority: number, fn: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const run = () => {
        if (this.disposed) {
          resolve(null as unknown as T);
          return;
        }
        this.glbFetchInflight++;
        fn()
          .then(resolve, reject)
          .finally(() => {
            this.glbFetchInflight = Math.max(0, this.glbFetchInflight - 1);
            this.pumpGlbFetchQueue();
          });
      };
      this.glbFetchQueue.push({ priority, run });
      this.pumpGlbFetchQueue();
    });
  }

  private pumpGlbFetchQueue(): void {
    while (!this.disposed && this.glbFetchInflight < MAX_CONCURRENT_GLB_FETCHES && this.glbFetchQueue.length > 0) {
      let bestIdx = 0;
      let bestPri = this.glbFetchQueue[0].priority;
      for (let i = 1; i < this.glbFetchQueue.length; i++) {
        if (this.glbFetchQueue[i].priority < bestPri) {
          bestPri = this.glbFetchQueue[i].priority;
          bestIdx = i;
        }
      }
      const [item] = this.glbFetchQueue.splice(bestIdx, 1);
      if (item) item.run();
    }
  }

  private getDecodedCatalogMesh(glbHash: string, priority = 50000): Promise<DecodedGlbMesh | null> {
    const existing = this.decodedCatalogMeshes.get(glbHash);
    if (existing) return existing;
    const url = this.resolveCatalogAssetUrl(glbHash);
    const p = this.enqueueGlbFetch(priority, async () => {
      try {
        const res = await fetch(url, buildingApiFetchInit("force-cache"));
        if (!res.ok || this.disposed) return null;
        const buf = await res.arrayBuffer();
        if (this.disposed) return null;
        return decodeSimpleGlbMesh(buf);
      } catch {
        return null;
      }
    });
    this.decodedCatalogMeshes.set(glbHash, p);
    return p;
  }

  async loadForWorld(world: WorldConfig): Promise<void> {
    const base = world.tileBaseUrl?.replace(/\/$/, "");
    if (!base) return;
    this.tileBaseUrl = base;

    // Kick off catalog streaming as soon as catalog/index resolve without blocking on houses.geojson.gz.
    const catalogPromise = this.loadCatalogAndPlacementIndex(base).then(() => {
      if (this.disposed || this.mode === "none") return;
      this.updateCamera(
        this.lastCameraTarget[0],
        this.lastCameraTarget[1],
        true,
        this.lastCameraEye[0],
        this.lastCameraEye[1],
        this.lastCameraFwd[0],
        this.lastCameraFwd[1],
        this.lastCameraDist,
      );
      this.rebuildMissionStructures(true);
    });

    const footprintsPromise = this.loadFootprints(base).then(() => {
      if (this.disposed || this.mode === "none") return;
      this.rebuildPrimitives();
    });

    await Promise.all([catalogPromise, footprintsPromise]);
  }

  private async loadCatalogAndPlacementIndex(base: string): Promise<void> {
    const origin = typeof window !== "undefined" ? window.location.origin : "http://localhost";
    const absBase = new URL(basePath, origin).href.replace(/\/$/, "");
    const catalogUrl = `${absBase}/api/v1/buildings/catalog`;
    const indexUrl = `${base}/buildings/index.json`;

    try {
      const [catRes, idxRes] = await Promise.all([
        fetch(catalogUrl, buildingApiFetchInit("no-cache")),
        fetch(indexUrl, { cache: "no-cache" }),
      ]);
      if (this.disposed) return;
      if (catRes.ok) {
        const cat = (await catRes.json()) as BuildingCatalogResponse;
        this.catalogModels.clear();
        if (cat?.models && typeof cat.models === "object") {
          for (const [k, v] of Object.entries(cat.models)) {
            if (v?.glbHash) {
              this.catalogModels.set(normalizeCatalogKey(k), v);
            }
          }
        }
      }
      if (idxRes.ok) {
        const idx = (await idxRes.json()) as PlacementIndex;
        if (idx?.schemaVersion === 1 && Array.isArray(idx.cells) && idx.cellSizeM > 0) {
          this.placementIndex = idx;
          this.validPlacementCells = new Set(idx.cells);
        }
      }
    } catch {
      // Optional catalog/placements absent — cleanly stay on Milestone 2 procedural roofs.
    }
  }

  private async loadFootprints(base: string): Promise<void> {
    const url = `${base}/tiles/houses.geojson.gz`;
    if (url === this.loadedUrl && this.features.length > 0) return;

    try {
      const res = await fetch(url, { cache: "force-cache" });
      if (!res.ok || this.disposed) return;
      const bytes = new Uint8Array(await res.arrayBuffer());
      const text = await inflateGzipText(bytes);
      if (this.disposed) return;

      type RawFeat = {
        geometry?: { type?: string; coordinates?: unknown };
        properties?: { color?: number[]; height?: number };
      };
      const parsed = JSON.parse(text) as RawFeat[] | { features?: RawFeat[] };
      const rawFeatures: RawFeat[] = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed.features)
          ? parsed.features
          : [];
      const out: RawHouseFeature[] = [];

      for (const f of rawFeatures) {
        if (f.geometry?.type !== "Polygon" || !Array.isArray(f.geometry.coordinates)) continue;
        const outer = (f.geometry.coordinates as number[][][])[0];
        if (!Array.isArray(outer) || outer.length < 4) continue;

        // Strip closing duplicate vertex and ensure CCW winding.
        const ring: Array<[number, number]> = [];
        for (let i = 0; i < outer.length; i++) {
          const pt = outer[i];
          if (!Array.isArray(pt) || pt.length < 2) continue;
          if (i === outer.length - 1 && ring.length > 0) {
            const first = ring[0];
            if (Math.hypot(pt[0] - first[0], pt[1] - first[1]) < 1e-4) continue;
          }
          ring.push([pt[0], pt[1]]);
        }
        if (ring.length < 3) continue;
        if (polygonAreaSigned(ring) < 0) ring.reverse();

        const rawHeight = Number(f.properties?.height ?? 4);
        const height = Number.isFinite(rawHeight) && rawHeight > 0.3 ? Math.min(80, rawHeight) : 4;
        const c = f.properties?.color;
        const color: [number, number, number] =
          Array.isArray(c) && c.length >= 3
            ? [c[0] / 255, c[1] / 255, c[2] / 255]
            : [0.68, 0.65, 0.6];

        out.push({ ring, height, color, approxTag: "extrusion" });
      }

      this.loadedUrl = url;
      this.features = out;
      this.featuresByCell.clear();
      for (let idx = 0; idx < out.length; idx++) {
        const feat = out[idx];
        let cx = 0;
        let cy = 0;
        for (const [px, py] of feat.ring) {
          cx += px;
          cy += py;
        }
        cx /= feat.ring.length;
        cy /= feat.ring.length;
        const cellKey = `${Math.floor(cx / PROCEDURAL_CELL_M)}_${Math.floor(cy / PROCEDURAL_CELL_M)}`;
        let list = this.featuresByCell.get(cellKey);
        if (!list) {
          list = [];
          this.featuresByCell.set(cellKey, list);
        }
        list.push({ feat, idx, cx, cy });
      }
    } catch {
      // Optional footprints absent — stay cleanly empty.
    }
  }

  setMode(mode: BuildingRenderMode): void {
    const normalized: BuildingRenderMode = mode === "catalog" ? "roofed" : mode;
    if (normalized === this.mode) return;
    this.mode = normalized;
    if (this.mode !== "roofed") {
      this.hideAllCatalogCells();
    }
    this.rebuildPrimitives();
    this.rebuildMissionStructures(true);
    if (this.mode === "roofed") {
      this.updateCamera(
        this.lastCameraTarget[0],
        this.lastCameraTarget[1],
        true,
        this.lastCameraEye[0],
        this.lastCameraEye[1],
        this.lastCameraFwd[0],
        this.lastCameraFwd[1],
        this.lastCameraDist,
      );
    }
  }

  invalidateTerrain(): void {
    if (this.mode !== "none" && this.features.length > 0) {
      this.rebuildPrimitives();
    }
    this.rebuildMissionStructures(true);
    if (this.mode === "roofed" && this.hasCatalog()) {
      this.clearCatalogCells();
      this.updateCamera(
        this.lastCameraTarget[0],
        this.lastCameraTarget[1],
        true,
        this.lastCameraEye[0],
        this.lastCameraEye[1],
        this.lastCameraFwd[0],
        this.lastCameraFwd[1],
        this.lastCameraDist,
      );
    }
  }

  /**
   * Update active mission/Zeus-placed static structures for the current playback frame.
   * Matches recorded P3D paths against `/api/v1/buildings/catalog` GLBs first,
   * and falls back cleanly to oriented, shaded 3D bounding-box proxies.
   */
  setMissionStructures(structures: readonly MissionStructureDef[]): void {
    const sig = structures.map((s) => s.id).join(",");
    if (sig === this.missionStructuresSig) return;
    this.missionStructuresSig = sig;
    this.missionStructures = structures;
    this.rebuildMissionStructures(false);
  }

  setTerrainHideZones(zones: readonly TerrainHideZoneDef[]): void {
    const sig = zones
      .map((z) => `${z.frameNum}:${z.pos[0]},${z.pos[1]}:${z.a}x${z.b}:${z.filter}:${z.hide ? 1 : 0}`)
      .join("|");
    if (sig === this.terrainHideZonesSig) return;
    this.terrainHideZonesSig = sig;
    this.terrainHideZones = zones;
    if (this.disposed) return;
    if (this.mode !== "none" && this.features.length > 0) {
      this.rebuildPrimitives();
    }
    if (this.mode === "roofed" && this.hasCatalog()) {
      this.clearCatalogCells();
      this.updateCamera(
        this.lastCameraTarget[0],
        this.lastCameraTarget[1],
        true,
        this.lastCameraEye[0],
        this.lastCameraEye[1],
        this.lastCameraFwd[0],
        this.lastCameraFwd[1],
        this.lastCameraDist,
      );
    }
  }

  private clearMissionProxyPrimitive(): void {
    if (this.missionProxyPrimitive) {
      this.scene.primitives.remove(this.missionProxyPrimitive);
      this.missionProxyPrimitive = null;
    }
  }

  private rebuildMissionStructures(forceMatrixRefresh: boolean): void {
    this.clearMissionProxyPrimitive();
    if (this.trenchPrimitive) {
      this.scene.primitives.remove(this.trenchPrimitive);
      this.trenchPrimitive = null;
    }
    this.trenchMeshCache.clear();
    this.trenchMeshResolved.clear();
    if (this.disposed || this.mode === "none" || this.missionStructures.length === 0) {
      for (const rec of this.missionCatalogModels.values()) {
        if (rec.model) rec.model.show = false;
      }
      this.onDirty();
      return;
    }

    const activeIds = new Set<number>();
    const useCatalog = this.mode === "roofed" && this.catalogModels.size > 0;
    const exag = this.terrain.getExaggeration();
    const proxyBuilder = new MeshBuilder();
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;

    for (const s of this.missionStructures) {
      activeIds.add(s.id);
      const normModel = s.model ? normalizeCatalogKey(s.model) : "";
      const catEntry = useCatalog && normModel ? this.catalogModels.get(normModel) : undefined;
      const rawG = this.terrain.sampleRawHeight(s.positionASL[0], s.positionASL[1]);
      const renG = this.terrain.sampleRenderedHeight(s.positionASL[0], s.positionASL[1]);
      const zOff = exag === 1 ? 0 : renG - rawG;

      if (catEntry) {
        let rec = this.missionCatalogModels.get(s.id);
        if (!rec || rec.glbHash !== catEntry.glbHash) {
          if (rec?.model) this.scene.primitives.remove(rec.model);
          const quat = this.frame.vectorDirUpToQuaternion(s.vectorDir, s.vectorUp);
          const mat = this.frame.buildingModelMatrix(
            s.positionASL,
            quat,
            [s.scale, s.scale, s.scale],
            zOff,
          );
          rec = { model: null, loading: true, failed: false, exagBuilt: exag, glbHash: catEntry.glbHash };
          this.missionCatalogModels.set(s.id, rec);
          const targetRec = rec;
          void this.getCachedGlbUrl(catEntry.glbHash)
            .then((blobUrl) => {
              if (!blobUrl || this.disposed) return null;
              return this.Cesium.Model.fromGltfAsync({
                url: blobUrl,
                modelMatrix: mat,
                show: true,
                allowPicking: false,
              });
            })
            .then((model) => {
              if (!model) {
                targetRec.loading = false;
                targetRec.failed = true;
                return;
              }
              if (this.disposed) {
                try {
                  model.destroy();
                } catch {
                  // Ignore teardown error.
                }
                return;
              }
              targetRec.model = model;
              targetRec.loading = false;
              model.show = this.mode === "roofed" && this.missionStructures.some((m) => m.id === s.id);
              this.scene.primitives.add(model);
              this.onDirty();
            })
            .catch(() => {
              targetRec.loading = false;
              targetRec.failed = true;
            });
          continue;
        }
        if (rec.model && !rec.failed) {
          if (forceMatrixRefresh || rec.exagBuilt !== exag) {
            const quat = this.frame.vectorDirUpToQuaternion(s.vectorDir, s.vectorUp);
            rec.model.modelMatrix = this.frame.buildingModelMatrix(
              s.positionASL,
              quat,
              [s.scale, s.scale, s.scale],
              zOff,
            );
            rec.exagBuilt = exag;
          }
          rec.model.show = true;
          continue;
        }
        if (rec.loading) continue;
      }

      // Fallback oriented 3D bounding-box proxy so editor-placed structures still render cleanly.
      const bmin = s.bboxMin ?? [-2.5, -2.5, 0];
      const bmax = s.bboxMax ?? [2.5, 2.5, 4.0];
      const basis = orthonormalBasisFromDirUp(s.vectorDir, s.vectorUp);
      const [ox, oy, oz] = this.frame.armaToLocal(
        s.positionASL[0],
        s.positionASL[1],
        s.positionASL[2] + zOff,
      );
      const sc = s.scale;
      const toLocal = (lx: number, ly: number, lz: number): [number, number, number] => {
        const sx = lx * sc;
        const sy = ly * sc;
        const sz = lz * sc;
        const px = ox + sx * basis.right[0] + sy * basis.forward[0] + sz * basis.up[0];
        const py = oy + sx * basis.right[1] + sy * basis.forward[1] + sz * basis.up[1];
        const pz = oz + sx * basis.right[2] + sy * basis.forward[2] + sz * basis.up[2];
        if (px < minX) minX = px;
        if (py < minY) minY = py;
        if (pz < minZ) minZ = pz;
        if (px > maxX) maxX = px;
        if (py > maxY) maxY = py;
        if (pz > maxZ) maxZ = pz;
        return [px, py, pz];
      };

      const c000 = toLocal(bmin[0], bmin[1], bmin[2]);
      const c100 = toLocal(bmax[0], bmin[1], bmin[2]);
      const c110 = toLocal(bmax[0], bmax[1], bmin[2]);
      const c010 = toLocal(bmin[0], bmax[1], bmin[2]);
      const c001 = toLocal(bmin[0], bmin[1], bmax[2]);
      const c101 = toLocal(bmax[0], bmin[1], bmax[2]);
      const c111 = toLocal(bmax[0], bmax[1], bmax[2]);
      const c011 = toLocal(bmin[0], bmax[1], bmax[2]);

      const wallCol: [number, number, number, number] = [0.74, 0.71, 0.64, 1];
      const roofCol: [number, number, number, number] = [0.54, 0.52, 0.48, 1];
      proxyBuilder.addQuad(c000, c100, c101, c001, wallCol);
      proxyBuilder.addQuad(c100, c110, c111, c101, wallCol);
      proxyBuilder.addQuad(c110, c010, c011, c111, wallCol);
      proxyBuilder.addQuad(c010, c000, c001, c011, wallCol);
      proxyBuilder.addQuad(c001, c101, c111, c011, roofCol);
    }

    for (const [id, rec] of this.missionCatalogModels) {
      if (!activeIds.has(id) && rec.model) {
        rec.model.show = false;
      }
    }

    if (proxyBuilder.indices.length > 0) {
      const C = this.Cesium;
      const positions = new Float64Array(proxyBuilder.positions);
      const normals = new Float32Array(proxyBuilder.normals);
      const colors = new Uint8Array(proxyBuilder.colors.length);
      for (let i = 0; i < proxyBuilder.colors.length; i++) {
        colors[i] = Math.max(0, Math.min(255, Math.round(proxyBuilder.colors[i] * 255)));
      }
      const indices =
        positions.length / 3 > 65535
          ? new Uint32Array(proxyBuilder.indices)
          : new Uint16Array(proxyBuilder.indices);

      const attrs = new C.GeometryAttributes();
      attrs.position = new C.GeometryAttribute({
        componentDatatype: C.ComponentDatatype.DOUBLE,
        componentsPerAttribute: 3,
        values: positions,
      });
      attrs.normal = new C.GeometryAttribute({
        componentDatatype: C.ComponentDatatype.FLOAT,
        componentsPerAttribute: 3,
        values: normals,
      });
      attrs.color = new C.GeometryAttribute({
        componentDatatype: C.ComponentDatatype.UNSIGNED_BYTE,
        componentsPerAttribute: 4,
        normalize: true,
        values: colors,
      });

      const geometry = new C.Geometry({
        attributes: attrs,
        indices,
        primitiveType: C.PrimitiveType.TRIANGLES,
        boundingSphere: C.BoundingSphere.fromCornerPoints(
          new C.Cartesian3(minX, minY, minZ),
          new C.Cartesian3(maxX, maxY, maxZ),
        ),
      });

      this.missionProxyPrimitive = new C.Primitive({
        geometryInstances: new C.GeometryInstance({
          geometry,
          modelMatrix: this.frame.enuToFixed,
        }),
        appearance: createSurfaceAppearance(C, this.scene, "building", this.texturesEnabled),
        asynchronous: false,
        allowPicking: false,
        releaseGeometryInstances: true,
      });
      this.scene.primitives.add(this.missionProxyPrimitive);
    }

    this.onDirty();
  }

  /**
   * Stream nearby 512m placement cells and merge all static catalog buildings,
   * walls, and large rocks into batched per-cell `Cesium.Primitive` draw calls
   * with instant camera-altitude LOD switching.
   */
  updateCamera(
    targetX: number,
    targetY: number,
    force = false,
    eyeX = targetX,
    eyeY = targetY,
    fwdX = 0,
    fwdY = 0,
    camDist = this.lastCameraDist,
  ): void {
    const targetDelta = Math.hypot(targetX - this.lastCameraTarget[0], targetY - this.lastCameraTarget[1]);
    const eyeDelta = Math.hypot(eyeX - this.lastCameraEye[0], eyeY - this.lastCameraEye[1]);
    const distDelta = Math.abs(camDist - this.lastCameraDist);
    const hasFwd = Math.hypot(fwdX, fwdY) > 0.1;
    const prevHasFwd = Math.hypot(this.lastCameraFwd[0], this.lastCameraFwd[1]) > 0.1;
    const fwdDot = hasFwd && prevHasFwd ? fwdX * this.lastCameraFwd[0] + fwdY * this.lastCameraFwd[1] : 1;

    // Evaluate tier hysteresis before movement suppression so small zoom steps across a
    // threshold are never skipped and oscillating near a cutoff never flickers.
    const showLandmarks = this.tierLandmarksOn
      ? camDist <= CAM_DIST_LANDMARK_EXIT_M
      : camDist <= CAM_DIST_LANDMARK_MAX_M;
    const showBuildings = this.tierBuildingsOn
      ? camDist <= CAM_DIST_MID_EXIT_M
      : camDist <= CAM_DIST_MID_M;
    const showWalls = this.tierWallsOn
      ? camDist <= CAM_DIST_WALL_EXIT_M
      : camDist <= CAM_DIST_WALL_MAX_M;
    const showHugeRocks = this.tierHugeRocksOn
      ? camDist <= CAM_DIST_ROCK_HUGE_EXIT_M
      : camDist <= CAM_DIST_ROCK_HUGE_MAX_M;
    const showDetailRocks = this.tierDetailRocksOn
      ? camDist <= CAM_DIST_CLOSE_EXIT_M
      : camDist <= CAM_DIST_CLOSE_M;

    const tierChanged =
      showLandmarks !== this.tierLandmarksOn ||
      showBuildings !== this.tierBuildingsOn ||
      showWalls !== this.tierWallsOn ||
      showHugeRocks !== this.tierHugeRocksOn ||
      showDetailRocks !== this.tierDetailRocksOn;

    if (
      !force &&
      !tierChanged &&
      targetDelta < 18 &&
      eyeDelta < 22 &&
      distDelta < Math.max(40, this.lastCameraDist * 0.08) &&
      fwdDot > 0.96
    ) {
      return;
    }
    this.lastCameraTarget = [targetX, targetY];
    this.lastCameraEye = [eyeX, eyeY];
    this.lastCameraFwd = [fwdX, fwdY];
    this.lastCameraDist = camDist;
    this.tierLandmarksOn = showLandmarks;
    this.tierBuildingsOn = showBuildings;
    this.tierWallsOn = showWalls;
    this.tierHugeRocksOn = showHugeRocks;
    this.tierDetailRocksOn = showDetailRocks;
    if (this.disposed || this.mode !== "roofed" || !this.hasCatalog() || !this.placementIndex) {
      this.hideAllCatalogCells();
      return;
    }

    const idx = this.placementIndex;
    const cs = idx.cellSizeM;
    const searchRadius =
      (showLandmarks || showHugeRocks
        ? Math.max(CATALOG_LANDMARK_EDGE_M, ROCK_HUGE_EDGE_M)
        : CATALOG_BUILDING_EDGE_M) * CELL_EDGE_EXIT_MUL;
    const minCx = Math.floor((Math.min(targetX, eyeX) - searchRadius) / cs);
    const maxCx = Math.floor((Math.max(targetX, eyeX) + searchRadius) / cs);
    const minCy = Math.floor((Math.min(targetY, eyeY) - searchRadius) / cs);
    const maxCy = Math.floor((Math.max(targetY, eyeY) + searchRadius) / cs);

    const nextLandmarks = new Set<string>();
    const nextBuildings = new Set<string>();
    const nextWalls = new Set<string>();
    const nextHugeRocks = new Set<string>();
    const nextDetailRocks = new Set<string>();
    const cellDistMap = new Map<string, number>();
    const missingCells: Array<{ cellKey: string; dist: number }> = [];

    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cy = minCy; cy <= maxCy; cy++) {
        const cellKey = `${cx}_${cy}`;
        if (!this.validPlacementCells.has(cellKey)) continue;
        const cMinX = cx * cs;
        const cMinY = cy * cs;
        const cMaxX = cMinX + cs;
        const cMaxY = cMinY + cs;
        const tdx = Math.max(0, Math.max(cMinX - targetX, targetX - cMaxX));
        const tdy = Math.max(0, Math.max(cMinY - targetY, targetY - cMaxY));
        const edx = Math.max(0, Math.max(cMinX - eyeX, eyeX - cMaxX));
        const edy = Math.max(0, Math.max(cMinY - eyeY, eyeY - cMaxY));
        const edgeDist = Math.min(Math.hypot(tdx, tdy), Math.hypot(edx, edy));

        // Skip distant cells behind the camera so off-screen town blocks don't burn GPU triangles.
        let behindCam = false;
        if (hasFwd && edgeDist > 450) {
          const midX = cMinX + cs * 0.5;
          const midY = cMinY + cs * 0.5;
          const vx = midX - eyeX;
          const vy = midY - eyeY;
          const vLen = Math.hypot(vx, vy) || 1;
          behindCam = (vx * fwdX + vy * fwdY) / vLen < -0.25;
        }
        if (behindCam) continue;

        const wantLandmark =
          showLandmarks &&
          edgeDist <= CATALOG_LANDMARK_EDGE_M * (this.activeLandmarkCells.has(cellKey) ? CELL_EDGE_EXIT_MUL : 1);
        const wantBuilding =
          showBuildings &&
          edgeDist <= CATALOG_BUILDING_EDGE_M * (this.activeBuildingCells.has(cellKey) ? CELL_EDGE_EXIT_MUL : 1);
        const wantWall =
          showWalls &&
          edgeDist <= CATALOG_WALL_EDGE_M * (this.activeWallCells.has(cellKey) ? CELL_EDGE_EXIT_MUL : 1);
        const wantHugeRock =
          showHugeRocks &&
          edgeDist <= ROCK_HUGE_EDGE_M * (this.activeHugeRockCells.has(cellKey) ? CELL_EDGE_EXIT_MUL : 1);
        const wantDetailRock =
          showDetailRocks &&
          edgeDist <= ROCK_DETAIL_EDGE_M * (this.activeDetailRockCells.has(cellKey) ? CELL_EDGE_EXIT_MUL : 1);
        if (!wantLandmark && !wantBuilding && !wantWall && !wantHugeRock && !wantDetailRock) {
          continue;
        }
        if (!this.loadedCells.has(cellKey)) {
          missingCells.push({ cellKey, dist: edgeDist });
          continue;
        }
        cellDistMap.set(cellKey, edgeDist);
        if (wantLandmark) nextLandmarks.add(cellKey);
        if (wantBuilding) nextBuildings.add(cellKey);
        if (wantWall) nextWalls.add(cellKey);
        if (wantHugeRock) nextHugeRocks.add(cellKey);
        if (wantDetailRock) nextDetailRocks.add(cellKey);
      }
    }

    if (missingCells.length > 0) {
      missingCells.sort((a, b) => a.dist - b.dist);
      for (const item of missingCells) {
        this.fetchPlacementCell(item.cellKey);
      }
    }

    this.syncCatalogCells(
      nextLandmarks,
      nextBuildings,
      nextWalls,
      nextHugeRocks,
      nextDetailRocks,
      cellDistMap,
    );
  }

  private enqueueCellBuild(task: () => void): void {
    this.pendingCellBuilds.push(task);
    if (this.cellBuildRafId !== null) return;
    const pump = () => {
      this.cellBuildRafId = null;
      if (this.disposed) {
        this.pendingCellBuilds = [];
        return;
      }
      const start = performance.now();
      let ran = 0;
      while (this.pendingCellBuilds.length > 0 && (ran === 0 || performance.now() - start < 4.5)) {
        const fn = this.pendingCellBuilds.shift();
        if (fn) fn();
        ran++;
      }
      if (this.pendingCellBuilds.length > 0 && !this.disposed) {
        this.cellBuildRafId = requestAnimationFrame(pump);
      }
    };
    this.cellBuildRafId = requestAnimationFrame(pump);
  }

  private removeCellPrimitives(rec: CatalogCellRecord): void {
    if (rec.landmarkPrim) {
      this.scene.primitives.remove(rec.landmarkPrim);
      rec.landmarkPrim = null;
    }
    if (rec.buildingPrim) {
      this.scene.primitives.remove(rec.buildingPrim);
      rec.buildingPrim = null;
    }
    if (rec.wallPrim) {
      this.scene.primitives.remove(rec.wallPrim);
      rec.wallPrim = null;
    }
    if (rec.hugeRockPrim) {
      this.scene.primitives.remove(rec.hugeRockPrim);
      rec.hugeRockPrim = null;
    }
    if (rec.detailRockPrim) {
      this.scene.primitives.remove(rec.detailRockPrim);
      rec.detailRockPrim = null;
    }
  }

  private hideAllCatalogCells(): void {
    this.activeLandmarkCells.clear();
    this.activeBuildingCells.clear();
    this.activeWallCells.clear();
    this.activeHugeRockCells.clear();
    this.activeDetailRockCells.clear();
    for (const rec of this.catalogCells.values()) {
      if (rec.landmarkPrim) rec.landmarkPrim.show = false;
      if (rec.buildingPrim) rec.buildingPrim.show = false;
      if (rec.wallPrim) rec.wallPrim.show = false;
      if (rec.hugeRockPrim) rec.hugeRockPrim.show = false;
      if (rec.detailRockPrim) rec.detailRockPrim.show = false;
    }
    this.coverageBuckets.clear();
    this.coverageBucketsDirty = true;
    this.activeCatalogCount = 0;
  }

  private clearCatalogCells(): void {
    this.catalogCellGen++;
    this.pendingCellBuilds = [];
    if (this.cellBuildRafId !== null) {
      cancelAnimationFrame(this.cellBuildRafId);
      this.cellBuildRafId = null;
    }
    for (const rec of this.catalogCells.values()) {
      this.removeCellPrimitives(rec);
    }
    this.catalogCells.clear();
    this.coverageBuckets.clear();
    this.coverageBucketsDirty = true;
    this.activeCatalogCount = 0;
  }

  private syncCatalogCells(
    nextLandmarks: Set<string>,
    nextBuildings: Set<string>,
    nextWalls: Set<string>,
    nextHugeRocks: Set<string>,
    nextDetailRocks: Set<string>,
    cellDistMap: Map<string, number>,
  ): void {
    this.activeLandmarkCells = nextLandmarks;
    this.activeBuildingCells = nextBuildings;
    this.activeWallCells = nextWalls;
    this.activeHugeRockCells = nextHugeRocks;
    this.activeDetailRockCells = nextDetailRocks;
    if (this.disposed || this.mode !== "roofed" || !this.placementIndex) return;

    const exag = this.terrain.getExaggeration();
    const cs = this.placementIndex.cellSizeM;
    this.catalogUseClock++;

    const allDesired = new Set<string>([
      ...nextLandmarks,
      ...nextBuildings,
      ...nextWalls,
      ...nextHugeRocks,
      ...nextDetailRocks,
    ]);

    let coverageToggled = false;
    for (const [ck, rec] of this.catalogCells) {
      const showL = nextLandmarks.has(ck);
      const showB = nextBuildings.has(ck);
      const showW = nextWalls.has(ck);
      const showHR = nextHugeRocks.has(ck);
      const showDR = nextDetailRocks.has(ck);
      const prevCovMask =
        (rec.landmarkPrim?.show ? 1 : 0) |
        (rec.buildingPrim?.show ? 2 : 0) |
        (rec.wallPrim?.show ? 4 : 0);
      if (rec.landmarkPrim) rec.landmarkPrim.show = showL;
      if (rec.buildingPrim) rec.buildingPrim.show = showB;
      if (rec.wallPrim) rec.wallPrim.show = showW;
      if (rec.hugeRockPrim) rec.hugeRockPrim.show = showHR;
      if (rec.detailRockPrim) rec.detailRockPrim.show = showDR;
      const nextCovMask =
        (rec.landmarkPrim?.show ? 1 : 0) |
        (rec.buildingPrim?.show ? 2 : 0) |
        (rec.wallPrim?.show ? 4 : 0);
      if (prevCovMask !== nextCovMask) {
        this.markProceduralCellDirtyForCatalogCell(ck, cs, false);
        coverageToggled = true;
      }
      if (showL || showB || showW || showHR || showDR) {
        rec.lastUsed = this.catalogUseClock;
      }
    }

    // Build closest cells first and lazily per tier (so distant landmark cells never load 2000 walls).
    const sortedDesired = Array.from(allDesired).sort(
      (a, b) => (cellDistMap.get(a) ?? 99999) - (cellDistMap.get(b) ?? 99999),
    );

    for (const cellKey of sortedDesired) {
      let rec = this.catalogCells.get(cellKey);
      if (rec && rec.exagBuilt !== exag) {
        this.removeCellPrimitives(rec);
        this.catalogCells.delete(cellKey);
        rec = undefined;
      }

      if (!rec) {
        const list = this.loadedCells.get(cellKey);
        if (!list) continue;

        const landmarks: CatalogTierItem[] = [];
        const buildings: CatalogTierItem[] = [];
        const walls: CatalogTierItem[] = [];
        const hugeRocks: Array<CatalogTierItem & { sizeRank: number }> = [];
        const detailRocks: Array<CatalogTierItem & { sizeRank: number }> = [];
        const coveredLandmarks: BuildingPlacement[] = [];
        const coveredBuildings: BuildingPlacement[] = [];
        const coveredWalls: BuildingPlacement[] = [];

        for (const p of list) {
          const normKey = normalizeCatalogKey(p.key);
          const model = this.catalogModels.get(normKey);
          if (!model) continue;
          const [wx, hy, dz] = model.sizeM ?? [2, 2, 2];

          if (isRockPlacement(p)) {
            if (
              this.terrainHideZones.length > 0 &&
              isPointHiddenByZones(p.positionASL[0], p.positionASL[1], TERRAIN_HIDE_MISC, this.terrainHideZones)
            ) {
              continue;
            }
            const worldSpan = Math.max(wx * Math.abs(p.scale[0]), dz * Math.abs(p.scale[1]));
            const worldHeight = hy * Math.abs(p.scale[2]);
            const rank = worldSpan * worldHeight;
            if (worldHeight >= 6.5 || worldSpan >= 13.0) {
              hugeRocks.push({ p, glbHash: model.glbHash, sizeRank: rank });
            } else {
              detailRocks.push({ p, glbHash: model.glbHash, sizeRank: rank });
            }
            continue;
          }

          if (isFlatGroundProp(normKey, hy)) continue;
          const footprintMax = Math.max(wx, dz);
          const footprintMin = Math.min(wx, dz);
          const isBuildingTier =
            footprintMax >= 16.0 || hy >= 12.0 || (footprintMax >= 4.0 && footprintMin >= 2.2 && hy >= 2.4);
          if (
            this.terrainHideZones.length > 0 &&
            isPointHiddenByZones(
              p.positionASL[0],
              p.positionASL[1],
              isBuildingTier ? TERRAIN_HIDE_BUILDING : TERRAIN_HIDE_WALL,
              this.terrainHideZones,
            )
          ) {
            continue;
          }

          if (footprintMax >= 16.0 || hy >= 12.0) {
            landmarks.push({ p, glbHash: model.glbHash });
            coveredLandmarks.push(p);
          } else if (footprintMax >= 4.0 && footprintMin >= 2.2 && hy >= 2.4) {
            buildings.push({ p, glbHash: model.glbHash });
            coveredBuildings.push(p);
          } else {
            walls.push({ p, glbHash: model.glbHash });
            if (footprintMax >= 3.5 && hy >= 1.2) {
              coveredWalls.push(p);
            }
          }
        }

        if (hugeRocks.length > ROCK_MAX_PER_CELL) {
          hugeRocks.sort((a, b) => b.sizeRank - a.sizeRank);
          hugeRocks.length = ROCK_MAX_PER_CELL;
        }
        if (detailRocks.length > ROCK_MAX_PER_CELL) {
          detailRocks.sort((a, b) => b.sizeRank - a.sizeRank);
          detailRocks.length = ROCK_MAX_PER_CELL;
        }

        rec = {
          landmarkPrim: null,
          buildingPrim: null,
          wallPrim: null,
          hugeRockPrim: null,
          detailRockPrim: null,
          landmarkState: landmarks.length > 0 ? "idle" : "ready",
          buildingState: buildings.length > 0 ? "idle" : "ready",
          wallState: walls.length > 0 ? "idle" : "ready",
          hugeRockState: hugeRocks.length > 0 ? "idle" : "ready",
          detailRockState: detailRocks.length > 0 ? "idle" : "ready",
          landmarks,
          buildings,
          walls,
          hugeRocks,
          detailRocks,
          coveredLandmarks,
          coveredBuildings,
          coveredWalls,
          exagBuilt: exag,
          lastUsed: this.catalogUseClock,
        };
        this.catalogCells.set(cellKey, rec);
      } else {
        rec.lastUsed = this.catalogUseClock;
      }

      const cellDist = cellDistMap.get(cellKey) ?? 9999;
      if (nextLandmarks.has(cellKey) && rec.landmarkState === "idle") {
        this.startCatalogTierBuild(cellKey, cs, rec, "landmark", exag, cellDist);
      }
      if (nextBuildings.has(cellKey) && rec.buildingState === "idle") {
        this.startCatalogTierBuild(cellKey, cs, rec, "building", exag, cellDist);
      }
      if (nextHugeRocks.has(cellKey) && rec.hugeRockState === "idle") {
        this.startCatalogTierBuild(cellKey, cs, rec, "hugeRock", exag, cellDist);
      }
      if (nextWalls.has(cellKey) && rec.wallState === "idle") {
        this.startCatalogTierBuild(cellKey, cs, rec, "wall", exag, cellDist);
      }
      if (nextDetailRocks.has(cellKey) && rec.detailRockState === "idle") {
        this.startCatalogTierBuild(cellKey, cs, rec, "detailRock", exag, cellDist);
      }
    }

    // Evict cold cell primitives beyond LRU cap.
    if (this.catalogCells.size > CATALOG_MAX_CACHED_CELLS) {
      const entries = Array.from(this.catalogCells.entries())
        .filter(([ck, r]) => {
          if (allDesired.has(ck)) return false;
          return (
            r.landmarkState !== "loading" &&
            r.buildingState !== "loading" &&
            r.wallState !== "loading" &&
            r.hugeRockState !== "loading" &&
            r.detailRockState !== "loading"
          );
        })
        .sort((a, b) => a[1].lastUsed - b[1].lastUsed);
      let excess = this.catalogCells.size - CATALOG_MAX_CACHED_CELLS;
      for (const [ck, r] of entries) {
        if (excess <= 0) break;
        this.removeCellPrimitives(r);
        this.catalogCells.delete(ck);
        excess--;
      }
    }

    this.recountActiveCatalogModels();
    if (coverageToggled) {
      this.flushDirtyProceduralCells();
    }
  }

  private startCatalogTierBuild(
    cellKey: string,
    cs: number,
    rec: CatalogCellRecord,
    tier: CatalogTierName,
    exag: number,
    cellDist: number,
  ): void {
    const items =
      tier === "landmark"
        ? rec.landmarks
        : tier === "building"
          ? rec.buildings
          : tier === "wall"
            ? rec.walls
            : tier === "hugeRock"
              ? rec.hugeRocks
              : rec.detailRocks;
    const isRock = tier === "hugeRock" || tier === "detailRock";
    const tierRank =
      tier === "landmark"
        ? 0
        : tier === "building"
          ? 1
          : tier === "hugeRock"
            ? 2
            : tier === "detailRock"
              ? 3
              : 4;
    const fetchPriority = tierRank * 10000 + Math.round(cellDist);
    const setState = (st: CatalogTierState) => {
      if (tier === "landmark") rec.landmarkState = st;
      else if (tier === "building") rec.buildingState = st;
      else if (tier === "wall") rec.wallState = st;
      else if (tier === "hugeRock") rec.hugeRockState = st;
      else rec.detailRockState = st;
    };
    if (items.length === 0) {
      setState("ready");
      return;
    }
    setState("loading");
    const gen = this.catalogCellGen;
    const uniqueHashes = Array.from(new Set(items.map((x) => x.glbHash)));

    void Promise.all(
      uniqueHashes.map(async (h) => [h, await this.getDecodedCatalogMesh(h, fetchPriority)] as const),
    )
      .then((pairs) => {
        if (this.disposed || gen !== this.catalogCellGen || this.catalogCells.get(cellKey) !== rec) {
          return;
        }
        const meshByHash = new Map<string, DecodedGlbMesh>();
        for (const [h, m] of pairs) {
          if (m) meshByHash.set(h, m);
        }
        this.enqueueCellBuild(() => {
          if (this.disposed || gen !== this.catalogCellGen || this.catalogCells.get(cellKey) !== rec) {
            return;
          }
          const prim = this.buildBatchedCatalogPrimitive(cellKey, cs, items, meshByHash, exag, isRock);
          setState("ready");
          if (prim) {
            const isActive =
              this.mode === "roofed" &&
              (tier === "landmark"
                ? this.activeLandmarkCells.has(cellKey)
                : tier === "building"
                  ? this.activeBuildingCells.has(cellKey)
                  : tier === "wall"
                    ? this.activeWallCells.has(cellKey)
                    : tier === "hugeRock"
                      ? this.activeHugeRockCells.has(cellKey)
                      : this.activeDetailRockCells.has(cellKey));
            prim.show = isActive;
            this.scene.primitives.add(prim);
            if (tier === "landmark") rec.landmarkPrim = prim;
            else if (tier === "building") rec.buildingPrim = prim;
            else if (tier === "wall") rec.wallPrim = prim;
            else if (tier === "hugeRock") rec.hugeRockPrim = prim;
            else rec.detailRockPrim = prim;

            if (isActive && !isRock) {
              this.markProceduralCellDirtyForCatalogCell(cellKey, cs, true);
            }
          }
          this.recountActiveCatalogModels();
          this.onDirty();
        });
      })
      .catch(() => {
        setState("idle");
      });
  }

  private buildBatchedCatalogPrimitive(
    cellKey: string,
    cellSizeM: number,
    items: Array<{ p: BuildingPlacement; glbHash: string }>,
    meshByHash: Map<string, DecodedGlbMesh>,
    exag: number,
    isRock: boolean,
  ): Primitive | null {
    let totalVerts = 0;
    let totalIndices = 0;
    for (const item of items) {
      const m = meshByHash.get(item.glbHash);
      if (!m) continue;
      totalVerts += m.positions.length / 3;
      totalIndices += m.indices.length;
    }
    if (totalVerts === 0 || totalIndices === 0) return null;

    const [cxStr, cyStr] = cellKey.split("_");
    const ox = Number(cxStr) * cellSizeM;
    const oy = Number(cyStr) * cellSizeM;

    const C = this.Cesium;
    const positions = new Float64Array(totalVerts * 3);
    const normals = new Float32Array(totalVerts * 3);
    const colors = new Uint8Array(totalVerts * 4);
    const indices = totalVerts > 65535 ? new Uint32Array(totalIndices) : new Uint16Array(totalIndices);

    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;

    let vCursor = 0;
    let iCursor = 0;
    const quat = new C.Quaternion();
    const rotMat = new C.Matrix3();

    for (const { p, glbHash } of items) {
      const mesh = meshByHash.get(glbHash);
      if (!mesh) continue;

      const [qx, qy, qz, qw] = p.rotationXYZW;
      quat.x = qx;
      quat.y = qy;
      quat.z = qz;
      quat.w = qw;
      C.Matrix3.fromQuaternion(quat, rotMat);
      const m00 = rotMat[0], m10 = rotMat[1], m20 = rotMat[2];
      const m01 = rotMat[3], m11 = rotMat[4], m21 = rotMat[5];
      const m02 = rotMat[6], m12 = rotMat[7], m22 = rotMat[8];

      const [sx, sy, sz] = p.scale;
      const rawG = this.terrain.sampleRawHeight(p.positionASL[0], p.positionASL[1]);
      const renG = this.terrain.sampleRenderedHeight(p.positionASL[0], p.positionASL[1]);
      const zOff = exag === 1 ? 0 : renG - rawG;
      const tx = p.positionASL[0] - ox;
      const ty = p.positionASL[1] - oy;
      const tz = p.positionASL[2] + zOff;

      const invSx = Math.abs(sx) > 1e-5 ? 1 / sx : 1;
      const invSy = Math.abs(sy) > 1e-5 ? 1 / sy : 1;
      const invSz = Math.abs(sz) > 1e-5 ? 1 / sz : 1;
      const flipWinding = sx * sy * sz < 0;

      const srcPos = mesh.positions;
      const srcNorm = mesh.normals;
      const srcCol = mesh.colors;
      const vCount = srcPos.length / 3;
      const baseVertex = vCursor;

      for (let v = 0; v < vCount; v++) {
        // glTF Y-up (gx, gy, gz) -> ENU Z-up (lx, lz, ly) = (gx, -gz, gy)
        const lx = srcPos[v * 3] * sx;
        const ly = -srcPos[v * 3 + 2] * sy;
        const lz = srcPos[v * 3 + 1] * sz;

        const px = m00 * lx + m01 * ly + m02 * lz + tx;
        const py = m10 * lx + m11 * ly + m12 * lz + ty;
        const pz = m20 * lx + m21 * ly + m22 * lz + tz;

        positions[vCursor * 3] = px;
        positions[vCursor * 3 + 1] = py;
        positions[vCursor * 3 + 2] = pz;
        if (px < minX) minX = px;
        if (py < minY) minY = py;
        if (pz < minZ) minZ = pz;
        if (px > maxX) maxX = px;
        if (py > maxY) maxY = py;
        if (pz > maxZ) maxZ = pz;

        const nlx = srcNorm[v * 3] * invSx;
        const nly = -srcNorm[v * 3 + 2] * invSy;
        const nlz = srcNorm[v * 3 + 1] * invSz;
        let nx = m00 * nlx + m01 * nly + m02 * nlz;
        let ny = m10 * nlx + m11 * nly + m12 * nlz;
        let nz = m20 * nlx + m21 * nly + m22 * nlz;
        if (flipWinding) {
          nx = -nx;
          ny = -ny;
          nz = -nz;
        }
        const nLen = Math.hypot(nx, ny, nz) || 1;
        normals[vCursor * 3] = nx / nLen;
        normals[vCursor * 3 + 1] = ny / nLen;
        normals[vCursor * 3 + 2] = nz / nLen;

        const sr = srcCol[v * 4];
        const sg = srcCol[v * 4 + 1];
        const sb = srcCol[v * 4 + 2];
        if (isRock) {
          // Weathered medium-dark gray stone under 1.65x directional sun.
          const lum = sr * 0.30 + sg * 0.59 + sb * 0.11;
          const gray = Math.max(46, Math.min(84, lum * 0.46));
          colors[vCursor * 4] = Math.round(gray * 0.90 + sr * 0.05);
          colors[vCursor * 4 + 1] = Math.round(gray * 0.90 + sg * 0.05);
          colors[vCursor * 4 + 2] = Math.round(gray * 0.91 + sb * 0.05);
        } else {
          // Preserve catalog architectural tints with gentle 0.86 tone balance for 1.65x sun.
          colors[vCursor * 4] = Math.round(sr * 0.86);
          colors[vCursor * 4 + 1] = Math.round(sg * 0.86);
          colors[vCursor * 4 + 2] = Math.round(sb * 0.86);
        }
        colors[vCursor * 4 + 3] = 255;
        vCursor++;
      }

      const srcIdx = mesh.indices;
      if (flipWinding) {
        for (let k = 0; k < srcIdx.length; k += 3) {
          indices[iCursor++] = baseVertex + srcIdx[k];
          indices[iCursor++] = baseVertex + srcIdx[k + 2];
          indices[iCursor++] = baseVertex + srcIdx[k + 1];
        }
      } else {
        for (let k = 0; k < srcIdx.length; k++) {
          indices[iCursor++] = baseVertex + srcIdx[k];
        }
      }
    }

    if (iCursor === 0 || !Number.isFinite(minX)) return null;

    const attrs = new C.GeometryAttributes();
    attrs.position = new C.GeometryAttribute({
      componentDatatype: C.ComponentDatatype.DOUBLE,
      componentsPerAttribute: 3,
      values: positions,
    });
    attrs.normal = new C.GeometryAttribute({
      componentDatatype: C.ComponentDatatype.FLOAT,
      componentsPerAttribute: 3,
      values: normals,
    });
    attrs.color = new C.GeometryAttribute({
      componentDatatype: C.ComponentDatatype.UNSIGNED_BYTE,
      componentsPerAttribute: 4,
      normalize: true,
      values: colors,
    });

    const geometry = new C.Geometry({
      attributes: attrs,
      indices,
      primitiveType: C.PrimitiveType.TRIANGLES,
      boundingSphere: C.BoundingSphere.fromCornerPoints(
        new C.Cartesian3(minX, minY, minZ),
        new C.Cartesian3(maxX, maxY, maxZ),
      ),
    });

    return new C.Primitive({
      geometryInstances: new C.GeometryInstance({
        geometry,
        modelMatrix: this.frame.patchModelMatrix(ox, oy, 0),
      }),
      appearance: createSurfaceAppearance(C, this.scene, isRock ? "rock" : "building", this.texturesEnabled),
      asynchronous: false,
      allowPicking: false,
      releaseGeometryInstances: true,
    });
  }

  private recountActiveCatalogModels(): void {
    let count = 0;
    for (const rec of this.catalogCells.values()) {
      if (rec.landmarkPrim?.show) count += rec.landmarks.length;
      if (rec.buildingPrim?.show) count += rec.buildings.length;
      if (rec.wallPrim?.show) count += rec.walls.length;
    }
    this.activeCatalogCount = count;
  }

  private flushDirtyProceduralCells(): void {
    if (this.coverageSyncTimerId !== null) {
      clearTimeout(this.coverageSyncTimerId);
      this.coverageSyncTimerId = null;
    }
    if (this.disposed || this.mode !== "roofed" || this.dirtyProceduralCells.size === 0) {
      this.dirtyProceduralCells.clear();
      return;
    }
    this.rebuildCoverageBuckets();
    const keys = Array.from(this.dirtyProceduralCells);
    this.dirtyProceduralCells.clear();
    for (const k of keys) {
      this.rebuildSingleCell(k);
    }
    this.onDirty();
  }

  private markProceduralCellDirtyForCatalogCell(cellKey: string, cellSizeM: number, schedule = true): void {
    this.coverageBucketsDirty = true;
    const [cxStr, cyStr] = cellKey.split("_");
    const minPx = Number(cxStr) * cellSizeM - 16;
    const maxPx = (Number(cxStr) + 1) * cellSizeM + 16;
    const minPy = Number(cyStr) * cellSizeM - 16;
    const maxPy = (Number(cyStr) + 1) * cellSizeM + 16;
    const minX = Math.floor(minPx / PROCEDURAL_CELL_M);
    const maxX = Math.floor(maxPx / PROCEDURAL_CELL_M);
    const minY = Math.floor(minPy / PROCEDURAL_CELL_M);
    const maxY = Math.floor(maxPy / PROCEDURAL_CELL_M);
    for (let cx = minX; cx <= maxX; cx++) {
      for (let cy = minY; cy <= maxY; cy++) {
        this.dirtyProceduralCells.add(`${cx}_${cy}`);
      }
    }
    if (!schedule || this.coverageSyncTimerId !== null) return;
    this.coverageSyncTimerId = setTimeout(() => {
      this.coverageSyncTimerId = null;
      this.flushDirtyProceduralCells();
    }, 180);
  }

  private rebuildCoverageBuckets(): void {
    this.coverageBuckets.clear();
    this.coverageBucketsDirty = false;
    const BUCKET_M = 64;
    const addCoveredList = (items: readonly BuildingPlacement[]) => {
      for (const p of items) {
        const cat = this.catalogModels.get(normalizeCatalogKey(p.key));
        const span = cat?.sizeM ? Math.max(cat.sizeM[0], cat.sizeM[2]) : 6;
        const r = p.footprintCenter
          ? Math.max(3.5, Math.min(5.5, span * 0.25))
          : Math.max(3.2, Math.min(4.8, span * 0.22));
        const px = p.footprintCenter ? p.footprintCenter[0] : p.positionASL[0];
        const py = p.footprintCenter ? p.footprintCenter[1] : p.positionASL[1];
        const minBx = Math.floor((px - r) / BUCKET_M);
        const maxBx = Math.floor((px + r) / BUCKET_M);
        const minBy = Math.floor((py - r) / BUCKET_M);
        const maxBy = Math.floor((py + r) / BUCKET_M);
        for (let bx = minBx; bx <= maxBx; bx++) {
          for (let by = minBy; by <= maxBy; by++) {
            const bk = `${bx}_${by}`;
            let arr = this.coverageBuckets.get(bk);
            if (!arr) {
              arr = [];
              this.coverageBuckets.set(bk, arr);
            }
            arr.push({ x: px, y: py, r });
          }
        }
      }
    };
    // Suppress procedural footprints ONLY for catalog tiers whose primitive is actually visible.
    for (const rec of this.catalogCells.values()) {
      if (rec.landmarkPrim?.show) addCoveredList(rec.coveredLandmarks);
      if (rec.buildingPrim?.show) addCoveredList(rec.coveredBuildings);
      if (rec.wallPrim?.show) addCoveredList(rec.coveredWalls);
    }
  }

  private fetchPlacementCell(cellKey: string): void {
    if (this.loadingCells.has(cellKey) || this.loadedCells.has(cellKey) || !this.tileBaseUrl) return;
    this.loadingCells.add(cellKey);
    this.cellFetchQueue.push(cellKey);
    this.pumpCellFetchQueue();
  }

  private pumpCellFetchQueue(): void {
    if (this.disposed || !this.tileBaseUrl) return;
    while (this.cellFetchInflight < MAX_CONCURRENT_CELL_FETCHES && this.cellFetchQueue.length > 0) {
      const cellKey = this.cellFetchQueue.shift()!;
      this.cellFetchInflight++;
      const url = `${this.tileBaseUrl}/buildings/${cellKey}.json.gz`;
      void fetch(url, { cache: "force-cache" })
        .then(async (res) => {
          if (!res.ok || this.disposed) return;
          const bytes = new Uint8Array(await res.arrayBuffer());
          const text = await inflateGzipText(bytes);
          if (this.disposed) return;
          const list = JSON.parse(text) as BuildingPlacement[];
          if (Array.isArray(list)) {
            this.loadedCells.set(cellKey, list);
            if (this.mode === "roofed") {
              this.updateCamera(
                this.lastCameraTarget[0],
                this.lastCameraTarget[1],
                true,
                this.lastCameraEye[0],
                this.lastCameraEye[1],
                this.lastCameraFwd[0],
                this.lastCameraFwd[1],
                this.lastCameraDist,
              );
              this.onDirty();
            }
          }
        })
        .catch(() => {
          // Ignore missing/unreadable cell gracefully.
        })
        .finally(() => {
          this.cellFetchInflight = Math.max(0, this.cellFetchInflight - 1);
          this.loadingCells.delete(cellKey);
          this.pumpCellFetchQueue();
        });
    }
  }

  private isCoveredByCatalog(cx: number, cy: number): boolean {
    if (!this.hasCatalog() || this.activeCatalogCount === 0) return false;
    if (this.coverageBucketsDirty) this.rebuildCoverageBuckets();
    const bk = `${Math.floor(cx / 64)}_${Math.floor(cy / 64)}`;
    const list = this.coverageBuckets.get(bk);
    if (!list) return false;
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      const dx = item.x - cx;
      const dy = item.y - cy;
      if (dx * dx + dy * dy < item.r * item.r) return true;
    }
    return false;
  }

  private clearPrimitives(): void {
    this.rebuildGen++;
    if (this.rebuildRafId !== null) {
      cancelAnimationFrame(this.rebuildRafId);
      this.rebuildRafId = null;
    }
    for (const p of this.cellPrimitives.values()) {
      this.scene.primitives.remove(p);
    }
    this.cellPrimitives.clear();
  }

  private rebuildPrimitives(): void {
    this.clearPrimitives();
    if (this.disposed || this.mode === "none" || this.featuresByCell.size === 0) {
      this.onDirty();
      return;
    }
    // Sort 1024m cells closest to the camera first and time-slice across animation frames
    // so large 20-30 km maps with 14k+ buildings never stall the main thread.
    const [tx, ty] = this.lastCameraTarget;
    const keys = Array.from(this.featuresByCell.keys());
    keys.sort((a, b) => {
      const [ax, ay] = a.split("_").map(Number);
      const [bx, by] = b.split("_").map(Number);
      const da = Math.hypot((ax + 0.5) * PROCEDURAL_CELL_M - tx, (ay + 0.5) * PROCEDURAL_CELL_M - ty);
      const db = Math.hypot((bx + 0.5) * PROCEDURAL_CELL_M - tx, (by + 0.5) * PROCEDURAL_CELL_M - ty);
      return da - db;
    });

    const gen = this.rebuildGen;
    let cursor = 0;
    const step = () => {
      this.rebuildRafId = null;
      if (this.disposed || gen !== this.rebuildGen) return;
      const start = performance.now();
      let built = 0;
      while (cursor < keys.length && (built === 0 || performance.now() - start < 6)) {
        this.rebuildSingleCell(keys[cursor++]);
        built++;
      }
      this.onDirty();
      if (cursor < keys.length && !this.disposed && gen === this.rebuildGen) {
        this.rebuildRafId = requestAnimationFrame(step);
      }
    };
    step();
  }

  private rebuildSingleCell(cellKey: string): void {
    const existing = this.cellPrimitives.get(cellKey);
    if (existing) {
      this.scene.primitives.remove(existing);
      this.cellPrimitives.delete(cellKey);
    }
    if (this.disposed || this.mode === "none") return;
    const entries = this.featuresByCell.get(cellKey);
    if (!entries || entries.length === 0) return;

    const [cxStr, cyStr] = cellKey.split("_");
    const ox = Number(cxStr) * PROCEDURAL_CELL_M;
    const oy = Number(cyStr) * PROCEDURAL_CELL_M;
    const mb = new MeshBuilder();
    const roofed = this.mode === "roofed";
    const exag = this.terrain.getExaggeration();

    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;

    for (const { feat, idx, cx, cy } of entries) {
      const ring = feat.ring;
      let minG = Infinity;
      let maxG = -Infinity;
      for (const [px, py] of ring) {
        const gz = this.terrain.sampleRenderedHeight(px, py);
        if (gz < minG) minG = gz;
        if (gz > maxG) maxG = gz;
      }

      if (maxG < -1) continue;
      if (
        this.terrainHideZones.length > 0 &&
        isPointHiddenByZones(cx, cy, TERRAIN_HIDE_BUILDING, this.terrainHideZones)
      ) {
        continue;
      }
      if (roofed && this.isCoveredByCatalog(cx, cy)) continue;

      const baseZ = minG - 3.5;
      // Waterfront pier caissons (e.g. pier_box_f) have 45m underwater bbox depth;
      // cap their procedural fallback extrusion height near waterline so they never become skyscrapers.
      const effHeight = maxG < 2.5 && feat.height > 25 ? 6.0 : feat.height;
      const topZ = maxG + effHeight * exag;
      if (cx - ox - 30 < minX) minX = cx - ox - 30;
      if (cy - oy - 30 < minY) minY = cy - oy - 30;
      if (baseZ < minZ) minZ = baseZ;
      if (cx - ox + 30 > maxX) maxX = cx - ox + 30;
      if (cy - oy + 30 > maxY) maxY = cy - oy + 30;
      if (topZ + 5 > maxZ) maxZ = topZ + 5;

      const wr = Math.min(1, feat.color[0] * 0.85 + 0.14);
      const wg = Math.min(1, feat.color[1] * 0.85 + 0.13);
      const wb = Math.min(1, feat.color[2] * 0.85 + 0.11);
      const wallCol: [number, number, number, number] = [wr, wg, wb, 1];
      const flatRoofCol: [number, number, number, number] = [
        Math.max(0.18, wr * 0.78),
        Math.max(0.18, wg * 0.76),
        Math.max(0.18, wb * 0.74),
        1,
      ];

      const box = roofed ? fitOrientedBox(ring) : null;
      const isSimpleRect = box !== null && box.fillRatio >= 0.78 && box.width >= 2.6 && feat.height >= 2.8;

      if (roofed && isSimpleRect && box) {
        const isHangar = box.length >= 16 && box.width >= 9 && feat.height >= 4.2;
        const isTowerOrTall = feat.height > 9.5 || (box.length / Math.max(0.1, box.width) < 1.25 && feat.height > 6.5);

        if (isHangar) {
          this.emitPitchedBuilding(mb, ox, oy, box, baseZ, maxG, topZ, wallCol, [0.46, 0.50, 0.53, 1], 0.24);
          feat.approxTag = "hangar";
          continue;
        }
        if (isTowerOrTall) {
          this.emitParapetBuilding(mb, ox, oy, box, baseZ, topZ, wallCol, [0.48, 0.48, 0.46, 1]);
          feat.approxTag = "parapet";
          continue;
        }
        const hash = Math.abs(Math.sin(idx * 12.9898) * 43758.5453) % 1;
        const roofCol: [number, number, number, number] =
          hash < 0.62
            ? [0.64 + hash * 0.14, 0.34 + hash * 0.08, 0.24 + hash * 0.05, 1]
            : hash < 0.85
              ? [0.48, 0.45, 0.42, 1]
              : [0.58, 0.48, 0.36, 1];
        this.emitPitchedBuilding(mb, ox, oy, box, baseZ, maxG, topZ, wallCol, roofCol, 0.28);
        feat.approxTag = "gable";
        continue;
      }

      this.emitPolygonExtrusion(mb, ox, oy, ring, baseZ, topZ, wallCol, flatRoofCol);
      feat.approxTag = "extrusion";
    }

    if (mb.indices.length === 0) return;

    const C = this.Cesium;
    const positions = new Float64Array(mb.positions);
    const normals = new Float32Array(mb.normals);
    const colors = new Uint8Array(mb.colors.length);
    for (let i = 0; i < mb.colors.length; i++) {
      colors[i] = Math.max(0, Math.min(255, Math.round(mb.colors[i] * 255)));
    }
    const indices =
      positions.length / 3 > 65535
        ? new Uint32Array(mb.indices)
        : new Uint16Array(mb.indices);

    const attrs = new C.GeometryAttributes();
    attrs.position = new C.GeometryAttribute({
      componentDatatype: C.ComponentDatatype.DOUBLE,
      componentsPerAttribute: 3,
      values: positions,
    });
    attrs.normal = new C.GeometryAttribute({
      componentDatatype: C.ComponentDatatype.FLOAT,
      componentsPerAttribute: 3,
      values: normals,
    });
    attrs.color = new C.GeometryAttribute({
      componentDatatype: C.ComponentDatatype.UNSIGNED_BYTE,
      componentsPerAttribute: 4,
      normalize: true,
      values: colors,
    });

    const geometry = new C.Geometry({
      attributes: attrs,
      indices,
      primitiveType: C.PrimitiveType.TRIANGLES,
      boundingSphere: C.BoundingSphere.fromCornerPoints(
        new C.Cartesian3(minX, minY, minZ),
        new C.Cartesian3(maxX, maxY, maxZ),
      ),
    });

    const primitive = new C.Primitive({
      geometryInstances: new C.GeometryInstance({
        geometry,
        modelMatrix: this.frame.patchModelMatrix(ox, oy, 0),
      }),
      appearance: createSurfaceAppearance(C, this.scene, "building", this.texturesEnabled),
      asynchronous: false,
      allowPicking: false,
      releaseGeometryInstances: true,
    });

    this.scene.primitives.add(primitive);
    this.cellPrimitives.set(cellKey, primitive);
  }

  private emitPolygonExtrusion(
    mb: MeshBuilder,
    ox: number,
    oy: number,
    ring: Array<[number, number]>,
    baseZ: number,
    topZ: number,
    wallCol: [number, number, number, number],
    roofCol: [number, number, number, number],
  ): void {
    const n = ring.length;
    for (let i = 0; i < n; i++) {
      const a = ring[i];
      const b = ring[(i + 1) % n];
      mb.addQuad(
        [a[0] - ox, a[1] - oy, baseZ],
        [b[0] - ox, b[1] - oy, baseZ],
        [b[0] - ox, b[1] - oy, topZ],
        [a[0] - ox, a[1] - oy, topZ],
        wallCol,
      );
    }
    const tris = triangulatePolygon2D(ring);
    for (let i = 0; i < tris.length; i += 3) {
      const a = ring[tris[i]];
      const b = ring[tris[i + 1]];
      const c = ring[tris[i + 2]];
      mb.addTri(
        [a[0] - ox, a[1] - oy, topZ],
        [b[0] - ox, b[1] - oy, topZ],
        [c[0] - ox, c[1] - oy, topZ],
        roofCol,
      );
    }
  }

  private emitPitchedBuilding(
    mb: MeshBuilder,
    ox: number,
    oy: number,
    box: OrientedBox,
    baseZ: number,
    groundZ: number,
    topZ: number,
    wallCol: [number, number, number, number],
    roofCol: [number, number, number, number],
    roofFrac: number,
  ): void {
    const hl = box.length * 0.5;
    const hw = box.width * 0.5;
    const buildingH = Math.max(1.5, topZ - groundZ);
    const eaveZ = Math.max(groundZ + 1.2, topZ - Math.min(3.2, buildingH * roofFrac));

    const corner = (su: number, sv: number, z: number): [number, number, number] => [
      box.cx + su * hl * box.ux + sv * hw * box.vx - ox,
      box.cy + su * hl * box.uy + sv * hw * box.vy - oy,
      z,
    ];

    const c00b = corner(-1, -1, baseZ);
    const c10b = corner(1, -1, baseZ);
    const c11b = corner(1, 1, baseZ);
    const c01b = corner(-1, 1, baseZ);

    const c00e = corner(-1, -1, eaveZ);
    const c10e = corner(1, -1, eaveZ);
    const c11e = corner(1, 1, eaveZ);
    const c01e = corner(-1, 1, eaveZ);

    // Ridge runs along major axis (u from -1 to +1 at v = 0).
    const r0 = corner(-1, 0, topZ);
    const r1 = corner(1, 0, topZ);

    // 4 walls up to eaveZ (CCW outward)
    mb.addQuad(c00b, c10b, c10e, c00e, wallCol);
    mb.addQuad(c10b, c11b, c11e, c10e, wallCol);
    mb.addQuad(c11b, c01b, c01e, c11e, wallCol);
    mb.addQuad(c01b, c00b, c00e, c01e, wallCol);

    // 2 gable end triangles
    mb.addTri(c10e, c11e, r1, wallCol);
    mb.addTri(c01e, c00e, r0, wallCol);

    // 2 pitched roof slopes with slight 0.25m eave overhang
    const ov = 0.25;
    const rCorner = (su: number, sv: number, z: number): [number, number, number] => [
      box.cx + su * (hl + ov) * box.ux + sv * (hw + ov) * box.vx - ox,
      box.cy + su * (hl + ov) * box.uy + sv * (hw + ov) * box.vy - oy,
      z,
    ];
    const rc00 = rCorner(-1, -1, eaveZ - 0.1);
    const rc10 = rCorner(1, -1, eaveZ - 0.1);
    const rc11 = rCorner(1, 1, eaveZ - 0.1);
    const rc01 = rCorner(-1, 1, eaveZ - 0.1);
    const rr0 = rCorner(-1, 0, topZ + 0.05);
    const rr1 = rCorner(1, 0, topZ + 0.05);

    mb.addQuad(rc00, rc10, rr1, rr0, roofCol);
    mb.addQuad(rc11, rc01, rr0, rr1, roofCol);
  }

  private emitParapetBuilding(
    mb: MeshBuilder,
    ox: number,
    oy: number,
    box: OrientedBox,
    baseZ: number,
    topZ: number,
    wallCol: [number, number, number, number],
    roofCol: [number, number, number, number],
  ): void {
    const hl = box.length * 0.5;
    const hw = box.width * 0.5;
    const parapetInset = Math.min(0.45, Math.min(hl, hw) * 0.18);
    const deckZ = topZ - 0.6;

    const pt = (u: number, v: number, z: number): [number, number, number] => [
      box.cx + u * box.ux + v * box.vx - ox,
      box.cy + u * box.uy + v * box.vy - oy,
      z,
    ];

    const o0 = pt(-hl, -hw, baseZ);
    const o1 = pt(hl, -hw, baseZ);
    const o2 = pt(hl, hw, baseZ);
    const o3 = pt(-hl, hw, baseZ);

    const t0 = pt(-hl, -hw, topZ);
    const t1 = pt(hl, -hw, topZ);
    const t2 = pt(hl, hw, topZ);
    const t3 = pt(-hl, hw, topZ);

    // Outer walls
    mb.addQuad(o0, o1, t1, t0, wallCol);
    mb.addQuad(o1, o2, t2, t1, wallCol);
    mb.addQuad(o2, o3, t3, t2, wallCol);
    mb.addQuad(o3, o0, t0, t3, wallCol);

    // Parapet cap + recessed roof deck
    const ihl = Math.max(0.2, hl - parapetInset);
    const ihw = Math.max(0.2, hw - parapetInset);
    const i0 = pt(-ihl, -ihw, topZ);
    const i1 = pt(ihl, -ihw, topZ);
    const i2 = pt(ihl, ihw, topZ);
    const i3 = pt(-ihl, ihw, topZ);

    const d0 = pt(-ihl, -ihw, deckZ);
    const d1 = pt(ihl, -ihw, deckZ);
    const d2 = pt(ihl, ihw, deckZ);
    const d3 = pt(-ihl, ihw, deckZ);

    const capCol: [number, number, number, number] = [
      wallCol[0] * 0.85,
      wallCol[1] * 0.85,
      wallCol[2] * 0.85,
      1,
    ];
    mb.addQuad(t0, t1, i1, i0, capCol);
    mb.addQuad(t1, t2, i2, i1, capCol);
    mb.addQuad(t2, t3, i3, i2, capCol);
    mb.addQuad(t3, t0, i0, i3, capCol);

    // Inner parapet walls
    mb.addQuad(i0, i1, d1, d0, capCol);
    mb.addQuad(i1, i2, d2, d1, capCol);
    mb.addQuad(i2, i3, d3, d2, capCol);
    mb.addQuad(i3, i0, d0, d3, capCol);

    // Roof deck
    mb.addQuad(d0, d1, d2, d3, roofCol);
  }

  dispose(): void {
    this.disposed = true;
    this.dirtyProceduralCells.clear();
    if (this.coverageSyncTimerId !== null) {
      clearTimeout(this.coverageSyncTimerId);
      this.coverageSyncTimerId = null;
    }
    this.clearPrimitives();
    this.clearCatalogCells();
    this.glbFetchQueue = [];
    this.cellFetchQueue = [];
    this.decodedCatalogMeshes.clear();
    this.clearMissionProxyPrimitive();
    if (this.trenchPrimitive) {
      this.scene.primitives.remove(this.trenchPrimitive);
      this.trenchPrimitive = null;
    }
    this.trenchMeshCache.clear();
    this.trenchMeshResolved.clear();
    for (const rec of this.missionCatalogModels.values()) {
      if (rec.model) {
        this.scene.primitives.remove(rec.model);
        rec.model = null;
      }
    }
    this.missionCatalogModels.clear();
    for (const u of this.createdObjectUrls) {
      try {
        URL.revokeObjectURL(u);
      } catch {
        // Ignore revoke errors.
      }
    }
    this.createdObjectUrls = [];
    this.glbBlobUrls.clear();
  }
}
