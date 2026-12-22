import L from "leaflet";
import { enlarge, type PixelConverter, type Pixels } from "./tilePixels";

/** How many zooms below a missing tile to look; each one asks for 4x the tiles. */
const MAX_FINER_LEVELS = 2;

/** Cells per side used to track which parts of a missing tile are painted. */
const CELLS = 2 ** MAX_FINER_LEVELS;

/** Converted tiles kept for neighbouring gaps, a quarter of a megabyte each. */
const MAX_KEPT_TILES = 64;

/** Another style of the same world. */
export interface StandIn {
  url: string;
  /**
   * Turns this style's colours into the layer's. A converted style blends in,
   * so it is used as readily as the layer's own.
   */
  convert?: PixelConverter;
}

export interface FallbackTileLayerOptions extends L.GridLayerOptions {
  /** Other styles that may paint a missing tile, best match first. */
  standIns?: StandIn[];
  label?: string;
}

/** One image that can paint a missing tile, in fractions of that tile. */
interface Patch {
  source: StandIn;
  url: string;
  left: number;
  top: number;
  size: number;
}

/**
 * Raster layer that fills missing tiles from what the world does have.
 *
 * Some published worlds lack whole columns of tiles, in different places at
 * each zoom and in each style. A missing tile is painted from the nearest zoom
 * of a style that can be made to look the same, then from the other styles as
 * they are. Nothing extra is requested for a world whose tiles all load.
 */
export class FallbackTileLayer extends L.GridLayer {
  declare options: FallbackTileLayerOptions;
  readonly _url: string;
  private readonly own: StandIn;
  /** Styles tried together, by zoom distance, before moving to the next group. */
  private readonly groups: StandIn[][];
  private readonly available = new Map<string, Promise<boolean>>();
  private readonly pixels = new Map<string, Promise<Pixels | null>>();
  private readonly unloaded = new WeakSet<HTMLElement>();

  constructor(url: string, options: FallbackTileLayerOptions = {}) {
    super(options);
    this._url = url;
    this.own = { url };
    const standIns = options.standIns ?? [];
    // Converted styles are listed again as they are, for when the browser or
    // the tile host does not let the page read their pixels.
    this.groups = [
      [this.own, ...standIns.filter((source) => source.convert)],
      ...standIns.map(({ url: other }) => [{ url: other }]),
    ];
    this.on("tileunload", (e: L.TileEvent) => {
      this.unloaded.add(e.tile);
      // Dropping the source cancels downloads the view no longer needs.
      for (const img of e.tile.querySelectorAll("img")) img.src = L.Util.emptyImageUrl;
    });
  }

  createTile(coords: L.Coords, done: L.DoneCallback): HTMLElement {
    const tile = document.createElement("div");
    tile.style.overflow = "hidden";
    const url = tileUrl(this._url, coords.z, coords.x, coords.y);
    const img = this.createImage({ source: this.own, url, left: 0, top: 0, size: 1 });
    img.onload = () => {
      if (!this.unloaded.has(tile)) done(undefined, tile);
    };
    img.onerror = () => {
      img.remove();
      void this.fill(tile, coords).then((painted) => {
        if (this.unloaded.has(tile)) return;
        done(painted ? undefined : new Error(`no tile covers ${coords.z}/${coords.x}/${coords.y}`), tile);
      });
    };
    tile.appendChild(img);
    return tile;
  }

  /** Paint a missing tile, best source first. Resolves to whether anything was found. */
  private async fill(tile: HTMLElement, coords: L.Coords): Promise<boolean> {
    const open = new Set(Array.from({ length: CELLS * CELLS }, (_, i) => i));
    let painted = false;
    for (const patches of this.sources(coords)) {
      const wanted = patches.filter((patch) => cellsOf(patch).some((cell) => open.has(cell)));
      const found = await Promise.all(wanted.map((patch) => this.createPatch(patch)));
      if (this.unloaded.has(tile)) return painted;
      wanted.forEach((patch, i) => {
        const element = found[i];
        if (!element) return;
        // Earlier sources match better, so later ones go underneath them.
        tile.prepend(element);
        for (const cell of cellsOf(patch)) open.delete(cell);
        painted = true;
      });
      if (open.size === 0) break;
    }
    return painted;
  }

  /** Every place the tile's ground may also exist, as sets of patches. */
  private *sources({ x, y, z }: L.Coords): Generator<Patch[]> {
    const min = this.options.minNativeZoom ?? 0;
    const max = Math.min(this.options.maxNativeZoom ?? z, z + MAX_FINER_LEVELS);
    const levels: number[] = [];
    for (let level = min; level <= max; level++) levels.push(level);
    // Nearest zoom first; between two equally near, the sharper one.
    levels.sort((a, b) => Math.abs(a - z) - Math.abs(b - z) || b - a);

    for (const group of this.groups) {
      for (const [level, source] of levels.flatMap((l) => group.map((s) => [l, s] as const))) {
        if (source === this.own && level === z) continue;
        if (level <= z) {
          const span = 2 ** (z - level);
          yield [{
            source,
            url: tileUrl(source.url, level, Math.floor(x / span), Math.floor(y / span)),
            left: -(x % span),
            top: -(y % span),
            size: span,
          }];
        } else {
          const parts = 2 ** (level - z);
          yield Array.from({ length: parts * parts }, (_, i) => {
            const col = i % parts;
            const row = Math.floor(i / parts);
            return {
              source,
              url: tileUrl(source.url, level, x * parts + col, y * parts + row),
              left: col / parts,
              top: row / parts,
              size: 1 / parts,
            };
          });
        }
      }
    }
  }

  /** The element that paints a patch, or null when its image is missing. */
  private async createPatch(patch: Patch): Promise<HTMLElement | null> {
    const { convert } = patch.source;
    if (!await this.isAvailable(patch.url, convert !== undefined)) return null;
    if (!convert && patch.size <= 1) return this.createImage(patch);
    const pixels = await this.readPixels(patch.url, convert);
    if (pixels) return this.createCanvas(patch, pixels);
    return convert ? null : this.createImage(patch);
  }

  /** Neighbouring gaps share the same coarse tiles, so each is probed once. */
  private isAvailable(url: string, readable: boolean): Promise<boolean> {
    const key = `${readable}:${url}`;
    let result = this.available.get(key);
    if (!result) {
      result = loadImage(url, readable).then((img) => img !== null);
      this.available.set(key, result);
    }
    return result;
  }

  /** A tile's pixels in the layer's colours, or null when they cannot be read. */
  private readPixels(url: string, convert?: PixelConverter): Promise<Pixels | null> {
    let result = this.pixels.get(url);
    if (result) {
      // Map order is age: put it back as the newest.
      this.pixels.delete(url);
    } else {
      result = loadImage(url, true).then((img) => {
        const pixels = img && imagePixels(img);
        return pixels && convert ? convert(pixels) : pixels;
      });
      if (this.pixels.size >= MAX_KEPT_TILES) this.pixels.delete(this.pixels.keys().next().value!);
    }
    this.pixels.set(url, result);
    return result;
  }

  /** Draws the visible part of a patch, sharpened when it is scaled up. */
  private createCanvas({ left, top, size }: Patch, pixels: Pixels): HTMLCanvasElement {
    const { x: width, y: height } = this.getTileSize();
    let shown = pixels;
    if (size > 1) {
      const density = Math.min(2, Math.ceil(window.devicePixelRatio));
      shown = enlarge(pixels, { x: -left / size, y: -top / size, size: 1 / size }, width * density);
    }
    const canvas = document.createElement("canvas");
    canvas.width = shown.width;
    canvas.height = shown.height;
    canvas.style.position = "absolute";
    canvas.style.left = `${Math.max(0, left) * width}px`;
    canvas.style.top = `${Math.max(0, top) * height}px`;
    canvas.style.width = `${Math.min(1, size) * width}px`;
    canvas.style.height = `${Math.min(1, size) * height}px`;
    const context = canvas.getContext("2d")!;
    const image = context.createImageData(shown.width, shown.height);
    image.data.set(shown.data);
    context.putImageData(image, 0, 0);
    return canvas;
  }

  private createImage({ url, left, top, size }: Patch): HTMLImageElement {
    const { x: width, y: height } = this.getTileSize();
    const img = document.createElement("img");
    // Decorative, as in Leaflet's own tile layer.
    img.alt = "";
    img.style.position = "absolute";
    img.style.left = `${left * width}px`;
    img.style.top = `${top * height}px`;
    img.style.width = `${size * width}px`;
    img.style.height = `${size * height}px`;
    img.src = url;
    return img;
  }
}

/** Loads an image, or null. Its pixels can only be read when loaded as readable. */
function loadImage(url: string, readable: boolean): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    if (readable) img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

function imagePixels(img: HTMLImageElement): Pixels | null {
  const canvas = document.createElement("canvas");
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  try {
    context!.drawImage(img, 0, 0);
    return context!.getImageData(0, 0, canvas.width, canvas.height);
  } catch {
    // Privacy settings can turn canvas reading off.
    return null;
  }
}

function tileUrl(template: string, z: number, x: number, y: number): string {
  return L.Util.template(template, { z, x, y });
}

function cellsOf({ left, top, size }: Patch): number[] {
  const cells: number[] = [];
  for (let row = 0; row < CELLS; row++) {
    for (let col = 0; col < CELLS; col++) {
      const x = col / CELLS;
      const y = row / CELLS;
      if (x >= left && x < left + size && y >= top && y < top + size) cells.push(row * CELLS + col);
    }
  }
  return cells;
}
