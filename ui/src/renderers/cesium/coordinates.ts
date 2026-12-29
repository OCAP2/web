import type { CesiumModule } from "./cesiumLoader";
import type { Cartesian3, Matrix4 } from "cesium";
import type { ArmaCoord } from "../../utils/coordinates";

/**
 * Flat metric world transform for CesiumJS.
 *
 * Maps Arma world coordinates (x east, y north, z ASL in metres) into a single
 * fixed East-North-Up (ENU) tangent frame anchored at a synthetic WGS84 origin.
 * Earth coordinates never enter recordings or share links, and Z stays parallel
 * everywhere so flat Arma maps are never bent onto ellipsoid curvature.
 */
export class LocalWorldFrame {
  readonly worldSize: number;
  readonly halfSize: number;
  readonly enuToFixed: Matrix4;
  readonly fixedToEnu: Matrix4;
  private readonly Cesium: CesiumModule;

  constructor(Cesium: CesiumModule, worldSize: number) {
    this.Cesium = Cesium;
    this.worldSize = worldSize;
    this.halfSize = worldSize / 2;
    const anchor = Cesium.Cartesian3.fromDegrees(0, 0, 0);
    this.enuToFixed = Cesium.Transforms.eastNorthUpToFixedFrame(anchor);
    this.fixedToEnu = Cesium.Matrix4.inverseTransformation(
      this.enuToFixed,
      new Cesium.Matrix4(),
    );
  }

  /** Convert Arma (x, y, z) metres to local ENU metres centered at world midpoint. */
  armaToLocal(x: number, y: number, z = 0): [number, number, number] {
    return [x - this.halfSize, y - this.halfSize, z];
  }

  /** Convert local ENU metres back to Arma (x, y, z) metres. */
  localToArma(lx: number, ly: number, lz = 0): [number, number, number] {
    return [lx + this.halfSize, ly + this.halfSize, lz];
  }

  /** Convert Arma (x, y, z) metres to Cesium ECEF Cartesian3. */
  armaToFixed(x: number, y: number, z = 0, result?: Cartesian3): Cartesian3 {
    const local = new this.Cesium.Cartesian3(
      x - this.halfSize,
      y - this.halfSize,
      z,
    );
    return this.Cesium.Matrix4.multiplyByPoint(
      this.enuToFixed,
      local,
      result ?? new this.Cesium.Cartesian3(),
    );
  }

  /** Convert a local direction vector (dx, dy, dz) in ENU to Cesium ECEF vector. */
  localDirectionToFixed(
    dx: number,
    dy: number,
    dz: number,
    result?: Cartesian3,
  ): Cartesian3 {
    const v = new this.Cesium.Cartesian3(dx, dy, dz);
    const out = this.Cesium.Matrix4.multiplyByPointAsVector(
      this.enuToFixed,
      v,
      result ?? new this.Cesium.Cartesian3(),
    );
    return this.Cesium.Cartesian3.normalize(out, out);
  }

  /** Convert a Cesium ECEF Cartesian3 back to Arma [x, y, z] metres. */
  fixedToArma(point: Cartesian3): [number, number, number] {
    const local = this.Cesium.Matrix4.multiplyByPoint(
      this.fixedToEnu,
      point,
      new this.Cesium.Cartesian3(),
    );
    return [local.x + this.halfSize, local.y + this.halfSize, local.z];
  }

  /** Convert a Cesium ECEF direction vector into local ENU vector. */
  fixedDirectionToLocal(dir: Cartesian3): [number, number, number] {
    const local = this.Cesium.Matrix4.multiplyByPointAsVector(
      this.fixedToEnu,
      dir,
      new this.Cesium.Cartesian3(),
    );
    const len = Math.hypot(local.x, local.y, local.z) || 1;
    return [local.x / len, local.y / len, local.z / len];
  }

  /**
   * Build the world modelMatrix for a glTF 2.0 unit model (+Y up, +Z forward,
   * ground pivot minY = 0) placed at Arma (x, y, z) facing Arma headingDeg
   * (0 = North/+Y, 90 = East/+X, clockwise).
   *
   * Cesium's Model converts glTF (+Y up, +Z forward) into local (+Z up, +X forward).
   * Rotating around +Z by (PI/2 - headingRad) aligns model forward (+X) with
   * (sin(h), cos(h), 0) in ENU so heading 0 points North and 90 points East.
   */
  unitModelMatrix(
    x: number,
    y: number,
    z: number,
    headingDeg: number,
    scale = 1,
    result?: Matrix4,
  ): Matrix4 {
    const C = this.Cesium;
    const h = (headingDeg * Math.PI) / 180;
    const rotZ = Math.PI * 0.5 - h;
    const cos = Math.cos(rotZ);
    const sin = Math.sin(rotZ);

    const lx = x - this.halfSize;
    const ly = y - this.halfSize;

    // Column-major 4x4 in local ENU: T(lx, ly, z) * Rz(PI - h) * S(scale)
    const localMat = new C.Matrix4(
      cos * scale, -sin * scale, 0, lx,
      sin * scale, cos * scale, 0, ly,
      0, 0, scale, z,
      0, 0, 0, 1,
    );

    return C.Matrix4.multiply(
      this.enuToFixed,
      localMat,
      result ?? new C.Matrix4(),
    );
  }

  /**
   * Build the world modelMatrix for a building GLB placed by WRP ENU transform.
   *
   * Building GLBs store vertices as right-handed glTF (lx, ly, -lz), which Cesium
   * Model converts to (-lz, lx, ly). Post-multiplying by Rz(-90 deg) recovers
   * ENU (lx, lz, ly), then scale, ENU quaternion rotation, and translation place
   * the model at its exact WRP world position and orientation.
   */
  buildingModelMatrix(
    posASL: [number, number, number],
    rotXYZW: [number, number, number, number],
    scale: [number, number, number],
    zOffset = 0,
  ): Matrix4 {
    const C = this.Cesium;
    const quat = new C.Quaternion(rotXYZW[0], rotXYZW[1], rotXYZW[2], rotXYZW[3]);
    const rotMat = C.Matrix3.fromQuaternion(quat, new C.Matrix3());
    const scaleMat = C.Matrix3.fromScale(
      new C.Cartesian3(scale[0], scale[1], scale[2]),
      new C.Matrix3(),
    );
    // Rz(-90 deg): (cx, cy, cz) -> (cy, -cx, cz)
    const rzNeg90 = new C.Matrix3(
      0, 1, 0,
      -1, 0, 0,
      0, 0, 1,
    );
    const rs = C.Matrix3.multiply(rotMat, scaleMat, new C.Matrix3());
    const basis = C.Matrix3.multiply(rs, rzNeg90, new C.Matrix3());
    const trans = new C.Cartesian3(
      posASL[0] - this.halfSize,
      posASL[1] - this.halfSize,
      posASL[2] + zOffset,
    );
    const localMat = C.Matrix4.fromRotationTranslation(basis, trans, new C.Matrix4());
    return C.Matrix4.multiply(this.enuToFixed, localMat, new C.Matrix4());
  }

  /** Build a translation-only modelMatrix for local-origin geometry (e.g. a terrain patch). */
  patchModelMatrix(originArmaX: number, originArmaY: number, originZ = 0): Matrix4 {
    const C = this.Cesium;
    const localMat = C.Matrix4.fromTranslation(
      new C.Cartesian3(originArmaX - this.halfSize, originArmaY - this.halfSize, originZ),
    );
    return C.Matrix4.multiply(this.enuToFixed, localMat, new C.Matrix4());
  }

  /**
   * Convert an Arma 3 (vectorDir, vectorUp) orientation pair into a right-handed
   * ENU quaternion [x, y, z, w] matching WRP building placements:
   *   +X = right (dir x up), +Y = forward (dir), +Z = up.
   */
  vectorDirUpToQuaternion(
    dir: [number, number, number],
    up: [number, number, number],
  ): [number, number, number, number] {
    const C = this.Cesium;
    const basis = orthonormalBasisFromDirUp(dir, up);
    // Row-major constructor for Cesium Matrix3: columns are (right, forward, up).
    const rot = new C.Matrix3(
      basis.right[0], basis.forward[0], basis.up[0],
      basis.right[1], basis.forward[1], basis.up[1],
      basis.right[2], basis.forward[2], basis.up[2],
    );
    const q = C.Quaternion.fromRotationMatrix(rot, new C.Quaternion());
    return [q.x, q.y, q.z, q.w];
  }

  /** Clamp an ArmaCoord inside [0, worldSize] x [0, worldSize]. */
  clampArma(pos: ArmaCoord): ArmaCoord {
    return [
      Math.max(0, Math.min(this.worldSize, pos[0])),
      Math.max(0, Math.min(this.worldSize, pos[1])),
    ];
  }
}

/**
 * Compute an orthonormal right-handed ENU basis from Arma (vectorDir, vectorUp).
 * Right = normalize(forward x up), Up = cross(right, forward).
 */
export function orthonormalBasisFromDirUp(
  dir: [number, number, number],
  up: [number, number, number],
): {
  right: [number, number, number];
  forward: [number, number, number];
  up: [number, number, number];
} {
  const fLen = Math.hypot(dir[0], dir[1], dir[2]);
  const fx = fLen > 1e-6 ? dir[0] / fLen : 0;
  const fy = fLen > 1e-6 ? dir[1] / fLen : 1;
  const fz = fLen > 1e-6 ? dir[2] / fLen : 0;

  const uLen = Math.hypot(up[0], up[1], up[2]);
  let ux = uLen > 1e-6 ? up[0] / uLen : 0;
  let uy = uLen > 1e-6 ? up[1] / uLen : 0;
  let uz = uLen > 1e-6 ? up[2] / uLen : 1;

  // right = forward x up
  let rx = fy * uz - fz * uy;
  let ry = fz * ux - fx * uz;
  let rz = fx * uy - fy * ux;
  let rLen = Math.hypot(rx, ry, rz);
  if (rLen < 1e-5) {
    // Degenerate parallel vectors: pick fallback perpendicular axis.
    const ax = Math.abs(fz) < 0.9 ? 0 : 1;
    const ay = 0;
    const az = Math.abs(fz) < 0.9 ? 1 : 0;
    rx = fy * az - fz * ay;
    ry = fz * ax - fx * az;
    rz = fx * ay - fy * ax;
    rLen = Math.hypot(rx, ry, rz) || 1;
  }
  rx /= rLen;
  ry /= rLen;
  rz /= rLen;

  // orthoUp = right x forward
  ux = ry * fz - rz * fy;
  uy = rz * fx - rx * fz;
  uz = rx * fy - ry * fx;

  return {
    right: [rx, ry, rz],
    forward: [fx, fy, fz],
    up: [ux, uy, uz],
  };
}
