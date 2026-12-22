import { describe, expect, it } from "vitest";
import { enlarge, readTile, topoReader, type Pixels, type TopoStyle } from "../tilePixels";

type Rgb = [number, number, number];
const GROUND: Rgb = [255, 255, 255];
const FOREST: Rgb = [204, 230, 153];
const BUILDING: Rgb = [129, 129, 129];
const ROAD: Rgb = [209, 186, 148];
const MAIN_ROAD: Rgb = [240, 176, 51];

function paint(width: number, height: number, color: (x: number, y: number) => Rgb): Pixels {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set([...color(x, y), 255], (y * width + x) * 4);
  }
  // Getters, as on the browser's ImageData: copying the object loses them.
  return Object.create({
    get data() { return data; },
    get width() { return width; },
    get height() { return height; },
  }) as Pixels;
}

function at(tile: Pixels, x: number, y: number): number[] {
  const i = (y * tile.width + x) * 4;
  return [...tile.data.subarray(i, i + 4)];
}

/** Converts a whole tile. */
const topoConverter = (from: TopoStyle, to: TopoStyle) => (tile: Pixels) => topoReader(from, to)(tile).whole();

function largestError(a: Pixels, b: Pixels): number {
  return a.data.reduce((worst, value, i) => Math.max(worst, Math.abs(value - b.data[i]!)), 0);
}

describe("topoReader", () => {
  it("leaves a style as it is when nothing changes", () => {
    const tile = paint(2, 2, () => FOREST);
    expect(topoConverter("light", "light")(tile)).toBe(tile);
  });

  it("matches the published colours of light and dark topo", () => {
    const pairs: Array<[Rgb, Rgb]> = [
      [GROUND, [15, 15, 15]], [FOREST, [104, 140, 53]], [BUILDING, [77, 77, 77]], [ROAD, ROAD], [MAIN_ROAD, MAIN_ROAD],
    ];
    const light = paint(5, 1, (x) => pairs[x]![0]);
    const dark = paint(5, 1, (x) => pairs[x]![1]);
    expect(largestError(topoConverter("dark", "light")(dark), light)).toBeLessThanOrEqual(1);
    expect(largestError(topoConverter("light", "dark")(light), dark)).toBeLessThanOrEqual(1);
  });

  /** Forest beside open ground, crossed by roads, with a building on each. */
  const scene = paint(48, 32, (x, y) => {
    if (y === 8) return MAIN_ROAD;
    if (x === 30) return ROAD;
    if (y >= 16 && y < 20 && ((x >= 6 && x < 10) || (x >= 38 && x < 42))) return BUILDING;
    return x < 24 ? FOREST : GROUND;
  });

  function shaded(tile: Pixels, shade: (x: number, y: number) => number): Pixels {
    return paint(tile.width, tile.height, (x, y) =>
      at(tile, x, y).slice(0, 3).map((v) => Math.round(v * shade(x, y))) as Rgb);
  }

  it("divides a changing shade out of topo relief", () => {
    const relief = shaded(scene, (x, y) => 0.55 + 0.004 * x + 0.003 * y);
    expect(largestError(topoConverter("relief", "light")(relief), scene)).toBeLessThanOrEqual(8);
  });

  it("does not take a steep dark slope for a building", () => {
    // A sharp drop in shade, too narrow to be the ground around it.
    const relief = shaded(paint(48, 32, (x) => (x < 24 ? FOREST : GROUND)), (x) => (x === 12 ? 0.4 : x >= 35 && x < 38 ? 0.6 : 0.7));
    const light = topoConverter("relief", "light")(relief);
    expect(at(light, 12, 10).map((v, i) => Math.abs(v - [...FOREST, 255][i]!)).every((d) => d <= 3)).toBe(true);
    expect(at(light, 36, 10)).toEqual([255, 255, 255, 255]);
  });

  it("keeps a tile with no ground in it readable", () => {
    // Nothing here has the hue or brightness of ground: a road wider than the search.
    const tile = paint(20, 20, (x) => (x === 0 ? GROUND : x % 2 ? [90, 60, 20] : [80, 50, 10]));
    const light = topoConverter("relief", "light")(tile);
    expect(at(light, 0, 0)).toEqual([255, 255, 255, 255]);
    expect(at(light, 19, 10)[0]!).toBeGreaterThan(at(light, 19, 10)[2]!);
    expect(at(topoConverter("relief", "light")(paint(3, 3, () => [0, 0, 0])), 1, 1)).toEqual([0, 0, 0, 255]);
  });

  it("darkens topo to the level ground of topo relief", () => {
    const relief = topoConverter("light", "relief")(paint(1, 1, () => GROUND));
    expect([relief.width, relief.height]).toEqual([1, 1]);
    expect(at(relief, 0, 0)).toEqual([178, 178, 178, 255]);
    expect(at(topoConverter("dark", "relief")(paint(1, 1, () => [15, 15, 15])), 0, 0)).toEqual([178, 178, 178, 255]);
  });

  it("finds a thin gray line in the shade, but keeps a gentle slope out", () => {
    const line = shaded(paint(48, 32, (x) => (x === 24 ? [215, 215, 215] : GROUND)), () => 0.7);
    expect(at(topoConverter("relief", "light")(line), 24, 16)[0]!).toBeLessThan(225);
    const slope = shaded(paint(48, 32, () => GROUND), (x) => 0.7 - 0.012 * Math.max(0, 8 - Math.abs(x - 24)));
    expect(at(topoConverter("relief", "light")(slope), 24, 16)[0]!).toBeGreaterThan(245);
  });

  it("redraws light topo from tiles two zooms out only", () => {
    const whole = { x: 0, y: 0, size: 1 };
    // Two thirds of an edge pixel is forest.
    const tile = paint(16, 16, (x) => (x < 8 ? FOREST : x === 8 ? [205, 231, 154] : GROUND));
    const isRedrawn = (from: TopoStyle, to: TopoStyle, detail: number) => {
      const reader = topoReader(from, to)(tile);
      const plain = enlarge(reader.whole(), whole, 64);
      return largestError(reader.part(whole, 64, detail), plain) > 40;
    };
    expect(isRedrawn("light", "light", 4)).toBe(true);
    expect(isRedrawn("light", "light", 2)).toBe(false);
    expect(isRedrawn("light", "light", 8)).toBe(false);
    expect(isRedrawn("dark", "light", 4)).toBe(false);
    expect(isRedrawn("dark", "dark", 4)).toBe(false);
    expect(isRedrawn("relief", "relief", 4)).toBe(false);
  });

  it.each([["light", "dark"], ["dark", "light"], ["light", "relief"], ["relief", "light"]] as const)(
    "preserves water and transparent pixels when converting %s to %s", (from, to) => {
      const water: Rgb = [143, 204, 250];
      const tile = paint(16, 16, (x) => x < 8 ? water : GROUND);
      for (let y = 0; y < tile.height; y++) {
        for (let x = 8; x < tile.width; x++) tile.data[(y * tile.width + x) * 4 + 3] = 128;
      }
      const reader = topoReader(from, to)(tile);
      expect(at(reader.whole(), 3, 5)).toEqual([...water, 255]);
      expect(at(reader.whole(), 12, 5)).toEqual([...GROUND, 128]);
      const region = { x: 0, y: 0, size: 1 };
      const wide = reader.part(region, 64, 4);
      expect(at(wide, 8, 24)).toEqual([...water, 255]);
      expect(at(wide, 55, 24)).toEqual([...GROUND, 128]);
      expect(reader.part(region, 64, 4)).toEqual(wide);
    },
  );

  it("reuses the classified land features for subsequent parts", () => {
    const tile = paint(16, 16, (x) => x < 8 ? FOREST : GROUND);
    const reader = topoReader("light", "light")(tile);
    const region = { x: 0, y: 0, size: 1 };
    expect(reader.part(region, 64, 4)).toEqual(reader.part(region, 64, 4));
  });

  it("converts the opaque colour before interpolating its transparent border", () => {
    const tile = paint(16, 16, (x) => x < 8 ? GROUND : [0, 0, 0]);
    for (let y = 0; y < tile.height; y++) {
      for (let x = 8; x < tile.width; x++) tile.data[(y * tile.width + x) * 4 + 3] = 0;
    }
    const wide = topoReader("light", "dark")(tile).part({ x: 0, y: 0, size: 1 }, 64, 4);
    const edge = Array.from({ length: 64 }, (_, x) => at(wide, x, 32)).filter((pixel) => pixel[3]! > 0 && pixel[3]! < 255);
    expect(edge.length).toBeGreaterThan(0);
    expect(edge.every((pixel) => pixel.slice(0, 3).every((channel) => channel === 15))).toBe(true);
  });

  it("draws other styles in their own look", () => {
    const tile = paint(4, 4, () => [1, 2, 3]);
    expect(readTile(tile).whole()).toBe(tile);
    expect(at(readTile(tile).part({ x: 0, y: 0, size: 1 }, 8, 4), 3, 3)).toEqual([1, 2, 3, 255]);
    expect(topoReader("relief", "relief")(tile).whole()).toBe(tile);
  });

  it("does not change the tile it reads", () => {
    const relief = shaded(scene, () => 0.7);
    const before = [...relief.data];
    topoConverter("relief", "dark")(relief);
    expect([...relief.data]).toEqual(before);
  });
});

describe("enlarge", () => {
  const half = paint(16, 16, (x) => (x < 8 ? FOREST : GROUND));

  it("returns only the requested part", () => {
    const quarters = paint(16, 16, (x, y) => (y < 8 ? (x < 8 ? FOREST : GROUND) : x < 8 ? BUILDING : ROAD));
    const part = enlarge(quarters, { x: 0.5, y: 0.5, size: 0.5 }, 32);
    expect([part.width, part.height]).toEqual([32, 32]);
    expect(at(part, 31, 31)).toEqual([...ROAD, 255]);
    expect(at(part, 16, 16)).toEqual([...ROAD, 255]);
  });

  it("keeps an edge narrower than plain interpolation does", () => {
    const wide = enlarge(half, { x: 0, y: 0, size: 1 }, 128);
    const blended = Array.from({ length: 128 }, (_, x) => at(wide, x, 64)[2]!).filter((b) => b > 155 && b < 253);
    // Eight output pixels per source pixel: interpolation would blend about eight.
    expect(blended.length).toBeLessThanOrEqual(5);
    expect(at(wide, 32, 64)).toEqual([...FOREST, 255]);
    expect(at(wide, 96, 64)).toEqual([...GROUND, 255]);
  });

  it.each([64, 128])("resamples transparency without a dark fringe at %i pixels", (outSize) => {
    const tile = paint(16, 16, (x) => x < 8 ? GROUND : [0, 0, 0]);
    for (let y = 0; y < tile.height; y++) {
      for (let x = 8; x < tile.width; x++) tile.data[(y * tile.width + x) * 4 + 3] = 0;
    }
    const wide = enlarge(tile, { x: 0, y: 0, size: 1 }, outSize);
    const row = Array.from({ length: outSize }, (_, x) => at(wide, x, outSize / 2));
    const edge = row.filter((pixel) => pixel[3]! > 0 && pixel[3]! < 255);
    expect(edge.length).toBeGreaterThan(0);
    expect(edge.every((pixel) => pixel.slice(0, 3).every((channel) => channel === 255))).toBe(true);
    const composite = row.map(([red, , , alpha]) => (red! * alpha! + 221 * (255 - alpha!)) / 255);
    expect(Math.min(...composite)).toBe(221);
    expect(Math.max(...composite)).toBe(255);
    expect(row[row.length - 1]).toEqual([0, 0, 0, 0]);
  });

  it("uses consistent interpolation in separate parts of a transparent source tile", () => {
    const tile = paint(16, 16, (x) => x % 2 === 0 ? GROUND : FOREST);
    tile.data[(tile.width - 1) * 4 + 3] = 0;
    const whole = enlarge(tile, { x: 0, y: 0, size: 1 }, 64);
    const part = enlarge(tile, { x: 0, y: 0, size: 0.5 }, 32);
    for (let y = 0; y < part.height; y++) {
      for (let x = 0; x < part.width; x++) expect(at(part, x, y)).toEqual(at(whole, x, y));
    }
  });

  it("joins the neighbouring part without a step", () => {
    const slope = paint(16, 16, (x) => [x * 16, x * 16, x * 16]);
    const left = enlarge(slope, { x: 0, y: 0, size: 0.5 }, 64);
    const right = enlarge(slope, { x: 0.5, y: 0, size: 0.5 }, 64);
    expect(Math.abs(at(left, 63, 30)[0]! - at(right, 0, 30)[0]!)).toBeLessThanOrEqual(4);
  });

  it("handles a part smaller than one source pixel", () => {
    const part = enlarge(half, { x: 0.75, y: 0.25, size: 1 / 64 }, 16);
    expect(at(part, 0, 0)).toEqual([...GROUND, 255]);
    expect(at(part, 15, 15)).toEqual([...GROUND, 255]);
  });
});
