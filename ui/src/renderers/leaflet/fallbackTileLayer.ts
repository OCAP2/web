import L from "leaflet";

/** How many zooms below a missing tile to look; each one asks for 4x the tiles. */
const MAX_FINER_LEVELS = 2;

/** Cells per side used to track which parts of a missing tile are painted. */
const CELLS = 2 ** MAX_FINER_LEVELS;

/** Another style of the same world. */
export interface StandIn {
  url: string;
  /**
   * SVG feColorMatrix values that turn this style's colours into the layer's.
   * A converted style blends in, so it is used as readily as the layer's own.
   */
  colorMatrix?: string;
}

export interface FallbackTileLayerOptions extends L.GridLayerOptions {
  /** Other styles that may paint a missing tile, best match first. */
  standIns?: StandIn[];
  label?: string;
}

/**
 * Turns dark topo tiles into light ones for worlds whose map.json has no
 * `worldNameOriginal`. Fitted to tiles published in both styles: open ground,
 * forest and buildings come out exact, roads darker. Worlds with that field
 * use another palette, for which no such matrix keeps the roads readable.
 */
export const DARK_TO_LIGHT_TOPO = [
  "2.496 -1.155 -3.39 0 1.12",
  "1.454 -0.245 -3.257 0 1.12",
  "1.383 -1.089 -2.343 0 1.12",
  "0 0 0 1 0",
].join(" ");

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
 * of a style that looks the same, then from the other styles. Nothing extra is
 * requested for a world whose tiles all load.
 */
export class FallbackTileLayer extends L.GridLayer {
  declare options: FallbackTileLayerOptions;
  readonly _url: string;
  private readonly own: StandIn;
  /** Styles tried together, by zoom distance, before moving to the next group. */
  private readonly groups: StandIn[][];
  private readonly filterIds = new Map<StandIn, string>();
  private filterDefs: SVGSVGElement | null = null;
  private readonly available = new Map<string, Promise<boolean>>();
  private readonly unloaded = new WeakSet<HTMLElement>();

  constructor(url: string, options: FallbackTileLayerOptions = {}) {
    super(options);
    this._url = url;
    this.own = { url };
    const standIns = options.standIns ?? [];
    const converted = standIns.filter((source) => source.colorMatrix);
    this.groups = [
      [this.own, ...converted],
      ...standIns.filter((source) => !source.colorMatrix).map((source) => [source]),
    ];
    converted.forEach((source, i) => this.filterIds.set(source, `ocap-tile-colors-${L.Util.stamp(this)}-${i}`));
    this.on("tileunload", (e: L.TileEvent) => {
      this.unloaded.add(e.tile);
      // Dropping the source cancels downloads the view no longer needs.
      for (const img of e.tile.querySelectorAll("img")) img.src = L.Util.emptyImageUrl;
    });
  }

  onAdd(map: L.Map): this {
    if (this.filterIds.size > 0) {
      this.filterDefs = this.createFilters();
      map.getContainer().appendChild(this.filterDefs);
    }
    return super.onAdd(map);
  }

  onRemove(map: L.Map): this {
    this.filterDefs?.remove();
    this.filterDefs = null;
    return super.onRemove(map);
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
      const found = await Promise.all(wanted.map((patch) => this.isAvailable(patch.url)));
      if (this.unloaded.has(tile)) return painted;
      wanted.forEach((patch, i) => {
        if (!found[i]) return;
        // Earlier sources match better, so later ones go underneath them.
        tile.prepend(this.createPatch(patch));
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

  /** Neighbouring gaps share the same coarse tiles, so each is probed once. */
  private isAvailable(url: string): Promise<boolean> {
    let result = this.available.get(url);
    if (!result) {
      result = new Promise((resolve) => {
        const probe = new Image();
        probe.onload = () => resolve(true);
        probe.onerror = () => resolve(false);
        probe.src = url;
      });
      this.available.set(url, result);
    }
    return result;
  }

  /**
   * The filter goes on a box no larger than the visible part: filtering a
   * coarse tile scaled up many times would process all of its hidden area.
   */
  private createPatch(patch: Patch): HTMLElement {
    const filterId = this.filterIds.get(patch.source);
    if (!filterId) return this.createImage(patch);
    const { x: width, y: height } = this.getTileSize();
    const coarse = patch.size > 1;
    const box = document.createElement("div");
    box.style.position = "absolute";
    box.style.overflow = "hidden";
    box.style.left = `${coarse ? 0 : patch.left * width}px`;
    box.style.top = `${coarse ? 0 : patch.top * height}px`;
    box.style.width = `${Math.min(1, patch.size) * width}px`;
    box.style.height = `${Math.min(1, patch.size) * height}px`;
    box.style.filter = `url("#${filterId}")`;
    box.appendChild(this.createImage(coarse ? patch : { ...patch, left: 0, top: 0 }));
    return box;
  }

  private createFilters(): SVGSVGElement {
    const svg = L.SVG.create("svg") as SVGSVGElement;
    // Not display:none, which disables the filters inside it in some browsers.
    svg.setAttribute("width", "0");
    svg.setAttribute("height", "0");
    svg.style.position = "absolute";
    for (const [source, id] of this.filterIds) {
      const filter = L.SVG.create("filter");
      filter.setAttribute("id", id);
      filter.setAttribute("color-interpolation-filters", "sRGB");
      const matrix = L.SVG.create("feColorMatrix");
      matrix.setAttribute("type", "matrix");
      matrix.setAttribute("values", source.colorMatrix!);
      filter.appendChild(matrix);
      svg.appendChild(filter);
    }
    return svg;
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
