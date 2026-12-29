import type { CesiumModule } from "./cesiumLoader";
import type { Primitive, Scene } from "cesium";
import type { WorldConfig } from "../../data/types";
import {
  decodeDemBinary,
  loadWorldDem,
  makeFlatDem,
  sampleDem,
  type DemGrid,
} from "../../playback/radioRange/demGrid";
import type { LocalWorldFrame } from "./coordinates";
import { PMTilesImagerySource } from "./imagery";

export interface TerrainLoadInfo {
  profile: "high" | "low" | "flat";
  demResolutionM: number | null;
  fallbackReason?: string;
}

interface PatchNode {
  key: string;
  level: number;
  col: number;
  row: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  centerX: number;
  centerY: number;
  centerZ: number;
  primitive: Primitive | null;
  wireframePrimitive: Primitive | null;
  material: { isDestroyed?: () => boolean; destroy?: () => void } | null;
  canvas: HTMLCanvasElement | null;
  loading: boolean;
  ready: boolean;
  children: PatchNode[] | null;
  lastUsedFrame: number;
}

async function inflateGzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === "undefined") return bytes;
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"));
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

async function tryFetchDemBinary(url: string): Promise<DemGrid | null> {
  try {
    const res = await fetch(url, { cache: "force-cache" });
    if (!res.ok) return null;
    let bytes: Uint8Array = new Uint8Array(await res.arrayBuffer());
    if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
      bytes = await inflateGzipBytes(bytes);
    }
    return decodeDemBinary(bytes);
  } catch {
    return null;
  }
}

/**
 * Load terrain DEM for the requested quality profile.
 *
 * High prefers `tiles/dem-high.bin.gz` (native 4 m sidecar when staged) and
 * never silently claims High if only the 8 m `dem.bin.gz` or flat DEM is loaded.
 */
export async function loadTerrainDemForProfile(
  world: WorldConfig,
  quality: "low" | "high",
  terrainEnabled: boolean,
): Promise<{ grid: DemGrid; info: TerrainLoadInfo }> {
  if (!terrainEnabled) {
    return {
      grid: makeFlatDem(world.worldSize, 0, Math.max(32, world.worldSize / 64)),
      info: { profile: "flat", demResolutionM: null },
    };
  }

  const base = world.tileBaseUrl?.replace(/\/$/, "");
  if (quality === "high" && base) {
    const highGrid = await tryFetchDemBinary(`${base}/tiles/dem-high.bin.gz`);
    if (highGrid) {
      return {
        grid: highGrid,
        info: { profile: "high", demResolutionM: highGrid.cellSize },
      };
    }
  }

  const stdGrid = await loadWorldDem({
    tileBaseUrl: world.tileBaseUrl,
    worldName: world.worldName,
    worldSize: world.worldSize,
    hasDem: world.hasDem,
    hasHeightmap: world.hasHeightmap,
  });

  if (stdGrid) {
    const isNativeHigh = stdGrid.cellSize <= 4.5;
    const profile = quality === "high" && isNativeHigh ? "high" : "low";
    const fallbackReason =
      quality === "high" && !isNativeHigh
        ? `High DEM unavailable (using ${stdGrid.cellSize}m DEM)`
        : undefined;
    return {
      grid: stdGrid,
      info: {
        profile,
        demResolutionM: stdGrid.cellSize,
        fallbackReason,
      },
    };
  }

  return {
    grid: makeFlatDem(world.worldSize, 0, Math.max(32, world.worldSize / 64)),
    info: {
      profile: "flat",
      demResolutionM: null,
      fallbackReason: "DEM unavailable (flat terrain fallback)",
    },
  };
}

/**
 * Chunked quadtree terrain renderer + translucent sea plane + exact height
 * sampler and terrain-only raycaster for flat Arma worlds inside CesiumJS.
 */
export class CesiumTerrainManager {
  private readonly Cesium: CesiumModule;
  private readonly scene: Scene;
  private readonly frame: LocalWorldFrame;
  private readonly imagery: PMTilesImagerySource;
  private readonly onDirty: () => void;

  private grid: DemGrid;
  private loadInfo: TerrainLoadInfo;
  private exaggeration = 1;
  private wireframe = false;
  private quality: "low" | "high" = "high";
  private root: PatchNode | null = null;
  private seaPrimitive: Primitive | null = null;
  private generation = 0;
  private frameCounter = 0;
  private activePatchCount = 0;
  private inflightBuilds = 0;
  private readonly maxConcurrentBuilds = 6;
  private disposed = false;

  constructor(
    Cesium: CesiumModule,
    scene: Scene,
    frame: LocalWorldFrame,
    imagery: PMTilesImagerySource,
    onDirty: () => void,
  ) {
    this.Cesium = Cesium;
    this.scene = scene;
    this.frame = frame;
    this.imagery = imagery;
    this.onDirty = onDirty;
    this.grid = makeFlatDem(frame.worldSize, 0, 128);
    this.loadInfo = { profile: "flat", demResolutionM: null };
    this.buildSeaPlane();
  }

  getLoadInfo(): TerrainLoadInfo {
    return this.loadInfo;
  }

  getActivePatchCount(): number {
    return this.activePatchCount;
  }

  getExaggeration(): number {
    return this.exaggeration;
  }

  setTerrainData(
    grid: DemGrid,
    info: TerrainLoadInfo,
    exaggeration: number,
    quality: "low" | "high",
  ): void {
    this.grid = grid;
    this.loadInfo = info;
    this.exaggeration = exaggeration;
    this.quality = quality;
    this.rebuildTree();
  }

  setExaggeration(exaggeration: number): void {
    if (Math.abs(exaggeration - this.exaggeration) < 1e-4) return;
    this.exaggeration = exaggeration;
    this.rebuildTree();
  }

  setWireframe(enabled: boolean): void {
    if (enabled === this.wireframe) return;
    this.wireframe = enabled;
    if (enabled) {
      this.ensureWireframeSubtree(this.root);
    }
    this.updateWireframeVisibility(this.root);
    this.onDirty();
  }

  invalidateImagery(): void {
    this.rebuildTree();
  }

  /** Raw unexaggerated ground elevation at Arma (x, y) metres. */
  sampleRawHeight(x: number, y: number): number {
    return sampleDem(this.grid, x, y);
  }

  /**
   * Rendered terrain elevation at Arma (x, y) metres, using the exact same
   * consistent-diagonal triangle interpolation as the rendered terrain mesh.
   */
  sampleRenderedHeight(x: number, y: number): number {
    const g = this.grid;
    const gx = (x - g.originX) / g.cellSize;
    const gy = (y - g.originY) / g.cellSize;
    const x0 = Math.max(0, Math.min(g.cols - 2, Math.floor(gx)));
    const y0 = Math.max(0, Math.min(g.rows - 2, Math.floor(gy)));
    const tx = Math.max(0, Math.min(1, gx - x0));
    const ty = Math.max(0, Math.min(1, gy - y0));

    const h00 = g.data[y0 * g.cols + x0];
    const h10 = g.data[y0 * g.cols + (x0 + 1)];
    const h01 = g.data[(y0 + 1) * g.cols + x0];
    const h11 = g.data[(y0 + 1) * g.cols + (x0 + 1)];

    // Matches the mesh triangulation diagonal (0,0)-(1,1).
    let h: number;
    if (tx >= ty) {
      h = h00 + tx * (h10 - h00) + ty * (h11 - h10);
    } else {
      h = h00 + ty * (h01 - h00) + tx * (h11 - h01);
    }
    return h * this.exaggeration;
  }

  /**
   * Intersect a ray in Arma metres `(origin, dir)` against the terrain surface
   * or the water plane (z = 0), ignoring roofs, units, and labels.
   */
  raycastTerrainOrSea(
    origin: [number, number, number],
    dir: [number, number, number],
  ): [number, number, number] | null {
    const ws = this.frame.worldSize;
    const maxDist = ws * 3;
    const stepBase = Math.max(4, this.grid.cellSize);

    let prevT = 0;
    let prevDiff =
      origin[2] - Math.max(0, this.sampleRenderedHeight(origin[0], origin[1]));

    // Adaptive march with binary refinement for sub-0.1m precision.
    let t = stepBase;
    while (t <= maxDist) {
      const x = origin[0] + dir[0] * t;
      const y = origin[1] + dir[1] * t;
      const z = origin[2] + dir[2] * t;

      const inBounds = x >= 0 && x <= ws && y >= 0 && y <= ws;
      if (inBounds) {
        const surfZ = Math.max(0, this.sampleRenderedHeight(x, y));
        const diff = z - surfZ;
        if (diff <= 0 && prevDiff > 0) {
          let lo = prevT;
          let hi = t;
          for (let i = 0; i < 16; i++) {
            const mid = (lo + hi) * 0.5;
            const mx = origin[0] + dir[0] * mid;
            const my = origin[1] + dir[1] * mid;
            const mz = origin[2] + dir[2] * mid;
            const ms = Math.max(0, this.sampleRenderedHeight(mx, my));
            if (mz - ms <= 0) hi = mid;
            else lo = mid;
          }
          const hitT = (lo + hi) * 0.5;
          const hx = origin[0] + dir[0] * hitT;
          const hy = origin[1] + dir[1] * hitT;
          const hz = Math.max(0, this.sampleRenderedHeight(hx, hy));
          return [hx, hy, hz];
        }
        prevT = t;
        prevDiff = diff;
      } else if (z < -400) {
        break;
      }

      // Grow step gently with distance while staying tight near camera.
      t += Math.max(stepBase, t * 0.015);
    }

    // Fallback: intersect sea plane z = 0 if ray points downward.
    if (dir[2] < -1e-5 && origin[2] > 0) {
      const seaT = -origin[2] / dir[2];
      if (seaT > 0 && seaT <= maxDist) {
        const sx = origin[0] + dir[0] * seaT;
        const sy = origin[1] + dir[1] * seaT;
        if (sx >= 0 && sx <= ws && sy >= 0 && sy <= ws) {
          return [sx, sy, 0];
        }
      }
    }
    return null;
  }

  private buildSeaPlane(): void {
    const C = this.Cesium;
    const half = this.frame.halfSize;
    const positions = new Float64Array([
      -half, -half, 0,
      half, -half, 0,
      half, half, 0,
      -half, half, 0,
    ]);
    const normals = new Float32Array([
      0, 0, 1,
      0, 0, 1,
      0, 0, 1,
      0, 0, 1,
    ]);
    const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);

    const seaAttrs = new C.GeometryAttributes();
    seaAttrs.position = new C.GeometryAttribute({
      componentDatatype: C.ComponentDatatype.DOUBLE,
      componentsPerAttribute: 3,
      values: positions,
    });
    seaAttrs.normal = new C.GeometryAttribute({
      componentDatatype: C.ComponentDatatype.FLOAT,
      componentsPerAttribute: 3,
      values: normals,
    });

    const geometry = new C.Geometry({
      attributes: seaAttrs,
      indices,
      primitiveType: C.PrimitiveType.TRIANGLES,
      boundingSphere: C.BoundingSphere.fromVertices(Array.from(positions)),
    });

    const instance = new C.GeometryInstance({
      geometry,
      modelMatrix: this.frame.enuToFixed,
      attributes: {
        color: C.ColorGeometryInstanceAttribute.fromColor(
          new C.Color(0.08, 0.24, 0.36, 0.72),
        ),
      },
    });

    this.seaPrimitive = new C.Primitive({
      geometryInstances: instance,
      appearance: new C.PerInstanceColorAppearance({
        translucent: true,
        flat: false,
        closed: false,
      }),
      asynchronous: false,
      allowPicking: false,
      releaseGeometryInstances: true,
    });
    this.scene.primitives.add(this.seaPrimitive);
  }

  private maxLevel(): number {
    // Keep high-detail leaf patches around ~256-320 m regardless of world size:
    // 8192 m -> level 5 (256 m), 20480 m -> level 6 (320 m), 30720 m -> level 7 (240 m).
    const targetCell = this.quality === "high"
      ? Math.max(4, this.grid.cellSize)
      : Math.max(8, this.grid.cellSize);
    const desiredForDem = Math.round(Math.log2(this.frame.worldSize / (targetCell * 32)));
    const targetPatchM = this.quality === "high" ? 320 : 640;
    const desiredForImagery = Math.ceil(Math.log2(this.frame.worldSize / targetPatchM));
    return Math.max(1, Math.min(7, Math.max(desiredForDem, desiredForImagery)));
  }

  private createNode(level: number, col: number, row: number): PatchNode {
    const count = 2 ** level;
    const size = this.frame.worldSize / count;
    const minX = col * size;
    const minY = row * size;
    const maxX = minX + size;
    const maxY = minY + size;
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    const cz = this.sampleRenderedHeight(cx, cy);
    return {
      key: `${level}/${col}/${row}`,
      level,
      col,
      row,
      minX,
      minY,
      maxX,
      maxY,
      centerX: cx,
      centerY: cy,
      centerZ: cz,
      primitive: null,
      wireframePrimitive: null,
      material: null,
      canvas: null,
      loading: false,
      ready: false,
      children: null,
      lastUsedFrame: 0,
    };
  }

  private rebuildTree(): void {
    this.generation++;
    this.destroyNode(this.root);
    this.root = this.createNode(0, 0, 0);
    this.activePatchCount = 0;
    this.inflightBuilds = 0;
    this.onDirty();
  }

  /**
   * Update visible quadtree patches for the current camera position (in Arma metres).
   * Optionally accepts horizontal camera forward vector to skip high-LOD splits behind the viewer.
   */
  updateLOD(
    camArmaX: number,
    camArmaY: number,
    camArmaZ: number,
    camFwdX = 0,
    camFwdY = 0,
  ): void {
    if (this.disposed || !this.root) return;
    this.frameCounter++;
    const maxLvl = this.maxLevel();
    const splitFactor = this.quality === "high" ? 1.6 : 1.25;
    const hasFwd = Math.hypot(camFwdX, camFwdY) > 0.1;

    let visibleCount = 0;
    const pendingBuilds: Array<{ node: PatchNode; dist: number }> = [];

    const visit = (node: PatchNode, ancestorVisible: boolean): boolean => {
      node.lastUsedFrame = this.frameCounter;
      const size = node.maxX - node.minX;
      const dx = Math.max(0, Math.max(node.minX - camArmaX, camArmaX - node.maxX));
      const dy = Math.max(0, Math.max(node.minY - camArmaY, camArmaY - node.maxY));
      const dz = Math.max(0, camArmaZ - Math.max(0, node.centerZ));
      const dist = Math.hypot(dx, dy, dz);

      // Skip splitting deep patches outside the camera's forward cone (leaves wide pan margin).
      let offscreenSplit = false;
      if (hasFwd && node.level >= 2 && dist > size * 0.75) {
        const vx = node.centerX - camArmaX;
        const vy = node.centerY - camArmaY;
        const vLen = Math.hypot(vx, vy) || 1;
        const dot = (vx * camFwdX + vy * camFwdY) / vLen;
        if (dot < -0.15) {
          offscreenSplit = true;
        } else if (node.level >= 3 && dist > size * 1.1 && dot < 0.24) {
          offscreenSplit = true;
        } else if (node.level >= 4 && dist > size * 1.35 && dot < 0.42) {
          offscreenSplit = true;
        }
      }

      const wantSplit =
        node.level < maxLvl &&
        !offscreenSplit &&
        dist < size * splitFactor;

      if (!wantSplit) {
        if (node.children) {
          for (const ch of node.children) this.setNodeSubtreeVisible(ch, false);
        }
        if (!node.ready && !node.loading) {
          pendingBuilds.push({ node, dist });
        }
        const showThis = !ancestorVisible && node.ready;
        this.setNodePrimitiveVisible(node, showThis);
        if (showThis) visibleCount++;
        return node.ready;
      }

      if (!node.children) {
        const nl = node.level + 1;
        const c2 = node.col * 2;
        const r2 = node.row * 2;
        node.children = [
          this.createNode(nl, c2, r2),
          this.createNode(nl, c2 + 1, r2),
          this.createNode(nl, c2, r2 + 1),
          this.createNode(nl, c2 + 1, r2 + 1),
        ];
      }

      const allChildrenReady = node.children.every((ch) => ch.ready);
      if (allChildrenReady) {
        this.setNodePrimitiveVisible(node, false);
        for (const ch of node.children) {
          visit(ch, false);
        }
        return true;
      }

      if (!node.ready && !node.loading) {
        pendingBuilds.push({ node, dist });
      }
      const showParent = !ancestorVisible && node.ready;
      this.setNodePrimitiveVisible(node, showParent);
      if (showParent) visibleCount++;

      for (const ch of node.children) {
        if (!ch.ready && !ch.loading) {
          const cdx = Math.max(0, Math.max(ch.minX - camArmaX, camArmaX - ch.maxX));
          const cdy = Math.max(0, Math.max(ch.minY - camArmaY, camArmaY - ch.maxY));
          pendingBuilds.push({ node: ch, dist: Math.hypot(cdx, cdy, dz) });
        }
        this.setNodeSubtreeVisible(ch, false);
      }
      return node.ready;
    };

    visit(this.root, false);
    this.activePatchCount = visibleCount;

    // Build coarse levels first (closest first within each level) so parent allChildrenReady
    // unlocks immediately and terrain cascades smoothly from level 1 -> leaf in ~1-2s.
    if (pendingBuilds.length > 0 && this.inflightBuilds < this.maxConcurrentBuilds) {
      pendingBuilds.sort((a, b) => a.node.level - b.node.level || a.dist - b.dist);
      for (const item of pendingBuilds) {
        if (this.inflightBuilds >= this.maxConcurrentBuilds) break;
        this.schedulePatchBuild(item.node);
      }
    }

    if (this.frameCounter % 30 === 0) {
      this.pruneColdSubtrees(this.root);
    }
  }

  private pruneColdSubtrees(node: PatchNode | null): void {
    if (!node || !node.children) return;
    if (
      node.level >= 2 &&
      node.ready &&
      node.children.every((ch) => !ch.loading && this.frameCounter - ch.lastUsedFrame > 90)
    ) {
      for (const ch of node.children) this.destroyNode(ch);
      node.children = null;
      return;
    }
    for (const ch of node.children) {
      this.pruneColdSubtrees(ch);
    }
  }

  private setNodePrimitiveVisible(node: PatchNode, visible: boolean): void {
    if (node.primitive) node.primitive.show = visible;
    if (node.wireframePrimitive) {
      node.wireframePrimitive.show = visible && this.wireframe;
    }
  }

  private setNodeSubtreeVisible(node: PatchNode, visible: boolean): void {
    this.setNodePrimitiveVisible(node, visible);
    if (node.children) {
      for (const ch of node.children) this.setNodeSubtreeVisible(ch, visible);
    }
  }

  private updateWireframeVisibility(node: PatchNode | null): void {
    if (!node) return;
    if (node.wireframePrimitive && node.primitive) {
      node.wireframePrimitive.show = node.primitive.show && this.wireframe;
    }
    if (node.children) {
      for (const ch of node.children) this.updateWireframeVisibility(ch);
    }
  }

  private ensureWireframeSubtree(node: PatchNode | null): void {
    if (!node) return;
    if (node.ready && !node.wireframePrimitive) {
      node.wireframePrimitive = this.buildWireframePrimitive(node);
      if (node.wireframePrimitive) {
        this.scene.primitives.add(node.wireframePrimitive);
      }
    }
    if (node.children) {
      for (const ch of node.children) this.ensureWireframeSubtree(ch);
    }
  }

  private buildWireframePrimitive(node: PatchNode): Primitive | null {
    const C = this.Cesium;
    const patchW = node.maxX - node.minX;
    const patchH = node.maxY - node.minY;
    const cells = patchW <= 700 ? 64 : 32;
    const vertsPerSide = cells + 1;
    const stepX = patchW / cells;
    const stepY = patchH / cells;
    const gridVertCount = vertsPerSide * vertsPerSide;
    const positions = new Float64Array(gridVertCount * 3);
    for (let r = 0; r < vertsPerSide; r++) {
      const vy = r * stepY;
      const armaY = node.minY + vy;
      for (let c = 0; c < vertsPerSide; c++) {
        const vx = c * stepX;
        const armaX = node.minX + vx;
        const idx = r * vertsPerSide + c;
        positions[idx * 3] = vx;
        positions[idx * 3 + 1] = vy;
        positions[idx * 3 + 2] = this.sampleRenderedHeight(armaX, armaY);
      }
    }
    const indices = new Uint32Array(cells * cells * 6);
    let ptr = 0;
    for (let r = 0; r < cells; r++) {
      for (let c = 0; c < cells; c++) {
        const i00 = r * vertsPerSide + c;
        const i10 = i00 + 1;
        const i01 = i00 + vertsPerSide;
        const i11 = i01 + 1;
        indices[ptr++] = i00;
        indices[ptr++] = i10;
        indices[ptr++] = i11;
        indices[ptr++] = i00;
        indices[ptr++] = i11;
        indices[ptr++] = i01;
      }
    }
    const wireAttrs = new C.GeometryAttributes();
    wireAttrs.position = new C.GeometryAttribute({
      componentDatatype: C.ComponentDatatype.DOUBLE,
      componentsPerAttribute: 3,
      values: positions,
    });
    const wireGeom = C.GeometryPipeline.toWireframe(
      new C.Geometry({
        attributes: wireAttrs,
        indices,
        primitiveType: C.PrimitiveType.TRIANGLES,
        boundingSphere: C.BoundingSphere.fromVertices(Array.from(positions)),
      }),
    );
    return new C.Primitive({
      geometryInstances: new C.GeometryInstance({
        geometry: wireGeom,
        modelMatrix: this.frame.patchModelMatrix(node.minX, node.minY, 0),
        attributes: {
          color: C.ColorGeometryInstanceAttribute.fromColor(
            new C.Color(0.95, 0.85, 0.25, 0.42),
          ),
        },
      }),
      appearance: new C.PerInstanceColorAppearance({
        flat: true,
        translucent: true,
      }),
      asynchronous: false,
      allowPicking: false,
      show: false,
    });
  }

  private schedulePatchBuild(node: PatchNode): void {
    if (this.inflightBuilds >= this.maxConcurrentBuilds || node.loading || node.ready) {
      return;
    }
    const gen = this.generation;
    node.loading = true;
    this.inflightBuilds++;

    void this.buildPatchAsync(node, gen).finally(() => {
      this.inflightBuilds = Math.max(0, this.inflightBuilds - 1);
      if (!this.disposed && gen === this.generation) {
        this.onDirty();
      }
    });
  }

  private async buildPatchAsync(node: PatchNode, gen: number): Promise<void> {
    const patchW = node.maxX - node.minX;
    const patchH = node.maxY - node.minY;
    // Power-of-two textures avoid D3D11/ANGLE padding (768->1024) while matching
    // native 0.5 m/px satellite tiles on 256m near patches and saving ~4x VRAM.
    const texSize = patchW <= 450 ? 512 : 256;
    const imagery = await this.imagery.renderPatchTexture(
      node.minX,
      node.minY,
      node.maxX,
      node.maxY,
      texSize,
    );
    if (this.disposed || gen !== this.generation) {
      node.loading = false;
      return;
    }

    const C = this.Cesium;
    // Match mesh density to actual DEM sampling (avoids 4x redundant triangles on 10m DEMs).
    const nativeCells = Math.ceil(patchW / Math.max(4, this.grid.cellSize));
    const cells = patchW <= 700 && nativeCells > 36 ? 64 : 32;
    const vertsPerSide = cells + 1;
    const stepX = patchW / cells;
    const stepY = patchH / cells;

    // Main grid vertices + 4 edge skirts to seal LOD seams cleanly.
    const gridVertCount = vertsPerSide * vertsPerSide;
    const skirtVertCount = vertsPerSide * 4;
    const totalVerts = gridVertCount + skirtVertCount;

    const positions = new Float64Array(totalVerts * 3);
    const normals = new Float32Array(totalVerts * 3);
    const uvs = new Float32Array(totalVerts * 2);

    const eps = Math.max(2, this.grid.cellSize);
    let minZ = Infinity;
    let maxZ = -Infinity;

    for (let r = 0; r < vertsPerSide; r++) {
      const vy = r * stepY;
      const armaY = node.minY + vy;
      const vCoord = r / cells; // 0 = south, 1 = north
      for (let c = 0; c < vertsPerSide; c++) {
        const vx = c * stepX;
        const armaX = node.minX + vx;
        const uCoord = c / cells; // 0 = west, 1 = east
        const vz = this.sampleRenderedHeight(armaX, armaY);
        if (vz < minZ) minZ = vz;
        if (vz > maxZ) maxZ = vz;

        const idx = r * vertsPerSide + c;
        positions[idx * 3] = vx;
        positions[idx * 3 + 1] = vy;
        positions[idx * 3 + 2] = vz;

        // Neighbor-aware central difference normal across patch boundaries.
        const hL = this.sampleRenderedHeight(armaX - eps, armaY);
        const hR = this.sampleRenderedHeight(armaX + eps, armaY);
        const hD = this.sampleRenderedHeight(armaX, armaY - eps);
        const hU = this.sampleRenderedHeight(armaX, armaY + eps);
        const nx = (hL - hR) / (2 * eps);
        const ny = (hD - hU) / (2 * eps);
        const nz = 1;
        const nLen = Math.hypot(nx, ny, nz) || 1;
        normals[idx * 3] = nx / nLen;
        normals[idx * 3 + 1] = ny / nLen;
        normals[idx * 3 + 2] = nz / nLen;

        uvs[idx * 2] = uCoord;
        uvs[idx * 2 + 1] = vCoord;
      }
    }

    // Skirts drop down by skirtDepth metres along the 4 edges to hide T-junction gaps on steep relief.
    const skirtDepth = Math.max(8, patchW * 0.04);
    const writeSkirtVert = (skirtIdx: number, srcIdx: number) => {
      positions[skirtIdx * 3] = positions[srcIdx * 3];
      positions[skirtIdx * 3 + 1] = positions[srcIdx * 3 + 1];
      positions[skirtIdx * 3 + 2] = positions[srcIdx * 3 + 2] - skirtDepth;
      normals[skirtIdx * 3] = normals[srcIdx * 3];
      normals[skirtIdx * 3 + 1] = normals[srcIdx * 3 + 1];
      normals[skirtIdx * 3 + 2] = normals[srcIdx * 3 + 2];
      uvs[skirtIdx * 2] = uvs[srcIdx * 2];
      uvs[skirtIdx * 2 + 1] = uvs[srcIdx * 2 + 1];
    };

    const southSkirtStart = gridVertCount;
    const northSkirtStart = southSkirtStart + vertsPerSide;
    const westSkirtStart = northSkirtStart + vertsPerSide;
    const eastSkirtStart = westSkirtStart + vertsPerSide;

    for (let i = 0; i < vertsPerSide; i++) {
      writeSkirtVert(southSkirtStart + i, i);
      writeSkirtVert(northSkirtStart + i, cells * vertsPerSide + i);
      writeSkirtVert(westSkirtStart + i, i * vertsPerSide);
      writeSkirtVert(eastSkirtStart + i, i * vertsPerSide + cells);
    }

    const triCount = cells * cells * 2 + cells * 8;
    const indices = new Uint32Array(triCount * 3);
    let ptr = 0;
    for (let r = 0; r < cells; r++) {
      for (let c = 0; c < cells; c++) {
        const i00 = r * vertsPerSide + c;
        const i10 = i00 + 1;
        const i01 = i00 + vertsPerSide;
        const i11 = i01 + 1;
        // Consistent diagonal (i00 -> i11), CCW from +Z.
        indices[ptr++] = i00;
        indices[ptr++] = i10;
        indices[ptr++] = i11;
        indices[ptr++] = i00;
        indices[ptr++] = i11;
        indices[ptr++] = i01;
      }
    }

    // Skirt triangles
    for (let i = 0; i < cells; i++) {
      // South edge
      const a0 = i;
      const a1 = i + 1;
      const b0 = southSkirtStart + i;
      const b1 = southSkirtStart + i + 1;
      indices[ptr++] = a0; indices[ptr++] = b0; indices[ptr++] = a1;
      indices[ptr++] = a1; indices[ptr++] = b0; indices[ptr++] = b1;

      // North edge
      const na0 = cells * vertsPerSide + i;
      const na1 = na0 + 1;
      const nb0 = northSkirtStart + i;
      const nb1 = northSkirtStart + i + 1;
      indices[ptr++] = na0; indices[ptr++] = na1; indices[ptr++] = nb0;
      indices[ptr++] = na1; indices[ptr++] = nb1; indices[ptr++] = nb0;

      // West edge
      const wa0 = i * vertsPerSide;
      const wa1 = (i + 1) * vertsPerSide;
      const wb0 = westSkirtStart + i;
      const wb1 = westSkirtStart + i + 1;
      indices[ptr++] = wa0; indices[ptr++] = wa1; indices[ptr++] = wb0;
      indices[ptr++] = wa1; indices[ptr++] = wb1; indices[ptr++] = wb0;

      // East edge
      const ea0 = i * vertsPerSide + cells;
      const ea1 = (i + 1) * vertsPerSide + cells;
      const eb0 = eastSkirtStart + i;
      const eb1 = eastSkirtStart + i + 1;
      indices[ptr++] = ea0; indices[ptr++] = eb0; indices[ptr++] = ea1;
      indices[ptr++] = ea1; indices[ptr++] = eb0; indices[ptr++] = eb1;
    }

    const patchAttrs = new C.GeometryAttributes();
    patchAttrs.position = new C.GeometryAttribute({
      componentDatatype: C.ComponentDatatype.DOUBLE,
      componentsPerAttribute: 3,
      values: positions,
    });
    patchAttrs.normal = new C.GeometryAttribute({
      componentDatatype: C.ComponentDatatype.FLOAT,
      componentsPerAttribute: 3,
      values: normals,
    });
    patchAttrs.st = new C.GeometryAttribute({
      componentDatatype: C.ComponentDatatype.FLOAT,
      componentsPerAttribute: 2,
      values: uvs,
    });

    const geometry = new C.Geometry({
      attributes: patchAttrs,
      indices,
      primitiveType: C.PrimitiveType.TRIANGLES,
      boundingSphere: C.BoundingSphere.fromCornerPoints(
        new C.Cartesian3(0, 0, (Number.isFinite(minZ) ? minZ : 0) - skirtDepth),
        new C.Cartesian3(patchW, patchH, Number.isFinite(maxZ) ? maxZ : 0),
      ),
    });

    const modelMatrix = this.frame.patchModelMatrix(node.minX, node.minY, 0);

    const material = imagery
      ? C.Material.fromType(C.Material.ImageType, {
          image: imagery.canvas,
        })
      : C.Material.fromType(C.Material.ColorType, {
          color: new C.Color(0.35, 0.42, 0.32, 1.0),
        });

    const primitive = new C.Primitive({
      geometryInstances: new C.GeometryInstance({
        geometry,
        modelMatrix,
      }),
      appearance: new C.MaterialAppearance({
        material,
        faceForward: false,
        flat: false,
        translucent: false,
        closed: false,
      }),
      asynchronous: false,
      allowPicking: false,
      releaseGeometryInstances: true,
      show: false,
    });

    this.scene.primitives.add(primitive);
    let wirePrimitive: Primitive | null = null;
    if (this.wireframe) {
      wirePrimitive = this.buildWireframePrimitive(node);
      if (wirePrimitive) {
        this.scene.primitives.add(wirePrimitive);
      }
    }

    node.primitive = primitive;
    node.wireframePrimitive = wirePrimitive;
    node.material = material as unknown as { isDestroyed?: () => boolean; destroy?: () => void };
    node.canvas = imagery?.canvas ?? null;
    node.loading = false;
    node.ready = true;
    // Flush one animation frame after texture creation so WebGL uploads display cleanly.
    requestAnimationFrame(() => {
      if (!this.disposed && gen === this.generation) this.onDirty();
    });
  }

  private destroyNode(node: PatchNode | null): void {
    if (!node) return;
    if (node.primitive) {
      this.scene.primitives.remove(node.primitive);
      node.primitive = null;
    }
    if (node.material) {
      try {
        if (typeof node.material.destroy === "function" && (!node.material.isDestroyed || !node.material.isDestroyed())) {
          node.material.destroy();
        }
      } catch {
        // Ignore teardown errors during context loss.
      }
      node.material = null;
    }
    if (node.canvas) {
      node.canvas.width = 0;
      node.canvas.height = 0;
      node.canvas = null;
    }
    if (node.wireframePrimitive) {
      this.scene.primitives.remove(node.wireframePrimitive);
      node.wireframePrimitive = null;
    }
    if (node.children) {
      for (const ch of node.children) this.destroyNode(ch);
      node.children = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.generation++;
    this.destroyNode(this.root);
    this.root = null;
    if (this.seaPrimitive) {
      this.scene.primitives.remove(this.seaPrimitive);
      this.seaPrimitive = null;
    }
  }
}
