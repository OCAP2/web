#!/usr/bin/env node
/**
 * Generates the low-poly unit silhouettes used by the CesiumJS 3D viewer.
 *
 *   node scripts/generate-unit-models.mjs
 *
 * Output: public/models/units/<EntityType>.glb (zeus and unknown stay icon-only),
 * plus manUnconscious.glb and manDead.glb for the soldier life states, the bare
 * manStand/manCrouch/manProne stances, and the weapon*.glb and kit*.glb
 * attachments that mount on them. The socket table is at the bottom of this file.
 *
 * Conventions (glTF 2.0): right-handed, metres, +Y up, +Z forward, +X left.
 * The ground pivot is y = 0 and the footprint is centred on X = Z = 0. The tank
 * is centred on its hull so the gun does not push the vehicle off its position.
 * Lying soldiers point their head toward +Z and their feet toward -Z.
 * Attachments keep their origin at the mount point instead of the ground pivot.
 *
 * Every model is a union of closed solids. Each solid is checked for
 * watertightness and oriented by signed volume when it is added, so outward CCW
 * winding is guaranteed rather than hand-maintained per face.
 */
import { Buffer } from "node:buffer";
import console from "node:console";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "public", "models", "units");

const MIN_TRIANGLES = 100;
const MIN_KIT_TRIANGLES = 40;
const MAX_TRIANGLES = 800;
const GROUND_TOLERANCE = 0.001;
const CENTRE_TOLERANCE = 0.002;
const SIZE_TOLERANCE = 0.05;
const MAX_TOTAL_BYTES = 5 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Vector helpers
// ---------------------------------------------------------------------------

const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const length = (a) => Math.hypot(a[0], a[1], a[2]);
const normalize = (a) => scale(a, 1 / length(a));
const lerp = (a, b, t) => add(a, scale(sub(b, a), t));

// ---------------------------------------------------------------------------
// Solids: { points: vec3[], tris: [i, j, k][] }
// ---------------------------------------------------------------------------

/** Ear-clips a simple planar polygon; triangles keep the ring's own winding. */
function triangulate(ring) {
  let normal = [0, 0, 0];
  for (let i = 0; i < ring.length; i++) {
    normal = add(normal, cross(ring[i], ring[(i + 1) % ring.length]));
  }
  const turn = (a, b, c) => dot(cross(sub(ring[b], ring[a]), sub(ring[c], ring[a])), normal);
  const remaining = ring.map((_, i) => i);
  const tris = [];
  while (remaining.length > 3) {
    const n = remaining.length;
    let best = -1;
    let bestDiagonal = Infinity;
    for (let i = 0; i < n; i++) {
      const [a, b, c] = [remaining[(i + n - 1) % n], remaining[i], remaining[(i + 1) % n]];
      if (turn(a, b, c) <= 1e-12) continue;
      const blocked = remaining.some(
        (p) => p !== a && p !== b && p !== c
          && turn(a, b, p) >= 0 && turn(b, c, p) >= 0 && turn(c, a, p) >= 0,
      );
      const diagonal = length(sub(ring[c], ring[a]));
      if (!blocked && diagonal < bestDiagonal - 1e-9) {
        best = i;
        bestDiagonal = diagonal;
      }
    }
    if (best < 0) throw new Error("Cannot triangulate cap polygon");
    tris.push([remaining[(best + n - 1) % n], remaining[best], remaining[(best + 1) % n]]);
    remaining.splice(best, 1);
  }
  tris.push(remaining);
  return tris;
}

/** Skins consecutive rings and caps the ends. A one-point end ring makes a tip. */
function loft(rings) {
  const points = [];
  const tris = [];
  const starts = rings.map((ring) => {
    const start = points.length;
    points.push(...ring);
    return start;
  });
  for (let r = 0; r + 1 < rings.length; r++) {
    const [a, b] = [rings[r], rings[r + 1]];
    const [sa, sb] = [starts[r], starts[r + 1]];
    const n = Math.max(a.length, b.length);
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      if (a.length === 1) {
        tris.push([sa, sb + j, sb + i]);
      } else if (b.length === 1) {
        tris.push([sa + i, sa + j, sb]);
      } else if (length(sub(b[j], a[i])) <= length(sub(b[i], a[j])) + 1e-9) {
        tris.push([sa + i, sa + j, sb + j], [sa + i, sb + j, sb + i]);
      } else {
        tris.push([sa + i, sa + j, sb + i], [sa + j, sb + j, sb + i]);
      }
    }
  }
  if (rings[0].length > 1) {
    for (const [a, b, c] of triangulate(rings[0])) tris.push([c, b, a]);
  }
  const last = rings.length - 1;
  if (rings[last].length > 1) {
    for (const tri of triangulate(rings[last])) tris.push(tri.map((i) => starts[last] + i));
  }
  return { points, tris };
}

/** Axis-aligned box. */
const box = (x0, x1, y0, y1, z0, z1) => frustum([x0, x1, y0, z0, z1], [x0, x1, y1, z0, z1]);

/** Box with independent bottom and top rectangles, each [x0, x1, y, z0, z1]. */
function frustum(bottom, top) {
  const rect = ([x0, x1, y, z0, z1]) => [[x0, y, z0], [x1, y, z0], [x1, y, z1], [x0, y, z1]];
  return loft([rect(bottom), rect(top)]);
}

/** Extrudes a side profile of [z, y] points across X. The profile may be concave. */
const extrudeX = (profile, x0, x1) => loft([x0, x1].map((x) => profile.map(([z, y]) => [x, y, z])));

/** Surface of revolution from `from` toward `to`; profile is [distance, radius][]. */
function lathe(from, to, profile, sides = 8, phase = 0) {
  const axis = normalize(sub(to, from));
  const reference = Math.abs(axis[1]) > 0.95 ? [0, 0, 1] : [0, 1, 0];
  const u = normalize(cross(reference, axis));
  const v = cross(axis, u);
  return loft(profile.map(([distance, radius]) => {
    const centre = add(from, scale(axis, distance));
    if (radius === 0) return [centre];
    return Array.from({ length: sides }, (_, i) => {
      const angle = phase + (i / sides) * Math.PI * 2;
      return add(centre, add(scale(v, Math.cos(angle) * radius), scale(u, Math.sin(angle) * radius)));
    });
  }));
}

/** Straight (optionally tapered) rod between two points. */
const rod = (a, b, r0, r1 = r0, sides = 6, phase = 0) =>
  lathe(a, b, [[0, r0], [length(sub(b, a)), r1]], sides, phase);

/** Constant-thickness square tube following a polyline in the YZ-dominant plane. */
function rail(path, half) {
  return loft(path.map(([x, y, z]) => [
    [x - half, y - half, z], [x + half, y - half, z], [x + half, y + half, z], [x - half, y + half, z],
  ]));
}

/** Dished road wheel standing flat on y = 0, with its hub face outward from X = 0. */
function wheel(side, z, radius, width, outerX, sides = 10) {
  const y = radius * Math.cos(Math.PI / sides);
  return lathe(
    [side * (outerX - width), y, z], [side * outerX, y, z],
    [[0, radius], [width, radius], [width - 0.07, radius * 0.56]],
    sides, Math.PI / sides,
  );
}

/** Raised bevelled panel over part of a planar quad; pushed away from `inside`. */
function panel(quad, [u0, u1, v0, v1], inside, depth = 0.035, bevel = 0.035) {
  const at = (u, v) => lerp(lerp(quad[0], quad[1], u), lerp(quad[3], quad[2], u), v);
  const base = [at(u0, v0), at(u1, v0), at(u1, v1), at(u0, v1)];
  const centre = scale(base.reduce(add), 1 / 4);
  let normal = normalize(cross(sub(base[2], base[0]), sub(base[3], base[1])));
  if (dot(normal, sub(centre, inside)) < 0) normal = scale(normal, -1);
  const lift = (p, distance) => add(p, scale(normal, distance));
  return loft([
    base.map((p) => lift(p, -0.02)),
    base.map((p) => lift(add(p, scale(normalize(sub(centre, p)), bevel * Math.SQRT2)), depth)),
  ]);
}

/** Octagonal hull/fuselage ring: flat top, bottom and sides with chamfered corners. */
function octagon(z, bottom, top, halfWidth, cornerX = 0.5, cornerY = 0.3) {
  const [inner, rise] = [halfWidth * cornerX, (top - bottom) * cornerY];
  return [
    [-inner, bottom, z], [inner, bottom, z], [halfWidth, bottom + rise, z], [halfWidth, top - rise, z],
    [inner, top, z], [-inner, top, z], [-halfWidth, top - rise, z], [-halfWidth, bottom + rise, z],
  ];
}

/** Horizontal ring from the left half of a footprint, given as [x, z] front to back. */
const footprint = (y, half) => [
  ...half.map(([x, z]) => [x, y, z]),
  ...half.toReversed().map(([x, z]) => [-x, y, z]),
];

const mirror = (solid) => ({ ...solid, points: solid.points.map(([x, y, z]) => [-x, y, z]) });
const pair = (solid) => [solid, mirror(solid)];
const bothSides = (build) => [build(1), build(-1)];

/** Verifies a solid is closed and consistently wound, then makes it face outward. */
function orientSolid({ points, tris }, label) {
  const key = (i) => points[i].map((c) => Math.round(c * 1e6)).join(",");
  const edges = new Set();
  for (const tri of tris) {
    for (let i = 0; i < 3; i++) {
      const edge = `${key(tri[i])}|${key(tri[(i + 1) % 3])}`;
      if (edges.has(edge)) throw new Error(`${label}: duplicate directed edge`);
      edges.add(edge);
    }
  }
  for (const edge of edges) {
    const [a, b] = edge.split("|");
    if (a === b || !edges.has(`${b}|${a}`)) throw new Error(`${label}: solid is not watertight`);
  }
  const origin = points[0];
  let volume = 0;
  for (const [a, b, c] of tris) {
    const [pa, pb, pc] = [a, b, c].map((i) => sub(points[i], origin));
    volume += dot(pa, cross(pb, pc)) / 6;
  }
  if (Math.abs(volume) < 1e-9) throw new Error(`${label}: solid has no volume`);
  return tris.map(([a, b, c]) => (volume > 0 ? [a, b, c] : [a, c, b]).map((i) => points[i]));
}

// ---------------------------------------------------------------------------
// Unit models
// ---------------------------------------------------------------------------

/** Parachutist: legs, torso, plate carrier, pack and helmeted head, facing +Z. */
function soldierBody() {
  const torso = (y, halfWidth, front, back) => footprint(y, [
    [halfWidth * 0.62, front], [halfWidth, front * 0.35], [halfWidth, -back * 0.45], [halfWidth * 0.62, -back],
  ]);
  return [
    ...pair(loft([
      [[0.07, 0, -0.12], [0.2, 0, -0.12], [0.21, 0, 0.17], [0.08, 0, 0.17]],
      [[0.07, 0.07, -0.12], [0.2, 0.07, -0.12], [0.21, 0.07, 0.17], [0.08, 0.07, 0.17]],
      [[0.075, 0.12, -0.115], [0.195, 0.12, -0.115], [0.195, 0.115, 0.075], [0.085, 0.115, 0.075]],
      [[0.075, 0.24, -0.11], [0.195, 0.24, -0.11], [0.195, 0.24, 0.045], [0.075, 0.24, 0.045]],
    ])),
    ...pair(loft([[0.17, 0.135, -0.03, 0.062], [0.48, 0.13, 0.015, 0.082], [0.9, 0.105, -0.01, 0.105]].map(
      ([y, x, z, r]) => Array.from({ length: 6 }, (_, i) => {
        const angle = (i / 6) * Math.PI * 2;
        return [x + Math.cos(angle) * r, y, z + Math.sin(angle) * r * 1.1];
      }),
    ))),
    // Knee pads
    ...pair(frustum([0.07, 0.19, 0.42, 0.05, 0.12], [0.08, 0.18, 0.56, 0.05, 0.11])),
    loft([torso(0.84, 0.19, 0.12, 0.12), torso(1.04, 0.17, 0.11, 0.11), torso(1.38, 0.25, 0.14, 0.13), torso(1.49, 0.16, 0.08, 0.09)]),
    // Plate carrier, magazine pouches, backpack and its top roll
    frustum([-0.16, 0.16, 1.03, 0.05, 0.185], [-0.12, 0.12, 1.42, 0.05, 0.16]),
    ...[-0.1, 0, 0.1].map((x) => frustum([x - 0.042, x + 0.042, 1.04, 0.15, 0.235], [x - 0.038, x + 0.038, 1.18, 0.15, 0.22])),
    loft([
      footprint(0.98, [[0.15, -0.09], [0.15, -0.26], [0.11, -0.3]]),
      footprint(1.36, [[0.17, -0.09], [0.17, -0.28], [0.12, -0.33]]),
      footprint(1.47, [[0.13, -0.08], [0.13, -0.2], [0.09, -0.24]]),
    ]),
    // Neck and face, then a helmet with a brim
    rod([0, 1.44, 0], [0, 1.56, 0.01], 0.06),
    loft([
      footprint(1.52, [[0.045, 0.1], [0.075, 0.02], [0.05, -0.07]]),
      footprint(1.68, [[0.06, 0.115], [0.09, 0.02], [0.06, -0.09]]),
    ]),
    loft([
      ...[[1.61, 0.128, 0.0], [1.665, 0.142, 0.006], [1.755, 0.108, 0.0]].map(([y, r, z]) =>
        Array.from({ length: 8 }, (_, i) => {
          const angle = ((i + 0.5) / 8) * Math.PI * 2;
          return [Math.cos(angle) * r, y, z + Math.sin(angle) * r * 1.14];
        })),
      [[0, 1.8, -0.005]],
    ]),
    frustum([-0.09, 0.09, 1.65, 0.1, 0.19], [-0.08, 0.08, 1.685, 0.09, 0.16]),
  ];
}

/** Upper arm, forearm and hand as one tapered, bent limb per side. */
const arm = (shoulder, elbow, hand) => [
  rod(shoulder, elbow, 0.078, 0.056),
  rod(elbow, hand, 0.056, 0.042),
];

/**
 * Poses a solid built in standing coordinates: local +Y follows `up` and local +Z
 * follows `forward`, squared up against `up`. `stretch` scales the local axes first.
 */
function place(solid, origin, up, forward, stretch = [1, 1, 1]) {
  const y = normalize(up);
  const z = normalize(sub(forward, scale(y, dot(forward, y))));
  const x = cross(y, z);
  return {
    ...solid,
    points: solid.points.map((p) => [x, y, z].reduce(
      (sum, axis, i) => add(sum, scale(axis, p[i] * stretch[i])), origin)),
  };
}

/** Tapered limb segment with a rounded cap over the joint at `from`. */
function limb(from, to, r0, r1) {
  return lathe(from, to, [[-r0 * 0.6, r0 * 0.6], [0, r0], [length(sub(to, from)), r1]], 6, Math.PI / 6);
}

/** Sleeve and mitten; `palm` is the direction the back of the hand faces. */
function soldierArm(shoulder, elbow, wrist, palm) {
  return [
    limb(shoulder, elbow, 0.095, 0.07),
    limb(elbow, wrist, 0.07, 0.05),
    place(frustum([-0.045, 0.045, -0.032, -0.02, 0.13], [-0.04, 0.04, 0.032, -0.02, 0.12]), wrist, palm, sub(wrist, elbow)),
  ];
}

/** Trouser leg and boot; the sole is square to the shin unless `up` says otherwise. */
function soldierLeg(hip, knee, ankle, toe, up = sub(knee, ankle)) {
  const sole = (y, half, heel, front) => [[-half, y, heel], [half, y, heel], [half, y, front], [-half, y, front]];
  return [
    limb(hip, knee, 0.135, 0.098),
    limb(knee, ankle, 0.1, 0.074),
    place(loft([sole(-0.12, 0.068, -0.11, 0.19), sole(-0.04, 0.068, -0.11, 0.18), sole(0.05, 0.066, -0.09, 0.075)]), ankle, up, toe),
  ];
}

/** Torso, chest rig and optional backpack in standing coordinates, hips at y = 0.9. */
function soldierTorso({ pack }) {
  const ring = (y, halfWidth, front, back) => footprint(y, [
    [halfWidth * 0.64, front], [halfWidth, front * 0.35], [halfWidth, -back * 0.45], [halfWidth * 0.64, -back],
  ]);
  return [
    loft([ring(0.83, 0.18, 0.12, 0.13), ring(1.06, 0.19, 0.125, 0.13), ring(1.4, 0.255, 0.15, 0.14), ring(1.54, 0.16, 0.085, 0.1)]),
    frustum([-0.185, 0.185, 1.06, 0.03, 0.2], [-0.15, 0.15, 1.46, 0.03, 0.175]),
    ...[-0.122, 0, 0.122].map((x) => frustum([x - 0.052, x + 0.052, 1.07, 0.15, 0.255], [x - 0.046, x + 0.046, 1.23, 0.15, 0.235])),
    ...(pack ? [loft([
      footprint(1.02, [[0.16, -0.09], [0.16, -0.25], [0.12, -0.29]]),
      footprint(1.4, [[0.18, -0.09], [0.18, -0.27], [0.13, -0.32]]),
      footprint(1.51, [[0.14, -0.07], [0.14, -0.19], [0.1, -0.23]]),
    ])] : []),
  ];
}

/** Neck, face and domed helmet with a brim, relative to the neck base. */
function soldierHead() {
  const dome = (y, r) => Array.from({ length: 8 }, (_, i) => {
    const angle = ((i + 0.5) / 8) * Math.PI * 2;
    return [Math.cos(angle) * r, y, Math.sin(angle) * r * 1.1];
  });
  return [
    rod([0, -0.04, -0.005], [0, 0.1, 0.005], 0.075),
    loft([
      footprint(0.045, [[0.05, 0.115], [0.085, 0.03], [0.06, -0.08]]),
      footprint(0.2, [[0.07, 0.135], [0.1, 0.03], [0.07, -0.1]]),
    ]),
    loft([dome(0.115, 0.153), dome(0.18, 0.166), dome(0.275, 0.135), dome(0.33, 0.075), [[0, 0.35, 0]]]),
    frustum([-0.105, 0.105, 0.16, 0.1, 0.205], [-0.09, 0.09, 0.2, 0.09, 0.175]),
  ];
}

/** Standing in a combat stance with the rifle levelled along +Z. */
function man() {
  const up = [0, 1, 0];
  const forward = [0, 0, 1];
  return [
    ...soldierTorso({ pack: true }),
    ...soldierHead().map((solid) => place(solid, [0, 1.5, 0.01], up, forward)),
    // Left foot leads; both boots stay flat on the ground
    ...soldierLeg([0.115, 0.9, 0.01], [0.165, 0.5, 0.17], [0.175, 0.12, 0.13], [0.12, 0, 1], up),
    ...soldierLeg([-0.115, 0.9, -0.01], [-0.17, 0.5, -0.03], [-0.19, 0.12, -0.19], [-0.25, 0, 1], up),
    // Left hand supports the handguard; right hand holds the grip
    ...soldierArm([0.262, 1.415, 0], [0.285, 1.19, 0.25], [0.04, 1.265, 0.5], [1, 0.3, 0]),
    ...soldierArm([-0.262, 1.415, 0], [-0.285, 1.14, 0.1], [-0.09, 1.23, 0.26], [-1, 0.3, 0]),
    // Oversized rifle: stock, receiver, magazine, handguard, barrel and optic
    ...[
      extrudeX([[0.13, 1.23], [0.13, 1.38], [0.32, 1.375], [0.32, 1.3]], -0.034, 0.034),
      box(-0.042, 0.042, 1.27, 1.39, 0.3, 0.56),
      extrudeX([[0.4, 1.28], [0.49, 1.28], [0.55, 1.08], [0.47, 1.06]], -0.026, 0.026),
      rod([0, 1.335, 0.54], [0, 1.335, 0.82], 0.058, 0.05),
      lathe([0, 1.34, 0.8], [0, 1.34, 1.08], [[0, 0.03], [0.17, 0.028], [0.18, 0.042], [0.28, 0.042]], 6),
      frustum([-0.034, 0.034, 1.38, 0.34, 0.5], [-0.026, 0.026, 1.465, 0.36, 0.49]),
    ].map((solid) => ({ ...solid, points: solid.points.map((p) => add(p, [-0.03, 0, 0])) })),
  ];
}

/** Curled on the right side: head toward +Z, chest and knees toward +X. */
function manUnconscious() {
  const chest = [1, 0, 0];
  return [
    ...soldierTorso({ pack: true }).map((solid) => place(solid, [0, 0.235, -0.9], [0, 0, 1], chest, [0.92, 1, 1])),
    ...soldierHead().map((solid) => place(solid, [0.02, 0.2, 0.6], [0.12, -0.14, 1], chest)),
    // Lower leg on the ground, upper leg drawn further forward over it
    ...soldierLeg([0, 0.125, 0], [0.37, 0.092, -0.2], [0.06, 0.099, -0.39], chest),
    ...soldierLeg([0.02, 0.335, 0], [0.43, 0.23, -0.04], [0.24, 0.13, -0.35], chest),
    // Lower arm reaches out past the face; upper arm folds down in front of the chest
    ...soldierArm([0.08, 0.1, 0.48], [0.4, 0.07, 0.52], [0.42, 0.05, 0.78], [0, 1, 0]),
    ...soldierArm([0.05, 0.375, 0.5], [0.35, 0.27, 0.32], [0.55, 0.06, 0.4], [0, 1, 0]),
  ];
}

/** Supine with splayed limbs: head toward +Z, chest toward the sky. */
function manDead() {
  const sky = [0, 1, 0];
  return [
    ...soldierTorso({ pack: false }).map((solid) => place(solid, [0, 0.119, -0.9], [0, 0, 1], sky, [1.08, 1, 0.85])),
    // Head rolled slightly to one side
    ...soldierHead().map((solid) => place(solid, [0, 0.144, 0.6], [0.04, 0, 1], [-0.2, 1, 0], [1, 1, 0.85])),
    ...soldierLeg([0.115, 0.125, 0], [0.22, 0.11, -0.39], [0.31, 0.116, -0.74], [0.75, 1, 0]),
    ...soldierLeg([-0.115, 0.125, 0], [-0.19, 0.11, -0.4], [-0.23, 0.116, -0.76], [-0.9, 1, 0]),
    ...soldierArm([0.25, 0.1, 0.5], [0.43, 0.07, 0.27], [0.5, 0.05, 0.02], sky),
    ...soldierArm([-0.25, 0.1, 0.5], [-0.46, 0.07, 0.36], [-0.52, 0.05, 0.12], sky),
  ];
}

// ---------------------------------------------------------------------------
// Modular stances: no baked weapon or pack, sockets for the attachments below
// ---------------------------------------------------------------------------

/**
 * Marks solids that are meant to touch. On a body: "grip" and "support" hands for
 * weapons, "back" for slung kit, "sling" for the shoulder and hip under the
 * launcher's webbing. On slung kit: "mount" for the parts that may touch the body.
 * The fit check rejects every other contact.
 */
const contact = (part, solids) => solids.map((solid) => ({ ...solid, part }));

/** Torso with a slim plate carrier front and back, and low magazine pouches. */
function stanceTorso() {
  const ring = (y, halfWidth, front, back) => footprint(y, [
    [halfWidth * 0.64, front], [halfWidth, front * 0.35], [halfWidth, -back * 0.45], [halfWidth * 0.64, -back],
  ]);
  return contact("back", [
    loft([ring(0.83, 0.18, 0.12, 0.13), ring(1.06, 0.19, 0.125, 0.13), ring(1.4, 0.255, 0.15, 0.14), ring(1.54, 0.16, 0.085, 0.1)]),
    frustum([-0.155, 0.155, 1.06, 0.03, 0.185], [-0.115, 0.115, 1.45, 0.03, 0.165]),
    frustum([-0.14, 0.14, 1.03, STANCE_BACK_Z, -0.03], [-0.125, 0.125, 1.43, STANCE_BACK_Z, -0.03]),
    ...[-0.105, 0, 0.105].map((x) => frustum([x - 0.045, x + 0.045, 1.07, 0.15, 0.225], [x - 0.04, x + 0.04, 1.21, 0.15, 0.21])),
  ]);
}

/** Rear face of the plate carrier in standing coordinates; slung kit seats on it. */
const STANCE_BACK_Z = -0.16;

/**
 * Torso frame leaning forward by `pitchDeg` about the hips, which sit at y = 0.9
 * in standing coordinates. The back sockets live in this frame, so slung kit
 * fits the torso the same way in every stance.
 */
function torsoFrame(hips, pitchDeg, stretch = [1, 1, 1]) {
  const pitch = (pitchDeg * Math.PI) / 180;
  const up = [0, Math.cos(pitch), Math.sin(pitch)];
  const forward = [0, -Math.sin(pitch), Math.cos(pitch)];
  const origin = sub(hips, scale(up, 0.9 * stretch[1]));
  const offset = (p, y, z) => add(p, add(scale(up, y), scale(forward, z)));
  const at = ([x, y, z]) => offset(add(origin, [x * stretch[0], 0, 0]), y * stretch[1], z * stretch[2]);
  // The pack sinks 8 mm into the carrier so the mating faces never z-fight. The
  // launcher clears the pack's full depth and bridges the gap with its own sling.
  const rto = offset(at([0, 1.32, STANCE_BACK_Z]), 0, 0.008);
  return {
    at,
    solids: stanceTorso().map((solid) => place(solid, origin, up, forward, stretch)),
    sockets: { rto: { at: rto, pitchDeg }, launcher: { at: offset(rto, -0.12, -0.172), pitchDeg } },
  };
}

/** Elbow or knee cap that closes the crease between two limb segments. */
const joint = ([x, y, z], radius) =>
  lathe([x - radius, y, z], [x + radius, y, z], [[0, 0], [radius * 0.45, radius], [radius * 1.55, radius], [radius * 2, 0]], 6);

/** Leg with a knee cap; the left hip carries the launcher's lower sling. */
function stanceLeg(hip, knee, ankle, toe, up) {
  const [thigh, ...rest] = soldierLeg(hip, knee, ankle, toe, up);
  return [...(hip[0] > 0 ? contact("sling", [thigh]) : [thigh]), ...rest, joint(knee, 0.106)];
}

/** Both arms posed on the weapon socket: right fist on the grip, left palm under the forend. */
function stanceArms(weapon, left, right) {
  const grip = add(weapon, [-0.008, -0.062, -0.105]);
  const support = add(weapon, [0.085, -0.02, 0.24]);
  return [
    ...contact("sling", [limb(right.shoulder, right.elbow, 0.092, 0.068)]),
    joint(right.elbow, 0.069),
    limb(right.elbow, grip, 0.068, 0.043),
    ...contact("grip", [place(
      frustum([-0.043, 0.043, -0.042, -0.015, 0.138], [-0.038, 0.038, 0.034, -0.015, 0.132]), grip, [-1, 0, 0], [0, 0, 1])]),
    limb(left.shoulder, left.elbow, 0.092, 0.068),
    joint(left.elbow, 0.069),
    limb(left.elbow, support, 0.068, 0.045),
    ...contact("support", [place(
      frustum([-0.045, 0.045, -0.035, -0.02, 0.15], [-0.04, 0.04, 0.03, -0.02, 0.14]), support, [0, -1, 0], [-1, 0, 0.08])]),
  ];
}

/** Standing, weapon shouldered and levelled along +Z. */
function manStand() {
  const up = [0, 1, 0];
  const torso = torsoFrame([0, 0.9, 0], 0);
  const weapon = [-0.115, 1.365, 0.44];
  return {
    solids: [
      ...torso.solids,
      ...soldierHead().map((solid) => place(solid, [-0.01, 1.5, 0.015], up, [0, 0, 1])),
      ...stanceLeg([0.115, 0.9, 0.01], [0.165, 0.5, 0.17], [0.175, 0.12, 0.13], [0.12, 0, 1], up),
      ...stanceLeg([-0.115, 0.9, -0.01], [-0.17, 0.5, -0.03], [-0.19, 0.12, -0.19], [-0.25, 0, 1], up),
      ...stanceArms(weapon,
        { shoulder: torso.at([0.245, 1.415, 0.045]), elbow: [0.2, 1.24, 0.35] },
        { shoulder: torso.at([-0.25, 1.415, 0]), elbow: [-0.36, 1.17, 0.13] }),
    ],
    sockets: { weapon: { at: weapon, pitchDeg: 0 }, ...torso.sockets },
  };
}

/** Kneeling on the right knee and sitting back on the heel, left foot planted ahead. */
function manCrouch() {
  const up = [0, 1, 0];
  const torso = torsoFrame([0, 0.325, -0.1], 12);
  const weapon = [-0.115, 0.805, 0.45];
  return {
    solids: [
      ...torso.solids,
      ...soldierHead().map((solid) => place(solid, add(torso.at([-0.01, 1.5, 0]), [0, -0.01, 0.02]), [0, 1, 0.06], [0, 0, 1])),
      ...stanceLeg([0.115, 0.325, -0.1], [0.185, 0.5, 0.25], [0.18, 0.12, 0.23], [0.12, 0, 1], up),
      // Shin and instep lie along the ground, so the sole faces the sky
      ...stanceLeg([-0.115, 0.325, -0.1], [-0.2, 0.1, 0.21], [-0.17, 0.072, -0.22], [0.05, 0, -1], [0, -1, 0]),
      ...stanceArms(weapon,
        { shoulder: torso.at([0.245, 1.415, 0.045]), elbow: [0.205, 0.68, 0.35] },
        { shoulder: torso.at([-0.25, 1.415, 0]), elbow: [-0.36, 0.6, 0.15] }),
    ],
    sockets: { weapon: { at: weapon, pitchDeg: 0 }, ...torso.sockets },
  };
}

/** Prone on the belly with both elbows propped on the ground and feet turned out. */
function manProne() {
  const torso = torsoFrame([0, 0.15, 0], 84, [1, 0.95, 0.8]);
  const weapon = [-0.18, 0.2, 0.865];
  return {
    solids: [
      ...torso.solids,
      rod(torso.at([0, 1.46, 0]), [0.03, 0.215, 0.72], 0.08, 0.07),
      ...soldierHead().map((solid) => place(solid, [0.04, 0.157, 0.7], [0, 1, 0.2], [0, 0, 1], [1, 0.93, 1])),
      ...stanceLeg([0.11, 0.135, 0], [0.2, 0.1, -0.32], [0.27, 0.08, -0.585], [1, -0.05, -0.1]),
      ...stanceLeg([-0.11, 0.135, 0], [-0.24, 0.1, -0.31], [-0.29, 0.08, -0.575], [-1, -0.05, -0.1]),
      ...stanceArms(weapon,
        { shoulder: [0.235, 0.2, 0.53], elbow: [0.2, 0.08, 0.83] },
        { shoulder: [-0.245, 0.2, 0.49], elbow: [-0.4, 0.08, 0.59] }),
    ],
    sockets: { weapon: { at: weapon, pitchDeg: 0 }, ...torso.sockets },
  };
}

function car() {
  const glassInside = [0, 1.4, 0];
  const corner = (side, top, z) => [side * (top ? 0.72 : 0.86), top ? 1.8 : 1.14, z];
  const pillar = (side, zBottom, zTop, w) => {
    const [b, t] = [corner(side, false, zBottom), corner(side, true, zTop)];
    return loft([b, t].map(([x, y, z]) => [[x - 0.05, y, z - w], [x + 0.05, y, z - w], [x + 0.05, y, z + w], [x - 0.05, y, z + w]]));
  };
  return [
    ...[1.42, -1.42].flatMap((z) => bothSides((side) => wheel(side, z, 0.43, 0.3, 1.0, 12))),
    // Body side with open wheel arches, over a narrower chassis tub
    extrudeX([
      [2.2, 0.52], [2.24, 0.88], [2.12, 1.06], [0.9, 1.16], [-2.16, 1.16], [-2.22, 1.08], [-2.2, 0.55],
      [-1.98, 0.52], [-1.9, 0.76], [-1.68, 0.95], [-1.16, 0.95], [-0.94, 0.76], [-0.86, 0.44],
      [0.86, 0.44], [0.94, 0.76], [1.16, 0.95], [1.68, 0.95], [1.9, 0.76], [1.98, 0.52],
    ], -0.93, 0.93),
    box(-0.62, 0.62, 0.36, 0.98, -1.95, 1.95),
    // Raised bonnet with a centre bulge
    loft([
      [[-0.74, 1.0, 2.1], [0.74, 1.0, 2.1], [0.78, 1.1, 0.8], [-0.78, 1.1, 0.8]],
      [[-0.6, 1.13, 1.98], [0.6, 1.13, 1.98], [0.66, 1.24, 0.84], [-0.66, 1.24, 0.84]],
    ]),
    // Recessed glasshouse, pillars and overhanging roof
    frustum([-0.8, 0.8, 1.12, -1.0, 0.8], [-0.66, 0.66, 1.8, -0.9, 0.26]),
    ...bothSides((side) => pillar(side, 0.84, 0.28, 0.06)),
    ...bothSides((side) => pillar(side, -0.12, -0.2, 0.05)),
    ...bothSides((side) => pillar(side, -1.02, -0.92, 0.07)),
    loft([
      footprint(1.77, [[0.7, 0.4], [0.8, 0.28], [0.8, -0.96], [0.72, -1.04]]),
      footprint(1.9, [[0.58, 0.26], [0.67, 0.16], [0.67, -0.86], [0.6, -0.94]]),
    ]),
    // Open-looking cargo tub with side rails and covered load
    ...bothSides((side) => box(side * 0.855 - 0.055, side * 0.855 + 0.055, 1.13, 1.32, -2.14, -1.08)),
    box(-0.82, 0.82, 1.12, 1.3, -2.18, -2.08),
    frustum([-0.66, 0.66, 1.14, -2.0, -1.12], [-0.5, 0.5, 1.46, -1.88, -1.12]),
    // Bumper, grille, lamps, mirrors, sills and spare wheel
    loft([
      footprint(0.46, [[0.72, 2.3], [0.96, 2.14], [0.96, 2.02]]),
      footprint(0.66, [[0.72, 2.3], [0.96, 2.14], [0.96, 2.02]]),
    ]),
    panel([[-0.93, 0.6, 2.21], [0.93, 0.6, 2.21], [0.93, 0.88, 2.24], [-0.93, 0.88, 2.24]], [0.27, 0.73, 0.2, 0.95], glassInside, 0.03, 0.03),
    ...bothSides((side) => rod([side * 0.7, 0.79, 2.18], [side * 0.7, 0.79, 2.29], 0.105, 0.09, 8, Math.PI / 8)),
    ...bothSides((side) => frustum(
      [Math.min(side * 0.84, side * 0.99), Math.max(side * 0.84, side * 0.99), 1.24, 0.6, 0.67],
      [Math.min(side * 0.82, side * 0.99), Math.max(side * 0.82, side * 0.99), 1.4, 0.6, 0.67],
    )),
    lathe([0, 0.92, -2.18], [0, 0.92, -2.3], [[0, 0.34], [0.12, 0.34], [0.08, 0.18]], 10, Math.PI / 10),
  ];
}

function truck() {
  const cabInside = [0, 1.8, 2.7];
  const cabSide = (side) => [[side * 1.16, 1.3, 1.85], [side * 1.16, 1.3, 3.3], [side * 1.16, 2.55, 3.3], [side * 1.16, 2.55, 1.85]];
  // Canvas tilt: the rings alternate so the hoops read as ribs under directional light.
  const canvasRing = (z, grow) => [
    [1.16 + grow, 1.3], [1.16 + grow, 2.36 + grow], [0.92 + grow, 2.76 + grow], [0.42, 2.94 + grow],
  ].flatMap(([x, y], i, half) => (i === half.length - 1 ? [[x, y, z], [-x, y, z]] : [[x, y, z]]))
    .concat([[-0.92 - grow, 2.76 + grow, z], [-1.16 - grow, 2.36 + grow, z], [-1.16 - grow, 1.3, z]]);
  return [
    ...[2.7, -1.35, -2.6].flatMap((z) => bothSides((side) => wheel(side, z, 0.54, 0.36, 1.23))),
    ...bothSides((side) => box(side * 0.45 - 0.08, side * 0.45 + 0.08, 0.72, 0.98, -3.6, 3.3)),
    ...[2.7, -1.35, -2.6].map((z) => box(-0.95, 0.95, 0.42, 0.62, z - 0.1, z + 0.1)),
    // Forward-control cab with a wheel arch and raked windshield
    extrudeX([
      [3.58, 0.72], [3.64, 1.5], [3.56, 1.62], [3.2, 2.56], [3.06, 2.66], [1.8, 2.66], [1.74, 2.5], [1.74, 0.8],
      [2.06, 0.8], [2.16, 1.1], [2.38, 1.25], [3.02, 1.25], [3.24, 1.1], [3.34, 0.72],
    ], -1.16, 1.16),
    box(-0.78, 0.78, 0.7, 1.4, 2.0, 3.4),
    ...[[0.05, 0.48], [0.52, 0.95]].map(([u0, u1]) =>
      panel([[-1.16, 1.62, 3.56], [1.16, 1.62, 3.56], [1.16, 2.56, 3.2], [-1.16, 2.56, 3.2]], [u0, u1, 0.08, 0.92], cabInside, 0.03, 0.05)),
    ...bothSides((side) => panel(cabSide(side), [0.12, 0.88, 0.42, 0.95], cabInside, 0.03, 0.05)),
    extrudeX([[3.5, 2.5], [3.16, 2.66], [3.02, 2.74], [3.1, 2.56]], -1.1, 1.1),
    panel([[-1.16, 0.72, 3.58], [1.16, 0.72, 3.58], [1.16, 1.5, 3.64], [-1.16, 1.5, 3.64]], [0.24, 0.76, 0.42, 0.95], cabInside, 0.03, 0.04),
    frustum([-1.2, 1.2, 0.56, 3.42, 3.7], [-1.2, 1.2, 0.86, 3.42, 3.7]),
    ...bothSides((side) => rod([side * 0.88, 1.08, 3.58], [side * 0.88, 1.08, 3.69], 0.13, 0.11)),
    ...bothSides((side) => box(side * 1.2 - 0.05, side * 1.2 + 0.05, 1.75, 2.2, 3.34, 3.4)),
    // Cargo floor, drop sides and ribbed canvas tilt
    box(-1.2, 1.2, 1.1, 1.3, -3.7, 1.42),
    ...bothSides((side) => box(side * 1.2 - 0.05, side * 1.2 + 0.05, 1.28, 1.74, -3.68, 1.4)),
    loft([
      canvasRing(-3.62, 0.0), canvasRing(-3.5, 0.06), canvasRing(-2.35, 0), canvasRing(-1.15, 0.06),
      canvasRing(0.05, 0), canvasRing(1.22, 0.06), canvasRing(1.36, 0),
    ]),
    // Fuel tanks between the axles
    ...bothSides((side) => frustum([side * 0.85 - 0.2, side * 0.85 + 0.2, 0.52, -0.4, 1.15], [side * 0.85 - 0.26, side * 0.85 + 0.26, 1.02, -0.45, 1.2])),
  ];
}

function apc() {
  const inside = [0, 1.2, 0];
  // Half-section from keel to roof: belly, sponson underside, shoulder, roof edge.
  const section = (z, belly, bellyY, wide, sponsonY, shoulderY, roof, roofY) => {
    const half = [[belly, bellyY], [belly, sponsonY - 0.05], [wide, sponsonY], [wide, shoulderY], [roof, roofY]];
    return [...half.map(([x, y]) => [x, y, z]), ...half.toReversed().map(([x, y]) => [-x, y, z])];
  };
  return [
    ...[2.45, 0.98, -0.62, -2.09].flatMap((z) => bothSides((side) => wheel(side, z, 0.58, 0.38, 1.45))),
    loft([
      section(-3.6, 0.85, 0.72, 1.28, 1.14, 1.32, 0.95, 1.78),
      section(-3.35, 0.95, 0.5, 1.36, 1.14, 1.32, 1.0, 1.9),
      section(1.35, 0.95, 0.45, 1.36, 1.14, 1.32, 1.0, 1.9),
      section(2.9, 0.92, 0.5, 1.2, 1.12, 1.24, 0.92, 1.42),
      section(3.6, 0.8, 0.86, 0.9, 1.04, 1.1, 0.82, 1.14),
    ]),
    // Trim vane on the glacis, driver's hatch, lamps and rear ramp
    panel([[-1.0, 1.42, 2.9], [1.0, 1.42, 2.9], [1.0, 1.9, 1.35], [-1.0, 1.9, 1.35]], [0.14, 0.86, 0.06, 0.5], inside, 0.06, 0.06),
    panel([[-0.85, 0.72, -3.6], [0.85, 0.72, -3.6], [0.85, 1.78, -3.6], [-0.85, 1.78, -3.6]], [0.12, 0.88, 0.1, 0.92], inside, 0.03, 0.05),
    ...bothSides((side) => frustum([side * 0.95 - 0.13, side * 0.95 + 0.13, 1.22, 2.95, 3.2], [side * 0.95 - 0.1, side * 0.95 + 0.1, 1.44, 2.95, 3.1])),
    // Low angular turret, sensor head and autocannon
    lathe([0, 1.86, -0.15], [0, 2.0, -0.15], [[0, 0.82], [0.14, 0.78]], 8, Math.PI / 8),
    loft([
      footprint(1.98, [[0.28, 0.72], [0.62, 0.3], [0.62, -0.6], [0.46, -0.9]]),
      footprint(2.12, [[0.3, 0.78], [0.7, 0.32], [0.7, -0.64], [0.5, -0.96]]),
      footprint(2.36, [[0.22, 0.4], [0.46, 0.16], [0.46, -0.5], [0.36, -0.72]]),
    ]),
    frustum([-0.17, 0.17, 2.02, 0.5, 0.98], [-0.13, 0.13, 2.28, 0.4, 0.88]),
    lathe([0, 2.15, 0.9], [0, 2.15, 2.75], [[0, 0.085], [0.45, 0.075], [0.5, 0.05], [1.62, 0.045], [1.64, 0.075], [1.85, 0.075]], 6),
    frustum([0.12, 0.38, 2.32, -0.16, 0.14], [0.14, 0.36, 2.5, -0.14, 0.1]),
    lathe([-0.22, 2.32, -0.3], [-0.22, 2.42, -0.3], [[0, 0.2], [0.1, 0.17]], 6),
  ];
}

function tank() {
  const track = [
    [-2.95, 0], [2.65, 0], [3.4, 0.5], [3.58, 0.82], [3.4, 1.08], [-3.4, 1.08], [-3.62, 0.8], [-3.5, 0.48],
  ];
  return [
    ...bothSides((side) => extrudeX(track, side * 1.1, side * 1.7)),
    ...[-2.6, -1.56, -0.52, 0.52, 1.56, 2.6].flatMap((z) => bothSides((side) =>
      rod([side * 1.66, 0.42, z], [side * 1.76, 0.42, z], 0.4, 0.34, 8, Math.PI / 8))),
    // Lower hull between the tracks, upper hull with sloped glacis, side skirts
    extrudeX([[3.62, 0.98], [3.05, 0.42], [-3.2, 0.42], [-3.7, 0.98]], -1.12, 1.12),
    extrudeX([[3.8, 0.98], [3.72, 1.1], [1.95, 1.5], [-3.55, 1.5], [-3.8, 1.3], [-3.7, 0.96]], -1.62, 1.62),
    ...bothSides((side) => extrudeX(
      [[3.62, 1.1], [3.4, 0.86], [-3.45, 0.76], [-3.62, 1.0], [-3.55, 1.4], [2.35, 1.4]],
      side * 1.58, side * 1.8)),
    // Turret: undercut cheeks, wedge front, long bustle
    loft([
      footprint(1.48, [[0.55, 1.25], [1.2, 0.55], [1.2, -0.9], [0.95, -1.5]]),
      footprint(1.74, [[0.62, 1.75], [1.55, 0.62], [1.5, -1.35], [1.2, -2.5]]),
      footprint(2.16, [[0.5, 1.0], [1.2, 0.35], [1.16, -1.3], [0.98, -2.4]]),
    ]),
    // Bustle rack, mantlet and stepped gun with bore evacuator and muzzle collar
    frustum([-1.1, 1.1, 1.72, -2.86, -2.4], [-1.0, 1.0, 2.0, -2.8, -2.36]),
    loft([
      [[-0.42, 1.62, 1.1], [0.42, 1.62, 1.1], [0.42, 2.1, 1.0], [-0.42, 2.1, 1.0]],
      [[-0.24, 1.7, 2.02], [0.24, 1.7, 2.02], [0.24, 1.98, 1.96], [-0.24, 1.98, 1.96]],
    ]),
    lathe([0, 1.84, 1.9], [0, 1.84, 6.0], [
      [0, 0.13], [1.7, 0.115], [1.78, 0.17], [2.4, 0.17], [2.48, 0.105], [3.85, 0.09], [3.87, 0.125], [4.1, 0.125], [4.02, 0.07],
    ], 8, Math.PI / 8),
    // Commander's cupola with machine gun, loader's hatch and gunner's sight
    lathe([-0.5, 2.12, -0.45], [-0.5, 2.36, -0.45], [[0, 0.38], [0.18, 0.34], [0.24, 0.22]], 6),
    frustum([-0.56, -0.44, 2.34, -0.5, -0.05], [-0.54, -0.46, 2.5, -0.46, -0.1]),
    rod([-0.5, 2.43, -0.1], [-0.5, 2.43, 0.7], 0.032),
    lathe([0.52, 2.12, -0.5], [0.52, 2.24, -0.5], [[0, 0.32], [0.12, 0.27]], 6),
    frustum([0.34, 0.72, 2.1, 0.02, 0.4], [0.38, 0.68, 2.34, 0.04, 0.32]),
    // Engine deck louvres
    ...[-0.75, 0.75].map((x) => frustum([x - 0.6, x + 0.6, 1.48, -3.45, -2.95], [x - 0.54, x + 0.54, 1.57, -3.4, -3.0])),
  ];
}

function staticWeapon() {
  const hub = [0, 0.74, 0];
  const leg = (foot) => [
    rod(add(hub, scale(sub(foot, hub), 0.04)), add(foot, [0, 0.04, 0]), 0.05, 0.036),
    lathe(foot, add(foot, [0, 0.05, 0]), [[0, 0.095], [0.05, 0.06]], 6),
  ];
  // Each shield half is swept back from the centre line and leans rearward.
  const shieldHalf = (side) => {
    const face = (dz) => [
      [side * 0.075, 0.84, 0.42 + dz], [side * 0.42, 0.88, 0.25 + dz], [side * 0.56, 1.02, 0.17 + dz],
      [side * 0.52, 1.42, 0.09 + dz], [side * 0.36, 1.55, 0.13 + dz], [side * 0.075, 1.55, 0.28 + dz],
    ];
    return loft([face(0), face(0.035)]);
  };
  return [
    ...leg([0, 0, 0.78]),
    ...leg([0.6, 0, -0.6]),
    ...leg([-0.6, 0, -0.6]),
    // Tripod head, pintle and cradle
    lathe([0, 0.66, 0], [0, 0.82, 0], [[0, 0.1], [0.06, 0.13], [0.16, 0.09]], 8, Math.PI / 8),
    rod([0, 0.8, 0], [0, 1.04, 0], 0.055, 0.045, 8, Math.PI / 8),
    frustum([-0.085, 0.085, 1.0, -0.24, 0.24], [-0.1, 0.1, 1.08, -0.3, 0.3]),
    // Receiver, feed cover, ammunition boxes and spade grips
    box(-0.075, 0.075, 1.07, 1.25, -0.5, 0.36),
    frustum([-0.07, 0.07, 1.25, -0.28, 0.2], [-0.045, 0.045, 1.31, -0.24, 0.14]),
    ...bothSides((side) => frustum([side * 0.19 - 0.09, side * 0.19 + 0.09, 1.0, -0.2, 0.1], [side * 0.18 - 0.1, side * 0.18 + 0.1, 1.2, -0.2, 0.1])),
    ...bothSides((side) => rod([side * 0.02, 1.16, -0.48], [side * 0.11, 1.16, -0.62], 0.022)),
    ...bothSides((side) => rod([side * 0.11, 1.07, -0.62], [side * 0.11, 1.27, -0.62], 0.026)),
    ...bothSides(shieldHalf),
    extrudeX([[0.29, 1.34], [0.325, 1.34], [0.28, 1.55], [0.245, 1.55]], -0.08, 0.08),
    // Barrel: perforated-jacket bulk, slim barrel, flash hider
    lathe([0, 1.17, 0.34], [0, 1.17, 1.5], [
      [0, 0.062], [0.42, 0.055], [0.44, 0.034], [0.98, 0.03], [1.0, 0.05], [1.16, 0.056], [1.1, 0.03],
    ], 8, Math.PI / 8),
  ];
}

function staticMortar() {
  const elevation = (55 * Math.PI) / 180;
  const direction = [0, Math.sin(elevation), Math.cos(elevation)];
  const breech = [0, 0.13, -0.42];
  const along = (d, lift = 0) => add(add(breech, scale(direction, d)), [0, lift * Math.cos(elevation), -lift * Math.sin(elevation)]);
  const collar = along(0.8, -0.09);
  const foot = (side) => [side * 0.4, 0, 0.62];
  return [
    // Baseplate with raised hub and four stiffening ribs
    lathe([0, 0, -0.42], [0, 0.11, -0.42], [[0, 0.46], [0.045, 0.46], [0.075, 0.38], [0.08, 0.2], [0.13, 0.13]], 8, Math.PI / 8),
    ...[0, 1, 2, 3].map((i) => {
      const angle = (i / 4) * Math.PI * 2 + Math.PI / 4;
      const at = (r, y, w) => [Math.cos(angle) * r - Math.sin(angle) * w, y, -0.42 + Math.sin(angle) * r + Math.cos(angle) * w];
      return loft([
        [at(0.1, 0.05, -0.022), at(0.4, 0.05, -0.022), at(0.4, 0.05, 0.022), at(0.1, 0.05, 0.022)],
        [at(0.1, 0.14, -0.018), at(0.37, 0.09, -0.018), at(0.37, 0.09, 0.018), at(0.1, 0.14, 0.018)],
      ]);
    }),
    // Tube with breech cap, barrel bands and an open bore
    lathe(breech, along(1), [
      [-0.05, 0.05], [0.02, 0.09], [0.16, 0.09], [0.19, 0.072], [1.06, 0.068], [1.08, 0.085], [1.18, 0.085], [1.179, 0.055], [0.98, 0.05],
    ], 10, Math.PI / 10),
    lathe(along(0.72), along(0.88), [[0, 0.1], [0.16, 0.1]], 8, Math.PI / 8),
    // Bipod: yoke, splayed legs with feet, cross brace and elevating screw
    rod(add(collar, [-0.13, 0, 0]), add(collar, [0.13, 0, 0]), 0.04),
    ...bothSides((side) => rod(add(collar, [side * 0.1, 0, 0]), add(foot(side), [0, 0.035, 0]), 0.038, 0.028)),
    ...bothSides((side) => lathe(foot(side), add(foot(side), [0, 0.05, 0]), [[0, 0.08], [0.05, 0.045]], 6)),
    rod([-0.29, 0.26, 0.49], [0.29, 0.26, 0.49], 0.022),
    rod([0, 0.26, 0.49], add(collar, [0, 0.02, 0]), 0.03, 0.03),
    // Sight unit
    rod(along(0.8, 0.02), add(along(0.8, 0.02), [0.19, 0, 0]), 0.02),
    frustum([0.15, 0.22, 0.75, -0.02, 0.08], [0.155, 0.215, 0.92, -0.01, 0.07]),
  ];
}

function heli() {
  const mastZ = 1.6;
  const inside = [0, 1.6, 2];
  const blade = (quarter) => {
    const angle = Math.PI / 4 + (quarter * Math.PI) / 2;
    const [c, s] = [Math.cos(angle), Math.sin(angle)];
    const ring = (r, half, y, thick) => [[-half, y], [half, y], [half, y + thick], [-half, y + thick]].map(
      ([w, h]) => [c * r - s * w, h, mastZ + s * r + c * w]);
    // sqrt keeps the outer corners, not the blade centre line, on the 5.5 m radius.
    return loft([ring(0.2, 0.09, 3.24, 0.07), ring(0.95, 0.2, 3.24, 0.06), ring(Math.sqrt(5.5 ** 2 - 0.19 ** 2), 0.19, 3.21, 0.05)]);
  };
  return [
    // Nose, stepped cockpit, cabin and tapered tail boom
    loft([
      octagon(5.9, 0.98, 1.3, 0.3), octagon(5.35, 0.72, 1.56, 0.74), octagon(4.75, 0.62, 1.74, 0.98),
      octagon(3.75, 0.58, 2.42, 1.08), octagon(0.5, 0.58, 2.5, 1.1), octagon(-0.95, 1.12, 2.44, 0.68),
      octagon(-1.9, 1.66, 2.34, 0.32), octagon(-5.55, 1.98, 2.32, 0.14),
    ]),
    // Split windshield, cockpit doors and cabin doors
    ...bothSides((side) => panel(
      [[0, 1.74, 4.75], [side * 0.49, 1.74, 4.75], [side * 0.54, 2.42, 3.75], [0, 2.42, 3.75]], [0.07, 0.95, 0.06, 0.92], inside, 0.035, 0.05)),
    ...bothSides((side) => panel(
      [[side * 1.09, 1.0, 0.5], [side * 1.08, 1.0, 3.75], [side * 1.08, 1.86, 3.75], [side * 1.1, 1.9, 0.5]], [0.62, 0.95, 0.05, 1.0], inside, 0.04, 0.05)),
    ...bothSides((side) => panel(
      [[side * 1.09, 1.0, 0.5], [side * 1.08, 1.0, 3.75], [side * 1.08, 1.86, 3.75], [side * 1.1, 1.9, 0.5]], [0.08, 0.55, 0.05, 1.0], inside, 0.04, 0.05)),
    // Engine housing with exhausts, mast, hub and rotor cross
    loft([
      octagon(3.0, 2.4, 2.56, 0.42), octagon(2.3, 2.38, 2.86, 0.6), octagon(0.3, 2.38, 2.9, 0.62), octagon(-1.0, 2.3, 2.56, 0.34),
    ]),
    ...bothSides((side) => rod([side * 0.4, 2.62, 0.2], [side * 0.66, 2.72, -0.65], 0.15, 0.17)),
    rod([0, 2.8, mastZ], [0, 3.26, mastZ], 0.15, 0.1),
    lathe([0, 3.18, mastZ], [0, 3.4, mastZ], [[0, 0.24], [0.13, 0.3], [0.22, 0.12]], 6),
    ...[0, 1, 2, 3].map(blade),
    // Stub wings with rocket pods
    ...pair(loft([
      [[0.95, 1.22, 0.9], [0.95, 1.22, 2.0], [0.95, 1.36, 2.0], [0.95, 1.36, 0.9]],
      [[1.85, 1.16, 1.1], [1.85, 1.16, 1.75], [1.85, 1.24, 1.75], [1.85, 1.24, 1.1]],
    ])),
    ...bothSides((side) => lathe([side * 1.7, 1.0, 0.65], [side * 1.7, 1.0, 2.3], [[0, 0.15], [1.5, 0.18], [1.65, 0.11]], 8, Math.PI / 8)),
    // Skids with upturned toes, and splayed struts
    ...bothSides((side) => rail([[side * 1.12, 0.055, -0.5], [side * 1.12, 0.055, 3.9], [side * 1.12, 0.14, 4.25], [side * 1.12, 0.36, 4.55]], 0.055)),
    ...[0.5, 3.1].flatMap((z) => bothSides((side) => rod([side * 1.12, 0.08, z], [side * 0.55, 0.82, z], 0.055, 0.07))),
    // Swept fin, ventral fin, stabiliser and tail rotor disc with hub
    extrudeX([[-4.75, 2.2], [-5.4, 3.36], [-5.9, 3.36], [-5.65, 2.1]], -0.05, 0.05),
    extrudeX([[-4.9, 2.1], [-5.55, 2.1], [-5.75, 1.45], [-5.45, 1.45]], -0.045, 0.045),
    ...pair(loft([
      [[0.1, 2.12, -4.45], [0.1, 2.12, -3.85], [0.1, 2.2, -3.85], [0.1, 2.2, -4.45]],
      [[1.35, 2.14, -4.5], [1.35, 2.14, -4.1], [1.35, 2.18, -4.1], [1.35, 2.18, -4.5]],
    ])),
    rod([-0.085, 2.42, -5.3], [0.085, 2.42, -5.3], 0.52, 0.52, 10, Math.PI / 10),
    lathe([-0.2, 2.42, -5.3], [0.2, 2.42, -5.3], [[0, 0.07], [0.2, 0.15], [0.4, 0.07]], 6),
  ];
}

function plane() {
  // Diamond aerofoil between a root and a tip; `up` is the thickness direction.
  const aerofoil = (stations, up) => loft(stations.map(({ at, lead, trail, thick }) => {
    const ridge = lead + (trail - lead) * 0.38;
    const offset = scale(up, thick / 2);
    return [[...at, lead], add([...at, ridge], offset), [...at, trail], sub([...at, ridge], offset)];
  }));
  const gearWheel = (x, z, r, w) => {
    const y = r * Math.cos(Math.PI / 8);
    return rod([x - w / 2, y, z], [x + w / 2, y, z], r, r, 8, Math.PI / 8);
  };
  return [
    loft([
      [[0, 1.42, 7.1]], octagon(5.9, 1.12, 1.7, 0.3), octagon(4.4, 0.88, 1.98, 0.56), octagon(2.4, 0.74, 2.1, 0.74),
      octagon(-0.5, 0.7, 2.14, 0.84), octagon(-3.8, 0.78, 2.1, 0.8), octagon(-6.0, 0.98, 1.96, 0.52),
    ]),
    // Canopy with a raked windscreen, flowing into the dorsal spine
    loft([
      octagon(4.75, 1.74, 1.9, 0.22), octagon(3.85, 1.7, 2.62, 0.42), octagon(2.9, 1.7, 2.86, 0.47),
      octagon(1.6, 1.8, 2.62, 0.38), octagon(-3.2, 1.9, 2.24, 0.2),
    ]),
    // Side intakes and an exhaust nozzle with a recessed throat
    ...pair(loft([
      [[0.5, 0.92, 2.75], [1.12, 0.96, 2.5], [1.12, 1.76, 2.5], [0.5, 1.84, 2.75]],
      [[0.5, 0.84, 0.6], [1.2, 0.92, 0.6], [1.2, 1.74, 0.6], [0.5, 1.9, 0.6]],
      [[0.5, 0.9, -3.4], [0.84, 1.0, -3.4], [0.84, 1.66, -3.4], [0.5, 1.8, -3.4]],
    ])),
    lathe([0, 1.47, -5.9], [0, 1.47, -6.9], [[0, 0.5], [0.3, 0.54], [0.95, 0.4], [0.7, 0.3]], 10, Math.PI / 10),
    // Swept wings with wingtip missiles, and underwing tanks on pylons
    ...pair(aerofoil([
      { at: [0.6, 1.5], lead: 2.3, trail: -3.1, thick: 0.34 },
      { at: [5.82, 1.38], lead: -1.75, trail: -3.35, thick: 0.1 },
    ], [0, 1, 0])),
    ...bothSides((side) => lathe([side * 5.82, 1.38, -3.6], [side * 5.82, 1.38, -0.9], [[0, 0.08], [2.3, 0.08], [2.7, 0]], 6, Math.PI / 6)),
    ...bothSides((side) => lathe([side * 2.9, 0.98, -2.7], [side * 2.9, 0.98, 1.3], [[0, 0], [0.9, 0.22], [2.9, 0.22], [4.0, 0]], 8, Math.PI / 8)),
    ...bothSides((side) => box(side * 2.9 - 0.05, side * 2.9 + 0.05, 1.1, 1.42, -1.9, 0.1)),
    // Tailplanes and vertical fin
    ...pair(aerofoil([
      { at: [0.45, 1.5], lead: -4.2, trail: -6.35, thick: 0.18 },
      { at: [2.7, 1.42], lead: -6.0, trail: -7.0, thick: 0.07 },
    ], [0, 1, 0])),
    loft([
      { y: 1.9, lead: -2.9, trail: -6.3, thick: 0.24 }, { y: 3.8, lead: -5.7, trail: -7.1, thick: 0.08 },
    ].map(({ y, lead, trail, thick }) => {
      const ridge = lead + (trail - lead) * 0.38;
      return [[0, y, lead], [thick / 2, y, ridge], [0, y, trail], [-thick / 2, y, ridge]];
    })),
    // Short landing gear
    gearWheel(0, 4.1, 0.24, 0.16),
    box(-0.05, 0.05, 0.22, 1.0, 4.05, 4.17),
    ...bothSides((side) => gearWheel(side * 0.95, -1.0, 0.32, 0.22)),
    ...pair(rod([0.92, 0.3, -1.0], [0.72, 1.05, -0.95], 0.07)),
  ];
}

function ship() {
  const inside = [0, 1.6, -0.9];
  const section = (z, deck, deckY, chine, chineY, keelY) => [
    [deck, deckY, z], [chine, chineY, z], [0, keelY, z], [-chine, chineY, z], [-deck, deckY, z],
  ];
  return [
    // Hard-chine V hull, flared toward a raised pointed bow
    loft([
      section(-4.55, 1.4, 1.1, 1.2, 0.42, 0.06), section(-1.5, 1.55, 1.12, 1.3, 0.42, 0), section(1.2, 1.54, 1.2, 1.15, 0.52, 0),
      section(3.0, 1.18, 1.34, 0.66, 0.74, 0.16), section(4.2, 0.58, 1.48, 0.24, 1.02, 0.6), [[0, 1.58, 4.9]],
    ]),
    // Rubbing strake / bulwark along the deck edge
    ...bothSides((side) => rail([
      [side * 1.4, 1.17, -4.55], [side * 1.51, 1.19, -1.5], [side * 1.5, 1.27, 1.2], [side * 1.14, 1.41, 3.0], [side * 0.55, 1.55, 4.2], [side * 0.05, 1.65, 4.82],
    ], 0.09)),
    // Wheelhouse with raked windows and overhanging roof
    loft([
      footprint(1.08, [[0.7, 1.4], [1.02, 1.22], [1.12, -2.3]]),
      footprint(1.6, [[0.66, 1.12], [0.97, 0.92], [1.05, -2.25]]),
      footprint(2.16, [[0.56, 0.72], [0.82, 0.52], [0.94, -2.2]]),
    ]),
    panel([[-0.66, 1.6, 1.12], [0.66, 1.6, 1.12], [0.56, 2.16, 0.72], [-0.56, 2.16, 0.72]], [0.04, 0.485, 0.1, 0.9], inside, 0.03, 0.04),
    panel([[-0.66, 1.6, 1.12], [0.66, 1.6, 1.12], [0.56, 2.16, 0.72], [-0.56, 2.16, 0.72]], [0.515, 0.96, 0.1, 0.9], inside, 0.03, 0.04),
    ...bothSides((side) => [[0.08, 0.36], [0.42, 0.68], [0.74, 0.94]].map((u) =>
      panel([[side * 1.05, 1.6, -2.25], [side * 0.97, 1.6, 0.92], [side * 0.82, 2.16, 0.52], [side * 0.94, 2.16, -2.2]], [...u, 0.12, 0.88], inside, 0.03, 0.04))).flat(),
    loft([
      footprint(2.14, [[0.62, 0.95], [0.94, 0.68], [1.06, -2.4]]),
      footprint(2.26, [[0.52, 0.8], [0.84, 0.56], [0.96, -2.3]]),
    ]),
    // Raked mast, radar bar and dome
    rod([0, 2.24, -1.2], [0, 2.7, -1.42], 0.09, 0.05),
    box(-0.5, 0.5, 2.62, 2.7, -1.46, -1.32),
    lathe([0, 2.68, -1.4], [0, 2.8, -1.4], [[0, 0.13], [0.07, 0.13], [0.12, 0.06]], 8, Math.PI / 8),
    // Foredeck gun mount pointing forward
    lathe([0, 1.2, 2.35], [0, 1.62, 2.35], [[0, 0.34], [0.2, 0.28], [0.42, 0.14]], 8, Math.PI / 8),
    frustum([-0.13, 0.13, 1.58, 2.1, 2.72], [-0.09, 0.09, 1.78, 2.14, 2.62]),
    rod([0, 1.69, 2.6], [0, 1.73, 3.7], 0.045, 0.036),
    // Aft deck locker and twin outboards
    frustum([-0.75, 0.75, 1.08, -3.6, -2.75], [-0.66, 0.66, 1.42, -3.52, -2.83]),
    ...bothSides((side) => loft([
      [[-0.1, 0.3, -4.72], [0.1, 0.3, -4.72], [0.1, 0.3, -4.5], [-0.1, 0.3, -4.5]],
      [[-0.17, 0.95, -4.86], [0.17, 0.95, -4.86], [0.17, 0.95, -4.44], [-0.17, 0.95, -4.44]],
      [[-0.2, 1.3, -4.9], [0.2, 1.3, -4.9], [0.2, 1.3, -4.4], [-0.2, 1.3, -4.4]],
      [[-0.13, 1.5, -4.82], [0.13, 1.5, -4.82], [0.13, 1.5, -4.46], [-0.13, 1.5, -4.46]],
    ].map((ring) => ring.map(([x, y, z]) => [x + side * 0.55, y, z])))),
  ];
}

function parachute() {
  const segments = 16;
  // Odd vertices sit in the seams between gores, which scallops and ribs the dome.
  const ring = (radius, y, seamRadius, seamY) => Array.from({ length: segments }, (_, i) => {
    const angle = (i / segments) * Math.PI * 2;
    const [r, h] = i % 2 === 0 ? [radius, y] : [seamRadius, seamY];
    return [Math.cos(angle) * r, h, Math.sin(angle) * r];
  });
  const lineAngles = Array.from({ length: 8 }, (_, i) => ((i * 2 + 1) / segments) * Math.PI * 2);
  return [
    // One closed shell: outer dome down to the skirt, then back up the inside
    loft([
      [[0, 6.2, 0]], ring(0.72, 6.06, 0.66, 5.98), ring(1.36, 5.58, 1.22, 5.46), ring(1.72, 4.92, 1.54, 4.86),
      ring(1.8, 4.2, 1.6, 4.34), ring(1.7, 4.24, 1.52, 4.38), ring(1.24, 5.44, 1.12, 5.34), [[0, 6.02, 0]],
    ]),
    // Shroud lines run from the seams to the risers above each shoulder
    ...lineAngles.map((angle) => {
      const [c, s] = [Math.cos(angle), Math.sin(angle)];
      return rod([c * 1.57, 4.42, s * 1.57], [Math.sign(c) * 0.17, 1.72, s * 0.05], 0.022, 0.022, 3);
    }),
    ...bothSides((side) => rod([side * 0.17, 1.8, 0], [side * 0.17, 1.42, -0.01], 0.035, 0.045)),
    ...soldierBody(),
    // Arms raised to the risers
    ...bothSides((side) => arm([side * 0.2, 1.41, 0], [side * 0.36, 1.5, 0.1], [side * 0.19, 1.73, 0.02])).flat(),
  ];
}

// ---------------------------------------------------------------------------
// Attachments: origin at the mount point, not at the ground pivot
// ---------------------------------------------------------------------------

// Every weapon shares one interface so a single socket per stance fits them all:
// the pistol grip hangs below the origin, the butt stays ahead of z = -0.25, the
// underside is near y = 0.01 where the left palm sits (z = 0.2 to 0.3), and
// nothing hangs below y = -0.19, which keeps magazines off the ground when prone.

/** Raked pistol grip through the right fist. */
const pistolGrip = (bottom, half) =>
  extrudeX([[0.034, 0.03], [-0.036, 0.03], [-0.076, bottom + 0.012], [-0.014, bottom - 0.008]], -half, half);

function weaponPistol() {
  return [
    // Slide with a chamfered top, frame with dust cover, barrel
    loft([[-0.075, 0.03], [0.325, 0.03]].map(([z]) => [
      [-0.034, 0.042, z], [0.034, 0.042, z], [0.034, 0.108, z], [0.022, 0.126, z], [-0.022, 0.126, z], [-0.034, 0.108, z],
    ])),
    extrudeX([[-0.06, 0.05], [-0.075, 0.03], [-0.03, 0.008], [0.295, 0.008], [0.295, 0.05]], -0.0305, 0.0305),
    rod([0, 0.082, 0.3], [0, 0.082, 0.34], 0.021, 0.021, 8, Math.PI / 8),
    pistolGrip(-0.155, 0.027),
    frustum([-0.033, 0.033, -0.182, -0.088, -0.006], [-0.031, 0.031, -0.152, -0.084, -0.008]),
    // Trigger guard, then rear and front sights
    extrudeX([[0.02, 0.015], [0.03, -0.045], [0.1, -0.045], [0.125, 0.015], [0.108, 0.015], [0.09, -0.03], [0.045, -0.03], [0.04, 0.015]], -0.012, 0.012),
    ...bothSides((side) => box(side * 0.016 - 0.007, side * 0.016 + 0.007, 0.12, 0.146, -0.062, -0.036)),
    box(-0.007, 0.007, 0.12, 0.146, 0.285, 0.31),
  ];
}

function weaponRifle() {
  return [
    // Collapsible stock on a buffer tube, receiver with a flat top
    extrudeX([[-0.25, -0.055], [-0.25, 0.09], [-0.12, 0.09], [-0.12, 0.045], [-0.2, -0.05]], -0.027, 0.027),
    rod([0, 0.066, -0.16], [0, 0.066, -0.08], 0.024),
    extrudeX([[-0.1, 0.02], [-0.1, 0.098], [0.205, 0.098], [0.205, 0.012], [0.04, 0.008]], -0.036, 0.036),
    pistolGrip(-0.125, 0.023),
    // Curved magazine
    extrudeX([[0.062, 0.03], [0.148, 0.03], [0.158, -0.055], [0.188, -0.15], [0.112, -0.178], [0.078, -0.075]], -0.024, 0.024),
    // Red-dot optic: rail mount, housing and objective hood
    box(-0.022, 0.022, 0.09, 0.122, 0.02, 0.11),
    extrudeX([[0.0, 0.118], [0.012, 0.185], [0.11, 0.185], [0.13, 0.118]], -0.032, 0.032),
    // Handguard, gas block with front sight, barrel and flash hider
    lathe([0, 0.057, 0.19], [0, 0.057, 0.52], [[0, 0.053], [0.31, 0.049], [0.33, 0.036]], 8, Math.PI / 8),
    extrudeX([[0.525, 0.04], [0.54, 0.15], [0.562, 0.15], [0.6, 0.04]], -0.012, 0.012),
    lathe([0, 0.06, 0.5], [0, 0.06, 0.85], [[0, 0.02], [0.24, 0.018], [0.25, 0.031], [0.35, 0.029]], 8, Math.PI / 8),
  ];
}

function weaponMarksman() {
  return [
    // Skeleton stock: butt pad, upper spine, lower strut and raised cheek rest
    frustum([-0.026, 0.026, -0.07, -0.25, -0.212], [-0.026, 0.026, 0.09, -0.25, -0.212]),
    extrudeX([[-0.225, 0.045], [-0.225, 0.082], [-0.08, 0.082], [-0.08, 0.045]], -0.02, 0.02),
    extrudeX([[-0.225, -0.062], [-0.225, -0.03], [-0.085, 0.052], [-0.05, 0.03]], -0.017, 0.017),
    frustum([-0.024, 0.024, 0.075, -0.2, -0.1], [-0.018, 0.018, 0.108, -0.192, -0.108]),
    // Slim receiver, bolt handle, box magazine
    extrudeX([[-0.09, 0.022], [-0.09, 0.09], [0.21, 0.09], [0.21, 0.012], [0.04, 0.008]], -0.029, 0.029),
    rod([-0.02, 0.066, 0.02], [-0.068, 0.046, 0.0], 0.011, 0.016),
    pistolGrip(-0.125, 0.022),
    frustum([-0.022, 0.022, -0.125, 0.07, 0.15], [-0.022, 0.022, 0.03, 0.065, 0.145]),
    // Scope on two rings: eyepiece, turrets, tube and objective bell
    ...[0.09, 0.225].map((z) => box(-0.024, 0.024, 0.08, 0.15, z - 0.016, z + 0.016)),
    lathe([0, 0.168, 0.01], [0, 0.168, 0.38], [[0, 0.037], [0.055, 0.037], [0.08, 0.026], [0.25, 0.026], [0.285, 0.044], [0.37, 0.046]], 8, Math.PI / 8),
    rod([0, 0.18, 0.157], [0, 0.216, 0.157], 0.018),
    rod([-0.018, 0.168, 0.157], [-0.052, 0.168, 0.157], 0.017),
    // Slender forend, long barrel, suppressor
    extrudeX([[0.19, 0.004], [0.19, 0.08], [0.52, 0.076], [0.56, 0.05], [0.54, 0.01]], -0.034, 0.034),
    rod([0, 0.06, 0.5], [0, 0.06, 1.0], 0.02, 0.016),
    lathe([0, 0.06, 0.95], [0, 0.06, 1.18], [[0, 0.022], [0.015, 0.032], [0.22, 0.032], [0.23, 0.024]], 8, Math.PI / 8),
    // Short bipod under the forend
    box(-0.026, 0.026, -0.008, 0.024, 0.475, 0.525),
    ...bothSides((side) => rod([side * 0.014, 0.004, 0.5], [side * 0.105, -0.15, 0.545], 0.012, 0.014)),
  ];
}

function weaponMg() {
  // Alternating radii read as the cooling slots of a perforated barrel jacket.
  const jacket = Array.from({ length: 5 }, (_, i) => [
    [0.03 + i * 0.095, 0.054], [0.085 + i * 0.095, 0.054], [0.092 + i * 0.095, 0.041], [0.118 + i * 0.095, 0.041],
  ]).flat();
  return [
    // Heavy stock, tall receiver and stepped feed cover
    extrudeX([[-0.25, -0.075], [-0.25, 0.1], [-0.1, 0.115], [-0.1, 0.03]], -0.036, 0.036),
    extrudeX([[-0.12, 0.018], [-0.12, 0.13], [0.235, 0.13], [0.235, 0.012], [0.04, 0.006]], -0.047, 0.047),
    frustum([-0.052, 0.052, 0.12, -0.06, 0.2], [-0.036, 0.036, 0.168, -0.045, 0.185]),
    pistolGrip(-0.13, 0.025),
    // Wide ammunition box hung under the feed tray, with a lid and a belt chute
    frustum([-0.135, 0.042, -0.178, 0.054, 0.172], [-0.135, 0.042, -0.018, 0.054, 0.172]),
    frustum([-0.142, 0.049, -0.03, 0.05, 0.176], [-0.115, 0.04, 0.022, 0.056, 0.17]),
    frustum([-0.11, -0.03, 0.01, 0.07, 0.16], [-0.066, -0.03, 0.112, 0.07, 0.16]),
    // Carry handle
    extrudeX([[0.2, 0.12], [0.215, 0.235], [0.38, 0.235], [0.4, 0.1], [0.37, 0.1], [0.355, 0.208], [0.243, 0.208], [0.232, 0.12]], -0.016, 0.016),
    // Vented jacket, heavy barrel, flash hider
    lathe([0, 0.062, 0.2], [0, 0.062, 0.76], [[0, 0.054], ...jacket, [0.53, 0.054], [0.55, 0.044]], 8, Math.PI / 8),
    lathe([0, 0.062, 0.7], [0, 0.062, 1.08], [[0, 0.028], [0.26, 0.026], [0.28, 0.034], [0.37, 0.044], [0.38, 0.03]], 8, Math.PI / 8),
    extrudeX([[0.69, 0.1], [0.7, 0.165], [0.72, 0.165], [0.74, 0.1]], -0.011, 0.011),
    // Bipod
    box(-0.034, 0.034, -0.006, 0.034, 0.655, 0.715),
    ...bothSides((side) => rod([side * 0.02, 0.006, 0.685], [side * 0.165, -0.17, 0.735], 0.015)),
    ...bothSides((side) => frustum(
      [side * 0.168 - 0.026, side * 0.168 + 0.026, -0.188, 0.705, 0.77], [side * 0.165 - 0.02, side * 0.165 + 0.02, -0.162, 0.715, 0.76])),
  ];
}

/** Manpack radio. Nothing sits behind z = -0.17, where the launcher socket starts. */
function kitRtoBackpack() {
  return [
    // Pack body, exposed radio face above it, and the shoulder-strap lip
    ...contact("mount", [loft([
      footprint(-0.4, [[0.135, 0], [0.15, -0.015], [0.15, -0.145], [0.13, -0.165]]),
      footprint(0.02, [[0.135, 0], [0.15, -0.015], [0.15, -0.145], [0.13, -0.165]]),
    ]),
    frustum([-0.12, 0.12, 0.06, -0.034, 0.003], [-0.1, 0.1, 0.125, -0.03, 0.001]),
    ...bothSides((side) => rod([side * 0.075, 0.07, -0.02], [side * 0.09, 0.11, 0.03], 0.017, 0.013))]),
    box(-0.138, 0.138, 0.0, 0.085, -0.152, -0.012),
    // Control knobs and lashing straps
    ...[-0.09, -0.03].map((x) => rod([x, 0.08, -0.095], [x, 0.108, -0.095], 0.02, 0.016)),
    ...[-0.31, -0.1].map((y) => box(-0.154, 0.154, y - 0.014, y + 0.014, -0.17, -0.02)),
    // Side pouch on the right; handset in its cradle on the left
    frustum([-0.205, -0.14, -0.37, -0.14, -0.03], [-0.195, -0.14, -0.17, -0.13, -0.035]),
    box(0.14, 0.172, -0.2, 0.0, -0.1, -0.055),
    ...[-0.2, -0.012].map((y) => box(0.15, 0.205, y - 0.028, y + 0.028, -0.108, -0.047)),
    // Whip antenna on the left corner: spring base, then the swept mast
    lathe([0.118, 0.07, -0.12], [0.122, 0.17, -0.125], [[0, 0.026], [0.045, 0.026], [0.06, 0.016], [0.1, 0.016]], 6),
    rod([0.1215, 0.155, -0.1242], [0.2, 1.135, -0.265], 0.013, 0.008),
    rod([0.1994, 1.128, -0.264], [0.2014, 1.152, -0.2675], 0.014, 0.011),
  ];
}

/** Slung launcher: venturi low behind the left hip, muzzle high over the right shoulder. */
function kitLauncher() {
  const slant = (32 * Math.PI) / 180;
  const axis = [-Math.sin(slant), Math.cos(slant), 0];
  const across = [Math.cos(slant), Math.sin(slant), 0];
  const centre = [0, 0, -0.088];
  /** Distance along the tube from its middle, then sideways, then away from the back. */
  const at = (along, side, out) => add(centre, add(add(scale(axis, along), scale(across, side)), [0, 0, -out]));
  const block = (a0, a1, s0, s1, o0, o1, taper = 0) => loft([[s0, s1, o0, 0], [s0 + taper, s1 - taper, o1, taper]].map(
    ([sa, sb, o, t]) => [at(a0 + t, sa, o), at(a0 + t, sb, o), at(a1 - t, sb, o), at(a1 - t, sa, o)]));
  // Sling webbing runs forward outside the pack's footprint to the shoulder and hip.
  const sling = (x, y, reach) => frustum(
    [x - 0.012, x + 0.012, y - 0.024, -0.09, reach], [x - 0.012, x + 0.012, y + 0.024, -0.09, reach]);
  return [
    // Venturi cone, chamber, tube and front bell with a recessed cap
    lathe(at(-0.64, 0, 0), at(0.64, 0, 0), [
      [0, 0.115], [0.02, 0.115], [0.15, 0.056], [0.2, 0.056], [0.24, 0.082], [0.5, 0.082], [0.52, 0.07],
      [1.12, 0.07], [1.16, 0.1], [1.265, 0.1], [1.28, 0.08],
    ], 10, Math.PI / 10),
    // Optical sight housing with its eyepiece, on the outboard side
    block(0.02, 0.2, 0.05, 0.155, -0.02, 0.055, 0.01),
    rod(at(0.04, 0.115, 0.018), at(-0.05, 0.115, 0.018), 0.03, 0.036),
    // Pistol grips, shoulder rest and carrying bands
    ...[0.02, -0.11].map((a) => block(a - 0.018, a + 0.018, -0.02, 0.02, 0.05, 0.15)),
    block(-0.3, -0.17, -0.03, 0.03, 0.06, 0.115, 0.012),
    ...[0.3, 0.42].map((a) => lathe(at(a - 0.016, 0, 0), at(a + 0.016, 0, 0), [[0, 0.079], [0.032, 0.079]], 10, Math.PI / 10)),
    ...contact("mount", [sling(-0.177, 0.272, 0.275), sling(0.177, -0.283, 0.28)]),
  ];
}

/** Stances with per-pose sockets, in the coordinates their builders use. */
const STANCES = { manStand, manCrouch, manProne };

const WEAPONS = ["weaponPistol", "weaponRifle", "weaponMarksman", "weaponMg"];

/** `size` is the intended [width, height, length] in metres, enforced on read-back. */
const MODELS = [
  { type: "man", build: man, size: [0.72, 1.85, 1.4] },
  { type: "manUnconscious", build: manUnconscious, size: [0.98, 0.48, 1.55] },
  { type: "manDead", build: manDead, size: [1.15, 0.34, 1.82] },
  { type: "car", build: car, size: [2.0, 1.9, 4.6] },
  { type: "truck", build: truck, size: [2.5, 3.0, 7.4] },
  { type: "apc", build: apc, size: [2.9, 2.5, 7.2] },
  { type: "tank", build: tank, size: [3.6, 2.5, 9.8], centreZ: 1.1 },
  { type: "staticWeapon", build: staticWeapon, size: [1.36, 1.55, 2.2] },
  { type: "staticMortar", build: staticMortar, size: [0.94, 1.15, 1.55] },
  // The 11 m rotor cross sits diagonally, so it spans 11 / sqrt(2) m plus chord in X.
  { type: "heli", build: heli, size: [8.05, 3.4, 11.8] },
  { type: "plane", build: plane, size: [11.8, 3.8, 14.2] },
  { type: "ship", build: ship, size: [3.2, 2.8, 9.8] },
  { type: "parachute", build: parachute, size: [3.6, 6.2, 3.6] },
  { type: "manStand", build: () => manStand().solids, size: [0.77, 1.85, 1.05] },
  { type: "manCrouch", build: () => manCrouch().solids, size: [0.77, 1.25, 1.16] },
  { type: "manProne", build: () => manProne().solids, size: [0.98, 0.49, 1.89] },
  // `kit` attachments keep their origin at the mount point
  { type: "weaponPistol", build: weaponPistol, size: [0.07, 0.33, 0.43], kit: true },
  { type: "weaponRifle", build: weaponRifle, size: [0.1, 0.36, 1.1], kit: true },
  { type: "weaponMarksman", build: weaponMarksman, size: [0.23, 0.37, 1.43], kit: true },
  { type: "weaponMg", build: weaponMg, size: [0.39, 0.42, 1.33], kit: true },
  { type: "kitRtoBackpack", build: kitRtoBackpack, size: [0.42, 1.55, 0.32], kit: true },
  { type: "kitLauncher", build: kitLauncher, size: [0.84, 1.18, 0.52], kit: true },
];

// ---------------------------------------------------------------------------
// GLB writer
// ---------------------------------------------------------------------------

/** Translation that stands triangles on y = 0 around the pivot. */
function groundOffset(triangles, centreZ = 0) {
  const points = triangles.flat();
  const range = (axis) => points.reduce(
    ([lo, hi], p) => [Math.min(lo, p[axis]), Math.max(hi, p[axis])], [Infinity, -Infinity]);
  const [minX, maxX] = range(0);
  const [minY] = range(1);
  const [minZ, maxZ] = range(2);
  return [-(minX + maxX) / 2, -minY, centreZ - (minZ + maxZ) / 2];
}

const translate = (triangles, offset) => triangles.map((triangle) => triangle.map((p) => add(p, offset)));

/** Flattens solids to flat-shaded triangles; only attachments keep their own origin. */
function assemble({ type, build, centreZ = 0, kit = false }) {
  const triangles = build().flatMap((solid, i) => orientSolid(solid, `${type} solid ${i}`));
  return kit ? triangles : translate(triangles, groundOffset(triangles, centreZ));
}

function encodeGlb(type, triangles) {
  const positions = [];
  const normals = [];
  const indices = [];
  const seen = new Map();
  for (const triangle of triangles) {
    const normal = normalize(cross(sub(triangle[1], triangle[0]), sub(triangle[2], triangle[0])));
    for (const point of triangle) {
      const key = [...point, ...normal].map((c) => Math.round(c * 1e5)).join(",");
      let index = seen.get(key);
      if (index === undefined) {
        index = seen.size;
        seen.set(key, index);
        positions.push(...point);
        normals.push(...normal);
      }
      indices.push(index);
    }
  }
  // `+ 0` collapses negative zero so output stays byte-stable and readable.
  const position = Float32Array.from(positions, (c) => c + 0);
  const normal = Float32Array.from(normals, (c) => c + 0);
  const index = Uint16Array.from(indices);
  const bounds = (pick) => [0, 1, 2].map((axis) =>
    position.reduce((acc, c, i) => (i % 3 === axis ? pick(acc, c) : acc), pick === Math.min ? Infinity : -Infinity));

  const views = [];
  const chunks = [];
  let byteOffset = 0;
  for (const [array, target] of [[position, 34962], [normal, 34962], [index, 34963]]) {
    const bytes = Buffer.from(array.buffer, array.byteOffset, array.byteLength);
    views.push({ buffer: 0, byteOffset, byteLength: bytes.length, target });
    const padded = Buffer.concat([bytes, Buffer.alloc((4 - (bytes.length % 4)) % 4)]);
    chunks.push(padded);
    byteOffset += padded.length;
  }
  const bin = Buffer.concat(chunks);
  const document = {
    asset: { version: "2.0", generator: "OCAP2 generate-unit-models" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: type }],
    meshes: [{ name: type, primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: 0, mode: 4 }] }],
    materials: [{
      name: "unit",
      pbrMetallicRoughness: { baseColorFactor: [0.92, 0.92, 0.92, 1.0], metallicFactor: 0.08, roughnessFactor: 0.72 },
      doubleSided: false,
    }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: position.length / 3, type: "VEC3", min: bounds(Math.min), max: bounds(Math.max) },
      { bufferView: 1, componentType: 5126, count: normal.length / 3, type: "VEC3" },
      { bufferView: 2, componentType: 5123, count: index.length, type: "SCALAR" },
    ],
    bufferViews: views,
    buffers: [{ byteLength: bin.length }],
  };
  const text = Buffer.from(JSON.stringify(document), "utf8");
  const json = Buffer.concat([text, Buffer.alloc((4 - (text.length % 4)) % 4, 0x20)]);

  const header = Buffer.alloc(12);
  header.write("glTF", 0, "ascii");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + json.length + 8 + bin.length, 8);
  const chunkHeader = (size, magic) => {
    const buffer = Buffer.alloc(8);
    buffer.writeUInt32LE(size, 0);
    buffer.writeUInt32LE(magic, 4);
    return buffer;
  };
  return Buffer.concat([header, chunkHeader(json.length, 0x4e4f534a), json, chunkHeader(bin.length, 0x004e4942), bin]);
}

// ---------------------------------------------------------------------------
// Read-back validator
// ---------------------------------------------------------------------------

function validateGlb(path, { type, size, centreZ = 0, kit = false }) {
  const file = readFileSync(path);
  const check = (condition, message) => {
    if (!condition) throw new Error(`${type}.glb: ${message}`);
  };

  check(file.toString("ascii", 0, 4) === "glTF", "bad magic");
  check(file.readUInt32LE(4) === 2, "container version is not 2");
  check(file.readUInt32LE(8) === file.length, "header length does not match file size");
  const jsonLength = file.readUInt32LE(12);
  check(jsonLength % 4 === 0 && file.readUInt32LE(16) === 0x4e4f534a, "bad JSON chunk");
  const jsonText = file.toString("utf8", 20, 20 + jsonLength);
  check(/^\{.*\} {0,3}$/s.test(jsonText), "JSON chunk is not space padded");
  const binStart = 20 + jsonLength + 8;
  const binLength = file.readUInt32LE(binStart - 8);
  check(binLength % 4 === 0 && file.readUInt32LE(binStart - 4) === 0x004e4942, "bad BIN chunk");
  check(binStart + binLength === file.length, "unexpected data after the BIN chunk");
  const bin = file.subarray(binStart);

  const gltf = JSON.parse(jsonText);
  check(gltf.asset?.version === "2.0", "asset version is not 2.0");
  check(!gltf.extensionsUsed && !gltf.extensionsRequired && !gltf.images && !gltf.textures, "uses extensions or textures");
  check(gltf.buffers.length === 1 && gltf.buffers[0].uri === undefined, "buffer is not self-contained");
  check(gltf.buffers[0].byteLength === binLength, "buffer length does not match the BIN chunk");
  check(gltf.materials.length === 1 && gltf.materials[0].doubleSided === false, "expected one single-sided material");
  check(gltf.meshes.length === 1 && gltf.meshes[0].primitives.length === 1, "expected one primitive");

  let covered = 0;
  for (const view of gltf.bufferViews) {
    check(view.byteOffset % 4 === 0 && view.byteOffset >= covered, "misaligned or overlapping bufferView");
    check(bin.subarray(covered, view.byteOffset).every((b) => b === 0), "BIN padding is not zero");
    covered = view.byteOffset + view.byteLength;
  }
  check(covered <= binLength && binLength - covered < 4, "bufferViews do not cover the buffer");
  check(bin.subarray(covered).every((b) => b === 0), "BIN padding is not zero");

  const read = (accessorIndex, componentType, accessorType) => {
    const accessor = gltf.accessors[accessorIndex];
    check(accessor?.componentType === componentType && accessor.type === accessorType, `bad accessor ${accessorIndex}`);
    const view = gltf.bufferViews[accessor.bufferView];
    const bytes = componentType === 5126 ? 4 : 2;
    const total = accessor.count * (accessorType === "VEC3" ? 3 : 1);
    check(total * bytes === view.byteLength, `accessor ${accessorIndex} does not match its bufferView`);
    return Array.from({ length: total }, (_, i) => {
      const at = view.byteOffset + i * bytes;
      return bytes === 4 ? bin.readFloatLE(at) : bin.readUInt16LE(at);
    });
  };
  const primitive = gltf.meshes[0].primitives[0];
  const position = read(primitive.attributes.POSITION, 5126, "VEC3");
  const normal = read(primitive.attributes.NORMAL, 5126, "VEC3");
  const index = read(primitive.indices, 5123, "SCALAR");
  check(position.every(Number.isFinite) && normal.every(Number.isFinite), "non-finite vertex data");
  check(normal.length === position.length, "POSITION and NORMAL counts differ");
  check(index.every((i) => i < position.length / 3), "index out of range");

  const vec = (array, i) => array.slice(i * 3, i * 3 + 3);
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  position.forEach((c, i) => {
    min[i % 3] = Math.min(min[i % 3], c);
    max[i % 3] = Math.max(max[i % 3], c);
  });
  const declared = gltf.accessors[primitive.attributes.POSITION];
  check(min.every((c, i) => c === declared.min[i]) && max.every((c, i) => c === declared.max[i]), "POSITION bounds are not exact");
  for (let i = 0; i < normal.length / 3; i++) {
    check(Math.abs(length(vec(normal, i)) - 1) < 1e-3, `normal ${i} is not unit length`);
  }

  const triangles = index.length / 3;
  const minTriangles = kit ? MIN_KIT_TRIANGLES : MIN_TRIANGLES;
  check(Number.isInteger(triangles) && triangles >= minTriangles && triangles <= MAX_TRIANGLES, `${triangles} triangles is outside the budget`);
  let volume = 0;
  // Closed surfaces cross every edge equally often in both directions.
  const edges = new Map();
  const corner = (i) => vec(position, i).map((c) => Math.round(c * 1e5)).join(",");
  for (let t = 0; t < triangles; t++) {
    const corners = index.slice(t * 3, t * 3 + 3);
    const [a, b, c] = corners.map((i) => vec(position, i));
    const face = cross(sub(b, a), sub(c, a));
    check(length(face) > 1e-7, `triangle ${t} is degenerate`);
    check(corners.every((i) => dot(normalize(face), vec(normal, i)) > 0.999), `triangle ${t} winding disagrees with its normal`);
    volume += dot(a, cross(b, c)) / 6;
    const keys = corners.map(corner);
    keys.forEach((from, i) => {
      const to = keys[(i + 1) % 3];
      const [edge, step] = from < to ? [`${from}|${to}`, 1] : [`${to}|${from}`, -1];
      edges.set(edge, (edges.get(edge) ?? 0) + step);
    });
  }
  check(volume > 0, "mesh is inside out");
  check([...edges.values()].every((balance) => balance === 0), "mesh is not watertight");

  const dimensions = max.map((c, i) => c - min[i]);
  if (!kit) {
    check(Math.abs(min[1]) <= GROUND_TOLERANCE, `minY is ${min[1]}`);
    check(Math.abs(min[0] + max[0]) / 2 <= CENTRE_TOLERANCE, "not centred on X");
    check(Math.abs((min[2] + max[2]) / 2 - centreZ) <= CENTRE_TOLERANCE, "not centred on Z");
  }
  dimensions.forEach((c, i) => check(
    Math.abs(c - size[i]) <= size[i] * SIZE_TOLERANCE, `${"XYZ"[i]} size ${c.toFixed(2)} m, expected about ${size[i]} m`));
  return { triangles, vertices: position.length / 3, dimensions, minY: min[1], bytes: file.length };
}

// ---------------------------------------------------------------------------
// Socket fit check
// ---------------------------------------------------------------------------

/** Whether segment pq passes through a triangle. */
function pierces(p, q, [a, b, c]) {
  const [ab, ac, pq, ap] = [sub(b, a), sub(c, a), sub(q, p), sub(p, a)];
  const h = cross(pq, ac);
  const det = dot(ab, h);
  if (Math.abs(det) < 1e-12) return false;
  const k = cross(ap, ab);
  const [u, v, t] = [dot(ap, h) / det, dot(pq, k) / det, dot(ac, k) / det];
  return u >= 0 && v >= 0 && u + v <= 1 && t >= 0 && t <= 1;
}

const edgesOf = ([a, b, c]) => [[a, b], [b, c], [c, a]];
const trianglesCross = (s, t) =>
  edgesOf(s).some(([p, q]) => pierces(p, q, t)) || edgesOf(t).some(([p, q]) => pierces(p, q, s));

/** Ray parity along an arbitrary skew direction that no authored edge lines up with. */
function encloses(triangles, point) {
  const far = add(point, [31.7, 53.3, 78.1]);
  return triangles.filter((triangle) => pierces(point, far, triangle)).length % 2 === 1;
}

const bounds = (triangles) => [Math.min, Math.max].map((pick) =>
  [0, 1, 2].map((axis) => triangles.flat().reduce((acc, p) => pick(acc, p[axis]), pick === Math.min ? Infinity : -Infinity)));

/** Whether two closed solids share any volume. */
function solidsOverlap(a, b) {
  const [[minA, maxA], [minB, maxB]] = [bounds(a), bounds(b)];
  if ([0, 1, 2].some((i) => minA[i] > maxB[i] || minB[i] > maxA[i])) return false;
  return a.some((s) => b.some((t) => trianglesCross(s, t))) || encloses(a, b[0][0]) || encloses(b, a[0][0]);
}

/** Two outward faces lying in nearly the same plane and overlapping, which would flicker. */
function facesFight(s, t) {
  const [ns, nt] = [s, t].map(([a, b, c]) => normalize(cross(sub(b, a), sub(c, a))));
  if (dot(ns, nt) < 0.9998 || t.some((p) => Math.abs(dot(ns, sub(p, s[0]))) > Z_FIGHT_GAP)) return false;
  // Separating axes in the shared plane; touching edges do not count as overlap.
  return [s, t].every((triangle) => edgesOf(triangle).every(([p, q]) => {
    const axis = normalize(cross(sub(q, p), ns));
    const [a, b] = [s, t].map((points) => points.map((point) => dot(axis, point)));
    return Math.min(...a) < Math.max(...b) - 1e-4 && Math.min(...b) < Math.max(...a) - 1e-4;
  }));
}

const Z_FIGHT_GAP = 0.002;

/** Orients each solid on its own, keeping the contact tag for the fit check. */
const orientParts = (solids, label) =>
  solids.map((solid, i) => ({ part: solid.part, name: `${label} solid ${i}`, triangles: orientSolid(solid, `${label} solid ${i}`) }));

/** Fails when a part floats free of the body or two parts share a flickering surface. */
function checkBody(parts, label) {
  // Faces swallowed whole by another part, such as the crown under the helmet, never show.
  const visible = parts.map((part) => part.triangles.filter((triangle) =>
    !parts.some((other) => other !== part && triangle.every((p) => encloses(other.triangles, p)))));
  const fights = parts.flatMap((a, i) => parts.slice(i + 1)
    .filter((_, j) => visible[i].some((s) => visible[i + 1 + j].some((t) => facesFight(s, t))))
    .map((b) => `${a.name} and ${b.name}`));
  if (fights.length > 0) throw new Error(`${label}: z-fighting parts: ${fights.join(", ")}`);
  const reached = new Set([0]);
  for (const i of reached) {
    parts.forEach((part, j) => {
      if (!reached.has(j) && solidsOverlap(parts[i].triangles, part.triangles)) reached.add(j);
    });
  }
  const loose = parts.filter((_, i) => !reached.has(i)).map(({ name }) => name);
  if (loose.length > 0) throw new Error(`${label}: disconnected parts: ${loose.join(", ")}`);
}

/** Rotates about +X (positive pitch tips the top toward +Z), then moves to the socket. */
function mount(parts, { x, y, z, pitchDeg }) {
  const [c, s] = [Math.cos((pitchDeg * Math.PI) / 180), Math.sin((pitchDeg * Math.PI) / 180)];
  const move = ([px, py, pz]) => [px + x, py * c - pz * s + y, py * s + pz * c + z];
  return parts.map((part) => ({ ...part, triangles: part.triangles.map((triangle) => triangle.map(move)) }));
}

/** Contacts between mounted parts, excluding an attachment's seats on the allowed body solids. */
function clashes(kit, others, allowed = []) {
  return kit.flatMap((a) => others.flatMap((b) => {
    if (a.triangles.some((s) => b.triangles.some((t) => facesFight(s, t)))) return [`${a.name} z-fights ${b.name}`];
    return !(a.part === "mount" && allowed.includes(b.part)) && solidsOverlap(a.triangles, b.triangles) ? [`${a.name} clips ${b.name}`] : [];
  }));
}

/**
 * Mounts every attachment on every stance and returns the sockets in the exported
 * GLB's coordinates, rounded to the millimetre before checking so that the
 * published numbers are the verified ones.
 */
function verifySockets() {
  const kits = Object.fromEntries(MODELS.filter(({ kit }) => kit).map(({ type, build }) => {
    // Either hand may close around any part of a weapon it reaches
    const solids = WEAPONS.includes(type) ? contact("mount", build()) : build();
    const parts = orientParts(solids, type);
    checkBody(parts, type);
    return [type, parts];
  }));
  const problems = [];
  const table = Object.fromEntries(Object.entries(STANCES).map(([stance, build]) => {
    const { solids, sockets } = build();
    const raw = orientParts(solids, stance);
    checkBody(raw, stance);
    const offset = groundOffset(raw.flatMap(({ triangles }) => triangles));
    const body = raw.map((part) => ({ ...part, triangles: translate(part.triangles, offset) }));
    const socket = Object.fromEntries(Object.entries(sockets).map(([name, { at, pitchDeg }]) => {
      const [x, y, z] = add(at, offset).map((c) => Math.round(c * 1000) / 1000 + 0);
      return [name, { x, y, z, pitchDeg }];
    }));

    const slung = { kitRtoBackpack: mount(kits.kitRtoBackpack, socket.rto), kitLauncher: mount(kits.kitLauncher, socket.launcher) };
    const held = Object.fromEntries(WEAPONS.map((type) => [type, mount(kits[type], socket.weapon)]));
    const contacts = [
      ...Object.entries(held).map(([type, parts]) => [type, parts, ["grip", "support"]]),
      ["kitRtoBackpack", slung.kitRtoBackpack, ["back"]],
      ["kitLauncher", slung.kitLauncher, ["back", "sling"]],
    ];
    for (const [type, parts, allowed] of contacts) {
      problems.push(...clashes(parts, body, allowed).map((clash) => `${stance}: ${clash}`));
      for (const part of allowed) {
        const touches = body.some((b) => b.part === part && parts.some((a) => solidsOverlap(a.triangles, b.triangles)));
        if (!touches) problems.push(`${stance}: ${type} does not reach the ${part}`);
      }
      const lowest = bounds(parts.flatMap(({ triangles }) => triangles))[0][1];
      if (lowest < 0) problems.push(`${stance}: ${type} is ${(-lowest).toFixed(3)} m below ground`);
    }
    problems.push(...clashes(slung.kitRtoBackpack, slung.kitLauncher).map((clash) => `${stance}: ${clash}`));
    for (const parts of Object.values(held)) {
      problems.push(...clashes(parts, Object.values(slung).flat()).map((clash) => `${stance}: ${clash}`));
    }
    return [stance, socket];
  }));
  if (problems.length > 0) throw new Error(`Sockets do not fit:\n  ${problems.join("\n  ")}`);
  return table;
}

// ---------------------------------------------------------------------------

// Checked before writing, so a bad socket never replaces good models.
const socketTable = verifySockets();

mkdirSync(OUT_DIR, { recursive: true });
const columns = [["model", 14], ["tris", 5], ["verts", 6], ["W x H x L (m)", 21], ["minY", 8], ["bytes", 8]];
const row = (cells) => cells.map((cell, i) => (i === 0 ? String(cell).padEnd(columns[i][1]) : String(cell).padStart(columns[i][1]))).join("  ");
console.log(row(columns.map(([name]) => name)));
console.log(columns.map(([, width]) => "-".repeat(width)).join("  "));

let totalBytes = 0;
for (const model of MODELS) {
  const path = join(OUT_DIR, `${model.type}.glb`);
  writeFileSync(path, encodeGlb(model.type, assemble(model)));
  const report = validateGlb(path, model);
  totalBytes += report.bytes;
  console.log(row([
    model.type, report.triangles, report.vertices,
    report.dimensions.map((c) => c.toFixed(2)).join(" x "), report.minY.toFixed(4), report.bytes,
  ]));
}
if (totalBytes >= MAX_TOTAL_BYTES) throw new Error(`Models total ${totalBytes} bytes, over the ${MAX_TOTAL_BYTES} byte limit`);
console.log(`\n${MODELS.length} models valid, ${(totalBytes / 1024).toFixed(1)} KiB total`);

console.log(`\nVerified sockets (glTF metres, pitch about +X):\n${JSON.stringify(socketTable, null, 2)}`);

/*
 * Verified sockets, as printed above. Update this table when a stance changes.
 *
 *   stance     socket         x       y       z  pitch
 *   manStand   weapon    -0.069   1.365   0.228      0
 *   manStand   rto        0.046   1.320  -0.364      0
 *   manStand   launcher   0.046   1.200  -0.536      0
 *   manCrouch  weapon    -0.069   0.811   0.283      0
 *   manCrouch  rto        0.046   0.773  -0.328     12
 *   manCrouch  launcher   0.046   0.692  -0.521     12
 *   manProne   weapon    -0.173   0.212   0.651      0
 *   manProne   rto        0.007   0.323   0.170     84
 *   manProne   launcher   0.007   0.482   0.033     84
 *
 * Coordinates are glTF metres in the stance GLB: +Y up, +Z forward, +X left.
 * "weapon" takes any weapon*.glb, "rto" takes kitRtoBackpack.glb and "launcher"
 * takes kitLauncher.glb, with or without the radio. Pitch is in degrees about +X
 * and tips the top of the attachment toward +Z; apply it about the attachment's
 * origin, then translate to the socket:
 *
 *   y' = y cos(pitch) - z sin(pitch) + socket.y
 *   z' = y sin(pitch) + z cos(pitch) + socket.z
 */
