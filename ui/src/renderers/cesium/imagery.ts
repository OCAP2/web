import type { PMTiles } from "pmtiles";
import { METERS_PER_DEGREE } from "../../utils/coordinates";
import {
  decodeMvtTile,
  drawMvtTileOntoCanvas,
  styleBackgroundColor,
  type MapStyleMode,
} from "./mvtCanvas";

function lngToTile(lng: number, n: number): number {
  return ((lng + 180) / 360) * n;
}

function latToTile(lat: number, n: number): number {
  const rad = (lat * Math.PI) / 180;
  return ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n;
}

interface ArchiveState {
  url: string;
  archive: PMTiles;
  minZoom: number;
  maxZoom: number;
}

export interface ImageryConfig {
  mode: MapStyleMode;
  rasterUrl: string | null;
  hillshadeUrl: string | null;
  featuresUrl: string | null;
  rasterTilePx: number;
}

export interface PatchImageryResult {
  canvas: HTMLCanvasElement;
  zoom: number;
  fallback: boolean;
}

/**
 * Resolve the complete PMTiles raster + hillshade + vector-features recipe
 * for any of OCAP's 5 map styles (`Satellite`, `Color Relief`, `Topo Relief`,
 * `Topo`, `Topo Dark`) and active quality profile.
 */
export function resolveImageryConfig(
  tileBaseUrl: string | undefined,
  styleUrl: string,
  terrainQuality: "low" | "high" | undefined,
  availableQualities: string[] | undefined,
  tileSizes?: Partial<Record<"low" | "high", { satellite?: number }>>,
): ImageryConfig {
  const lower = styleUrl.toLowerCase();
  let mode: MapStyleMode;
  if (lower.includes("satellite")) mode = "satellite";
  else if (lower.includes("color-relief")) mode = "color-relief";
  else if (lower.includes("topo-relief")) mode = "topo-relief";
  else if (lower.includes("topo-dark")) mode = "topo-dark";
  else mode = "topo";

  if (!tileBaseUrl) {
    return {
      mode,
      rasterUrl: null,
      hillshadeUrl: null,
      featuresUrl: null,
      rasterTilePx: 256,
    };
  }

  const base = tileBaseUrl.replace(/\/$/, "");
  const useHigh =
    terrainQuality === "high" && Boolean(availableQualities?.includes("high"));
  const satTilePx =
    (useHigh ? tileSizes?.high?.satellite : tileSizes?.low?.satellite) ?? 384;

  const featuresUrl = `${base}/tiles/features.pmtiles`;
  const hillshadeUrl = `${base}/tiles/hillshade.pmtiles`;

  if (mode === "satellite") {
    return {
      mode,
      rasterUrl: useHigh
        ? `${base}/tiles/satellite-high.pmtiles`
        : `${base}/tiles/satellite.pmtiles`,
      hillshadeUrl: null,
      featuresUrl,
      rasterTilePx: satTilePx,
    };
  }
  if (mode === "color-relief") {
    return {
      mode,
      rasterUrl: `${base}/tiles/color-relief.pmtiles`,
      hillshadeUrl,
      featuresUrl,
      rasterTilePx: 256,
    };
  }
  if (mode === "topo-relief") {
    return {
      mode,
      rasterUrl: `${base}/tiles/bathymetry.pmtiles`,
      hillshadeUrl,
      featuresUrl,
      rasterTilePx: 256,
    };
  }
  // Topo & Topo Dark render purely from features.pmtiles vector tiles (+ subtle hillshade on Topo).
  return {
    mode,
    rasterUrl: null,
    hillshadeUrl: mode === "topo" ? hillshadeUrl : null,
    featuresUrl,
    rasterTilePx: 256,
  };
}

/**
 * Fetches and composites raster imagery + optional hillshade + MVT vector
 * features from PMTiles archives via HTTP byte-range reads for arbitrary flat
 * Arma-metre terrain patches.
 */
export class PMTilesImagerySource {
  private readonly maxDecodedTiles: number;
  private readonly maxMvtTiles: number;
  private tileCache = new Map<string, ImageBitmap>();
  private inflightBitmap = new Map<string, Promise<ImageBitmap | null>>();
  private mvtCache = new Map<string, Awaited<ReturnType<typeof decodeMvtTile>>>();
  private inflightMvt = new Map<
    string,
    Promise<Awaited<ReturnType<typeof decodeMvtTile>> | null>
  >();

  private config: ImageryConfig = {
    mode: "satellite",
    rasterUrl: null,
    hillshadeUrl: null,
    featuresUrl: null,
    rasterTilePx: 384,
  };
  private configKey = "";
  private rasterArchive: ArchiveState | null = null;
  private hillshadeArchive: ArchiveState | null = null;
  private featuresArchive: ArchiveState | null = null;
  private generation = 0;
  private disposed = false;

  constructor(maxDecodedTiles = 80, maxMvtTiles = 64) {
    this.maxDecodedTiles = maxDecodedTiles;
    this.maxMvtTiles = maxMvtTiles;
  }

  getActiveMode(): MapStyleMode {
    return this.config.mode;
  }

  private async openArchive(url: string | null, gen: number): Promise<ArchiveState | null> {
    if (!url) return null;
    try {
      const { PMTiles: PMTilesCtor } = await import("pmtiles");
      const archive = new PMTilesCtor(url);
      const header = await archive.getHeader();
      if (this.disposed || gen !== this.generation) return null;
      return {
        url,
        archive,
        minZoom: header.minZoom,
        maxZoom: header.maxZoom,
      };
    } catch {
      return null;
    }
  }

  async setConfig(cfg: ImageryConfig): Promise<boolean> {
    const key = `${cfg.mode}|${cfg.rasterUrl ?? ""}|${cfg.hillshadeUrl ?? ""}|${cfg.featuresUrl ?? ""}|${cfg.rasterTilePx}`;
    if (key === this.configKey && (this.rasterArchive || this.featuresArchive)) {
      return true;
    }
    this.generation++;
    this.clearCache();
    this.config = cfg;
    this.configKey = key;
    this.rasterArchive = null;
    this.hillshadeArchive = null;
    this.featuresArchive = null;

    const gen = this.generation;
    const [raster, hillshade, features] = await Promise.all([
      this.openArchive(cfg.rasterUrl, gen),
      this.openArchive(cfg.hillshadeUrl, gen),
      this.openArchive(cfg.featuresUrl, gen),
    ]);
    if (this.disposed || gen !== this.generation) return false;
    this.rasterArchive = raster;
    this.hillshadeArchive = hillshade;
    this.featuresArchive = features;
    return Boolean(raster || features);
  }

  /**
   * Pick an archive zoom level whose pixel resolution matches `targetPixels`
   * across a square patch of `patchSizeMeters`, accounting for actual tile pixel
   * size (e.g. 384px High satellite tiles vs 256px standard tiles).
   */
  chooseZoom(
    state: ArchiveState,
    patchSizeMeters: number,
    targetPixels: number,
    tilePx: number,
  ): number {
    const worldDeg = patchSizeMeters / METERS_PER_DEGREE;
    const desiredN = (targetPixels / Math.max(128, tilePx)) * (360 / Math.max(worldDeg, 1e-6));
    const rawZ = Math.ceil(Math.log2(Math.max(1, desiredN)));
    return Math.max(state.minZoom, Math.min(state.maxZoom, rawZ));
  }

  private async fetchTileBitmap(
    state: ArchiveState,
    z: number,
    x: number,
    y: number,
    gen: number,
  ): Promise<ImageBitmap | null> {
    const key = `${state.url}|${z}/${x}/${y}`;
    const cached = this.tileCache.get(key);
    if (cached) {
      this.tileCache.delete(key);
      this.tileCache.set(key, cached);
      return cached;
    }

    let pending = this.inflightBitmap.get(key);
    if (!pending) {
      pending = (async () => {
        try {
          const resp = await state.archive.getZxy(z, x, y);
          if (!resp?.data || this.disposed || gen !== this.generation) return null;
          const blob = new Blob([resp.data]);
          const bitmap = await createImageBitmap(blob);
          if (this.disposed || gen !== this.generation) {
            bitmap.close();
            return null;
          }
          this.putBitmapCache(key, bitmap);
          return bitmap;
        } catch {
          return null;
        } finally {
          this.inflightBitmap.delete(key);
        }
      })();
      this.inflightBitmap.set(key, pending);
    }
    return pending;
  }

  private async fetchMvtTile(
    state: ArchiveState,
    z: number,
    x: number,
    y: number,
    gen: number,
  ): Promise<Awaited<ReturnType<typeof decodeMvtTile>> | null> {
    const key = `${state.url}|${z}/${x}/${y}`;
    const cached = this.mvtCache.get(key);
    if (cached) {
      this.mvtCache.delete(key);
      this.mvtCache.set(key, cached);
      return cached;
    }

    let pending = this.inflightMvt.get(key);
    if (!pending) {
      pending = (async () => {
        try {
          const resp = await state.archive.getZxy(z, x, y);
          if (!resp?.data || this.disposed || gen !== this.generation) return null;
          const decoded = await decodeMvtTile(new Uint8Array(resp.data));
          if (this.disposed || gen !== this.generation) return null;
          this.mvtCache.set(key, decoded);
          while (this.mvtCache.size > this.maxMvtTiles) {
            const oldest = this.mvtCache.keys().next().value;
            if (!oldest) break;
            this.mvtCache.delete(oldest);
          }
          return decoded;
        } catch {
          return null;
        } finally {
          this.inflightMvt.delete(key);
        }
      })();
      this.inflightMvt.set(key, pending);
    }
    return pending;
  }

  private putBitmapCache(key: string, bitmap: ImageBitmap): void {
    if (this.tileCache.has(key)) {
      this.tileCache.get(key)?.close();
      this.tileCache.delete(key);
    }
    this.tileCache.set(key, bitmap);
    while (this.tileCache.size > this.maxDecodedTiles) {
      const oldestKey = this.tileCache.keys().next().value;
      if (!oldestKey) break;
      this.tileCache.get(oldestKey)?.close();
      this.tileCache.delete(oldestKey);
    }
  }

  private async drawRasterLayer(
    ctx: CanvasRenderingContext2D,
    state: ArchiveState,
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    outSize: number,
    tilePx: number,
    gen: number,
    globalAlpha = 1,
    compositeOp: GlobalCompositeOperation = "source-over",
  ): Promise<{ drew: boolean; zoom: number; fallback: boolean }> {
    const z = this.chooseZoom(state, maxX - minX, outSize, tilePx);
    const n = 2 ** z;

    const txMin = lngToTile(minX / METERS_PER_DEGREE, n);
    const txMax = lngToTile(maxX / METERS_PER_DEGREE, n);
    const tyMin = latToTile(maxY / METERS_PER_DEGREE, n);
    const tyMax = latToTile(minY / METERS_PER_DEGREE, n);

    const xStart = Math.max(0, Math.floor(txMin));
    const xEnd = Math.min(n - 1, Math.floor(txMax - 1e-9));
    const yStart = Math.max(0, Math.floor(tyMin));
    const yEnd = Math.min(n - 1, Math.floor(tyMax - 1e-9));

    const spanX = Math.max(1e-9, txMax - txMin);
    const spanY = Math.max(1e-9, tyMax - tyMin);

    let drew = false;
    let usedFallback = false;

    const jobs: Array<
      Promise<{
        bmp: ImageBitmap;
        sx: number;
        sy: number;
        sw: number;
        sh: number;
        dx: number;
        dy: number;
        dw: number;
        dh: number;
      } | null>
    > = [];

    for (let tx = xStart; tx <= xEnd; tx++) {
      for (let ty = yStart; ty <= yEnd; ty++) {
        jobs.push(
          (async () => {
            let bmp = await this.fetchTileBitmap(state, z, tx, ty, gen);
            let srcZ = z;
            let srcX = tx;
            let srcY = ty;
            while (!bmp && srcZ > state.minZoom && !this.disposed && gen === this.generation) {
              srcZ--;
              srcX = Math.floor(srcX / 2);
              srcY = Math.floor(srcY / 2);
              bmp = await this.fetchTileBitmap(state, srcZ, srcX, srcY, gen);
              if (bmp) usedFallback = true;
            }
            if (!bmp || this.disposed || gen !== this.generation) return null;

            const scale = 2 ** (z - srcZ);
            const subX = (tx - srcX * scale) / scale;
            const subY = (ty - srcY * scale) / scale;
            return {
              bmp,
              sx: subX * bmp.width,
              sy: subY * bmp.height,
              sw: bmp.width / scale,
              sh: bmp.height / scale,
              dx: ((tx - txMin) / spanX) * outSize,
              dy: ((ty - tyMin) / spanY) * outSize,
              dw: (1 / spanX) * outSize,
              dh: (1 / spanY) * outSize,
            };
          })(),
        );
      }
    }

    const tiles = await Promise.all(jobs);
    if (this.disposed || gen !== this.generation) {
      return { drew: false, zoom: z, fallback: usedFallback };
    }

    ctx.save();
    ctx.globalAlpha = globalAlpha;
    ctx.globalCompositeOperation = compositeOp;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    for (const t of tiles) {
      if (!t) continue;
      ctx.drawImage(t.bmp, t.sx, t.sy, t.sw, t.sh, t.dx - 0.5, t.dy - 0.5, t.dw + 1, t.dh + 1);
      drew = true;
    }
    ctx.restore();

    return { drew, zoom: z, fallback: usedFallback };
  }

  private async drawVectorLayer(
    ctx: CanvasRenderingContext2D,
    state: ArchiveState,
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    outSize: number,
    gen: number,
  ): Promise<boolean> {
    let z = this.chooseZoom(state, maxX - minX, outSize, 512);
    // Keep coarse multi-kilometre overview patches fast on huge 20-30 km contour archives.
    const patchSpanM = maxX - minX;
    if (patchSpanM > 8000) z = Math.min(z, 10);
    else if (patchSpanM > 4000) z = Math.min(z, 11);
    z = Math.max(state.minZoom, Math.min(state.maxZoom, z));

    let n = 2 ** z;
    let txMin = lngToTile(minX / METERS_PER_DEGREE, n);
    let txMax = lngToTile(maxX / METERS_PER_DEGREE, n);
    let tyMin = latToTile(maxY / METERS_PER_DEGREE, n);
    let tyMax = latToTile(minY / METERS_PER_DEGREE, n);
    let xStart = Math.max(0, Math.floor(txMin));
    let xEnd = Math.min(n - 1, Math.floor(txMax - 1e-9));
    let yStart = Math.max(0, Math.floor(tyMin));
    let yEnd = Math.min(n - 1, Math.floor(tyMax - 1e-9));

    // Bound per-patch MVT fan-out to at most 2x2 tiles to avoid main-thread spikes on large worlds.
    while ((xEnd - xStart + 1) * (yEnd - yStart + 1) > 4 && z > state.minZoom) {
      z--;
      n = 2 ** z;
      txMin = lngToTile(minX / METERS_PER_DEGREE, n);
      txMax = lngToTile(maxX / METERS_PER_DEGREE, n);
      tyMin = latToTile(maxY / METERS_PER_DEGREE, n);
      tyMax = latToTile(minY / METERS_PER_DEGREE, n);
      xStart = Math.max(0, Math.floor(txMin));
      xEnd = Math.min(n - 1, Math.floor(txMax - 1e-9));
      yStart = Math.max(0, Math.floor(tyMin));
      yEnd = Math.min(n - 1, Math.floor(tyMax - 1e-9));
    }

    const spanX = Math.max(1e-9, txMax - txMin);
    const spanY = Math.max(1e-9, tyMax - tyMin);

    const jobs: Array<
      Promise<{
        layers: Awaited<ReturnType<typeof decodeMvtTile>>;
        dx: number;
        dy: number;
        dw: number;
        dh: number;
      } | null>
    > = [];

    for (let tx = xStart; tx <= xEnd; tx++) {
      for (let ty = yStart; ty <= yEnd; ty++) {
        jobs.push(
          (async () => {
            let srcZ = z;
            let srcX = tx;
            let srcY = ty;
            let layers = await this.fetchMvtTile(state, srcZ, srcX, srcY, gen);
            while (!layers && srcZ > state.minZoom && !this.disposed && gen === this.generation) {
              srcZ--;
              srcX = Math.floor(srcX / 2);
              srcY = Math.floor(srcY / 2);
              layers = await this.fetchMvtTile(state, srcZ, srcX, srcY, gen);
            }
            if (!layers || this.disposed || gen !== this.generation) return null;
            const scale = 2 ** (z - srcZ);
            const tileSpanX = scale / spanX;
            const tileSpanY = scale / spanY;
            return {
              layers,
              dx: ((srcX * scale - txMin) / spanX) * outSize,
              dy: ((srcY * scale - tyMin) / spanY) * outSize,
              dw: tileSpanX * outSize,
              dh: tileSpanY * outSize,
            };
          })(),
        );
      }
    }

    const tiles = await Promise.all(jobs);
    if (this.disposed || gen !== this.generation) return false;

    let drew = false;
    for (const t of tiles) {
      if (!t) continue;
      drawMvtTileOntoCanvas(ctx, t.layers, this.config.mode, t.dx, t.dy, t.dw, t.dh);
      drew = true;
    }
    return drew;
  }

  /**
   * Composite the active OCAP map style covering `[minX, maxX] x [minY, maxY]`
   * onto a canvas of size `outSize x outSize` with exact Mercator alignment.
   */
  async renderPatchTexture(
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    outSize = 512,
  ): Promise<PatchImageryResult | null> {
    if (this.disposed) return null;
    const gen = this.generation;
    if (!this.rasterArchive && !this.featuresArchive) return null;

    const canvas = document.createElement("canvas");
    canvas.width = outSize;
    canvas.height = outSize;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;

    ctx.fillStyle = styleBackgroundColor(this.config.mode);
    ctx.fillRect(0, 0, outSize, outSize);

    let drewAny = false;
    let usedFallback = false;
    let usedZoom = 12;

    if (this.rasterArchive) {
      const r = await this.drawRasterLayer(
        ctx,
        this.rasterArchive,
        minX,
        minY,
        maxX,
        maxY,
        outSize,
        this.config.rasterTilePx,
        gen,
      );
      if (r.drew) drewAny = true;
      usedFallback = r.fallback;
      usedZoom = r.zoom;
    }

    if (this.hillshadeArchive && !this.disposed && gen === this.generation) {
      const alpha = this.config.mode === "topo" ? 0.25 : 0.48;
      await this.drawRasterLayer(
        ctx,
        this.hillshadeArchive,
        minX,
        minY,
        maxX,
        maxY,
        outSize,
        256,
        gen,
        alpha,
        "multiply",
      );
    }

    const needVectors =
      this.config.mode !== "satellite" || maxX - minX <= 2600;
    if (needVectors && this.featuresArchive && !this.disposed && gen === this.generation) {
      const drewVec = await this.drawVectorLayer(
        ctx,
        this.featuresArchive,
        minX,
        minY,
        maxX,
        maxY,
        outSize,
        gen,
      );
      if (drewVec) drewAny = true;
    }

    // For pure vector styles (Topo / Topo Dark), always return the styled canvas
    // even on sparse patches with no overlapping vector features.
    const isVectorStyle = this.config.mode === "topo" || this.config.mode === "topo-dark";
    if (this.disposed || gen !== this.generation || (!drewAny && !isVectorStyle)) {
      return null;
    }
    return { canvas, zoom: usedZoom, fallback: usedFallback };
  }

  clearCache(): void {
    for (const bmp of this.tileCache.values()) {
      try {
        bmp.close();
      } catch {
        // Ignore already-closed bitmaps.
      }
    }
    this.tileCache.clear();
    this.inflightBitmap.clear();
    this.mvtCache.clear();
    this.inflightMvt.clear();
  }

  dispose(): void {
    this.disposed = true;
    this.generation++;
    this.clearCache();
    this.rasterArchive = null;
    this.hillshadeArchive = null;
    this.featuresArchive = null;
  }
}
