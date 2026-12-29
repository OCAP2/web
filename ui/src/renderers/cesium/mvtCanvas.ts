/**
 * Minimal zero-dependency Mapbox Vector Tile (MVT v2) protobuf decoder and
 * 2D canvas rasterizer for draping OCAP `features.pmtiles` vector layers
 * (forests, sea, roads, tracks, runways, elevation contours) onto CesiumJS
 * terrain patches for Topo, Topo Dark, Topo Relief, Color Relief, and Satellite.
 */

export type MapStyleMode =
  | "satellite"
  | "color-relief"
  | "topo-relief"
  | "topo"
  | "topo-dark";

interface MvtFeature {
  type: number; // 1 = Point, 2 = LineString, 3 = Polygon
  geometry: number[];
}

interface MvtLayer {
  name: string;
  extent: number;
  features: MvtFeature[];
}

async function maybeInflate(bytes: Uint8Array): Promise<Uint8Array> {
  if (
    bytes.length >= 2 &&
    bytes[0] === 0x1f &&
    bytes[1] === 0x8b &&
    typeof DecompressionStream !== "undefined"
  ) {
    const stream = new Blob([bytes as BlobPart])
      .stream()
      .pipeThrough(new DecompressionStream("gzip"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  return bytes;
}

function readVarint(buf: Uint8Array, state: { pos: number }): number {
  let result = 0;
  let shift = 0;
  while (state.pos < buf.length) {
    const b = buf[state.pos++];
    result += (b & 0x7f) * 2 ** shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
    if (shift > 49) break;
  }
  return result;
}

function skipField(buf: Uint8Array, wireType: number, state: { pos: number }): void {
  if (wireType === 0) {
    readVarint(buf, state);
  } else if (wireType === 1) {
    state.pos += 8;
  } else if (wireType === 2) {
    const len = readVarint(buf, state);
    state.pos += len;
  } else if (wireType === 5) {
    state.pos += 4;
  } else {
    state.pos = buf.length;
  }
}

function decodeFeature(buf: Uint8Array): MvtFeature {
  const state = { pos: 0 };
  let type = 0;
  const geometry: number[] = [];
  while (state.pos < buf.length) {
    const tag = readVarint(buf, state);
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 3 && wire === 0) {
      type = readVarint(buf, state);
    } else if (field === 4 && wire === 2) {
      const len = readVarint(buf, state);
      const end = Math.min(buf.length, state.pos + len);
      while (state.pos < end) {
        geometry.push(readVarint(buf, state));
      }
    } else {
      skipField(buf, wire, state);
    }
  }
  return { type, geometry };
}

function decodeLayer(buf: Uint8Array): MvtLayer {
  const state = { pos: 0 };
  const decoder = new TextDecoder();
  let name = "";
  let extent = 4096;
  const features: MvtFeature[] = [];
  while (state.pos < buf.length) {
    const tag = readVarint(buf, state);
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1 && wire === 2) {
      const len = readVarint(buf, state);
      name = decoder.decode(buf.subarray(state.pos, state.pos + len));
      state.pos += len;
    } else if (field === 2 && wire === 2) {
      const len = readVarint(buf, state);
      const sub = buf.subarray(state.pos, state.pos + len);
      state.pos += len;
      features.push(decodeFeature(sub));
    } else if (field === 5 && wire === 0) {
      extent = readVarint(buf, state) || 4096;
    } else {
      skipField(buf, wire, state);
    }
  }
  return { name, extent, features };
}

export async function decodeMvtTile(rawBytes: Uint8Array): Promise<Map<string, MvtLayer>> {
  const buf = await maybeInflate(rawBytes);
  const layers = new Map<string, MvtLayer>();
  const state = { pos: 0 };
  while (state.pos < buf.length) {
    const tag = readVarint(buf, state);
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 3 && wire === 2) {
      const len = readVarint(buf, state);
      const sub = buf.subarray(state.pos, state.pos + len);
      state.pos += len;
      const layer = decodeLayer(sub);
      if (layer.name) layers.set(layer.name.toLowerCase(), layer);
    } else {
      skipField(buf, wire, state);
    }
  }
  return layers;
}

function zigzag(n: number): number {
  return (n >>> 1) ^ -(n & 1);
}

interface LayerStyle {
  kind: "fill" | "stroke";
  color: string;
  width?: number;
}

const STYLE_PALETTES: Record<MapStyleMode, { bg: string; layers: Array<[string, LayerStyle]> }> = {
  topo: {
    bg: "#ebe8df",
    layers: [
      ["sea", { kind: "fill", color: "#9bc4de" }],
      ["forest", { kind: "fill", color: "rgba(176, 207, 152, 0.72)" }],
      ["contours05", { kind: "stroke", color: "rgba(145, 118, 86, 0.25)", width: 0.7 }],
      ["contours10", { kind: "stroke", color: "rgba(145, 118, 86, 0.42)", width: 0.9 }],
      ["contours50", { kind: "stroke", color: "rgba(128, 96, 62, 0.65)", width: 1.4 }],
      ["contours100", { kind: "stroke", color: "rgba(110, 78, 46, 0.8)", width: 1.8 }],
      ["runway", { kind: "fill", color: "#9fa3a7" }],
      ["track", { kind: "stroke", color: "rgba(155, 134, 108, 0.85)", width: 1.4 }],
      ["road", { kind: "stroke", color: "#ffffff", width: 2.8 }],
      ["main_road", { kind: "stroke", color: "#f6cf65", width: 3.6 }],
    ],
  },
  "topo-dark": {
    bg: "#1b242f",
    layers: [
      ["sea", { kind: "fill", color: "#102130" }],
      ["forest", { kind: "fill", color: "rgba(38, 68, 49, 0.68)" }],
      ["contours05", { kind: "stroke", color: "rgba(125, 146, 168, 0.16)", width: 0.7 }],
      ["contours10", { kind: "stroke", color: "rgba(125, 146, 168, 0.28)", width: 0.9 }],
      ["contours50", { kind: "stroke", color: "rgba(154, 176, 198, 0.45)", width: 1.4 }],
      ["contours100", { kind: "stroke", color: "rgba(180, 200, 220, 0.6)", width: 1.8 }],
      ["runway", { kind: "fill", color: "#3d4754" }],
      ["track", { kind: "stroke", color: "rgba(130, 120, 104, 0.7)", width: 1.4 }],
      ["road", { kind: "stroke", color: "#8c99a8", width: 2.6 }],
      ["main_road", { kind: "stroke", color: "#c99b42", width: 3.4 }],
    ],
  },
  "topo-relief": {
    bg: "#e5e3d8",
    layers: [
      ["forest", { kind: "fill", color: "rgba(132, 178, 114, 0.38)" }],
      ["contours10", { kind: "stroke", color: "rgba(120, 95, 65, 0.35)", width: 0.8 }],
      ["contours50", { kind: "stroke", color: "rgba(105, 78, 48, 0.6)", width: 1.4 }],
      ["contours100", { kind: "stroke", color: "rgba(92, 66, 38, 0.78)", width: 1.8 }],
      ["runway", { kind: "fill", color: "#8f949a" }],
      ["track", { kind: "stroke", color: "rgba(140, 118, 92, 0.78)", width: 1.3 }],
      ["road", { kind: "stroke", color: "#f8f4e8", width: 2.6 }],
      ["main_road", { kind: "stroke", color: "#f2c14e", width: 3.4 }],
    ],
  },
  "color-relief": {
    bg: "#263844",
    layers: [
      ["contours50", { kind: "stroke", color: "rgba(255, 255, 255, 0.22)", width: 1.1 }],
      ["contours100", { kind: "stroke", color: "rgba(255, 255, 255, 0.38)", width: 1.5 }],
      ["runway", { kind: "fill", color: "rgba(180, 186, 194, 0.7)" }],
      ["road", { kind: "stroke", color: "rgba(255, 246, 224, 0.65)", width: 2.0 }],
      ["main_road", { kind: "stroke", color: "rgba(255, 212, 102, 0.8)", width: 2.8 }],
    ],
  },
  satellite: {
    bg: "#162636",
    layers: [
      // Subtle crisp road/runway accent lines over satellite imagery without obscuring terrain.
      ["road", { kind: "stroke", color: "rgba(235, 226, 200, 0.26)", width: 1.6 }],
      ["main_road", { kind: "stroke", color: "rgba(246, 212, 122, 0.36)", width: 2.2 }],
    ],
  },
};

export function styleBackgroundColor(mode: MapStyleMode): string {
  return STYLE_PALETTES[mode].bg;
}

/**
 * Draw decoded MVT vector layers from one tile onto a target canvas region
 * `[dx, dy, dw, dh]` using the chosen OCAP map style palette.
 */
export function drawMvtTileOntoCanvas(
  ctx: CanvasRenderingContext2D,
  layers: Map<string, MvtLayer>,
  mode: MapStyleMode,
  dx: number,
  dy: number,
  dw: number,
  dh: number,
): void {
  const spec = STYLE_PALETTES[mode];
  ctx.save();
  ctx.beginPath();
  ctx.rect(dx, dy, dw, dh);
  ctx.clip();

  for (const [layerName, style] of spec.layers) {
    const layer = layers.get(layerName);
    if (!layer || layer.features.length === 0) continue;
    const scaleX = dw / layer.extent;
    const scaleY = dh / layer.extent;

    ctx.beginPath();
    for (const feat of layer.features) {
      if (feat.type !== 2 && feat.type !== 3) continue;
      const g = feat.geometry;
      let idx = 0;
      let curX = 0;
      let curY = 0;
      while (idx < g.length) {
        const cmdInt = g[idx++];
        const cmd = cmdInt & 7;
        const count = cmdInt >>> 3;
        if (cmd === 1) {
          for (let k = 0; k < count && idx + 1 < g.length; k++) {
            curX += zigzag(g[idx++]);
            curY += zigzag(g[idx++]);
            ctx.moveTo(dx + curX * scaleX, dy + curY * scaleY);
          }
        } else if (cmd === 2) {
          for (let k = 0; k < count && idx + 1 < g.length; k++) {
            curX += zigzag(g[idx++]);
            curY += zigzag(g[idx++]);
            ctx.lineTo(dx + curX * scaleX, dy + curY * scaleY);
          }
        } else if (cmd === 7) {
          ctx.closePath();
        }
      }
    }

    if (style.kind === "fill") {
      ctx.fillStyle = style.color;
      ctx.fill("evenodd");
    } else {
      ctx.strokeStyle = style.color;
      ctx.lineWidth = style.width ?? 1.5;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.stroke();
    }
  }
  ctx.restore();
}
