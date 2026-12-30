import type { ArmaCoord } from "../utils/coordinates";
import type { AliveState, Side } from "../data/types";

/** Optional per-shot weapon/magazine metadata preserved from native v2 recordings. */
export interface FiredShotMeta {
  weapon?: string;
  magazine?: string;
}

/** Snapshot of an entity's visual state at a single frame. */
export interface EntitySnapshot {
  id: number;
  position: ArmaCoord;
  direction: number;
  alive: AliveState;
  side: Side | null;
  name: string;
  iconType: string;
  isPlayer: boolean;
  isInVehicle: boolean;
  /** If the unit fired this frame, all projectile target positions. */
  firedTargets?: ArmaCoord[];
  /** Parallel per-shot weapon/magazine metadata when recorded (native v2). */
  firedMeta?: Array<FiredShotMeta | undefined>;
  /** Arma getObjectFOV (tan of half-angle) when this is a flying Zeus camera. */
  fov?: number;
  /** Look-vector Z, used to shorten the FOV cone when looking down. */
  pitch?: number;
  /** Unit being remote-controlled by this Zeus entity, if any. */
  controllingUnitId?: number;
  /** Recorded soldier stance (STAND, CROUCH, PRONE) when present in v2 recordings. */
  stance?: string;
  /** Per-frame unit type/role when recorded in the frame state. */
  role?: string;
  /** Recorded vehicle seat role (driver, gunner, commander, Turret, cargo) when present in v2 recordings. */
  vehicleRole?: string;
  /** Vehicle engine running flag (native v2). */
  engineOn?: boolean;
  /** Vehicle turret azimuth in degrees (native v2). */
  turretAzimuth?: number;
  /** Vehicle turret elevation in degrees (native v2). */
  turretElevation?: number;
}
