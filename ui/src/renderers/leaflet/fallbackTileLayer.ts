import L from "leaflet";
import { readTile, type Pixels, type TileArt, type TileReader } from "./tilePixels";

/** How many zooms below a missing tile to look; each one asks for 4x the tiles. */
const MAX_FINER_LEVELS = 2;

/** Cells per side used to track which parts of a missing tile are painted. */
const CELLS = 2 ** MAX_FINER_LEVELS;

/** Tiles kept ready for neighbouring gaps, up to about two megabytes each. */
const MAX_KEPT_TILES = 32;

/**
 * Pixels of the neighbouring tiles read along with an enlarged tile, so that
 * what crosses its edge comes out the same on both sides. As far as a pixel can
 * affect others when a tile is redrawn.
 */
const NEIGHBOUR_MARGIN = 24;

/** Limit the time an available tile waits for optional detail along its edges. */
const NEIGHBOUR_WAIT_MS = 150;

/** Another style of the same world. */
export interface StandIn {
  url: string;
  /**
   * Draws this style in the look of the layer. It blends in then, so it is used
   * as readily as the layer's own.
   */
  convert?: TileReader;
  /** How many zooms further away this style counts as, for a less exact match. */
  handicap?: number;
}

export interface FallbackTileLayerOptions extends L.GridLayerOptions {
  /** Other styles that may paint a missing tile, best match first. */
  standIns?: StandIn[];
  /** Draws the layer's own tiles when they are enlarged to fill a gap. */
  reader?: TileReader;
  label?: string;
}

/** One image that can paint a missing tile, in fractions of that tile. */
interface Patch {
  source: StandIn;
  url: string;
  left: number;
  top: number;
  size: number;
  /** Tile coordinates of the image. */
  coords: TileCoords;
}

interface TileCoords {
  x: number;
  y: number;
  z: number;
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
  private readonly art = new Map<string, Promise<TileArt | null>>();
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
    const url = tileUrl(this._url, coords);
    const img = this.createImage({ source: this.own, url, left: 0, top: 0, size: 1, coords });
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
      const options = levels.flatMap((level) => group.map((source) => ({
        level, source, distance: Math.abs(level - z) + (source.handicap ?? 0),
      })));
      options.sort((a, b) => a.distance - b.distance);
      for (const { level, source } of options) {
        if (source === this.own && level === z) continue;
        if (level <= z) {
          const span = 2 ** (z - level);
          const coords = { x: Math.floor(x / span), y: Math.floor(y / span), z: level };
          yield [{
            source,
            coords,
            url: tileUrl(source.url, coords),
            left: -(x % span),
            top: -(y % span),
            size: span,
          }];
        } else {
          const parts = 2 ** (level - z);
          yield Array.from({ length: parts * parts }, (_, i) => {
            const col = i % parts;
            const row = Math.floor(i / parts);
            const coords = { x: x * parts + col, y: y * parts + row, z: level };
            return {
              source,
              coords,
              url: tileUrl(source.url, coords),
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
    const reader = patch.source === this.own ? this.options.reader : convert;
    try {
      const art = await this.readArt(patch, reader ?? readTile);
      const canvas = art && this.createCanvas(patch, art);
      if (canvas) return canvas;
    } catch {
      // Canvas allocation or writing can fail even after the image was read.
      // Leave this patch to the image fallback or the next available source.
    }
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

  /** A tile in the look of the layer, or null when its pixels cannot be read. */
  private readArt(patch: Patch, read: TileReader): Promise<TileArt | null> {
    // At its own size a tile meets its neighbours as it was published.
    const enlarged = patch.size > 1;
    const key = `${enlarged}:${patch.url}`;
    let result = this.art.get(key);
    if (result) {
      // Map order is age: put it back as the newest.
      this.art.delete(key);
    } else {
      result = enlarged ? this.readEnlarged(patch, read) : loadImage(patch.url, true).then((img) => {
        const pixels = img && imagePixels(img, [], 0);
        return pixels && read(pixels);
      });
      if (this.art.size >= MAX_KEPT_TILES) this.art.delete(this.art.keys().next().value!);
    }
    this.art.set(key, result);
    return result;
  }

  /** Reads a tile together with the edges of the tiles around it. */
  private async readEnlarged({ url, source, coords }: Patch, read: TileReader): Promise<TileArt | null> {
    const img = await loadImage(url, true);
    if (!img) return null;
    const { x, y, z } = coords;
    const neighbours = await Promise.all(AROUND.map(({ dx, dy }) => {
      const beside = { x: x + dx, y: y + dy, z };
      if (Math.min(beside.x, beside.y) < 0 || Math.max(beside.x, beside.y) >= 2 ** z) return null;
      // Optional neighbours must neither delay the available image indefinitely
      // nor cache a timed-out request as unavailable for later source searches.
      return loadImage(tileUrl(source.url, beside), true, NEIGHBOUR_WAIT_MS);
    }));
    const pixels = imagePixels(img, neighbours, NEIGHBOUR_MARGIN);
    if (!pixels) return null;
    const art = read(pixels);
    const inner = 1 - (2 * NEIGHBOUR_MARGIN) / pixels.width;
    const edge = NEIGHBOUR_MARGIN / pixels.width;
    return {
      whole: art.whole,
      part: (region, outSize, detail) => art.part(
        { x: edge + region.x * inner, y: edge + region.y * inner, size: region.size * inner }, outSize, detail,
      ),
    };
  }

  /** Draws the visible part of a patch. */
  private createCanvas({ left, top, size, coords: { z: zoom } }: Patch, art: TileArt): HTMLCanvasElement | null {
    const { x: width, y: height } = this.getTileSize();
    const density = Math.min(2, Math.ceil(window.devicePixelRatio));
    const closest = this.options.maxNativeZoom ?? zoom;
    const shown = size > 1
      ? art.part({ x: -left / size, y: -top / size, size: 1 / size }, width * density, 2 ** (closest - zoom))
      : art.whole();
    const canvas = document.createElement("canvas");
    canvas.width = shown.width;
    canvas.height = shown.height;
    canvas.style.position = "absolute";
    canvas.style.left = `${Math.max(0, left) * width}px`;
    canvas.style.top = `${Math.max(0, top) * height}px`;
    canvas.style.width = `${Math.min(1, size) * width}px`;
    canvas.style.height = `${Math.min(1, size) * height}px`;
    const context = canvas.getContext("2d");
    if (!context) return null;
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
function loadImage(url: string, readable: boolean, timeoutMs?: number): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    if (readable) img.crossOrigin = "anonymous";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (image: HTMLImageElement | null) => {
      clearTimeout(timer);
      img.onload = img.onerror = null;
      resolve(image);
    };
    img.onload = () => finish(img);
    img.onerror = () => finish(null);
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        finish(null);
        img.src = L.Util.emptyImageUrl;
      }, timeoutMs);
    }
    img.src = url;
  });
}

/** Where the tiles around a tile are. */
const AROUND = [-1, 0, 1].flatMap((dy) => [-1, 0, 1].map((dx) => ({ dx, dy }))).filter(({ dx, dy }) => dx !== 0 || dy !== 0);

/**
 * Pixels of a tile with `margin` pixels of the ones around it, in the order of
 * AROUND. The tile's own edge is repeated where there is no neighbour.
 */
function imagePixels(img: HTMLImageElement, neighbours: Array<HTMLImageElement | null>, margin: number): Pixels | null {
  const { naturalWidth: width, naturalHeight: height } = img;
  const canvas = document.createElement("canvas");
  canvas.width = width + 2 * margin;
  canvas.height = height + 2 * margin;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  try {
    context!.imageSmoothingEnabled = false;
    context!.drawImage(img, margin, margin);
    neighbours.forEach((neighbour, i) => {
      const { dx, dy } = AROUND[i]!;
      const [fromX, spanX, toX, sizeX] = strip(dx, width, margin, neighbour !== null);
      const [fromY, spanY, toY, sizeY] = strip(dy, height, margin, neighbour !== null);
      context!.drawImage(neighbour ?? img, fromX, fromY, spanX, spanY, toX, toY, sizeX, sizeY);
    });
    return context!.getImageData(0, 0, canvas.width, canvas.height);
  } catch {
    // Privacy settings can turn canvas reading off.
    return null;
  }
}

/**
 * Along one axis, what to copy to the margin on one side of a tile: the near
 * edge of the neighbour there, or the outermost pixel of the tile itself.
 */
function strip(side: number, length: number, margin: number, neighbour: boolean): [from: number, span: number, to: number, size: number] {
  if (side === 0) return [0, length, margin, length];
  const to = side < 0 ? 0 : margin + length;
  if (neighbour) return [side < 0 ? length - margin : 0, margin, to, margin];
  return [side < 0 ? 0 : length - 1, 1, to, margin];
}

function tileUrl(template: string, { x, y, z }: TileCoords): string {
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
