#!/usr/bin/env node
/**
 * Generates the articulated unit models used by the CesiumJS 3D viewer.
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
 *
 * Solids carry an optional `animPart`. Each part becomes one root node with its own
 * mesh, whose translation is the joint it turns about in assembled model space.
 * Nodes are deliberately flat: a gun that follows its turret is chained by the
 * viewer from both pivots, and a viewer that ignores animation still sees the
 * assembled model.
 */
import { Buffer } from "node:buffer";
import console from "node:console";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "public", "models", "units");

const MIN_TRIANGLES = 100;
const MIN_KIT_TRIANGLES = 40;
const MAX_TRIANGLES = 2400;
const GROUND_TOLERANCE = 0.001;
const CENTRE_TOLERANCE = 0.002;
const SIZE_TOLERANCE = 0.05;
const PIVOT_TOLERANCE = 0.05;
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
const range = (count, build) => Array.from({ length: count }, (_, i) => build(i));
const radians = (degrees) => (degrees * Math.PI) / 180;

// ---------------------------------------------------------------------------
// Solids: { points: vec3[], tris: [i, j, k][], part?, animPart? }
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

/** Skins consecutive rings and joins the last back to the first, as in a frame or track. */
function loftLoop(rings) {
  const n = rings[0].length;
  const tris = rings.flatMap((_, r) => {
    const [a, b] = [r * n, ((r + 1) % rings.length) * n];
    return range(n, (i) => {
      const j = (i + 1) % n;
      return [[a + i, a + j, b + j], [a + i, b + j, b + i]];
    }).flat();
  });
  return { points: rings.flat(), tris };
}

/** Axis-aligned box. */
const box = (x0, x1, y0, y1, z0, z1) => frustum([x0, x1, y0, z0, z1], [x0, x1, y1, z0, z1]);

/** Box with independent bottom and top rectangles, each [x0, x1, y, z0, z1]. */
function frustum(bottom, top) {
  const rect = ([x0, x1, y, z0, z1]) => [[x0, y, z0], [x1, y, z0], [x1, y, z1], [x0, y, z1]];
  return loft([rect(bottom), rect(top)]);
}

/** Moves every edge of a 2D outline inward by `distance`, with mitred corners. */
function inset(outline, distance) {
  const n = outline.length;
  const area = outline.reduce((sum, [u, v], i) => {
    const [p, q] = outline[(i + 1) % n];
    return sum + u * q - p * v;
  }, 0);
  const normals = outline.map(([u, v], i) => {
    const [p, q] = outline[(i + 1) % n];
    const size = Math.hypot(p - u, q - v) * Math.sign(area);
    return [-(q - v) / size, (p - u) / size];
  });
  return outline.map(([u, v], i) => {
    const [a, b] = [normals[(i + n - 1) % n], normals[i]];
    const reach = distance / (1 + a[0] * b[0] + a[1] * b[1]);
    return [u + (a[0] + b[0]) * reach, v + (a[1] + b[1]) * reach];
  });
}

/**
 * Extrudes a 2D outline from depth d0 to d1. `to(u, v, depth)` maps into the model.
 * The rims at d1 and d0 are chamfered by `bevel` and `back`. The outline may be concave.
 */
function slab(outline, d0, d1, to, bevel = 0, back = bevel) {
  const ring = (shape, depth) => shape.map(([u, v]) => to(u, v, depth));
  return loft([
    ...(back > 0 ? [ring(inset(outline, back), d0), ring(outline, d0 + back)] : [ring(outline, d0)]),
    ...(bevel > 0 ? [ring(outline, d1 - bevel), ring(inset(outline, bevel), d1)] : [ring(outline, d1)]),
  ]);
}

/** Side profile of [z, y] points extruded across X. */
const slabX = (profile, x0, x1, bevel, back) => slab(profile, x0, x1, (z, y, x) => [x, y, z], bevel, back);
/** Plan outline of [x, z] points extruded upward. */
const slabY = (outline, y0, y1, bevel, back) => slab(outline, y0, y1, (x, z, y) => [x, y, z], bevel, back);
/** Front outline of [x, y] points extruded along Z. */
const slabZ = (outline, z0, z1, bevel, back) => slab(outline, z0, z1, (x, y, z) => [x, y, z], bevel, back);
const extrudeX = (profile, x0, x1) => slabX(profile, x0, x1);

const rectangle = (u0, u1, v0, v1) => [[u0, v0], [u1, v0], [u1, v1], [u0, v1]];
/** Rectangle with cut corners. */
const cutCorners = (u0, u1, v0, v1, c, d = c) => [
  [u0 + c, v0], [u1 - c, v0], [u1, v0 + d], [u1, v1 - d], [u1 - c, v1], [u0 + c, v1], [u0, v1 - d], [u0, v0 + d],
];
/** Box whose top and bottom rims are chamfered. */
const bevelBox = (x0, x1, y0, y1, z0, z1, bevel) => slabY(rectangle(x0, x1, z0, z1), y0, y1, bevel);
/** Box whose front rim is chamfered, for pouches and housings facing +Z. */
const faceBox = (x0, x1, y0, y1, z0, z1, bevel) => slabZ(rectangle(x0, x1, y0, y1), z0, z1, bevel, 0);

/**
 * Surface of revolution from `from` toward `to`; profile is [distance, radius, notch][].
 * `notch` scales every other vertex of a ring, which cuts tread lugs or sprocket teeth.
 */
function lathe(from, to, profile, sides = 8, phase = 0) {
  const axis = normalize(sub(to, from));
  const reference = Math.abs(axis[1]) > 0.95 ? [0, 0, 1] : [0, 1, 0];
  const u = normalize(cross(reference, axis));
  const v = cross(axis, u);
  return loft(profile.map(([distance, radius, notch = 1]) => {
    const centre = add(from, scale(axis, distance));
    if (radius === 0) return [centre];
    return range(sides, (i) => {
      const angle = phase + (i / sides) * Math.PI * 2;
      const r = i % 2 === 1 ? radius * notch : radius;
      return add(centre, add(scale(v, Math.cos(angle) * r), scale(u, Math.sin(angle) * r)));
    });
  }));
}

/** Straight (optionally tapered) rod between two points. */
const rod = (a, b, r0, r1 = r0, sides = 6, phase = 0) =>
  lathe(a, b, [[0, r0], [length(sub(b, a)), r1]], sides, phase);

/** Sweeps a 2D [side, normal] section along a path; `across` fixes the side direction. */
function sweep(path, section, across) {
  const tangents = path.map((_, i) => {
    const before = i > 0 ? normalize(sub(path[i], path[i - 1])) : [0, 0, 0];
    const after = i + 1 < path.length ? normalize(sub(path[i + 1], path[i])) : [0, 0, 0];
    return normalize(add(before, after));
  });
  // Without a hint, take the axis that stays furthest from the direction of travel.
  const hint = across ?? [[1, 0, 0], [0, 1, 0], [0, 0, 1]]
    .map((axis) => [Math.max(...tangents.map((t) => Math.abs(dot(t, axis)))), axis])
    .sort(([a], [b]) => a - b)[0][1];
  return loft(path.map((point, i) => {
    const side = normalize(sub(hint, scale(tangents[i], dot(hint, tangents[i]))));
    const normal = cross(tangents[i], side);
    return section(i / (path.length - 1)).map(([s, n]) => add(point, add(scale(side, s), scale(normal, n))));
  }));
}

/** Round tube along a path, for pipes, handles, straps' cords and boat collars. */
const pipe = (path, radius, sides = 6) => sweep(path, () => range(sides, (i) => {
  const angle = ((i + 0.5) / sides) * Math.PI * 2;
  return [Math.cos(angle) * radius, Math.sin(angle) * radius];
}));

/** Flat webbing along a path, `width` wide in the `across` direction. */
const strap = (path, width, thickness, across) =>
  sweep(path, () => rectangle(-width / 2, width / 2, -thickness / 2, thickness / 2), across);

/** Points [z, y] on an arc, angles in degrees from +Z toward +Y. */
const arc = (z, y, radius, from, to, steps) => range(steps + 1, (i) => {
  const angle = radians(from + ((to - from) * i) / steps);
  return [z + Math.cos(angle) * radius, y + Math.sin(angle) * radius];
});

/** Curved mudguard over an axle, from x0 to x1. */
const mudguard = (z, y, radius, x0, x1, from, to, steps, thickness = 0.03) => {
  const inner = arc(z, y, radius, from, to, steps);
  const outer = arc(z, y, radius + thickness, from, to, steps);
  return loft(inner.map(([iz, iy], i) => {
    const [oz, oy] = outer[i];
    return [[x0, iy, iz], [x1, iy, iz], [x1, oy, oz], [x0, oy, oz]];
  }));
};

/**
 * Lugged road wheel resting on y = 0 with a dished rim and a bolted hub facing
 * outward from X = 0. The axle is exactly [side * outerX, radius, z].
 */
function wheel(side, z, { radius: r, width: w, outerX, sides }) {
  const from = [side * (outerX - w), r, z];
  const to = [side * outerX, r, z];
  return [
    lathe(from, to, [
      [0, r, 0.95], [w * 0.85, r, 0.95], [w - 0.008, r * 0.64], [w - 0.09, r * 0.53],
    ], sides),
    lathe(from, to, [[w - 0.12, r * 0.27], [w - 0.02, r * 0.2]], 6),
  ];
}

/** A flat quad's own axes: its corners in 2D and the map back, with depth away from `inside`. */
function quadPlane(quad, inside) {
  const centre = scale(quad.reduce(add), 1 / 4);
  let normal = normalize(cross(sub(quad[2], quad[0]), sub(quad[3], quad[1])));
  if (dot(normal, sub(centre, inside)) < 0) normal = scale(normal, -1);
  const u = normalize(sub(quad[1], quad[0]));
  const v = cross(normal, u);
  return {
    outline: quad.map((p) => [dot(sub(p, centre), u), dot(sub(p, centre), v)]),
    to: (a, b, depth) => add(centre, add(add(scale(u, a), scale(v, b)), scale(normal, depth))),
  };
}

/** Part of a quad in its own [0, 1] coordinates: u along corners 0 to 1, v along 0 to 3. */
const subQuad = (quad, [u0, u1, v0, v1]) => {
  const at = (u, v) => lerp(lerp(quad[0], quad[1], u), lerp(quad[3], quad[2], u), v);
  return [at(u0, v0), at(u1, v0), at(u1, v1), at(u0, v1)];
};

/** Raised bevelled panel over part of a planar quad; pushed away from `inside`. */
function panel(quad, area, inside, depth = 0.035, bevel = 0.035) {
  const { outline, to } = quadPlane(subQuad(quad, area), inside);
  return loft([
    outline.map(([u, v]) => to(u, v, -0.02)),
    inset(outline, bevel).map(([u, v]) => to(u, v, depth)),
  ]);
}

/** Raised surround over part of a planar quad, so the glass inside it reads as recessed. */
function frame(quad, area, inside, width = 0.05, depth = 0.03) {
  const { outline, to } = quadPlane(subQuad(quad, area), inside);
  const [outer, crest, inner] = [outline, inset(outline, width * 0.3), inset(outline, width)];
  return loftLoop(outline.map((_, i) => [
    to(...outer[i], -0.02), to(...crest[i], depth), to(...inner[i], depth), to(...inner[i], -0.02),
  ]));
}

/** Superellipse: exponents below 1 square it off. */
const curve = (value, power) => Math.sign(value) * Math.abs(value) ** power;

/** Horizontal rounded ring at height y, with separate front and back depths. */
const oval = (y, halfWidth, front, back = front, { sides = 12, power = 0.8, x = 0, z = 0 } = {}) => range(sides, (i) => {
  const angle = ((i + 0.5) / sides) * Math.PI * 2;
  const [c, s] = [curve(Math.cos(angle), power), curve(Math.sin(angle), power)];
  return [x + c * halfWidth, y, z + s * (s > 0 ? front : back)];
});

/**
 * Upright rounded ring at z for fuselages, widest at height `middle`. Vertex v sits at
 * (v + 0.5) / sides of a turn from +X toward +Y, so +X is v = -0.5 and the top is
 * v = sides / 4 - 0.5.
 */
const hoop = (z, bottom, top, halfWidth, { sides = 16, power = 0.75, middle = (bottom + top) / 2, x = 0 } = {}) => range(sides, (i) => {
  const angle = ((i + 0.5) / sides) * Math.PI * 2;
  const [c, s] = [curve(Math.cos(angle), power), curve(Math.sin(angle), power)];
  return [x + c * halfWidth, middle + s * (s > 0 ? top - middle : middle - bottom), z];
});

/**
 * Raised panel that follows a lofted skin: windows, doors and hatches on curved hulls.
 * `u` counts rings and `v` counts ring vertices, both fractional; `v` may wrap.
 */
function patch(rings, [u0, u1], [v0, v1], { lift = 0.025, sink = 0.02, bevel = 0.025 } = {}) {
  const sample = (u, v) => {
    const i = Math.min(Math.max(Math.floor(u), 0), rings.length - 2);
    const j = Math.floor(v);
    const at = (ring) => {
      const n = ring.length;
      return lerp(ring[((j % n) + n) % n], ring[(((j + 1) % n) + n) % n], v - j);
    };
    return lerp(at(rings[i]), at(rings[i + 1]), u - i);
  };
  const middle = (u) => {
    const i = Math.min(Math.max(Math.floor(u), 0), rings.length - 2);
    const centre = (ring) => scale(ring.reduce(add), 1 / ring.length);
    return lerp(centre(rings[i]), centre(rings[i + 1]), u - i);
  };
  const stops = (a, b) => [a, ...range(Math.ceil(b) - Math.floor(a) - 1, (i) => Math.floor(a) + 1 + i), b]
    .filter((stop, i, all) => i === 0 || stop - all[i - 1] > 1e-6);
  const [us, vs] = [stops(u0, u1), stops(v0, v1)];
  const slopes = (u, v) => {
    const h = 0.02;
    const [ua, ub] = [Math.max(u - h, 0), Math.min(u + h, rings.length - 1)];
    return [scale(sub(sample(ub, v), sample(ua, v)), 1 / (ub - ua)), scale(sub(sample(u, v + h), sample(u, v - h)), 1 / (2 * h))];
  };
  const raise = (u, v, height) => {
    let normal = normalize(cross(...slopes(u, v)));
    if (dot(normal, sub(sample(u, v), middle(u))) < 0) normal = scale(normal, -1);
    return add(sample(u, v), scale(normal, height));
  };
  // The upper rim is drawn in by the bevel, measured along the skin.
  const drawn = (list, k, step) => list[k] + (k === 0 ? step : k === list.length - 1 ? -step : 0);
  const upper = us.flatMap((u, i) => vs.map((v, j) => {
    const [du, dv] = slopes(u, v).map(length);
    return raise(drawn(us, i, bevel / du), drawn(vs, j, bevel / dv), lift);
  }));
  const lower = us.flatMap((u) => vs.map((v) => raise(u, v, -sink)));
  const [rows, columns, base] = [us.length, vs.length, upper.length];
  const at = (i, j) => i * columns + j;
  const tris = range(rows - 1, (i) => range(columns - 1, (j) => {
    const [a, b, c, d] = [at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j + 1)];
    return [[a, b, c], [a, c, d], [base + a, base + c, base + b], [base + a, base + d, base + c]];
  }).flat()).flat();
  const rim = [
    ...range(rows - 1, (i) => at(i, 0)), ...range(columns - 1, (j) => at(rows - 1, j)),
    ...range(rows - 1, (i) => at(rows - 1 - i, columns - 1)), ...range(columns - 1, (j) => at(0, columns - 1 - j)),
  ];
  rim.forEach((a, i) => {
    const b = rim[(i + 1) % rim.length];
    tris.push([b, a, base + a], [b, base + a, base + b]);
  });
  return { points: [...upper, ...lower], tris };
}

/** Horizontal ring from the left half of a footprint, given as [x, z] front to back. */
const footprint = (y, half) => [
  ...half.map(([x, z]) => [x, y, z]),
  ...half.toReversed().map(([x, z]) => [-x, y, z]),
];

const mirror = (solid) => ({ ...solid, points: solid.points.map(([x, y, z]) => [-x, y, z]) });
const pair = (solid) => [solid, mirror(solid)];
const pairs = (solids) => solids.flatMap(pair);
const bothSides = (build) => [build(1), build(-1)];

/** Assigns solids to an articulated node; the builder declares that node's pivot. */
const anim = (animPart, solids) => solids.map((solid) => ({ ...solid, animPart }));

/** Wheels tagged by corner name, plus their pivots at the axle ends. */
function wheelSet(axles, options) {
  const corners = Object.entries(axles).flatMap(([name, z]) => [["L", 1], ["R", -1]].map(([hand, side]) => [`wheel${name}${hand}`, side, z]));
  return {
    solids: corners.flatMap(([name, side, z]) => anim(name, wheel(side, z, options))),
    pivots: Object.fromEntries(corners.map(([name, side, z]) => [name, [side * (options.outerX - options.width / 2), options.radius, z]])),
  };
}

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
// Soldiers
// ---------------------------------------------------------------------------

/**
 * Marks solids that are meant to touch. On a body: "grip" and "support" hands for
 * weapons, "back" for slung kit, "sling" for the shoulder and hip under the
 * launcher's webbing. On slung kit: "mount" for the parts that may touch the body.
 * The fit check rejects every other contact.
 */
const contact = (part, solids) => solids.map((solid) => ({ ...solid, part }));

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

/** Clothed limb segment with a rounded cap over the joint at `from` and a muscle swell. */
function limb(from, to, r0, r1, sides = 8) {
  const reach = length(sub(to, from));
  return lathe(from, to, [
    [-r0 * 0.72, r0 * 0.45], [-r0 * 0.35, r0 * 0.86], [reach * 0.14, r0], [reach * 0.55, r0 * 0.5 + r1 * 0.54], [reach, r1],
  ], sides, Math.PI / sides);
}

/** Elbow or knee cap that closes the crease between two limb segments. */
const joint = ([x, y, z], radius, sides = 8) =>
  lathe([x - radius, y, z], [x + radius, y, z], [[0, radius * 0.55], [radius, radius], [radius * 2, radius * 0.55]], sides, Math.PI / sides);

/** Rear face of the plate carrier in standing coordinates; slung kit seats on it. */
const STANCE_BACK_Z = -0.16;

/** Torso, plate carrier, chest rig and belt in standing coordinates, hips at y = 0.9. */
function soldierTorso({ lite = false } = {}) {
  const shoulderStrap = (x) => strap([
    [x, 1.39, 0.155], [x, 1.475, 0.108], [x * 0.95, 1.512, 0.0], [x, 1.475, -0.105], [x, 1.39, -0.135],
  ], 0.056, 0.022, [1, 0, 0]);
  return [
    // Pelvis, waist, rib cage, shoulders and collar
    loft([
      oval(0.8, 0.15, 0.1, 0.11), oval(0.88, 0.184, 0.122, 0.135), oval(1.06, 0.176, 0.118, 0.122),
      oval(1.32, 0.236, 0.142, 0.138), oval(1.43, 0.226, 0.122, 0.13), oval(1.495, 0.145, 0.09, 0.1), oval(1.545, 0.092, 0.075, 0.085),
    ]),
    // Front plate with shooter's cuts, back plate and cummerbund
    slabZ([[-0.142, 1.07], [0.142, 1.07], [0.142, 1.31], [0.09, 1.45], [-0.09, 1.45], [-0.142, 1.31]], 0.03, 0.182, 0.02, 0),
    slabZ([[-0.14, 1.03], [0.14, 1.03], [0.145, 1.34], [0.1, 1.45], [-0.1, 1.45], [-0.145, 1.34]], STANCE_BACK_Z, -0.03, 0, 0.014),
    ...(lite
      ? [loft([oval(1.09, 0.202, 0.142, 0.14), oval(1.255, 0.23, 0.155, 0.15)])]
      : [loft([oval(1.09, 0.202, 0.142, 0.14), oval(1.17, 0.212, 0.15, 0.147)]), loft([oval(1.19, 0.216, 0.15, 0.147), oval(1.265, 0.234, 0.157, 0.15)])]),
    ...bothSides((side) => shoulderStrap(side * 0.108)),
    // Magazine pouches with their flaps, admin pouch and shoulder radio
    ...[-0.094, 0, 0.094].flatMap((x) => [
      faceBox(x - 0.04, x + 0.04, 1.052, 1.2, 0.15, 0.2242, 0.012),
      ...(lite ? [] : [box(x - 0.044, x + 0.044, 1.172, 1.212, 0.16, 0.228)]),
    ]),
    ...(lite ? [] : [
      faceBox(-0.03, 0.09, 1.262, 1.345, 0.16, 0.2, 0.01),
      bevelBox(0.128, 0.186, 1.29, 1.42, 0.1, 0.158, 0.012),
    ]),
    // Utility belt, buckle and hip pouches
    loft([oval(0.925, 0.194, 0.132, 0.142), oval(0.98, 0.192, 0.132, 0.14)]),
    box(-0.032, 0.032, 0.93, 0.975, 0.12, 0.142),
    ...(lite ? [] : bothSides((side) => bevelBox(side * 0.182 - 0.032, side * 0.182 + 0.032, 0.875, 0.995, 0.012, 0.094, 0.012))),
  ];
}

/** Neck, face and high-cut helmet with NVG shroud, rails and ear protection, relative to the neck base. */
function soldierHead({ lite = false } = {}) {
  const face = [
    oval(0.028, 0.036, 0.098, 0.03, { sides: 10 }), oval(0.066, 0.064, 0.118, 0.07, { sides: 10 }),
    oval(0.12, 0.08, 0.124, 0.09, { sides: 10 }), oval(0.2, 0.086, 0.122, 0.1, { sides: 10 }),
  ];
  // The rim dips at the nape, rises over the ears and sits level at the brow.
  const shell = (elevation, grow = 1) => range(16, (i) => {
    const angle = ((i + 0.5) / 16) * Math.PI * 2;
    const [c, s] = [Math.cos(angle), Math.sin(angle)];
    const rim = 0.212 - s * s * (s > 0 ? 0.04 : 0.115);
    const reach = Math.cos(radians(elevation)) ** 0.72 * grow;
    return [c * 0.146 * reach, rim + (0.35 - rim) * Math.sin(radians(elevation)), s * (s > 0 ? 0.162 : 0.178) * reach];
  });
  return [
    lathe([0, -0.06, -0.005], [0, 0.1, 0.008], lite ? [[0, 0.088], [0.16, 0.062]] : [[0, 0.09], [0.075, 0.082], [0.09, 0.066], [0.16, 0.06]], 8, Math.PI / 8),
    loft(face),
    frustum([-0.014, 0.014, 0.098, 0.1, 0.143], [-0.009, 0.009, 0.142, 0.1, 0.126]),
    // Ballistic glasses wrap the brow
    patch(face, [2.18, 2.72], [0.55, 3.45], { lift: 0.018, sink: 0.012, bevel: 0.006 }),
    loft([shell(0, 0.95), shell(6), shell(32), shell(58), [[0, 0.35, 0]]]),
    // Shroud and mount on the brow, rails above the ears, battery pouch at the nape
    faceBox(-0.03, 0.03, 0.215, 0.268, 0.12, 0.176, 0.008),
    ...pair(box(0.13, 0.153, 0.216, 0.24, -0.075, 0.07)),
    ...pair(lathe([0.075, 0.128, -0.004], [0.14, 0.128, -0.004], lite ? [[0, 0.045], [0.056, 0.038]] : [[0, 0.045], [0.042, 0.045], [0.062, 0.03]], 8, Math.PI / 8)),
    ...(lite ? [] : [
      frustum([-0.017, 0.017, 0.232, 0.17, 0.194], [-0.014, 0.014, 0.262, 0.17, 0.188]),
      bevelBox(-0.045, 0.045, 0.15, 0.215, -0.198, -0.14, 0.01),
      ...pair(rod([0.092, 0.198, 0.052], [0.05, 0.05, 0.096], 0.008, 0.008, 4)),
      pipe([[0.106, 0.11, 0.02], [0.082, 0.075, 0.088], [0.036, 0.068, 0.126]], 0.007, 4),
    ]),
  ];
}

/** Open gloved hand; `palm` is the direction the back of the hand faces. */
const openHand = (wrist, palm, reach) => [
  frustum([-0.043, 0.043, -0.022, -0.03, 0.075], [-0.039, 0.039, 0.024, -0.03, 0.068]),
  ...[-0.03, -0.01, 0.01, 0.03].map((x, i) => frustum(
    [x - 0.009, x + 0.009, -0.016, 0.05, 0.14 - Math.abs(i - 1.4) * 0.012], [x - 0.008, x + 0.008, 0.008, 0.05, 0.132 - Math.abs(i - 1.4) * 0.012])),
  rod([0.03, 0, 0.0], [0.066, -0.006, 0.066], 0.015, 0.011, 4),
].map((solid) => place(solid, wrist, palm, reach));

/** Sleeve, elbow pad, forearm, cuff and a posed hand. */
function soldierArm(shoulder, elbow, wrist, { r = [0.092, 0.068, 0.045], sides = 8, cuff = sides > 6, hand }) {
  const back = lerp(wrist, elbow, 0.05);
  return [
    limb(shoulder, elbow, r[0], r[1], sides),
    joint(elbow, r[1] + 0.001, sides),
    lathe(elbow, wrist, [[0, r[1]], [length(sub(wrist, elbow)) * 0.3, r[1] * 0.98], [length(sub(wrist, elbow)), r[2]]], sides, Math.PI / sides),
    ...(cuff ? [lathe(back, lerp(wrist, elbow, 0.3), [[0, r[2] + 0.008], [length(sub(wrist, elbow)) * 0.2, r[2] + 0.014]], 8, Math.PI / 8)] : []),
    ...hand,
  ];
}

/** Boot with a separate welted sole and rounded toe, ankle at the origin and toe along +Z. */
function boot(sides) {
  const outline = (y, half, heel, toe) => [
    [half * 0.55, y, toe], [half, y, toe - 0.055], [half, y, heel + 0.03], [half * 0.6, y, heel],
    [-half * 0.6, y, heel], [-half, y, heel + 0.03], [-half, y, toe - 0.055], [-half * 0.55, y, toe],
  ];
  return loft([
    outline(-0.12, 0.068, -0.118, 0.19), outline(-0.09, 0.068, -0.118, 0.192), ...(sides > 6 ? [outline(-0.085, 0.06, -0.106, 0.18)] : []),
    outline(-0.045, 0.058, -0.1, 0.168), outline(0.015, 0.056, -0.09, 0.085), outline(0.07, 0.06, -0.085, 0.07),
  ]);
}

/** Trouser leg, knee pad and boot; the sole is square to the shin unless `up` says otherwise. */
function soldierLeg(hip, knee, ankle, toe, up = sub(knee, ankle), { pocket = true, sides = 8, pad = 0.122 } = {}) {
  const shin = length(sub(ankle, knee));
  const along = normalize(sub(hip, ankle));
  // The pad faces away from the bend, or with the toe when the leg is straight.
  const bend = sub(knee, lerp(hip, ankle, 0.5));
  const front = length(bend) > 0.06 ? bend : toe;
  const outward = Math.sign(hip[0] || 1);
  const thigh = normalize(sub(hip, knee));
  return [
    limb(hip, knee, 0.13, 0.094, sides),
    lathe(knee, ankle, [[0, 0.095], [shin * 0.3, 0.098], [shin * 0.72, 0.082], [shin, 0.066]], sides, Math.PI / sides),
    joint(knee, 0.098, sides),
    place(slabZ([[-0.052, -0.085], [0.052, -0.085], [0.07, -0.01], [0.054, 0.08], [-0.054, 0.08], [-0.07, -0.01]], 0.04, pad, 0.026, 0), knee, along, front),
    place(boot(sides), ankle, up, toe),
    ...(pocket ? [place(faceBox(-0.055, 0.055, -0.08, 0.075, 0.07, 0.128, 0.012), lerp(hip, knee, 0.56), thigh, [outward, 0, 0.0])] : []),
  ];
}

/** Right fist closed round a pistol grip, index finger along the receiver. */
const gripHand = (grip, size = 1) => [
  slabX(rectangle(-0.02, 0.07, -0.042, 0.034), -0.038, 0.038, 0.01),
  ...range(4, (i) => box(-0.046 + i * 0.0225, -0.027 + i * 0.0225, -0.046, i === 3 ? -0.006 : 0.027, 0.05, i === 3 ? 0.138 : 0.108 + i * 0.004)),
  rod([0.026, 0.03, 0.005], [0.034, 0.036, 0.076], 0.014, 0.011, 4),
].map((solid) => place(solid, grip, [-1, 0, 0], [0, 0, 1], [size, size, size]));

/** Left palm under the forend with the fingers curling up its far side. */
const supportHand = (support, size = 1) => [
  bevelBox(-0.0415, 0.0415, -0.035, 0.028, -0.02, 0.125, 0.01),
  ...range(4, (i) => frustum(
    [-0.046 + i * 0.022, -0.027 + i * 0.022, -0.078, 0.13, 0.15], [-0.046 + i * 0.022, -0.027 + i * 0.022, 0.018, 0.11, 0.148])),
  rod([-0.02, -0.02, 0.02], [-0.036, -0.078, 0.022], 0.014, 0.011, 4),
].map((solid) => place(solid, support, [0, -1, 0], [-1, 0, 0.08], [size, size, size]));

/** Both arms posed on the weapon socket: right fist on the grip, left palm under the forend. */
function stanceArms(weapon, left, right, { size = 1, cuff = true } = {}) {
  const grip = add(weapon, scale([-0.008, -0.062, -0.105], size));
  const support = add(weapon, scale([0.085, -0.02, 0.24], size));
  const [upper, ...lower] = soldierArm(right.shoulder, right.elbow, grip, { r: [0.092, 0.068, 0.043], cuff, hand: contact("grip", gripHand(grip, size)) });
  return {
    solids: [
      ...anim("rightArm", [...contact("sling", [upper]), ...lower]),
      ...anim("leftArm", soldierArm(left.shoulder, left.elbow, support, { cuff, hand: contact("support", supportHand(support, size)) })),
    ],
    pivots: { leftArm: left.shoulder, rightArm: right.shoulder },
  };
}

/** Both legs; the left thigh and hip carry the launcher's lower sling. */
function stanceLegs(left, right) {
  const [thigh, ...rest] = soldierLeg(...left);
  return {
    solids: [...anim("leftLeg", [...contact("sling", [thigh]), ...rest]), ...anim("rightLeg", soldierLeg(...right))],
    pivots: { leftLeg: left[0], rightLeg: right[0] },
  };
}

/**
 * Torso frame leaning forward by `pitchDeg` about the hips, which sit at y = 0.9
 * in standing coordinates. The back sockets live in this frame, so slung kit
 * fits the torso the same way in every stance.
 */
function torsoFrame(hips, pitchDeg, { stretch = [1, 1, 1], lite = false } = {}) {
  const pitch = radians(pitchDeg);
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
    pose: (solid) => place(solid, origin, up, forward, stretch),
    solids: contact("back", soldierTorso({ lite })).map((solid) => place(solid, origin, up, forward, stretch)),
    pivots: { torso: hips },
    sockets: { rto: { at: rto, pitchDeg }, launcher: { at: offset(rto, -0.12, -0.172), pitchDeg } },
  };
}

/** Joins the parts of a posed soldier; everything above the hips turns with the torso. */
const soldier = (torso, head, legs, arms) => ({
  solids: [...anim("torso", [...torso.solids, ...head]), ...legs.solids, ...arms.solids],
  pivots: { ...torso.pivots, ...legs.pivots, ...arms.pivots },
});

const UP = [0, 1, 0];

/** Left foot leads; both boots stay flat on the ground. */
const combatStance = (options) => stanceLegs(
  [[0.115, 0.9, 0.01], [0.165, 0.5, 0.17], [0.175, 0.12, 0.13], [0.12, 0, 1], UP, options],
  [[-0.115, 0.9, -0.01], [-0.17, 0.5, -0.03], [-0.19, 0.12, -0.19], [-0.25, 0, 1], UP, options],
);

/** Assault pack of the stand-alone soldier, seated on the back plate. */
const assaultPack = ({ lite = false } = {}) => [
  loft([
    footprint(1.0, [[0.13, -0.14], [0.155, -0.16], [0.15, -0.265], [0.11, -0.295]]),
    footprint(1.36, [[0.14, -0.14], [0.165, -0.16], [0.16, -0.275], [0.12, -0.31]]),
    footprint(1.46, [[0.12, -0.14], [0.135, -0.155], [0.125, -0.22], [0.09, -0.245]]),
  ]),
  slabZ(cutCorners(-0.105, 0.105, 1.03, 1.2, 0.02), -0.335, -0.27, 0, lite ? 0 : 0.018),
  ...(lite ? [] : pair(box(0.075, 0.095, 1.18, 1.4, -0.322, -0.28))),
];

/** Standing in a combat stance with the rifle levelled along +Z. */
function man() {
  const torso = torsoFrame([0, 0.9, 0], 0, { lite: true });
  const size = 0.86;
  const weapon = [-0.1, 1.355, 0.36];
  const head = soldierHead({ lite: true }).map((solid) => place(solid, [-0.01, 1.5, 0.015], UP, [0, 0, 1]));
  const arms = stanceArms(weapon,
    { shoulder: torso.at([0.245, 1.415, 0.03]), elbow: [0.235, 1.2, 0.26] },
    { shoulder: torso.at([-0.25, 1.415, 0]), elbow: [-0.32, 1.15, 0.08] }, { size, cuff: false });
  const body = soldier(torso, [...head, ...assaultPack({ lite: true })], combatStance({ pocket: false }), arms);
  const rifle = weaponRifle({ lite: true }).solids.map((solid) => place(solid, weapon, UP, [0, 0, 1], [size, size, size]));
  return { ...body, solids: [...body.solids, ...anim("rightArm", rifle)] };
}

/** Curled on the right side: head toward +Z, chest and knees toward +X. */
function manUnconscious() {
  const chest = [1, 0, 0];
  const onSide = (solid) => place(solid, [0, 0.235, -0.9], [0, 0, 1], chest, [0.92, 1, 1]);
  return {
    solids: [
      ...soldierTorso({ lite: true }).map(onSide),
      ...assaultPack().map(onSide),
      ...soldierHead().map((solid) => place(solid, [0.02, 0.2, 0.6], [0.12, -0.14, 1], chest)),
      // Lower leg on the ground, upper leg drawn further forward over it
      ...soldierLeg([0, 0.13, 0], [0.37, 0.1, -0.2], [0.06, 0.099, -0.39], chest, undefined, { pocket: false }),
      ...soldierLeg([0.02, 0.335, 0], [0.43, 0.23, -0.04], [0.24, 0.13, -0.35], chest, undefined, { pocket: false }),
      // Lower arm reaches out past the face; upper arm folds down in front of the chest
      ...soldierArm([0.08, 0.1, 0.48], [0.4, 0.07, 0.52], [0.42, 0.05, 0.74], { hand: openHand([0.42, 0.045, 0.74], UP, [0.05, 0, 1]) }),
      ...soldierArm([0.05, 0.375, 0.5], [0.35, 0.27, 0.32], [0.52, 0.07, 0.385], { hand: openHand([0.52, 0.06, 0.385], [0.6, 1, 0], [1, -0.4, 0.3]) }),
    ],
  };
}

/** Supine with splayed limbs: head toward +Z, chest toward the sky. */
function manDead() {
  const lying = (solid) => place(solid, [0, 0.137, -0.9], [0, 0, 1], UP, [1.08, 1, 0.85]);
  return {
    solids: [
      ...soldierTorso().map(lying),
      // Head rolled slightly to one side
      ...soldierHead().map((solid) => place(solid, [0, 0.168, 0.6], [0.04, 0, 1], [-0.2, 1, 0], [1, 1, 0.85])),
      ...soldierLeg([0.115, 0.125, 0], [0.22, 0.11, -0.39], [0.31, 0.116, -0.74], [0.75, 1, 0]),
      ...soldierLeg([-0.115, 0.125, 0], [-0.19, 0.11, -0.4], [-0.23, 0.116, -0.76], [-0.9, 1, 0]),
      ...soldierArm([0.25, 0.1, 0.5], [0.43, 0.075, 0.27], [0.49, 0.05, 0.06], { hand: openHand([0.49, 0.045, 0.06], [0.1, -1, 0], [0.25, 0, -1]) }),
      ...soldierArm([-0.25, 0.1, 0.5], [-0.46, 0.075, 0.36], [-0.51, 0.05, 0.15], { hand: openHand([-0.51, 0.045, 0.15], [0.1, 1, 0], [-0.2, 0, -1]) }),
    ],
  };
}

// Modular stances: no baked weapon or pack, sockets for the attachments below

/** Standing, weapon shouldered and levelled along +Z. */
function manStand() {
  const torso = torsoFrame([0, 0.9, 0], 0);
  const weapon = [-0.115, 1.365, 0.44];
  const head = soldierHead().map((solid) => place(solid, [-0.01, 1.5, 0.015], UP, [0, 0, 1]));
  const arms = stanceArms(weapon,
    { shoulder: torso.at([0.257, 1.415, 0.045]), elbow: [0.2, 1.24, 0.35] },
    { shoulder: torso.at([-0.25, 1.415, 0]), elbow: [-0.36, 1.17, 0.13] });
  return { ...soldier(torso, head, combatStance(), arms), sockets: { weapon: { at: weapon, pitchDeg: 0 }, ...torso.sockets } };
}

/** Kneeling on the right knee and sitting back on the heel, left foot planted ahead. */
function manCrouch() {
  const torso = torsoFrame([0, 0.325, -0.1], 12);
  const weapon = [-0.115, 0.805, 0.45];
  const head = soldierHead().map((solid) => place(solid, add(torso.at([-0.01, 1.5, 0]), [0, -0.01, 0.02]), [0, 1, 0.06], [0, 0, 1]));
  const legs = stanceLegs(
    [[0.115, 0.325, -0.1], [0.185, 0.5, 0.25], [0.18, 0.12, 0.23], [0.12, 0, 1], UP],
    // Shin and instep lie along the ground, so the sole faces the sky
    [[-0.115, 0.325, -0.1], [-0.2, 0.107, 0.21], [-0.17, 0.072, -0.2204], [0.05, 0, -1], [0, -1, 0], { pad: 0.0888 }],
  );
  const arms = stanceArms(weapon,
    { shoulder: torso.at([0.257, 1.415, 0.045]), elbow: [0.205, 0.68, 0.35] },
    { shoulder: torso.at([-0.25, 1.415, 0]), elbow: [-0.36, 0.6, 0.15] });
  return { ...soldier(torso, head, legs, arms), sockets: { weapon: { at: weapon, pitchDeg: 0 }, ...torso.sockets } };
}

/** Prone on the belly with both elbows propped on the ground and feet turned out. */
function manProne() {
  const torso = torsoFrame([0, 0.15, 0], 84, { stretch: [1, 0.95, 0.8] });
  const weapon = [-0.18, 0.2, 0.865];
  const head = [
    rod(torso.at([0, 1.46, 0]), [0.03, 0.215, 0.72], 0.08, 0.07),
    ...soldierHead().map((solid) => place(solid, [0.04, 0.157, 0.7], [0, 1, 0.2], [0, 0, 1], [1, 0.93, 1])),
  ];
  const legs = stanceLegs(
    [[0.11, 0.135, 0], [0.2, 0.1, -0.32], [0.27, 0.08, -0.5864], [1, -0.05, -0.1]],
    [[-0.11, 0.135, 0], [-0.24, 0.1, -0.31], [-0.29, 0.08, -0.579], [-1, -0.05, -0.1]],
  );
  const arms = stanceArms(weapon,
    { shoulder: [0.235, 0.2, 0.53], elbow: [0.2, 0.08, 0.83] },
    { shoulder: [-0.245, 0.2, 0.49], elbow: [-0.4, 0.08, 0.59] });
  return { ...soldier(torso, head, legs, arms), sockets: { weapon: { at: weapon, pitchDeg: 0 }, ...torso.sockets } };
}

/** Skydiver hanging in the harness: arms up to the risers, legs relaxed. */
function skydiver() {
  const head = soldierHead({ lite: true }).map((solid) => place(solid, [0, 1.5, 0.015], UP, [0, 0, 1]));
  return [
    ...soldierTorso({ lite: true }),
    ...head,
    ...assaultPack({ lite: true }),
    ...soldierLeg([0.115, 0.9, 0], [0.16, 0.5, 0.08], [0.17, 0.12, -0.02], [0.2, 0, 1], UP, { pocket: false, sides: 6 }),
    ...soldierLeg([-0.115, 0.9, 0], [-0.16, 0.5, 0.05], [-0.17, 0.12, -0.07], [-0.2, 0, 1], UP, { pocket: false, sides: 6 }),
    ...bothSides((side) => soldierArm(
      [side * 0.245, 1.415, 0], [side * 0.37, 1.53, 0.12], [side * 0.215, 1.72, 0.03],
      { sides: 6, hand: [place(slabX(rectangle(-0.045, 0.05, -0.04, 0.045), -0.035, 0.035, 0.012), [side * 0.2, 1.75, 0.01], UP, [0, 0, 1])] },
    )).flat(),
    // Quick-release of the harness at the chest
    rod([0, 1.28, 0.17], [0, 1.28, 0.21], 0.036, 0.026),
  ];
}

// ---------------------------------------------------------------------------
// Ground vehicles
// ---------------------------------------------------------------------------

/** Lamp with a recessed lens, facing +Z. */
const lamp = (x, y, z, radius, depth = 0.08, sides = 12) =>
  lathe([x, y, z], [x, y, z + depth], [[0, radius], [depth, radius], [depth - 0.025, radius * 0.74]], sides);

/** Row of louvre slats across X between z0 and z1 on a surface rising from y0 to y1. */
const louvres = (count, x0, x1, [y0, z0], [y1, z1], height = 0.03) => range(count, (i) => {
  const [z, y] = [z0 + ((z1 - z0) * (i + 0.5)) / count, y0 + ((y1 - y0) * (i + 0.5)) / count];
  const half = (Math.abs(z1 - z0) / count) * 0.32;
  return frustum([x0, x1, y - 0.03, z - half, z + half], [x0, x1, y + height, z - half, z + half * 0.2]);
});

/** Cluster of smoke grenade launchers fanned outward on one side of a turret. */
const smokeLaunchers = (side, [x, y, z], count, yaw, step) => [
  box(Math.min(x, x - side * 0.09), Math.max(x, x - side * 0.09), y - 0.06, y + 0.05, z - 0.02 - 0.075 * (count - 1), z + 0.09),
  ...range(count, (i) => {
    const angle = radians(yaw + step * i);
    const aim = [Math.sin(angle) * side, 0.5, Math.cos(angle)];
    const from = [x - side * 0.03, y, z - i * 0.085 + 0.04];
    return lathe(from, add(from, aim), [[0, 0.04], [0.21, 0.04]], 6);
  }),
];

function car() {
  const inside = [0, 1.3, -0.3];
  const wheels = wheelSet({ F: 1.42, R: -1.42 }, { radius: 0.45, width: 0.3, outerX: 1.0, sides: 16 });
  const front = [[-0.66, 1.12, 0.86], [0.66, 1.12, 0.86], [0.58, 1.72, 0.44], [-0.58, 1.72, 0.44]];
  const flank = (side) => [[side * 0.84, 1.12, 0.74], [side * 0.84, 1.12, -1.04], [side * 0.72, 1.72, -0.94], [side * 0.72, 1.72, 0.36]];
  const lowerFlank = (side) => [[side * 0.91, 0.52, 0.84], [side * 0.91, 0.52, -0.84], [side * 0.91, 1.1, -0.84], [side * 0.91, 1.1, 0.84]];
  const hood = [[-0.64, 1.16, 1.92], [0.64, 1.16, 1.92], [0.64, 1.26, 0.92], [-0.64, 1.26, 0.92]];
  const hull = [
    // Armoured body side with round wheel arches, over a V-shaped chassis tub
    slabX([
      [2.14, 0.56], [2.2, 0.72], [2.2, 0.96], [2.1, 1.08], [0.95, 1.16], [-2.08, 1.16], [-2.17, 1.06], [-2.14, 0.56],
      ...arc(-1.42, 0.45, 0.55, 174, 6, 6), ...arc(1.42, 0.45, 0.55, 174, 6, 6),
    ], -0.91, 0.91, 0.035),
    slabZ([[-0.62, 0.72], [-0.62, 0.52], [-0.24, 0.32], [0.24, 0.32], [0.62, 0.52], [0.62, 0.72]], -1.98, 1.98),
    ...[1.42, -1.42].map((z) => rod([-0.76, 0.45, z], [0.76, 0.45, z], 0.055)),
    ...[1.42, -1.42].flatMap((z) => pair(mudguard(z, 0.45, 0.545, 0.86, 0.985, 14, 166, 4, 0.035))),
    // Raised bonnet with a centre hatch and cooling louvres
    loft([[2.12, 1.0, 1.05], [1.95, 1.1, 1.17], [0.84, 1.2, 1.27]].map(([z, edge, top]) => [
      [-0.76, 0.94, z], [0.76, 0.94, z], [0.76, edge, z], [0.62, top, z], [-0.62, top, z], [-0.76, edge, z],
    ])),
    panel(hood, [0.3, 0.7, 0.3, 0.92], inside, 0.022, 0.02),
    ...[[-0.52, -0.3], [0.3, 0.52]].flatMap(([x0, x1]) => louvres(3, x0, x1, [1.18, 1.72], [1.235, 1.2], 0.022)),
    // Armoured cab with framed, recessed glass
    loft([
      footprint(1.1, [[0.66, 0.874], [0.844, 0.753], [0.844, -1.043], [0.76, -1.1]]),
      footprint(1.72, [[0.58, 0.44], [0.72, 0.36], [0.72, -0.94], [0.64, -1.0]]),
    ]),
    ...[[0.03, 0.485], [0.515, 0.97]].map((u) => frame(front, [...u, 0.08, 0.95], inside, 0.05, 0.03)),
    ...bothSides((side) => [[0.05, 0.47], [0.53, 0.95]].flatMap((u) => [
      frame(flank(side), [...u, 0.1, 0.92], inside, 0.05, 0.028),
      panel(lowerFlank(side), [...u.map((v) => v * 1.0), 0.06, 0.97], inside, 0.022, 0.02),
      frustum(
        [side * 0.945 - 0.02, side * 0.945 + 0.02, 0.98, 0.84 - u[1] * 1.68 + 0.06, 0.84 - u[1] * 1.68 + 0.24],
        [side * 0.94 - 0.02, side * 0.94 + 0.02, 1.02, 0.84 - u[1] * 1.68 + 0.07, 0.84 - u[1] * 1.68 + 0.23]),
    ])).flat(),
    // Roof plate, gunner's ring and hatch
    slabY([[-0.62, 0.5], [0.62, 0.5], [0.77, 0.38], [0.77, -0.98], [0.68, -1.06], [-0.68, -1.06], [-0.77, -0.98], [-0.77, 0.38]], 1.7, 1.79, 0.03, 0),
    lathe([0, 1.77, -0.3], [0, 1.88, -0.3], [[0, 0.4], [0.05, 0.4], [0.055, 0.3], [0.095, 0.3], [0.11, 0.26]], 14),
    box(-0.08, 0.08, 1.87, 1.9, -0.315, -0.285),
    // Sloped cargo cover with ribs, and stowed fuel cans
    slabX([[-0.98, 1.12], [-0.98, 1.64], [-1.16, 1.62], [-2.0, 1.36], [-2.08, 1.12]], -0.78, 0.78, 0.045),
    ...[-0.4, 0.4].map((x) => slabX([[-1.1, 1.58], [-1.16, 1.65], [-2.02, 1.385], [-2.02, 1.32]], x - 0.03, x + 0.03)),
    // Bumper, bull bar, tow shackles and grille slats
    slabY([[-0.7, 2.27], [0.7, 2.27], [0.94, 2.14], [0.94, 2.02], [-0.94, 2.02], [-0.94, 2.14]], 0.48, 0.66, 0.025),
    pipe([[0.42, 0.62, 2.21], [0.42, 0.96, 2.26], [0.35, 1.06, 2.265], [-0.35, 1.06, 2.265], [-0.42, 0.96, 2.26], [-0.42, 0.62, 2.21]], 0.036, 5),
    rod([-0.42, 0.82, 2.245], [0.42, 0.82, 2.245], 0.026, 0.026, 4),
    ...range(7, (i) => box(-0.33 + i * 0.1, -0.27 + i * 0.1, 0.72, 0.95, 2.17, 2.225)),
    ...bothSides((side) => lamp(side * 0.64, 0.83, 2.16, 0.1, 0.085)),
    ...pair(box(0.77, 0.86, 0.78, 0.88, 2.16, 2.225)),
    // Mirrors, snorkel, side steps
    ...pairs([
      pipe([[0.8, 1.2, 0.7], [0.93, 1.26, 0.74], [0.93, 1.42, 0.74]], 0.014, 4),
      bevelBox(0.875, 0.985, 1.3, 1.5, 0.735, 0.785, 0.012),
      box(0.7, 0.95, 0.46, 0.52, -0.72, 0.72),
    ]),
    pipe([[-0.72, 1.1, 1.0], [-0.72, 1.4, 0.94], [-0.68, 1.74, 0.68], [-0.68, 1.8, 0.78]], 0.042, 6),
    // Tail lamps, rear bumper and spare wheel on its carrier
    ...pair(box(0.7, 0.86, 0.88, 1.02, -2.2, -2.14)),
    bevelBox(-0.9, 0.9, 0.48, 0.62, -2.24, -2.08, 0.025),
    lathe([0.1, 1.0, -2.12], [0.1, 1.0, -2.32], [[0, 0.38, 0.95], [0.15, 0.4, 0.95], [0.18, 0.35], [0.174, 0.24], [0.12, 0.2]], 12),
    rod([0.1, 1.0, -2.1], [0.1, 1.0, -2.29], 0.07),
    ...[-0.52, -0.72].map((x) => bevelBox(x - 0.075, x + 0.075, 0.72, 1.1, -2.28, -2.15, 0.02)),
  ];
  return { solids: [...anim("hull", hull), ...wheels.solids], pivots: wheels.pivots };
}

function truck() {
  const inside = [0, 1.8, 2.6];
  const wheels = wheelSet({ F: 2.7, M: -1.35, R: -2.6 }, { radius: 0.54, width: 0.36, outerX: 1.23, sides: 12 });
  const flank = (side) => [[side * 1.16, 1.3, 1.85], [side * 1.16, 1.3, 3.42], [side * 1.16, 2.55, 3.1], [side * 1.16, 2.55, 1.85]];
  const windscreen = [[-1.1, 1.66, 3.55], [1.1, 1.66, 3.55], [1.1, 2.54, 3.2], [-1.1, 2.54, 3.2]];
  // Canvas tilt: the hoops stand proud, so the cover sags between them.
  const tilt = (z, grow) => {
    const half = [[1.13, 1.32], [1.15, 2.2], [1.06, 2.53], [0.74, 2.79], [0.27, 2.91]];
    const outward = half.map(([x, y], i) => [x + grow * (i < 3 ? 1 : 0.4), y + (i === 0 ? 0 : grow * (i / 4)), z]);
    return [...outward, ...outward.toReversed().map(([x, y]) => [-x, y, z])];
  };
  const hull = [
    // Ladder chassis, axles and differentials
    ...bothSides((side) => box(side * 0.45 - 0.08, side * 0.45 + 0.08, 0.6, 1.14, -3.58, 3.3)),
    ...[2.7, -1.35, -2.6].map((z) => rod([-0.98, 0.54, z], [0.98, 0.54, z], 0.09)),
    // Forward-control cab with round wheel arches
    slabX([
      [3.56, 0.76], [3.63, 1.0], [3.63, 1.5], [3.56, 1.64], [3.2, 2.54], [3.02, 2.66], [1.88, 2.68], [1.76, 2.58], [1.76, 0.82],
      ...arc(2.7, 0.54, 0.68, 156, 22, 6),
    ], -1.16, 1.16, 0.05),
    box(-0.78, 0.78, 0.7, 1.4, 2.0, 3.4),
    ...[[0.0, 0.485], [0.515, 1.0]].map((u) => frame(windscreen, [...u, 0.03, 0.97], inside, 0.06, 0.03)),
    ...bothSides((side) => frame(flank(side), [0.1, 0.92, 0.42, 0.95], inside, 0.06, 0.025)),
    // Door outline, handle, entry steps
    ...bothSides((side) => panel(flank(side), [0.12, 0.62, 0.02, 0.38], inside, 0.022, 0.025)),
    ...bothSides((side) => box(side * 1.185 - 0.02, side * 1.185 + 0.02, 1.6, 1.64, 2.0, 2.18)),
    ...pair(slabX([[1.8, 0.9], [1.8, 0.62], [2.02, 0.62], [1.88, 0.9]], 0.84, 1.18)),
    // Sun visor and roof hatch
    slabX([[3.46, 2.52], [3.1, 2.7], [3.0, 2.76], [3.06, 2.6]], -1.06, 1.06, 0.015),
    lathe([0.35, 2.64, 2.4], [0.35, 2.76, 2.4], [[0, 0.32], [0.08, 0.32], [0.12, 0.27]], 10),
    // Grille, bumper with steps, recessed headlights and indicators
    ...range(4, (i) => box(-0.57, 0.57, 1.0 + i * 0.12, 1.06 + i * 0.12, 3.58, 3.67)),
    ...pair(box(0.55, 0.62, 0.98, 1.44, 3.58, 3.675)),
    slabY([[-1.0, 3.7], [1.0, 3.7], [1.2, 3.58], [1.2, 3.36], [-1.2, 3.36], [-1.2, 3.58]], 0.56, 0.86, 0.035),
    ...bothSides((side) => lamp(side * 0.86, 1.12, 3.58, 0.13, 0.1, 10)),
    ...pair(box(1.02, 1.12, 1.06, 1.2, 3.58, 3.66)),
    // Tall mirrors on tubular arms
    ...pairs([
      pipe([[1.1, 2.4, 3.18], [1.2, 2.38, 3.36], [1.2, 1.72, 3.4], [1.1, 1.66, 3.36]], 0.018, 4),
      bevelBox(1.12, 1.25, 1.82, 2.28, 3.38, 3.43, 0.015),
    ]),
    // Air intake and exhaust stack behind the cab
    lathe([1.0, 0.95, 1.6], [1.0, 2.9, 1.6], [[0, 0.09], [1.4, 0.09], [1.42, 0.14], [1.85, 0.14], [1.92, 0.08]], 6),
    lathe([-1.0, 0.95, 1.6], [-1.0, 2.85, 1.6], [[0, 0.1], [1.4, 0.1], [1.42, 0.06], [1.9, 0.06], [1.86, 0.045]], 6),
    ...[1.0, -1.0].map((x) => box(x - 0.04, x + 0.04, 0.9, 1.0, 1.3, 1.8)),
    // Cargo floor, drop sides with stakes, and the tailgate
    box(-1.18, 1.18, 1.1, 1.3, -3.62, 1.42),
    ...pair(slabX(rectangle(-3.6, 1.4, 1.14, 1.74), 1.15, 1.215, 0.015, 0)),
    ...range(4, (i) => pair(box(1.17, 1.24, 1.06, 1.78, -3.4 + i * 1.5, -3.3 + i * 1.5))).flat(),
    slabZ(rectangle(-1.14, 1.14, 1.08, 1.72), -3.69, -3.6, 0, 0.02),
    loft([
      tilt(-3.62, 0.055), tilt(-3.5, 0.055), tilt(-3.42, 0), tilt(-2.06, 0), tilt(-1.98, 0.05), tilt(-1.86, 0.05), tilt(-1.78, 0),
      tilt(-0.38, 0), tilt(-0.3, 0.05), tilt(-0.18, 0.05), tilt(-0.1, 0), tilt(1.18, 0), tilt(1.26, 0.055), tilt(1.38, 0.055),
    ]),
    frame([[-0.95, 1.76, -3.62], [0.95, 1.76, -3.62], [0.8, 2.66, -3.62], [-0.8, 2.66, -3.62]], [0, 1, 0, 1], [0, 2, 0], 0.07, 0.03),
    // Fuel tank, tool locker, rear mudguards, mud flaps and tail lamps
    lathe([0.79, 0.76, -0.3], [0.79, 0.76, 1.1], [[0, 0.24], [0.04, 0.28], [1.36, 0.28], [1.4, 0.24]], 10),
    slabX(rectangle(-0.35, 1.05, 0.5, 1.04), -1.12, -0.5),
    ...[-1.35, -2.6].flatMap((z) => pair(mudguard(z, 0.54, 0.57, 0.84, 1.2, 25, 155, 3, 0.025))),
    ...pair(box(0.84, 1.15, 0.42, 1.12, -3.52, -3.49)),
    ...pair(box(0.8, 1.05, 0.95, 1.08, -3.68, -3.58)),
  ];
  return { solids: [...anim("hull", hull), ...wheels.solids], pivots: wheels.pivots };
}

/** Eight-wheeled infantry carrier with an autocannon turret. */
function apc() {
  const inside = [0, 1.2, 0];
  const wheels = wheelSet({ F: 2.45, M: 0.98, M2: -0.62, R: -2.09 }, { radius: 0.54, width: 0.38, outerX: 1.45, sides: 12 });
  const ringY = 1.88;
  const trunnion = [0, 2.14, 0.62];
  // Half-section from keel to roof: V belly, sponson underside, shoulder, roof edge.
  const section = (z, keelY, belly, bellyY, wide, sponsonY, shoulderY, roof, roofY) => {
    const half = [[0.25, keelY], [belly, bellyY], [belly, sponsonY - 0.05], [wide, sponsonY], [wide, shoulderY], [roof, roofY]];
    return [...half.map(([x, y]) => [x, y, z]), ...half.toReversed().map(([x, y]) => [-x, y, z])];
  };
  const upperSide = (side) => [[side * 1.38, 1.34, -3.3], [side * 1.38, 1.34, 1.3], [side * 1.02, 1.9, 1.3], [side * 1.02, 1.9, -3.3]];
  const glacis = [[-0.92, 1.44, 2.95], [0.92, 1.44, 2.95], [1.0, 1.9, 1.35], [-1.0, 1.9, 1.35]];
  const stern = [[-0.85, 0.72, -3.55], [0.85, 0.72, -3.55], [0.85, 1.78, -3.55], [-0.85, 1.78, -3.55]];
  const lowerNose = [[-0.8, 0.72, 3.3], [0.8, 0.72, 3.3], [0.8, 1.02, 3.6], [-0.8, 1.02, 3.6]];
  const hull = [
    loft([
      section(-3.55, 0.68, 0.85, 0.76, 1.3, 1.16, 1.32, 0.95, 1.78),
      section(-3.35, 0.46, 0.92, 0.62, 1.38, 1.16, 1.34, 1.02, 1.9),
      section(1.35, 0.42, 0.92, 0.6, 1.38, 1.16, 1.34, 1.02, 1.9),
      section(2.95, 0.5, 0.9, 0.64, 1.24, 1.14, 1.26, 0.94, 1.42),
      section(3.6, 0.86, 0.8, 0.94, 0.94, 1.06, 1.1, 0.84, 1.14),
    ]),
    // Axles through the belly
    ...[2.45, 0.98, -0.62, -2.09].map((z) => rod([-1.12, 0.54, z], [1.12, 0.54, z], 0.08)),
    // Trim vane, applique side armour and lower-nose plate with tow hooks
    panel(glacis, [0.12, 0.88, 0.06, 0.5], inside, 0.05, 0.04),
    ...bothSides((side) => range(5, (i) => panel(upperSide(side), [0.02 + i * 0.196, 0.2 + i * 0.196, 0.1, 0.9], inside, 0.04, 0.03))).flat(),
    panel(lowerNose, [0.1, 0.9, 0.1, 0.9], inside, 0.025, 0.03),
    ...pair(slabX([[3.4, 0.82], [3.56, 0.84], [3.62, 0.92], [3.58, 0.98], [3.5, 0.98]], 0.53, 0.58)),
    // Fender skirts over the wheel pairs
    ...pair(slabX([[2.95, 1.2], [2.9, 1.13], [-3.3, 1.13], [-3.4, 1.2], [-3.3, 1.3], [2.8, 1.3]], 1.36, 1.41, 0.015, 0)),
    // Driver's hatch with periscopes, engine deck louvres, headlights with guards
    lathe([0.52, 1.72, 1.1], [0.52, 1.96, 1.1], [[0, 0.3], [0.2, 0.3], [0.24, 0.25]], 8),
    ...[-0.18, 0, 0.18].map((x) => frustum(
      [0.52 + x - 0.07, 0.52 + x + 0.07, 1.8, 1.39 - Math.abs(x) * 0.3, 1.52 - Math.abs(x) * 0.3], [0.52 + x - 0.06, 0.52 + x + 0.06, 1.98, 1.4 - Math.abs(x) * 0.3, 1.47 - Math.abs(x) * 0.3])),
    ...louvres(5, -0.86, -0.22, [1.89, 1.32], [1.89, 0.82], 0.035),
    ...bothSides((side) => lamp(side * 0.84, 1.3, 3.05, 0.1, 0.12, 8)),
    // Exhaust on the right flank
    slabX(rectangle(0.2, 1.15, 1.42, 1.7), -1.42, -1.1),
    // Stern ramp with its inset door, handle, tail lamps and stowage
    panel(stern, [0.08, 0.92, 0.06, 0.94], inside, 0.035, 0.04),
    panel(stern.map((p) => add(p, [0, 0, -0.03])), [0.3, 0.7, 0.2, 0.86], inside, 0.03, 0.025),
    box(0.2, 0.26, 1.15, 1.3, -3.65, -3.58),
    ...pair(box(1.0, 1.2, 1.18, 1.3, -3.6, -3.5)),
    ...pair(frustum([0.98, 1.26, 1.36, -3.62, -3.4], [0.98, 1.2, 1.66, -3.6, -3.42])),
    // Roof hatches over the troop compartment
    ...pair(slabY(rectangle(0.06, 0.72, -3.1, -1.75), 1.88, 1.95, 0.02, 0)),
  ];
  const cheek = (side) => [[side * 0.32, 1.98, 0.8], [side * 0.72, 1.98, 0.3], [side * 0.5, 2.36, 0.12], [side * 0.24, 2.36, 0.4]];
  const turret = [
    lathe([0, ringY - 0.02, -0.15], [0, 2.0, -0.15], [[0, 0.82], [0.08, 0.82], [0.14, 0.76]], 14),
    loft([
      footprint(1.96, [[0.28, 0.72], [0.64, 0.3], [0.64, -0.62], [0.46, -0.92]]),
      footprint(2.1, [[0.31, 0.8], [0.73, 0.32], [0.73, -0.66], [0.52, -0.98]]),
      footprint(2.36, [[0.23, 0.4], [0.5, 0.14], [0.5, -0.52], [0.38, -0.76]]),
    ]),
    ...bothSides((side) => panel(cheek(side), [0.12, 0.9, 0.36, 0.86], inside, 0.03, 0.025)),
    // Gunner's sight, commander's cupola and panoramic sight
    bevelBox(0.14, 0.4, 2.3, 2.47, -0.16, 0.14, 0.02),
    lathe([-0.22, 2.32, -0.32], [-0.22, 2.43, -0.32], [[0, 0.24], [0.07, 0.24], [0.11, 0.19]], 10),
    lathe([0.22, 2.32, -0.42], [0.22, 2.5, -0.42], [[0, 0.07], [0.06, 0.1], [0.15, 0.1], [0.18, 0.07]], 8),
    ...bothSides((side) => smokeLaunchers(side, [side * 0.74, 2.2, 0.0], 3, 25, 14)).flat(),
    // Bustle stowage
    bevelBox(-0.34, 0.34, 2.02, 2.2, -1.08, -0.8, 0.03),
  ];
  const gunBarrel = [
    // Rotor drum, mantlet and stepped autocannon with a slotted muzzle brake
    rod([-0.2, trunnion[1], trunnion[2]], [0.2, trunnion[1], trunnion[2]], 0.15, 0.15, 10),
    loft([
      slabRing(-0.16, 0.16, 2.02, 2.26, 0.66), slabRing(-0.12, 0.12, 2.05, 2.23, 0.94),
    ]),
    lathe([0, 2.14, 0.9], [0, 2.14, 2.75], [
      [0, 0.085], [0.42, 0.075], [0.46, 0.05], [1.52, 0.042], [1.54, 0.068], [1.64, 0.068, 0.7], [1.74, 0.068, 0.7], [1.85, 0.068], [1.8, 0.04],
    ], 8),
    rod([-0.13, 2.1, 0.7], [-0.13, 2.1, 1.3], 0.03, 0.03, 4),
  ];
  return {
    solids: [...anim("hull", hull), ...wheels.solids, ...anim("turret", turret), ...anim("gunBarrel", gunBarrel)],
    pivots: { ...wheels.pivots, turret: [0, ringY, -0.15], gunBarrel: trunnion },
  };
}

/** Upright rectangle at z, for lofting boxes that taper along Z. */
const slabRing = (x0, x1, y0, y1, z) => rectangle(x0, x1, y0, y1).map(([x, y]) => [x, y, z]);

function tank() {
  const inside = [0, 1.2, 0];
  const ringY = 1.5;
  const trunnion = [0, 1.86, 1.2];
  const rollers = [-2.62, -1.57, -0.52, 0.53, 1.58, 2.6];
  // Centre line of the track run; the links are swept round it.
  const run = [
    [-2.7, 0.045], [2.62, 0.045], [3.2, 0.34], [3.5, 0.68], [3.44, 0.93], [3.16, 1.03],
    [-3.1, 1.03], [-3.42, 0.95], [-3.53, 0.7], [-3.24, 0.32],
  ];
  const links = [inset(run, -0.045), inset(run, 0.035)];
  const track = loftLoop(run.map((_, i) => [
    [1.14, ...links[0][i].toReversed()], [1.7, ...links[0][i].toReversed()], [1.7, ...links[1][i].toReversed()], [1.14, ...links[1][i].toReversed()],
  ]));
  const skirt = (side) => [[side * 1.79, 0.72, -3.4], [side * 1.79, 0.72, 3.0], [side * 1.79, 1.4, 3.0], [side * 1.79, 1.4, -3.4]];
  const glacis = [[-1.5, 1.12, 3.68], [1.5, 1.12, 3.68], [1.5, 1.5, 1.95], [-1.5, 1.5, 1.95]];
  const hull = [
    ...pair(track),
    ...rollers.flatMap((z) => pair(lathe([1.34, 0.49, z], [1.76, 0.49, z], [[0, 0.4], [0.38, 0.4], [0.31, 0.25]], 9))),
    // Toothed drive sprocket at the rear, idler at the front
    ...pair(lathe([1.3, 0.72, -3.16], [1.76, 0.72, -3.16], [[0, 0.3, 0.84], [0.34, 0.3, 0.84], [0.38, 0.14]], 12)),
    ...pair(lathe([1.3, 0.7, 3.14], [1.74, 0.7, 3.14], [[0, 0.28], [0.36, 0.28], [0.32, 0.14]], 8)),
    // Lower hull between the tracks, upper hull with a sharply sloped glacis
    slabX([[3.66, 0.98], [3.1, 0.42], [-3.2, 0.42], [-3.7, 0.98], [-3.4, 1.2], [3.3, 1.12]], -1.12, 1.12),
    slabX([[3.8, 1.0], [3.72, 1.1], [1.95, 1.5], [-3.5, 1.5], [-3.8, 1.32], [-3.72, 0.98]], -1.62, 1.62, 0.03),
    // Side skirts with bolted reactive armour blocks
    ...pair(slabX([[3.6, 1.1], [3.36, 0.84], [2.7, 0.7], [-3.1, 0.7], [-3.6, 0.98], [-3.52, 1.42], [2.3, 1.42]], 1.6, 1.79, 0.02, 0)),
    ...bothSides((side) => range(5, (i) => panel(skirt(side), [0.17 + i * 0.164, 0.32 + i * 0.164, 0.12, 0.92], inside, 0.024, 0.02))).flat(),
    // Glacis blocks, driver's hatch and periscope, headlights
    ...[[0.05, 0.335], [0.35, 0.65], [0.665, 0.95]].map((u) => panel(glacis, [...u, 0.12, 0.62], inside, 0.05, 0.04)),
    lathe([0, 1.42, 1.75], [0, 1.55, 1.75], [[0, 0.3], [0.09, 0.3], [0.13, 0.25]], 8),
    ...bothSides((side) => lamp(side * 1.3, 1.24, 3.26, 0.085, 0.14, 8)),
    // Engine deck louvres and exhaust grille
    ...[-0.78, 0.78].flatMap((x) => louvres(3, x - 0.6, x + 0.6, [1.49, -2.6], [1.49, -3.4], 0.045)),
    ...range(3, (i) => box(-0.9, 0.9, 1.03 + i * 0.09, 1.075 + i * 0.09, -3.86, -3.7)),
  ];
  const cheek = (side) => [[side * 0.5, 1.75, 1.8], [side * 1.56, 1.75, 0.62], [side * 1.21, 2.16, 0.35], [side * 0.44, 2.16, 1.0]];
  const flank = (side) => [[side * 1.55, 1.76, 0.5], [side * 1.5, 1.76, -1.35], [side * 1.17, 2.16, -1.3], [side * 1.2, 2.16, 0.3]];
  const turret = [
    lathe([0, ringY - 0.03, -0.1], [0, 1.62, -0.1], [[0, 1.1], [0.12, 1.1]], 14),
    loft([
      footprint(1.55, [[0.5, 1.3], [1.24, 0.55], [1.24, -0.95], [0.98, -1.55]]),
      footprint(1.75, [[0.5, 1.8], [1.57, 0.62], [1.51, -1.36], [1.2, -2.5]]),
      footprint(2.16, [[0.44, 1.0], [1.21, 0.35], [1.17, -1.32], [0.98, -2.42]]),
    ]),
    // Reactive blocks on the cheeks and flanks
    ...bothSides((side) => [[0.03, 0.34], [0.36, 0.66], [0.68, 0.98]].map((u) => panel(cheek(side), [...u, 0.1, 0.84], inside, 0.06, 0.035))).flat(),
    ...bothSides((side) => [[0.04, 0.6]].map((u) => panel(flank(side), [...u, 0.12, 0.86], inside, 0.05, 0.035))).flat(),
    ...bothSides((side) => smokeLaunchers(side, [side * 1.34, 2.08, -1.42], 3, 30, 10)).flat(),
    // Bustle rack with stowage
    pipe([[0.95, 2.06, -2.3], [0.95, 2.06, -2.84], [-0.95, 2.06, -2.84], [-0.95, 2.06, -2.3]], 0.022, 4),
    ...[-0.92, 0.92].map((x) => rod([x, 1.78, -2.4], [x, 2.08, -2.84], 0.02, 0.02, 4)),
    bevelBox(-0.86, 0.1, 1.76, 2.04, -2.78, -2.4, 0.05),
    rod([0.05, 1.9, -2.6], [0.86, 1.9, -2.6], 0.14),
    // Commander's cupola with a pintle machine gun
    lathe([-0.5, 2.12, -0.45], [-0.5, 2.34, -0.45], [[0, 0.38], [0.13, 0.36], [0.22, 0.24]], 10),
    rod([-0.5, 2.2, -0.16], [-0.5, 2.42, -0.16], 0.035, 0.03, 4),
    slabX([[-0.4, 2.38], [-0.36, 2.47], [0.14, 2.48], [0.18, 2.39]], -0.55, -0.45),
    rod([-0.5, 2.435, 0.14], [-0.5, 2.435, 0.72], 0.024, 0.02, 5),
    // Loader's hatch, gunner's sight and panoramic sight
    lathe([0.52, 2.12, -0.62], [0.52, 2.23, -0.62], [[0, 0.32], [0.11, 0.28]], 10),
    bevelBox(0.34, 0.74, 2.1, 2.36, 0.0, 0.36, 0.035),
    lathe([0.98, 2.1, -0.3], [0.98, 2.46, -0.3], [[0, 0.1], [0.12, 0.15], [0.36, 0.13]], 8),
  ];
  const gunBarrel = [
    // Rotor drum and wedge mantlet, smoothbore with sleeve, fume extractor and reference collar
    rod([-0.4, ...trunnion.slice(1)], [0.4, ...trunnion.slice(1)], 0.24, 0.24, 10),
    loft([slabRing(-0.42, 0.42, 1.63, 2.1, 1.24), slabRing(-0.36, 0.36, 1.67, 2.06, 1.84), slabRing(-0.24, 0.24, 1.73, 1.99, 2.04)]),
    lathe([0, 1.86, 1.9], [0, 1.86, 6.0], [
      [0, 0.14], [1.62, 0.115], [1.74, 0.175], [2.34, 0.175], [2.46, 0.108], [3.82, 0.092], [3.84, 0.122], [4.1, 0.122], [4.0, 0.07],
    ], 10),
  ];
  return {
    solids: [...anim("hull", hull), ...anim("turret", turret), ...anim("gunBarrel", gunBarrel)],
    pivots: { turret: [0, ringY, -0.1], gunBarrel: trunnion },
  };
}

// ---------------------------------------------------------------------------
// Crew-served weapons
// ---------------------------------------------------------------------------

/** Heavy machine gun on a tripod with a splinter shield. */
function staticWeapon() {
  const hub = [0, 0.74, 0];
  const pintle = [0, 0.82, 0];
  const trunnion = [0, 1.1, 0];
  const leg = (foot) => {
    const middle = lerp(hub, foot, 0.55);
    return [
      rod(add(hub, scale(sub(foot, hub), 0.04)), middle, 0.05, 0.046, 8),
      lathe(lerp(hub, foot, 0.5), lerp(hub, foot, 0.6), [[0, 0.058], [length(sub(foot, hub)) * 0.1, 0.058]], 8),
      rod(middle, add(foot, [0, 0.04, 0]), 0.036, 0.03, 8),
      lathe(foot, add(foot, [0, 0.07, 0]), [[0, 0.095], [0.02, 0.095], [0.05, 0.05], [0.07, 0.036]], 10),
    ];
  };
  // Each shield half is swept back from the centre line and leans rearward.
  const shieldFace = (side) => [[side * 0.09, 0.84, 0.42], [side * 0.46, 0.84, 0.25], [side * 0.46, 1.54, 0.11], [side * 0.09, 1.54, 0.28]];
  const shieldHalf = (side) => {
    const { to } = quadPlane(shieldFace(side), [0, 1.2, 0]);
    // Outline in the plate's own axes, mirrored so that u always runs outward
    const hand = Math.sign(sub(to(1, 0, 0), to(0, 0, 0))[0] * side);
    const tall = Math.sign(sub(to(0, 1, 0), to(0, 0, 0))[1]);
    const outline = [[-0.2, -0.36], [0.1, -0.33], [0.26, -0.16], [0.24, 0.2], [0.1, 0.35], [-0.2, 0.355]];
    return [
      slab(outline.map(([u, v]) => [u * hand, v * tall]), -0.012, 0.022, to, 0.01, 0),
      ...[[0.15, 0.14], [0.15, -0.12], [-0.12, 0.29], [-0.12, -0.3]].map(([u, v]) => {
        const at = (depth) => to(u * hand, v * tall, depth);
        return rod(at(0.01), at(0.034), 0.018, 0.013);
      }),
    ];
  };
  const base = [
    ...leg([0, 0, 0.78]), ...leg([0.6, 0, -0.6]), ...leg([-0.6, 0, -0.6]),
    lathe([0, 0.62, 0], [0, 0.82, 0], [[0, 0.06], [0.04, 0.11], [0.1, 0.13], [0.16, 0.13], [0.2, 0.09]], 12),
    // Traverse arc across the rear legs
    pipe([[0.32, 0.42, -0.3], [0.16, 0.42, -0.38], [-0.16, 0.42, -0.38], [-0.32, 0.42, -0.3]], 0.018),
  ];
  const turret = [
    lathe([0, 0.8, 0], [0, 1.0, 0], [[0, 0.075], [0.03, 0.075], [0.05, 0.05], [0.2, 0.05]], 10),
    slabY(cutCorners(-0.13, 0.13, -0.22, 0.24, 0.04), 0.96, 1.02, 0.015),
    ...pair(slabX([[-0.16, 0.98], [-0.05, 1.15], [0.05, 1.15], [0.18, 0.98]], 0.094, 0.122, 0.006)),
    ...pair(lathe([0.09, 1.1, 0], [0.15, 1.1, 0], [[0, 0.03], [0.035, 0.045], [0.06, 0.035]], 8)),
    ...bothSides(shieldHalf).flat(),
    // Bridge plate over the gun joins the halves
    slabX([[0.285, 1.36], [0.32, 1.36], [0.275, 1.53], [0.24, 1.53]], -0.13, 0.13, 0.008),
    ...pairs([rod([0.108, 1.0, 0.16], [0.2, 1.0, 0.345], 0.018), rod([0.108, 1.1, 0.02], [0.24, 1.3, 0.24], 0.016)]),
  ];
  const gunBarrel = [
    // Receiver with feed cover, charging handle and trunnion block
    slabX([[-0.5, 1.09], [-0.52, 1.24], [0.34, 1.245], [0.36, 1.2], [0.36, 1.1], [0.3, 1.075], [-0.44, 1.075]], -0.07, 0.07, 0.01),
    box(-0.092, 0.092, 1.078, 1.128, -0.035, 0.035),
    slabX([[-0.3, 1.235], [-0.27, 1.3], [0.12, 1.3], [0.19, 1.235]], -0.058, 0.058, 0.014),
    rod([-0.06, 1.2, -0.3], [-0.12, 1.2, -0.3], 0.013),
    rod([-0.12, 1.17, -0.3], [-0.12, 1.23, -0.3], 0.018),
    // Ammunition box on the left, its lid, and the belt over the feed tray
    bevelBox(0.15, 0.31, 0.98, 1.17, -0.2, 0.1, 0.012),
    box(0.145, 0.315, 1.155, 1.18, -0.206, 0.106),
    strap([[0.2, 1.165, -0.05], [0.18, 1.235, -0.05], [0.12, 1.262, -0.05], [0.04, 1.25, -0.05]], 0.09, 0.02, [0, 0, 1]),
    box(0.06, 0.17, 1.09, 1.12, -0.17, -0.06),
    // Spade grips with their back plate and trigger
    box(-0.06, 0.06, 1.1, 1.23, -0.56, -0.5),
    ...bothSides((side) => pipe([[side * 0.03, 1.225, -0.54], [side * 0.1, 1.225, -0.6], [side * 0.1, 1.225, -0.64]], 0.014)),
    ...bothSides((side) => pipe([[side * 0.03, 1.11, -0.54], [side * 0.1, 1.11, -0.6], [side * 0.1, 1.11, -0.64]], 0.014)),
    ...bothSides((side) => lathe([side * 0.1, 1.09, -0.64], [side * 0.1, 1.25, -0.64], [[0, 0.02], [0.02, 0.026], [0.14, 0.026], [0.16, 0.02]], 8)),
    // Ring sight and rear leaf sight
    ...bothSides((side) => rod([side * 0.03, 1.29, -0.22], [side * 0.03, 1.38, -0.22], 0.008, 0.008, 4)),
    rod([-0.04, 1.375, -0.22], [0.04, 1.375, -0.22], 0.008, 0.008, 4),
    // Perforated jacket, barrel with carry handle, slotted flash hider
    lathe([0, 1.17, 0.34], [0, 1.17, 1.5], [
      [0, 0.062], ...range(4, (i) => [[0.05 + i * 0.09, 0.06], [0.06 + i * 0.09, 0.05], [0.1 + i * 0.09, 0.05], [0.11 + i * 0.09, 0.06]]).flat(),
      [0.43, 0.056], [0.44, 0.034], [0.97, 0.03], [0.99, 0.044], [1.02, 0.044], [1.03, 0.05, 0.72], [1.12, 0.055, 0.72], [1.13, 0.054], [1.16, 0.056], [1.1, 0.03],
    ], 10),
    pipe([[0.0, 1.2, 0.84], [0.05, 1.26, 0.84], [0.05, 1.27, 1.0], [0.0, 1.2, 1.0]], 0.012),
    box(-0.008, 0.008, 1.19, 1.28, 1.24, 1.27),
  ];
  return {
    solids: [...anim("base", base), ...anim("turret", turret), ...anim("gunBarrel", gunBarrel)],
    pivots: { turret: pintle, gunBarrel: trunnion },
  };
}

function staticMortar() {
  const elevation = radians(55);
  const direction = [0, Math.sin(elevation), Math.cos(elevation)];
  const breech = [0, 0.13, -0.42];
  const along = (d, lift = 0) => add(add(breech, scale(direction, d)), [0, lift * Math.cos(elevation), -lift * Math.sin(elevation)]);
  const yoke = along(0.8, -0.12);
  const foot = (side) => [side * 0.4, 0, 0.62];
  const spoke = (angle, r, y, w) => [Math.cos(angle) * r - Math.sin(angle) * w, y, -0.42 + Math.sin(angle) * r + Math.cos(angle) * w];
  const base = [
    // Round baseplate with a rolled rim, eight stiffening ribs, socket cup and carry handles
    lathe([0, 0, -0.42], [0, 0.11, -0.42], [[0, 0.44], [0.015, 0.46], [0.05, 0.46], [0.065, 0.43], [0.05, 0.41], [0.075, 0.2]], 20),
    ...range(8, (i) => {
      const angle = ((i + 0.5) / 8) * Math.PI * 2;
      return loft([
        [[0.1, 0.04, -0.018], [0.4, 0.04, -0.018], [0.4, 0.04, 0.018], [0.1, 0.04, 0.018]],
        [[0.1, 0.13, -0.012], [0.38, 0.075, -0.012], [0.38, 0.075, 0.012], [0.1, 0.13, 0.012]],
      ].map((ring) => ring.map(([r, y, w]) => spoke(angle, r, y, w))));
    }),
    lathe([0, 0.04, -0.42], [0, 0.145, -0.42], [[0, 0.16], [0.06, 0.15], [0.105, 0.115], [0.095, 0.095], [0.05, 0.08]], 12),
    ...pair(pipe([[0.4, 0.04, -0.52], [0.44, 0.1, -0.5], [0.44, 0.1, -0.34], [0.4, 0.04, -0.32]], 0.014)),
    // Bipod: yoke, splayed telescopic legs, spiked feet, spreader and elevating screw
    rod(add(yoke, [-0.13, 0, 0]), add(yoke, [0.13, 0, 0]), 0.036, 0.036, 8),
    ...bothSides((side) => {
      const [top, bottom] = [add(yoke, [side * 0.1, 0, 0]), add(foot(side), [0, 0.035, 0])];
      return [
        rod(top, lerp(top, bottom, 0.62), 0.034, 0.034, 8), rod(lerp(top, bottom, 0.58), bottom, 0.024, 0.022, 8),
        lathe(foot(side), add(foot(side), [0, 0.06, 0]), [[0, 0.075], [0.018, 0.075], [0.06, 0.03]], 10),
      ];
    }).flat(),
    rod([-0.29, 0.26, 0.49], [0.29, 0.26, 0.49], 0.02),
    lathe([0, 0.22, 0.5], add(yoke, [0, 0.02, 0]), [[0, 0.034], [0.05, 0.034], [0.06, 0.02], [0.26, 0.02], [0.27, 0.038], [length(sub(add(yoke, [0, 0.02, 0]), [0, 0.22, 0.5])), 0.038]], 8),
    pipe([[0, 0.32, 0.479], [0.09, 0.32, 0.479], [0.09, 0.21, 0.479]], 0.012),
  ];
  const gunBarrel = [
    // Ball breech, tube with cooling fins, muzzle bell and open bore
    lathe(breech, along(1), [
      [-0.062, 0.03], [-0.04, 0.055], [0, 0.062], [0.03, 0.055], [0.04, 0.09], [0.15, 0.09], [0.18, 0.074],
      ...range(5, (i) => [[0.24 + i * 0.05, 0.073], [0.245 + i * 0.05, 0.086], [0.265 + i * 0.05, 0.086], [0.27 + i * 0.05, 0.073]]).flat(),
      [1.06, 0.068], [1.08, 0.086], [1.18, 0.09], [1.176, 0.058], [0.98, 0.05],
    ], 12),
    // Clamp collar with hinge lugs, recoil buffer pair and the sight on its bracket
    lathe(along(0.72), along(0.88), [[0, 0.092], [0.02, 0.102], [0.14, 0.102], [0.16, 0.092]], 12),
    ...pair(rod(add(along(0.58, -0.09), [0.055, 0, 0]), add(along(0.92, -0.09), [0.055, 0, 0]), 0.028, 0.028, 8)),
    ...[0.6, 0.9].map((d) => rod(add(along(d, -0.05), [-0.09, 0, 0]), add(along(d, -0.05), [0.09, 0, 0]), 0.03)),
    rod(along(0.8, 0.02), add(along(0.8, 0.02), [0.2, 0, 0]), 0.018),
    bevelBox(0.15, 0.225, 0.76, 0.9, -0.02, 0.07, 0.012),
    rod([0.188, 0.86, 0.02], [0.188, 0.955, -0.01], 0.022, 0.026, 8),
    lathe([0.188, 0.945, -0.05], [0.188, 0.945, 0.06], [[0, 0.03], [0.1, 0.034], [0.09, 0.022]], 8),
  ];
  return { solids: [...anim("base", base), ...anim("gunBarrel", gunBarrel)], pivots: { gunBarrel: breech } };
}

// ---------------------------------------------------------------------------
// Aircraft, boat and parachute
// ---------------------------------------------------------------------------

/** Utility helicopter: twin turbines over a wide cabin, skids and a four-blade tail rotor. */
function heli() {
  const mast = [0, 3.24, 1.6];
  const tail = [-0.24, 2.72, -5.42];
  // [z, bottom, top, half-width, height of the widest point]
  const skin = [
    [5.9, 0.9, 1.28, 0.3, 1.08], [5.72, 0.74, 1.44, 0.56, 1.08], [5.25, 0.62, 1.63, 0.81, 1.08], [4.65, 0.56, 1.8, 0.98, 1.1],
    [3.7, 0.52, 2.42, 1.08, 1.2], [2.7, 0.52, 2.5, 1.1, 1.3], [0.4, 0.54, 2.5, 1.1, 1.3], [-0.8, 0.86, 2.46, 0.84, 1.6],
    [-1.9, 1.5, 2.38, 0.42, 1.95], [-3.6, 1.72, 2.3, 0.28, 2.02], [-5.2, 1.88, 2.26, 0.18, 2.07],
  ].map(([z, bottom, top, half, middle]) => hoop(z, bottom, top, half, { middle }));
  const glass = { lift: 0.022, sink: 0.02, bevel: 0.03 };
  // Mirrors a patch span across the centre line: the crown sits at v = 3.5.
  const bothSpans = (u, [v0, v1], options) => [patch(skin, u, [v0, v1], options), patch(skin, u, [7 - v1, 7 - v0], options)];
  const blade = (quarter) => {
    const angle = Math.PI / 4 + (quarter * Math.PI) / 2;
    const [c, s] = [Math.cos(angle), Math.sin(angle)];
    // Chordwise section: rounded leading edge, sharp trailing edge, slight droop toward the tip
    const ring = (r, lead, trail, y, thick) => [[lead, 0], [lead - 0.05, thick / 2], [trail, 0.004], [trail, -0.004], [lead - 0.05, -thick / 2]].map(
      ([w, h]) => [c * r - s * w, mast[1] + y + h, mast[2] + s * r + c * w]);
    const grip = (r, half, h) => [[-half, -h], [half, -h], [half, h], [-half, h]].map(
      ([w, y]) => [c * r - s * w, mast[1] + y, mast[2] + s * r + c * w]);
    return [
      loft([grip(0.1, 0.09, 0.05), grip(0.62, 0.075, 0.045), grip(0.86, 0.12, 0.03)]),
      // sqrt keeps the outer corners, not the blade centre line, on the 5.5 m radius.
      loft([ring(0.72, 0.16, -0.18, 0, 0.06), ring(2.6, 0.17, -0.21, -0.012, 0.055), ring(5.0, 0.17, -0.21, -0.03, 0.045), ring(Math.sqrt(5.5 ** 2 - 0.25 ** 2), 0.02, -0.25, -0.036, 0.03)]),
    ];
  };
  const tailBlade = (quarter) => {
    const angle = radians(20) + (quarter * Math.PI) / 2;
    const [c, s] = [Math.cos(angle), Math.sin(angle)];
    const ring = (r, half, thick) => [[-half, 0], [0, thick], [half, 0], [0, -thick]].map(
      ([w, h]) => add(tail, [h + w * 0.18, c * r - s * w, s * r + c * w]));
    return loft([ring(0.05, 0.045, 0.02), ring(0.2, 0.075, 0.018), ring(0.6, 0.07, 0.01)]);
  };
  const hull = [
    loft(skin),
    // Raked windscreens, chin glazing, cockpit doors, cabin doors with windows
    ...bothSpans([3.06, 3.94], [1.55, 3.38], glass),
    ...bothSpans([1.25, 2.6], [1.2, 3.2], glass),
    ...bothSpans([3.15, 3.95], [-0.2, 1.3], glass),
    ...bothSpans([4.12, 4.78], [-2.2, 1.5], { lift: 0.02, bevel: 0.03 }),
    ...bothSpans([4.2, 4.7], [-0.05, 1.25], { lift: 0.045, bevel: 0.025 }),
    ...bothSpans([5.06, 5.7], [-2.2, 1.5], { lift: 0.03, bevel: 0.03 }),
    ...[[5.12, 5.36], [5.41, 5.65]].flatMap((u) => bothSpans(u, [-0.05, 1.2], { lift: 0.052, bevel: 0.025 })),
    // Gearbox fairing with a sloping front, twin turbine nacelles with open intakes and exhausts
    loft([
      hoop(3.15, 2.34, 2.5, 0.26, { sides: 10 }), hoop(2.5, 2.3, 2.84, 0.4, { sides: 10 }), hoop(0.5, 2.3, 2.92, 0.42, { sides: 10 }), hoop(-1.3, 2.2, 2.46, 0.2, { sides: 10 }),
    ]),
    ...pair(lathe([0.56, 2.62, 2.45], [0.66, 2.66, -0.95], [
      [0.14, 0.12], [0, 0.2], [0.5, 0.29], [2.0, 0.29], [2.7, 0.23], [3.38, 0.21], [3.2, 0.16],
    ], 10)),
    ...pair(rod([0.58, 2.62, 2.18], [0.57, 2.62, 2.42], 0.085, 0.03)),
    lathe([0, 2.8, mast[2]], [0, 3.14, mast[2]], [[0, 0.22], [0.1, 0.16], [0.34, 0.1]], 8),
    // Skids with upturned toes, bowed cross tubes and boarding steps
    ...pair(pipe([[1.12, 0.055, -0.7], [1.12, 0.055, 3.9], [1.12, 0.12, 4.22], [1.12, 0.26, 4.45], [1.12, 0.44, 4.58]], 0.055, 6)),
    ...[0.4, 3.1].map((z) => pipe([[1.12, 0.06, z], [1.0, 0.4, z], [0.62, 0.66, z], [-0.62, 0.66, z], [-1.0, 0.4, z], [-1.12, 0.06, z]], 0.05, 5)),
    ...pair(box(0.98, 1.2, 0.3, 0.33, 0.34, 3.16)),
    // Swept tail pylon carrying the rotor gearbox, tail bumper and stabilator with end plates
    loft([[1.86, -4.5, -5.5, 0.12], [2.3, -4.75, -5.62, 0.13], [3.2, -5.3, -5.88, 0.07], [3.3, -5.42, -5.9, 0.03]].map(([y, lead, trail, half]) => [
      [0, y, lead], [half, y, lerp([lead, 0, 0], [trail, 0, 0], 0.35)[0]], [half * 0.4, y, trail], [-half * 0.4, y, trail], [-half, y, lerp([lead, 0, 0], [trail, 0, 0], 0.35)[0]],
    ])),
    lathe([-0.22, tail[1], tail[2]], [0.13, tail[1], tail[2]], [[0, 0.05], [0.1, 0.09], [0.35, 0.06]], 8),
    pipe([[0, 1.9, -4.95], [0, 1.5, -5.4], [0, 1.44, -5.62]], 0.03, 4),
    ...pair(loft([
      [[0.0, 2.02, -5.1], [0.0, 2.05, -4.7], [0.0, 2.1, -4.45], [0.0, 2.12, -4.7]],
      [[1.38, 2.05, -5.1], [1.38, 2.05, -4.85], [1.38, 2.08, -4.62], [1.38, 2.1, -4.85]],
    ])),
    ...pair(slabX([[-4.55, 2.1], [-4.75, 2.34], [-5.15, 2.34], [-5.1, 1.86], [-4.8, 1.86]], 1.36, 1.4, 0.008)),
    // Sensor ball, wire cutter, rescue hoist and blade antennas
    lathe([0, 0.76, 5.15], [0, 0.42, 5.15], [[0, 0.15], [0.14, 0.17], [0.27, 0.12], [0.34, 0]], 8),
    slabX([[3.62, 2.36], [3.84, 2.56], [3.8, 2.58], [3.3, 2.46]], -0.015, 0.015),
    lathe([-0.7, 2.36, 2.05], [-1.2, 2.36, 2.05], [[0, 0.05], [0.3, 0.05], [0.31, 0.1], [0.5, 0.1]], 6),
    slabX([[-2.4, 2.3], [-2.55, 2.56], [-2.68, 2.56], [-2.72, 2.28]], -0.014, 0.014),
  ];
  const mainRotor = [
    lathe([0, 3.08, mast[2]], [0, 3.4, mast[2]], [[0, 0.16], [0.05, 0.16], [0.07, 0.1], [0.12, 0.2], [0.21, 0.2], [0.32, 0.09]], 8),
    ...range(4, blade).flat(),
    // Pitch links between the swashplate and the blade grips
    ...range(4, (i) => {
      const angle = Math.PI / 4 + (i * Math.PI) / 2 + 0.35;
      const at = (r, y) => [Math.cos(angle) * r, y, mast[2] + Math.sin(angle) * r];
      return rod(at(0.13, 3.12), at(0.26, 3.22), 0.014, 0.014, 4);
    }),
  ];
  const tailRotor = [
    lathe(add(tail, [-0.09, 0, 0]), add(tail, [0.08, 0, 0]), [[0, 0.04], [0.05, 0.075], [0.11, 0.075], [0.17, 0.05]], 8),
    ...range(4, tailBlade),
  ];
  return {
    solids: [...anim("hull", hull), ...anim("mainRotor", mainRotor), ...anim("tailRotor", tailRotor)],
    pivots: { mainRotor: mast, tailRotor: tail },
  };
}

/** Single-engine twin-tail multirole fighter. */
function plane() {
  // Hexagonal aerofoil between stations; `up` is the thickness direction.
  const aerofoil = (stations, up) => stations.map(({ at, lead, trail, thick }) => {
    const spot = (t, side) => add([...at, lead + (trail - lead) * t], scale(up, side * thick * 0.5));
    return [spot(0, 0), spot(0.18, 1), spot(0.6, 0.9), spot(1, 0), spot(0.6, -0.9), spot(0.18, -1)];
  });
  const gearWheel = (x, z, r, w) => lathe([x - w / 2, r, z], [x + w / 2, r, z], [[0, r * 0.8], [w * 0.25, r], [w * 0.75, r], [w, r * 0.8]], 10);
  const engine = 1.47;
  const exit = -6.95;
  const skin = [
    [6.5, 1.3, 1.54, 0.13], [5.7, 1.12, 1.72, 0.32], [4.6, 0.94, 1.94, 0.54], [3.2, 0.84, 2.06, 0.7], [1.2, 0.78, 2.12, 0.86],
    [-1.6, 0.76, 2.12, 0.96], [-4.2, 0.84, 2.06, 0.86], [-5.95, 0.94, 2.0, 0.56],
  ].map(([z, bottom, top, half]) => hoop(z, bottom, top, half, { sides: 14, power: 0.8 }));
  const canopy = [
    [4.75, 1.8, 0.1], [4.35, 2.14, 0.27], [3.75, 2.46, 0.38], [3.0, 2.64, 0.42], [2.1, 2.58, 0.38], [1.2, 2.36, 0.28], [0.3, 2.14, 0.16],
  ].map(([z, top, half]) => hoop(z, 1.7, top, half, { sides: 12, power: 0.9, middle: 1.84 }));
  const missile = ([x, y, z], reach, radius, sides = 6) => [
    lathe([x, y, z], [x, y, z + reach], [[0, radius * 0.7], [0.05, radius], [reach * 0.86, radius], [reach * 0.95, radius * 0.6], [reach, 0]], sides, Math.PI / sides),
    // Cruciform tail fins as two crossed plates
    ...[45, 135].map((degrees, i) => {
      const [c, s] = [Math.cos(radians(degrees)), Math.sin(radians(degrees))];
      const root = 0.03 + i * 0.006;
      const span = radius * 2.4;
      const plate = (r, z0, z1) => [[-0.008, z0], [0.008, z0], [0.008, z1], [-0.008, z1]].map(([w, dz]) => [x + c * r - s * w, y + s * r + c * w, z + dz]);
      return loft([plate(-span, root, root + 0.13), plate(0, root, root + 0.31), plate(span, root, root + 0.13)]);
    }),
  ];
  const wing = aerofoil([
    { at: [0.7, 1.56], lead: 2.0, trail: -3.4, thick: 0.3 },
    { at: [3.1, 1.5], lead: -0.1, trail: -3.35, thick: 0.18 },
    { at: [5.66, 1.42], lead: -2.0, trail: -3.3, thick: 0.09 },
  ], [0, 1, 0]);
  const flat = { lift: 0.014, sink: 0.012, bevel: 0.012 };
  const intake = [
    // Raked lip that folds back into the duct, then blends into the flank
    [[0.62, 1.0, 2.0], [1.12, 1.06, 2.0], [1.12, 1.7, 2.3], [0.62, 1.86, 2.4]],
    [[0.56, 0.92, 2.55], [1.2, 0.98, 2.4], [1.2, 1.76, 2.7], [0.56, 1.94, 2.85]],
    [[0.5, 0.86, 2.4], [1.26, 0.94, 2.24], [1.26, 1.82, 2.52], [0.5, 1.98, 2.7]],
    [[0.5, 0.82, 0.4], [1.24, 0.92, 0.4], [1.22, 1.82, 0.4], [0.5, 2.02, 0.4]],
    [[0.5, 0.86, -2.8], [1.08, 0.98, -2.8], [1.06, 1.76, -2.8], [0.5, 1.94, -2.8]],
    [[0.4, 1.05, -5.2], [0.6, 1.15, -5.2], [0.6, 1.66, -5.2], [0.4, 1.76, -5.2]],
  ];
  const hull = [
    loft([...skin.toReversed(), [[0, 1.42, 6.95]]]),
    rod([0, 1.42, 6.85], [0, 1.42, 7.1], 0.022, 0.01),
    // Bubble canopy with bow and rear frames, dorsal spine
    loft(canopy),
    patch(canopy, [1.55, 1.75], [-0.4, 5.4], { lift: 0.025, bevel: 0.01 }),
    patch(canopy, [4.05, 4.22], [-0.4, 5.4], { lift: 0.025, bevel: 0.01 }),
    loft([hoop(1.0, 1.9, 2.3, 0.2, { sides: 10 }), hoop(-1.2, 1.9, 2.3, 0.26, { sides: 10 }), hoop(-3.8, 1.9, 2.14, 0.16, { sides: 10 })]),
    ...pair(loft(intake)),
    // Leading-edge extensions blend the wing root forward to the intakes
    ...pair(loft([
      [[0.5, 1.6, 3.7], [0.5, 1.66, 3.68], [0.5, 1.72, 3.6], [0.5, 1.66, 3.62]],
      [[1.2, 1.54, 2.5], [1.32, 1.6, 2.2], [1.2, 1.68, 1.9], [0.5, 1.7, 1.9]],
      [[1.3, 1.5, 1.6], [1.5, 1.56, 1.3], [1.3, 1.64, 1.0], [0.5, 1.7, 1.0]],
    ])),
    // Swept wings with flaps, ailerons, wingtip rails and missiles
    ...pair(loft(wing)),
    ...pair(patch(wing, [0.18, 0.96], [2.12, 2.9], flat)),
    ...pair(patch(wing, [1.06, 1.88], [2.15, 2.88], flat)),
    ...pair(slabX([[-1.7, 1.37], [-1.85, 1.46], [-3.4, 1.46], [-3.45, 1.37]], 5.6, 5.7, 0.012)),
    ...pairs(missile([5.77, 1.42, -3.55], 2.7, 0.07)),
    // Pylons with drop tanks inboard and missiles outboard
    ...pairs([
      slabX([[0.2, 1.52], [-0.1, 1.16], [-1.7, 1.16], [-2.0, 1.5]], 2.15, 2.24, 0.015),
      lathe([2.2, 0.98, -2.7], [2.2, 0.98, 1.3], [[0, 0], [0.5, 0.14], [1.2, 0.23], [2.8, 0.23], [3.5, 0.13], [4.0, 0]], 8),
      slabX([[-0.9, 1.46], [-1.1, 1.2], [-2.3, 1.2], [-2.5, 1.45]], 3.86, 3.94, 0.012),
      ...missile([3.9, 1.17, -2.9], 2.6, 0.08),
    ]),
    // All-moving tailplanes and canted twin fins with rudders
    ...pair(loft(aerofoil([
      { at: [0.62, 1.46], lead: -4.4, trail: -6.5, thick: 0.16 }, { at: [2.75, 1.4], lead: -6.1, trail: -7.1, thick: 0.06 },
    ], [0, 1, 0]))),
    ...pairs((() => {
      const cant = normalize([1, -0.36, 0]);
      const fin = aerofoil([
        { at: [0.66, 1.84], lead: -3.3, trail: -5.75, thick: 0.18 }, { at: [1.36, 3.8], lead: -5.3, trail: -6.5, thick: 0.06 },
      ], cant);
      return [loft(fin), patch(fin, [0.12, 0.72], [2.2, 2.88], flat), patch(fin, [0.12, 0.72], [3.12, 3.8], flat)];
    })()),
    // Petalled nozzle with an open throat; the flame node sits inside it
    lathe([0, engine, -5.8], [0, engine, exit], [
      [0, 0.52], [0.2, 0.56], [0.3, 0.55, 0.95], [1.15, 0.41, 0.95], [1.13, 0.35, 0.95], [0.5, 0.42], [0.42, 0.3],
    ], 16),
    // Tricycle gear with struts and doors
    gearWheel(0, 4.1, 0.24, 0.16),
    rod([0, 0.24, 4.1], [0, 1.0, 4.18], 0.05, 0.06, 8),
    ...pair(loft([[[0.14, 0.56, 3.7], [0.165, 0.56, 3.7], [0.165, 0.56, 4.5], [0.14, 0.56, 4.5]], [[0.14, 0.98, 3.7], [0.165, 0.98, 3.7], [0.165, 0.98, 4.5], [0.14, 0.98, 4.5]]])),
    ...pairs([
      gearWheel(0.98, -1.0, 0.32, 0.22),
      rod([0.94, 0.32, -1.0], [0.74, 1.05, -0.95], 0.06, 0.07, 8),
      rod([0.9, 0.5, -0.98], [0.7, 1.0, -0.4], 0.03),
      box(1.13, 1.155, 0.52, 1.08, -1.4, -0.6),
      rod([0.8, 0.86, -1.0], [1.14, 0.8, -1.0], 0.025, 0.025, 4),
    ]),
    // Ventral strakes and the chin sensor fairing
    ...pair(slabX([[-3.6, 0.95], [-4.0, 0.62], [-4.8, 0.62], [-5.0, 0.98]], 0.48, 0.51)),
    lathe([0, 1.0, 4.9], [0, 0.78, 4.9], [[0, 0.2], [0.12, 0.17], [0.22, 0.08]], 8),
  ];
  // Flame cone rooted in the throat, tapering to the nozzle exit where the pivot sits
  const afterburner = [
    lathe([0, engine, -6.18], [0, engine, exit], [[0, 0.26], [0.1, 0.28], [0.34, 0.2], [0.56, 0.1], [0.75, 0]], 12),
  ];
  return {
    solids: [...anim("hull", hull), ...anim("afterburner", afterburner)],
    pivots: { afterburner: [0, engine, exit] },
  };
}

/** Rigid-hull inflatable patrol boat with a centre console and a stern outboard. */
function ship() {
  const propeller = [0, 0.3, -4.82];
  const collarHalf = [[1.29, 0.98, -4.55], [1.31, 0.98, -3.0], [1.31, 0.98, -1.2], [1.29, 1.02, 0.8], [1.18, 1.08, 2.2], [0.92, 1.18, 3.3], [0.54, 1.28, 4.1], [0.2, 1.34, 4.52]];
  const collarPath = [...collarHalf, ...collarHalf.toReversed().map(([x, y, z]) => [-x, y, z])];
  const section = (z, deck, deckY, chine, chineY, keelY) => {
    const strake = [lerp([chine, chineY, z], [0, keelY, z], 0.45), lerp([chine, chineY, z], [0, keelY, z], 0.5)];
    const half = [[deck, deckY, z], [chine + 0.05, chineY + 0.05, z], [chine, chineY, z], add(strake[0], [0, -0.035, 0]), strake[1]];
    return [...half, [0, keelY, z], ...half.toReversed().map(([x, y]) => [-x, y, z])];
  };
  const rim = (at, along) => {
    const axis = normalize(along);
    return lathe(add(at, scale(axis, -0.035)), add(at, scale(axis, 0.035)), [[0, 0.31], [0.07, 0.31]], 10, Math.PI / 10);
  };
  const windscreen = [[-0.44, 1.78, 0.68], [0.44, 1.78, 0.68], [0.38, 2.12, 0.46], [-0.38, 2.12, 0.46]];
  const seat = (x, z) => [
    slabX([[z + 0.3, 0.88], [z + 0.3, 1.32], [z - 0.24, 1.32], [z - 0.3, 0.88]], x - 0.16, x + 0.16),
    slabX([[z + 0.34, 1.29], [z + 0.34, 1.4], [z - 0.18, 1.42], [z - 0.3, 1.78], [z - 0.4, 1.78], [z - 0.32, 1.29]], x - 0.2, x + 0.2, 0.035),
  ];
  const hull = [
    // Deep-V hull with chine strakes, flared toward a sharp bow
    loft([
      section(-4.45, 1.16, 0.96, 1.1, 0.46, 0.04), section(-1.5, 1.18, 0.96, 1.12, 0.46, 0), section(0.8, 1.16, 1.0, 1.0, 0.52, 0),
      section(2.4, 1.02, 1.08, 0.74, 0.66, 0.1), section(3.5, 0.7, 1.2, 0.42, 0.86, 0.34), section(4.2, 0.34, 1.3, 0.16, 1.06, 0.72), [[0, 1.36, 4.7]],
    ]),
    // Inflatable collar with chamber seams and a rubbing strake
    pipe(collarPath, 0.29, 10),
    ...pairs([rim([1.31, 0.98, -3.0], [0, 0, 1]), rim([1.31, 0.98, -1.2], [0, 0, 1]), rim([1.29, 1.02, 0.8], [-0.03, 0.02, 1])]),
    ...pair(pipe([[1.58, 0.98, -4.4], [1.6, 0.98, -1.2], [1.58, 1.02, 0.8], [1.46, 1.08, 2.28], [1.15, 1.18, 3.5], [0.72, 1.28, 4.36]], 0.03, 4)),
    // Centre console, framed windscreen, instrument hood, wheel and throttles
    slabX([[0.95, 0.9], [0.86, 1.6], [0.6, 1.76], [0.42, 1.78], [0.1, 1.56], [0.04, 0.9]], -0.5, 0.5, 0.05),
    loft([slabRing(-0.44, 0.44, 1.7, 1.72, 0.72), slabRing(-0.44, 0.44, 1.7, 1.78, 0.68), slabRing(-0.38, 0.38, 2.06, 2.12, 0.45), slabRing(-0.38, 0.38, 2.06, 2.1, 0.43)]),
    frame(windscreen, [0.0, 1.0, 0.02, 1.0], [0, 1.4, -0.5], 0.05, 0.03),
    loftLoop(range(8, (i) => {
      const angle = (i / 8) * Math.PI * 2;
      const at = (r, d) => [-0.05 + Math.cos(angle) * r, 1.58 + Math.sin(angle) * r * 0.86 - d * 0.5, 0.06 + Math.sin(angle) * r * 0.5 + d * 0.86 - 0.04];
      return [at(0.17, -0.012), at(0.17, 0.012), at(0.14, 0.012), at(0.14, -0.012)];
    })),
    ...[0, 90].map((degrees) => {
      const [c, s] = [Math.cos(radians(degrees)) * 0.155, Math.sin(radians(degrees)) * 0.155];
      const at = (t) => [-0.05 + c * t, 1.58 + s * t * 0.86, 0.02 + s * t * 0.5];
      return rod(at(-1), at(1), 0.012, 0.012, 4);
    }),
    rod([-0.05, 1.58, 0.0], [-0.05, 1.52, 0.18], 0.03),
    rod([0.3, 1.6, 0.2], [0.32, 1.82, 0.14], 0.018),
    // Jockey seats, stern bench locker and fuel cans
    ...[-0.36, 0.36].flatMap((x) => [seat(x, -0.62), seat(x, -1.72)]).flat(),
    slabX([[-3.5, 0.9], [-3.5, 1.3], [-4.0, 1.36], [-4.1, 0.9]], -0.72, 0.72, 0.04),
    ...pair(frustum([0.78, 1.0, 0.9, -3.3, -2.9], [0.8, 0.98, 1.3, -3.27, -2.93])),
    // Raked radar arch with dome, light mast and whip antennas
    ...[-2.75, -3.25].map((z) => pipe([[0.98, 0.92, z], [0.96, 1.9, z - 0.16], [0.84, 2.2, z - 0.22], [0.6, 2.3, z - 0.24], [-0.6, 2.3, z - 0.24], [-0.84, 2.2, z - 0.22], [-0.96, 1.9, z - 0.16], [-0.98, 0.92, z]], 0.042, 5)),
    slabY(cutCorners(-0.56, 0.56, -3.54, -2.92, 0.08), 2.31, 2.37, 0.015),
    lathe([0, 2.35, -3.2], [0, 2.62, -3.2], [[0, 0.2], [0.05, 0.27], [0.16, 0.27], [0.27, 0.1]], 10),
    rod([0, 2.58, -3.2], [0, 2.8, -3.2], 0.025, 0.018),
    ...pair(rod([0.46, 2.34, -3.4], [0.5, 2.76, -3.52], 0.014, 0.008, 4)),
    ...pair(rod([0.4, 2.42, -3.02], [0.4, 2.42, -2.88], 0.06, 0.075, 8)),
    // Bow gun on a pintle with its shield and ammunition box
    lathe([0, 1.0, 2.5], [0, 1.68, 2.5], [[0, 0.3], [0.1, 0.28], [0.16, 0.1], [0.6, 0.07], [0.68, 0.07]], 10),
    slabX([[2.1, 1.7], [2.08, 1.82], [2.78, 1.84], [2.8, 1.7], [2.66, 1.66], [2.2, 1.66]], -0.07, 0.07, 0.015),
    lathe([0, 1.76, 2.76], [0, 1.76, 3.72], [[0, 0.055], [0.3, 0.05], [0.32, 0.028], [0.8, 0.026], [0.82, 0.045], [0.96, 0.045], [0.92, 0.024]], 8),
    ...bothSides((side) => rod([side * 0.03, 1.77, 2.12], [side * 0.1, 1.77, 1.96], 0.02)),
    bevelBox(0.09, 0.24, 1.58, 1.76, 2.3, 2.58, 0.015),
    box(0.04, 0.12, 1.68, 1.73, 2.38, 2.5),
    ...pair(slabZ([[0.09, 1.52], [0.36, 1.56], [0.42, 1.8], [0.34, 2.04], [0.09, 2.06]], 2.79, 2.82)),
    ...pair(rod([0.05, 1.72, 2.6], [0.16, 1.7, 2.81], 0.02)),
    // Outboard: cowl, midsection, gearcase torpedo and skeg
    loft([
      [0.94, 0.15, -4.72, -4.42], [1.08, 0.23, -4.88, -4.36], [1.42, 0.24, -4.9, -4.34], [1.58, 0.17, -4.82, -4.4], [1.62, 0.1, -4.74, -4.46],
    ].map(([y, half, z0, z1]) => cutCorners(-half, half, z0, z1, half * 0.4, 0.07).map(([x, z]) => [x, y, z]))),
    loft([[1.0, 0.1, -4.72, -4.44], [0.62, 0.075, -4.7, -4.46], [0.34, 0.05, -4.68, -4.46]].map(([y, half, z0, z1]) => [
      [0, y, z1], [half, y, z1 - 0.08], [half * 0.6, y, z0], [-half * 0.6, y, z0], [-half, y, z1 - 0.08]])),
    lathe([0, 0.3, -4.38], [0, 0.3, -4.78], [[0, 0.02], [0.08, 0.07], [0.3, 0.07], [0.4, 0.05]], 8),
    slabX([[-4.46, 0.28], [-4.56, 0.06], [-4.66, 0.06], [-4.68, 0.28]], -0.012, 0.012),
    slabY([[-0.05, -4.44], [0.05, -4.44], [0.13, -4.62], [0.12, -4.86], [-0.12, -4.86], [-0.13, -4.62]], 0.56, 0.585),
    box(-0.16, 0.16, 0.7, 0.92, -4.56, -4.4),
  ];
  const propHub = [
    lathe([0, 0.3, -4.74], [0, 0.3, -4.9], [[0, 0.056], [0.1, 0.05], [0.16, 0.022]], 8),
    ...range(4, (i) => {
      const angle = (i / 4) * Math.PI * 2 + Math.PI / 4;
      const [c, s] = [Math.cos(angle), Math.sin(angle)];
      // Pitched, skewed blade widening toward its tip
      const ring = (r, half, pitch, skew) => [[-half, 0.006], [half, 0.006], [half, -0.006], [-half, -0.006]].map(([w, h]) => {
        const [side, depth] = [w * Math.cos(pitch) + h * Math.sin(pitch) + skew, w * Math.sin(pitch) - h * Math.cos(pitch)];
        return [c * r - s * side, propeller[1] + s * r + c * side, propeller[2] + depth];
      });
      return loft([ring(0.03, 0.035, 0.9, 0), ring(0.12, 0.07, 0.6, 0.01), ring(0.19, 0.04, 0.4, 0.03)]);
    }),
  ];
  return { solids: [...anim("hull", hull), ...anim("propeller", propHub)], pivots: { propeller } };
}

function parachute() {
  const segments = 32;
  const riser = [0, 2.02, 0];
  // Odd vertices sit in the seams between gores, which scallops and ribs the dome.
  const ring = (radius, y, seam, drop) => range(segments, (i) => {
    const angle = (i / segments) * Math.PI * 2;
    const [r, h] = i % 2 === 0 ? [radius, y] : [radius * seam, y + drop];
    return [Math.cos(angle) * r, h, Math.sin(angle) * r];
  });
  const canopy = [
    // One closed shell: outer dome down to the skirt, then back up the inside
    loft([
      [[0, 6.2, 0]], ring(0.42, 6.14, 0.97, -0.015), ring(0.98, 5.88, 0.94, -0.05), ring(1.42, 5.44, 0.93, -0.06), ring(1.7, 4.86, 0.92, -0.03),
      ring(1.8, 4.2, 0.9, 0.16), ring(1.72, 4.22, 0.9, 0.17), ring(1.24, 5.4, 0.92, -0.05), [[0, 6.02, 0]],
    ]),
    // Suspension lines run from the seams to four riser links
    ...range(16, (i) => {
      const angle = ((i * 2 + 1) / segments) * Math.PI * 2;
      const [c, s] = [Math.cos(angle), Math.sin(angle)];
      return rod([c * 1.6, 4.42, s * 1.6], [Math.sign(c) * 0.185 + c * 0.015, riser[1] - 0.02, Math.sign(s) * 0.05], 0.014, 0.012, 3);
    }),
    ...pair(bevelBox(0.15, 0.22, riser[1] - 0.05, riser[1] + 0.02, -0.085, 0.085, 0.012)),
  ];
  const hull = [
    ...skydiver(),
    // Webbing risers rise from the shoulders to the links
    ...bothSides((side) => strap(
      [[side * 0.12, 1.45, 0], [side * 0.165, 1.62, 0], [side * 0.185, riser[1] - 0.02, 0]], 0.06, 0.016, [0, 0, 1])),
  ];
  return { solids: [...anim("hull", hull), ...anim("canopy", canopy)], pivots: { canopy: riser } };
}

// ---------------------------------------------------------------------------
// Attachments: origin at the mount point, not at the ground pivot
// ---------------------------------------------------------------------------

// Every weapon shares one interface so a single socket per stance fits them all:
// the pistol grip hangs below the origin, the butt stays ahead of z = -0.25, the
// underside is near y = 0.01 where the left palm sits (z = 0.2 to 0.3), and
// nothing hangs below y = -0.19, which keeps magazines off the ground when prone.

/** Raked pistol grip through the right fist, with a flared base. */
const pistolGrip = (bottom, half, bevel = 0.007) =>
  slabX([[0.034, 0.03], [-0.036, 0.03], [-0.054, -0.04], [-0.078, bottom + 0.012], [-0.012, bottom - 0.008], [0.012, -0.04]], -half, half, bevel);

/** Trigger guard bow and trigger blade ahead of the grip. */
const triggerGroup = (z0, z1, top, depth, half) => [
  extrudeX([
    [z0, top], [z0 + 0.012, top - depth], [z1 - 0.022, top - depth], [z1, top],
    [z1 - 0.01, top], [z1 - 0.027, top - depth + 0.009], [z0 + 0.02, top - depth + 0.009], [z0 + 0.012, top],
  ], -half, half),
  extrudeX([[z0 + 0.034, top + 0.004], [z0 + 0.026, top - depth * 0.62], [z0 + 0.034, top - depth * 0.66], [z0 + 0.046, top + 0.004]], -half * 0.6, half * 0.6),
];

/** Picatinny teeth along the top of a receiver. */
const railTeeth = (count, z0, pitch, y, half, height = 0.008) =>
  range(count, (i) => frustum([-half, half, y - 0.006, z0 + i * pitch, z0 + i * pitch + pitch * 0.55], [-half * 0.8, half * 0.8, y + height, z0 + i * pitch, z0 + i * pitch + pitch * 0.55]));

function weaponPistol() {
  return {
    solids: [
      // Slide with a chamfered top, cocking serrations and ejection port
      loft([[-0.075, 0.003], [-0.071, 0], [0.319, 0], [0.325, 0.004]].map(([z, s]) => [
        [-0.034 + s, 0.042 + s, z], [0.034 - s, 0.042 + s, z], [0.034 - s, 0.108 - s, z], [0.022 - s, 0.126 - s, z], [-0.022 + s, 0.126 - s, z], [-0.034 + s, 0.108 - s, z],
      ])),
      ...range(5, (i) => box(-0.0365, 0.0365, 0.05, 0.1, -0.062 + i * 0.014, -0.055 + i * 0.014)),
      ...range(3, (i) => box(-0.0365, 0.0365, 0.05, 0.1, 0.262 + i * 0.014, 0.269 + i * 0.014)),
      frustum([-0.0355, 0.0, 0.088, 0.115, 0.175], [-0.026, 0.0, 0.1285, 0.118, 0.172]),
      // Frame with dust cover, accessory rail and slide stop
      slabX([[-0.06, 0.05], [-0.082, 0.034], [-0.03, 0.008], [0.295, 0.008], [0.3, 0.018], [0.295, 0.05]], -0.0305, 0.0305, 0.004),
      ...range(3, (i) => box(-0.024, 0.024, -0.001, 0.012, 0.16 + i * 0.036, 0.18 + i * 0.036)),
      box(0.026, 0.0355, 0.03, 0.039, 0.06, 0.12),
      // Barrel with an open bore, and the guide rod under it
      lathe([0, 0.082, 0.3], [0, 0.082, 0.345], [[0, 0.022], [0.045, 0.022], [0.0445, 0.014], [0.028, 0.013]], 10),
      rod([0, 0.054, 0.31], [0, 0.054, 0.332], 0.009, 0.007),
      pistolGrip(-0.155, 0.027),
      ...pair(slabX([[-0.022, -0.02], [-0.044, -0.05], [-0.062, -0.132], [-0.024, -0.142], [0.0, -0.045]], 0.02, 0.0305, 0.003, 0)),
      // Flared magazine base, hammer, trigger group, sights
      frustum([-0.033, 0.033, -0.182, -0.09, -0.004], [-0.031, 0.031, -0.153, -0.086, -0.006]),
      extrudeX([[-0.066, 0.07], [-0.09, 0.1], [-0.082, 0.108], [-0.06, 0.09]], -0.008, 0.008),
      ...triggerGroup(0.02, 0.128, 0.014, 0.06, 0.011),
      ...bothSides((side) => box(side * 0.016 - 0.007, side * 0.016 + 0.007, 0.12, 0.146, -0.062, -0.04)),
      frustum([-0.007, 0.007, 0.12, 0.285, 0.31], [-0.005, 0.005, 0.146, 0.285, 0.302]),
    ],
  };
}

/** Assault rifle; `lite` drops the smallest details for the soldier that carries it baked in. */
function weaponRifle({ lite = false } = {}) {
  return {
    solids: [
      // Collapsible stock with rubber butt pad on a buffer tube
      slabX([[-0.238, -0.052], [-0.238, 0.088], [-0.12, 0.092], [-0.11, 0.066], [-0.13, 0.04], [-0.205, -0.045]], -0.027, 0.027, lite ? 0 : 0.006),
      box(-0.023, 0.023, -0.056, 0.09, -0.25, -0.232),
      rod([0, 0.066, -0.16], [0, 0.066, -0.08], 0.024, 0.024, 8, Math.PI / 8),
      // Lower receiver with flared magazine well, upper receiver with forward assist
      slabX([[-0.1, 0.022], [-0.092, 0.056], [0.165, 0.056], [0.165, -0.004], [0.066, -0.004], [0.05, 0.01]], -0.03, 0.03, lite ? 0 : 0.005),
      slabX([[-0.106, 0.05], [-0.102, 0.09], [-0.092, 0.099], [0.205, 0.099], [0.205, 0.046], [0.18, 0.04]], -0.034, 0.034, lite ? 0 : 0.007),
      pistolGrip(-0.125, 0.023, lite ? 0 : undefined),
      ...(lite ? [] : triggerGroup(0.02, 0.07, 0.012, 0.042, 0.009)),
      // Curved magazine with a base plate
      loft([[0.03, 0.066, 0.142, 0.02], [-0.045, 0.072, 0.148, 0.023], [-0.105, 0.09, 0.165, 0.023], [-0.158, 0.112, 0.186, 0.023]].map(([y, z0, z1, half]) => [
        [-half, y, z0], [half, y, z0], [half, y + (y < 0 ? 0.012 : 0), z1], [-half, y + (y < 0 ? 0.012 : 0), z1]])),
      slabX([[0.106, -0.166], [0.114, -0.15], [0.192, -0.138], [0.198, -0.155], [0.118, -0.178]], -0.026, 0.026),
      // Red-dot optic: clamp, open tube with recessed lenses, turrets
      frustum([-0.024, 0.024, 0.09, 0.018, 0.112], [-0.017, 0.017, 0.132, 0.03, 0.1]),
      lathe([0, 0.154, -0.004], [0, 0.154, 0.128], lite ? [[0.012, 0.024], [0, 0.031], [0.132, 0.031], [0.112, 0.024]] : [[0.012, 0.022], [0, 0.026], [0.006, 0.031], [0.126, 0.031], [0.132, 0.027], [0.112, 0.023]], lite ? 6 : 10),
      ...(lite ? [] : [rod([0, 0.17, 0.062], [0, 0.189, 0.062], 0.012, 0.01), rod([-0.02, 0.154, 0.062], [-0.041, 0.154, 0.062], 0.012, 0.01)]),
      // Free-float handguard, barrel, gas block and birdcage flash hider
      lathe([0, 0.057, 0.19], [0, 0.057, 0.55], [[0, 0.045], [0.01, 0.052], [0.32, 0.05], [0.335, 0.04]], 8, Math.PI / 8),
      extrudeX([[0.535, 0.055], [0.545, 0.142], [0.56, 0.142], [0.6, 0.055]], -0.009, 0.009),
      lathe([0, 0.06, 0.5], [0, 0.06, 0.85], [
        [0, 0.02], ...(lite ? [] : [[0.05, 0.02], [0.055, 0.027], [0.09, 0.027], [0.095, 0.018]]), [0.24, 0.018], [0.25, 0.03], ...(lite ? [] : [[0.27, 0.03, 0.8], [0.32, 0.03, 0.8], [0.33, 0.03]]), [0.35, 0.028], [0.33, 0.012],
      ], 8, Math.PI / 8),
      ...(lite ? [] : [
        // Top rail along the handguard, cooling slots, laser module
        box(-0.013, 0.013, 0.096, 0.11, 0.196, 0.52),
        ...railTeeth(7, 0.206, 0.024, 0.112, 0.0155, 0.006),
        ...railTeeth(4, -0.088, 0.024, 0.099, 0.0155),
        ...range(5, (i) => pair(frustum([0.036, 0.0525, 0.044, 0.215 + i * 0.056, 0.256 + i * 0.056], [0.036, 0.0525, 0.07, 0.215 + i * 0.056, 0.256 + i * 0.056]))).flat(),
        bevelBox(-0.026, 0.026, 0.106, 0.143, 0.385, 0.478, 0.006),
        rod([0.012, 0.125, 0.47], [0.012, 0.125, 0.487], 0.01),
        // Charging handle, ejection port cover, forward assist, bolt catch, stock lever, sling loop
        box(-0.022, 0.022, 0.082, 0.092, -0.128, -0.095),
        frustum([-0.0385, -0.02, 0.058, 0.06, 0.15], [-0.0365, -0.02, 0.084, 0.064, 0.146]),
        rod([-0.025, 0.07, -0.03], [-0.046, 0.076, -0.048], 0.01, 0.009),
        box(0.026, 0.0345, 0.012, 0.044, 0.044, 0.056),
        slabX([[-0.196, -0.036], [-0.14, 0.036], [-0.118, 0.046], [-0.162, -0.036]], -0.012, 0.012),
        pipe([[0, -0.05, -0.236], [0, -0.066, -0.23], [0, -0.066, -0.208], [0, -0.04, -0.204]], 0.005, 4),
        // Magazine ribs
        ...[-0.03, -0.085].map((y) => box(-0.0255, 0.0255, y - 0.005, y + 0.005, y > -0.05 ? 0.084 : 0.098, y > -0.05 ? 0.136 : 0.146)),
      ]),
    ],
  };
}

function weaponMarksman() {
  return {
    solids: [
      // Skeleton stock: butt pad, upper spine, lower strut and adjustable cheek rest
      slabX([[-0.25, -0.068], [-0.25, 0.09], [-0.23, 0.092], [-0.21, 0.08], [-0.21, -0.06], [-0.23, -0.07]], -0.026, 0.026, 0.006),
      slabX([[-0.225, 0.045], [-0.225, 0.082], [-0.08, 0.082], [-0.08, 0.045]], -0.02, 0.02, 0.005),
      slabX([[-0.225, -0.062], [-0.225, -0.034], [-0.085, 0.052], [-0.05, 0.03]], -0.017, 0.017, 0.004),
      slabX([[-0.205, 0.092], [-0.195, 0.108], [-0.11, 0.108], [-0.1, 0.092]], -0.024, 0.024, 0.005),
      ...[-0.18, -0.125].map((z) => rod([0, 0.075, z], [0, 0.096, z], 0.007)),
      // Receiver, ejection port, rail, bolt handle with its ball knob
      slabX([[-0.095, 0.03], [-0.09, 0.082], [-0.08, 0.09], [0.21, 0.09], [0.21, 0.012], [0.04, 0.006], [-0.02, 0.016]], -0.029, 0.029, 0.006),
      frustum([-0.0325, -0.015, 0.05, 0.075, 0.155], [-0.031, -0.015, 0.078, 0.079, 0.151]),
      ...railTeeth(9, -0.06, 0.028, 0.09, 0.016, 0.009),
      pipe([[-0.02, 0.066, 0.03], [-0.046, 0.06, 0.024], [-0.06, 0.045, 0.008]], 0.0085),
      lathe([-0.056, 0.05, 0.012], [-0.072, 0.03, -0.004], [[0, 0.007], [0.008, 0.015], [0.018, 0.015], [0.026, 0.006]], 8),
      pistolGrip(-0.125, 0.022),
      ...triggerGroup(0.018, 0.068, 0.01, 0.04, 0.008),
      // Box magazine with floor plate
      slabX([[0.07, 0.03], [0.068, -0.112], [0.148, -0.118], [0.15, 0.03]], -0.0215, 0.0215, 0.004),
      box(-0.025, 0.025, -0.126, -0.108, 0.062, 0.154),
      // Scope on two rings: eyepiece, turrets, tube, objective bell and sunshade with recessed lenses
      ...[0.09, 0.225].flatMap((z) => [
        box(-0.022, 0.022, 0.084, 0.145, z - 0.013, z + 0.013),
        rod([0, 0.168, z - 0.016], [0, 0.168, z + 0.016], 0.032, 0.032, 10),
      ]),
      lathe([0, 0.168, 0.01], [0, 0.168, 0.38], [
        [0.012, 0.03], [0, 0.034], [0.01, 0.037], [0.055, 0.037], [0.08, 0.026], [0.25, 0.026], [0.285, 0.043], [0.365, 0.045], [0.37, 0.042], [0.34, 0.036],
      ], 12),
      lathe([0, 0.18, 0.157], [0, 0.216, 0.157], [[0, 0.02], [0.016, 0.02], [0.02, 0.016], [0.036, 0.016]], 8),
      lathe([-0.018, 0.168, 0.157], [-0.052, 0.168, 0.157], [[0, 0.02], [0.014, 0.02], [0.018, 0.015], [0.034, 0.015]], 8),
      rod([0.018, 0.168, 0.157], [0.044, 0.168, 0.157], 0.015, 0.013, 8),
      // Slender forend with vents, fluted barrel, suppressor with an open bore
      slabX([[0.19, 0.004], [0.19, 0.08], [0.52, 0.076], [0.558, 0.05], [0.54, 0.01]], -0.034, 0.034, 0.01),
      ...range(4, (i) => pair(frustum([0.026, 0.0365, 0.036, 0.245 + i * 0.064, 0.285 + i * 0.064], [0.026, 0.0365, 0.056, 0.255 + i * 0.064, 0.295 + i * 0.064]))).flat(),
      lathe([0, 0.06, 0.5], [0, 0.06, 1.0], [[0, 0.021], [0.1, 0.02], [0.12, 0.02, 0.78], [0.38, 0.018, 0.78], [0.4, 0.018], [0.5, 0.017]], 12),
      lathe([0, 0.06, 0.95], [0, 0.06, 1.18], [
        [0, 0.022], [0.012, 0.032], [0.045, 0.032], [0.05, 0.0295], [0.06, 0.0295], [0.065, 0.032], [0.216, 0.032], [0.23, 0.026], [0.225, 0.012], [0.2, 0.01],
      ], 12),
      // Bipod: clamp, telescoping legs and rubber feet
      slabX([[0.475, -0.008], [0.475, 0.022], [0.525, 0.022], [0.525, -0.008]], -0.026, 0.026, 0.005),
      ...bothSides((side) => {
        const [top, bottom] = [[side * 0.014, 0.004, 0.5], [side * 0.104, -0.15, 0.545]];
        return [
          rod(top, lerp(top, bottom, 0.6), 0.0115, 0.0115), rod(lerp(top, bottom, 0.56), bottom, 0.0075),
          lathe(lerp(top, bottom, 0.9), lerp(top, bottom, 1.02), [[0, 0.009], [0.008, 0.013], [0.022, 0.012]], 8),
        ];
      }).flat(),
    ],
  };
}

function weaponMg() {
  // Alternating radii read as the cooling slots of a perforated barrel jacket.
  const jacket = range(5, (i) => [
    [0.03 + i * 0.095, 0.054], [0.085 + i * 0.095, 0.054], [0.092 + i * 0.095, 0.041], [0.118 + i * 0.095, 0.041],
  ]).flat();
  return {
    solids: [
      // Heavy stock with butt pad and shoulder strap, tall receiver, stepped feed cover
      slabX([[-0.238, -0.07], [-0.238, 0.1], [-0.1, 0.114], [-0.1, 0.03], [-0.15, 0.014]], -0.033, 0.033, 0.008),
      box(-0.03, 0.03, -0.075, 0.102, -0.25, -0.23),
      slabX([[-0.12, 0.018], [-0.12, 0.13], [0.235, 0.13], [0.235, 0.012], [0.04, 0.006]], -0.047, 0.047, 0.006),
      slabX([[-0.064, 0.12], [-0.046, 0.166], [0.12, 0.168], [0.186, 0.152], [0.2, 0.12]], -0.05, 0.05, 0.012),
      ...railTeeth(5, -0.03, 0.028, 0.168, 0.016, 0.008),
      box(-0.02, 0.02, 0.1, 0.142, -0.135, -0.11),
      pistolGrip(-0.13, 0.025),
      ...triggerGroup(0.02, 0.06, 0.012, 0.042, 0.01),
      // Cocking handle and ejection port on the right, below the feed tray
      box(-0.0505, -0.04, 0.07, 0.1, -0.09, 0.03),
      rod([-0.045, 0.085, -0.05], [-0.075, 0.085, -0.05], 0.01, 0.012),
      // Ammunition box under the feed tray, with ribs, lid, latch and a linked belt
      slabZ(rectangle(-0.135, 0.042, -0.178, -0.018), 0.054, 0.172, 0.008),
      ...[-0.1, -0.046, 0.008].map((x) => box(x - 0.008, x + 0.008, -0.168, -0.03, 0.05, 0.176)),
      frustum([-0.142, 0.049, -0.03, 0.05, 0.176], [-0.115, 0.04, 0.022, 0.056, 0.17]),
      box(-0.06, -0.034, -0.05, -0.012, 0.168, 0.182),
      ...range(4, (i) => {
        const [x, y] = [[-0.098, 0.03], [-0.092, 0.062], [-0.078, 0.09], [-0.058, 0.11]][i];
        return rod([x, y, 0.076 + (i % 2) * 0.004], [x, y, 0.162 + (i % 2) * 0.004], 0.0165, 0.012);
      }),
      strap([[-0.09, 0.012, 0.112], [-0.088, 0.062, 0.112], [-0.072, 0.092, 0.112], [-0.044, 0.112, 0.112]], 0.05, 0.012, [0, 0, 1]),
      // Carry handle with a round grip
      pipe([[0, 0.115, 0.226], [0, 0.18, 0.228], [0, 0.222, 0.246], [0, 0.222, 0.36], [0, 0.18, 0.38], [0, 0.1, 0.384]], 0.011),
      lathe([0, 0.222, 0.25], [0, 0.222, 0.36], [[0, 0.011], [0.01, 0.016], [0.1, 0.016], [0.11, 0.011]], 8),
      // Vented jacket, gas tube, heavy barrel, slotted flash hider with an open bore
      lathe([0, 0.062, 0.2], [0, 0.062, 0.76], [[0, 0.054], ...jacket, [0.53, 0.054], [0.55, 0.044]], 10, Math.PI / 10),
      lathe([0, 0.062, 0.7], [0, 0.062, 1.08], [
        [0, 0.028], [0.26, 0.026], [0.28, 0.034], [0.29, 0.036, 0.76], [0.35, 0.042, 0.76], [0.36, 0.044], [0.38, 0.042], [0.35, 0.018],
      ], 12),
      extrudeX([[0.69, 0.1], [0.7, 0.165], [0.72, 0.165], [0.74, 0.1]], -0.009, 0.009),
      // Folding bipod with wide feet
      slabX([[0.652, -0.006], [0.652, 0.03], [0.718, 0.03], [0.718, -0.006]], -0.034, 0.034, 0.007),
      ...bothSides((side) => {
        const [top, bottom] = [[side * 0.02, 0.006, 0.685], [side * 0.165, -0.17, 0.735]];
        return [
          rod(top, lerp(top, bottom, 0.62), 0.0145), rod(lerp(top, bottom, 0.58), bottom, 0.0105),
          frustum([side * 0.168 - 0.026, side * 0.168 + 0.026, -0.188, 0.705, 0.77], [side * 0.165 - 0.018, side * 0.165 + 0.018, -0.164, 0.717, 0.757]),
        ];
      }).flat(),
    ],
  };
}

/** Manpack radio. Nothing sits behind z = -0.17, where the launcher socket starts. */
function kitRtoBackpack() {
  return {
    solids: [
      // Pack body, frame lip and shoulder straps that seat on the carrier
      ...contact("mount", [
        loft([[-0.4, 0.012], [-0.388, 0], [0.008, 0], [0.02, 0.01]].map(([y, s]) =>
          footprint(y, [[0.135 - s, 0], [0.15 - s, -0.015], [0.15 - s, -0.135 + s], [0.13 - s, -0.153 + s]]))),
        frustum([-0.12, 0.12, 0.06, -0.034, 0.003], [-0.1, 0.1, 0.125, -0.03, 0.001]),
        ...bothSides((side) => strap([[side * 0.075, 0.07, -0.02], [side * 0.085, 0.112, 0.0], [side * 0.092, 0.118, 0.03]], 0.04, 0.014, [1, 0, 0])),
      ]),
      // Exposed transceiver: bezel, display, keypad, knobs, connectors and carry handle
      bevelBox(-0.138, 0.138, 0.0, 0.085, -0.148, -0.012, 0.01),
      box(-0.02, 0.05, 0.08, 0.092, -0.128, -0.092),
      ...range(6, (i) => box(-0.016 + (i % 3) * 0.024, 0.0 + (i % 3) * 0.024, 0.08, 0.09, -0.08 + Math.floor(i / 3) * 0.022, -0.066 + Math.floor(i / 3) * 0.022)),
      ...[-0.1, -0.055].map((x) => lathe([x, 0.08, -0.105], [x, 0.114, -0.105], [[0, 0.02], [0.024, 0.02, 0.88], [0.034, 0.016]], 12)),
      ...[-0.1, -0.055].map((x) => rod([x, 0.08, -0.056], [x, 0.099, -0.056], 0.012, 0.012, 8)),
      pipe([[0.085, 0.078, -0.052], [0.085, 0.116, -0.056], [0.085, 0.116, -0.096], [0.085, 0.078, -0.1]], 0.007),
      // Lashing straps with buckles, front pocket with a flap, webbing rows
      ...[-0.352, -0.045].flatMap((y) => [
        box(-0.154, 0.154, y - 0.014, y + 0.014, -0.159, -0.02),
        box(-0.022, 0.022, y - 0.019, y + 0.019, -0.166, -0.15),
      ]),
      slabZ(cutCorners(-0.108, 0.108, -0.31, -0.11, 0.015), -0.168, -0.14, 0, 0.008),
      slabZ([[-0.112, -0.085], [0.112, -0.085], [0.112, -0.135], [0.0, -0.152], [-0.112, -0.135]], -0.17, -0.14, 0, 0.004),
      // Side pouch on the right; handset in its cradle on the left with a coiled cord
      loft([[-0.37, 0.006], [-0.362, 0], [-0.19, 0.004], [-0.178, 0.012]].map(([y, s]) => [[-0.205 + s, y, -0.138 + s], [-0.14, y, -0.138 + s], [-0.14, y, -0.032 - s], [-0.205 + s, y, -0.032 - s]])),
      frustum([-0.208, -0.14, -0.225, -0.142, -0.028], [-0.2, -0.14, -0.168, -0.134, -0.034]),
      box(0.14, 0.172, -0.2, 0.0, -0.1, -0.055),
      ...[-0.2, -0.012].map((y) => bevelBox(0.15, 0.205, y - 0.028, y + 0.028, -0.108, -0.047, 0.008)),
      pipe(range(9, (i) => [0.178 + (i % 2) * 0.016, -0.226 - i * 0.012, -0.08 + (i % 4 < 2 ? 0.008 : -0.008)]), 0.006, 4),
      pipe([[0.176, -0.322, -0.08], [0.168, -0.34, -0.09], [0.145, -0.33, -0.1]], 0.006, 4),
      // Whip antenna on the left corner: spring base, swept sectional mast and tip
      lathe([0.118, 0.07, -0.12], [0.122, 0.17, -0.125], [
        [0, 0.026], [0.03, 0.026], [0.036, 0.017], ...range(3, (i) => [[0.044 + i * 0.013, 0.02], [0.05 + i * 0.013, 0.015]]).flat(), [0.1, 0.015],
      ], 8),
      rod([0.1215, 0.155, -0.1242], [0.1595, 0.638, -0.1938], 0.012, 0.01),
      rod([0.1592, 0.634, -0.1932], [0.2, 1.135, -0.265], 0.0075, 0.006),
      lathe([0.158, 0.618, -0.191], [0.161, 0.655, -0.1965], [[0, 0.013], [0.037, 0.013]], 8),
      rod([0.1994, 1.128, -0.264], [0.2014, 1.152, -0.2675], 0.012, 0.01, 8),
      // Stub antenna on the right
      lathe([-0.122, 0.078, -0.128], [-0.122, 0.26, -0.128], [[0, 0.012], [0.03, 0.012], [0.035, 0.009], [0.182, 0.007]], 6),
    ],
  };
}

/** Slung launcher: venturi low behind the left hip, muzzle high over the right shoulder. */
function kitLauncher() {
  const slant = radians(32);
  const axis = [-Math.sin(slant), Math.cos(slant), 0];
  const across = [Math.cos(slant), Math.sin(slant), 0];
  const centre = [0, 0, -0.088];
  /** Distance along the tube from its middle, then sideways, then away from the back. */
  const at = (along, side, out) => add(centre, add(add(scale(axis, along), scale(across, side)), [0, 0, -out]));
  const block = (a0, a1, s0, s1, o0, o1, bevel) => slab(rectangle(a0, a1, s0, s1), o0, o1, at, bevel, 0);
  const band = (a, radius, width = 0.032) =>
    lathe(at(a - width / 2, 0, 0), at(a + width / 2, 0, 0), [[0, radius - 0.003], [0.004, radius], [width - 0.004, radius], [width, radius - 0.003]], 12, Math.PI / 12);
  // Sling webbing runs forward outside the pack's footprint to the shoulder and hip.
  const sling = (x, y, reach) => frustum(
    [x - 0.012, x + 0.012, y - 0.024, -0.09, reach], [x - 0.012, x + 0.012, y + 0.024, -0.09, reach]);
  return {
    solids: [
      // Venturi with an open throat, chamber, tube and front bell with a recessed cap
      lathe(at(-0.64, 0, 0), at(0.64, 0, 0), [
        [0.05, 0.075], [0, 0.108], [0.004, 0.115], [0.02, 0.115], [0.15, 0.056], [0.2, 0.056], [0.24, 0.082], [0.5, 0.082], [0.52, 0.07],
        [1.12, 0.07], [1.16, 0.1], [1.265, 0.1], [1.28, 0.092], [1.265, 0.078],
      ], 16, Math.PI / 16),
      // Optical sight housing with its eyepiece, lens hood and mounting foot, on the outboard side
      block(0.02, 0.2, 0.05, 0.155, -0.02, 0.055, 0.012),
      block(0.05, 0.17, 0.07, 0.135, 0.04, 0.068, 0.008),
      lathe(at(0.04, 0.115, 0.018), at(-0.05, 0.115, 0.018), [[0, 0.026], [0.05, 0.026], [0.06, 0.036], [0.09, 0.036], [0.075, 0.026]], 10),
      lathe(at(0.18, 0.105, 0.018), at(0.235, 0.105, 0.018), [[0, 0.028], [0.055, 0.034], [0.035, 0.026]], 10),
      // Raked pistol grips, trigger guard, padded shoulder rest
      ...[0.02, -0.11].map((a) => slab([[a - 0.02, 0.05], [a + 0.018, 0.05], [a + 0.006, 0.15], [a - 0.034, 0.15]], -0.018, 0.018, (d, out, side) => at(d, side, out), 0.005)),
      slab([[-0.092, 0.066], [-0.084, 0.112], [-0.034, 0.112], [-0.026, 0.066], [-0.036, 0.066], [-0.042, 0.103], [-0.076, 0.103], [-0.082, 0.066]], -0.008, 0.008, (d, out, side) => at(d, side, out)),
      block(-0.3, -0.17, -0.034, 0.034, 0.06, 0.115, 0.014),
      // Carrying bands, iron sights and the accessory rail
      ...[0.3, 0.42].map((a) => band(a, 0.08)),
      ...[-0.36, -0.2].map((a) => band(a, 0.09, 0.026)),
      ...[0.36, -0.06].map((a) => block(a - 0.012, a + 0.012, -0.075, -0.06, 0.02, 0.092, 0.004)),
      block(0.21, 0.28, 0.055, 0.09, -0.018, 0.018, 0.004),
      ...range(5, (i) => block(0.075 + i * 0.03, 0.09 + i * 0.03, -0.012, 0.012, 0.064, 0.082, 0.003)),
      ...contact("mount", [sling(-0.177, 0.272, 0.275), sling(0.177, -0.283, 0.28)]),
    ],
  };
}

/** Stances with per-pose sockets, in the coordinates their builders use. */
const STANCES = { manStand, manCrouch, manProne };

const WEAPONS = ["weaponPistol", "weaponRifle", "weaponMarksman", "weaponMg"];

/** Nodes shared by the articulated soldiers. The torso turns about the hips. */
const SOLDIER_PARTS = ["torso", "leftLeg", "rightLeg", "leftArm", "rightArm"];

/**
 * `size` is the intended [width, height, length] in metres, enforced on read-back.
 * `parts` lists the exported nodes in order; untagged solids belong to the first.
 */
const MODELS = [
  { type: "man", build: man, size: [0.72, 1.85, 1.4], parts: SOLDIER_PARTS },
  { type: "manUnconscious", build: manUnconscious, size: [0.98, 0.48, 1.55] },
  { type: "manDead", build: manDead, size: [1.15, 0.34, 1.82] },
  { type: "car", build: car, size: [2.0, 1.9, 4.6], parts: ["hull", "wheelFL", "wheelFR", "wheelRL", "wheelRR"] },
  { type: "truck", build: truck, size: [2.5, 3.0, 7.4], parts: ["hull", "wheelFL", "wheelFR", "wheelML", "wheelMR", "wheelRL", "wheelRR"] },
  {
    type: "apc", build: apc, size: [2.9, 2.5, 7.2],
    parts: ["hull", "wheelFL", "wheelFR", "wheelML", "wheelMR", "wheelM2L", "wheelM2R", "wheelRL", "wheelRR", "turret", "gunBarrel"],
  },
  { type: "tank", build: tank, size: [3.6, 2.5, 9.8], centreZ: 1.1, parts: ["hull", "turret", "gunBarrel"] },
  { type: "staticWeapon", build: staticWeapon, size: [1.36, 1.55, 2.2], parts: ["base", "turret", "gunBarrel"] },
  { type: "staticMortar", build: staticMortar, size: [0.94, 1.15, 1.55], parts: ["base", "gunBarrel"] },
  // The 11 m rotor cross sits diagonally, so it spans 11 / sqrt(2) m plus chord in X.
  { type: "heli", build: heli, size: [8.05, 3.4, 11.8], parts: ["hull", "mainRotor", "tailRotor"] },
  { type: "plane", build: plane, size: [11.8, 3.8, 14.2], parts: ["hull", "afterburner"] },
  { type: "ship", build: ship, size: [3.2, 2.8, 9.8], parts: ["hull", "propeller"] },
  { type: "parachute", build: parachute, size: [3.6, 6.2, 3.6], parts: ["hull", "canopy"] },
  { type: "manStand", build: manStand, size: [0.77, 1.85, 1.05], parts: SOLDIER_PARTS },
  { type: "manCrouch", build: manCrouch, size: [0.77, 1.25, 1.16], parts: SOLDIER_PARTS },
  { type: "manProne", build: manProne, size: [0.98, 0.49, 1.89], parts: SOLDIER_PARTS },
  // `kit` attachments keep their origin at the mount point
  { type: "weaponPistol", build: weaponPistol, size: [0.07, 0.33, 0.43], kit: true },
  { type: "weaponRifle", build: weaponRifle, size: [0.1, 0.36, 1.1], kit: true },
  { type: "weaponMarksman", build: weaponMarksman, size: [0.23, 0.37, 1.43], kit: true },
  { type: "weaponMg", build: weaponMg, size: [0.39, 0.42, 1.33], kit: true },
  { type: "kitRtoBackpack", build: kitRtoBackpack, size: [0.42, 1.55, 0.32], kit: true },
  { type: "kitLauncher", build: kitLauncher, size: [0.84, 1.18, 0.52], kit: true },
].map((model) => ({ parts: ["body"], centreZ: 0, kit: false, ...model }));

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

/** Per-axis [min, max] corners of a point list. */
const extent = (points) => points.reduce(
  ([lo, hi], p) => [lo.map((c, i) => Math.min(c, p[i])), hi.map((c, i) => Math.max(c, p[i]))],
  [[Infinity, Infinity, Infinity], [-Infinity, -Infinity, -Infinity]]);

/** Translation that stands triangles on y = 0 around the pivot. */
function groundOffset(triangles, centreZ = 0) {
  const [min, max] = extent(triangles.flat());
  return [-(min[0] + max[0]) / 2, -min[1], centreZ - (min[2] + max[2]) / 2];
}

const translate = (triangles, offset) => triangles.map((triangle) => triangle.map((p) => add(p, offset)));

/** Orients each solid on its own, keeping its contact and node tags. */
const orientParts = (solids, label) => solids.map((solid, i) => {
  const name = `${label} solid ${i}${solid.animPart ? ` (${solid.animPart})` : ""}`;
  return { part: solid.part, animPart: solid.animPart, name, triangles: orientSolid(solid, name) };
});

/**
 * Builds a model and stands it on its pivot. Solids and joint pivots move by the same
 * offset; only attachments keep their own origin.
 */
function assemble({ type, build, centreZ, kit, parts }) {
  const { solids, pivots = {}, sockets = {} } = build();
  const raw = orientParts(solids, type);
  const offset = kit ? [0, 0, 0] : groundOffset(raw.flatMap(({ triangles }) => triangles), centreZ);
  const placed = raw.map((part) => ({ ...part, triangles: translate(part.triangles, offset) }));
  const unknown = [...new Set([...placed.map(({ animPart }) => animPart), ...Object.keys(pivots)])]
    .filter((name) => name !== undefined && !parts.includes(name));
  if (unknown.length > 0) throw new Error(`${type}: undeclared parts: ${unknown.join(", ")}`);
  const nodes = parts.map((name, i) => ({
    name,
    // Rounded before it is subtracted, so node and vertices agree on the joint
    pivot: pivots[name] ? add(pivots[name], offset).map((c) => Math.round(c * 1e6) / 1e6 + 0) : [0, 0, 0],
    triangles: placed.filter(({ animPart }) => (animPart ?? parts[0]) === parts[i]).flatMap(({ triangles }) => triangles),
  }));
  return { solids: placed, nodes, offset, sockets };
}

// ---------------------------------------------------------------------------
// GLB writer
// ---------------------------------------------------------------------------

/** Flat-shaded, deduplicated vertex data of one node, relative to its pivot. */
function encodeMesh(triangles, pivot) {
  const positions = [];
  const normals = [];
  const indices = [];
  const seen = new Map();
  for (const triangle of triangles) {
    const normal = normalize(cross(sub(triangle[1], triangle[0]), sub(triangle[2], triangle[0])));
    for (const point of triangle) {
      const local = sub(point, pivot);
      const key = [...local, ...normal].map((c) => Math.round(c * 1e5)).join(",");
      let index = seen.get(key);
      if (index === undefined) {
        index = seen.size;
        seen.set(key, index);
        positions.push(...local);
        normals.push(...normal);
      }
      indices.push(index);
    }
  }
  // `+ 0` collapses negative zero so output stays byte-stable and readable.
  return {
    position: Float32Array.from(positions, (c) => c + 0),
    normal: Float32Array.from(normals, (c) => c + 0),
    index: Uint16Array.from(indices),
  };
}

/** Writes one mesh and one root node per part, all sharing a material and a buffer. */
function encodeGlb(nodes) {
  const views = [];
  const accessors = [];
  const chunks = [];
  let byteOffset = 0;
  const store = (array, target, accessor) => {
    const bytes = Buffer.from(array.buffer, array.byteOffset, array.byteLength);
    accessors.push({ bufferView: views.length, ...accessor });
    views.push({ buffer: 0, byteOffset, byteLength: bytes.length, target });
    const padded = Buffer.concat([bytes, Buffer.alloc((4 - (bytes.length % 4)) % 4)]);
    chunks.push(padded);
    byteOffset += padded.length;
    return accessors.length - 1;
  };
  const meshes = nodes.map(({ name, pivot, triangles }) => {
    const { position, normal, index } = encodeMesh(triangles, pivot);
    const count = position.length / 3;
    const [min, max] = extent(range(count, (i) => [...position.subarray(i * 3, i * 3 + 3)]));
    const attributes = {
      POSITION: store(position, 34962, { componentType: 5126, count, type: "VEC3", min, max }),
      NORMAL: store(normal, 34962, { componentType: 5126, count, type: "VEC3" }),
    };
    const indices = store(index, 34963, { componentType: 5123, count: index.length, type: "SCALAR" });
    return { name, primitives: [{ attributes, indices, material: 0, mode: 4 }] };
  });
  const bin = Buffer.concat(chunks);
  const document = {
    asset: { version: "2.0", generator: "OCAP2 generate-unit-models" },
    scene: 0,
    scenes: [{ nodes: nodes.map((_, i) => i) }],
    nodes: nodes.map(({ name, pivot }, mesh) => ({ name, mesh, ...(pivot.some((c) => c !== 0) ? { translation: pivot } : {}) })),
    meshes,
    materials: [{
      name: "unit",
      pbrMetallicRoughness: { baseColorFactor: [0.92, 0.92, 0.92, 1.0], metallicFactor: 0.08, roughnessFactor: 0.72 },
      doubleSided: false,
    }],
    accessors,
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

/** Axis each spinning part turns about; its mesh must be balanced round the other two. */
const SPIN_AXIS = { mainRotor: 1, tailRotor: 0, propeller: 2 };

function validateGlb(path, { type, size, centreZ, kit, parts }) {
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

  // Every part is a root node with its own single-primitive mesh, in declared order.
  check(gltf.nodes.map(({ name }) => name).join() === parts.join(), `nodes are ${gltf.nodes.map(({ name }) => name).join()}, expected ${parts.join()}`);
  check(gltf.scene === 0 && gltf.scenes.length === 1 && gltf.scenes[0].nodes.join() === gltf.nodes.map((_, i) => i).join(), "nodes are not all scene roots");
  check(gltf.meshes.length === gltf.nodes.length, "expected one mesh per node");
  gltf.nodes.forEach((node, i) => {
    check(node.mesh === i && gltf.meshes[i].name === node.name && gltf.meshes[i].primitives.length === 1, `node ${node.name} does not own one primitive`);
    check(Object.keys(node).every((key) => ["name", "mesh", "translation"].includes(key)), `node ${node.name} has an unexpected property`);
    check(node.translation === undefined || (node.translation.length === 3 && node.translation.every(Number.isFinite) && node.translation.some((c) => c !== 0)), `node ${node.name} has a bad translation`);
  });
  check(gltf.accessors.length === gltf.nodes.length * 3 && gltf.bufferViews.length === gltf.accessors.length, "unreferenced accessors or bufferViews");

  let covered = 0;
  for (const view of gltf.bufferViews) {
    check(view.byteOffset % 4 === 0 && view.byteOffset >= covered, "misaligned or overlapping bufferView");
    check(bin.subarray(covered, view.byteOffset).every((b) => b === 0), "BIN padding is not zero");
    check(view.byteOffset - covered < 4, "gap between bufferViews");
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
    return range(total, (i) => {
      const at = view.byteOffset + i * bytes;
      return bytes === 4 ? bin.readFloatLE(at) : bin.readUInt16LE(at);
    });
  };

  const report = { triangles: 0, vertices: 0, assembled: [], pivots: {} };
  gltf.nodes.forEach(({ name, mesh, translation = [0, 0, 0] }) => {
    const verify = (condition, message) => check(condition, `${name}: ${message}`);
    const primitive = gltf.meshes[mesh].primitives[0];
    verify(primitive.material === 0 && primitive.mode === 4, "is not a triangle list with the shared material");
    const position = read(primitive.attributes.POSITION, 5126, "VEC3");
    const normal = read(primitive.attributes.NORMAL, 5126, "VEC3");
    const index = read(primitive.indices, 5123, "SCALAR");
    verify(position.every(Number.isFinite) && normal.every(Number.isFinite), "non-finite vertex data");
    verify(normal.length === position.length, "POSITION and NORMAL counts differ");
    verify(position.length / 3 <= 65535 && index.every((i) => i < position.length / 3), "index out of range");

    const points = range(position.length / 3, (i) => position.slice(i * 3, i * 3 + 3));
    const directions = range(normal.length / 3, (i) => normal.slice(i * 3, i * 3 + 3));
    const [min, max] = extent(points);
    const declared = gltf.accessors[primitive.attributes.POSITION];
    verify(min.every((c, i) => c === declared.min[i]) && max.every((c, i) => c === declared.max[i]), "POSITION bounds are not exact");
    directions.forEach((n, i) => verify(Math.abs(length(n) - 1) < 1e-3, `normal ${i} is not unit length`));

    const triangles = index.length / 3;
    verify(Number.isInteger(triangles) && triangles > 0, "has no whole triangles");
    let volume = 0;
    // Closed surfaces cross every edge equally often in both directions.
    const edges = new Map();
    const labels = points.map((p) => p.map((c) => Math.round(c * 1e5)).join(","));
    for (let t = 0; t < triangles; t++) {
      const corners = index.slice(t * 3, t * 3 + 3);
      const [a, b, c] = corners.map((i) => points[i]);
      const face = cross(sub(b, a), sub(c, a));
      verify(length(face) > 1e-7, `triangle ${t} is degenerate`);
      verify(corners.every((i) => dot(normalize(face), directions[i]) > 0.999), `triangle ${t} winding disagrees with its normal`);
      volume += dot(a, cross(b, c)) / 6;
      const keys = corners.map((i) => labels[i]);
      keys.forEach((from, i) => {
        const to = keys[(i + 1) % 3];
        const [edge, step] = from < to ? [`${from}|${to}`, 1] : [`${to}|${from}`, -1];
        edges.set(edge, (edges.get(edge) ?? 0) + step);
      });
    }
    verify(volume > 0, "mesh is inside out");
    verify([...edges.values()].every((balance) => balance === 0), "mesh is not watertight");

    // A joint lies on the part it moves, and spinning parts are balanced about theirs.
    if (translation.some((c) => c !== 0)) {
      verify(min.every((c, i) => c <= PIVOT_TOLERANCE && max[i] >= -PIVOT_TOLERANCE), "pivot is away from its part");
    }
    const spin = name.startsWith("wheel") ? 0 : SPIN_AXIS[name];
    if (spin !== undefined) {
      verify([0, 1, 2].every((i) => i === spin || Math.abs(min[i] + max[i]) / 2 <= CENTRE_TOLERANCE), "is not balanced about its axle");
    }
    report.triangles += triangles;
    report.vertices += points.length;
    report.assembled.push(...points.map((p) => add(p, translation)));
    report.pivots[name] = translation;
  });

  const minTriangles = kit ? MIN_KIT_TRIANGLES : MIN_TRIANGLES;
  check(report.triangles >= minTriangles && report.triangles <= MAX_TRIANGLES, `${report.triangles} triangles is outside the budget`);
  const [min, max] = extent(report.assembled);
  const dimensions = sub(max, min);
  if (!kit) {
    check(Math.abs(min[1]) <= GROUND_TOLERANCE, `minY is ${min[1]}`);
    check(Math.abs(min[0] + max[0]) / 2 <= CENTRE_TOLERANCE, "not centred on X");
    check(Math.abs((min[2] + max[2]) / 2 - centreZ) <= CENTRE_TOLERANCE, "not centred on Z");
  }
  dimensions.forEach((c, i) => check(
    Math.abs(c - size[i]) <= size[i] * SIZE_TOLERANCE, `${"XYZ"[i]} size ${c.toFixed(3)} m, expected about ${size[i]} m`));
  return { ...report, dimensions, minY: min[1], bytes: file.length };
}

// ---------------------------------------------------------------------------
// Geometry and socket fit checks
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

const Z_FIGHT_GAP = 0.002;

/** Whether two [min, max] boxes meet, allowing for the z-fighting gap. */
const boxesMeet = ([minA, maxA], [minB, maxB]) =>
  minA[0] <= maxB[0] + Z_FIGHT_GAP && minB[0] <= maxA[0] + Z_FIGHT_GAP
  && minA[1] <= maxB[1] + Z_FIGHT_GAP && minB[1] <= maxA[1] + Z_FIGHT_GAP
  && minA[2] <= maxB[2] + Z_FIGHT_GAP && minB[2] <= maxA[2] + Z_FIGHT_GAP;

/** Bounds and normals, computed once per triangle list so that far pairs are skipped cheaply. */
const measured = new WeakMap();
function measure(triangles) {
  if (!measured.has(triangles)) {
    measured.set(triangles, {
      box: extent(triangles.flat()),
      faces: triangles.map((triangle) => ({
        triangle, box: extent(triangle), normal: normalize(cross(sub(triangle[1], triangle[0]), sub(triangle[2], triangle[0]))),
      })),
    });
  }
  return measured.get(triangles);
}

const trianglesCross = (s, t) => boxesMeet(s.box, t.box)
  && (edgesOf(s.triangle).some(([p, q]) => pierces(p, q, t.triangle)) || edgesOf(t.triangle).some(([p, q]) => pierces(p, q, s.triangle)));

/** Ray parity along an arbitrary skew direction that no authored edge lines up with. */
function encloses(triangles, point) {
  const { box: [min, max] } = measure(triangles);
  if (point.some((c, i) => c < min[i] || c > max[i])) return false;
  const far = add(point, [31.7, 53.3, 78.1]);
  return triangles.filter((triangle) => pierces(point, far, triangle)).length % 2 === 1;
}

/** Whether two closed solids share any volume. */
function solidsOverlap(a, b) {
  const [ma, mb] = [measure(a), measure(b)];
  if (!boxesMeet(ma.box, mb.box)) return false;
  const near = mb.faces.filter((t) => boxesMeet(ma.box, t.box));
  return ma.faces.some((s) => near.some((t) => trianglesCross(s, t))) || encloses(a, b[0][0]) || encloses(b, a[0][0]);
}

/** Two outward faces lying in nearly the same plane and overlapping, which would flicker. */
function facesFight(s, t) {
  if (dot(s.normal, t.normal) < 0.9998 || !boxesMeet(s.box, t.box)) return false;
  if (t.triangle.some((p) => Math.abs(dot(s.normal, sub(p, s.triangle[0]))) > Z_FIGHT_GAP)) return false;
  // Separating axes in the shared plane; touching edges do not count as overlap.
  return [s, t].every(({ triangle }) => edgesOf(triangle).every(([p, q]) => {
    const axis = normalize(cross(sub(q, p), s.normal));
    const [a, b] = [s, t].map((face) => face.triangle.map((point) => dot(axis, point)));
    return Math.min(...a) < Math.max(...b) - 1e-4 && Math.min(...b) < Math.max(...a) - 1e-4;
  }));
}

const listsFight = (a, b) => a.some((s) => b.some((t) => facesFight(s, t)));

/** Fails when a part floats free of the body or two parts share a flickering surface. */
function checkBody(parts, label) {
  const facts = parts.map(({ triangles }) => measure(triangles));
  // Faces swallowed whole by another part, such as the crown under the helmet, never show.
  const visible = facts.map(({ box: own, faces }, i) => {
    const near = parts.filter((_, j) => j !== i && boxesMeet(own, facts[j].box));
    return faces.filter(({ triangle }) => !near.some((other) => triangle.every((p) => encloses(other.triangles, p))));
  });
  const fights = parts.flatMap((a, i) => parts.slice(i + 1).filter((_, j) =>
    boxesMeet(facts[i].box, facts[i + 1 + j].box) && listsFight(visible[i], visible[i + 1 + j]))
    .map((b) => `${a.name} and ${b.name}`));
  if (fights.length > 0) throw new Error(`${label}: z-fighting parts:\n  ${fights.join("\n  ")}`);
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
  const [c, s] = [Math.cos(radians(pitchDeg)), Math.sin(radians(pitchDeg))];
  const move = ([px, py, pz]) => [px + x, py * c - pz * s + y, py * s + pz * c + z];
  return parts.map((part) => ({ ...part, triangles: part.triangles.map((triangle) => triangle.map(move)) }));
}

/** Contacts between mounted parts, excluding an attachment's seats on the allowed body solids. */
function clashes(kit, others, allowed = []) {
  return kit.flatMap((a) => others.flatMap((b) => {
    const [ma, mb] = [measure(a.triangles), measure(b.triangles)];
    if (!boxesMeet(ma.box, mb.box)) return [];
    if (listsFight(ma.faces, mb.faces)) return [`${a.name} z-fights ${b.name}`];
    return !(a.part === "mount" && allowed.includes(b.part)) && solidsOverlap(a.triangles, b.triangles) ? [`${a.name} clips ${b.name}`] : [];
  }));
}

/**
 * Mounts every attachment on every stance and returns the sockets in the exported
 * GLB's coordinates, rounded to the millimetre before checking so that the
 * published numbers are the verified ones.
 */
function verifySockets(assembled) {
  const kits = Object.fromEntries(MODELS.filter(({ kit }) => kit).map(({ type }) => {
    // Either hand may close around any part of a weapon it reaches
    const { solids } = assembled[type];
    return [type, WEAPONS.includes(type) ? contact("mount", solids) : solids];
  }));
  const problems = [];
  const table = Object.fromEntries(Object.keys(STANCES).map((stance) => {
    const { solids: body, sockets, offset } = assembled[stance];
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
      const lowest = extent(parts.flatMap(({ triangles }) => triangles.flat()))[0][1];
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

/** Centre of the foremost barrel ring, in the weapon's own coordinates. */
function muzzleTip({ solids }, type) {
  const points = solids.flatMap(({ triangles }) => triangles.flat());
  const tip = Math.max(...points.map(([, , z]) => z));
  const ring = [...new Map(points.filter(([, , z]) => tip - z < 1e-9).map((p) => [p.map((c) => c.toFixed(6)).join(), p])).values()];
  const centre = scale(ring.reduce(add), 1 / ring.length);
  const reach = ring.map((p) => length(sub(p, centre)));
  if (ring.length < 6 || Math.max(...reach) - Math.min(...reach) > 1e-6) throw new Error(`${type}: foremost points are not a muzzle ring`);
  return centre.map((c) => Math.round(c * 1e4) / 1e4 + 0);
}

// ---------------------------------------------------------------------------

// Everything is checked before writing, so a bad model never replaces good ones.
const assembled = Object.fromEntries(MODELS.map((model) => [model.type, assemble(model)]));
for (const { type } of MODELS) checkBody(assembled[type].solids, type);
const socketTable = verifySockets(assembled);
const muzzleTable = Object.fromEntries(WEAPONS.map((type) => [type, muzzleTip(assembled[type], type)]));

mkdirSync(OUT_DIR, { recursive: true });
const columns = [["model", 14], ["nodes", 5], ["tris", 5], ["verts", 6], ["W x H x L (m)", 21], ["minY", 8], ["bytes", 8]];
const row = (cells) => cells.map((cell, i) => (i === 0 ? String(cell).padEnd(columns[i][1]) : String(cell).padStart(columns[i][1]))).join("  ");
console.log(row(columns.map(([name]) => name)));
console.log(columns.map(([, width]) => "-".repeat(width)).join("  "));

let totalBytes = 0;
const pivotLines = [];
for (const model of MODELS) {
  const path = join(OUT_DIR, `${model.type}.glb`);
  writeFileSync(path, encodeGlb(assembled[model.type].nodes));
  const report = validateGlb(path, model);
  totalBytes += report.bytes;
  console.log(row([
    model.type, model.parts.length, report.triangles, report.vertices,
    report.dimensions.map((c) => c.toFixed(2)).join(" x "), report.minY.toFixed(4), report.bytes,
  ]));
  if (model.parts.length > 1) {
    pivotLines.push(`  ${model.type}: ${Object.entries(report.pivots).map(([name, p]) => `${name} [${p.map((c) => +c.toFixed(3)).join(", ")}]`).join("  ")}`);
  }
}
if (totalBytes >= MAX_TOTAL_BYTES) throw new Error(`Models total ${totalBytes} bytes, over the ${MAX_TOTAL_BYTES} byte limit`);
console.log(`\n${MODELS.length} models valid, ${(totalBytes / 1024).toFixed(1)} KiB total`);

console.log(`\nNode pivots (assembled glTF metres):\n${pivotLines.join("\n")}`);
console.log(`\nSOLDIER_SOCKETS (glTF metres, pitch about +X):\n${JSON.stringify(socketTable, null, 2)}`);
console.log(`\nWEAPON_MUZZLES (weapon-local glTF metres):\n${JSON.stringify(muzzleTable, null, 2)}`);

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
