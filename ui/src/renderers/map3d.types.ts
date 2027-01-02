import type { ArmaCoord } from "../utils/coordinates";
import type { AliveState, Side } from "../data/types";
import type {
  BriefingMarkerDef,
  BriefingMarkerState,
  CrewInfo,
  GridCamera,
  Map3DDiagnostics,
  Map3DOptions,
} from "./renderer.types";
import type { GridCell } from "./leaflet/gridUtils";

export interface Entity3DSnapshot {
  id: number;
  x: number;
  y: number;
  z: number;
  direction: number;
  iconType: string;
  iconVariant: string;
  iconSize: [number, number];
  opacity: number;
  name: string;
  side: Side | null;
  crew?: CrewInfo;
  isPlayer: boolean;
  isInVehicle: boolean;
  alive: AliveState;
  hitActive: boolean;
  stance?: string;
  weaponKind?: "pistol" | "rifle" | "marksman" | "mg";
  hasLauncher?: boolean;
  hasRtoBackpack?: boolean;
  /** Monotonic shot counter incremented on each fired frame for 3D recoil/muzzle animations. */
  firedSeq?: number;
  /** Monotonic grenade/smoke throw counter incremented on each throw frame. */
  grenadeSeq?: number;
  /** Monotonic shoulder-launcher fire counter incremented on each rocket/missile launch frame. */
  launcherSeq?: number;
  /** Compass bearing (deg, 0 = North, CW) toward the last shot target. */
  firedBearing?: number;
  /** Vehicle engine running flag (native v2). */
  engineOn?: boolean;
  /** Interpolated turret azimuth in degrees (native v2). */
  turretAzimuth?: number;
  /** Interpolated vehicle turret elevation in degrees (native v2). */
  turretElevation?: number;
  /** Keyframe segment velocity in Arma m/s (+X east, +Y north, +Z up). */
  vx?: number;
  vy?: number;
  vz?: number;
  /** Keyframe segment heading rate in deg/s (CW positive). */
  turnRateDegPerSec?: number;
  /** True while the entity is actively interpolating along a non-zero motion segment. */
  interpolating?: boolean;
}

export interface Projectile3DSnapshot {
  x: number;
  y: number;
  z: number;
  direction: number;
  iconUrl: string;
  iconSize: [number, number];
  opacity: number;
  text: string;
}

export interface FireLine3DSnapshot {
  fromX: number;
  fromY: number;
  fromZ: number;
  toX: number;
  toY: number;
  toZ: number;
  color: string;
  weight: number;
  opacity: number;
  animated?: boolean;
  speedMps?: number;
  airFriction?: number;
  launchOffsetSec?: number;
  distanceMeters?: number;
  flightTimeSec?: number;
  elapsedSec?: number;
  started?: boolean;
  captureDelaySec?: number;
}

export interface Briefing3DRecord {
  id: number;
  def: BriefingMarkerDef;
  state: BriefingMarkerState | null;
}

export interface Laser3DSnapshot {
  id: number;
  sourcePos: [number, number, number];
  targetPos: [number, number, number];
  code?: number;
  side?: Side;
  emitterName?: string;
  label: string;
}

export interface Map3DControllerCallbacks {
  getEntities: () => Entity3DSnapshot[];
  getProjectiles: () => Projectile3DSnapshot[];
  getFireLines: () => FireLine3DSnapshot[];
  getLasers: () => Laser3DSnapshot[];
  getBriefingMarkers: () => Briefing3DRecord[];
  getNameDisplayMode: () => "players" | "all" | "none";
  getMarkerDisplayMode: () => "all" | "noLabels" | "none";
  getProjectileLabelsVisible: () => boolean;
  getLayerVisibility: () => Record<string, boolean>;
  /** True while playback is actively advancing (used to drive continuous 3D animations and freeze when paused). */
  isPlaying?: () => boolean;
  /** True while any entity/projectile is actively interpolating or animated firelines are in flight. */
  hasActiveMotion?: () => boolean;
  fetchStyle: (url: string) => Promise<Record<string, unknown>>;
  transformRequest: (url: string) => { url: string };
  onBearingChange: (bearing: number) => void;
  onDragStart: () => void;
  onZoom: () => void;
  onClick: (armaPos: ArmaCoord) => void;
  onInitFailure: (reason?: string) => void;
  onContextMenu: (armaPos: ArmaCoord, clientX: number, clientY: number) => void;
  onDiagnosticsChange?: (diag: Map3DDiagnostics) => void;
}

export interface Map3DControllerInterface {
  setStyleUrl(styleUrl: string): void;
  setOptions(partial: Partial<Map3DOptions>): void;
  syncLayerVisibility(): void;
  invalidateBriefing(): void;
  setSelectedGrid(cell: GridCell | null, fit?: boolean): void;
  setMeasurementPath(points: readonly ArmaCoord[]): void;
  setMissionStructures?(structures: readonly import("../data/types").MissionStructureDef[]): void;
  setTerrainHideZones?(zones: readonly import("../data/types").TerrainHideZoneDef[]): void;
  gridCamera(style: number): GridCamera | undefined;
  restoreCamera(camera: GridCamera): void;
  getCenter(): ArmaCoord;
  getZoom(): number;
  getPixelsPerMeter(): number;
  getBearing(): number;
  setView(armaPos: ArmaCoord, leafletZoom?: number, animate?: boolean): void;
  fitBounds(sw: ArmaCoord, ne: ArmaCoord): void;
  resetCamera(): void;
  adjustPitch(deltaDeg: number): void;
  getDiagnostics?(): Map3DDiagnostics;
  dispose(): void;
}
