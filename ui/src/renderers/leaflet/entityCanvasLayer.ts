import L from "leaflet";
import type { ArmaCoord } from "../../utils/coordinates";
import type { AliveState, Side } from "../../data/types";
import type {
  EntityMarkerOpts,
  EntityMarkerState,
  CrewInfo,
  LaserOverlay,
} from "../renderer.types";
import { closestEquivalentAngle, SKIP_ANIMATION_DISTANCE } from "../../utils/math";
import { armaFovToDegrees } from "../../playback/zeus";
import {
  DEFAULT_AIR_FRICTION,
  DEFAULT_BULLET_SPEED_MPS,
  ballisticFlightTime,
  ballisticProgress,
} from "../../playback/ballistics";
import { CanvasIconCache, resolveVariant } from "./canvasIcons";
import { getGridLevelsForScale, computeGridLines } from "./gridUtils";
import { drawCrewRoleIcon, VEHICLE_CREW_ROLE_LABELS } from "../vehicleCrewRole";

/** Map Side enum to bright hex color for canvas drawing. */
const SIDE_COLORS: Record<Side, string> = {
  WEST: "#00a8ff",
  EAST: "#ff0000",
  GUER: "#00cc00",
  CIV: "#c900ff",
  VIRTUAL: "#c9a227",
};

/** Duration of the hit flash color tint in milliseconds. */
const HIT_FLASH_DURATION_MS = 300;

/** Hit flash glow color (yellow-orange). Alpha controlled via globalAlpha. */
const HIT_FLASH_COLOR = "#ffc800";

/** Compare CrewInfo structurally so unchanged crew doesn't bust label measurement cache. */
function sameCrew(a: CrewInfo | undefined, b: CrewInfo | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.count !== b.count || a.names.length !== b.names.length) return false;
  for (let i = 0; i < a.names.length; i++) {
    if (a.names[i] !== b.names[i]) return false;
  }
  const am = a.members;
  const bm = b.members;
  if (am === bm) return true;
  if (!am || !bm || am.length !== bm.length) return false;
  for (let i = 0; i < am.length; i++) {
    if (am[i].name !== bm[i].name || am[i].role !== bm[i].role) return false;
  }
  return true;
}

// --------------- Internal entity state ---------------

interface CanvasEntity {
  id: number;

  // Interpolation (Arma coordinate space, meters)
  prevX: number;
  prevY: number;
  prevZ: number;
  prevDir: number;
  targetX: number;
  targetY: number;
  targetZ: number;
  targetDir: number;
  interpProgress: number; // 0 → 1
  interpStartMs: number;
  interpDurSec: number;
  segVx: number;
  segVy: number;
  segVz: number;
  segTurnRate: number;

  // Visual state
  iconType: string;
  iconVariant: string;
  iconSize: [number, number];
  opacity: number;

  // Label / visibility
  name: string;
  side: Side | null;
  crew: CrewInfo | undefined;
  isPlayer: boolean;
  isInVehicle: boolean;
  alive: AliveState;

  // Cached container pixel position — reused during zoom so the CSS transform
  // handles position animation while we counter-scale icons.
  cachedPx: number;
  cachedPy: number;
  cachedDir: number;

  // Hit flash — wall-clock fade-out managed by canvas render loop
  hitStartTime: number; // 0 = no active hit

  // Cached label measurement (invalidated on entity update or font size change)
  cachedLabelMaxW: number;
  cachedLabelFontSize: number;

  fov?: number;
  pitch?: number;
  stance?: string;
  weaponKind?: "pistol" | "rifle" | "marksman" | "mg";
  hasLauncher?: boolean;
  hasRtoBackpack?: boolean;
  firedSeq: number;
  grenadeSeq: number;
  launcherSeq: number;
  firedBearing?: number;
  engineOn?: boolean;
  prevTurretAzimuth?: number;
  targetTurretAzimuth?: number;
  prevTurretElevation?: number;
  targetTurretElevation?: number;
  turretInterpProgress: number;
  turretInterpStartMs: number;
  turretInterpDurSec: number;
}

interface CanvasProjectile {
  id: number;
  prevX: number;
  prevY: number;
  prevZ: number;
  prevDir: number;
  targetX: number;
  targetY: number;
  targetZ: number;
  targetDir: number;
  interpProgress: number;
  interpStartMs: number;
  interpDurSec: number;
  iconUrl: string;
  iconSize: [number, number];
  opacity: number;
  cachedPx: number;
  cachedPy: number;
  cachedDir: number;
  text: string;
}

export interface ProjectileOpts {
  iconUrl: string;
  iconSize: [number, number];
  text?: string;
}

export interface ProjectileState {
  position: ArmaCoord;
  direction: number;
  alpha: number;
}

export interface FireLine {
  // Arma coordinate space (meters)
  fromX: number;
  fromY: number;
  fromZ?: number;
  toX: number;
  toY: number;
  toZ?: number;

  // Visual
  color: string;
  weight: number;
  opacity: number;

  // Cached pixel positions for zoom
  cachedFromPx: number;
  cachedFromPy: number;
  cachedToPx: number;
  cachedToPy: number;

  // Optional ballistic extrapolation state (advanced trajectory mode)
  animated?: boolean;
  speedMps?: number;
  airFriction?: number;
  launchOffsetSec?: number;
  captureDelaySec?: number;
  distanceMeters?: number;
  flightTimeSec?: number;
  elapsedSec?: number;
  /** True once this shot has advanced during playback, so pausing freezes it mid-flight. */
  started?: boolean;
}

interface CanvasLaser {
  id: number;
  sourcePos: [number, number, number];
  targetPos: [number, number, number];
  code?: number;
  side?: Side;
  emitterName?: string;
  label: string;
  cachedSrcPx: number;
  cachedSrcPy: number;
  cachedTgtPx: number;
  cachedTgtPy: number;
}

// --------------- Config passed from the renderer ---------------

export interface EntityCanvasConfig {
  armaToLatLng: (coords: ArmaCoord) => L.LatLng;
  iconCache: CanvasIconCache;
  getZoom: () => number;
  isMapLibreMode: boolean;
  nameDisplayMode: () => "players" | "all" | "none";
  layerVisible: () => boolean;
  projectileLayerVisible: () => boolean;
  projectileLabelsVisible: () => boolean;
  // Grid
  worldSize: number;
  latLngToArma: (latlng: L.LatLng) => ArmaCoord;
}

// --------------- Canvas layer ---------------

export class EntityCanvasLayer {
  private map: L.Map;
  private config: EntityCanvasConfig;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private dpr = 1;

  private entities = new Map<number, CanvasEntity>();
  private projectiles = new Map<number, CanvasProjectile>();

  private smoothing = false;
  private interpDurationSec = 1;
  private playbackClockMs = 0;
  private lastClockWallMs = 0;
  private zooming = false;
  private zoomScale = 1;
  // Snapshot of the map center/zoom when the canvas was last drawn (pre-zoom).
  // Used by zoom transforms to compute the correct scale/offset.
  private drawnCenter: L.LatLng | null = null;
  private drawnZoom = 0;
  private fireLines: FireLine[] = [];
  private lasers: CanvasLaser[] = [];
  private gridVisible = false;
  private hiddenIn3D = false;

  // Cached grid state — frozen during zoom so the CSS transform handles
  // the animation instead of re-projecting every frame (same as entities).
  private gridCachedSwX = 0;
  private gridCachedSwY = 0;
  private gridCachedNeX = 0;
  private gridCachedNeY = 0;

  // Precomputed affine projection: px = projAx*arma_x + projBx*arma_y + projCx
  private projAx = 0;
  private projBx = 0;
  private projCx = 0;
  private projAy = 0;
  private projBy = 0;
  private projCy = 0;

  // Reusable offscreen canvas for per-icon hit tint (avoids source-atop bleed)
  private hitCanvas: OffscreenCanvas;
  private hitCtx: OffscreenCanvasRenderingContext2D;

  private animFrameId: number | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private dirty = true;
  private hasActiveHitFlash = false;
  private lastIconVersion = -1;
  private lastLayerVisible: boolean | null = null;
  private lastProjectileLayerVisible: boolean | null = null;
  private lastProjectileLabelsVisible: boolean | null = null;
  private lastNameDisplayMode: "players" | "all" | "none" | null = null;
  private lastCenterLat = Number.NaN;
  private lastCenterLng = Number.NaN;
  private lastZoom = Number.NaN;

  // Reusable per-frame label render queues (avoid per-frame object/array allocations)
  private simpleLabelQueue: Array<{ e: CanvasEntity; px: number; baseY: number }> = [];
  private crewLabelQueue: Array<{ e: CanvasEntity; px: number; baseY: number }> = [];
  private projectileLabelQueue: Array<{ text: string; px: number; labelY: number; opacity: number }> = [];

  constructor(map: L.Map, config: EntityCanvasConfig) {
    this.map = map;
    this.config = config;

    // Create canvas element. We set transform-origin:0 0 to match Leaflet's
    // zoom transform math (translate3d + scale with origin at top-left).
    this.canvas = document.createElement("canvas");
    this.canvas.style.cssText =
      "position:absolute;inset:0;pointer-events:none;z-index:625;transform-origin:0 0;";
    this.ctx = this.canvas.getContext("2d")!;

    // Small offscreen canvas for isolated per-icon hit tint
    this.hitCanvas = new OffscreenCanvas(64, 64);
    this.hitCtx = this.hitCanvas.getContext("2d")!;

    // Insert into map container
    map.getContainer().appendChild(this.canvas);

    // Size canvas to match container
    this.resize();

    // Watch for container resizes
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(map.getContainer());

    // Zoom animation: apply CSS translate3d+scale during zoom, then redraw
    // fresh on completion. The canvas is outside Leaflet's _mapPane so the
    // standard .leaflet-zoom-anim .leaflet-zoom-animated CSS transition
    // doesn't apply — we manage the transition manually in onZoomAnim.
    map.on("zoomanim", this.onZoomAnim, this);
    map.on("move zoom viewreset resize", this.markDirty, this);
    // Listen for the CSS transition completing to know when to clear the
    // transform and resume normal rendering. This replaces zoomend for
    // transform cleanup, preventing the transform from being cleared
    // before the animation visually finishes.
    this.onTransitionEnd = this.onTransitionEnd.bind(this);
    this.canvas.addEventListener("transitionend", this.onTransitionEnd);

    // Start render loop
    this.startRenderLoop();
  }

  private markDirty(): void {
    this.dirty = true;
  }

  /**
   * Advance the shared monotonic playback clock using the same foreground hitch
   * clamp (100 ms) and background-tab discard (> 1000 ms) as PlaybackEngine,
   * keeping 3D interpolation and animation lockstepped without dual-rAF phase drift.
   */
  private advanceClock(now: number): void {
    if (!this.smoothing) {
      this.lastClockWallMs = now;
      return;
    }
    if (this.lastClockWallMs <= 0) {
      this.lastClockWallMs = now;
      return;
    }
    let delta = now - this.lastClockWallMs;
    this.lastClockWallMs = now;
    if (delta > 1000 || delta < 0) {
      delta = 0;
    } else if (delta > 100) {
      delta = 100;
    }
    this.playbackClockMs += delta;
  }

  private getProgress(interpProgress: number, interpStartMs: number, interpDurSec: number): number {
    if (!this.smoothing || interpProgress >= 1) return interpProgress;
    const elapsedSec = Math.max(0, (this.playbackClockMs - interpStartMs) / 1000);
    const wallT = Math.min(1, elapsedSec / interpDurSec);
    return Math.max(interpProgress, wallT);
  }

  // --------------- Public API ---------------

  addEntity(id: number, opts: EntityMarkerOpts): void {
    const iconType = this.config.iconCache.resolveType(opts.iconType);
    const variant = resolveVariant(1, opts.side, false);
    this.entities.set(id, {
      id,
      prevX: opts.position[0],
      prevY: opts.position[1],
      prevZ: opts.position[2] ?? 0,
      prevDir: opts.direction,
      targetX: opts.position[0],
      targetY: opts.position[1],
      targetZ: opts.position[2] ?? 0,
      targetDir: opts.direction,
      interpProgress: 1, // start at target
      interpStartMs: this.playbackClockMs,
      interpDurSec: this.interpDurationSec,
      segVx: 0,
      segVy: 0,
      segVz: 0,
      segTurnRate: 0,
      iconType,
      iconVariant: variant,
      iconSize: this.config.iconCache.getSize(iconType),
      opacity: 1,
      name: opts.name,
      side: opts.side,
      crew: opts.crew,
      isPlayer: opts.isPlayer,
      isInVehicle: false,
      alive: 1,
      cachedPx: 0,
      cachedPy: 0,
      cachedDir: 0,
      hitStartTime: 0,
      cachedLabelMaxW: 0,
      cachedLabelFontSize: 0,
      fov: opts.fov,
      pitch: opts.pitch,
      firedSeq: 0,
      grenadeSeq: 0,
      launcherSeq: 0,
      turretInterpProgress: 1,
      turretInterpStartMs: this.playbackClockMs,
      turretInterpDurSec: this.interpDurationSec,
    });
    this.dirty = true;
  }

  updateEntity(id: number, state: EntityMarkerState): void {
    const e = this.entities.get(id);
    if (!e) return;

    const now = performance.now();
    this.advanceClock(now);
    const t = this.getProgress(e.interpProgress, e.interpStartMs, e.interpDurSec);

    const nextX = state.position[0];
    const nextY = state.position[1];
    const nextZ = state.position[2] ?? 0;
    const targetDirEquiv = closestEquivalentAngle(e.targetDir, state.direction);
    const sameSpatialTarget =
      e.targetX === nextX &&
      e.targetY === nextY &&
      e.targetZ === nextZ &&
      Math.abs(targetDirEquiv - e.targetDir) < 1e-4 &&
      e.isInVehicle === state.isInVehicle;

    const exitingVehicle = e.isInVehicle && !state.isInVehicle;
    let snapped = false;

    if (sameSpatialTarget && this.smoothing) {
      // Same recording-frame metadata refresh (e.g. async player inventory/radio sidecar
      // load): keep the active tween running uninterrupted so movement never decelerates.
      e.interpProgress = t;
      if (t >= 1) {
        e.segVx = 0;
        e.segVy = 0;
        e.segVz = 0;
        e.segTurnRate = 0;
      }
    } else {
      // Snapshot current interpolated position as new "previous"
      e.prevX = e.prevX + (e.targetX - e.prevX) * t;
      e.prevY = e.prevY + (e.targetY - e.prevY) * t;
      e.prevZ = e.prevZ + (e.targetZ - e.prevZ) * t;
      e.prevDir = e.prevDir + (e.targetDir - e.prevDir) * t;

      // Set new target
      e.targetX = nextX;
      e.targetY = nextY;
      e.targetZ = nextZ;
      e.targetDir = closestEquivalentAngle(e.prevDir, state.direction);

      // Snap immediately for teleports, smoothing off, or vehicle exit
      // (units re-appearing after being hidden in a vehicle must not interpolate
      // from their stale pre-vehicle position).
      const dx = e.targetX - e.prevX;
      const dy = e.targetY - e.prevY;
      const dz = e.targetZ - e.prevZ;
      const dDir = e.targetDir - e.prevDir;
      const dist = Math.sqrt(dx * dx + dy * dy);
      const moved = dist > 1e-3 || Math.abs(dz) > 1e-3 || Math.abs(dDir) > 0.05;
      if (dist > SKIP_ANIMATION_DISTANCE || !this.smoothing || exitingVehicle || !moved) {
        e.prevX = e.targetX;
        e.prevY = e.targetY;
        e.prevZ = e.targetZ;
        e.prevDir = e.targetDir;
        e.interpProgress = 1;
        e.interpStartMs = this.playbackClockMs;
        e.interpDurSec = this.interpDurationSec;
        e.segVx = 0;
        e.segVy = 0;
        e.segVz = 0;
        e.segTurnRate = 0;
        snapped = dist > SKIP_ANIMATION_DISTANCE || !this.smoothing || exitingVehicle;
      } else {
        const dur = this.interpDurationSec;
        e.interpProgress = 0;
        e.interpStartMs = this.playbackClockMs;
        e.interpDurSec = dur;
        e.segVx = dx / dur;
        e.segVy = dy / dur;
        e.segVz = dz / dur;
        e.segTurnRate = dDir / dur;
      }
    }

    // Update visual state
    const iconType = this.config.iconCache.resolveType(state.iconType);
    // Trigger hit flash on new hit events (wall-clock timer)
    if (state.hit && state.alive !== 0) {
      e.hitStartTime = now;
      this.hasActiveHitFlash = true;
    }
    const labelChanged = e.name !== state.name || !sameCrew(e.crew, state.crew);
    e.iconVariant = resolveVariant(state.alive, state.side, false);
    e.iconType = iconType;
    e.iconSize = this.config.iconCache.getSize(iconType);
    e.opacity = state.isInVehicle ? 0 : state.alive === 0 ? 0.4 : 1;
    e.name = state.name;
    e.side = state.side;
    e.crew = state.crew;
    e.isPlayer = state.isPlayer;
    e.isInVehicle = state.isInVehicle;
    e.alive = state.alive;
    if (labelChanged) {
      e.cachedLabelFontSize = 0; // invalidate label measurement cache only when text changes
    }
    e.fov = state.fov;
    e.pitch = state.pitch;
    e.stance = state.stance;
    e.weaponKind = state.weaponKind;
    e.hasLauncher = state.hasLauncher;
    e.hasRtoBackpack = state.hasRtoBackpack;
    if (state.fired) {
      e.firedSeq++;
      e.firedBearing = state.firedBearing;
    }
    if (state.grenadeThrown) {
      e.grenadeSeq++;
    }
    if (state.launcherFired) {
      e.launcherSeq++;
    }
    e.engineOn = state.engineOn;
    const turretT = this.getProgress(
      e.turretInterpProgress,
      e.turretInterpStartMs,
      e.turretInterpDurSec,
    );
    let turretChanged = false;
    if (state.turretAzimuth !== undefined) {
      if (e.targetTurretAzimuth === undefined || snapped || !this.smoothing) {
        e.prevTurretAzimuth = state.turretAzimuth;
        e.targetTurretAzimuth = state.turretAzimuth;
      } else {
        const curTurret = e.prevTurretAzimuth! + (e.targetTurretAzimuth - e.prevTurretAzimuth!) * turretT;
        const nextTurret = closestEquivalentAngle(curTurret, state.turretAzimuth);
        if (Math.abs(closestEquivalentAngle(e.targetTurretAzimuth, state.turretAzimuth) - e.targetTurretAzimuth) > 1e-4) {
          e.prevTurretAzimuth = curTurret;
          e.targetTurretAzimuth = nextTurret;
          if (Math.abs(nextTurret - curTurret) > 0.05) turretChanged = true;
        }
      }
    } else {
      e.prevTurretAzimuth = undefined;
      e.targetTurretAzimuth = undefined;
    }
    if (state.turretElevation !== undefined) {
      if (e.targetTurretElevation === undefined || snapped || !this.smoothing) {
        e.prevTurretElevation = state.turretElevation;
        e.targetTurretElevation = state.turretElevation;
      } else if (Math.abs(state.turretElevation - e.targetTurretElevation) > 1e-4) {
        const curElev = e.prevTurretElevation! + (e.targetTurretElevation - e.prevTurretElevation!) * turretT;
        e.prevTurretElevation = curElev;
        e.targetTurretElevation = state.turretElevation;
        if (Math.abs(state.turretElevation - curElev) > 0.05) turretChanged = true;
      }
    } else {
      e.prevTurretElevation = undefined;
      e.targetTurretElevation = undefined;
    }
    if (turretChanged) {
      e.turretInterpProgress = 0;
      e.turretInterpStartMs = this.playbackClockMs;
      e.turretInterpDurSec = this.interpDurationSec;
    } else if (
      snapped ||
      !this.smoothing ||
      (e.targetTurretAzimuth === undefined && e.targetTurretElevation === undefined)
    ) {
      e.turretInterpProgress = 1;
      e.turretInterpStartMs = this.playbackClockMs;
      e.turretInterpDurSec = this.interpDurationSec;
    } else {
      e.turretInterpProgress = turretT;
    }
    this.dirty = true;
  }

  removeEntity(id: number): void {
    if (this.entities.delete(id)) {
      this.dirty = true;
    }
  }

  setSmoothingEnabled(enabled: boolean, frameIntervalSec?: number): void {
    const now = performance.now();
    this.advanceClock(now);
    const nextDur =
      frameIntervalSec !== undefined
        ? frameIntervalSec > 0
          ? frameIntervalSec
          : 1
        : this.interpDurationSec;

    // Freeze/rebase active tweens at their exact visual progress so pausing or
    // changing playback speed never snaps or jumps entity positions.
    for (const e of this.entities.values()) {
      const t = this.getProgress(e.interpProgress, e.interpStartMs, e.interpDurSec);
      e.interpProgress = t;
      if (enabled && t < 1) {
        const scale = e.interpDurSec / nextDur;
        e.interpDurSec = nextDur;
        e.interpStartMs = this.playbackClockMs - t * nextDur * 1000;
        e.segVx *= scale;
        e.segVy *= scale;
        e.segVz *= scale;
        e.segTurnRate *= scale;
      }
      const tt = this.getProgress(e.turretInterpProgress, e.turretInterpStartMs, e.turretInterpDurSec);
      e.turretInterpProgress = tt;
      if (enabled && tt < 1) {
        e.turretInterpDurSec = nextDur;
        e.turretInterpStartMs = this.playbackClockMs - tt * nextDur * 1000;
      }
    }
    for (const p of this.projectiles.values()) {
      const t = this.getProgress(p.interpProgress, p.interpStartMs, p.interpDurSec);
      p.interpProgress = t;
      if (enabled && t < 1) {
        p.interpDurSec = nextDur;
        p.interpStartMs = this.playbackClockMs - t * nextDur * 1000;
      }
    }

    this.smoothing = enabled;
    this.interpDurationSec = nextDur;
    this.lastClockWallMs = now;
    this.dirty = true;
    // Don't snap on disable — entities freeze at their current interpolated
    // position. Seeking while paused snaps via updateEntity() instead.
  }

  setFireLines(lines: FireLine[]): void {
    this.fireLines = lines;
    this.dirty = true;
  }

  clearFireLines(): void {
    if (this.fireLines.length > 0) {
      this.fireLines = [];
      this.dirty = true;
    }
  }

  setLasers(lasers: readonly LaserOverlay[]): void {
    this.lasers = lasers.map((laser) => ({
      id: laser.id,
      sourcePos: laser.sourcePos,
      targetPos: laser.targetPos,
      code: laser.code,
      side: laser.side,
      emitterName: laser.emitterName,
      label: laser.label,
      cachedSrcPx: 0,
      cachedSrcPy: 0,
      cachedTgtPx: 0,
      cachedTgtPy: 0,
    }));
    this.dirty = true;
  }

  setGridVisible(visible: boolean): void {
    if (this.gridVisible !== visible) {
      this.gridVisible = visible;
      this.dirty = true;
    }
  }

  /**
   * When CesiumJS 3D covers the viewport, skip expensive 2D canvas clears/draws
   * while still advancing smooth entity/projectile/fireline interpolation.
   */
  setHiddenIn3D(hidden: boolean): void {
    if (this.hiddenIn3D === hidden) return;
    this.hiddenIn3D = hidden;
    if (!hidden) {
      this.dirty = true;
    }
  }

  addProjectile(id: number, opts: ProjectileOpts): void {
    this.projectiles.set(id, {
      id,
      prevX: 0, prevY: 0, prevZ: 0, prevDir: 0,
      targetX: 0, targetY: 0, targetZ: 0, targetDir: 0,
      interpProgress: 1,
      interpStartMs: this.playbackClockMs,
      interpDurSec: this.interpDurationSec,
      iconUrl: opts.iconUrl,
      iconSize: opts.iconSize,
      // Start invisible — renderProjectiles skips opacity===0.
      // First updateProjectile sets real alpha and snaps position
      // (distance from origin triggers SKIP_ANIMATION_DISTANCE).
      opacity: 0,
      cachedPx: 0, cachedPy: 0, cachedDir: 0,
      text: opts.text ?? "",
    });
    this.dirty = true;
  }

  updateProjectile(id: number, state: ProjectileState): void {
    const p = this.projectiles.get(id);
    if (!p) return;

    this.advanceClock(performance.now());
    // Snapshot current interpolated position as new "previous"
    const t = this.getProgress(p.interpProgress, p.interpStartMs, p.interpDurSec);
    p.prevX = p.prevX + (p.targetX - p.prevX) * t;
    p.prevY = p.prevY + (p.targetY - p.prevY) * t;
    p.prevZ = p.prevZ + (p.targetZ - p.prevZ) * t;
    p.prevDir = p.prevDir + (p.targetDir - p.prevDir) * t;

    p.targetX = state.position[0];
    p.targetY = state.position[1];
    p.targetZ = state.position[2] ?? 0;
    p.targetDir = closestEquivalentAngle(p.prevDir, state.direction);
    p.opacity = state.alpha;

    // MarkerManager provides per-frame interpolated positions, so the
    // distance between updates is small. Canvas interpolation adds
    // sub-frame smoothing (same pattern as entities).
    const dx = p.targetX - p.prevX;
    const dy = p.targetY - p.prevY;
    const dist = Math.sqrt(dx * dx + dy * dy);
    if (dist > SKIP_ANIMATION_DISTANCE || !this.smoothing) {
      p.prevX = p.targetX;
      p.prevY = p.targetY;
      p.prevZ = p.targetZ;
      p.prevDir = p.targetDir;
      p.interpProgress = 1;
      p.interpStartMs = this.playbackClockMs;
      p.interpDurSec = this.interpDurationSec;
    } else {
      p.interpProgress = 0;
      p.interpStartMs = this.playbackClockMs;
      p.interpDurSec = this.interpDurationSec;
    }
    this.dirty = true;
  }

  removeProjectile(id: number): void {
    if (this.projectiles.delete(id)) {
      this.dirty = true;
    }
  }

  isSmoothing(): boolean {
    return this.smoothing;
  }

  /** True when any entity/projectile is actively interpolating or animated firelines are in flight. */
  hasActiveMotion(): boolean {
    if (!this.smoothing) return false;
    this.advanceClock(performance.now());
    for (const e of this.entities.values()) {
      if (
        !e.isInVehicle &&
        e.opacity > 0 &&
        (this.getProgress(e.interpProgress, e.interpStartMs, e.interpDurSec) < 1 ||
          this.getProgress(e.turretInterpProgress, e.turretInterpStartMs, e.turretInterpDurSec) < 1)
      ) {
        return true;
      }
    }
    for (const p of this.projectiles.values()) {
      if (p.opacity > 0 && this.getProgress(p.interpProgress, p.interpStartMs, p.interpDurSec) < 1) {
        return true;
      }
    }
    for (const fl of this.fireLines) {
      if (fl.animated) return true;
    }
    return false;
  }

  /** Current interpolated entity snapshots for 3D overlay rendering. */
  get3DEntities(): import("../map3d.types").Entity3DSnapshot[] {
    const now = performance.now();
    this.advanceClock(now);
    const out: import("../map3d.types").Entity3DSnapshot[] = [];
    for (const e of this.entities.values()) {
      const t = this.getProgress(e.interpProgress, e.interpStartMs, e.interpDurSec);
      const turretT = this.getProgress(e.turretInterpProgress, e.turretInterpStartMs, e.turretInterpDurSec);
      const interpolating = this.smoothing && (t < 1 || turretT < 1);
      const turretAzimuth =
        e.prevTurretAzimuth !== undefined && e.targetTurretAzimuth !== undefined
          ? e.prevTurretAzimuth + (e.targetTurretAzimuth - e.prevTurretAzimuth) * turretT
          : undefined;
      const turretElevation =
        e.prevTurretElevation !== undefined && e.targetTurretElevation !== undefined
          ? e.prevTurretElevation + (e.targetTurretElevation - e.prevTurretElevation) * turretT
          : undefined;
      out.push({
        id: e.id,
        x: e.prevX + (e.targetX - e.prevX) * t,
        y: e.prevY + (e.targetY - e.prevY) * t,
        z: e.prevZ + (e.targetZ - e.prevZ) * t,
        direction: e.prevDir + (e.targetDir - e.prevDir) * t,
        iconType: e.iconType,
        iconVariant: e.iconVariant,
        iconSize: e.iconSize,
        opacity: e.opacity,
        name: e.name,
        side: e.side,
        crew: e.crew,
        isPlayer: e.isPlayer,
        isInVehicle: e.isInVehicle,
        alive: e.alive,
        hitActive: e.hitStartTime > 0 && now - e.hitStartTime < HIT_FLASH_DURATION_MS,
        stance: e.stance,
        weaponKind: e.weaponKind,
        hasLauncher: e.hasLauncher,
        hasRtoBackpack: e.hasRtoBackpack,
        firedSeq: e.firedSeq,
        grenadeSeq: e.grenadeSeq,
        launcherSeq: e.launcherSeq,
        firedBearing: e.firedBearing,
        engineOn: e.engineOn,
        turretAzimuth,
        turretElevation,
        vx: interpolating ? e.segVx : 0,
        vy: interpolating ? e.segVy : 0,
        vz: interpolating ? e.segVz : 0,
        turnRateDegPerSec: interpolating ? e.segTurnRate : 0,
        interpolating,
      });
    }
    return out;
  }

  /** Current interpolated projectile snapshots for 3D overlay rendering. */
  get3DProjectiles(): import("../map3d.types").Projectile3DSnapshot[] {
    this.advanceClock(performance.now());
    const out: import("../map3d.types").Projectile3DSnapshot[] = [];
    for (const p of this.projectiles.values()) {
      const t = this.getProgress(p.interpProgress, p.interpStartMs, p.interpDurSec);
      out.push({
        x: p.prevX + (p.targetX - p.prevX) * t,
        y: p.prevY + (p.targetY - p.prevY) * t,
        z: p.prevZ + (p.targetZ - p.prevZ) * t,
        direction: p.prevDir + (p.targetDir - p.prevDir) * t,
        iconUrl: p.iconUrl,
        iconSize: p.iconSize,
        opacity: p.opacity,
        text: p.text,
      });
    }
    return out;
  }

  /** Current fireline snapshots for 3D overlay rendering. */
  get3DFireLines(): import("../map3d.types").FireLine3DSnapshot[] {
    return this.fireLines.map((fl) => ({
      fromX: fl.fromX,
      fromY: fl.fromY,
      fromZ: fl.fromZ ?? 0,
      toX: fl.toX,
      toY: fl.toY,
      toZ: fl.toZ ?? 0,
      color: fl.color,
      weight: fl.weight,
      opacity: fl.opacity,
      animated: fl.animated,
      speedMps: fl.speedMps,
      airFriction: fl.airFriction,
      launchOffsetSec: fl.launchOffsetSec,
      distanceMeters: fl.distanceMeters,
      flightTimeSec: fl.flightTimeSec,
      elapsedSec: fl.elapsedSec,
      started: fl.started,
      captureDelaySec: fl.captureDelaySec,
    }));
  }

  /** Current laser designator snapshots for 3D overlay rendering. */
  get3DLasers(): import("../map3d.types").Laser3DSnapshot[] {
    return this.lasers.map((laser) => ({
      id: laser.id,
      sourcePos: laser.sourcePos,
      targetPos: laser.targetPos,
      code: laser.code,
      side: laser.side,
      emitterName: laser.emitterName,
      label: laser.label,
    }));
  }

  dispose(): void {
    if (this.animFrameId !== null) {
      cancelAnimationFrame(this.animFrameId);
      this.animFrameId = null;
    }
    this.map.off("zoomanim", this.onZoomAnim, this);
    this.map.off("move zoom viewreset resize", this.markDirty, this);
    this.canvas.removeEventListener("transitionend", this.onTransitionEnd);
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.canvas.remove();
    this.entities.clear();
    this.projectiles.clear();
    this.fireLines = [];
    this.lasers = [];
  }

  // --------------- Zoom animation ---------------

  /**
   * Leaflet fires zoomanim with the target center/zoom. We compute a CSS
   * translate3d + scale transform matching Leaflet's own formula (see
   * L.Renderer._updateTransform). The CSS transition animates it smoothly.
   *
   * This works in BOTH legacy and MapLibre modes because even when MapLibre
   * jumps Leaflet's internal zoom instantly, zoomanim still provides the
   * correct target values relative to our drawnCenter/drawnZoom snapshot.
   */
  private onZoomAnim(ev: L.ZoomAnimEvent): void {
    if (!this.drawnCenter) return;
    const scale = this.map.getZoomScale(ev.zoom, this.drawnZoom);
    const viewHalf = this.map.getSize().multiplyBy(0.5);
    const currentCenterPoint = this.map.project(this.drawnCenter, ev.zoom);
    const destCenterPoint = this.map.project(ev.center, ev.zoom);
    const centerOffset = destCenterPoint.subtract(currentCenterPoint);
    const offset = viewHalf.multiplyBy(-scale).add(viewHalf).subtract(centerOffset);

    this.zoomScale = scale;
    this.zooming = true;
    this.dirty = true;
    // Enable CSS transition, then apply transform. The canvas is outside
    // _mapPane so the standard .leaflet-zoom-anim descendant rule doesn't
    // apply — we set the transition directly on the element.
    this.canvas.style.transition =
      "transform 0.25s cubic-bezier(0,0,0.25,1)";
    this.canvas.style.transform =
      `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale})`;
  }

  /** Called when the CSS transition on the canvas finishes. */
  private onTransitionEnd(): void {
    this.canvas.style.transition = "";
    this.canvas.style.transform = "";
    this.zooming = false;
    this.zoomScale = 1;
    this.dirty = true;
  }

  // --------------- Internals ---------------

  private resize(): void {
    const dpr = window.devicePixelRatio || 1;
    const container = this.map.getContainer();
    const w = container.clientWidth;
    const h = container.clientHeight;
    this.canvas.width = w * dpr;
    this.canvas.height = h * dpr;
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;
    this.dpr = dpr;
    this.dirty = true;
  }

  private needsRender(): boolean {
    if (this.dirty || this.smoothing || this.zooming || this.hasActiveHitFlash) {
      return true;
    }
    const iconVersion = this.config.iconCache.version ?? 0;
    if (iconVersion !== this.lastIconVersion) return true;
    if (this.config.layerVisible() !== this.lastLayerVisible) return true;
    if (this.config.projectileLayerVisible() !== this.lastProjectileLayerVisible) return true;
    if (this.config.projectileLabelsVisible() !== this.lastProjectileLabelsVisible) return true;
    if (this.config.nameDisplayMode() !== this.lastNameDisplayMode) return true;
    const zoom = this.config.getZoom();
    if (zoom !== this.lastZoom) return true;
    const center = this.map.getCenter();
    if (center && (center.lat !== this.lastCenterLat || center.lng !== this.lastCenterLng)) {
      return true;
    }
    return false;
  }

  private startRenderLoop(): void {
    let lastTime = 0;
    const loop = (time: number) => {
      // Always advance lastTime (even when idle-skipping) so resuming from a
      // pause gets one normal rAF delta. Discard >1s background-tab gaps (matching
      // PlaybackEngine and advanceClock) and clamp foreground hitches to 100ms.
      const rawDt = lastTime === 0 ? 0 : (time - lastTime) / 1000;
      lastTime = time;
      if (this.needsRender()) {
        const dt = rawDt > 1 || rawDt < 0 ? 0 : Math.min(rawDt, 0.1);
        this.render(dt);
      }
      this.animFrameId = requestAnimationFrame(loop);
    };
    this.animFrameId = requestAnimationFrame(loop);
  }

  private render(dt: number): void {
    const ctx = this.ctx;
    const dpr = this.dpr;
    const w = this.canvas.width / dpr;
    const h = this.canvas.height / dpr;

    const entityLayerVisible = this.config.layerVisible();
    const projectileLayerVisible = this.config.projectileLayerVisible();
    const projectileLabelsVisible = this.config.projectileLabelsVisible();
    const nameDisplayMode = this.config.nameDisplayMode();
    this.dirty = false;
    this.lastIconVersion = this.config.iconCache.version ?? 0;
    this.lastLayerVisible = entityLayerVisible;
    this.lastProjectileLayerVisible = projectileLayerVisible;
    this.lastProjectileLabelsVisible = projectileLabelsVisible;
    this.lastNameDisplayMode = nameDisplayMode;
    this.lastZoom = this.config.getZoom();

    if (this.hiddenIn3D) {
      this.dirty = false;
      if (this.smoothing) {
        this.advanceClock(performance.now());
        const interpDur = this.interpDurationSec > 0 ? this.interpDurationSec : 1;
        const step = dt / interpDur;
        for (const fl of this.fireLines) {
          if (!fl.animated) continue;
          const captureDelaySec = fl.captureDelaySec && fl.captureDelaySec > 0 ? fl.captureDelaySec : 1;
          fl.elapsedSec = (fl.elapsedSec ?? 0) + dt * (captureDelaySec / interpDur);
          fl.started = true;
        }
        for (const e of this.entities.values()) {
          if (e.interpProgress < 1) {
            e.interpProgress = Math.max(
              this.getProgress(e.interpProgress, e.interpStartMs, e.interpDurSec),
              Math.min(1, e.interpProgress + step),
            );
          }
          if (e.turretInterpProgress < 1) {
            e.turretInterpProgress = Math.max(
              this.getProgress(e.turretInterpProgress, e.turretInterpStartMs, e.turretInterpDurSec),
              Math.min(1, e.turretInterpProgress + step),
            );
          }
        }
        for (const p of this.projectiles.values()) {
          if (p.interpProgress < 1) {
            p.interpProgress = Math.max(
              this.getProgress(p.interpProgress, p.interpStartMs, p.interpDurSec),
              Math.min(1, p.interpProgress + step),
            );
          }
        }
      }
      return;
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    if (this.smoothing) {
      const interpDur = this.interpDurationSec > 0 ? this.interpDurationSec : 1;
      for (const fl of this.fireLines) {
        if (!fl.animated) continue;
        const captureDelaySec = fl.captureDelaySec && fl.captureDelaySec > 0 ? fl.captureDelaySec : 1;
        fl.elapsedSec = (fl.elapsedSec ?? 0) + dt * (captureDelaySec / interpDur);
        fl.started = true;
      }
    }

    if (!entityLayerVisible && !projectileLayerVisible && !this.gridVisible && this.lasers.length === 0) return;
    if (
      this.entities.size === 0 &&
      this.fireLines.length === 0 &&
      this.projectiles.size === 0 &&
      this.lasers.length === 0 &&
      !this.gridVisible
    ) {
      return;
    }

    // During zoom the CSS transform scales the canvas — counter-scale so
    // lines and text stay at their true pixel size.
    const cs = this.zooming ? 1 / this.zoomScale : 1;

    // Precompute affine projection: Arma [x,y] → container [px,py].
    // Both CRS modes are linear over the map extent (EPSG:3857 distortion
    // is <0.001% at equator), so 3 reference points give exact coefficients.
    // Avoids per-entity L.LatLng allocation and Leaflet CRS projection calls.
    if (!this.zooming) {
      const d = 10000;
      const p0 = this.map.latLngToContainerPoint(this.config.armaToLatLng([0, 0]));
      const p1 = this.map.latLngToContainerPoint(this.config.armaToLatLng([d, 0]));
      const p2 = this.map.latLngToContainerPoint(this.config.armaToLatLng([0, d]));
      this.projAx = (p1.x - p0.x) / d;
      this.projBx = (p2.x - p0.x) / d;
      this.projCx = p0.x;
      this.projAy = (p1.y - p0.y) / d;
      this.projBy = (p2.y - p0.y) / d;
      this.projCy = p0.y;
    }

    if (this.gridVisible) this.renderGrid(cs);
    this.renderFireLines(cs, w, h);
    if (projectileLayerVisible) this.renderProjectiles(dt, cs, w, h, projectileLabelsVisible);
    if (entityLayerVisible) this.renderEntities(dt, cs, w, h, nameDisplayMode);
    if (this.lasers.length > 0) this.renderLasers(cs, w, h);

    // Snapshot the current map center/zoom so the next zoom transform
    // has the correct baseline (matching Leaflet's _center / _zoom pattern).
    if (!this.zooming) {
      const center = this.map.getCenter();
      this.drawnCenter = center;
      this.drawnZoom = this.map.getZoom();
      if (center) {
        this.lastCenterLat = center.lat;
        this.lastCenterLng = center.lng;
      }
    }
  }

  private renderGrid(cs: number): void {
    const ctx = this.ctx;
    const ws = this.config.worldSize;

    // During zoom, freeze bounds and zoom level so grid positions stay
    // consistent with the CSS transform (same pattern as entity rendering).
    if (!this.zooming) {
      const bounds = this.map.getBounds();
      const sw = this.config.latLngToArma(bounds.getSouthWest());
      const ne = this.config.latLngToArma(bounds.getNorthEast());
      this.gridCachedSwX = sw[0];
      this.gridCachedSwY = sw[1];
      this.gridCachedNeX = ne[0];
      this.gridCachedNeY = ne[1];
    }

    const pixelsPerMeter = Math.abs(this.projAx);
    const { major, minor } = getGridLevelsForScale(pixelsPerMeter);

    // Compute bounds snapped to the finest interval
    const finest = minor ?? major;
    const minX = Math.max(0, Math.floor(this.gridCachedSwX / finest) * finest);
    const maxX = Math.min(ws, Math.ceil(this.gridCachedNeX / finest) * finest);
    const minY = Math.max(0, Math.floor(this.gridCachedSwY / finest) * finest);
    const maxY = Math.min(ws, Math.ceil(this.gridCachedNeY / finest) * finest);
    if (minX >= maxX || minY >= maxY) return;
    const armaBounds = { minX, maxX, minY, maxY };

    const ax = this.projAx;
    const bx = this.projBx;
    const cx = this.projCx;
    const ay = this.projAy;
    const by = this.projBy;
    const cy = this.projCy;

    // --- Minor grid (thin, subtle) ---
    if (minor) {
      const minorLines = computeGridLines(armaBounds, minor, ws);
      const drawMinor = () => {
        ctx.beginPath();
        for (let i = 0; i < minorLines.x.length; i++) {
          const x = minorLines.x[i];
          if (x % major === 0) continue;
          ctx.moveTo(ax * x + bx * minY + cx, ay * x + by * minY + cy);
          ctx.lineTo(ax * x + bx * maxY + cx, ay * x + by * maxY + cy);
        }
        for (let i = 0; i < minorLines.y.length; i++) {
          const y = minorLines.y[i];
          if (y % major === 0) continue;
          ctx.moveTo(ax * minX + bx * y + cx, ay * minX + by * y + cy);
          ctx.lineTo(ax * maxX + bx * y + cx, ay * maxX + by * y + cy);
        }
        ctx.stroke();
      };

      ctx.strokeStyle = "rgba(0,0,0,0.15)";
      ctx.lineWidth = 1.5 * cs;
      drawMinor();
      ctx.strokeStyle = "rgba(255,255,255,0.15)";
      ctx.lineWidth = 0.5 * cs;
      drawMinor();
    }

    // --- Major grid (thicker, more visible) ---
    const majorBounds = {
      minX: Math.max(0, Math.floor(this.gridCachedSwX / major) * major),
      maxX: Math.min(ws, Math.ceil(this.gridCachedNeX / major) * major),
      minY: Math.max(0, Math.floor(this.gridCachedSwY / major) * major),
      maxY: Math.min(ws, Math.ceil(this.gridCachedNeY / major) * major),
    };
    const majorLines = computeGridLines(majorBounds, major, ws);
    const drawMajor = () => {
      ctx.beginPath();
      for (let i = 0; i < majorLines.x.length; i++) {
        const x = majorLines.x[i];
        ctx.moveTo(ax * x + bx * minY + cx, ay * x + by * minY + cy);
        ctx.lineTo(ax * x + bx * maxY + cx, ay * x + by * maxY + cy);
      }
      for (let i = 0; i < majorLines.y.length; i++) {
        const y = majorLines.y[i];
        ctx.moveTo(ax * minX + bx * y + cx, ay * minX + by * y + cy);
        ctx.lineTo(ax * maxX + bx * y + cx, ay * maxX + by * y + cy);
      }
      ctx.stroke();
    };

    ctx.strokeStyle = "rgba(0,0,0,0.25)";
    ctx.lineWidth = 2 * cs;
    drawMajor();
    ctx.strokeStyle = "rgba(255,255,255,0.35)";
    ctx.lineWidth = 0.75 * cs;
    drawMajor();
  }

  private renderFireLines(cs: number, w: number, h: number): void {
    if (this.fireLines.length === 0) return;
    const ctx = this.ctx;
    const ax = this.projAx;
    const bx = this.projBx;
    const cx = this.projCx;
    const ay = this.projAy;
    const by = this.projBy;
    const cy = this.projCy;

    for (const fl of this.fireLines) {
      let fromPx: number;
      let fromPy: number;
      let toPx: number;
      let toPy: number;

      if (this.zooming) {
        fromPx = fl.cachedFromPx;
        fromPy = fl.cachedFromPy;
        toPx = fl.cachedToPx;
        toPy = fl.cachedToPy;
      } else {
        fromPx = ax * fl.fromX + bx * fl.fromY + cx;
        fromPy = ay * fl.fromX + by * fl.fromY + cy;
        toPx = ax * fl.toX + bx * fl.toY + cx;
        toPy = ay * fl.toX + by * fl.toY + cy;

        fl.cachedFromPx = fromPx;
        fl.cachedFromPy = fromPy;
        fl.cachedToPx = toPx;
        fl.cachedToPy = toPy;
      }

      // Frustum culling — skip if both endpoints are off-screen
      if (
        (fromPx < -40 && toPx < -40) ||
        (fromPx > w + 40 && toPx > w + 40) ||
        (fromPy < -40 && toPy < -40) ||
        (fromPy > h + 40 && toPy > h + 40)
      ) {
        continue;
      }

      if (fl.animated) {
        const captureDelaySec = fl.captureDelaySec && fl.captureDelaySec > 0 ? fl.captureDelaySec : 1;
        const speedMps = fl.speedMps && fl.speedMps > 0 ? fl.speedMps : DEFAULT_BULLET_SPEED_MPS;
        const airFriction = fl.airFriction ?? DEFAULT_AIR_FRICTION;
        const distance = fl.distanceMeters ?? Math.hypot(fl.toX - fl.fromX, fl.toY - fl.fromY);
        const flightTime = fl.flightTimeSec ?? ballisticFlightTime(distance, speedMps, airFriction);
        const launchOffset = fl.launchOffsetSec ?? 0;

        // If playback was running and the user paused (or a multi-frame shot
        // already had elapsed flight time), freeze the bullet at its exact
        // current position with its tracer tip intact. Only freshly-seeked
        // shots on a paused frame (never played yet) fall through to full line.
        if (fl.started || (fl.elapsedSec ?? 0) > 0) {
          const flightElapsed = (fl.elapsedSec ?? 0) - launchOffset;
          if (flightElapsed < 0) continue;

          const headT = ballisticProgress(flightElapsed, distance, speedMps, airFriction);
          if (headT <= 0) continue;

          const settleSec = Math.max(0.25, captureDelaySec * 0.45);
          const postImpact = flightElapsed - flightTime;
          if (postImpact >= settleSec) continue;

          const fade = postImpact > 0 ? 1 - postImpact / settleSec : 1;
          const headPx = fromPx + (toPx - fromPx) * headT;
          const headPy = fromPy + (toPy - fromPy) * headT;

          // Extending trajectory path from muzzle to current projectile position.
          ctx.globalAlpha = Math.min(0.85, fl.opacity * 1.15) * fade;
          ctx.strokeStyle = fl.color;
          ctx.lineWidth = fl.weight * cs;
          ctx.beginPath();
          ctx.moveTo(fromPx, fromPy);
          ctx.lineTo(headPx, headPy);
          ctx.stroke();

          // Bright leading tracer segment + projectile tip while in flight.
          if (headT < 1) {
            const streakTailT = Math.max(0, headT - 0.14);
            const streakX = fromPx + (toPx - fromPx) * streakTailT;
            const streakY = fromPy + (toPy - fromPy) * streakTailT;
            ctx.globalAlpha = Math.min(1, fl.opacity * 2.1);
            ctx.strokeStyle = "#fff4c2";
            ctx.lineWidth = Math.max(1.5, fl.weight * 1.1) * cs;
            ctx.beginPath();
            ctx.moveTo(streakX, streakY);
            ctx.lineTo(headPx, headPy);
            ctx.stroke();

            ctx.fillStyle = "#ffffff";
            ctx.beginPath();
            ctx.arc(headPx, headPy, 2.2 * cs, 0, Math.PI * 2);
            ctx.fill();
          }
          continue;
        }
      }

      ctx.globalAlpha = fl.opacity;
      ctx.strokeStyle = fl.color;
      ctx.lineWidth = fl.weight * cs;
      ctx.beginPath();
      ctx.moveTo(fromPx, fromPy);
      ctx.lineTo(toPx, toPy);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  private renderProjectiles(
    dt: number,
    cs: number,
    w: number,
    h: number,
    showLabels: boolean,
  ): void {
    if (this.projectiles.size === 0) return;
    const ctx = this.ctx;
    const dpr = this.dpr;
    const iconCache = this.config.iconCache;
    const interpDur = this.interpDurationSec;
    const ax = this.projAx;
    const bx = this.projBx;
    const cx = this.projCx;
    const ay = this.projAy;
    const by = this.projBy;
    const cy = this.projCy;

    const labels = this.projectileLabelQueue;
    labels.length = 0;

    // Pass 1: draw all visible projectile icons without resetting transform/font per icon
    for (const p of this.projectiles.values()) {
      if (p.opacity === 0) continue;

      if (this.smoothing && p.interpProgress < 1) {
        p.interpProgress = Math.min(1, p.interpProgress + dt / interpDur);
      }

      let px: number;
      let py: number;
      let dir: number;

      if (this.zooming) {
        px = p.cachedPx;
        py = p.cachedPy;
        dir = p.cachedDir;
      } else {
        const t = p.interpProgress;
        const x = p.prevX + (p.targetX - p.prevX) * t;
        const y = p.prevY + (p.targetY - p.prevY) * t;
        dir = p.prevDir + (p.targetDir - p.prevDir) * t;

        px = ax * x + bx * y + cx;
        py = ay * x + by * y + cy;

        p.cachedPx = px;
        p.cachedPy = py;
        p.cachedDir = dir;
      }

      if (px < -40 || px > w + 40 || py < -40 || py > h + 40) continue;

      const img = iconCache.getOrLoad(p.iconUrl, p.iconSize);
      if (!img) continue;

      const [iw, ih] = p.iconSize;
      const dw = iw * cs;
      const dh = ih * cs;

      const rad = (dir * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      ctx.setTransform(
        dpr * cos, dpr * sin, -dpr * sin, dpr * cos, dpr * px, dpr * py,
      );
      ctx.globalAlpha = p.opacity;
      ctx.drawImage(img, -dw / 2, -dh / 2, dw, dh);

      if (p.text && showLabels) {
        labels.push({
          text: p.text,
          px,
          labelY: py - dh / 2 - 2 * cs,
          opacity: p.opacity,
        });
      }
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Pass 2: draw all projectile labels with a single font/style setup
    if (labels.length > 0) {
      const labelFontSize = Math.round(11 * cs);
      ctx.font =
        `${labelFontSize}px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "bottom";
      ctx.lineWidth = 3 * cs;
      ctx.strokeStyle = "rgba(0,0,0,0.7)";
      ctx.fillStyle = "#ffffff";
      let lastAlpha = -1;
      for (let i = 0; i < labels.length; i++) {
        const item = labels[i];
        if (item.opacity !== lastAlpha) {
          ctx.globalAlpha = item.opacity;
          lastAlpha = item.opacity;
        }
        ctx.strokeText(item.text, item.px, item.labelY);
        ctx.fillText(item.text, item.px, item.labelY);
      }
    }

    ctx.globalAlpha = 1;
  }

  private renderEntities(
    dt: number,
    cs: number,
    w: number,
    h: number,
    nameMode: "players" | "all" | "none",
  ): void {
    if (this.entities.size === 0) return;
    const ctx = this.ctx;
    const dpr = this.dpr;
    const hideThreshold = this.config.isMapLibreMode ? 14 : 4;
    const hideLabels = this.config.getZoom() <= hideThreshold;
    const drawAnyLabels = !hideLabels && nameMode !== "none";
    const iconCache = this.config.iconCache;
    const interpDur = this.interpDurationSec;
    const ax = this.projAx;
    const bx = this.projBx;
    const cx = this.projCx;
    const ay = this.projAy;
    const by = this.projBy;
    const cy = this.projCy;

    const simpleLabels = this.simpleLabelQueue;
    const crewLabels = this.crewLabelQueue;
    simpleLabels.length = 0;
    crewLabels.length = 0;

    let now = -1;
    let anyActiveHitFlash = false;

    // Pass 1: draw Zeus FOV cones and entity icons back-to-back without
    // per-entity identity transform resets or CSS font parsing.
    for (const e of this.entities.values()) {
      // Skip hidden (in vehicle) entities
      if (e.opacity === 0) continue;

      // Advance interpolation
      if (this.smoothing && e.interpProgress < 1) {
        e.interpProgress = Math.min(1, e.interpProgress + dt / interpDur);
      }
      let px: number;
      let py: number;
      let dir: number;

      if (this.zooming) {
        // During zoom: reuse cached positions — the CSS transform handles
        // animating them to their new screen locations.
        px = e.cachedPx;
        py = e.cachedPy;
        dir = e.cachedDir;
      } else {
        // Normal: interpolate in Arma space, then project to container pixels.
        const t = e.interpProgress;
        const x = e.prevX + (e.targetX - e.prevX) * t;
        const y = e.prevY + (e.targetY - e.prevY) * t;
        dir = e.prevDir + (e.targetDir - e.prevDir) * t;

        px = ax * x + bx * y + cx;
        py = ay * x + by * y + cy;

        // Cache for zoom animation
        e.cachedPx = px;
        e.cachedPy = py;
        e.cachedDir = dir;
      }

      // Frustum culling — skip if off-screen (with generous margin)
      if (px < -40 || px > w + 40 || py < -40 || py > h + 40) {
        continue;
      }

      if (e.fov && e.fov > 0 && e.iconType === "zeus") {
        const t = e.interpProgress;
        const armaX = e.prevX + (e.targetX - e.prevX) * t;
        const armaY = e.prevY + (e.targetY - e.prevY) * t;
        const armaDir = e.prevDir + (e.targetDir - e.prevDir) * t;
        const fovDeg = armaFovToDegrees(e.fov);
        const range = 250 * Math.max(0.2, 1 - Math.abs(e.pitch ?? 0));
        const half = (fovDeg / 2) * (Math.PI / 180);
        const heading = (armaDir * Math.PI) / 180;
        const leftX = armaX + Math.sin(heading - half) * range;
        const leftY = armaY + Math.cos(heading - half) * range;
        const rightX = armaX + Math.sin(heading + half) * range;
        const rightY = armaY + Math.cos(heading + half) * range;
        const lpx = ax * leftX + bx * leftY + cx;
        const lpy = ay * leftX + by * leftY + cy;
        const rpx = ax * rightX + bx * rightY + cx;
        const rpy = ay * rightX + by * rightY + cy;
        const fill = e.side ? SIDE_COLORS[e.side] : "#c9a227";
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.beginPath();
        ctx.moveTo(px, py);
        ctx.lineTo(lpx, lpy);
        ctx.lineTo(rpx, rpy);
        ctx.closePath();
        ctx.globalAlpha = 0.22;
        ctx.fillStyle = fill;
        ctx.fill();
        ctx.globalAlpha = 0.55;
        ctx.strokeStyle = fill;
        ctx.lineWidth = 1.25 * cs;
        ctx.stroke();
        ctx.globalAlpha = 1;
      }

      // Draw icon (rotated, counter-scaled during zoom)
      const img = iconCache.get(e.iconType, e.iconVariant);
      if (img) {
        const [iw, ih] = e.iconSize;
        const dw = iw * cs;
        const dh = ih * cs;
        // Man icons rotate around 50% 60% (matching leaflet-rotatedmarker's rotationOrigin)
        const offy = e.iconType === "man" ? 0.1 * dh : 0;

        // Hit flash: tint the icon via an offscreen canvas (isolates source-atop
        // to just this icon's pixels, avoiding bleed onto other canvas content).
        let hitAlpha = 0;
        if (e.hitStartTime > 0) {
          if (now < 0) now = performance.now();
          const elapsed = now - e.hitStartTime;
          if (elapsed < HIT_FLASH_DURATION_MS) {
            hitAlpha = 1 - elapsed / HIT_FLASH_DURATION_MS;
            anyActiveHitFlash = true;
          } else {
            e.hitStartTime = 0;
          }
        }

        // Set rotated transform centered on entity (replaces save/translate/rotate/restore)
        const rad = (dir * Math.PI) / 180;
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);
        ctx.setTransform(
          dpr * cos, dpr * sin, -dpr * sin, dpr * cos, dpr * px, dpr * py,
        );
        ctx.globalAlpha = e.opacity;

        if (hitAlpha > 0) {
          const hc = this.hitCanvas;
          const hctx = this.hitCtx;
          const pw = Math.ceil(dw) + 2;
          const ph = Math.ceil(dh) + 2;
          if (hc.width < pw || hc.height < ph) {
            hc.width = pw;
            hc.height = ph;
          }
          hctx.clearRect(0, 0, hc.width, hc.height);
          hctx.globalCompositeOperation = "source-over";
          hctx.globalAlpha = 1;
          hctx.drawImage(img, 1, 1, dw, dh);
          hctx.globalCompositeOperation = "source-atop";
          hctx.fillStyle = HIT_FLASH_COLOR;
          hctx.globalAlpha = hitAlpha;
          hctx.fillRect(0, 0, hc.width, hc.height);
          ctx.drawImage(hc, 0, 0, pw, ph, -dw / 2 - 1, -dh / 2 + offy - 1, pw, ph);
        } else {
          ctx.drawImage(img, -dw / 2, -dh / 2 + offy, dw, dh);
        }
      }

      if (drawAnyLabels && !e.isInVehicle) {
        const crew = e.crew;
        const hasCrew = !!(crew && crew.names.length > 0);
        if (nameMode === "all" || e.isPlayer || hasCrew) {
          const baseY = py - (e.iconSize[1] * cs) / 2 - 4 * cs;
          if (hasCrew) {
            crewLabels.push({ e, px, baseY });
          } else {
            simpleLabels.push({ e, px, baseY });
          }
        }
      }
    }

    this.hasActiveHitFlash = anyActiveHitFlash;

    // Reset to base DPR transform once for all labels
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Pass 2: draw all visible entity labels with minimal canvas state changes
    if (simpleLabels.length > 0 || crewLabels.length > 0) {
      const labelFontSize = Math.round(11 * cs);
      const labelLineHeight = labelFontSize * 1.3;
      const fontNormal =
        `${labelFontSize}px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif`;
      const fontBold =
        `bold ${labelFontSize}px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif`;

      ctx.textBaseline = "bottom";

      if (simpleLabels.length > 0) {
        ctx.font = fontNormal;
        ctx.textAlign = "center";
        ctx.lineWidth = 3 * cs;
        ctx.strokeStyle = "rgba(0,0,0,0.7)";
        ctx.fillStyle = "#ffffff";
        let lastAlpha = -1;
        for (let i = 0; i < simpleLabels.length; i++) {
          const { e, px, baseY } = simpleLabels[i];
          if (e.opacity !== lastAlpha) {
            ctx.globalAlpha = e.opacity;
            lastAlpha = e.opacity;
          }
          const label = e.crew ? `${e.name} (${e.crew.count})` : e.name;
          ctx.strokeText(label, px, baseY);
          ctx.fillText(label, px, baseY);
        }
      }

      if (crewLabels.length > 0) {
        const padX = 4 * cs;
        const padY = 2 * cs;
        const r = 3 * cs;
        const fontRole =
          `${Math.max(8, Math.round(labelFontSize * 0.85))}px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif`;
        const iconSize = Math.round(labelFontSize * 0.92);
        const iconGap = Math.round(4 * cs);
        const roleGap = Math.round(8 * cs);

        for (let i = 0; i < crewLabels.length; i++) {
          const { e, px, baseY } = crewLabels[i];
          const crew = e.crew!;
          const titleLine = `${e.name} (${crew.count})`;
          const crewMembers = crew.members;
          const hasRoles = Boolean(crewMembers && crewMembers.some((m) => m.role !== undefined));
          const rowCount = hasRoles ? crewMembers!.length : crew.names.length;
          const totalLines = 1 + rowCount;
          const sideColor = (e.side && SIDE_COLORS[e.side]) || "#ffffff";

          ctx.globalAlpha = e.opacity;
          let maxW: number;
          if (e.cachedLabelFontSize === labelFontSize) {
            maxW = e.cachedLabelMaxW;
          } else {
            ctx.font = fontBold;
            maxW = ctx.measureText(titleLine).width;
            if (hasRoles) {
              for (let j = 0; j < crewMembers!.length; j++) {
                const member = crewMembers![j];
                ctx.font = fontNormal;
                let rowW = iconSize + iconGap + ctx.measureText(member.name).width;
                if (member.role) {
                  ctx.font = fontRole;
                  rowW += roleGap + ctx.measureText(VEHICLE_CREW_ROLE_LABELS[member.role]).width;
                }
                if (rowW > maxW) maxW = rowW;
              }
            } else {
              ctx.font = fontNormal;
              for (let j = 0; j < crew.names.length; j++) {
                const mw = ctx.measureText(crew.names[j]).width;
                if (mw > maxW) maxW = mw;
              }
            }
            e.cachedLabelMaxW = maxW;
            e.cachedLabelFontSize = labelFontSize;
          }

          // Background pill
          const bgW = maxW + padX * 2;
          const bgH = totalLines * labelLineHeight + padY * 2;
          const bgX = px - bgW / 2;
          const bgY = baseY - bgH + padY;
          ctx.fillStyle = "rgba(0,0,0,0.55)";
          ctx.beginPath();
          ctx.roundRect(bgX, bgY, bgW, bgH, r);
          ctx.fill();

          // Title line
          const leftX = px - maxW / 2;
          ctx.textAlign = "left";
          ctx.font = fontBold;
          ctx.fillStyle = "#ffffff";
          ctx.fillText(titleLine, leftX, baseY - (totalLines - 1) * labelLineHeight);

          // Crew lines
          if (hasRoles) {
            for (let j = 0; j < crewMembers!.length; j++) {
              const member = crewMembers![j];
              const y = baseY - (rowCount - 1 - j) * labelLineHeight;
              if (member.role) {
                drawCrewRoleIcon(
                  ctx,
                  member.role,
                  leftX,
                  y - labelFontSize * 0.95,
                  iconSize,
                  "rgba(255,255,255,0.88)",
                );
              }
              ctx.textAlign = "left";
              ctx.font = fontNormal;
              ctx.fillStyle = sideColor;
              ctx.fillText(member.name, leftX + iconSize + iconGap, y);
              if (member.role) {
                ctx.textAlign = "right";
                ctx.font = fontRole;
                ctx.fillStyle = "rgba(255,255,255,0.72)";
                ctx.fillText(VEHICLE_CREW_ROLE_LABELS[member.role], leftX + maxW, y);
              }
            }
          } else {
            ctx.textAlign = "left";
            ctx.font = fontNormal;
            ctx.fillStyle = sideColor;
            for (let j = 0; j < crew.names.length; j++) {
              const y = baseY - (rowCount - 1 - j) * labelLineHeight;
              ctx.fillText(crew.names[j], leftX, y);
            }
          }
        }
      }
    }

    ctx.globalAlpha = 1;
  }

  private renderLasers(cs: number, w: number, h: number): void {
    if (this.lasers.length === 0) return;
    const ctx = this.ctx;
    const dpr = this.dpr;
    const ax = this.projAx;
    const bx = this.projBx;
    const cx = this.projCx;
    const ay = this.projAy;
    const by = this.projBy;
    const cy = this.projCy;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const fontSize = Math.max(9, Math.round(11 * cs));
    const font = `600 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, monospace`;

    for (const laser of this.lasers) {
      let srcPx: number;
      let srcPy: number;
      let tgtPx: number;
      let tgtPy: number;

      if (this.zooming) {
        srcPx = laser.cachedSrcPx;
        srcPy = laser.cachedSrcPy;
        tgtPx = laser.cachedTgtPx;
        tgtPy = laser.cachedTgtPy;
      } else {
        srcPx = ax * laser.sourcePos[0] + bx * laser.sourcePos[1] + cx;
        srcPy = ay * laser.sourcePos[0] + by * laser.sourcePos[1] + cy;
        tgtPx = ax * laser.targetPos[0] + bx * laser.targetPos[1] + cx;
        tgtPy = ay * laser.targetPos[0] + by * laser.targetPos[1] + cy;
        laser.cachedSrcPx = srcPx;
        laser.cachedSrcPy = srcPy;
        laser.cachedTgtPx = tgtPx;
        laser.cachedTgtPy = tgtPy;
      }

      if (
        (srcPx < -80 && tgtPx < -80) ||
        (srcPx > w + 80 && tgtPx > w + 80) ||
        (srcPy < -80 && tgtPy < -80) ||
        (srcPy > h + 80 && tgtPy > h + 80)
      ) {
        continue;
      }

      // Beam line from emitter to target spot when distinct.
      const beamPxDist = Math.hypot(tgtPx - srcPx, tgtPy - srcPy);
      if (beamPxDist > 4) {
        ctx.globalAlpha = 0.28;
        ctx.strokeStyle = "#ff2e2e";
        ctx.lineWidth = 4.5 * cs;
        ctx.beginPath();
        ctx.moveTo(srcPx, srcPy);
        ctx.lineTo(tgtPx, tgtPy);
        ctx.stroke();

        ctx.globalAlpha = 0.88;
        ctx.strokeStyle = "#ff5252";
        ctx.lineWidth = 1.6 * cs;
        ctx.setLineDash([6 * cs, 4 * cs]);
        ctx.beginPath();
        ctx.moveTo(srcPx, srcPy);
        ctx.lineTo(tgtPx, tgtPy);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // Target reticle at the laser spot.
      if (tgtPx >= -40 && tgtPx <= w + 40 && tgtPy >= -40 && tgtPy <= h + 40) {
        const ringR = 7 * cs;
        const innerTick = 4 * cs;
        const outerTick = 11 * cs;

        ctx.globalAlpha = 0.85;
        ctx.strokeStyle = "rgba(0, 0, 0, 0.8)";
        ctx.lineWidth = 3 * cs;
        ctx.beginPath();
        ctx.arc(tgtPx, tgtPy, ringR, 0, Math.PI * 2);
        ctx.stroke();

        ctx.globalAlpha = 1;
        ctx.strokeStyle = "#ff3b3b";
        ctx.lineWidth = 1.6 * cs;
        ctx.beginPath();
        ctx.arc(tgtPx, tgtPy, ringR, 0, Math.PI * 2);
        ctx.moveTo(tgtPx - outerTick, tgtPy);
        ctx.lineTo(tgtPx - innerTick, tgtPy);
        ctx.moveTo(tgtPx + innerTick, tgtPy);
        ctx.lineTo(tgtPx + outerTick, tgtPy);
        ctx.moveTo(tgtPx, tgtPy - outerTick);
        ctx.lineTo(tgtPx, tgtPy - innerTick);
        ctx.moveTo(tgtPx, tgtPy + innerTick);
        ctx.lineTo(tgtPx, tgtPy + outerTick);
        ctx.stroke();

        ctx.fillStyle = "#ffe6e6";
        ctx.beginPath();
        ctx.arc(tgtPx, tgtPy, 2.2 * cs, 0, Math.PI * 2);
        ctx.fill();

        // Laser code pill label above target reticle.
        if (laser.label) {
          ctx.font = font;
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          const textW = ctx.measureText(laser.label).width;
          const padX = 5 * cs;
          const padY = 2.5 * cs;
          const pillW = textW + padX * 2;
          const pillH = fontSize + padY * 2;
          const pillX = tgtPx - pillW / 2;
          const pillY = tgtPy - outerTick - pillH - 4 * cs;

          ctx.fillStyle = "rgba(15, 18, 24, 0.86)";
          ctx.strokeStyle = "rgba(255, 72, 72, 0.9)";
          ctx.lineWidth = 1 * cs;
          ctx.beginPath();
          ctx.roundRect(pillX, pillY, pillW, pillH, 3 * cs);
          ctx.fill();
          ctx.stroke();

          ctx.fillStyle = "#ffd0d0";
          ctx.fillText(laser.label, tgtPx, pillY + pillH / 2 + 0.5 * cs);
        }
      }
    }

    ctx.globalAlpha = 1;
  }
}
