import type { CesiumModule } from "./cesiumLoader";
import type {
  Billboard,
  BillboardCollection,
  Color,
  Label,
  LabelCollection,
  Primitive,
  Scene,
} from "cesium";
import { basePath } from "../../data/basePath";
import { SIDE_COLORS_BRIGHT, SIDE_COLORS_DARK } from "../../config/sideColors";
import type { Side } from "../../data/types";
import type { CanvasIconCache } from "../leaflet/canvasIcons";
import { resolveVariant } from "../leaflet/canvasIcons";
import type { Entity3DSnapshot } from "../map3d.types";
import type { LocalWorldFrame } from "./coordinates";
import type { CesiumTerrainManager } from "./terrain";
import { createSurfaceAppearance } from "./surfaceAppearance";
import { normalizeStance, type SoldierWeaponCategory } from "./soldierKit";
import { VEHICLE_CREW_ROLE_LABELS } from "../vehicleCrewRole";
import {
  buildBackblastConeGeometry,
  buildGrenadeOrbGeometry,
  buildMuzzleFlashGeometry,
  UnitAnimationTracker,
  type BodyTransform,
  type ParentJointTransform,
  type PartTransform,
} from "./unitAnimations";

/** Entity types & pose variants backed by shared low-poly GLB silhouettes. */
export const UNIT_MODEL_TYPES = [
  "man",
  "manStand",
  "manCrouch",
  "manProne",
  "manUnconscious",
  "manDead",
  "car",
  "truck",
  "apc",
  "tank",
  "staticWeapon",
  "staticMortar",
  "heli",
  "plane",
  "ship",
  "parachute",
] as const;

export type UnitModelType = (typeof UNIT_MODEL_TYPES)[number];

export type ModularKitAsset =
  | "weaponPistol"
  | "weaponRifle"
  | "weaponMarksman"
  | "weaponMg"
  | "kitRtoBackpack"
  | "kitLauncher";

type UnitAssetName = UnitModelType | ModularKitAsset;

type ModularSoldierPose = "manStand" | "manCrouch" | "manProne";

interface SocketSpec {
  x: number;
  y: number;
  z: number;
  pitchDeg: number;
}

/**
 * Verified attachment sockets from scripts/generate-unit-models.mjs (glTF metres,
 * +Y up, +Z forward, +X left; pitchDeg rotates around +X tipping +Y toward +Z).
 */
const SOLDIER_SOCKETS: Record<
  ModularSoldierPose,
  { weapon: SocketSpec; rto: SocketSpec; launcher: SocketSpec }
> = {
  manStand: {
    weapon: { x: -0.069, y: 1.365, z: 0.228, pitchDeg: 0 },
    rto: { x: 0.046, y: 1.32, z: -0.364, pitchDeg: 0 },
    launcher: { x: 0.046, y: 1.2, z: -0.536, pitchDeg: 0 },
  },
  manCrouch: {
    weapon: { x: -0.069, y: 0.811, z: 0.283, pitchDeg: 0 },
    rto: { x: 0.046, y: 0.773, z: -0.328, pitchDeg: 12 },
    launcher: { x: 0.046, y: 0.692, z: -0.521, pitchDeg: 12 },
  },
  manProne: {
    weapon: { x: -0.173, y: 0.212, z: 0.651, pitchDeg: 0 },
    rto: { x: 0.007, y: 0.323, z: 0.17, pitchDeg: 84 },
    launcher: { x: 0.007, y: 0.482, z: 0.033, pitchDeg: 84 },
  },
};

const WEAPON_ASSET_BY_CATEGORY: Record<SoldierWeaponCategory, ModularKitAsset> = {
  pistol: "weaponPistol",
  rifle: "weaponRifle",
  marksman: "weaponMarksman",
  mg: "weaponMg",
};

/** Verified barrel muzzle tips from scripts/generate-unit-models.mjs (weapon-local glTF metres). */
const WEAPON_MUZZLE_TIPS: Record<SoldierWeaponCategory, [number, number, number]> = {
  pistol: [0, 0.082, 0.345],
  rifle: [0, 0.06, 0.85],
  marksman: [0, 0.06, 1.18],
  mg: [0, 0.062, 1.08],
};

const SOLDIER_MUZZLE_FLASH = buildMuzzleFlashGeometry(0.24, 0.075);
const VEHICLE_MUZZLE_FLASH = buildMuzzleFlashGeometry(0.68, 0.22);
const LAUNCHER_BACKBLAST_FLAME = buildBackblastConeGeometry(1.45, 0.08, 0.34);
const LAUNCHER_BACKBLAST_SMOKE = buildBackblastConeGeometry(2.45, 0.14, 0.62);
const SOLDIER_GRENADE_ORB = buildGrenadeOrbGeometry(0.065);

/** Right-shoulder aiming sockets for kitLauncher.glb when firing (+Z forward, -X right). */
const LAUNCHER_SHOULDER_SOCKETS: Record<ModularSoldierPose, { x: number; y: number; z: number }> = {
  manStand: { x: -0.22, y: 1.48, z: 0.08 },
  manCrouch: { x: -0.22, y: 0.94, z: 0.14 },
  manProne: { x: -0.24, y: 0.34, z: 0.25 },
};
const LAUNCHER_AIM_RX = Math.PI * 0.5;
const LAUNCHER_AIM_RY = (32 * Math.PI) / 180;

const UNIT_MODEL_SET = new Set<string>(UNIT_MODEL_TYPES);
const AIRBORNE_TYPES = new Set(["heli", "plane", "parachute"]);

/**
 * Effective visual switching radius (metres) used for projected-pixel LOD
 * transitions. Smaller assets use a generous floor so soldiers, mortars, and
 * static weapons remain visible as 3D models at normal mid-range zoom (~400m)
 * instead of disappearing into icons unless zoomed right onto the street.
 */
const UNIT_VISUAL_RADIUS_M: Record<UnitModelType, number> = {
  man: 3.4,
  manStand: 3.4,
  manCrouch: 3.4,
  manProne: 3.4,
  manUnconscious: 3.4,
  manDead: 3.4,
  car: 4.2,
  truck: 5.0,
  apc: 5.0,
  tank: 5.6,
  staticWeapon: 3.6,
  staticMortar: 3.6,
  heli: 7.0,
  plane: 8.5,
  ship: 6.0,
  parachute: 4.2,
};

/** Max mid-range tactical scale boost per category (1.0x up close <= 55m). */
const UNIT_MAX_DISTANCE_SCALE: Record<UnitModelType, number> = {
  man: 2.4,
  manStand: 2.4,
  manCrouch: 2.4,
  manProne: 2.4,
  manUnconscious: 2.4,
  manDead: 2.4,
  staticWeapon: 2.3,
  staticMortar: 2.4,
  car: 1.45,
  truck: 1.3,
  apc: 1.3,
  tank: 1.25,
  heli: 1.25,
  plane: 1.25,
  ship: 1.25,
  parachute: 1.5,
};

/** Approximate base pick sphere [centerZ, radius] in local metres (scaled by unit distance scale). */
const UNIT_PICK_SPHERE: Record<UnitModelType, [number, number]> = {
  man: [1.0, 1.05],
  manStand: [1.0, 1.05],
  manCrouch: [0.7, 0.95],
  manProne: [0.35, 1.05],
  manUnconscious: [0.3, 0.95],
  manDead: [0.25, 0.95],
  staticWeapon: [1.0, 1.4],
  staticMortar: [0.8, 1.2],
  car: [1.1, 2.5],
  truck: [1.6, 3.6],
  apc: [1.5, 3.6],
  tank: [1.6, 4.2],
  heli: [2.0, 5.5],
  plane: [2.2, 6.5],
  ship: [1.5, 4.5],
  parachute: [2.5, 2.8],
};

/**
 * Arma 3 / 2D OCAP faction colors for alive 3D unit models (matches `SIDE_COLORS_DARK`
 * for combat/civilian sides and `internal/server/marker.go` SVG markers so 2D icons and
 * 3D models never disagree; `VIRTUAL` intentionally uses `SIDE_COLORS_BRIGHT.VIRTUAL`
 * `#c9a227` to match `marker.go`'s `virtual`/`zeus`/`logic` color rather than `#8a7018`).
 */
const ARMA_MODEL_SIDE_HEX: Record<Side, string> = {
  WEST: SIDE_COLORS_DARK.WEST,
  EAST: SIDE_COLORS_DARK.EAST,
  GUER: SIDE_COLORS_DARK.GUER,
  CIV: SIDE_COLORS_DARK.CIV,
  VIRTUAL: SIDE_COLORS_BRIGHT.VIRTUAL,
};

/** Bright side colors kept for legible 3D text labels and airborne drop-lines over dark terrain. */
const SIDE_LABEL_HEX: Record<Side, string> = {
  WEST: "#00a8ff",
  EAST: "#ff3333",
  GUER: "#00cc44",
  CIV: "#c940ff",
  VIRTUAL: SIDE_COLORS_BRIGHT.VIRTUAL,
};

const DEAD_UNIT_HEX = "#3a4046";
const EMPTY_VEHICLE_HEX = "#6e7681";
const UNCONSCIOUS_HEX = "#ffa81a";
const HIT_FLASH_HEX = "#ffe066";

/**
 * Resolve the 3D model tint color for a unit or vehicle:
 * - Dead (`alive === 0`) is always neutral dark charcoal grey (matches 2D black/grey dead icons,
 *   never tinted by faction side so dead OPFOR bodies do not look alive/wounded).
 * - Hit flash (`hitActive && alive !== 0`) highlights active hits.
 * - Unconscious (`alive === 2`) uses OCAP/Arma amber (`#ffa81a`).
 * - Alive (`alive === 1`) uses `ARMA_MODEL_SIDE_HEX` (`SIDE_COLORS_DARK` for WEST/EAST/GUER/CIV
 *   and `SIDE_COLORS_BRIGHT.VIRTUAL` `#c9a227` matching `marker.go`), or neutral grey for uncrewed vehicles.
 */
export function resolveUnitColorHex(
  side: Side | null,
  alive: number,
  hitActive: boolean,
): string {
  if (alive === 0) return DEAD_UNIT_HEX;
  if (hitActive) return HIT_FLASH_HEX;
  if (alive === 2) return UNCONSCIOUS_HEX;
  return side ? ARMA_MODEL_SIDE_HEX[side] : EMPTY_VEHICLE_HEX;
}

const MAX_ACTIVE_MODELS = 260;
const ICON_SWITCH_DOWN_PX = 4.5;
const ICON_SWITCH_UP_PX = 6.5;

export function resolveUnitModelType(
  iconType: string,
  alive: number,
  stance?: string,
): UnitModelType | null {
  if (iconType === "man") {
    if (alive === 0) return "manDead";
    if (alive === 2) return "manUnconscious";
    const st = normalizeStance(stance);
    if (st === "crouch") return "manCrouch";
    if (st === "prone") return "manProne";
    return "man";
  }
  if (UNIT_MODEL_SET.has(iconType)) return iconType as UnitModelType;
  return null;
}

function isModularPose(type: UnitModelType): ModularSoldierPose | null {
  if (type === "man" || type === "manStand") return "manStand";
  if (type === "manCrouch") return "manCrouch";
  if (type === "manProne") return "manProne";
  return null;
}

function computeUnitDistanceScale(modelType: UnitModelType, distMeters: number): number {
  const maxScale = UNIT_MAX_DISTANCE_SCALE[modelType];
  if (distMeters <= 55 || maxScale <= 1) return 1;
  const t = Math.min(1, (distMeters - 55) / 320);
  return 1 + (maxScale - 1) * t;
}

export interface UnitRenderCounts {
  models: number;
  billboards: number;
  fallbacks: number;
}

export interface DropLineSegment {
  from: [number, number, number];
  to: [number, number, number];
  color: string;
}

interface DecodedGltfNode {
  name: string;
  /** Node joint pivot in assembled glTF model space (+X left, +Y up, +Z forward). */
  pivot: [number, number, number];
  /** Raw glTF Y-up, Z-forward positions relative to `pivot` (Float32 triplets). */
  positions: Float32Array;
  /** Raw glTF Y-up, Z-forward unit normals (Float32 triplets). */
  normals: Float32Array;
  indices: Uint16Array | Uint32Array;
  /** Furthest +Y vertex coordinate in node-local space (used for angled mortar tube lips). */
  maxY?: number;
  /** Furthest +Z vertex coordinate in node-local space (used to locate cannon muzzle tips). */
  maxZ?: number;
}

interface DecodedGltfMesh {
  /** Single-mesh legacy positions (also populated for single-node GLBs and test fixtures). */
  positions: Float32Array;
  /** Single-mesh legacy normals. */
  normals: Float32Array;
  indices: Uint16Array | Uint32Array;
  /** Articulated multi-node parts when decoded from a multi-node glTF 2.0 GLB. */
  parts?: DecodedGltfNode[];
  /** Optional turret ring pivot cached for hierarchical barrel parenting. */
  turretPivot?: [number, number, number];
}

interface GlbJson {
  accessors?: Array<{
    bufferView?: number;
    byteOffset?: number;
    componentType: number;
    count: number;
    type: string;
  }>;
  bufferViews?: Array<{
    byteOffset?: number;
    byteLength: number;
    byteStride?: number;
  }>;
  nodes?: Array<{
    name?: string;
    mesh?: number;
    translation?: number[];
  }>;
  meshes?: Array<{
    name?: string;
    primitives?: Array<{
      attributes?: Record<string, number>;
      indices?: number;
    }>;
  }>;
}

function decodeGltfPrimitive(
  view: DataView,
  binStart: number,
  gltf: GlbJson,
  meshIndex: number,
): { positions: Float32Array; normals: Float32Array; indices: Uint16Array | Uint32Array; maxY: number; maxZ: number } | null {
  const prim = gltf.meshes?.[meshIndex]?.primitives?.[0];
  const accessors = gltf.accessors;
  const bufferViews = gltf.bufferViews;
  if (!prim?.attributes || !accessors || !bufferViews) return null;

  const posAccIdx = prim.attributes.POSITION;
  const normAccIdx = prim.attributes.NORMAL;
  const idxAccIdx = prim.indices;
  if (posAccIdx === undefined || idxAccIdx === undefined) return null;

  const posAcc = accessors[posAccIdx];
  const posBv = posAcc?.bufferView !== undefined ? bufferViews[posAcc.bufferView] : undefined;
  if (!posAcc || !posBv) return null;

  const vCount = posAcc.count;
  const posBase = binStart + (posBv.byteOffset ?? 0) + (posAcc.byteOffset ?? 0);
  const posStride = posBv.byteStride && posBv.byteStride >= 12 ? posBv.byteStride : 12;

  const positions = new Float32Array(vCount * 3);
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < vCount; i++) {
    const off = posBase + i * posStride;
    positions[i * 3] = view.getFloat32(off, true);
    const yVal = view.getFloat32(off + 4, true);
    const zVal = view.getFloat32(off + 8, true);
    positions[i * 3 + 1] = yVal;
    positions[i * 3 + 2] = zVal;
    if (yVal > maxY) maxY = yVal;
    if (zVal > maxZ) maxZ = zVal;
  }

  const normals = new Float32Array(vCount * 3);
  if (normAccIdx !== undefined) {
    const normAcc = accessors[normAccIdx];
    const normBv = normAcc?.bufferView !== undefined ? bufferViews[normAcc.bufferView] : undefined;
    if (normAcc && normBv) {
      const normBase = binStart + (normBv.byteOffset ?? 0) + (normAcc.byteOffset ?? 0);
      const normStride = normBv.byteStride && normBv.byteStride >= 12 ? normBv.byteStride : 12;
      for (let i = 0; i < vCount; i++) {
        const off = normBase + i * normStride;
        normals[i * 3] = view.getFloat32(off, true);
        normals[i * 3 + 1] = view.getFloat32(off + 4, true);
        normals[i * 3 + 2] = view.getFloat32(off + 8, true);
      }
    }
  } else {
    for (let i = 0; i < vCount; i++) normals[i * 3 + 1] = 1;
  }

  const idxAcc = accessors[idxAccIdx];
  const idxBv = idxAcc?.bufferView !== undefined ? bufferViews[idxAcc.bufferView] : undefined;
  if (!idxAcc || !idxBv) return null;
  const idxCount = idxAcc.count;
  const idxBase = binStart + (idxBv.byteOffset ?? 0) + (idxAcc.byteOffset ?? 0);

  let indices: Uint16Array | Uint32Array;
  if (idxAcc.componentType === 5125) {
    indices = new Uint32Array(idxCount);
    for (let i = 0; i < idxCount; i++) indices[i] = view.getUint32(idxBase + i * 4, true);
  } else if (idxAcc.componentType === 5123) {
    indices = new Uint16Array(idxCount);
    for (let i = 0; i < idxCount; i++) indices[i] = view.getUint16(idxBase + i * 2, true);
  } else if (idxAcc.componentType === 5121) {
    indices = new Uint16Array(idxCount);
    for (let i = 0; i < idxCount; i++) indices[i] = view.getUint8(idxBase + i);
  } else {
    return null;
  }

  return {
    positions,
    normals,
    indices,
    maxY: Number.isFinite(maxY) ? maxY : 0,
    maxZ: Number.isFinite(maxZ) ? maxZ : 0,
  };
}

/** Decode a single-mesh or multi-node articulated unit/kit GLB in native glTF (+Y up, +Z forward, +X left) space. */
function decodeUnitGlbMesh(arrayBuffer: ArrayBuffer): DecodedGltfMesh | null {
  if (arrayBuffer.byteLength < 20) return null;
  const view = new DataView(arrayBuffer);
  if (view.getUint32(0, true) !== 0x46546c67) return null;
  const jsonLen = view.getUint32(12, true);
  if (view.getUint32(16, true) !== 0x4e4f534a || 20 + jsonLen > arrayBuffer.byteLength) {
    return null;
  }
  const jsonText = new TextDecoder().decode(new Uint8Array(arrayBuffer, 20, jsonLen));
  const gltf = JSON.parse(jsonText) as GlbJson;

  const binChunkOffset = 20 + jsonLen;
  if (binChunkOffset + 8 > arrayBuffer.byteLength) return null;
  const binLen = view.getUint32(binChunkOffset, true);
  if (view.getUint32(binChunkOffset + 4, true) !== 0x004e4942) return null;
  const binStart = binChunkOffset + 8;
  if (binStart + binLen > arrayBuffer.byteLength) return null;

  if (gltf.nodes && gltf.nodes.length > 0) {
    const parts: DecodedGltfNode[] = [];
    let turretPivot: [number, number, number] | undefined;
    for (const node of gltf.nodes) {
      if (node.mesh === undefined) continue;
      const decoded = decodeGltfPrimitive(view, binStart, gltf, node.mesh);
      if (!decoded) return null;
      const name = node.name ?? gltf.meshes?.[node.mesh]?.name ?? "body";
      const tr = node.translation;
      const pivot: [number, number, number] =
        tr && tr.length >= 3 ? [tr[0], tr[1], tr[2]] : [0, 0, 0];
      if (name === "turret") turretPivot = pivot;
      parts.push({
        name,
        pivot,
        positions: decoded.positions,
        normals: decoded.normals,
        indices: decoded.indices,
        maxY: decoded.maxY,
        maxZ: decoded.maxZ,
      });
    }
    if (parts.length > 0) {
      return {
        positions: parts[0].positions,
        normals: parts[0].normals,
        indices: parts[0].indices,
        parts,
        turretPivot,
      };
    }
  }

  const single = decodeGltfPrimitive(view, binStart, gltf, 0);
  if (!single) return null;
  return {
    positions: single.positions,
    normals: single.normals,
    indices: single.indices,
  };
}

export function resolveUnitModelUrl(type: UnitAssetName): string {
  const origin = typeof window !== "undefined" ? window.location.origin : "http://localhost";
  const absBase = new URL(basePath, origin).href.replace(/\/$/, "");
  return `${absBase}/models/units/${type}.glb`;
}

/**
 * Generate a synthetic showcase of every unit category, soldier stance (standing,
 * crouching, prone, unconscious, dead), and modular kit (pistol, rifle, marksman,
 * MG, RTO backpack, AT launcher) across all four factions at Stratis Air Base.
 */
export function buildModelYardEntities(worldSize: number): Entity3DSnapshot[] {
  const originX = worldSize >= 4000 ? 1768 : worldSize * 0.4;
  const originY = worldSize >= 4000 ? 5470 : worldSize * 0.5;
  const sides: Side[] = ["WEST", "EAST", "GUER", "CIV"];
  const yardRows: Array<{
    iconType: string;
    alive: 0 | 1 | 2;
    label: string;
    stance?: string;
    weaponKind?: SoldierWeaponCategory;
    hasLauncher?: boolean;
    hasRtoBackpack?: boolean;
  }> = [
    { iconType: "man", alive: 1, label: "man (rifle)", stance: "STAND", weaponKind: "rifle" },
    { iconType: "man", alive: 1, label: "man (pistol)", stance: "STAND", weaponKind: "pistol" },
    { iconType: "man", alive: 1, label: "man (marksman)", stance: "STAND", weaponKind: "marksman" },
    { iconType: "man", alive: 1, label: "man (MG)", stance: "STAND", weaponKind: "mg" },
    { iconType: "man", alive: 1, label: "man (RTO + AT)", stance: "STAND", weaponKind: "rifle", hasRtoBackpack: true, hasLauncher: true },
    { iconType: "man", alive: 1, label: "man (crouch + RTO)", stance: "CROUCH", weaponKind: "rifle", hasRtoBackpack: true },
    { iconType: "man", alive: 1, label: "man (prone + marksman)", stance: "PRONE", weaponKind: "marksman", hasLauncher: true },
    { iconType: "man", alive: 2, label: "man (unconscious)" },
    { iconType: "man", alive: 0, label: "man (dead)" },
    { iconType: "staticWeapon", alive: 1, label: "staticWeapon" },
    { iconType: "staticMortar", alive: 1, label: "staticMortar" },
    { iconType: "car", alive: 1, label: "car" },
    { iconType: "truck", alive: 1, label: "truck" },
    { iconType: "apc", alive: 1, label: "apc" },
    { iconType: "tank", alive: 1, label: "tank" },
    { iconType: "heli", alive: 1, label: "heli" },
    { iconType: "plane", alive: 1, label: "plane" },
    { iconType: "ship", alive: 1, label: "ship" },
    { iconType: "parachute", alive: 1, label: "parachute" },
    { iconType: "zeus", alive: 1, label: "zeus" },
  ];
  const result: Entity3DSnapshot[] = [];
  let id = -1000;

  for (let col = 0; col < sides.length; col++) {
    const side = sides[col];
    for (let row = 0; row < yardRows.length; row++) {
      const spec = yardRows[row];
      const x = originX + col * 14;
      const y = originY + row * 12;
      result.push({
        id: id--,
        x,
        y,
        z: 0,
        direction: (col * 90 + row * 15) % 360,
        iconType: spec.iconType,
        iconVariant: spec.alive === 0 ? "dead" : spec.alive === 2 ? "unconscious" : side.toLowerCase(),
        iconSize: [24, 24],
        opacity: spec.alive === 0 ? 0.85 : 1,
        name: `${spec.label} (${side})`,
        side,
        isPlayer: true,
        isInVehicle: false,
        alive: spec.alive,
        hitActive: false,
        stance: spec.stance,
        weaponKind: spec.weaponKind,
        hasLauncher: spec.hasLauncher,
        hasRtoBackpack: spec.hasRtoBackpack,
      });
    }
  }

  result.push(
    {
      id: id--,
      x: originX + 35,
      y: originY + 110,
      z: 70,
      direction: 45,
      iconType: "plane",
      iconVariant: "west",
      iconSize: [28, 28],
      opacity: 1,
      name: "Flying Plane (65m AGL)",
      side: "WEST",
      isPlayer: true,
      isInVehicle: false,
      alive: 1,
      hitActive: false,
    },
    {
      id: id--,
      x: originX + 55,
      y: originY + 135,
      z: 55,
      direction: 225,
      iconType: "heli",
      iconVariant: "east",
      iconSize: [28, 28],
      opacity: 1,
      name: "Flying Heli (50m AGL)",
      side: "EAST",
      isPlayer: true,
      isInVehicle: false,
      alive: 1,
      hitActive: false,
    },
    {
      id,
      x: originX - 115,
      y: originY + 90,
      z: 0,
      direction: 315,
      iconType: "ship",
      iconVariant: "guer",
      iconSize: [26, 26],
      opacity: 1,
      name: "Boat at Sea",
      side: "GUER",
      isPlayer: true,
      isInVehicle: false,
      alive: 1,
      hitActive: false,
    },
  );

  return result;
}

interface BillboardRecord {
  bb: Billboard;
  image: string;
  w: number;
  h: number;
  lastX: number;
  lastY: number;
  lastZ: number;
  lastRot: number;
  lastDepth: number;
  lastAlpha: number;
}

interface LabelRecord {
  lbl: Label;
  text: string;
  fillHex: string;
  lastX: number;
  lastY: number;
  lastZ: number;
  lastDepth: number;
}

interface PickableUnitSphere {
  id: number;
  x: number;
  y: number;
  z: number;
  r: number;
}

interface BatchPart {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint16Array | Uint32Array;
  pivot: [number, number, number];
  partAnim?: PartTransform;
  parentJoint?: ParentJointTransform;
  socket: SocketSpec | null;
  r: number;
  g: number;
  b: number;
}

interface BatchUnitItem {
  id: number;
  alive: number;
  isDynamic: boolean;
  x: number;
  y: number;
  z: number;
  direction: number;
  scale: number;
  bodyAnim: BodyTransform;
  sigKey: string;
  parts: BatchPart[];
}

/**
 * Renders OCAP units and modular soldiers in CesiumJS by merging active 3D unit
 * bodies and kit attachments into two flat-array GPU `Cesium.Primitive`s:
 *   - `staticUnitPrimitive`: dead + stationary non-animating units (0 ms/frame)
 *   - `movingUnitPrimitive`: ONLY actively moving/animating units, rebuilt at full
 *     display refresh with `compressVertices: false` for fluid 60-144 Hz motion.
 */
export class CesiumUnitManager {
  private readonly Cesium: CesiumModule;
  private readonly scene: Scene;
  private readonly frame: LocalWorldFrame;
  private readonly terrain: CesiumTerrainManager;
  private readonly iconCache: CanvasIconCache;
  private readonly onDirty: () => void;

  private readonly billboards: BillboardCollection;
  private readonly labels: LabelCollection;
  private readonly billboardById = new Map<number, BillboardRecord>();
  private readonly labelById = new Map<number, LabelRecord>();
  private readonly meshCache = new Map<UnitAssetName, DecodedGltfMesh | null>();
  private readonly meshLoading = new Set<UnitAssetName>();
  private staticUnitPrimitive: Primitive | null = null;
  private movingUnitPrimitive: Primitive | null = null;
  private lastStaticBatchKey = "";
  private lastMovingBatchKey = "";
  private pickableUnits: PickableUnitSphere[] = [];
  private texturesEnabled = true;
  private readonly useModelMode = new Map<number, boolean>();
  private readonly lastRenderedModelIds = new Set<number>();
  private readonly iconDataUrls = new Map<string, string>();
  private readonly animator = new UnitAnimationTracker();
  private counts: UnitRenderCounts = { models: 0, billboards: 0, fallbacks: 0 };
  private disposed = false;

  constructor(
    Cesium: CesiumModule,
    scene: Scene,
    frame: LocalWorldFrame,
    terrain: CesiumTerrainManager,
    iconCache: CanvasIconCache,
    onDirty: () => void,
  ) {
    this.Cesium = Cesium;
    this.scene = scene;
    this.frame = frame;
    this.terrain = terrain;
    this.iconCache = iconCache;
    this.onDirty = onDirty;

    this.billboards = scene.primitives.add(new Cesium.BillboardCollection({ scene }));
    this.labels = scene.primitives.add(new Cesium.LabelCollection({ scene }));
  }

  hasActiveAnimations(): boolean {
    return this.animator.hasActiveAnimations();
  }

  getCounts(): UnitRenderCounts {
    return this.counts;
  }

  setTexturesEnabled(enabled: boolean): void {
    if (this.texturesEnabled === enabled) return;
    this.texturesEnabled = enabled;
    const app = createSurfaceAppearance(this.Cesium, this.scene, "unit", enabled);
    if (this.staticUnitPrimitive) this.staticUnitPrimitive.appearance = app;
    if (this.movingUnitPrimitive) this.movingUnitPrimitive.appearance = app;
    if (this.staticUnitPrimitive || this.movingUnitPrimitive) {
      this.onDirty();
    }
  }

  /** Fast 3D ray-sphere picking against active batched 3D units in Arma metres. */
  pickAtRay(
    origin: [number, number, number],
    dir: [number, number, number],
  ): number | null {
    let bestId: number | null = null;
    let bestT = Infinity;
    const [ox, oy, oz] = origin;
    const [dx, dy, dz] = dir;

    for (let i = 0; i < this.pickableUnits.length; i++) {
      const u = this.pickableUnits[i];
      const lx = u.x - ox;
      const ly = u.y - oy;
      const lz = u.z - oz;
      const tca = lx * dx + ly * dy + lz * dz;
      if (tca < 0) continue;
      const d2 = lx * lx + ly * ly + lz * lz - tca * tca;
      const r2 = u.r * u.r;
      if (d2 > r2) continue;
      const thc = Math.sqrt(r2 - d2);
      const t = Math.max(0, tca - thc);
      if (t < bestT) {
        bestT = t;
        bestId = u.id;
      }
    }
    return bestId;
  }

  private getSideColor(side: Side | null, alive: number, hitActive: boolean): Color {
    return this.Cesium.Color.fromCssColorString(resolveUnitColorHex(side, alive, hitActive));
  }

  private getIconImage(iconType: string, variant: string): string | HTMLCanvasElement | undefined {
    const key = `${iconType}|${variant}`;
    const existing = this.iconDataUrls.get(key);
    if (existing) return existing;

    const img = this.iconCache.get(iconType, variant);
    if (!img) return undefined;
    try {
      const c = document.createElement("canvas");
      c.width = img.width || 24;
      c.height = img.height || 24;
      const ctx = c.getContext("2d");
      if (!ctx) return undefined;
      ctx.drawImage(img, 0, 0, c.width, c.height);
      const url = c.toDataURL();
      this.iconDataUrls.set(key, url);
      return url;
    } catch {
      return undefined;
    }
  }

  private ensureAssetMesh(asset: UnitAssetName): DecodedGltfMesh | null {
    if (this.meshCache.has(asset)) {
      return this.meshCache.get(asset) ?? null;
    }
    if (this.meshLoading.has(asset)) return null;
    this.meshLoading.add(asset);
    const url = resolveUnitModelUrl(asset);
    void fetch(url, { cache: "force-cache" })
      .then(async (res) => {
        if (!res.ok || this.disposed) {
          this.meshCache.set(asset, null);
          return;
        }
        const buf = await res.arrayBuffer();
        if (this.disposed) return;
        this.meshCache.set(asset, decodeUnitGlbMesh(buf));
      })
      .catch(() => {
        if (!this.disposed) this.meshCache.set(asset, null);
      })
      .finally(() => {
        this.meshLoading.delete(asset);
        if (!this.disposed) this.onDirty();
      });
    return null;
  }

  private clearUnitBatch(): void {
    if (this.staticUnitPrimitive) {
      this.scene.primitives.remove(this.staticUnitPrimitive);
      this.staticUnitPrimitive = null;
    }
    if (this.movingUnitPrimitive) {
      this.scene.primitives.remove(this.movingUnitPrimitive);
      this.movingUnitPrimitive = null;
    }
    this.lastStaticBatchKey = "";
    this.lastMovingBatchKey = "";
    this.lastRenderedModelIds.clear();
    this.pickableUnits = [];
  }

  /**
   * Synchronize entity snapshots into one flat-batched 3D unit primitive,
   * billboards, labels, and airborne vertical drop-lines.
   */
  sync(
    entities: Entity3DSnapshot[],
    opts: {
      visible: boolean;
      unitModelsEnabled: boolean;
      altitudeEnabled: boolean;
      labelsEnabled: boolean;
      occludeIcons: boolean;
      nameDisplayMode: "players" | "all" | "none";
      cameraEyeArma: [number, number, number];
      cameraBearingDeg: number;
      cameraFwd?: [number, number];
      viewportHeight: number;
      fovy: number;
      isPlaying?: boolean;
    },
  ): DropLineSegment[] {
    const dropLines: DropLineSegment[] = [];
    if (!opts.visible || entities.length === 0) {
      this.clearUnitBatch();
      this.animator.clear();
      for (const rec of this.billboardById.values()) rec.bb.show = false;
      for (const rec of this.labelById.values()) rec.lbl.show = false;
      this.counts = { models: 0, billboards: 0, fallbacks: 0 };
      return dropLines;
    }

    const animDt = this.animator.beginFrame(performance.now(), Boolean(opts.isPlaying));
    const seenEntityIds = new Set<number>();
    const seenBillboards = new Set<number>();
    const seenLabels = new Set<number>();

    const C = this.Cesium;
    const exag = this.terrain.getExaggeration();
    const tanHalfFov = Math.tan(opts.fovy * 0.5);
    const bearingRad = (opts.cameraBearingDeg * Math.PI) / 180;

    interface PreparedEntity {
      e: Entity3DSnapshot;
      modelType: UnitModelType | null;
      z: number;
      groundZ: number;
      agl: number;
      isElevated: boolean;
      dist: number;
      priorityScore: number;
      wantModel: boolean;
    }

    const fwdX = opts.cameraFwd ? opts.cameraFwd[0] : Math.sin(bearingRad);
    const fwdY = opts.cameraFwd ? opts.cameraFwd[1] : Math.cos(bearingRad);
    const hasFwd = Math.hypot(fwdX, fwdY) > 0.1;

    const prepared: PreparedEntity[] = [];
    for (const e of entities) {
      if (e.isInVehicle || e.opacity <= 0) continue;

      const rawGround = this.terrain.sampleRawHeight(e.x, e.y);
      const fineGround = this.terrain.sampleRenderedHeight(e.x, e.y);
      const visibleGround = typeof this.terrain.sampleVisibleMeshHeight === "function"
        ? this.terrain.sampleVisibleMeshHeight(e.x, e.y)
        : fineGround;
      const renderedGround = Math.max(fineGround, visibleGround);
      const isShip = e.iconType === "ship";
      const isAirborneType = AIRBORNE_TYPES.has(e.iconType);

      let z: number;
      let agl = 0;
      let isElevated = false;

      if (isShip) {
        z = Math.max(0, renderedGround);
      } else if (opts.altitudeEnabled && e.z !== 0) {
        agl = e.z - rawGround;
        if (isAirborneType || agl > 2.5) {
          z = Math.max(renderedGround, e.z * exag);
          isElevated = (isAirborneType || agl > 8) && z > renderedGround + 4;
        } else {
          z = renderedGround;
        }
      } else {
        z = renderedGround;
      }

      const dist = Math.hypot(
        e.x - opts.cameraEyeArma[0],
        e.y - opts.cameraEyeArma[1],
        z - opts.cameraEyeArma[2],
      );

      const modelType = resolveUnitModelType(e.iconType, e.alive, e.stance);
      let wantModel = false;
      if (opts.unitModelsEnabled && modelType !== null) {
        const radius = UNIT_VISUAL_RADIUS_M[modelType];
        const projectedPx = (radius * opts.viewportHeight) / Math.max(1, dist * tanHalfFov);
        const wasModel = this.useModelMode.get(e.id) ?? false;
        wantModel = wasModel
          ? projectedPx >= ICON_SWITCH_DOWN_PX
          : projectedPx >= ICON_SWITCH_UP_PX;
        this.useModelMode.set(e.id, wantModel);
      } else {
        this.useModelMode.set(e.id, false);
      }

      const ahead = hasFwd
        ? (e.x - opts.cameraEyeArma[0]) * fwdX + (e.y - opts.cameraEyeArma[1]) * fwdY
        : 0;
      const behindMul = hasFwd && ahead < -15 ? 3.2 : 1.0;
      const deadMul = e.alive === 0 ? 1.45 : 1.0;
      // Modest retention bonus keeps active 3D models from flickering near MAX_ACTIVE_MODELS.
      const retentionMul = this.lastRenderedModelIds.has(e.id) ? 0.85 : 1.0;
      const priorityScore = dist * behindMul * deadMul * retentionMul;

      prepared.push({
        e,
        modelType,
        z,
        groundZ: Math.max(0, renderedGround),
        agl,
        isElevated,
        dist,
        priorityScore,
        wantModel,
      });
    }

    prepared.sort((a, b) => a.priorityScore - b.priorityScore || a.e.id - b.e.id);

    const nextRenderedModelIds = new Set<number>();

    const batchItems: BatchUnitItem[] = [];
    const nextPickable: PickableUnitSphere[] = [];

    let modelCount = 0;
    let billboardCount = 0;
    let fallbackCount = 0;

    for (const item of prepared) {
      const { e, modelType, z, groundZ, agl, isElevated, dist } = item;

      if (isElevated) {
        dropLines.push({
          from: [e.x, e.y, z],
          to: [e.x, e.y, groundZ],
          color: e.side ? SIDE_LABEL_HEX[e.side] : "#c9d1d9",
        });
      }

      let renderedAsModel = false;
      if (item.wantModel && modelType !== null) {
        if (modelCount < MAX_ACTIVE_MODELS) {
          seenEntityIds.add(e.id);
          const modularPose = isModularPose(modelType);
          const bodyAsset: UnitAssetName = modularPose ?? modelType;
          const bodyMesh = this.ensureAssetMesh(bodyAsset);
          if (bodyMesh) {
            const scale = Math.round(computeUnitDistanceScale(modelType, dist) * 20) / 20;
            const tint = this.getSideColor(e.side, e.alive, e.hitActive);
            const r = Math.round(tint.red * 255);
            const g = Math.round(tint.green * 255);
            const b = Math.round(tint.blue * 255);

            const pose = this.animator.update(e, bodyAsset, agl, animDt, bodyMesh.turretPivot);
            let activeBodyAsset: UnitAssetName = bodyAsset;
            let activeBodyMesh = bodyMesh;
            let activeModularPose = modularPose;
            if (pose.displayModelType && pose.displayModelType !== bodyAsset) {
              const overrideAsset = pose.displayModelType as UnitAssetName;
              const overrideMesh = this.ensureAssetMesh(overrideAsset);
              if (overrideMesh) {
                activeBodyAsset = overrideAsset;
                activeBodyMesh = overrideMesh;
                activeModularPose = isModularPose(overrideAsset as UnitModelType);
              }
            }
            const parts: BatchPart[] = [];
            const meshNodes: DecodedGltfNode[] = activeBodyMesh.parts ?? [
              {
                name: "body",
                pivot: [0, 0, 0],
                positions: activeBodyMesh.positions,
                normals: activeBodyMesh.normals,
                indices: activeBodyMesh.indices,
              },
            ];

            let barrelNode: DecodedGltfNode | undefined;
            for (let n = 0; n < meshNodes.length; n++) {
              const node = meshNodes[n];
              const pAnim = pose.parts[node.name];
              if (pAnim && pAnim.scale <= 0) continue;
              if (node.name === "gunBarrel") barrelNode = node;
              const col = pAnim?.colorOverride;
              parts.push({
                positions: node.positions,
                normals: node.normals,
                indices: node.indices,
                pivot: node.pivot,
                partAnim: pAnim,
                parentJoint: node.name === "gunBarrel" ? pose.barrelParent : undefined,
                socket: null,
                r: col ? col[0] : r,
                g: col ? col[1] : g,
                b: col ? col[2] : b,
              });
            }

            let kitTag = "";
            if (activeModularPose) {
              const sockets = SOLDIER_SOCKETS[activeModularPose];
              const weapCat: SoldierWeaponCategory = e.weaponKind ?? "rifle";
              const weapAsset = WEAPON_ASSET_BY_CATEGORY[weapCat];
              if (!pose.hidePrimaryWeapon) {
                const weapMesh = this.ensureAssetMesh(weapAsset);
                if (weapMesh) {
                  const wOff = pose.weaponOffset;
                  const wSock: SocketSpec = wOff
                    ? {
                        x: sockets.weapon.x + wOff.tx,
                        y: sockets.weapon.y + wOff.ty,
                        z: sockets.weapon.z + wOff.tz,
                        pitchDeg: sockets.weapon.pitchDeg + (wOff.rx * 180) / Math.PI,
                      }
                    : sockets.weapon;
                  // Slightly darker gunmetal tint keeps weapons distinct from uniform color.
                  parts.push({
                    positions: weapMesh.positions,
                    normals: weapMesh.normals,
                    indices: weapMesh.indices,
                    pivot: [0, 0, 0],
                    socket: wSock,
                    r: Math.min(255, Math.round(r * 0.42 + 44)),
                    g: Math.min(255, Math.round(g * 0.42 + 46)),
                    b: Math.min(255, Math.round(b * 0.42 + 48)),
                  });
                  kitTag += weapCat[0];

                  if (pose.muzzleFlash > 0) {
                    const [mx, my, mz] = WEAPON_MUZZLE_TIPS[weapCat];
                    const pRad = (wSock.pitchDeg * Math.PI) / 180;
                    const cosP = Math.cos(pRad);
                    const sinP = Math.sin(pRad);
                    parts.push({
                      positions: SOLDIER_MUZZLE_FLASH.positions,
                      normals: SOLDIER_MUZZLE_FLASH.normals,
                      indices: SOLDIER_MUZZLE_FLASH.indices,
                      pivot: [
                        wSock.x + mx,
                        wSock.y + my * cosP - mz * sinP,
                        wSock.z + my * sinP + mz * cosP,
                      ],
                      partAnim: {
                        tx: 0,
                        ty: 0,
                        tz: 0,
                        rx: pRad,
                        ry: 0,
                        rz: 0,
                        scale: 0.65 + 0.55 * pose.muzzleFlash,
                      },
                      socket: null,
                      r: 255,
                      g: 224,
                      b: 96,
                    });
                  }
                }
              }
              if (pose.grenadeInHand) {
                const gHand = pose.grenadeInHand;
                parts.push({
                  positions: SOLDIER_GRENADE_ORB.positions,
                  normals: SOLDIER_GRENADE_ORB.normals,
                  indices: SOLDIER_GRENADE_ORB.indices,
                  pivot: [gHand.tx, gHand.ty, gHand.tz],
                  partAnim: { tx: 0, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0, scale: gHand.scale },
                  socket: null,
                  r: 86,
                  g: 110,
                  b: 72,
                });
                kitTag += "G";
              }
              const tOff = pose.torsoOffset;
              if (e.hasRtoBackpack) {
                const rtoMesh = this.ensureAssetMesh("kitRtoBackpack");
                if (rtoMesh) {
                  const rSock: SocketSpec = tOff
                    ? {
                        x: sockets.rto.x,
                        y: sockets.rto.y + tOff.ty,
                        z: sockets.rto.z,
                        pitchDeg: sockets.rto.pitchDeg + (tOff.rx * 180) / Math.PI,
                      }
                    : sockets.rto;
                  parts.push({
                    positions: rtoMesh.positions,
                    normals: rtoMesh.normals,
                    indices: rtoMesh.indices,
                    pivot: [0, 0, 0],
                    socket: rSock,
                    r: Math.min(255, Math.round(r * 0.65 + 24)),
                    g: Math.min(255, Math.round(g * 0.65 + 26)),
                    b: Math.min(255, Math.round(b * 0.65 + 22)),
                  });
                  kitTag += "R";
                }
              }
              const launcherEquip = pose.launcherEquip ?? 0;
              if (e.hasLauncher || launcherEquip > 0.005) {
                const lnchMesh = this.ensureAssetMesh("kitLauncher");
                if (lnchMesh) {
                  const backX = sockets.launcher.x;
                  const backY = sockets.launcher.y + (tOff?.ty ?? 0);
                  const backZ = sockets.launcher.z;
                  const backRx = (sockets.launcher.pitchDeg * Math.PI) / 180 + (tOff?.rx ?? 0);
                  const sh = LAUNCHER_SHOULDER_SOCKETS[activeModularPose];
                  const recoilZ = pose.launcherRecoilZ ?? 0;
                  if (launcherEquip > 0.005) {
                    const lx = backX + (sh.x - backX) * launcherEquip;
                    const ly = backY + (sh.y - backY) * launcherEquip;
                    const lz = backZ + (sh.z - backZ) * launcherEquip + recoilZ;
                    const lRx = backRx + (LAUNCHER_AIM_RX - backRx) * launcherEquip;
                    const lRy = LAUNCHER_AIM_RY * launcherEquip;
                    parts.push({
                      positions: lnchMesh.positions,
                      normals: lnchMesh.normals,
                      indices: lnchMesh.indices,
                      pivot: [0, 0, 0],
                      partAnim: { tx: lx, ty: ly, tz: lz, rx: lRx, ry: lRy, rz: 0, scale: 1 },
                      socket: null,
                      r: Math.min(255, Math.round(r * 0.52 + 38)),
                      g: Math.min(255, Math.round(g * 0.54 + 42)),
                      b: Math.min(255, Math.round(b * 0.48 + 30)),
                    });
                    if ((pose.launcherMuzzleFlash ?? 0) > 0) {
                      const mf = pose.launcherMuzzleFlash!;
                      parts.push({
                        positions: VEHICLE_MUZZLE_FLASH.positions,
                        normals: VEHICLE_MUZZLE_FLASH.normals,
                        indices: VEHICLE_MUZZLE_FLASH.indices,
                        pivot: [sh.x, sh.y, sh.z + 0.68 + recoilZ],
                        partAnim: { tx: 0, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0, scale: 0.5 + 0.55 * mf },
                        socket: null,
                        r: 255,
                        g: 232,
                        b: 112,
                      });
                    }
                    if ((pose.backblastFlame ?? 0) > 0) {
                      const bf = pose.backblastFlame!;
                      parts.push({
                        positions: LAUNCHER_BACKBLAST_FLAME.positions,
                        normals: LAUNCHER_BACKBLAST_FLAME.normals,
                        indices: LAUNCHER_BACKBLAST_FLAME.indices,
                        pivot: [sh.x, sh.y, sh.z - 0.66 + recoilZ],
                        partAnim: { tx: 0, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0, scale: 0.55 + 0.6 * bf },
                        socket: null,
                        r: 255,
                        g: Math.round(145 + 75 * bf),
                        b: Math.round(35 + 45 * bf),
                      });
                    }
                    if ((pose.backblastSmoke ?? 0) > 0) {
                      const bs = pose.backblastSmoke!;
                      parts.push({
                        positions: LAUNCHER_BACKBLAST_SMOKE.positions,
                        normals: LAUNCHER_BACKBLAST_SMOKE.normals,
                        indices: LAUNCHER_BACKBLAST_SMOKE.indices,
                        pivot: [sh.x, sh.y, sh.z - 0.72 + recoilZ],
                        partAnim: { tx: 0, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0, scale: 0.55 + 0.85 * (1 - bs) },
                        socket: null,
                        r: 215,
                        g: 212,
                        b: 205,
                      });
                    }
                  } else {
                    const lSock: SocketSpec = tOff
                      ? {
                          x: sockets.launcher.x,
                          y: sockets.launcher.y + tOff.ty,
                          z: sockets.launcher.z,
                          pitchDeg: sockets.launcher.pitchDeg + (tOff.rx * 180) / Math.PI,
                        }
                      : sockets.launcher;
                    parts.push({
                      positions: lnchMesh.positions,
                      normals: lnchMesh.normals,
                      indices: lnchMesh.indices,
                      pivot: [0, 0, 0],
                      socket: lSock,
                      r: Math.min(255, Math.round(r * 0.52 + 38)),
                      g: Math.min(255, Math.round(g * 0.54 + 42)),
                      b: Math.min(255, Math.round(b * 0.48 + 30)),
                    });
                  }
                  kitTag += "L";
                }
              }
            } else if (pose.muzzleFlash > 0 && barrelNode) {
              const bAnim = pose.parts.gunBarrel;
              const bRx = bAnim?.rx ?? 0;
              const bRy = bAnim?.ry ?? 0;
              const isMortar = activeBodyAsset === "staticMortar";
              const localTipY = isMortar ? (barrelNode.maxY ?? 1.0) : 0;
              const localTipZ = barrelNode.maxZ ?? 1.2;
              const cosBx = Math.cos(bRx);
              const sinBx = Math.sin(bRx);
              const cosBy = Math.cos(bRy);
              const sinBy = Math.sin(bRy);
              // Match buildFlatUnitPrimitive transform order: rotate (X then Y) around pivot,
              // then add pivot + recoil translation (tx/ty/tz).
              const yAfterX = localTipY * cosBx - localTipZ * sinBx;
              const zAfterX = localTipY * sinBx + localTipZ * cosBx;
              const tipX = barrelNode.pivot[0] + zAfterX * sinBy + (bAnim?.tx ?? 0);
              const tipY = barrelNode.pivot[1] + yAfterX + (bAnim?.ty ?? 0);
              const tipZ = barrelNode.pivot[2] + zAfterX * cosBy + (bAnim?.tz ?? 0);
              const flashPitch = isMortar
                ? bRx - Math.atan2(localTipY, Math.max(0.05, localTipZ))
                : bRx;
              parts.push({
                positions: VEHICLE_MUZZLE_FLASH.positions,
                normals: VEHICLE_MUZZLE_FLASH.normals,
                indices: VEHICLE_MUZZLE_FLASH.indices,
                pivot: [tipX, tipY, tipZ],
                partAnim: {
                  tx: 0,
                  ty: 0,
                  tz: 0,
                  rx: flashPitch,
                  ry: bRy,
                  rz: 0,
                  scale: 0.7 + 0.55 * pose.muzzleFlash,
                },
                parentJoint: pose.barrelParent,
                socket: null,
                r: 255,
                g: 215,
                b: 88,
              });
            }

            const sigKey = `${e.id},${activeBodyAsset},${kitTag},${pose.animKey},${Math.round(e.x * 200)},${Math.round(e.y * 200)},${Math.round(z * 200)},${Math.round(e.direction * 20)},${scale},${r},${g},${b}`;
            batchItems.push({
              id: e.id,
              alive: e.alive,
              isDynamic: pose.active || Boolean(e.interpolating),
              x: e.x,
              y: e.y,
              z,
              direction: e.direction,
              scale,
              bodyAnim: pose.body,
              sigKey,
              parts,
            });
            const [pickZOff, pickRad] = UNIT_PICK_SPHERE[modelType];
            nextPickable.push({
              id: e.id,
              x: e.x,
              y: e.y,
              z: z + pickZOff * scale,
              r: pickRad * scale,
            });
            modelCount++;
            renderedAsModel = true;
            nextRenderedModelIds.add(e.id);
          } else {
            fallbackCount++;
          }
        } else {
          fallbackCount++;
        }
      }

      if (!renderedAsModel) {
        const variant = e.hitActive
          ? resolveVariant(e.alive, e.side, true)
          : e.iconVariant;
        const iconImg = this.getIconImage(e.iconType, variant);
        const tint = this.getSideColor(e.side, e.alive, e.hitActive);
        tint.alpha = e.opacity;

        const iconDepthDist = opts.occludeIcons ? 0 : Number.POSITIVE_INFINITY;
        const imgKey = typeof iconImg === "string" ? iconImg : createDotCanvas(tint.toCssColorString());
        const w = iconImg ? e.iconSize[0] : 12;
        const h = iconImg ? e.iconSize[1] : 12;
        const rot = iconImg ? -((e.direction * Math.PI) / 180 - bearingRad) : 0;
        const bbZ = z + 1.2;

        const existing = this.billboardById.get(e.id);
        if (existing) {
          if (existing.lastX !== e.x || existing.lastY !== e.y || existing.lastZ !== bbZ) {
            existing.bb.position = this.frame.armaToFixed(e.x, e.y, bbZ);
            existing.lastX = e.x;
            existing.lastY = e.y;
            existing.lastZ = bbZ;
          }
          if (Math.abs(existing.lastRot - rot) > 0.005) {
            existing.bb.rotation = rot;
            existing.lastRot = rot;
          }
          if (existing.lastAlpha !== e.opacity) {
            existing.bb.color = iconImg ? new C.Color(1, 1, 1, e.opacity) : C.Color.WHITE;
            existing.lastAlpha = e.opacity;
          }
          if (existing.lastDepth !== iconDepthDist) {
            existing.bb.disableDepthTestDistance = iconDepthDist;
            existing.lastDepth = iconDepthDist;
          }
          if (existing.image !== imgKey) {
            existing.bb.image = imgKey;
            existing.image = imgKey;
          }
          if (existing.w !== w || existing.h !== h) {
            existing.bb.width = w;
            existing.bb.height = h;
            existing.w = w;
            existing.h = h;
          }
          if (!existing.bb.show) existing.bb.show = true;
        } else {
          const bb = this.billboards.add({
            position: this.frame.armaToFixed(e.x, e.y, bbZ),
            image: imgKey,
            width: w,
            height: h,
            rotation: rot,
            color: iconImg ? new C.Color(1, 1, 1, e.opacity) : C.Color.WHITE,
            disableDepthTestDistance: iconDepthDist,
            id: { ocapEntityId: e.id },
          });
          this.billboardById.set(e.id, {
            bb,
            image: imgKey,
            w,
            h,
            lastX: e.x,
            lastY: e.y,
            lastZ: bbZ,
            lastRot: rot,
            lastDepth: iconDepthDist,
            lastAlpha: e.opacity,
          });
        }
        seenBillboards.add(e.id);
        billboardCount++;
      }

      const showLabel =
        opts.labelsEnabled &&
        (opts.nameDisplayMode === "all" ||
          (opts.nameDisplayMode === "players" &&
            (e.isPlayer || (e.crew !== undefined && e.crew.names.length > 0))));

      if (showLabel && e.name) {
        const crewHasRoles = Boolean(
          e.crew?.members && e.crew.members.some((m) => m.role !== undefined),
        );
        const crewSuffix =
          e.crew && e.crew.count > 0
            ? ` (${
                crewHasRoles
                  ? e.crew
                      .members!.map((m) =>
                        m.role ? `${m.name} - ${VEHICLE_CREW_ROLE_LABELS[m.role]}` : m.name,
                      )
                      .join(", ")
                  : e.crew.names.length > 0
                    ? e.crew.names.join(", ")
                    : e.crew.count
              })`
            : "";
        const altSuffix = isElevated && agl > 5 ? ` [${Math.round(agl)}m]` : "";
        const text = `${e.name}${crewSuffix}${altSuffix}`;
        // Consistent label elevation avoids vertical jumps when transitioning between 3D model and icon.
        const labelZ = z + 2.4;
        const fillHex =
          e.alive === 0
            ? "#8b949e"
            : e.alive === 2
              ? UNCONSCIOUS_HEX
              : e.side
                ? SIDE_LABEL_HEX[e.side]
                : "#e6edf3";
        const labelDepth = opts.occludeIcons ? 0 : Number.POSITIVE_INFINITY;

        const existingLbl = this.labelById.get(e.id);
        if (existingLbl) {
          if (existingLbl.lastX !== e.x || existingLbl.lastY !== e.y || existingLbl.lastZ !== labelZ) {
            existingLbl.lbl.position = this.frame.armaToFixed(e.x, e.y, labelZ);
            existingLbl.lastX = e.x;
            existingLbl.lastY = e.y;
            existingLbl.lastZ = labelZ;
          }
          if (existingLbl.lastDepth !== labelDepth) {
            existingLbl.lbl.disableDepthTestDistance = labelDepth;
            existingLbl.lastDepth = labelDepth;
          }
          if (existingLbl.text !== text) {
            existingLbl.lbl.text = text;
            existingLbl.text = text;
          }
          if (existingLbl.fillHex !== fillHex) {
            existingLbl.lbl.fillColor = C.Color.fromCssColorString(fillHex);
            existingLbl.fillHex = fillHex;
          }
          if (!existingLbl.lbl.show) existingLbl.lbl.show = true;
        } else {
          const lbl = this.labels.add({
            position: this.frame.armaToFixed(e.x, e.y, labelZ),
            text,
            font: "600 11px ui-monospace, SFMono-Regular, Menlo, monospace",
            fillColor: C.Color.fromCssColorString(fillHex),
            outlineColor: C.Color.fromCssColorString("rgba(8, 12, 18, 0.92)"),
            outlineWidth: 3,
            style: C.LabelStyle.FILL_AND_OUTLINE,
            pixelOffset: new C.Cartesian2(12, -4),
            disableDepthTestDistance: labelDepth,
            showBackground: false,
          });
          this.labelById.set(e.id, {
            lbl,
            text,
            fillHex,
            lastX: e.x,
            lastY: e.y,
            lastZ: labelZ,
            lastDepth: labelDepth,
          });
        }
        seenLabels.add(e.id);
      }
    }

    this.pickableUnits = nextPickable;
    this.animator.prune(seenEntityIds);
    this.lastRenderedModelIds.clear();
    for (const id of nextRenderedModelIds) this.lastRenderedModelIds.add(id);

    if (batchItems.length === 0) {
      this.clearUnitBatch();
    } else {
      // Dead and stationary non-animating units stay in staticUnitPrimitive (almost
      // never rebuilt), while only actively moving/animating units belong to
      // movingUnitPrimitive so display-refresh updates remain tiny and completely fluid.
      const staticItems: BatchUnitItem[] = [];
      const movingItems: BatchUnitItem[] = [];
      for (let i = 0; i < batchItems.length; i++) {
        const item = batchItems[i];
        if (!item.isDynamic) {
          staticItems.push(item);
        } else {
          movingItems.push(item);
        }
      }

      if (staticItems.length === 0) {
        if (this.staticUnitPrimitive) {
          this.scene.primitives.remove(this.staticUnitPrimitive);
          this.staticUnitPrimitive = null;
          this.lastStaticBatchKey = "";
        }
      } else {
        let staticKey = `${staticItems.length}|${this.texturesEnabled ? 1 : 0}`;
        for (let i = 0; i < staticItems.length; i++) {
          staticKey += `|${staticItems[i].sigKey}`;
        }
        if (staticKey !== this.lastStaticBatchKey) {
          const nextPrim = this.buildFlatUnitPrimitive(staticItems);
          if (this.staticUnitPrimitive) {
            this.scene.primitives.remove(this.staticUnitPrimitive);
          }
          this.staticUnitPrimitive = nextPrim;
          if (nextPrim) this.scene.primitives.add(nextPrim);
          this.lastStaticBatchKey = staticKey;
        }
      }

      if (movingItems.length === 0) {
        if (this.movingUnitPrimitive) {
          this.scene.primitives.remove(this.movingUnitPrimitive);
          this.movingUnitPrimitive = null;
          this.lastMovingBatchKey = "";
        }
      } else {
        let movingKey = `${movingItems.length}|${this.texturesEnabled ? 1 : 0}`;
        for (let i = 0; i < movingItems.length; i++) {
          movingKey += `|${movingItems[i].sigKey}`;
        }
        if (movingKey !== this.lastMovingBatchKey) {
          const nextPrim = this.buildFlatUnitPrimitive(movingItems);
          if (this.movingUnitPrimitive) {
            this.scene.primitives.remove(this.movingUnitPrimitive);
          }
          this.movingUnitPrimitive = nextPrim;
          if (nextPrim) this.scene.primitives.add(nextPrim);
          this.lastMovingBatchKey = movingKey;
        }
      }
    }

    for (const [id, rec] of this.billboardById) {
      if (!seenBillboards.has(id) && rec.bb.show) rec.bb.show = false;
    }
    for (const [id, rec] of this.labelById) {
      if (!seenLabels.has(id) && rec.lbl.show) rec.lbl.show = false;
    }

    this.counts = {
      models: modelCount,
      billboards: billboardCount,
      fallbacks: fallbackCount,
    };
    return dropLines;
  }

  /**
   * Merge a subset of 3D units and modular kit attachments directly into one flat
   * ENU-local `Cesium.Geometry` with `compressVertices: false` so dynamic rebuilds
   * skip expensive CPU oct-encoding and attribute compression.
   */
  private buildFlatUnitPrimitive(items: BatchUnitItem[]): Primitive | null {
    let totalVerts = 0;
    let totalIndices = 0;
    for (let i = 0; i < items.length; i++) {
      const parts = items[i].parts;
      for (let p = 0; p < parts.length; p++) {
        totalVerts += parts[p].positions.length / 3;
        totalIndices += parts[p].indices.length;
      }
    }
    if (totalVerts === 0 || totalIndices === 0) {
      return null;
    }

    const C = this.Cesium;
    const half = this.frame.halfSize;
    const positions = new Float64Array(totalVerts * 3);
    const normals = new Float32Array(totalVerts * 3);
    const colors = new Uint8Array(totalVerts * 4);
    const indices = totalVerts > 65535 ? new Uint32Array(totalIndices) : new Uint16Array(totalIndices);

    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    let vCursor = 0;
    let iCursor = 0;

    for (let i = 0; i < items.length; i++) {
      const u = items[i];
      const h = (u.direction * Math.PI) / 180;
      const rotZ = Math.PI * 0.5 - h;
      const cosH = Math.cos(rotZ);
      const sinH = Math.sin(rotZ);
      const sc = u.scale;
      const ux = u.x - half;
      const uy = u.y - half;
      const uz = u.z;
      const bTy = u.bodyAnim.ty;
      const bRx = u.bodyAnim.rx;
      const bRz = u.bodyAnim.rz;
      const hasBodyRot = bRx !== 0 || bRz !== 0;
      const cosBRx = hasBodyRot ? Math.cos(bRx) : 1;
      const sinBRx = hasBodyRot ? Math.sin(bRx) : 0;
      const cosBRz = hasBodyRot ? Math.cos(bRz) : 1;
      const sinBRz = hasBodyRot ? Math.sin(bRz) : 0;

      for (let p = 0; p < u.parts.length; p++) {
        const part = u.parts[p];
        const srcPos = part.positions;
        const srcNorm = part.normals;
        const srcIdx = part.indices;
        const vCount = srcPos.length / 3;
        const baseVertex = vCursor;
        const sock = part.socket;
        const pAnim = part.partAnim;
        const parent = part.parentJoint;
        const [pivX, pivY, pivZ] = part.pivot;
        const pr = part.r;
        const pg = part.g;
        const pb = part.b;

        const pScale = pAnim ? pAnim.scale : 1;
        const lTx = sock ? sock.x : pivX + (pAnim ? pAnim.tx : 0);
        const lTy = sock ? sock.y : pivY + (pAnim ? pAnim.ty : 0);
        const lTz = sock ? sock.z : pivZ + (pAnim ? pAnim.tz : 0);
        const lRx = sock ? (sock.pitchDeg * Math.PI) / 180 : pAnim ? pAnim.rx : 0;
        const lRy = pAnim ? pAnim.ry : 0;
        const lRz = pAnim ? pAnim.rz : 0;
        const hasLocalRot = lRx !== 0 || lRy !== 0 || lRz !== 0;
        const cosLRx = hasLocalRot ? Math.cos(lRx) : 1;
        const sinLRx = hasLocalRot ? Math.sin(lRx) : 0;
        const cosLRy = hasLocalRot ? Math.cos(lRy) : 1;
        const sinLRy = hasLocalRot ? Math.sin(lRy) : 0;
        const cosLRz = hasLocalRot ? Math.cos(lRz) : 1;
        const sinLRz = hasLocalRot ? Math.sin(lRz) : 0;

        const hasParent = parent !== undefined && parent.ry !== 0;
        const cosPRy = hasParent ? Math.cos(parent!.ry) : 1;
        const sinPRy = hasParent ? Math.sin(parent!.ry) : 0;
        const parX = hasParent ? parent!.pivot[0] : 0;
        const parZ = hasParent ? parent!.pivot[2] : 0;

        for (let v = 0; v < vCount; v++) {
          let gx = srcPos[v * 3] * pScale;
          let gy = srcPos[v * 3 + 1] * pScale;
          let gz = srcPos[v * 3 + 2] * pScale;
          let ngx = srcNorm[v * 3];
          let ngy = srcNorm[v * 3 + 1];
          let ngz = srcNorm[v * 3 + 2];

          // 1. Local node rotation (X pitch -> Y yaw -> Z roll) around part pivot.
          if (hasLocalRot) {
            if (lRx !== 0) {
              const y1 = gy * cosLRx - gz * sinLRx;
              const z1 = gy * sinLRx + gz * cosLRx;
              gy = y1;
              gz = z1;
              const ny1 = ngy * cosLRx - ngz * sinLRx;
              const nz1 = ngy * sinLRx + ngz * cosLRx;
              ngy = ny1;
              ngz = nz1;
            }
            if (lRy !== 0) {
              const x1 = gx * cosLRy + gz * sinLRy;
              const z1 = -gx * sinLRy + gz * cosLRy;
              gx = x1;
              gz = z1;
              const nx1 = ngx * cosLRy + ngz * sinLRy;
              const nz1 = -ngx * sinLRy + ngz * cosLRy;
              ngx = nx1;
              ngz = nz1;
            }
            if (lRz !== 0) {
              const x1 = gx * cosLRz - gy * sinLRz;
              const y1 = gx * sinLRz + gy * cosLRz;
              gx = x1;
              gy = y1;
              const nx1 = ngx * cosLRz - ngy * sinLRz;
              const ny1 = ngx * sinLRz + ngy * cosLRz;
              ngx = nx1;
              ngy = ny1;
            }
          }

          // Translate into assembled model space.
          gx += lTx;
          gy += lTy;
          gz += lTz;

          // 2. Hierarchical parent yaw (e.g. gunBarrel mounted inside rotating turret).
          if (hasParent) {
            const dx = gx - parX;
            const dz = gz - parZ;
            gx = parX + dx * cosPRy + dz * sinPRy;
            gz = parZ - dx * sinPRy + dz * cosPRy;
            const nx1 = ngx * cosPRy + ngz * sinPRy;
            const nz1 = -ngx * sinPRy + ngz * cosPRy;
            ngx = nx1;
            ngz = nz1;
          }

          // 3. Whole-body attitude (flight pitch/bank, suspension pitch/roll, wave bob, stance glide).
          if (hasBodyRot) {
            if (bRx !== 0) {
              const y1 = gy * cosBRx - gz * sinBRx;
              const z1 = gy * sinBRx + gz * cosBRx;
              gy = y1;
              gz = z1;
              const ny1 = ngy * cosBRx - ngz * sinBRx;
              const nz1 = ngy * sinBRx + ngz * cosBRx;
              ngy = ny1;
              ngz = nz1;
            }
            if (bRz !== 0) {
              const x1 = gx * cosBRz - gy * sinBRz;
              const y1 = gx * sinBRz + gy * cosBRz;
              gx = x1;
              gy = y1;
              const nx1 = ngx * cosBRz - ngy * sinBRz;
              const ny1 = ngx * sinBRz + ngy * cosBRz;
              ngx = nx1;
              ngy = ny1;
            }
          }
          gy += bTy;

          // 4. Map glTF (+X left, +Y up, +Z forward) -> ENU local (+X fwd, +Y left, +Z up) + world heading.
          const lx = gz;
          const ly = gx;
          const lz = gy;
          const wx = ux + (cosH * lx - sinH * ly) * sc;
          const wy = uy + (sinH * lx + cosH * ly) * sc;
          const wz = uz + lz * sc;
          positions[vCursor * 3] = wx;
          positions[vCursor * 3 + 1] = wy;
          positions[vCursor * 3 + 2] = wz;
          if (wx < minX) minX = wx;
          if (wy < minY) minY = wy;
          if (wz < minZ) minZ = wz;
          if (wx > maxX) maxX = wx;
          if (wy > maxY) maxY = wy;
          if (wz > maxZ) maxZ = wz;

          const nlx = ngz;
          const nly = ngx;
          const nlz = ngy;
          normals[vCursor * 3] = cosH * nlx - sinH * nly;
          normals[vCursor * 3 + 1] = sinH * nlx + cosH * nly;
          normals[vCursor * 3 + 2] = nlz;

          colors[vCursor * 4] = pr;
          colors[vCursor * 4 + 1] = pg;
          colors[vCursor * 4 + 2] = pb;
          colors[vCursor * 4 + 3] = 255;
          vCursor++;
        }

        for (let k = 0; k < srcIdx.length; k++) {
          indices[iCursor++] = baseVertex + srcIdx[k];
        }
      }
    }

    const attrs = new C.GeometryAttributes();
    attrs.position = new C.GeometryAttribute({
      componentDatatype: C.ComponentDatatype.DOUBLE,
      componentsPerAttribute: 3,
      values: positions,
    });
    attrs.normal = new C.GeometryAttribute({
      componentDatatype: C.ComponentDatatype.FLOAT,
      componentsPerAttribute: 3,
      values: normals,
    });
    attrs.color = new C.GeometryAttribute({
      componentDatatype: C.ComponentDatatype.UNSIGNED_BYTE,
      componentsPerAttribute: 4,
      normalize: true,
      values: colors,
    });

    const geom = new C.Geometry({
      attributes: attrs,
      indices,
      primitiveType: C.PrimitiveType.TRIANGLES,
      boundingSphere: C.BoundingSphere.fromCornerPoints(
        new C.Cartesian3(minX, minY, minZ),
        new C.Cartesian3(maxX, maxY, maxZ),
      ),
    });

    return new C.Primitive({
      geometryInstances: new C.GeometryInstance({
        geometry: geom,
        modelMatrix: this.frame.enuToFixed,
      }),
      appearance: createSurfaceAppearance(C, this.scene, "unit", this.texturesEnabled),
      asynchronous: false,
      compressVertices: false,
      allowPicking: false,
      releaseGeometryInstances: true,
    });
  }

  dispose(): void {
    this.disposed = true;
    this.clearUnitBatch();
    this.animator.clear();
    this.meshCache.clear();
    this.meshLoading.clear();
    this.billboardById.clear();
    this.labelById.clear();
    this.scene.primitives.remove(this.billboards);
    this.scene.primitives.remove(this.labels);
  }
}

const dotCache = new Map<string, string>();
function createDotCanvas(cssColor: string): string {
  const cached = dotCache.get(cssColor);
  if (cached) return cached;
  const c = document.createElement("canvas");
  c.width = 16;
  c.height = 16;
  const ctx = c.getContext("2d");
  if (ctx) {
    ctx.fillStyle = cssColor;
    ctx.strokeStyle = "rgba(10, 14, 20, 0.9)";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(8, 8, 5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }
  const url = c.toDataURL();
  dotCache.set(cssColor, url);
  return url;
}
