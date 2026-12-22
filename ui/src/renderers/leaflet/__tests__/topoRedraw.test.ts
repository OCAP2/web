import { describe, expect, it } from "vitest";
import type { Pixels, Region } from "../tilePixels";
import { drawTopo, findTopoFeatures, REDRAW_DETAIL } from "../topoRedraw";

type Rgb = readonly [number, number, number];
const GROUND: Rgb = [255, 255, 255];
const FOREST: Rgb = [204, 230, 153];
const OUTLINE: Rgb = [106, 205, 7];
const BUILDING: Rgb = [129, 129, 129];
const DARK_BUILDING: Rgb = [75, 75, 75];
/** Road edges, lightened by the blending the published tiles have. */
const EDGE: Rgb = [105, 95, 62];
const MAIN_ROAD: Rgb = [240, 176, 51];
const ROAD: Rgb = [255, 224, 166];
const TRACK: Rgb = [252, 246, 230];
const CONTOUR: Rgb = [209, 188, 149];
const WIRE: Rgb = [20, 20, 20];

const WHOLE: Region = { x: 0, y: 0, size: 1 };
/** Pixels of the closest zoom along each side of the test maps. */
const SIZE = 96;

/** Draws a map at the closest zoom. Positions are pixel centres. */
function map(color: (x: number, y: number) => Rgb): Pixels {
  const data = new Uint8ClampedArray(SIZE * SIZE * 4);
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) data.set([...color(x + 0.5, y + 0.5), 255], (y * SIZE + x) * 4);
  }
  return { data, width: SIZE, height: SIZE };
}

/** Averages a map down two zooms, as the published tiles are. */
function zoomOut({ data }: Pixels): Pixels {
  const size = SIZE / REDRAW_DETAIL;
  const out = new Uint8ClampedArray(size * size * 4);
  for (let i = 0; i < out.length; i++) {
    const x = Math.floor(i / 4) % size;
    const y = Math.floor(i / 4 / size);
    let sum = 0;
    for (let v = 0; v < REDRAW_DETAIL; v++) {
      for (let u = 0; u < REDRAW_DETAIL; u++) sum += data[((y * REDRAW_DETAIL + v) * SIZE + x * REDRAW_DETAIL + u) * 4 + (i % 4)]!;
    }
    out[i] = sum / REDRAW_DETAIL ** 2;
  }
  return { data: out, width: size, height: size };
}

function redraw(color: (x: number, y: number) => Rgb, region = WHOLE, outSize = SIZE): Pixels {
  return drawTopo(findTopoFeatures(zoomOut(map(color)))!, region, outSize);
}

function at(tile: Pixels, x: number, y: number): number[] {
  const i = (y * tile.width + x) * 4;
  return [...tile.data.subarray(i, i + 3)];
}

function near(actual: number[], expected: Rgb, tolerance = 12): boolean {
  return actual.every((v, c) => Math.abs(v - expected[c]!) <= tolerance);
}

/** Positions along a row or column that have about the given colour. */
function find(tile: Pixels, expected: Rgb, point: (i: number) => [number, number], tolerance?: number): number[] {
  return Array.from({ length: tile.width }, (_, i) => i).filter((i) => near(at(tile, ...point(i)), expected, tolerance));
}

describe("drawTopo", () => {
  it("declines to classify a tile containing water or transparency", () => {
    expect(findTopoFeatures(map(() => [143, 204, 250]))).toBeNull();
    const tile = map(() => GROUND);
    tile.data[3] = 128;
    expect(findTopoFeatures(tile)).toBeNull();
  });

  it("leaves open ground and forest as they are", () => {
    expect(at(redraw(() => GROUND), 50, 50)).toEqual([...GROUND]);
    expect(at(redraw(() => FOREST), 50, 50)).toEqual([...FOREST]);
  });

  it("puts a thin outline back on the edge of a forest", () => {
    const edge = 46;
    const tile = redraw((x) => (x < edge ? FOREST : x < edge + 1 ? OUTLINE : GROUND));
    const outline = find(tile, OUTLINE, (x) => [x, 40], 90).filter((x) => !near(at(tile, x, 40), FOREST, 30));
    expect(outline.length).toBeGreaterThanOrEqual(1);
    expect(outline.length).toBeLessThanOrEqual(2);
    expect(Math.abs(outline[0]! - edge)).toBeLessThanOrEqual(2);
    expect(at(tile, 40, 40)).toEqual([...FOREST]);
    expect(at(tile, 52, 40)).toEqual([...GROUND]);
  });

  it.each([["main road", MAIN_ROAD, 2.5], ["road", ROAD, 1.2], ["track", TRACK, 1.2]] as const)(
    "traces a slanted %s with its edges", (_name, fill, half) => {
      const center = (y: number) => 30 + y * 0.4;
      const across = Math.cos(Math.atan(0.4));
      const tile = redraw((x, y) => {
        const distance = Math.abs(x - center(y)) * across;
        return distance < half ? fill : distance < half + 1 ? EDGE : GROUND;
      }, WHOLE, 2 * SIZE);
      for (const y of [20, 37, 50, 71]) {
        // Twice the closest zoom, as on dense screens, so that the edges show.
        const middle = Math.round(2 * center(y));
        expect(find(tile, fill, (x) => [x, 2 * y]).some((x) => Math.abs(x - middle) <= 1)).toBe(true);
        const dark = Array.from({ length: tile.width }, (_, x) => x).filter((x) => at(tile, x, 2 * y)[0]! < 150);
        expect(Math.min(...dark)).toBeLessThan(middle);
        expect(Math.max(...dark)).toBeGreaterThan(middle);
        expect(Math.max(...dark) - Math.min(...dark)).toBeLessThanOrEqual(2 * (2 * half + 3));
      }
    },
  );

  it("does not draw a road past its end", () => {
    const tile = redraw((x, y) => (y > 48 || Math.abs(x - 40) > 2.2 ? GROUND : Math.abs(x - 40) < 1.2 ? ROAD : EDGE));
    expect(near(at(tile, 40, 30), ROAD, 40)).toBe(true);
    for (let x = 30; x < 50; x++) expect(near(at(tile, x, 58), GROUND, 3)).toBe(true);
  });

  it("keeps forest whole under a building and beside a road", () => {
    const tile = redraw((x, y) => {
      if (x >= 21 && x < 34 && y >= 40 && y < 50) return BUILDING;
      return Math.abs(x - 70) < 1.2 ? TRACK : Math.abs(x - 70) < 2.2 ? EDGE : FOREST;
    });
    expect(at(tile, 27, 45)).toEqual([...BUILDING]);
    for (const [x, y] of [[17, 45], [38, 45], [27, 36], [27, 54], [62, 20], [78, 20]] as const) {
      expect(near(at(tile, x, y), FOREST, 6)).toBe(true);
    }
  });

  it("draws a turned building as a rectangle of the same size and shade", () => {
    const angle = 0.5;
    const inside = (x: number, y: number, dx = Math.cos(angle), dy = Math.sin(angle)) =>
      Math.abs((x - 45) * dx + (y - 50) * dy) < 14 && Math.abs((y - 50) * dx - (x - 45) * dy) < 6;
    const drawn = map((x, y) => (inside(x, y) ? DARK_BUILDING : GROUND));
    const tile = drawTopo(findTopoFeatures(zoomOut(drawn))!, WHOLE, SIZE);
    let different = 0;
    for (let i = 0; i < tile.data.length; i += 4) if (Math.abs(tile.data[i]! - drawn.data[i]!) > 60) different++;
    // The building is 336 pixels, with 80 along its sides.
    expect(different).toBeLessThan(34);
    expect(near(at(tile, 45, 50), DARK_BUILDING, 4)).toBe(true);
  });

  it("keeps the shape of buildings that are not rectangles or are cut off", () => {
    const tile = redraw((x, y) => {
      const angled = (x > 30 && x < 38 && y > 30 && y < 66) || (x > 30 && x < 66 && y > 58 && y < 66);
      return angled || (x > 76 && y > 20 && y < 44) ? BUILDING : GROUND;
    });
    expect(near(at(tile, 34, 40), BUILDING)).toBe(true);
    expect(near(at(tile, 58, 62), BUILDING)).toBe(true);
    expect(near(at(tile, 54, 42), GROUND)).toBe(true);
    expect(near(at(tile, 88, 32), BUILDING)).toBe(true);
    expect(near(at(tile, 95, 32), BUILDING)).toBe(true);
    // Wide enough to be level inside.
    expect(at(redraw((x, y) => (x > 40 && y > 40 ? BUILDING : GROUND)), 80, 80)).toEqual([...BUILDING]);
  });

  it("draws contours and power lines unbroken", () => {
    const tile = redraw((x, y) => {
      if (Math.abs(y - 60 - x * 0.2) < 0.5) return WIRE;
      return Math.abs(y - 20 - x * 0.2) < 0.5 ? CONTOUR : GROUND;
    });
    for (let x = 8; x < 88; x++) {
      const darkest = (from: number) => Math.min(...Array.from({ length: 9 }, (_, i) => at(tile, x, Math.round(from + x * 0.2) - 4 + i)[2]!));
      expect(darkest(60)).toBeLessThan(170);
      expect(darkest(20)).toBeLessThan(235);
    }
  });

  it("tints forest where there are trees", () => {
    const tile = redraw((x, y) => (Math.abs(Math.hypot(x - 48, y - 48) - 4) < 0.6 ? OUTLINE : FOREST));
    expect(at(tile, 48, 48)[2]!).toBeLessThan(FOREST[2] - 15);
    expect(at(tile, 20, 20)).toEqual([...FOREST]);
  });

  it("draws a part like the same place in the whole tile", () => {
    const scene = (x: number, y: number): Rgb =>
      (x > 60 && x < 74 && y > 58 && y < 70 ? BUILDING : x + y < 90 ? FOREST : x + y < 91.5 ? OUTLINE : GROUND);
    const features = findTopoFeatures(zoomOut(map(scene)))!;
    const whole = drawTopo(features, WHOLE, SIZE);
    const part = drawTopo(features, { x: 0.5, y: 0.5, size: 0.5 }, SIZE / 2);
    for (let y = 0; y < SIZE / 2; y += 3) {
      for (let x = 0; x < SIZE / 2; x += 3) {
        expect(near(at(part, x, y), at(whole, x + SIZE / 2, y + SIZE / 2) as unknown as Rgb, 1)).toBe(true);
      }
    }
    // A building outside the part is not drawn into it.
    expect(near(at(drawTopo(features, { x: 0.75, y: 0, size: 0.25 }, 24), 23, 0), GROUND)).toBe(true);
  });
});
