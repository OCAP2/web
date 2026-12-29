#!/usr/bin/env node
/**
 * Generates original low-poly earthen trench & vehicle revetment GLBs used by
 * the CesiumJS 3D viewer (`public/models/trenches/*.glb`).
 *
 *   node scripts/generate-trench-models.mjs
 *
 * Output format: single-primitive glTF 2.0 binary (`.glb`) with `POSITION`
 * (FLOAT VEC3), `NORMAL` (FLOAT VEC3), `COLOR_0` (UNSIGNED_BYTE normalized
 * VEC4), and `indices` (UNSIGNED_SHORT), matching `decodeSimpleGlbMesh` in
 * `src/renderers/cesium/structures.ts`.
 *
 * Conventions (glTF 2.0): right-handed, metres, +Y up, -Z forward (maps to +Y
 * ENU / Arma North when heading = 0). A shallow -0.65 m ground skirt prevents
 * floating edges on sloped terrain.
 */
import { Buffer } from "node:buffer";
import console from "node:console";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "public", "models", "trenches");

/** Deterministic pseudo-noise in [-1, 1] for subtle natural earth irregularity. */
function earthNoise(x, z, seed) {
  const v =
    Math.sin(x * 1.37 + z * 0.89 + seed * 3.1) * 0.55 +
    Math.cos(x * 2.71 - z * 1.93 + seed * 7.3) * 0.30 +
    Math.sin((x + z) * 4.13 + seed * 11.7) * 0.15;
  return v;
}

function clampByte(n) {
  return Math.max(0, Math.min(255, Math.round(n)));
}

/**
 * Builds an extruded curved/straight earthen berm along a 2D spine in (X, Z).
 * Each spine station has { x, z, tx, tz, nx, nz, height, width } where (nx, nz)
 * is the horizontal cross-section normal pointing outward (toward the front).
 */
function buildBermMesh(stations, seed, baseColor) {
  // Cross-section profile across local width u in [-1, 1] (back -> crest -> front):
  // [uFraction, heightFraction, shadeMultiplier]
  const profile = [
    [-1.0, -0.65, 0.72], // back underground skirt
    [-0.86, 0.02, 0.80], // back toe (inside trench)
    [-0.50, 0.56, 0.88], // inner wall mid
    [-0.22, 0.96, 0.98], // inner parapet lip
    [0.08, 1.00, 1.06],  // crest crown
    [0.42, 0.64, 0.95],  // outer glacis mid
    [0.84, 0.03, 0.83],  // front toe
    [1.0, -0.65, 0.72],  // front underground skirt
  ];

  const rings = [];
  for (let s = 0; s < stations.length; s++) {
    const st = stations[s];
    const t = stations.length > 1 ? s / (stations.length - 1) : 0.5;
    // Taper ends smoothly into the ground
    const endFade = Math.sin(Math.PI * t);
    const heightScale = Math.pow(Math.max(0.08, endFade), 0.38);
    const widthScale = 0.62 + 0.38 * Math.pow(Math.max(0.05, endFade), 0.35);

    const ring = [];
    for (let p = 0; p < profile.length; p++) {
      const [u, hFrac, shade] = profile[p];
      const lateral = u * (st.width * 0.5) * widthScale;
      const px = st.x + st.nx * lateral;
      const pz = st.z + st.nz * lateral;
      const n = earthNoise(px, pz, seed + p * 0.4);
      const py =
        hFrac < 0
          ? hFrac
          : Math.max(-0.08, st.height * heightScale * hFrac + n * 0.09 * Math.max(0.15, hFrac));

      const colorJitter = 1 + n * 0.07;
      const r = clampByte(baseColor[0] * shade * colorJitter);
      const g = clampByte(baseColor[1] * shade * colorJitter);
      const b = clampByte(baseColor[2] * shade * colorJitter);
      ring.push({ pos: [px, py, pz], col: [r, g, b, 255] });
    }
    rings.push(ring);
  }

  const positions = [];
  const normals = [];
  const colors = [];
  const indices = [];

  const pushTri = (a, b, c) => {
    const ux = b.pos[0] - a.pos[0];
    const uy = b.pos[1] - a.pos[1];
    const uz = b.pos[2] - a.pos[2];
    const vx = c.pos[0] - a.pos[0];
    const vy = c.pos[1] - a.pos[1];
    const vz = c.pos[2] - a.pos[2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    if (len < 1e-8) return;
    nx /= len;
    ny /= len;
    nz /= len;

    const base = positions.length / 3;
    for (const v of [a, b, c]) {
      positions.push(v.pos[0], v.pos[1], v.pos[2]);
      normals.push(nx, ny, nz);
      colors.push(v.col[0], v.col[1], v.col[2], v.col[3]);
    }
    indices.push(base, base + 1, base + 2);
  };

  // Skin consecutive rings (CCW outward)
  const pLen = profile.length;
  for (let s = 0; s + 1 < rings.length; s++) {
    const r0 = rings[s];
    const r1 = rings[s + 1];
    for (let p = 0; p + 1 < pLen; p++) {
      const v00 = r0[p];
      const v01 = r0[p + 1];
      const v10 = r1[p];
      const v11 = r1[p + 1];
      pushTri(v00, v10, v11);
      pushTri(v00, v11, v01);
    }
    // Bottom closure between skirt edges
    pushTri(r0[pLen - 1], r1[pLen - 1], r1[0]);
    pushTri(r0[pLen - 1], r1[0], r0[0]);
  }

  // Cap start and end rings
  const capRing = (ring, flip) => {
    let cx = 0;
    let cy = 0;
    let cz = 0;
    for (const v of ring) {
      cx += v.pos[0];
      cy += v.pos[1];
      cz += v.pos[2];
    }
    const center = {
      pos: [cx / ring.length, cy / ring.length, cz / ring.length],
      col: ring[Math.floor(ring.length / 2)].col,
    };
    for (let p = 0; p < ring.length; p++) {
      const a = ring[p];
      const b = ring[(p + 1) % ring.length];
      if (flip) pushTri(center, b, a);
      else pushTri(center, a, b);
    }
  };
  capRing(rings[0], false);
  capRing(rings[rings.length - 1], true);

  // Verify signed volume and orient outward if needed
  let signedVol6 = 0;
  for (let i = 0; i < indices.length; i += 3) {
    const ia = indices[i] * 3;
    const ib = indices[i + 1] * 3;
    const ic = indices[i + 2] * 3;
    const ax = positions[ia], ay = positions[ia + 1], az = positions[ia + 2];
    const bx = positions[ib], by = positions[ib + 1], bz = positions[ib + 2];
    const cx = positions[ic], cy = positions[ic + 1], cz = positions[ic + 2];
    signedVol6 +=
      ax * (by * cz - bz * cy) +
      ay * (bz * cx - bx * cz) +
      az * (bx * cy - by * cx);
  }
  if (signedVol6 < 0) {
    for (let i = 0; i < indices.length; i += 3) {
      const tmp = indices[i + 1];
      indices[i + 1] = indices[i + 2];
      indices[i + 2] = tmp;
    }
    for (let i = 0; i < normals.length; i++) normals[i] = -normals[i];
  }

  return { positions, normals, colors, indices };
}

/** Sample a smooth spine from an array of [x, z] waypoints with outward normals. */
function makeStations(points, height, width) {
  const out = [];
  for (let i = 0; i < points.length; i++) {
    const prev = points[Math.max(0, i - 1)];
    const next = points[Math.min(points.length - 1, i + 1)];
    let tx = next[0] - prev[0];
    let tz = next[1] - prev[1];
    const len = Math.hypot(tx, tz) || 1;
    tx /= len;
    tz /= len;
    // Left-to-right (+X) tangent -> outward normal points toward -Z (forward)
    const nx = tz;
    const nz = -tx;
    out.push({ x: points[i][0], z: points[i][1], tx, tz, nx, nz, height, width });
  }
  return out;
}

/** Arc parapet spanning [-halfW, +halfW] in X, bowed forward toward -Z. */
function makeArcTrench({ halfW, zCenter, bowDepth, height, width, segments = 14, seed, color }) {
  const pts = [];
  for (let i = 0; i <= segments; i++) {
    const t = i / segments;
    const u = t * 2 - 1; // -1 .. +1
    const x = u * halfW;
    const z = zCenter - bowDepth * (1 - u * u);
    pts.push([x, z]);
  }
  return buildBermMesh(makeStations(pts, height, width), seed, color);
}

/** 3-sided U-shaped hull-down vehicle revetment open at the back (+Z). */
function makeVehicleRevetment({ halfW, halfD, cornerR, height, width, seed, color }) {
  const pts = [];
  // Left rear -> left front corner -> front wall -> right front corner -> right rear
  const sideSteps = 5;
  for (let i = 0; i <= sideSteps; i++) {
    const t = i / sideSteps;
    pts.push([-halfW, halfD - t * (halfD * 2 - cornerR)]);
  }
  const cornerSteps = 4;
  for (let i = 1; i <= cornerSteps; i++) {
    const a = Math.PI - (i / cornerSteps) * (Math.PI / 2);
    pts.push([-halfW + cornerR + Math.cos(a) * cornerR, -halfD + cornerR - Math.sin(a) * cornerR]);
  }
  const frontSteps = 6;
  for (let i = 1; i < frontSteps; i++) {
    const t = i / frontSteps;
    pts.push([-halfW + cornerR + t * ((halfW - cornerR) * 2), -halfD]);
  }
  for (let i = 0; i <= cornerSteps; i++) {
    const a = Math.PI / 2 - (i / cornerSteps) * (Math.PI / 2);
    pts.push([halfW - cornerR + Math.cos(a) * cornerR, -halfD + cornerR - Math.sin(a) * cornerR]);
  }
  for (let i = 1; i <= sideSteps; i++) {
    const t = i / sideSteps;
    pts.push([halfW, -halfD + cornerR + t * (halfD * 2 - cornerR)]);
  }
  return buildBermMesh(makeStations(pts, height, width), seed, color);
}

function encodeGlb(name, mesh) {
  const posArr = new Float32Array(mesh.positions);
  const normArr = new Float32Array(mesh.normals);
  const colArr = new Uint8Array(mesh.colors);
  const idxArr = new Uint16Array(mesh.indices);

  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < posArr.length; i += 3) {
    for (let c = 0; c < 3; c++) {
      if (posArr[i + c] < min[c]) min[c] = posArr[i + c];
      if (posArr[i + c] > max[c]) max[c] = posArr[i + c];
    }
  }

  const chunks = [
    Buffer.from(posArr.buffer),
    Buffer.from(normArr.buffer),
    Buffer.from(colArr.buffer),
    Buffer.from(idxArr.buffer),
  ];
  const offsets = [];
  const padded = [];
  let cursor = 0;
  for (const ch of chunks) {
    offsets.push({ byteOffset: cursor, byteLength: ch.byteLength });
    const pad = (4 - (ch.byteLength % 4)) % 4;
    padded.push(pad ? Buffer.concat([ch, Buffer.alloc(pad)]) : ch);
    cursor += ch.byteLength + pad;
  }
  const binBuf = Buffer.concat(padded);

  const vCount = posArr.length / 3;
  const gltf = {
    asset: { version: "2.0", generator: "OCAP procedural trench generator" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name }],
    meshes: [{
      name,
      primitives: [{
        attributes: { POSITION: 0, NORMAL: 1, COLOR_0: 2 },
        indices: 3,
        material: 0,
      }],
    }],
    materials: [{
      name: "trench_earth",
      pbrMetallicRoughness: {
        baseColorFactor: [1, 1, 1, 1],
        metallicFactor: 0.0,
        roughnessFactor: 0.96,
      },
    }],
    buffers: [{ byteLength: binBuf.byteLength }],
    bufferViews: [
      { buffer: 0, ...offsets[0], target: 34962 },
      { buffer: 0, ...offsets[1], target: 34962 },
      { buffer: 0, ...offsets[2], target: 34962 },
      { buffer: 0, ...offsets[3], target: 34963 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: vCount, type: "VEC3", min, max },
      { bufferView: 1, componentType: 5126, count: vCount, type: "VEC3" },
      { bufferView: 2, componentType: 5121, count: vCount, type: "VEC4", normalized: true },
      { bufferView: 3, componentType: 5123, count: idxArr.length, type: "SCALAR" },
    ],
  };

  let jsonBuf = Buffer.from(JSON.stringify(gltf), "utf8");
  const jsonPad = (4 - (jsonBuf.byteLength % 4)) % 4;
  if (jsonPad) jsonBuf = Buffer.concat([jsonBuf, Buffer.alloc(jsonPad, 0x20)]);

  const totalLen = 12 + 8 + jsonBuf.byteLength + 8 + binBuf.byteLength;
  const out = Buffer.alloc(totalLen);
  out.writeUInt32LE(0x46546c67, 0); // glTF
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(totalLen, 8);
  out.writeUInt32LE(jsonBuf.byteLength, 12);
  out.writeUInt32LE(0x4e4f534a, 16); // JSON
  jsonBuf.copy(out, 20);
  const binHeader = 20 + jsonBuf.byteLength;
  out.writeUInt32LE(binBuf.byteLength, binHeader);
  out.writeUInt32LE(0x004e4942, binHeader + 4); // BIN\0
  binBuf.copy(out, binHeader + 8);
  return { out, min, max, tris: idxArr.length / 3 };
}

const EARTH_COLOR = [128, 108, 86];
const DARK_EARTH = [118, 99, 79];

const TRENCHES = [
  {
    name: "trench_small",
    build: () => makeArcTrench({ halfW: 2.3, zCenter: -0.7, bowDepth: 1.5, height: 1.02, width: 2.2, segments: 12, seed: 1, color: EARTH_COLOR }),
  },
  {
    name: "trench_short",
    build: () => makeArcTrench({ halfW: 4.1, zCenter: -4.1, bowDepth: 1.1, height: 1.18, width: 2.6, segments: 14, seed: 2, color: EARTH_COLOR }),
  },
  {
    name: "trench_big",
    build: () => makeArcTrench({ halfW: 3.9, zCenter: -4.7, bowDepth: 1.4, height: 1.52, width: 3.1, segments: 14, seed: 3, color: DARK_EARTH }),
  },
  {
    name: "trench_long",
    build: () => makeArcTrench({ halfW: 9.2, zCenter: -4.8, bowDepth: 1.5, height: 1.68, width: 3.2, segments: 20, seed: 4, color: EARTH_COLOR }),
  },
  {
    name: "trench_giant",
    build: () => makeArcTrench({ halfW: 5.5, zCenter: -3.7, bowDepth: 1.3, height: 1.82, width: 3.4, segments: 16, seed: 5, color: DARK_EARTH }),
  },
  {
    name: "trench_vehicle",
    build: () => makeVehicleRevetment({ halfW: 4.6, halfD: 5.0, cornerR: 1.6, height: 1.95, width: 2.8, seed: 6, color: EARTH_COLOR }),
  },
];

mkdirSync(OUT_DIR, { recursive: true });
for (const spec of TRENCHES) {
  const mesh = spec.build();
  const { out, min, max, tris } = encodeGlb(spec.name, mesh);
  const path = join(OUT_DIR, `${spec.name}.glb`);
  writeFileSync(path, out);
  console.log(
    `${spec.name.padEnd(15)} tris=${String(tris).padStart(4)} bytes=${String(out.byteLength).padStart(6)} ` +
    `min=[${min.map((n) => n.toFixed(2)).join(", ")}] max=[${max.map((n) => n.toFixed(2)).join(", ")}]`,
  );
}
