import type { Pixels, Region } from "./tilePixels";

/**
 * Redraws light topo at a higher zoom than the tile was published for.
 *
 * A coarse tile is the closest zoom averaged down, so the colour of each pixel
 * tells how much forest, road or building it covers. That places edges to a
 * fraction of a pixel, and they can be drawn again as thin as they were.
 *
 * This is for tiles two zooms out, where a road is about one pixel wide. One
 * zoom out its edges are pixels of their own, which are not recognised here.
 */
export const REDRAW_DETAIL = 4;

type Rgb = readonly [number, number, number];

const FOREST: Rgb = [204, 230, 153];
const FOREST_OUTLINE: Rgb = [106, 205, 7];
const CONTOUR: Rgb = [209, 188, 149];
const ROAD_EDGE: Rgb = [45, 32, 12];
const MAIN_ROAD: Rgb = [240, 176, 51];
const ROAD: Rgb = [255, 224, 166];
const WIRE: Rgb = [20, 20, 20];
const TRACK: Rgb = [252, 246, 230];

/** How much darker than open ground a common building is. */
const BUILDING_DARKNESS = 126;

/** Darkness of a power line two zooms out, once evened out. */
const WIRE_HEIGHT = 0.2;

/** Least part of a pixel a building must cover to be told from noise. */
const BUILDING_MIN = 0.22;

/** The same for a power line, which is thinner and darker. */
const WIRE_MIN = 0.08;

/**
 * Smoothed forest cover at the forest's edge. Above one half, because the
 * outline is green too and makes the pixels along it look fully covered.
 */
const FOREST_EDGE = 0.72;

/** Pixels repeated around a tile, so that curves can be read up to its edge. */
const PAD = 3;

/** One kind of feature: how much of it each pixel holds. */
interface Layer {
  /** Padded by PAD on every side. */
  values: Float32Array;
  /** Per pixel, whether the 4x4 pixels read around it differ: 0 unknown, 1 no, 2 yes. */
  varies: Uint8Array;
}

/** A building, as the rectangle with the same area, centre and spread. */
interface Block {
  x: number;
  y: number;
  cos: number;
  sin: number;
  halfLength: number;
  halfWidth: number;
  gray: number;
}

/** The features found in a tile. */
export interface TopoFeatures {
  width: number;
  height: number;
  stride: number;
  forest: Layer;
  /** Green beyond full forest: tree symbols. */
  trees: Layer;
  roads: Layer;
  /** Yellow in the road colour, which tells the kinds of road apart. */
  roadColor: Layer;
  contours: Layer;
  /** Thin dark lines, such as power lines. */
  wires: Layer;
  /** Buildings that are not a plain rectangle. */
  buildings: Layer;
  blocks: Block[];
}

/**
 * The supported land colours have at least as much red as blue. Water and
 * transparent pixels cannot be represented by the land feature layers.
 */
export function isOpaqueLandPixel(data: Uint8ClampedArray, offset: number): boolean {
  return data[offset + 3] === 255 && data[offset]! >= data[offset + 2]!;
}

export function findTopoFeatures({ data, width, height }: Pixels): TopoFeatures | null {
  // Use interpolation for the whole tile if it contains features the redraw
  // cannot represent, preserving their boundaries with the surrounding land.
  for (let i = 0; i < data.length; i += 4) {
    if (!isOpaqueLandPixel(data, i)) return null;
  }
  const count = width * height;
  const plane = () => new Float32Array(count);
  const forest = plane(), trees = plane(), roads = plane(), roadColor = plane(), contours = plane(), dark = plane();
  /** Part of each pixel hidden under roads and buildings. */
  const covered = plane();
  for (let i = 0; i < count; i++) {
    const r = data[i * 4]!, g = data[i * 4 + 1]!, b = data[i * 4 + 2]!;
    // Solve for the green of forest and the yellow of roads, then see how much
    // darkness neither explains.
    const green = Math.max(0, (31 * (g - b) + 58 * (g - r)) / 3895);
    const yellow = Math.max(0, (26 * (g - b) - 77 * (g - r)) / 3895);
    const darkness = Math.max(0, (255 - g - 25 * Math.min(1, green) - 31 * yellow) / BUILDING_DARKNESS);
    // Road edges are dark as well, but never without yellow between them.
    const roadLike = clamp((yellow / Math.max(0.05, darkness) - 0.2) * 5, 0, 1);
    const road = Math.max((darkness / 0.42) * roadLike, yellow / 1.9);
    roads[i] = Math.min(1.2, road);
    roadColor[i] = yellow;
    contours[i] = road > 0.4 ? 0 : clamp(yellow / 0.17, 0, 1.2);
    dark[i] = darkness * (1 - roadLike);
    forest[i] = Math.min(1, green);
    trees[i] = clamp(green - 1, 0, 2);
    covered[i] = Math.min(1, Math.max(dark[i]!, road > 0.4 ? road : 0));
  }
  joinRoadEdges(roads, dark, width, height);
  const wires = takeWires(dark, width, height);
  const { rest, blocks } = findBlocks(dark, width, height);
  const layer = (values: Float32Array) => pad(values, width, height);
  return {
    width, height, stride: width + 2 * PAD, blocks,
    forest: layer(uncover(forest, covered, width, height)),
    trees: layer(trees), buildings: layer(rest),
    roads: layer(smooth(roads, width, height)), roadColor: layer(smooth(roadColor, width, height)),
    contours: layer(smooth(contours, width, height)), wires: layer(smooth(wires, width, height)),
  };
}

/** Gives pixels that hold only the dark edge of a road to the road beside them. */
function joinRoadEdges(roads: Float32Array, dark: Float32Array, width: number, height: number) {
  const nearRoad = roads.slice();
  dark.forEach((value, i) => {
    if (value === 0 || value > 0.5) return;
    if (mostAround(nearRoad, width, height, i) < 0.6) return;
    roads[i] = Math.min(1.2, roads[i]! + value);
    dark[i] = 0;
  });
}

/** Largest value of a pixel and the eight around it. */
function mostAround(values: Float32Array, width: number, height: number, i: number): number {
  const x = i % width;
  const y = Math.floor(i / width);
  let most = 0;
  for (let v = Math.max(0, y - 1); v <= Math.min(height - 1, y + 1); v++) {
    for (let u = Math.max(0, x - 1); u <= Math.min(width - 1, x + 1); u++) most = Math.max(most, values[v * width + u]!);
  }
  return most;
}

/** Continues the forest under roads and buildings, from what shows around them. */
function uncover(forest: Float32Array, covered: Float32Array, width: number, height: number): Float32Array {
  return forest.map((own, i) => {
    if (covered[i]! < 0.15) return own;
    const x = i % width;
    const y = Math.floor(i / width);
    let shown = 0;
    let total = 0;
    for (let v = Math.max(0, y - 2); v <= Math.min(height - 1, y + 2); v++) {
      for (let u = Math.max(0, x - 2); u <= Math.min(width - 1, x + 2); u++) {
        const j = v * width + u;
        const weight = 1 / (1 + (u - x) ** 2 + (v - y) ** 2);
        shown += forest[j]! * weight;
        total += (1 - covered[j]!) * weight;
      }
    }
    return total > 0 ? Math.min(1, Math.max(own, shown / total)) : own;
  });
}

/** Evens out the zigzag of thin lines, which would show in their traced centre. */
function smooth(values: Float32Array, width: number, height: number): Float32Array {
  const across = values.map((value, i) => {
    const x = i % width;
    return (values[x > 0 ? i - 1 : i]! + 2 * value + values[x < width - 1 ? i + 1 : i]!) / 4;
  });
  return across.map((value, i) => {
    const y = Math.floor(i / width);
    return (across[y > 0 ? i - width : i]! + 2 * value + across[y < height - 1 ? i + width : i]!) / 4;
  });
}

/** Moves long thin lines out of the dark layer, where they would become buildings. */
function takeWires(dark: Float32Array, width: number, height: number): Float32Array {
  const wires = new Float32Array(dark.length);
  // A pixel that is dark all over is part of a building, and so are those beside it.
  const faint = dark.map((value, i) => (value > 0 && mostAround(dark, width, height, i) < 0.95 ? value : 0));
  const seen = new Uint8Array(dark.length);
  for (let start = 0; start < dark.length; start++) {
    if (seen[start] || faint[start]! < WIRE_MIN) continue;
    const { pixels } = connected(faint, width, height, start, seen, WIRE_MIN, SIDES_AND_CORNERS);
    // Lines are long, and never cover much of a pixel. Several may cross.
    const { area, length } = measure(faint, width, pixels, 1);
    if (length < 12 || area / pixels.length > 0.5) continue;
    for (const i of pixels) {
      wires[i] = dark[i]!;
      dark[i] = 0;
    }
  }
  return wires;
}

/** Splits buildings into rectangles and the rest, whose shape is kept. */
function findBlocks(dark: Float32Array, width: number, height: number): { rest: Float32Array; blocks: Block[] } {
  const rest = new Float32Array(dark.length);
  const blocks: Block[] = [];
  const seen = new Uint8Array(dark.length);
  for (let start = 0; start < dark.length; start++) {
    if (seen[start] || dark[start]! < BUILDING_MIN) continue;
    const { pixels, atEdge } = connected(dark, width, height, start, seen, BUILDING_MIN, SIDES);
    const block = fitBlock(dark, width, pixels);
    // A building cut off by the tile's edge has lost part of its shape.
    if (block && !atEdge) blocks.push(block);
    else for (const i of pixels) rest[i] = dark[i]!;
  }
  return { rest, blocks };
}

const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;
const SIDES_AND_CORNERS = [...SIDES, [1, 1], [1, -1], [-1, 1], [-1, -1]] as const;

/** The pixels joined to one by others of at least `min`, with the fainter ones beside them. */
function connected(
  dark: Float32Array, width: number, height: number, start: number, seen: Uint8Array, min: number,
  neighbours: ReadonlyArray<readonly [number, number]>,
) {
  const pixels = [start];
  let atEdge = false;
  seen[start] = 1;
  for (let next = 0; next < pixels.length; next++) {
    const i = pixels[next]!;
    const x = i % width;
    const y = Math.floor(i / width);
    if (x === 0 || y === 0 || x === width - 1 || y === height - 1) atEdge = true;
    // Fainter pixels belong to the shape but do not lead on to another.
    if (dark[i]! < min) continue;
    for (const [dx, dy] of neighbours) {
      const u = x + dx;
      const v = y + dy;
      const j = v * width + u;
      if (u < 0 || v < 0 || u >= width || v >= height || seen[j] || dark[j]! < 0.03) continue;
      seen[j] = 1;
      pixels.push(j);
    }
  }
  return { pixels, atEdge };
}

/** Size, place and direction of a shape, from how its pixels spread. */
function measure(dark: Float32Array, width: number, pixels: number[], full: number) {
  let area = 0, x = 0, y = 0;
  for (const i of pixels) {
    const part = dark[i]! / full;
    area += part;
    x += part * (i % width);
    y += part * Math.floor(i / width);
  }
  x /= area;
  y /= area;
  let xx = 0, xy = 0, yy = 0;
  for (const i of pixels) {
    const part = dark[i]! / full / area;
    const dx = (i % width) - x;
    const dy = Math.floor(i / width) - y;
    xx += part * dx * dx;
    xy += part * dx * dy;
    yy += part * dy * dy;
  }
  const middle = (xx + yy) / 2;
  const spread = Math.hypot((xx - yy) / 2, xy);
  // A side of length s spreads by s²/12. Averaging into pixels added 1/12.
  const side = (variance: number) => Math.sqrt(Math.max(0.2, 12 * variance - 1));
  return {
    area, x, y, length: side(middle + spread), breadth: side(middle - spread), angle: Math.atan2(2 * xy, xx - yy) / 2,
  };
}

/** The rectangle that spreads like the given pixels, or null when none fits. */
function fitBlock(dark: Float32Array, width: number, pixels: number[]): Block | null {
  const full = pixels.reduce((most, i) => Math.max(most, dark[i]!), 1);
  const { area, x, y, length, breadth, angle } = measure(dark, width, pixels, full);
  const fit = (length * breadth) / area;
  // Few pixels say little about shape, so small buildings are always rectangles.
  if (area > 6 && Math.abs(fit - 1) > 0.3) return null;
  return {
    x: x + 0.5, y: y + 0.5, cos: Math.cos(angle), sin: Math.sin(angle),
    halfLength: length / Math.sqrt(fit) / 2, halfWidth: breadth / Math.sqrt(fit) / 2,
    gray: 255 - BUILDING_DARKNESS * full,
  };
}

/** Draws part of a tile as a square of `outSize` pixels. */
export function drawTopo(topo: TopoFeatures, region: Region, outSize: number): Pixels {
  const { forest, trees, roads, roadColor, contours, wires, buildings } = topo;
  const step = (region.size * topo.width) / outSize;
  const left = region.x * topo.width;
  const top = region.y * topo.height;
  const cols = curvePoints(left, step, outSize);
  const rows = curvePoints(top, step, outSize);
  /** Width of the thinnest lines: a pixel of the closest zoom. */
  const line = 1 / REDRAW_DETAIL;
  const soft = Math.max(step, 0.05);
  /** How much of an output pixel lies within `reach` of something `distance` away. */
  const cover = (distance: number, reach: number) => clamp((reach - distance) / soft + 0.5, 0, 1);

  const data = new Uint8ClampedArray(outSize * outSize * 4);
  const color = [0, 0, 0];
  const blend = (amount: number, to: Rgb) => {
    for (let c = 0; c < 3; c++) color[c]! += (to[c]! - color[c]!) * amount;
  };
  const curve = new Curve(topo.stride);
  for (let y = 0, o = 0; y < outSize; y++) {
    const row = rows[y]!;
    for (let x = 0; x < outSize; x++, o += 4) {
      const col = cols[x]!;
      const at = row.cell * topo.stride + col.cell;
      color.fill(255);

      let inForest = forest.values[at]! > FOREST_EDGE ? 1 : 0;
      let outline = 0;
      if (curve.move(forest, at, col, row)) {
        const above = curve.value() - FOREST_EDGE;
        // Cover changes by less than one per pixel, so the edge is not near.
        const inside = Math.abs(above) > line / 2 + soft ? above : above / Math.max(0.15, curve.slope());
        inForest = cover(-inside, 0);
        outline = cover(Math.abs(inside), line / 2);
      }
      blend(inForest, FOREST);
      if (curve.move(contours, at, col, row) && curve.findRidge()) {
        blend(cover(curve.distance, line / 2) * clamp((curve.height - 0.15) * 4, 0, 1), CONTOUR);
      }
      if (inForest > 0 && outline === 0 && curve.move(trees, at, col, row)) {
        blend(clamp((curve.value() - 0.12) * 0.8, 0, 0.7) * inForest, FOREST_OUTLINE);
      }
      blend(outline, FOREST_OUTLINE);
      if (curve.move(roads, at, col, row) && curve.findRidge()) {
        const { distance, height } = curve;
        const amount = curve.value();
        // Past the end of a road the surface drops, though a ridge is still found.
        const shown = clamp((height - 0.25) * 8, 0, 1) * clamp((amount / height - 0.35) * 8, 0, 1);
        if (shown > 0 && distance < 1) {
          curve.place(roadColor, at, col, row);
          const yellow = curve.value() / amount;
          const main = yellow > 1.05;
          const reach = line * (main ? 2.3 : 1.2);
          blend(cover(distance, reach + line) * shown, ROAD_EDGE);
          blend(cover(distance, reach) * shown, main ? MAIN_ROAD : yellow > 0.42 ? ROAD : TRACK);
        }
      }
      if (curve.move(wires, at, col, row) && curve.findRidge()) {
        blend(cover(curve.distance, line / 2) * clamp(curve.height / WIRE_HEIGHT, 0, 1), WIRE);
      }
      let building = buildings.values[at]!;
      let inBuilding = building > 0.5 ? 1 : 0;
      if (curve.move(buildings, at, col, row)) {
        building = curve.value();
        inBuilding = cover((0.5 - building) / Math.max(0.15, curve.slope()), 0);
      }
      if (inBuilding > 0) {
        const gray = 255 - BUILDING_DARKNESS * Math.max(1, building);
        blend(inBuilding, [gray, gray, gray]);
      }
      data[o] = color[0]!;
      data[o + 1] = color[1]!;
      data[o + 2] = color[2]!;
      data[o + 3] = 255;
    }
  }

  const range = (center: number, reach: number, from: number) => [
    clamp(Math.floor((center - reach - from) / step), 0, outSize),
    clamp(Math.ceil((center + reach - from) / step), 0, outSize),
  ] as const;
  for (const block of topo.blocks) {
    const reach = block.halfLength + block.halfWidth + soft;
    const [x0, x1] = range(block.x, reach, left);
    const [y0, y1] = range(block.y, reach, top);
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const dx = left + (x + 0.5) * step - block.x;
        const dy = top + (y + 0.5) * step - block.y;
        const amount = cover(Math.abs(dx * block.cos + dy * block.sin), block.halfLength)
          * cover(Math.abs(dy * block.cos - dx * block.sin), block.halfWidth);
        const o = (y * outSize + x) * 4;
        for (let c = 0; c < 3; c++) data[o + c]! += (block.gray - data[o + c]!) * amount;
      }
    }
  }
  return { data, width: outSize, height: outSize };
}

/** A position along one axis, with the weights of the four pixels around it. */
interface CurvePoint {
  cell: number;
  /** Weights for the value of a cubic B-spline, its slope and its bend. */
  value: Float64Array;
  slope: Float64Array;
  bend: Float64Array;
}

function curvePoints(from: number, step: number, count: number): CurvePoint[] {
  return Array.from({ length: count }, (_, i) => {
    const position = from + (i + 0.5) * step - 0.5;
    const cell = Math.floor(position);
    const t = position - cell;
    const u = 1 - t;
    return {
      cell: cell + PAD,
      value: Float64Array.of(u ** 3 / 6, (3 * t ** 3 - 6 * t * t + 4) / 6, (3 * u ** 3 - 6 * u * u + 4) / 6, t ** 3 / 6),
      slope: Float64Array.of(-u * u / 2, (3 * t * t - 4 * t) / 2, (4 * u - 3 * u * u) / 2, t * t / 2),
      bend: Float64Array.of(u, 3 * t - 2, 1 - 3 * t, t),
    };
  });
}

/**
 * Reads a layer as a smooth surface. A cubic B-spline evens out the steps of
 * the pixels, and its slope and bend are known exactly.
 */
class Curve {
  /** Distance to the nearest ridge, and the surface's height on it. */
  distance = 0;
  height = 0;
  private values!: Float32Array;
  private at = 0;
  private col!: CurvePoint;
  private row!: CurvePoint;

  constructor(private readonly stride: number) {}

  /** Goes to a position. False when the layer is level there, which most is. */
  move(layer: Layer, at: number, col: CurvePoint, row: CurvePoint): boolean {
    let varies = layer.varies[at]!;
    if (varies === 0) {
      varies = this.isLevel(layer.values, at) ? 1 : 2;
      layer.varies[at] = varies;
    }
    if (varies === 1) return false;
    this.place(layer, at, col, row);
    return true;
  }

  /** Goes to a position, level or not. */
  place(layer: Layer, at: number, col: CurvePoint, row: CurvePoint) {
    this.values = layer.values;
    this.at = at;
    this.col = col;
    this.row = row;
  }

  value(): number {
    return this.sum(this.col.value, this.row.value);
  }

  slope(): number {
    return Math.hypot(this.sum(this.col.slope, this.row.value), this.sum(this.col.value, this.row.slope));
  }

  /** Finds the line along which the surface is highest, if one runs nearby. */
  findRidge(): boolean {
    const { col, row } = this;
    const value = this.value();
    // Too low to be near the ridge of anything drawn.
    if (value < 0.08) return false;
    const xx = this.sum(col.bend, row.value);
    const yy = this.sum(col.value, row.bend);
    const xy = this.sum(col.slope, row.slope);
    const bend = (xx + yy) / 2 - Math.hypot((xx - yy) / 2, xy);
    // Beside a ridge the surface bends up more than down.
    if (bend > -0.06 || xx + yy > bend / 2) return false;
    // Across the ridge is the direction that bends down the most.
    const angle = Math.atan2(2 * xy, xx - yy) / 2 + Math.PI / 2;
    const gradient = this.sum(col.slope, row.value) * Math.cos(angle) + this.sum(col.value, row.slope) * Math.sin(angle);
    const offset = -gradient / bend;
    this.distance = Math.abs(offset);
    this.height = value + (gradient * offset) / 2;
    return true;
  }

  private sum(col: Float64Array, row: Float64Array): number {
    const { values, stride } = this;
    let total = 0;
    for (let j = 0, i = this.at - stride - 1; j < 4; j++, i += stride) {
      total += row[j]! * (
        col[0]! * values[i]! + col[1]! * values[i + 1]! + col[2]! * values[i + 2]! + col[3]! * values[i + 3]!
      );
    }
    return total;
  }

  private isLevel(values: Float32Array, at: number): boolean {
    for (let j = -1; j < 3; j++) {
      for (let i = -1; i < 3; i++) {
        if (Math.abs(values[at + j * this.stride + i]! - values[at]!) > 0.02) return false;
      }
    }
    return true;
  }
}

function pad(values: Float32Array, width: number, height: number): Layer {
  const stride = width + 2 * PAD;
  const padded = new Float32Array(stride * (height + 2 * PAD));
  for (let y = 0; y < height + 2 * PAD; y++) {
    const row = clamp(y - PAD, 0, height - 1) * width;
    for (let x = 0; x < stride; x++) padded[y * stride + x] = values[row + clamp(x - PAD, 0, width - 1)]!;
  }
  return { values: padded, varies: new Uint8Array(padded.length) };
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}
