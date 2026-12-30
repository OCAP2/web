import type { Entity3DSnapshot } from "../map3d.types";
import type { SoldierWeaponCategory } from "./soldierKit";
import { SKIP_ANIMATION_DISTANCE } from "../../utils/math";

/**
 * Local-space articulated transform for a single named glTF node (applied around
 * the node's own joint pivot in glTF coordinates: +X left, +Y up, +Z forward).
 */
export interface PartTransform {
  tx: number;
  ty: number;
  tz: number;
  /** Pitch around +X (+Y tips toward +Z: positive = nose down / forward lean / wheel roll forward). */
  rx: number;
  /** Yaw around +Y (+Z turns toward +X: positive = turn left / CCW from above). */
  ry: number;
  /** Roll around +Z (+Y tilts toward -X: positive = bank right). */
  rz: number;
  /** Uniform scale multiplier (0 hides optional effect nodes like jet afterburner when parked). */
  scale: number;
  /** Optional vertex color override [r, g, b] (0..255), e.g. glowing afterburner cone. */
  colorOverride?: [number, number, number];
}

/** Whole-body dynamic attitude offset applied after local part animations. */
export interface BodyTransform {
  ty: number;
  /** Whole-body pitch around +X (positive = nose down). */
  rx: number;
  /** Whole-body roll around +Z (positive = bank right). */
  rz: number;
}

/** Optional hierarchical parent rotation (e.g. gunBarrel mounted inside a rotating turret). */
export interface ParentJointTransform {
  pivot: [number, number, number];
  ry: number;
}

export interface EntityAnimationPose {
  body: BodyTransform;
  /** Per-node transforms keyed by glTF node name (e.g. "leftLeg", "mainRotor", "turret"). */
  parts: Record<string, PartTransform>;
  /** Optional pose model override during smooth multi-stage stance transitions (e.g. Stand -> Crouch -> Prone). */
  displayModelType?: string;
  /** Optional turret yaw parent for gunBarrel so barrel elevation + recoil follow turret heading. */
  barrelParent?: ParentJointTransform;
  /** Weapon attachment recoil & transition offset in glTF metres/radians (for modular soldiers). */
  weaponOffset?: { tx: number; ty: number; tz: number; rx: number };
  /** Extra vertical/pitch shift for torso-mounted modular kit (RTO backpack, launcher). */
  torsoOffset?: { ty: number; rx: number };
  /** 0..1 intensity of muzzle flash burst (active for ~75 ms after a shot). */
  muzzleFlash: number;
  /** Optional held grenade position in glTF metres during overhand throw wind-up/release. */
  grenadeInHand?: { tx: number; ty: number; tz: number; scale: number };
  /** 0..1 rocket launcher shoulder-equip blend (0 = slung on back, 1 = shouldered aiming forward). */
  launcherEquip?: number;
  /** Shoulder recoil kick along -Z in glTF metres when firing a rocket launcher. */
  launcherRecoilZ?: number;
  /** 0..1 front ignition flash intensity at the rocket launcher muzzle. */
  launcherMuzzleFlash?: number;
  /** 0..1 hot rear backblast flame cone intensity behind the launcher venturi. */
  backblastFlame?: number;
  /** 0..1 expanding rear backblast smoke plume intensity behind the launcher venturi. */
  backblastSmoke?: number;
  /** True while primary rifle is stowed away so the soldier holds the rocket launcher. */
  hidePrimaryWeapon?: boolean;
  /** Compact quantized hash of active animation angles so unchanged idle units skip GPU rebuilds. */
  animKey: string;
  /** True while an entity has active continuous or transient animation (rotors, recoil, stance blend). */
  active: boolean;
}

interface InternalAnimState {
  lastX: number;
  lastY: number;
  lastZ: number;
  lastDir: number;
  speedMps: number;
  forwardSpeedMps: number;
  vzMps: number;
  accelMps2: number;
  turnRateDegPerSec: number;
  /** Signed forward displacement (m) in the current tick for zero-slip wheels/stride. */
  stepHorizDist: number;
  stepFwdDist: number;
  /** Hysteresis-smoothed 0..1 infantry locomotion blend (prevents start-stop leg snap). */
  movingBlend: number;
  /** Hysteresis-smoothed helicopter airborne flag. */
  airborne: boolean;
  walkPhase: number;
  idlePhase: number;
  wheelSpinRad: number;
  mainRotorRad: number;
  tailRotorRad: number;
  propSpinRad: number;
  rotorRpm: number;
  prevModelType: string;
  stanceFrom: string;
  stanceTo: string;
  stanceElapsedSec: number;
  stanceDurationSec: number;
  lastFiredSeq: number;
  fireElapsedSec: number;
  lastGrenadeSeq: number;
  grenadeElapsedSec: number;
  lastLauncherSeq: number;
  launcherElapsedSec: number;
  turretRelYawDeg: number;
  turretPitchDeg: number;
}

const IDENTITY_BODY: BodyTransform = { ty: 0, rx: 0, rz: 0 };

const STANCE_HEIGHT_M: Record<string, number> = {
  man: 1.85,
  manStand: 1.85,
  manCrouch: 1.26,
  manProne: 0.49,
  manUnconscious: 0.47,
  manDead: 0.35,
};

const WHEEL_RADIUS_M: Record<string, number> = {
  car: 0.44,
  truck: 0.56,
  apc: 0.58,
};

const WEAPON_RECOIL_SCALE: Record<SoldierWeaponCategory, number> = {
  pistol: 0.7,
  rifle: 1.0,
  marksman: 1.45,
  mg: 1.15,
};

const TELEPORT_JUMP_M = SKIP_ANIMATION_DISTANCE;
const STANCE_STEP_DURATION_SEC = 0.62;
const STANCE_DOUBLE_STEP_DURATION_SEC = 0.96;
const FALL_DURATION_SEC = 0.68;
const MUZZLE_FLASH_DURATION_SEC = 0.08;
const RECOIL_DURATION_SEC = 0.28;
const GRENADE_THROW_DURATION_SEC = 1.15;
const LAUNCHER_ANIM_DURATION_SEC = 2.25;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(u: number): number {
  const t = clamp(u, 0, 1);
  return t * t * (3 - 2 * t);
}

function normalizeStandAlias(m: string): string {
  return m === "man" ? "manStand" : m;
}

/** Frame-rate-independent exponential smoothing factor for step `dt` and `rate` (1/s). */
function expBlend(dt: number, rate: number): number {
  return 1 - Math.exp(-dt * rate);
}

function wrapDeltaDeg(fromDeg: number, toDeg: number): number {
  let d = (toDeg - fromDeg) % 360;
  if (d > 180) d -= 360;
  if (d < -180) d += 360;
  return d;
}

function makePart(partial: Partial<PartTransform>): PartTransform {
  return {
    tx: partial.tx ?? 0,
    ty: partial.ty ?? 0,
    tz: partial.tz ?? 0,
    rx: partial.rx ?? 0,
    ry: partial.ry ?? 0,
    rz: partial.rz ?? 0,
    scale: partial.scale ?? 1,
    colorOverride: partial.colorOverride,
  };
}

/**
 * Generates a lightweight 8-triangle 3D star-burst mesh for muzzle flashes
 * (local +Z pointing out of the barrel, centred on the muzzle tip).
 */
export function buildMuzzleFlashGeometry(lengthM: number, radiusM: number): {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint16Array;
} {
  const tipZ = lengthM;
  const midZ = lengthM * 0.28;
  const r = radiusM;
  // Two orthogonal crossed diamond fins + forward spike (8 outward triangles).
  const verts = [
    // Horizontal diamond
    0, 0, 0,
    r, 0, midZ,
    0, 0, tipZ,
    -r, 0, midZ,
    // Vertical diamond
    0, r, midZ,
    0, -r, midZ,
  ];
  const triIdx = [
    0, 1, 4,
    1, 2, 4,
    2, 3, 4,
    3, 0, 4,
    0, 5, 1,
    1, 5, 2,
    2, 5, 3,
    3, 5, 0,
  ];
  const positions = new Float32Array(triIdx.length * 3);
  const normals = new Float32Array(triIdx.length * 3);
  const indices = new Uint16Array(triIdx.length);
  for (let t = 0; t < triIdx.length; t += 3) {
    const i0 = triIdx[t] * 3;
    const i1 = triIdx[t + 1] * 3;
    const i2 = triIdx[t + 2] * 3;
    const ax = verts[i0], ay = verts[i0 + 1], az = verts[i0 + 2];
    const bx = verts[i1], by = verts[i1 + 1], bz = verts[i1 + 2];
    const cx = verts[i2], cy = verts[i2 + 1], cz = verts[i2 + 2];
    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len;
    ny /= len;
    nz /= len;
    const pts = [
      [ax, ay, az],
      [bx, by, bz],
      [cx, cy, cz],
    ];
    for (let k = 0; k < 3; k++) {
      const vi = t + k;
      positions[vi * 3] = pts[k][0];
      positions[vi * 3 + 1] = pts[k][1];
      positions[vi * 3 + 2] = pts[k][2];
      normals[vi * 3] = nx;
      normals[vi * 3 + 1] = ny;
      normals[vi * 3 + 2] = nz;
      indices[vi] = vi;
    }
  }
  return { positions, normals, indices };
}

/**
 * Generates a lightweight 12-triangle cone extending backward along -Z from the
 * launcher venturi nozzle (`z = 0` to `z = -lengthM`) for rocket backblast flame/smoke.
 */
export function buildBackblastConeGeometry(
  lengthM: number,
  tipRadiusM: number,
  baseRadiusM: number,
): {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint16Array;
} {
  const segs = 6;
  const triCount = segs * 2;
  const positions = new Float32Array(triCount * 3 * 3);
  const normals = new Float32Array(triCount * 3 * 3);
  const indices = new Uint16Array(triCount * 3);
  let cursor = 0;

  const pushTri = (a: [number, number, number], b: [number, number, number], c: [number, number, number]) => {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len;
    ny /= len;
    nz /= len;
    const pts = [a, b, c];
    for (let k = 0; k < 3; k++) {
      const vi = cursor++;
      positions[vi * 3] = pts[k][0];
      positions[vi * 3 + 1] = pts[k][1];
      positions[vi * 3 + 2] = pts[k][2];
      normals[vi * 3] = nx;
      normals[vi * 3 + 1] = ny;
      normals[vi * 3 + 2] = nz;
      indices[vi] = vi;
    }
  };

  for (let i = 0; i < segs; i++) {
    const a0 = (i / segs) * Math.PI * 2;
    const a1 = ((i + 1) / segs) * Math.PI * 2;
    const c0 = Math.cos(a0), s0 = Math.sin(a0);
    const c1 = Math.cos(a1), s1 = Math.sin(a1);
    const p0: [number, number, number] = [c0 * tipRadiusM, s0 * tipRadiusM, 0];
    const p1: [number, number, number] = [c1 * tipRadiusM, s1 * tipRadiusM, 0];
    const q0: [number, number, number] = [c0 * baseRadiusM, s0 * baseRadiusM, -lengthM];
    const q1: [number, number, number] = [c1 * baseRadiusM, s1 * baseRadiusM, -lengthM];
    pushTri(p0, q0, q1);
    pushTri(p0, q1, p1);
  }

  return { positions, normals, indices };
}

/** Lightweight 8-triangle octahedron for a hand-held grenade during throw wind-up. */
export function buildGrenadeOrbGeometry(radiusM: number): {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint16Array;
} {
  const r = radiusM;
  const ry = radiusM * 1.25;
  const v: [number, number, number][] = [
    [0, ry, 0],
    [r, 0, 0],
    [0, 0, r],
    [-r, 0, 0],
    [0, 0, -r],
    [0, -ry, 0],
  ];
  const tris: [number, number, number][] = [
    [0, 2, 1], [0, 3, 2], [0, 4, 3], [0, 1, 4],
    [5, 1, 2], [5, 2, 3], [5, 3, 4], [5, 4, 1],
  ];
  const positions = new Float32Array(tris.length * 9);
  const normals = new Float32Array(tris.length * 9);
  const indices = new Uint16Array(tris.length * 3);
  for (let t = 0; t < tris.length; t++) {
    const [ia, ib, ic] = tris[t];
    const a = v[ia], b = v[ib], c = v[ic];
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len;
    ny /= len;
    nz /= len;
    const pts = [a, b, c];
    for (let k = 0; k < 3; k++) {
      const vi = t * 3 + k;
      positions[vi * 3] = pts[k][0];
      positions[vi * 3 + 1] = pts[k][1];
      positions[vi * 3 + 2] = pts[k][2];
      normals[vi * 3] = nx;
      normals[vi * 3 + 1] = ny;
      normals[vi * 3 + 2] = nz;
      indices[vi] = vi;
    }
  }
  return { positions, normals, indices };
}

/**
 * Tracks per-entity kinematics, stance transitions, weapon recoil, rotor/wheel spin,
 * turret slewing, and flight/water attitude for articulated 3D unit rendering.
 */
export class UnitAnimationTracker {
  private readonly states = new Map<number, InternalAnimState>();
  private simTimeSec = 0;
  private lastClockMs = 0;
  private anyActive = false;

  /** True if the previous step had any active continuous or transient animation. */
  hasActiveAnimations(): boolean {
    return this.anyActive;
  }

  /** Advance internal animation clock; freezes smoothly when `isPlaying` is false and transitions settle. */
  beginFrame(nowMs: number, isPlaying: boolean): number {
    let rawMs = this.lastClockMs > 0 ? nowMs - this.lastClockMs : 0;
    this.lastClockMs = nowMs;
    if (rawMs > 1000 || rawMs < 0) {
      rawMs = 0;
    } else if (rawMs > 100) {
      rawMs = 100;
    }
    const dt = isPlaying ? rawMs / 1000 : 0;
    this.simTimeSec += dt;
    this.anyActive = false;
    return dt;
  }

  /** Remove stale states for entities no longer present in the scene. */
  prune(activeIds: ReadonlySet<number>): void {
    for (const id of this.states.keys()) {
      if (!activeIds.has(id)) {
        this.states.delete(id);
      }
    }
  }

  clear(): void {
    this.states.clear();
    this.simTimeSec = 0;
    this.lastClockMs = 0;
    this.anyActive = false;
  }

  /**
   * Update kinematic state for one entity and compute its articulated animation pose.
   *
   * @param e             Interpolated 3D entity snapshot
   * @param modelType     Resolved unit model type (manStand, manCrouch, heli, tank, ...)
   * @param agl           Height above ground level in metres
   * @param dt            Simulation step in seconds (0 when paused)
   * @param turretPivot   Optional glTF turret pivot `[x, y, z]` when the model has a turret node
   */
  update(
    e: Entity3DSnapshot,
    modelType: string,
    agl: number,
    dt: number,
    turretPivot?: [number, number, number],
  ): EntityAnimationPose {
    let st = this.states.get(e.id);
    if (!st) {
      st = {
        lastX: e.x,
        lastY: e.y,
        lastZ: e.z,
        lastDir: e.direction,
        speedMps: 0,
        forwardSpeedMps: 0,
        vzMps: 0,
        accelMps2: 0,
        turnRateDegPerSec: 0,
        stepHorizDist: 0,
        stepFwdDist: 0,
        movingBlend: 0,
        airborne: modelType === "heli" && e.alive !== 0 && agl > 1.5,
        walkPhase: (Math.abs(e.id) * 1.37) % (Math.PI * 2),
        idlePhase: (Math.abs(e.id) * 0.91) % (Math.PI * 2),
        wheelSpinRad: 0,
        mainRotorRad: (Math.abs(e.id) * 0.7) % (Math.PI * 2),
        tailRotorRad: 0,
        propSpinRad: 0,
        rotorRpm: modelType === "heli" && e.alive !== 0 && agl > 1.5 ? 1 : 0,
        prevModelType: modelType,
        stanceFrom: modelType,
        stanceTo: modelType,
        stanceElapsedSec: 10,
        stanceDurationSec: 0,
        lastFiredSeq: 0,
        fireElapsedSec: 10,
        lastGrenadeSeq: 0,
        grenadeElapsedSec: 10,
        lastLauncherSeq: 0,
        launcherElapsedSec: 10,
        turretRelYawDeg: 0,
        turretPitchDeg: 0,
      };
      this.states.set(e.id, st);
    }

    // 1. Update smoothed kinematics when simulation time advances.
    st.stepHorizDist = 0;
    st.stepFwdDist = 0;
    if (dt > 1e-4) {
      const dx = e.x - st.lastX;
      const dy = e.y - st.lastY;
      const dz = e.z - st.lastZ;
      const horizDist = Math.hypot(dx, dy);

      if (horizDist > TELEPORT_JUMP_M) {
        // Seek or teleport: reset kinematics without violent pitch/bank spikes.
        st.speedMps = 0;
        st.forwardSpeedMps = 0;
        st.vzMps = 0;
        st.accelMps2 = 0;
        st.turnRateDegPerSec = 0;
        st.movingBlend = 0;
      } else {
        const dirRad = (e.direction * Math.PI) / 180;
        const fwdX = Math.sin(dirRad);
        const fwdY = Math.cos(dirRad);
        st.stepHorizDist = horizDist;
        st.stepFwdDist = dx * fwdX + dy * fwdY;

        // Prefer authoritative keyframe segment velocities from EntityCanvasLayer when
        // available so rAF scheduling jitter never causes velocity dropouts; fall back
        // to displacement/dt for standalone callers.
        const hasSegVel = e.vx !== undefined && e.vy !== undefined;
        const instSpeed = hasSegVel ? Math.hypot(e.vx!, e.vy!) : horizDist / dt;
        const instFwd = hasSegVel ? e.vx! * fwdX + e.vy! * fwdY : st.stepFwdDist / dt;
        const instVz = e.vz !== undefined ? e.vz : dz / dt;
        const instTurn =
          e.turnRateDegPerSec !== undefined
            ? e.turnRateDegPerSec
            : wrapDeltaDeg(st.lastDir, e.direction) / dt;

        const blend = expBlend(dt, 9);
        const prevFwd = st.forwardSpeedMps;
        st.speedMps += (instSpeed - st.speedMps) * blend;
        st.forwardSpeedMps += (instFwd - st.forwardSpeedMps) * blend;
        st.vzMps += (instVz - st.vzMps) * blend;
        const instAccel = (st.forwardSpeedMps - prevFwd) / dt;
        st.accelMps2 += (clamp(instAccel, -20, 20) - st.accelMps2) * expBlend(dt, 6);
        st.turnRateDegPerSec += (clamp(instTurn, -180, 180) - st.turnRateDegPerSec) * blend;
      }
      st.lastX = e.x;
      st.lastY = e.y;
      st.lastZ = e.z;
      st.lastDir = e.direction;
    }

    // 2. Detect stance / life-state transitions for smooth multi-stage morphing.
    if (st.prevModelType !== modelType) {
      const prevNorm = normalizeStandAlias(st.prevModelType);
      const nextNorm = normalizeStandAlias(modelType);
      const prevH = STANCE_HEIGHT_M[prevNorm];
      const nextH = STANCE_HEIGHT_M[nextNorm];
      if (prevH !== undefined && nextH !== undefined) {
        const isDoubleStep =
          (prevNorm === "manStand" && nextNorm === "manProne") ||
          (prevNorm === "manProne" && nextNorm === "manStand");
        const isFall = nextNorm === "manDead" || nextNorm === "manUnconscious";
        st.stanceFrom = prevNorm;
        st.stanceTo = nextNorm;
        st.stanceElapsedSec = 0;
        st.stanceDurationSec = isFall
          ? FALL_DURATION_SEC
          : isDoubleStep
            ? STANCE_DOUBLE_STEP_DURATION_SEC
            : STANCE_STEP_DURATION_SEC;
      }
      st.prevModelType = modelType;
    }

    if (st.stanceDurationSec > 0 && st.stanceElapsedSec < st.stanceDurationSec && dt > 0) {
      st.stanceElapsedSec = Math.min(st.stanceDurationSec, st.stanceElapsedSec + dt);
    }
    const stanceActive = st.stanceDurationSec > 0 && st.stanceElapsedSec < st.stanceDurationSec;
    const stanceU = stanceActive ? smoothstep(st.stanceElapsedSec / st.stanceDurationSec) : 1;

    // 3. Detect shots fired, grenade throws, and rocket launcher launches.
    const firedSeq = e.firedSeq ?? 0;
    if (firedSeq !== st.lastFiredSeq) {
      if (firedSeq > st.lastFiredSeq) {
        st.fireElapsedSec = 0;
      }
      st.lastFiredSeq = firedSeq;
    } else if (dt > 0 && st.fireElapsedSec < 10) {
      st.fireElapsedSec += dt;
    }

    const grenadeSeq = e.grenadeSeq ?? 0;
    if (grenadeSeq !== st.lastGrenadeSeq) {
      if (grenadeSeq > st.lastGrenadeSeq) {
        st.grenadeElapsedSec = 0;
      }
      st.lastGrenadeSeq = grenadeSeq;
    } else if (dt > 0 && st.grenadeElapsedSec < 10) {
      st.grenadeElapsedSec += dt;
    }

    const launcherSeq = e.launcherSeq ?? 0;
    if (launcherSeq !== st.lastLauncherSeq) {
      if (launcherSeq > st.lastLauncherSeq) {
        st.launcherElapsedSec = 0;
      }
      st.lastLauncherSeq = launcherSeq;
    } else if (dt > 0 && st.launcherElapsedSec < 10) {
      st.launcherElapsedSec += dt;
    }

    let recoil = 0;
    let muzzleFlash = 0;
    if (e.alive !== 0 && st.fireElapsedSec < RECOIL_DURATION_SEC) {
      const t = st.fireElapsedSec;
      recoil = t < 0.03 ? t / 0.03 : Math.exp(-(t - 0.03) * 14);
      if (t < MUZZLE_FLASH_DURATION_SEC) {
        muzzleFlash = 1 - t / MUZZLE_FLASH_DURATION_SEC;
      }
    }

    // 4. Dead units settle cleanly after a smooth two-phase collapse.
    if (e.alive === 0) {
      if (!stanceActive) {
        return {
          body: IDENTITY_BODY,
          parts: {},
          muzzleFlash: 0,
          animKey: "0",
          active: false,
        };
      }
      this.anyActive = true;
      const fromH = STANCE_HEIGHT_M[st.stanceFrom]!;
      const toH = STANCE_HEIGHT_M.manDead;
      const hDiff = fromH - toH;
      const firstHalf = stanceU < 0.42;
      const displayModelType = firstHalf ? st.stanceFrom : "manDead";
      const body: BodyTransform = firstHalf
        ? {
            ty: -hDiff * 0.45 * (stanceU / 0.42),
            rx: 0.72 * (stanceU / 0.42),
            rz: 0.25 * (stanceU / 0.42),
          }
        : {
            ty: hDiff * 0.35 * (1 - (stanceU - 0.42) / 0.58),
            rx: 0.26 * (1 - (stanceU - 0.42) / 0.58),
            rz: 0.14 * (1 - (stanceU - 0.42) / 0.58),
          };
      return {
        body,
        parts: {},
        displayModelType,
        muzzleFlash: 0,
        animKey: `d:${displayModelType}:${Math.round(stanceU * 40)}`,
        active: true,
      };
    }

    // 5. Soldier animations (standing, crouching, prone, unconscious).
    if (
      modelType === "man" ||
      modelType === "manStand" ||
      modelType === "manCrouch" ||
      modelType === "manProne" ||
      modelType === "manUnconscious"
    ) {
      return this.computeSoldierPose(e, modelType, st, dt, stanceActive, stanceU, recoil, muzzleFlash);
    }

    // 6. Helicopter animations.
    if (modelType === "heli") {
      return this.computeHeliPose(e, st, agl, dt, recoil, muzzleFlash);
    }

    // 7. Plane / jet animations.
    if (modelType === "plane") {
      return this.computePlanePose(e, st, agl, dt, muzzleFlash);
    }

    // 8. Wheeled vehicles (car, truck, apc) and tracked tank.
    if (modelType === "car" || modelType === "truck" || modelType === "apc" || modelType === "tank") {
      return this.computeGroundVehiclePose(e, modelType, st, dt, recoil, muzzleFlash, turretPivot);
    }

    // 9. Static weapon & mortar animations.
    if (modelType === "staticWeapon" || modelType === "staticMortar") {
      return this.computeStaticWeaponPose(e, modelType, st, dt, recoil, muzzleFlash, turretPivot);
    }

    // 10. Ship animations.
    if (modelType === "ship") {
      return this.computeShipPose(e, st, dt);
    }

    // 11. Parachute animations.
    if (modelType === "parachute") {
      return this.computeParachutePose(e, agl);
    }

    return {
      body: IDENTITY_BODY,
      parts: {},
      muzzleFlash: 0,
      animKey: "0",
      active: false,
    };
  }

  private computeSoldierPose(
    e: Entity3DSnapshot,
    modelType: string,
    st: InternalAnimState,
    dt: number,
    stanceActive: boolean,
    stanceU: number,
    recoil: number,
    muzzleFlash: number,
  ): EntityAnimationPose {
    if (modelType === "manUnconscious") {
      if (!stanceActive) {
        return {
          body: IDENTITY_BODY,
          parts: {},
          muzzleFlash: 0,
          animKey: "0",
          active: false,
        };
      }
      this.anyActive = true;
      const fromH = STANCE_HEIGHT_M[st.stanceFrom]!;
      const toH = STANCE_HEIGHT_M.manUnconscious;
      const hDiff = fromH - toH;
      const firstHalf = stanceU < 0.42;
      const displayModelType = firstHalf ? st.stanceFrom : "manUnconscious";
      const body: BodyTransform = firstHalf
        ? {
            ty: -hDiff * 0.45 * (stanceU / 0.42),
            rx: 0.58 * (stanceU / 0.42),
            rz: -0.35 * (stanceU / 0.42),
          }
        : {
            ty: hDiff * 0.32 * (1 - (stanceU - 0.42) / 0.58),
            rx: 0.22 * (1 - (stanceU - 0.42) / 0.58),
            rz: -0.18 * (1 - (stanceU - 0.42) / 0.58),
          };
      return {
        body,
        parts: {},
        displayModelType,
        muzzleFlash: 0,
        animKey: `u:${displayModelType}:${Math.round(stanceU * 40)}`,
        active: true,
      };
    }

    // Smooth multi-stage stance morph: hold outgoing pose while bending/lowering to the
    // midpoint height, pass through manCrouch on Stand <-> Prone, then settle seamlessly.
    let displayModelType = normalizeStandAlias(modelType);
    let stanceBodyTy = 0;
    let stanceBodyRx = 0;
    let stanceTorsoRx = 0;
    let stanceLegBend = 0;
    let stanceWeaponTy = 0;

    if (stanceActive) {
      const from = st.stanceFrom;
      const to = st.stanceTo;
      const isDoubleStep =
        (from === "manStand" && to === "manProne") ||
        (from === "manProne" && to === "manStand");

      let segFrom = from;
      let segTo = to;
      let segU = stanceU;
      if (isDoubleStep) {
        if (stanceU < 0.5) {
          segFrom = from;
          segTo = "manCrouch";
          segU = smoothstep(stanceU * 2);
        } else {
          segFrom = "manCrouch";
          segTo = to;
          segU = smoothstep((stanceU - 0.5) * 2);
        }
      }

      const hFrom = STANCE_HEIGHT_M[segFrom]!;
      const hTo = STANCE_HEIGHT_M[segTo]!;
      const hDelta = hFrom - hTo; // positive = going lower, negative = rising up
      const dirSign = hDelta >= 0 ? 1 : -1;

      if (segU < 0.48) {
        // Phase 1: outgoing mesh lowers/rises and leans halfway toward target silhouette.
        displayModelType = segFrom;
        const k = smoothstep(segU / 0.48);
        stanceBodyTy = -hDelta * 0.46 * k;
        stanceBodyRx = dirSign * 0.26 * k;
        stanceTorsoRx = dirSign * 0.2 * k;
        stanceLegBend = dirSign * 0.34 * k;
        stanceWeaponTy = -hDelta * 0.08 * k;
      } else {
        // Phase 2: target mesh takes over at matching midpoint height and glides to rest.
        displayModelType = segTo;
        const rem = 1 - smoothstep((segU - 0.48) / 0.52);
        stanceBodyTy = hDelta * 0.42 * rem;
        stanceBodyRx = dirSign * 0.22 * rem;
        stanceTorsoRx = dirSign * 0.16 * rem;
        stanceLegBend = dirSign * 0.26 * rem;
        stanceWeaponTy = hDelta * 0.06 * rem;
      }
    }

    const isProne = displayModelType === "manProne";
    const isCrouch = displayModelType === "manCrouch";
    // Hysteresis prevents brief micro-pauses from dropping the walk cycle into idle.
    const startThresh = st.movingBlend > 0.15 ? 0.1 : 0.22;
    const rawTargetMove = clamp((st.speedMps - startThresh) / 1.15, 0, 1);
    if (dt > 0) {
      const rate = rawTargetMove >= st.movingBlend ? 12 : 4.5;
      st.movingBlend += (rawTargetMove - st.movingBlend) * expBlend(dt, rate);
      if (st.movingBlend < 0.005 && rawTargetMove === 0) {
        st.movingBlend = 0;
      }
      if (st.movingBlend > 0.01) {
        // Distance-driven stride prevents foot sliding and eliminates phase reversal.
        const strideLen = isProne
          ? 0.72
          : isCrouch
            ? 1.15 + clamp(st.speedMps, 0, 4.5) * 0.08
            : 1.4 + clamp(st.speedMps, 0, 6.5) * 0.12;
        const travel = st.stepHorizDist > 1e-5 ? st.stepHorizDist : st.speedMps * dt;
        st.walkPhase = (st.walkPhase + (travel / strideLen) * Math.PI * 2) % (Math.PI * 2);
      }
      st.idlePhase = (st.idlePhase + dt * 1.9) % (Math.PI * 2);
    }
    const movingFactor = st.movingBlend;

    // Shared grenade throw animation (frag, flash/stun, and smoke grenades).
    const grenadeActive = st.grenadeElapsedSec < GRENADE_THROW_DURATION_SEC;
    let throwArmRx = 0;
    let throwArmRy = 0;
    let throwArmTy = 0;
    let throwLeftArmRx = 0;
    let throwTorsoRy = 0;
    let throwTorsoRx = 0;
    let throwWeaponTx = 0;
    let throwWeaponTy = 0;
    let throwWeaponRx = 0;
    let grenadeInHand: { tx: number; ty: number; tz: number; scale: number } | undefined;

    if (grenadeActive) {
      const gt = st.grenadeElapsedSec;
      const windUp = smoothstep(gt / 0.34);
      const release = smoothstep((gt - 0.34) / 0.22);
      const recover = smoothstep((gt - 0.56) / (GRENADE_THROW_DURATION_SEC - 0.56));
      const invRec = 1 - recover;
      // Right arm raises high/back during wind-up (-1.85 rad), then whips forward (+1.05 rad).
      throwArmRx = (-1.85 * windUp + 2.9 * release) * invRec;
      throwArmRy = (-0.36 * windUp + 0.54 * release) * invRec;
      throwArmTy = 0.06 * windUp * invRec;
      throwLeftArmRx = -0.55 * windUp * invRec;
      throwTorsoRy = (-0.42 * windUp + 0.76 * release) * invRec;
      throwTorsoRx = (-0.14 * windUp + 0.38 * release) * invRec;
      const dip = windUp * invRec;
      throwWeaponTx = 0.1 * dip;
      throwWeaponTy = -0.15 * dip;
      throwWeaponRx = 0.48 * dip;
      // Visible grenade orb in right hand during wind-up up to release point (0.06..0.46s).
      if (gt >= 0.05 && gt <= 0.47) {
        const handY = isProne ? 0.46 : isCrouch ? 1.18 : 1.72;
        const arc = (gt - 0.05) / 0.42;
        grenadeInHand = {
          tx: -0.26,
          ty: handY + Math.sin(arc * Math.PI) * 0.22,
          tz: -0.22 + arc * 0.72,
          scale: 1,
        };
      }
    }

    // Rocket launcher switch -> aim -> fire + backblast -> switch back to primary weapon.
    const launcherActive = st.launcherElapsedSec < LAUNCHER_ANIM_DURATION_SEC;
    let launcherEquip = 0;
    let launcherRecoilZ = 0;
    let launcherMuzzleFlash = 0;
    let backblastFlame = 0;
    let backblastSmoke = 0;
    let launcherArmRx = 0;
    let launcherTorsoRx = 0;

    if (launcherActive) {
      const lt = st.launcherElapsedSec;
      if (lt < 0.42) {
        launcherEquip = smoothstep(lt / 0.42);
      } else if (lt < 1.60) {
        launcherEquip = 1;
      } else {
        launcherEquip = 1 - smoothstep((lt - 1.60) / (LAUNCHER_ANIM_DURATION_SEC - 1.60));
      }

      if (lt >= 0.46) {
        const ft = lt - 0.46;
        if (ft < 0.48) {
          const kick = ft < 0.05 ? ft / 0.05 : Math.exp(-(ft - 0.05) * 8.5);
          launcherRecoilZ = -0.18 * kick;
          launcherTorsoRx = -0.2 * kick;
        }
        if (ft < 0.20) {
          launcherMuzzleFlash = 1 - ft / 0.20;
        }
        if (ft < 0.28) {
          backblastFlame = 1 - ft / 0.28;
        }
        if (ft < 0.75) {
          backblastSmoke = 1 - ft / 0.75;
        }
      }
      launcherArmRx = -0.92 * launcherEquip;
      launcherTorsoRx += 0.07 * launcherEquip;
    }
    const hidePrimaryWeapon = launcherEquip > 0.46;

    const weapMult = WEAPON_RECOIL_SCALE[e.weaponKind ?? "rifle"];
    const recoilKickZ = hidePrimaryWeapon ? 0 : -0.075 * recoil * weapMult;
    const recoilPitchX = hidePrimaryWeapon ? 0 : -0.14 * recoil * weapMult;
    const sinW = Math.sin(st.walkPhase);
    const absSinW = Math.abs(sinW);
    const breathY = movingFactor > 0.01 ? 0 : Math.sin(st.idlePhase) * 0.008;

    const parts: Record<string, PartTransform> = {};
    let torsoTy = breathY;
    let torsoRx = recoilPitchX * 0.35 + stanceTorsoRx + throwTorsoRx + launcherTorsoRx;
    const torsoRy = throwTorsoRy;

    if (isProne) {
      const crawlAmp = movingFactor;
      parts.leftLeg = makePart({ ry: sinW * 0.18 * crawlAmp, tz: sinW * 0.04 * crawlAmp });
      parts.rightLeg = makePart({ ry: -sinW * 0.18 * crawlAmp, tz: -sinW * 0.04 * crawlAmp });
      parts.leftArm = makePart({
        tz: sinW * 0.07 * crawlAmp + recoilKickZ * 0.5,
        rx: throwLeftArmRx * 0.5 + launcherArmRx * 0.35,
      });
      parts.rightArm = makePart({
        tz: -sinW * 0.07 * crawlAmp + recoilKickZ * 0.6,
        rx: recoilPitchX * 0.5 + throwArmRx * 0.65 + launcherArmRx * 0.4,
        ry: throwArmRy * 0.6,
      });
      parts.torso = makePart({ ty: torsoTy, rx: torsoRx, ry: torsoRy, rz: sinW * 0.06 * crawlAmp });
    } else {
      const crouchScale = isCrouch ? 0.65 : 1.0;
      const legAmp = (0.30 + clamp(st.speedMps, 0, 6.5) * 0.085) * crouchScale * movingFactor;
      const stride = sinW * legAmp;
      const leanForward = clamp(st.speedMps / 6.0, 0, 1) * (isCrouch ? 0.16 : 0.12) * movingFactor;
      torsoTy = absSinW * 0.045 * crouchScale * movingFactor + breathY;
      torsoRx = leanForward + recoilPitchX * 0.35 + stanceTorsoRx + throwTorsoRx + launcherTorsoRx;
      const torsoRz = sinW * 0.03 * movingFactor;

      parts.leftLeg = makePart({ rx: stride + stanceLegBend });
      parts.rightLeg = makePart({ rx: -stride - stanceLegBend * 0.5 });
      parts.leftArm = makePart({
        ty: torsoTy,
        rx: -stride * 0.28 + recoilPitchX * 0.5 + throwLeftArmRx + launcherArmRx * 0.85,
        tz: recoilKickZ * 0.5,
      });
      parts.rightArm = makePart({
        ty: torsoTy + throwArmTy,
        rx: stride * 0.24 + recoilPitchX * 0.65 + throwArmRx + launcherArmRx,
        ry: throwArmRy,
        tz: recoilKickZ * 0.65,
      });
      parts.torso = makePart({ ty: torsoTy, rx: torsoRx, ry: torsoRy, rz: torsoRz });
    }

    const stowDrop = launcherActive && !hidePrimaryWeapon ? launcherEquip * 2.1 : 0;
    const weaponOffset = {
      tx: throwWeaponTx,
      ty: torsoTy + (isProne ? 0 : 0.015 * absSinW * movingFactor) + stanceWeaponTy + throwWeaponTy - stowDrop * 0.22,
      tz: recoilKickZ - stowDrop * 0.12,
      rx: recoilPitchX + (isProne ? 0 : torsoRx * 0.35) + throwWeaponRx + stowDrop * 0.85,
    };
    const active =
      movingFactor > 0.01 ||
      stanceActive ||
      recoil > 0.01 ||
      grenadeActive ||
      launcherActive;
    if (active) {
      this.anyActive = true;
    }

    const animKey = active
      ? `s:${displayModelType}:${Math.round(st.walkPhase * 40)}:${Math.round(movingFactor * 40)}:` +
        `${stanceActive ? Math.round(stanceU * 40) : 0}:${Math.round(recoil * 40)}:` +
        `${grenadeActive ? Math.round(st.grenadeElapsedSec * 30) : 0}:` +
        `${launcherActive ? Math.round(st.launcherElapsedSec * 30) : 0}:` +
        `${muzzleFlash > 0 ? 1 : 0}`
      : `s:${displayModelType}:0`;
    return {
      body: { ty: stanceBodyTy, rx: stanceBodyRx, rz: 0 },
      parts,
      displayModelType,
      weaponOffset,
      torsoOffset: { ty: torsoTy, rx: torsoRx },
      muzzleFlash: hidePrimaryWeapon ? 0 : muzzleFlash,
      grenadeInHand,
      launcherEquip,
      launcherRecoilZ,
      launcherMuzzleFlash,
      backblastFlame,
      backblastSmoke,
      hidePrimaryWeapon,
      animKey,
      active,
    };
  }

  private computeHeliPose(
    e: Entity3DSnapshot,
    st: InternalAnimState,
    agl: number,
    dt: number,
    recoil: number,
    muzzleFlash: number,
  ): EntityAnimationPose {
    // Hysteresis prevents ground-hover AGL chatter around 1.5 m from toggling pitch/bank.
    if (st.airborne) {
      if (agl < 1.0) st.airborne = false;
    } else if (agl > 1.8) {
      st.airborne = true;
    }
    const airborne = st.airborne;
    const crewed = (e.crew?.count ?? 0) > 0;
    const engineActive = airborne || st.speedMps > 0.6 || e.engineOn === true || crewed;
    const targetRpm = airborne || st.speedMps > 1.0 ? 1.0 : engineActive ? 0.38 : 0.0;

    if (dt > 0) {
      st.rotorRpm += (targetRpm - st.rotorRpm) * expBlend(dt, 2.2);
      st.mainRotorRad = (st.mainRotorRad + dt * 15.0 * st.rotorRpm) % (Math.PI * 2);
      st.tailRotorRad = (st.tailRotorRad + dt * 28.0 * st.rotorRpm) % (Math.PI * 2);
    }

    const pitchForward = airborne
      ? clamp(st.forwardSpeedMps * 0.0085 + st.accelMps2 * 0.012, -0.22, 0.32)
      : 0;
    const bankRoll = airborne
      ? clamp(((st.turnRateDegPerSec * Math.PI) / 180) * clamp(st.speedMps / 16, 0.25, 1.1) * 0.55, -0.45, 0.45)
      : 0;
    const hoverBob = airborne
      ? Math.sin(this.simTimeSec * 2.1 + e.id) * 0.12 * (1 - clamp(st.speedMps / 12, 0, 1))
      : 0;

    const parts: Record<string, PartTransform> = {
      mainRotor: makePart({ ry: st.mainRotorRad }),
      tailRotor: makePart({ rx: st.tailRotorRad }),
    };

    const active = st.rotorRpm > 0.02 || airborne || recoil > 0.01;
    if (active) this.anyActive = true;

    return {
      body: { ty: hoverBob, rx: pitchForward - recoil * 0.02, rz: bankRoll },
      parts,
      muzzleFlash,
      animKey:
        `h:${Math.round(st.mainRotorRad * 20)}:${Math.round(st.tailRotorRad * 20)}:` +
        `${Math.round(pitchForward * 60)}:${Math.round(bankRoll * 60)}:` +
        `${Math.round(hoverBob * 30)}:${muzzleFlash > 0 ? 1 : 0}`,
      active,
    };
  }

  private computePlanePose(
    e: Entity3DSnapshot,
    st: InternalAnimState,
    agl: number,
    dt: number,
    muzzleFlash: number,
  ): EntityAnimationPose {
    const airborne = agl > 2.0;
    const fast = airborne || st.speedMps > 10 || e.engineOn === true;
    const climbPitch = airborne
      ? clamp(-Math.atan2(st.vzMps, Math.max(15, st.speedMps)), -0.55, 0.55)
      : 0;
    const bankRoll = airborne
      ? clamp(((st.turnRateDegPerSec * Math.PI) / 180) * clamp(st.speedMps / 25, 0.35, 1.3) * 0.95, -0.78, 0.78)
      : 0;

    // Flame cone extends forward (+Z) from nozzle exit, so keep scale <= 1 and pulse glow color.
    const pulse = 0.5 + 0.5 * Math.sin(this.simTimeSec * 36 + e.id);
    const burnerScale = fast ? 0.85 + 0.15 * pulse : 0;

    const parts: Record<string, PartTransform> = {
      afterburner: makePart({
        scale: burnerScale,
        colorOverride: [255, Math.round(165 + 60 * pulse), Math.round(45 + 50 * pulse)],
      }),
    };

    const active = fast || (dt > 0 && st.speedMps > 0.5);
    if (active) this.anyActive = true;

    return {
      body: { ty: 0, rx: climbPitch, rz: bankRoll },
      parts,
      muzzleFlash,
      animKey:
        `p:${Math.round(climbPitch * 40)}:${Math.round(bankRoll * 40)}:` +
        `${Math.round(burnerScale * 15)}:${muzzleFlash > 0 ? 1 : 0}`,
      active,
    };
  }

  private computeGroundVehiclePose(
    e: Entity3DSnapshot,
    modelType: "car" | "truck" | "apc" | "tank",
    st: InternalAnimState,
    dt: number,
    recoil: number,
    muzzleFlash: number,
    turretPivot?: [number, number, number],
  ): EntityAnimationPose {
    const wheelR = WHEEL_RADIUS_M[modelType];
    if (dt > 0 && wheelR && Math.abs(st.stepFwdDist) > 1e-5) {
      // Signed displacement locks wheel roll to actual travel (stops immediately when halted).
      st.wheelSpinRad = (st.wheelSpinRad + st.stepFwdDist / wheelR) % (Math.PI * 2);
    }

    // Track already-interpolated recorded turretAzimuth/turretElevation directly (no
    // double-smoothing lag); slew smoothly only when falling back to discrete firedBearing.
    const hasRecordedAz = e.turretAzimuth !== undefined;
    const desiredAz = hasRecordedAz ? e.turretAzimuth : st.fireElapsedSec < 4.0 ? e.firedBearing : undefined;
    const targetRelYaw = desiredAz !== undefined ? wrapDeltaDeg(e.direction, desiredAz) : 0;
    const targetPitch = e.turretElevation ?? 0;
    if (hasRecordedAz) {
      st.turretRelYawDeg = targetRelYaw;
      st.turretPitchDeg = targetPitch;
    } else if (dt > 0) {
      const slew = expBlend(dt, 6);
      st.turretRelYawDeg += wrapDeltaDeg(st.turretRelYawDeg, targetRelYaw) * slew;
      st.turretPitchDeg += (targetPitch - st.turretPitchDeg) * slew;
    } else if (desiredAz !== undefined) {
      st.turretRelYawDeg = targetRelYaw;
      st.turretPitchDeg = targetPitch;
    }

    const steerRad = clamp(-((st.turnRateDegPerSec * Math.PI) / 180) * 0.45, -0.5, 0.5);
    const moveFactor = clamp(st.speedMps / 8, 0, 1);
    const drivePitch = clamp(-st.accelMps2 * 0.01, -0.05, 0.05);
    const turnRoll = clamp(-((st.turnRateDegPerSec * Math.PI) / 180) * moveFactor * 0.16, -0.1, 0.1);
    const roadBounce = Math.sin(st.wheelSpinRad * 2) * 0.014 * moveFactor;

    const turretYawRad = -(st.turretRelYawDeg * Math.PI) / 180;
    const barrelPitchRad = -(clamp(st.turretPitchDeg, -12, 45) * Math.PI) / 180;
    const recoilDist = modelType === "tank" ? 0.42 : 0.22;
    const recoilRock = (modelType === "tank" ? 0.05 : 0.025) * recoil;
    const recoilPitch = -recoilRock * Math.cos(turretYawRad);
    const recoilRoll = recoilRock * Math.sin(turretYawRad);

    const parts: Record<string, PartTransform> = {};
    if (wheelR) {
      const frontWheel = makePart({ rx: st.wheelSpinRad, ry: steerRad });
      const rearWheel = makePart({ rx: st.wheelSpinRad });
      parts.wheelFL = frontWheel;
      parts.wheelFR = frontWheel;
      parts.wheelML = rearWheel;
      parts.wheelMR = rearWheel;
      parts.wheelM2L = rearWheel;
      parts.wheelM2R = rearWheel;
      parts.wheelRL = rearWheel;
      parts.wheelRR = rearWheel;
    }

    let barrelParent: ParentJointTransform | undefined;
    if (modelType === "tank" || modelType === "apc") {
      parts.turret = makePart({ ry: turretYawRad });
      parts.gunBarrel = makePart({
        rx: barrelPitchRad,
        tz: -recoilDist * recoil,
      });
      if (turretPivot) {
        barrelParent = { pivot: turretPivot, ry: turretYawRad };
      }
    }

    const active =
      st.speedMps > 0.15 ||
      recoil > 0.01 ||
      Math.abs(wrapDeltaDeg(st.turretRelYawDeg, targetRelYaw)) > 0.5 ||
      Math.abs(st.turretPitchDeg - targetPitch) > 0.3;
    if (active) this.anyActive = true;

    return {
      body: {
        ty: roadBounce,
        rx: drivePitch + recoilPitch,
        rz: turnRoll + recoilRoll,
      },
      parts,
      barrelParent,
      muzzleFlash,
      animKey:
        `v:${Math.round(st.wheelSpinRad * 20)}:${Math.round(steerRad * 25)}:` +
        `${Math.round(st.turretRelYawDeg * 4)}:${Math.round(st.turretPitchDeg * 4)}:` +
        `${Math.round(recoil * 30)}:${muzzleFlash > 0 ? 1 : 0}`,
      active,
    };
  }

  private computeStaticWeaponPose(
    e: Entity3DSnapshot,
    modelType: "staticWeapon" | "staticMortar",
    st: InternalAnimState,
    dt: number,
    recoil: number,
    muzzleFlash: number,
    turretPivot?: [number, number, number],
  ): EntityAnimationPose {
    const hasRecordedAz = e.turretAzimuth !== undefined;
    const desiredAz = hasRecordedAz ? e.turretAzimuth : st.fireElapsedSec < 5.0 ? e.firedBearing : undefined;
    const targetRelYaw = desiredAz !== undefined ? wrapDeltaDeg(e.direction, desiredAz) : 0;
    const targetPitch = e.turretElevation ?? 0;
    if (hasRecordedAz) {
      st.turretRelYawDeg = targetRelYaw;
      st.turretPitchDeg = targetPitch;
    } else if (dt > 0) {
      const slew = expBlend(dt, 8);
      st.turretRelYawDeg += wrapDeltaDeg(st.turretRelYawDeg, targetRelYaw) * slew;
      st.turretPitchDeg += (targetPitch - st.turretPitchDeg) * slew;
    } else if (desiredAz !== undefined) {
      st.turretRelYawDeg = targetRelYaw;
      st.turretPitchDeg = targetPitch;
    }

    const turretYawRad = -(st.turretRelYawDeg * Math.PI) / 180;
    const barrelPitchRad = -(clamp(st.turretPitchDeg, -15, 65) * Math.PI) / 180;
    const isMortar = modelType === "staticMortar";
    const recoilDist = isMortar ? 0.16 : 0.12;
    const parts: Record<string, PartTransform> = {
      turret: makePart({ ry: turretYawRad }),
      gunBarrel: makePart({
        rx: barrelPitchRad - recoil * 0.06,
        // staticMortar has [base, gunBarrel] with no turret node, so apply yaw directly.
        ry: isMortar ? turretYawRad : 0,
        tz: isMortar ? 0 : -recoilDist * recoil,
        ty: isMortar ? -recoilDist * recoil : 0,
      }),
    };

    const active =
      recoil > 0.01 ||
      Math.abs(wrapDeltaDeg(st.turretRelYawDeg, targetRelYaw)) > 0.5 ||
      Math.abs(st.turretPitchDeg - targetPitch) > 0.3;
    if (active) this.anyActive = true;

    return {
      body: IDENTITY_BODY,
      parts,
      barrelParent: turretPivot ? { pivot: turretPivot, ry: turretYawRad } : undefined,
      muzzleFlash,
      animKey: `w:${Math.round(st.turretRelYawDeg * 4)}:${Math.round(st.turretPitchDeg * 4)}:${Math.round(recoil * 30)}:${muzzleFlash > 0 ? 1 : 0}`,
      active,
    };
  }

  private computeShipPose(
    e: Entity3DSnapshot,
    st: InternalAnimState,
    dt: number,
  ): EntityAnimationPose {
    if (dt > 0) {
      const propRate = st.speedMps > 0.3 ? 10 + st.speedMps * 2.5 : e.engineOn ? 3.5 : 0;
      st.propSpinRad = (st.propSpinRad + dt * propRate) % (Math.PI * 2);
    }

    const phase = this.simTimeSec + e.id * 1.13;
    const waveHeave = Math.sin(phase * 1.6) * 0.06;
    const wavePitch = Math.sin(phase * 1.3) * 0.032 - clamp(st.forwardSpeedMps / 15, 0, 1) * 0.085;
    const waveRoll =
      Math.sin(phase * 1.7 + 0.8) * 0.045 +
      clamp(((st.turnRateDegPerSec * Math.PI) / 180) * 0.3, -0.18, 0.18);

    this.anyActive = true;

    return {
      body: { ty: waveHeave, rx: wavePitch, rz: waveRoll },
      parts: {
        propeller: makePart({ rz: st.propSpinRad }),
      },
      muzzleFlash: 0,
      animKey: `b:${Math.round(wavePitch * 40)}:${Math.round(waveRoll * 40)}:${Math.round(st.propSpinRad * 8)}`,
      active: true,
    };
  }

  private computeParachutePose(
    e: Entity3DSnapshot,
    agl: number,
  ): EntityAnimationPose {
    const airborne = agl > 1.5;
    if (!airborne) {
      return {
        body: IDENTITY_BODY,
        parts: {},
        muzzleFlash: 0,
        animKey: "0",
        active: false,
      };
    }

    const phase = this.simTimeSec + e.id * 0.77;
    const swayRoll = Math.sin(phase * 1.65) * 0.14;
    const swayPitch = Math.cos(phase * 1.25) * 0.07;
    this.anyActive = true;

    return {
      body: { ty: 0, rx: swayPitch, rz: swayRoll },
      parts: {
        canopy: makePart({ rz: -swayRoll * 0.25 }),
      },
      muzzleFlash: 0,
      animKey: `c:${Math.round(swayRoll * 30)}:${Math.round(swayPitch * 30)}`,
      active: true,
    };
  }
}
