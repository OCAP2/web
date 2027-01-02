import type { CesiumModule } from "./cesiumLoader";
import type { Primitive, Scene } from "cesium";
import type { TerrainHideZoneDef, WorldConfig } from "../../data/types";
import { isPointHiddenByZones, TERRAIN_HIDE_VEGETATION } from "../../data/missionStructures";
import type { LocalWorldFrame } from "./coordinates";
import type { CesiumTerrainManager } from "./terrain";
import { createSurfaceAppearance } from "./surfaceAppearance";

interface VegetationIndex {
  schemaVersion: number;
  worldId: string;
  worldSize: number;
  cellSizeM: number;
  treeCount: number;
  bushCount: number;
  totalInstances: number;
  cells: string[];
}

/** Compact WRP vegetation tuple: [x, y, radiusM, heightM, kind] (0=conifer, 1=broadleaf, 2=palm, 3=bush). */
type RawVegTuple = [number, number, number, number, number];

interface VegCellRecord {
  treePrimitive: Primitive | null;
  bushPrimitive: Primitive | null;
  exagBuilt: number;
  treeCount: number;
  bushCount: number;
  lastUsed: number;
}

const TREE_CAM_DIST_MAX_M = 1150;
const TREE_CAM_DIST_EXIT_M = 1320;
const TREE_CELL_RADIUS_M = 720;
const TREE_MAX_PER_CELL = 550;

const BUSH_CAM_DIST_MAX_M = 520;
const BUSH_CAM_DIST_EXIT_M = 600;
const BUSH_CELL_RADIUS_M = 360;
const BUSH_MAX_PER_CELL = 350;

const VEG_CELL_EXIT_MUL = 1.15;
const VEG_MAX_CACHED_CELLS = 24;
const VEG_BUILD_BUDGET_MS = 4.5;
const VEG_MAX_CONCURRENT_FETCHES = 3;

async function inflateGzipText(bytes: Uint8Array): Promise<string> {
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b && typeof DecompressionStream !== "undefined") {
    const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"));
    const buf = await new Response(stream).arrayBuffer();
    return new TextDecoder().decode(buf);
  }
  return new TextDecoder().decode(bytes);
}

/** Deterministic 0..1 hash from world coordinates so canopy variation is stable across frames. */
function posHash(x: number, y: number): number {
  const s = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
  return s - Math.floor(s);
}

class VegMeshBuilder {
  positions: number[] = [];
  normals: number[] = [];
  colors: number[] = [];
  indices: number[] = [];
  minX = Infinity;
  minY = Infinity;
  minZ = Infinity;
  maxX = -Infinity;
  maxY = -Infinity;
  maxZ = -Infinity;

  addTri(
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number],
    rgb: [number, number, number],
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
    if (len < 1e-6) return;
    const ux = nx / len;
    const uy = ny / len;
    const uz = nz / len;

    const base = this.positions.length / 3;
    for (const p of [a, b, c]) {
      this.positions.push(p[0], p[1], p[2]);
      this.normals.push(ux, uy, uz);
      this.colors.push(rgb[0], rgb[1], rgb[2], 255);
      if (p[0] < this.minX) this.minX = p[0];
      if (p[1] < this.minY) this.minY = p[1];
      if (p[2] < this.minZ) this.minZ = p[2];
      if (p[0] > this.maxX) this.maxX = p[0];
      if (p[1] > this.maxY) this.maxY = p[1];
      if (p[2] > this.maxZ) this.maxZ = p[2];
    }
    this.indices.push(base, base + 1, base + 2);
  }

  addQuad(
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number],
    d: [number, number, number],
    rgb: [number, number, number],
  ): void {
    this.addTri(a, b, c, rgb);
    this.addTri(a, c, d, rgb);
  }

  /** Append a single vertex with explicit (auto-normalized) normal and RGB color, returning its index. */
  pushVertex(
    x: number,
    y: number,
    z: number,
    nx: number,
    ny: number,
    nz: number,
    rgb: [number, number, number],
  ): number {
    const idx = this.positions.length / 3;
    const nLen = Math.hypot(nx, ny, nz);
    const ux = nLen > 1e-6 ? nx / nLen : 0;
    const uy = nLen > 1e-6 ? ny / nLen : 0;
    const uz = nLen > 1e-6 ? nz / nLen : 1;
    this.positions.push(x, y, z);
    this.normals.push(ux, uy, uz);
    this.colors.push(rgb[0], rgb[1], rgb[2], 255);
    if (x < this.minX) this.minX = x;
    if (y < this.minY) this.minY = y;
    if (z < this.minZ) this.minZ = z;
    if (x > this.maxX) this.maxX = x;
    if (y > this.maxY) this.maxY = y;
    if (z > this.maxZ) this.maxZ = z;
    return idx;
  }

  /**
   * Add a smooth-shaded, organically perturbed foliage crown puff using indexed
   * shared vertices (far fewer vertices than flat-shaded prisms, zero hard facets)
   * with vertical ambient-occlusion darkening at the bottom and sunlit crown tips.
   */
  addCrownPuff(
    cx: number,
    cy: number,
    cz: number,
    rx: number,
    ry: number,
    rz: number,
    sides: number,
    yaw: number,
    baseRgb: [number, number, number],
    seed: number,
  ): void {
    const colBottom = shadeColor(baseRgb, 0.56);
    const colLower = shadeColor(baseRgb, 0.78);
    const colUpper = shadeColor(baseRgb, 1.05);
    const colTop: [number, number, number] = [
      Math.min(220, Math.round(baseRgb[0] * 1.2)),
      Math.min(220, Math.round(baseRgb[1] * 1.22)),
      Math.min(220, Math.round(baseRgb[2] * 1.08)),
    ];

    // Two latitude rings (-22 deg and +32 deg) plus bottom and top poles.
    const ringDefs: Array<{ zFrac: number; rFrac: number; col: [number, number, number] }> = [
      { zFrac: -0.38, rFrac: 0.92, col: colLower },
      { zFrac: 0.44, rFrac: 0.82, col: colUpper },
    ];

    const step = (Math.PI * 2) / sides;
    const rings: number[][] = [];
    for (let r = 0; r < ringDefs.length; r++) {
      const def = ringDefs[r];
      const ringIdx: number[] = [];
      for (let i = 0; i < sides; i++) {
        const ang = yaw + i * step + r * (step * 0.35);
        // Deterministic organic radial & vertical wobble so no two crowns look geometric.
        const wob = 1.0 + Math.sin(seed * 19.3 + i * 2.7 + r * 4.1) * 0.14;
        const zWob = Math.cos(seed * 13.7 + i * 3.1 + r * 2.3) * 0.1;
        const dx = Math.cos(ang) * rx * def.rFrac * wob;
        const dy = Math.sin(ang) * ry * def.rFrac * wob;
        const dz = rz * (def.zFrac + zWob);
        // Smooth outward-biased spherical normal (gentle upward bias softens underside).
        const nx = dx / Math.max(0.1, rx);
        const ny = dy / Math.max(0.1, ry);
        const nz = (dz / Math.max(0.1, rz)) * 0.85 + 0.15;
        const nLen = Math.hypot(nx, ny, nz) || 1;
        ringIdx.push(this.pushVertex(cx + dx, cy + dy, cz + dz, nx / nLen, ny / nLen, nz / nLen, def.col));
      }
      rings.push(ringIdx);
    }

    const botIdx = this.pushVertex(cx, cy, cz - rz * 0.86, 0, 0, -1, colBottom);
    const topIdx = this.pushVertex(cx, cy, cz + rz, 0, 0, 1, colTop);

    const r0 = rings[0];
    const r1 = rings[1];
    for (let i = 0; i < sides; i++) {
      const j = (i + 1) % sides;
      // Bottom fan (outward downward)
      this.indices.push(botIdx, r0[j], r0[i]);
      // Mid band quads
      this.indices.push(r0[i], r0[j], r1[j]);
      this.indices.push(r0[i], r1[j], r1[i]);
      // Top cap fan (outward upward)
      this.indices.push(r1[i], r1[j], topIdx);
    }
  }

  /**
   * Add a smooth-shaded notched evergreen bough tier (alternating outer/inner
   * branch tips with drooping skirts and shaded underside).
   */
  addPineTier(
    cx: number,
    cy: number,
    zBase: number,
    zTop: number,
    radius: number,
    lobes: number,
    yaw: number,
    baseRgb: [number, number, number],
    seed: number,
  ): void {
    const verts = lobes * 2;
    const step = (Math.PI * 2) / verts;
    const skirtCol = shadeColor(baseRgb, 0.72);
    const tipCol: [number, number, number] = [
      Math.min(220, Math.round(baseRgb[0] * 1.18)),
      Math.min(220, Math.round(baseRgb[1] * 1.2)),
      Math.min(220, Math.round(baseRgb[2] * 1.12)),
    ];
    const ring: number[] = [];
    for (let i = 0; i < verts; i++) {
      const ang = yaw + i * step;
      const isOuter = i % 2 === 0;
      const wob = 1.0 + Math.sin(seed * 17.1 + i * 2.3) * 0.08;
      const r = radius * (isOuter ? 1.08 : 0.78) * wob;
      const droop = isOuter ? -0.14 * (zTop - zBase) : 0.04 * (zTop - zBase);
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const nx = ca * 0.88;
      const ny = sa * 0.88;
      const nz = 0.47;
      ring.push(this.pushVertex(cx + ca * r, cy + sa * r, zBase + droop, nx, ny, nz, skirtCol));
    }
    const apexIdx = this.pushVertex(cx, cy, zTop, 0, 0, 1, tipCol);
    for (let i = 0; i < verts; i++) {
      const j = (i + 1) % verts;
      this.indices.push(ring[i], ring[j], apexIdx);
    }
  }

  /** Add a smooth-shaded tapered trunk segment using indexed shared vertices. */
  addSmoothTrunk(
    x0: number,
    y0: number,
    z0: number,
    x1: number,
    y1: number,
    z1: number,
    r0: number,
    r1: number,
    sides: number,
    yaw: number,
    rgb: [number, number, number],
  ): void {
    const step = (Math.PI * 2) / sides;
    const baseCol = shadeColor(rgb, 0.78);
    const botRing: number[] = [];
    const topRing: number[] = [];
    for (let i = 0; i < sides; i++) {
      const ang = yaw + i * step;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      botRing.push(this.pushVertex(x0 + ca * r0, y0 + sa * r0, z0, ca, sa, 0, baseCol));
      topRing.push(this.pushVertex(x1 + ca * r1, y1 + sa * r1, z1, ca, sa, 0, rgb));
    }
    for (let i = 0; i < sides; i++) {
      const j = (i + 1) % sides;
      this.indices.push(botRing[i], botRing[j], topRing[j]);
      this.indices.push(botRing[i], topRing[j], topRing[i]);
    }
  }
}

function shadeColor(base: [number, number, number], factor: number): [number, number, number] {
  return [
    Math.max(18, Math.min(220, Math.round(base[0] * factor))),
    Math.max(18, Math.min(220, Math.round(base[1] * factor))),
    Math.max(16, Math.min(220, Math.round(base[2] * factor))),
  ];
}

function emitTreeOrBush(
  mb: VegMeshBuilder,
  lx: number,
  ly: number,
  groundZ: number,
  radius: number,
  height: number,
  kind: number,
  hash: number,
): void {
  const yaw = hash * Math.PI * 2;
  const hash2 = (hash * 7.318) % 1;
  const tone = 0.85 + hash * 0.30; // organic foliage brightness variation
  // Tuned for Cesium's 1.65x directional sun so foliage stays natural forest olive/pine.
  const trunkCol: [number, number, number] = shadeColor([62, 46, 33], 0.88 + hash * 0.24);

  if (kind === 3) {
    // Bush / shrub: 2 overlapping smooth organic foliage mounds rooted below ground.
    const bushPalettes: Array<[number, number, number]> = [
      [48, 66, 34],
      [54, 72, 38],
      [44, 60, 32],
    ];
    const bushCol = shadeColor(bushPalettes[Math.floor(hash2 * bushPalettes.length)], tone);
    const cz = groundZ + height * 0.36;
    mb.addCrownPuff(lx, ly, cz, radius * 0.84, radius * 0.78, height * 0.62, 5, yaw, bushCol, hash);
    if (radius > 0.9) {
      const ox = Math.cos(yaw + 1.2) * radius * 0.34;
      const oy = Math.sin(yaw + 1.2) * radius * 0.34;
      mb.addCrownPuff(
        lx + ox,
        ly + oy,
        groundZ + height * 0.28,
        radius * 0.62,
        radius * 0.58,
        height * 0.48,
        5,
        yaw + 1.7,
        shadeColor(bushCol, 0.92),
        hash2,
      );
    }
    return;
  }

  const zBase = groundZ - 0.55;
  // Slight natural trunk lean (0..5% of height) so trees never look rigidly vertical.
  const leanDist = height * (0.015 + hash2 * 0.035);
  const leanX = Math.cos(yaw + 0.7) * leanDist;
  const leanY = Math.sin(yaw + 0.7) * leanDist;

  if (kind === 0) {
    // Conifer / pine / spruce: slender trunk + 3 stacked drooping notched evergreen bough tiers.
    const pinePalettes: Array<[number, number, number]> = [
      [34, 54, 32],
      [38, 60, 35],
      [30, 48, 30],
    ];
    const pineBase = shadeColor(pinePalettes[Math.floor(hash2 * pinePalettes.length)], tone);
    const trunkR = Math.max(0.16, Math.min(0.42, radius * 0.13));
    const trunkTop = groundZ + height * 0.46;
    mb.addSmoothTrunk(lx, ly, zBase, lx + leanX * 0.4, ly + leanY * 0.4, trunkTop, trunkR, trunkR * 0.55, 4, yaw, trunkCol);

    mb.addPineTier(
      lx + leanX * 0.3,
      ly + leanY * 0.3,
      groundZ + height * 0.18,
      groundZ + height * 0.60,
      radius * 0.98,
      4,
      yaw,
      shadeColor(pineBase, 0.88),
      hash,
    );
    mb.addPineTier(
      lx + leanX * 0.6,
      ly + leanY * 0.6,
      groundZ + height * 0.42,
      groundZ + height * 0.82,
      radius * 0.74,
      4,
      yaw + 0.42,
      pineBase,
      hash2,
    );
    mb.addPineTier(
      lx + leanX,
      ly + leanY,
      groundZ + height * 0.64,
      groundZ + height * 1.03,
      radius * 0.46,
      4,
      yaw + 0.88,
      shadeColor(pineBase, 1.12),
      hash + hash2,
    );
    return;
  }

  if (kind === 2) {
    // Palm / desert tree: curved 2-segment slender trunk + 6 arched palm fronds.
    const palmCol = shadeColor([54, 72, 36], tone);
    const trunkR = Math.max(0.16, Math.min(0.36, radius * 0.11));
    const midZ = groundZ + height * 0.45;
    const crownZ = groundZ + height * 0.85;
    const curveX = Math.cos(yaw) * height * 0.08;
    const curveY = Math.sin(yaw) * height * 0.08;
    mb.addSmoothTrunk(lx, ly, zBase, lx + curveX * 0.55, ly + curveY * 0.55, midZ, trunkR, trunkR * 0.82, 4, yaw, trunkCol);
    mb.addSmoothTrunk(
      lx + curveX * 0.55,
      ly + curveY * 0.55,
      midZ,
      lx + curveX,
      ly + curveY,
      crownZ,
      trunkR * 0.82,
      trunkR * 0.6,
      4,
      yaw,
      trunkCol,
    );
    const cx = lx + curveX;
    const cy = ly + curveY;
    const fronds = 6;
    const fStep = (Math.PI * 2) / fronds;
    const fLen = Math.max(1.9, radius * 1.2);
    const fHalfW = fLen * 0.22;
    const palmTip = shadeColor(palmCol, 1.18);
    for (let i = 0; i < fronds; i++) {
      const ang = yaw + i * fStep + (i % 2) * 0.12;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const px = -sa * fHalfW;
      const py = ca * fHalfW;
      const apex: [number, number, number] = [cx, cy, crownZ + height * 0.12];
      const midL: [number, number, number] = [cx + ca * fLen * 0.52 + px, cy + sa * fLen * 0.52 + py, crownZ + height * 0.14];
      const midR: [number, number, number] = [cx + ca * fLen * 0.52 - px, cy + sa * fLen * 0.52 - py, crownZ + height * 0.14];
      const tip: [number, number, number] = [cx + ca * fLen, cy + sa * fLen, crownZ - height * 0.10];
      mb.addTri(apex, midR, midL, palmCol);
      mb.addTri(midL, midR, tip, palmTip);
    }
    return;
  }

  // Broadleaf / deciduous / olive tree: natural palette variety + leaning trunk + 3 asymmetric smooth crown puffs.
  // Keep g > r * 1.08 on every palette entry so surfaceAppearance.ts always applies leaf texture (not bark).
  const broadleafPalettes: Array<[number, number, number]> = [
    [46, 66, 34], // deep oak green
    [54, 74, 38], // summer forest green
    [58, 76, 36], // warm olive-linden
    [42, 62, 34], // cool dark beech
    [64, 78, 36], // sunlit birch-olive
  ];
  const leafBase = shadeColor(broadleafPalettes[Math.floor(hash2 * broadleafPalettes.length)], tone);

  const trunkR = Math.max(0.18, Math.min(0.48, radius * 0.14));
  const trunkTop = groundZ + height * 0.52;
  mb.addSmoothTrunk(lx, ly, zBase, lx + leanX, ly + leanY, trunkTop, trunkR, trunkR * 0.62, 5, yaw, trunkCol);

  const cx = lx + leanX;
  const cy = ly + leanY;
  // 1. Primary central crown puff
  mb.addCrownPuff(
    cx,
    cy,
    groundZ + height * 0.64,
    radius * 0.80,
    radius * 0.74,
    height * 0.30,
    6,
    yaw,
    leafBase,
    hash,
  );
  // 2. Asymmetric lower-side bough cluster
  const s1Ang = yaw + 0.5;
  mb.addCrownPuff(
    cx + Math.cos(s1Ang) * radius * 0.36,
    cy + Math.sin(s1Ang) * radius * 0.36,
    groundZ + height * 0.56,
    radius * 0.60,
    radius * 0.56,
    height * 0.24,
    5,
    yaw + 1.3,
    shadeColor(leafBase, 0.91),
    hash2,
  );
  // 3. Asymmetric sunlit upper crown tuft on the opposite side
  const s2Ang = yaw + 2.9;
  mb.addCrownPuff(
    cx + Math.cos(s2Ang) * radius * 0.28,
    cy + Math.sin(s2Ang) * radius * 0.28,
    groundZ + height * 0.77,
    radius * 0.56,
    radius * 0.52,
    height * 0.23,
    5,
    yaw + 2.5,
    shadeColor(leafBase, 1.09),
    hash + hash2,
  );
}

/**
 * Batched low-poly 3D vegetation manager (trees + bushes) for CesiumJS.
 *
 * Streams compact 512m placement cells from `maps/<world>/vegetation/` and
 * merges trees and bushes into at most 2 static `Cesium.Primitive` draw calls
 * per cell, with strict camera-altitude and distance LOD cutoffs so high-altitude
 * strategic views stay clean and fast.
 */
export class CesiumVegetationManager {
  private readonly Cesium: CesiumModule;
  private readonly scene: Scene;
  private readonly frame: LocalWorldFrame;
  private readonly terrain: CesiumTerrainManager;
  private readonly onDirty: () => void;

  private tileBaseUrl = "";
  private index: VegetationIndex | null = null;
  private validCells = new Set<string>();
  private loadedCells = new Map<string, RawVegTuple[]>();
  private loadingCells = new Set<string>();
  private fetchQueue: string[] = [];
  private inflightFetches = 0;
  private cellRecords = new Map<string, VegCellRecord>();
  private activeTreeCells = new Set<string>();
  private activeBushCells = new Set<string>();
  private pendingCellBuilds = new Set<string>();
  private buildRafId: number | null = null;
  private enabled = true;
  private texturesEnabled = true;
  private useClock = 0;
  private lastTarget: [number, number] = [-99999, -99999];
  private lastEye: [number, number] = [-99999, -99999];
  private lastCamDist = 400;
  private treesTierOn = false;
  private bushesTierOn = false;
  private terrainHideZones: readonly TerrainHideZoneDef[] = [];
  private terrainHideZonesSig = "";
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

  hasData(): boolean {
    return this.index !== null && this.validCells.size > 0;
  }

  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    if (!enabled) {
      this.hideAllCells();
      this.onDirty();
    } else {
      this.updateCamera(
        this.lastTarget[0],
        this.lastTarget[1],
        this.lastEye[0],
        this.lastEye[1],
        this.lastCamDist,
        true,
      );
    }
  }

  setTexturesEnabled(enabled: boolean): void {
    if (this.texturesEnabled === enabled) return;
    this.texturesEnabled = enabled;
    const appearance = createSurfaceAppearance(this.Cesium, this.scene, "foliage", enabled);
    for (const rec of this.cellRecords.values()) {
      if (rec.treePrimitive) rec.treePrimitive.appearance = appearance;
      if (rec.bushPrimitive) rec.bushPrimitive.appearance = appearance;
    }
    this.onDirty();
  }

  async loadForWorld(world: WorldConfig): Promise<void> {
    const base = world.tileBaseUrl?.replace(/\/$/, "");
    if (!base) return;
    this.tileBaseUrl = base;
    try {
      const res = await fetch(`${base}/vegetation/index.json`, { cache: "no-cache" });
      if (!res.ok || this.disposed) return;
      const idx = (await res.json()) as VegetationIndex;
      if (idx?.schemaVersion === 1 && Array.isArray(idx.cells) && idx.cellSizeM > 0) {
        this.index = idx;
        this.validCells = new Set(idx.cells);
        if (this.enabled) {
          this.updateCamera(
            this.lastTarget[0],
            this.lastTarget[1],
            this.lastEye[0],
            this.lastEye[1],
            this.lastCamDist,
            true,
          );
        }
      }
    } catch {
      // Optional vegetation layer absent — stay cleanly empty.
    }
  }

  setTerrainHideZones(zones: readonly TerrainHideZoneDef[]): void {
    const sig = zones
      .map((z) => `${z.frameNum}:${z.pos[0]},${z.pos[1]}:${z.a}x${z.b}:${z.filter}:${z.hide ? 1 : 0}`)
      .join("|");
    if (sig === this.terrainHideZonesSig) return;
    this.terrainHideZonesSig = sig;
    this.terrainHideZones = zones;
    if (this.disposed) return;
    this.invalidateTerrain();
  }

  invalidateTerrain(): void {
    this.cancelBuildDrain();
    this.pendingCellBuilds.clear();
    this.clearCellPrimitives();
    if (this.enabled && this.index) {
      this.updateCamera(
        this.lastTarget[0],
        this.lastTarget[1],
        this.lastEye[0],
        this.lastEye[1],
        this.lastCamDist,
        true,
      );
    }
  }

  updateCamera(
    targetX: number,
    targetY: number,
    eyeX: number,
    eyeY: number,
    camDist: number,
    force = false,
  ): void {
    const targetDelta = Math.hypot(targetX - this.lastTarget[0], targetY - this.lastTarget[1]);
    const eyeDelta = Math.hypot(eyeX - this.lastEye[0], eyeY - this.lastEye[1]);
    const distDelta = Math.abs(camDist - this.lastCamDist);

    const showTrees = this.treesTierOn
      ? camDist <= TREE_CAM_DIST_EXIT_M
      : camDist <= TREE_CAM_DIST_MAX_M;
    const showBushes = this.bushesTierOn
      ? camDist <= BUSH_CAM_DIST_EXIT_M
      : camDist <= BUSH_CAM_DIST_MAX_M;
    const tierChanged = showTrees !== this.treesTierOn || showBushes !== this.bushesTierOn;

    if (
      !force &&
      !tierChanged &&
      targetDelta < 20 &&
      eyeDelta < 24 &&
      distDelta < Math.max(40, this.lastCamDist * 0.08)
    ) {
      return;
    }
    this.lastTarget = [targetX, targetY];
    this.lastEye = [eyeX, eyeY];
    this.lastCamDist = camDist;
    this.treesTierOn = showTrees;
    this.bushesTierOn = showBushes;

    if (this.disposed || !this.enabled || !this.index) {
      this.hideAllCells();
      return;
    }

    if (!showTrees && !showBushes) {
      this.activeTreeCells.clear();
      this.activeBushCells.clear();
      this.hideAllCells();
      return;
    }

    const cs = this.index.cellSizeM;
    const searchRadius =
      ((showTrees ? TREE_CELL_RADIUS_M : BUSH_CELL_RADIUS_M) + cs * 0.72) * VEG_CELL_EXIT_MUL;
    const minCx = Math.floor((Math.min(targetX, eyeX) - searchRadius) / cs);
    const maxCx = Math.floor((Math.max(targetX, eyeX) + searchRadius) / cs);
    const minCy = Math.floor((Math.min(targetY, eyeY) - searchRadius) / cs);
    const maxCy = Math.floor((Math.max(targetY, eyeY) + searchRadius) / cs);

    const nextTreeCells = new Set<string>();
    const nextBushCells = new Set<string>();

    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cy = minCy; cy <= maxCy; cy++) {
        const cellKey = `${cx}_${cy}`;
        if (!this.validCells.has(cellKey)) continue;
        const midX = (cx + 0.5) * cs;
        const midY = (cy + 0.5) * cs;
        const dist = Math.min(
          Math.hypot(midX - targetX, midY - targetY),
          Math.hypot(midX - eyeX, midY - eyeY),
        );
        const treeLimit =
          (TREE_CELL_RADIUS_M + cs * 0.72) * (this.activeTreeCells.has(cellKey) ? VEG_CELL_EXIT_MUL : 1);
        const bushLimit =
          (BUSH_CELL_RADIUS_M + cs * 0.72) * (this.activeBushCells.has(cellKey) ? VEG_CELL_EXIT_MUL : 1);
        const wantTree = showTrees && dist <= treeLimit;
        const wantBush = showBushes && dist <= bushLimit;
        if (!wantTree && !wantBush) continue;

        if (!this.loadedCells.has(cellKey)) {
          this.fetchCell(cellKey);
          continue;
        }
        if (wantTree) nextTreeCells.add(cellKey);
        if (wantBush) nextBushCells.add(cellKey);
      }
    }

    this.activeTreeCells = nextTreeCells;
    this.activeBushCells = nextBushCells;
    this.syncCellPrimitives();
  }

  private fetchCell(cellKey: string): void {
    if (this.loadingCells.has(cellKey) || this.loadedCells.has(cellKey) || !this.tileBaseUrl) return;
    this.loadingCells.add(cellKey);
    this.fetchQueue.push(cellKey);
    this.pumpFetchQueue();
  }

  private pumpFetchQueue(): void {
    if (this.disposed || !this.tileBaseUrl) return;
    while (this.inflightFetches < VEG_MAX_CONCURRENT_FETCHES && this.fetchQueue.length > 0) {
      const cellKey = this.fetchQueue.shift()!;
      this.inflightFetches++;
      const url = `${this.tileBaseUrl}/vegetation/${cellKey}.json.gz`;
      void fetch(url, { cache: "force-cache" })
        .then(async (res) => {
          if (!res.ok || this.disposed) return;
          const bytes = new Uint8Array(await res.arrayBuffer());
          const text = await inflateGzipText(bytes);
          if (this.disposed) return;
          const list = JSON.parse(text) as RawVegTuple[];
          if (Array.isArray(list)) {
            this.loadedCells.set(cellKey, list);
            if (this.enabled) {
              this.updateCamera(
                this.lastTarget[0],
                this.lastTarget[1],
                this.lastEye[0],
                this.lastEye[1],
                this.lastCamDist,
                true,
              );
              this.onDirty();
            }
          }
        })
        .catch(() => {
          // Ignore missing/unreadable cell gracefully.
        })
        .finally(() => {
          this.inflightFetches = Math.max(0, this.inflightFetches - 1);
          this.loadingCells.delete(cellKey);
          this.pumpFetchQueue();
        });
    }
  }

  private syncCellPrimitives(): void {
    if (this.disposed || !this.index) return;
    const exag = this.terrain.getExaggeration();
    this.useClock++;

    const allDesired = new Set<string>([...this.activeTreeCells, ...this.activeBushCells]);

    for (const [ck, rec] of this.cellRecords) {
      const showT = this.enabled && this.activeTreeCells.has(ck);
      const showB = this.enabled && this.activeBushCells.has(ck);
      if (rec.treePrimitive) rec.treePrimitive.show = showT;
      if (rec.bushPrimitive) rec.bushPrimitive.show = showB;
      if (showT || showB) rec.lastUsed = this.useClock;
    }

    for (const cellKey of allDesired) {
      const list = this.loadedCells.get(cellKey);
      if (!list) continue;
      const rec = this.cellRecords.get(cellKey);
      const needsTree = this.activeTreeCells.has(cellKey) && (!rec || rec.exagBuilt !== exag || (rec.treePrimitive === null && rec.treeCount === 0));
      const needsBush = this.activeBushCells.has(cellKey) && (!rec || rec.exagBuilt !== exag || (rec.bushPrimitive === null && rec.bushCount === 0));
      if (needsTree || needsBush) {
        this.pendingCellBuilds.add(cellKey);
      }
    }

    if (this.pendingCellBuilds.size > 0) {
      this.scheduleCellBuildDrain();
    }
  }

  private scheduleCellBuildDrain(): void {
    if (this.disposed || this.buildRafId !== null) return;
    this.buildRafId = requestAnimationFrame(() => {
      this.buildRafId = null;
      this.drainCellBuilds();
    });
  }

  private cancelBuildDrain(): void {
    if (this.buildRafId !== null) {
      cancelAnimationFrame(this.buildRafId);
      this.buildRafId = null;
    }
  }

  private drainCellBuilds(): void {
    if (this.disposed || !this.index || !this.enabled) {
      this.pendingCellBuilds.clear();
      return;
    }
    const exag = this.terrain.getExaggeration();
    const cs = this.index.cellSizeM;
    this.useClock++;

    const tx = this.lastTarget[0];
    const ty = this.lastTarget[1];
    const ex = this.lastEye[0];
    const ey = this.lastEye[1];

    const queue = Array.from(this.pendingCellBuilds)
      .filter((ck) => this.activeTreeCells.has(ck) || this.activeBushCells.has(ck))
      .sort((a, b) => {
        const [ax, ay] = a.split("_");
        const [bx, by] = b.split("_");
        const amx = (Number(ax) + 0.5) * cs;
        const amy = (Number(ay) + 0.5) * cs;
        const bmx = (Number(bx) + 0.5) * cs;
        const bmy = (Number(by) + 0.5) * cs;
        const da = Math.min(Math.hypot(amx - tx, amy - ty), Math.hypot(amx - ex, amy - ey));
        const db = Math.min(Math.hypot(bmx - tx, bmy - ty), Math.hypot(bmx - ex, bmy - ey));
        return da - db;
      });
    this.pendingCellBuilds.clear();

    const t0 = performance.now();
    let builtCount = 0;
    let builtAny = false;

    for (let i = 0; i < queue.length; i++) {
      const cellKey = queue[i];
      if (builtCount > 0 && performance.now() - t0 >= VEG_BUILD_BUDGET_MS) {
        for (let j = i; j < queue.length; j++) {
          this.pendingCellBuilds.add(queue[j]);
        }
        break;
      }

      const list = this.loadedCells.get(cellKey);
      if (!list) continue;

      let rec = this.cellRecords.get(cellKey);
      if (rec && rec.exagBuilt !== exag) {
        if (rec.treePrimitive) this.scene.primitives.remove(rec.treePrimitive);
        if (rec.bushPrimitive) this.scene.primitives.remove(rec.bushPrimitive);
        this.cellRecords.delete(cellKey);
        rec = undefined;
      }

      if (!rec) {
        rec = {
          treePrimitive: null,
          bushPrimitive: null,
          exagBuilt: exag,
          treeCount: 0,
          bushCount: 0,
          lastUsed: this.useClock,
        };
        this.cellRecords.set(cellKey, rec);
      } else {
        rec.lastUsed = this.useClock;
      }

      if (this.activeTreeCells.has(cellKey) && rec.treePrimitive === null && rec.treeCount === 0) {
        const trees = list.filter((item) => item[4] !== 3);
        rec.treeCount = trees.length || -1;
        if (trees.length > 0) {
          const prim = this.buildCellPrimitive(cellKey, cs, trees, TREE_MAX_PER_CELL);
          if (prim) {
            prim.show = this.enabled && this.activeTreeCells.has(cellKey);
            this.scene.primitives.add(prim);
            rec.treePrimitive = prim;
            builtAny = true;
            builtCount++;
          }
        }
      }

      if (this.activeBushCells.has(cellKey) && rec.bushPrimitive === null && rec.bushCount === 0) {
        if (builtCount > 0 && performance.now() - t0 >= VEG_BUILD_BUDGET_MS) {
          for (let j = i; j < queue.length; j++) {
            this.pendingCellBuilds.add(queue[j]);
          }
          break;
        }
        const bushes = list.filter((item) => item[4] === 3);
        rec.bushCount = bushes.length || -1;
        if (bushes.length > 0) {
          const prim = this.buildCellPrimitive(cellKey, cs, bushes, BUSH_MAX_PER_CELL);
          if (prim) {
            prim.show = this.enabled && this.activeBushCells.has(cellKey);
            this.scene.primitives.add(prim);
            rec.bushPrimitive = prim;
            builtAny = true;
            builtCount++;
          }
        }
      }
    }

    // Evict cold cell primitives beyond cache cap.
    if (this.cellRecords.size > VEG_MAX_CACHED_CELLS) {
      const allDesired = new Set<string>([...this.activeTreeCells, ...this.activeBushCells]);
      const cold = Array.from(this.cellRecords.entries())
        .filter(([ck]) => !allDesired.has(ck))
        .sort((a, b) => a[1].lastUsed - b[1].lastUsed);
      let excess = this.cellRecords.size - VEG_MAX_CACHED_CELLS;
      for (const [ck, rec] of cold) {
        if (excess <= 0) break;
        if (rec.treePrimitive) this.scene.primitives.remove(rec.treePrimitive);
        if (rec.bushPrimitive) this.scene.primitives.remove(rec.bushPrimitive);
        this.cellRecords.delete(ck);
        excess--;
      }
    }

    if (builtAny) {
      this.onDirty();
    }
    if (this.pendingCellBuilds.size > 0) {
      this.scheduleCellBuildDrain();
    }
  }

  private buildCellPrimitive(
    cellKey: string,
    cellSizeM: number,
    items: RawVegTuple[],
    maxCount: number,
  ): Primitive | null {
    let chosen =
      this.terrainHideZones.length > 0
        ? items.filter(
            (item) => !isPointHiddenByZones(item[0], item[1], TERRAIN_HIDE_VEGETATION, this.terrainHideZones),
          )
        : items;
    if (chosen.length === 0) return null;
    if (chosen.length > maxCount) {
      // Deterministic prominence score keeps tallest trees/bushes evenly distributed across the cell.
      chosen = [...chosen]
        .sort((a, b) => {
          const sa = a[3] * 1.4 + a[2] + posHash(a[0], a[1]) * 3.0;
          const sb = b[3] * 1.4 + b[2] + posHash(b[0], b[1]) * 3.0;
          return sb - sa;
        })
        .slice(0, maxCount);
    }

    const [cxStr, cyStr] = cellKey.split("_");
    const ox = Number(cxStr) * cellSizeM;
    const oy = Number(cyStr) * cellSizeM;
    const mb = new VegMeshBuilder();

    for (const [x, y, radius, height, kind] of chosen) {
      const groundZ = this.terrain.sampleRenderedHeight(x, y);
      if (groundZ < 0.2) continue;
      emitTreeOrBush(mb, x - ox, y - oy, groundZ, radius, height, kind, posHash(x, y));
    }

    if (mb.indices.length === 0 || !Number.isFinite(mb.minX)) return null;

    const C = this.Cesium;
    const positions = new Float64Array(mb.positions);
    const normals = new Float32Array(mb.normals);
    const colors = new Uint8Array(mb.colors);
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
        new C.Cartesian3(mb.minX, mb.minY, mb.minZ),
        new C.Cartesian3(mb.maxX, mb.maxY, mb.maxZ),
      ),
    });

    return new C.Primitive({
      geometryInstances: new C.GeometryInstance({
        geometry,
        modelMatrix: this.frame.patchModelMatrix(ox, oy, 0),
      }),
      appearance: createSurfaceAppearance(C, this.scene, "foliage", this.texturesEnabled),
      asynchronous: false,
      allowPicking: false,
      releaseGeometryInstances: true,
    });
  }

  private hideAllCells(): void {
    for (const rec of this.cellRecords.values()) {
      if (rec.treePrimitive) rec.treePrimitive.show = false;
      if (rec.bushPrimitive) rec.bushPrimitive.show = false;
    }
  }

  private clearCellPrimitives(): void {
    for (const rec of this.cellRecords.values()) {
      if (rec.treePrimitive) this.scene.primitives.remove(rec.treePrimitive);
      if (rec.bushPrimitive) this.scene.primitives.remove(rec.bushPrimitive);
    }
    this.cellRecords.clear();
  }

  dispose(): void {
    this.disposed = true;
    this.cancelBuildDrain();
    this.pendingCellBuilds.clear();
    this.fetchQueue = [];
    this.clearCellPrimitives();
    this.loadedCells.clear();
    this.loadingCells.clear();
    this.activeTreeCells.clear();
    this.activeBushCells.clear();
  }
}
