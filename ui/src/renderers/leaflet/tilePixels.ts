import { drawTopo, findTopoFeatures, isOpaqueLandPixel, REDRAW_DETAIL, type TopoFeatures } from "./topoRedraw";

/** RGBA pixels of a map tile. */
export interface Pixels {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

/** Turns the pixels of one map style into the colours of another. */
type PixelConverter = (tile: Pixels) => Pixels;

/** A tile that is ready to be drawn at any size. */
export interface TileArt {
  /** The whole tile at its own size. */
  whole(): Pixels;
  /**
   * Part of the tile, enlarged to a square of `outSize` pixels. `detail` is how
   * many pixels of the closest zoom fit along one pixel of the tile.
   */
  part(region: Region, outSize: number, detail: number): Pixels;
}

/** Reads a tile of one style to draw it in the look of another. */
export type TileReader = (tile: Pixels) => TileArt;

/** The part of a tile to enlarge, in fractions of the tile. */
export interface Region {
  x: number;
  y: number;
  size: number;
}

type Rgb = readonly [number, number, number];

/** Topo relief is topo multiplied by a gray shade; this is the shade of level ground. */
const LEVEL_SHADE = 0.7;

/** Furthest a dark feature may be from the open ground around it, in pixels. */
const SHADE_RADIUS = 6;

/** The same for thin gray lines. */
const LINE_RADIUS = 1;

/** Matching colours of tiles published in both topo styles, light then dark. */
const TOPO_COLORS: ReadonlyArray<readonly [light: Rgb, dark: Rgb]> = [
  [[255, 255, 255], [15, 15, 15]], // open ground
  [[204, 230, 153], [104, 140, 53]], // forest
  [[129, 129, 129], [77, 77, 77]], // buildings
  [[240, 176, 51], [240, 176, 51]], // main roads
  [[209, 186, 148], [209, 186, 148]], // roads
  // The rest are the blends found along outlines, roads and contours.
  [[219, 203, 171], [161, 144, 115]],
  [[166, 223, 103], [59, 110, 8]],
  [[135, 214, 52], [81, 157, 4]],
  [[228, 218, 193], [112, 101, 82]],
  [[147, 139, 110], [33, 24, 8]],
  [[200, 195, 173], [25, 21, 13]],
  [[238, 234, 216], [64, 58, 49]],
  [[191, 193, 182], [46, 46, 46]],
  [[232, 234, 225], [30, 30, 30]],
  [[214, 238, 180], [26, 39, 13]],
  [[198, 233, 154], [37, 62, 11]],
];

const darkToLightTopo = colorTable(TOPO_COLORS.map(([light, dark]) => [dark, light]));
const lightToDarkTopo = colorTable(TOPO_COLORS);

/** Styles that are the same drawing in different colours. */
export type TopoStyle = "light" | "dark" | "relief";

/** Draws a tile of any style in its own look. */
export const readTile: TileReader = (tile) => ({
  whole: () => tile,
  part: (region, outSize) => enlarge(tile, region, outSize),
});

/**
 * Draws topo tiles in the look of another topo style, by way of light topo, and
 * redraws the features of those two zooms out. Dark topo is not redrawn: its
 * thin lines are too close in colour to tell apart.
 *
 * Fitted to tiles published in all three styles. Only for worlds whose map.json
 * has no `worldNameOriginal`; the others are drawn in another palette.
 */
export function topoReader(from: TopoStyle, to: TopoStyle): TileReader {
  // Going by way of light topo and back would only lose the shade and colours.
  if (from === to && from !== "light") return readTile;
  const toLight = { light: null, dark: darkToLightTopo, relief: reliefToLightTopo }[from];
  const fromLight = { light: null, dark: lightToDarkTopo, relief: lightTopoToRelief }[to];
  const finish = (light: Pixels) => (fromLight ? fromLight(light) : light);
  return (tile) => {
    const light = toLight ? toLight(tile) : tile;
    // Convert before interpolating a translucent edge, so its visible colours
    // come from the same palette as the opaque area next to it.
    const transparentSource = containsTransparency(light) ? finish(light) : null;
    let features: TopoFeatures | null | undefined;
    return {
      whole: () => transparentSource ?? finish(light),
      part(region, outSize, detail) {
        if (transparentSource) return enlarge(transparentSource, region, outSize);
        if (from !== "dark" && detail === REDRAW_DETAIL) {
          if (features === undefined) features = findTopoFeatures(light);
          if (features) return finish(drawTopo(features, region, outSize));
        }
        return finish(enlarge(light, region, outSize));
      },
    };
  };
}

function containsTransparency({ data }: Pixels): boolean {
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] !== 255) return true;
  }
  return false;
}

/** Gives light topo the brightness of topo relief on level ground. */
function lightTopoToRelief({ data, width, height }: Pixels): Pixels {
  const out = new Uint8ClampedArray(data);
  for (let i = 0; i < out.length; i += 4) {
    if (!isOpaqueLandPixel(data, i)) continue;
    for (let c = 0; c < 3; c++) out[i + c] = data[i + c]! * LEVEL_SHADE;
  }
  return { data: out, width, height };
}

/**
 * Turns topo relief into light topo by dividing the shade out.
 *
 * The shade is read from open ground and forest, whose topo colours are known,
 * and carried over to the darker features between them.
 */
function reliefToLightTopo(tile: Pixels): Pixels {
  const { data, width, height } = tile;
  const count = width * height;
  const level = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const g = data[i * 4 + 1]!;
    // Forest is (204, 230, 153): this lifts its green to the 255 of open ground.
    level[i] = g + 0.325 * Math.max(0, g - data[i * 4 + 2]!);
  }
  // Closing removes anything darker than its surroundings and up to the radius wide.
  const closed = (radius: number) => smallest(largest(level, width, height, radius), width, height, radius);
  const ground = closed(SHADE_RADIUS);
  const beside = closed(LINE_RADIUS);

  const isGround = new Float32Array(count);
  const groundLevel = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    if (!isOpaqueLandPixel(data, i * 4)) continue;
    const r = data[i * 4]!, g = data[i * 4 + 1]!, b = data[i * 4 + 2]!;
    const forest = Math.abs(r - 0.887 * g) <= 2 && Math.abs(b - 0.665 * g) <= 2;
    const gray = Math.max(r, g, b) - Math.min(r, g, b) <= 1;
    // Buildings are gray too, but half as bright as open ground. A power line is
    // only a little darker, but unlike a slope it has brighter ground right beside it.
    if (forest || (gray && level[i]! >= ground[i]! * 0.8 && level[i]! >= beside[i]! * 0.97)) {
      isGround[i] = 1;
      groundLevel[i] = level[i]!;
    }
  }
  const near = boxSum(isGround, width, height, SHADE_RADIUS);
  const nearLevel = boxSum(groundLevel, width, height, SHADE_RADIUS);

  const out = new Uint8ClampedArray(data);
  for (let i = 0; i < count; i++) {
    if (!isOpaqueLandPixel(data, i * 4)) continue;
    const around = near[i]! > 0 ? nearLevel[i]! / near[i]! : ground[i]!;
    const shade = isGround[i] ? level[i]! : Math.max(level[i]!, around);
    const gain = 255 / Math.max(1, shade);
    for (let c = 0; c < 3; c++) out[i * 4 + c] = data[i * 4 + c]! * gain;
  }
  return { data: out, width, height };
}

/**
 * Enlarges part of a tile to a square of `outSize` pixels with crisp edges.
 *
 * Plain interpolation spreads an edge over a whole source pixel, which blurs
 * line work. Each result is pushed toward the darkest or brightest colour next
 * to it instead, so edges stay narrow and flat areas are left as they are.
 */
export function enlarge(tile: Pixels, region: Region, outSize: number): Pixels {
  const cols = sampling(region.x * tile.width, region.size * tile.width, outSize);
  const rows = sampling(region.y * tile.height, region.size * tile.height, outSize);
  const { planes, width, height } = crop(tile, cols, rows);
  // Use one interpolation method across all parts of the same source tile.
  if (containsTransparency(tile)) return enlargeTransparent(planes, width, cols, rows, outSize);
  const low = planes.map((plane) => smallest(plane, width, height, 1));
  const high = planes.map((plane) => largest(plane, width, height, 1));

  const data = new Uint8ClampedArray(outSize * outSize * 4);
  for (let y = 0, o = 0; y < outSize; y++) {
    const { cell: cy, t: ty, weights: wy } = rows.points[y]!;
    for (let x = 0; x < outSize; x++, o += 4) {
      const { cell: cx, t: tx, weights: wx } = cols.points[x]!;
      const at = cy * width + cx;
      for (let c = 0; c < 4; c++) {
        const lo = bilinear(low[c]!, at, width, tx, ty);
        const range = bilinear(high[c]!, at, width, tx, ty) - lo;
        if (range < 1) {
          data[o + c] = lo;
          continue;
        }
        let value = 0;
        for (let j = 0; j < 4; j++) {
          const row = at + (j - 1) * width;
          const plane = planes[c]!;
          value += wy[j]! * (
            wx[0]! * plane[row - 1]! + wx[1]! * plane[row]! + wx[2]! * plane[row + 1]! + wx[3]! * plane[row + 2]!
          );
        }
        const position = Math.min(1, Math.max(0, ((value - lo) / range - 0.5) * 2 + 0.5));
        data[o + c] = lo + position * range;
      }
    }
  }
  return { data, width: outSize, height: outSize };
}

/**
 * Interpolate premultiplied colours and alpha together, avoiding dark or light
 * halos from transparent pixels and the ringing of independent sharpening.
 */
function enlargeTransparent(planes: Float32Array[], width: number, cols: Sampling, rows: Sampling, outSize: number): Pixels {
  const data = new Uint8ClampedArray(outSize * outSize * 4);
  for (let y = 0, o = 0; y < outSize; y++) {
    const { cell: cy, t: ty } = rows.points[y]!;
    for (let x = 0; x < outSize; x++, o += 4) {
      const { cell: cx, t: tx } = cols.points[x]!;
      const at = cy * width + cx;
      const alpha = bilinear(planes[3]!, at, width, tx, ty);
      data[o + 3] = alpha;
      if (data[o + 3] === 0) continue;
      for (let c = 0; c < 3; c++) {
        data[o + c] = bilinear(planes[c]!, at, width, tx, ty) * 255 / alpha;
      }
    }
  }
  return { data, width: outSize, height: outSize };
}

/** Source pixels kept around a crop: what the interpolation and its limits reach. */
const MARGIN = 2;

interface Sampling {
  /** First source pixel of the crop, and how many it has. */
  start: number;
  length: number;
  points: Array<{ cell: number; t: number; weights: number[] }>;
}

/** Where each output pixel falls between source pixels, along one axis. */
function sampling(from: number, span: number, outSize: number): Sampling {
  const start = Math.floor(from - 0.5) - MARGIN;
  const points = Array.from({ length: outSize }, (_, i) => {
    const position = from + ((i + 0.5) * span) / outSize - 0.5;
    const cell = Math.floor(position);
    const t = position - cell;
    return { cell: cell - start, t, weights: cubicWeights(t) };
  });
  return { start, length: points[outSize - 1]!.cell + 2 + MARGIN, points };
}

/** Catmull-Rom weights of the four pixels around a position. */
function cubicWeights(t: number): number[] {
  return [
    ((2 - t) * t - 1) * t / 2,
    ((3 * t - 5) * t * t + 2) / 2,
    (((4 - 3 * t) * t + 1) * t) / 2,
    ((t - 1) * t * t) / 2,
  ];
}

/** Splits the needed pixels into premultiplied channels, repeating the tile's edge outside it. */
function crop(tile: Pixels, cols: Sampling, rows: Sampling) {
  const { length: width } = cols;
  const { length: height } = rows;
  const planes = [0, 1, 2, 3].map(() => new Float32Array(width * height));
  for (let y = 0; y < height; y++) {
    const sy = clampIndex(rows.start + y, tile.height);
    for (let x = 0; x < width; x++) {
      const from = (sy * tile.width + clampIndex(cols.start + x, tile.width)) * 4;
      const at = y * width + x;
      const alpha = tile.data[from + 3]!;
      planes[3]![at] = alpha;
      for (let c = 0; c < 3; c++) planes[c]![at] = tile.data[from + c]! * alpha / 255;
    }
  }
  return { planes, width, height };
}

function bilinear(plane: Float32Array, at: number, width: number, tx: number, ty: number): number {
  const top = plane[at]! + (plane[at + 1]! - plane[at]!) * tx;
  const bottom = plane[at + width]! + (plane[at + width + 1]! - plane[at + width]!) * tx;
  return top + (bottom - top) * ty;
}

function clampIndex(i: number, length: number): number {
  return Math.min(length - 1, Math.max(0, i));
}

/** Largest value within a square around every pixel. */
function largest(plane: Float32Array, width: number, height: number, radius: number): Float32Array {
  return alongBothAxes(plane, width, height, (line, out) => {
    // Position of the largest value in the window; searched again once it leaves.
    let best = -1;
    for (let i = 0; i < line.length; i++) {
      const end = Math.min(line.length - 1, i + radius);
      if (best < i - radius || best < 0) {
        best = Math.max(0, i - radius);
        for (let j = best + 1; j <= end; j++) if (line[j]! >= line[best]!) best = j;
      } else if (line[end]! >= line[best]!) {
        best = end;
      }
      out[i] = line[best]!;
    }
  });
}

/** Smallest value within a square around every pixel. */
function smallest(plane: Float32Array, width: number, height: number, radius: number): Float32Array {
  return largest(plane.map((v) => -v), width, height, radius).map((v) => -v);
}

/** Sum of the values within a square around every pixel. */
function boxSum(plane: Float32Array, width: number, height: number, radius: number): Float32Array {
  return alongBothAxes(plane, width, height, (line, out) => {
    let sum = 0;
    for (let i = -radius; i < line.length; i++) {
      if (i + radius < line.length) sum += line[i + radius]!;
      if (i - radius > 0) sum -= line[i - radius - 1]!;
      if (i >= 0) out[i] = sum;
    }
  });
}

/** Applies a one-dimensional filter to every row, then to every column. */
function alongBothAxes(
  plane: Float32Array, width: number, height: number, filter: (line: Float32Array, out: Float32Array) => void,
): Float32Array {
  const across = new Float32Array(plane.length);
  for (let y = 0; y < height; y++) {
    filter(plane.subarray(y * width, (y + 1) * width), across.subarray(y * width, (y + 1) * width));
  }
  const result = new Float32Array(plane.length);
  const line = new Float32Array(height);
  const out = new Float32Array(height);
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) line[y] = across[y * width + x]!;
    filter(line, out);
    for (let y = 0; y < height; y++) result[y * width + x] = out[y]!;
  }
  return result;
}

/** Converts colours by blending the listed ones, the closest counting most. */
function colorTable(entries: ReadonlyArray<readonly [from: Rgb, to: Rgb]>): PixelConverter {
  return ({ data, width, height }) => {
    const out = new Uint8ClampedArray(data);
    // Tiles repeat few colours.
    const known = new Map<number, number[]>();
    for (let i = 0; i < data.length; i += 4) {
      // The colour table describes land features, so keep water and alpha edges.
      if (!isOpaqueLandPixel(data, i)) continue;
      const r = data[i]!, g = data[i + 1]!, b = data[i + 2]!;
      const key = (r << 16) | (g << 8) | b;
      let color = known.get(key);
      if (!color) {
        color = [0, 0, 0];
        let total = 0;
        for (const [from, to] of entries) {
          const distance = (r - from[0]) ** 2 + (g - from[1]) ** 2 + (b - from[2]) ** 2;
          const weight = 1 / (distance + 1) ** 2;
          total += weight;
          for (let c = 0; c < 3; c++) color[c]! += weight * to[c]!;
        }
        for (let c = 0; c < 3; c++) color[c]! /= total;
        known.set(key, color);
      }
      out.set(color, i);
    }
    return { data: out, width, height };
  };
}
