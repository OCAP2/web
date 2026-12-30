import type { ArmaCoord } from "../utils/coordinates";
import type { Side, AliveState } from "../data/types";
import type { VehicleCrewRole } from "./vehicleCrewRole";

// --------------- Opaque handle types ---------------

/* eslint-disable @typescript-eslint/no-unused-vars -- brand symbols are used only via typeof */
declare const markerBrand: unique symbol;
/** Opaque handle returned by createEntityMarker. */
export type MarkerHandle = { readonly _brand: typeof markerBrand; _internal: unknown };

declare const briefingMarkerBrand: unique symbol;
/** Opaque handle returned by createBriefingMarker. */
export type BriefingMarkerHandle = {
  readonly _brand: typeof briefingMarkerBrand;
  _internal: unknown;
};

declare const lineBrand: unique symbol;
/** Opaque handle returned by addLine. */
export type LineHandle = { readonly _brand: typeof lineBrand; _internal: unknown };

/* eslint-enable @typescript-eslint/no-unused-vars */

// --------------- Entity markers ---------------

/** Individual player crew member inside a vehicle. */
export interface CrewMemberInfo {
  name: string;
  role?: VehicleCrewRole;
}

/** Crew info for vehicles — renderer decides how to display. */
export interface CrewInfo {
  /** Total crew count (players + AI). */
  count: number;
  /** Player crew member names only. */
  names: string[];
  /** Structured player crew members with optional seat roles (v2 recordings). */
  members?: CrewMemberInfo[];
}

export interface EntityMarkerOpts {
  position: ArmaCoord;
  direction: number;
  iconType: string;
  side: Side | null;
  name: string;
  isPlayer: boolean;
  crew?: CrewInfo;
  fov?: number;
  pitch?: number;
}

export interface EntityMarkerState {
  position: ArmaCoord;
  direction: number;
  alive: AliveState;
  side: Side | null;
  name: string;
  iconType: string;
  isPlayer: boolean;
  isInVehicle: boolean;
  /** When true, show the "hit" flash icon instead of the normal side icon. */
  hit?: boolean;
  crew?: CrewInfo;
  /** Arma getObjectFOV when drawing a Zeus camera cone. */
  fov?: number;
  pitch?: number;
  /** Recorded soldier stance (STAND, CROUCH, PRONE). */
  stance?: string;
  /** Modular 3D soldier weapon category. */
  weaponKind?: "pistol" | "rifle" | "marksman" | "mg";
  /** Whether soldier carries an AT/AA rocket launcher. */
  hasLauncher?: boolean;
  /** Whether soldier carries an RTO long-range radio backpack. */
  hasRtoBackpack?: boolean;
  /** True on frames where this entity (or its vehicle crew) fired a weapon. */
  fired?: boolean;
  /** True on frames where this soldier threw a frag, flash, or smoke grenade. */
  grenadeThrown?: boolean;
  /** True on frames where this soldier fired a shoulder-launched rocket/missile. */
  launcherFired?: boolean;
  /** Compass bearing (deg, 0 = North, CW) toward the shot target when `fired` is true. */
  firedBearing?: number;
  /** Vehicle engine running flag (native v2). */
  engineOn?: boolean;
  /** Vehicle turret azimuth in degrees (native v2). */
  turretAzimuth?: number;
  /** Vehicle turret elevation in degrees (native v2). */
  turretElevation?: number;
}

// --------------- Briefing markers ---------------

export interface BriefingMarkerDef {
  shape: "ICON" | "ELLIPSE" | "RECTANGLE" | "POLYLINE" | "POLYGON";
  type: string;
  color: string;
  text?: string;
  side: string;
  size?: [number, number];
  brush?: string;
  /** Leaflet dashArray, used for the simple-range ring under approximate coverage. */
  dashArray?: string;
  /** Which layer group to add this marker to. Defaults to "briefingMarkers". */
  layer?: "briefingMarkers" | "systemMarkers" | "projectileMarkers";
  /**
   * Extra CSS class for a text-only ("Empty") label, appended to
   * `marker-text-label`. Lets one kind of label restyle itself (size, spacing)
   * without touching sector names.
   */
  textClass?: string;
}

export interface BriefingMarkerState {
  position: ArmaCoord;
  direction: number;
  alpha: number;
  points?: ArmaCoord[];
}

// --------------- Lines ---------------

export interface LineOpts {
  color: string;
  weight: number;
  opacity: number;
  /** Enable ballistic trajectory extrapolation along the shot path while playing. */
  animated?: boolean;
  /** Muzzle velocity in metres per second (used when `animated` is true). */
  speedMps?: number;
  /** Arma 3 airFriction drag coefficient (<= 0, used when `animated` is true). */
  airFriction?: number;
  /** Sub-frame launch delay in mission seconds for staggering multi-round bursts. */
  launchOffsetSec?: number;
  /** Mission seconds already elapsed when carrying a long-range shot across frames. */
  initialElapsedSec?: number;
  /** Duration of one capture frame in mission seconds (captureDelayMs / 1000). */
  captureDelaySec?: number;
}

// --------------- Laser designators ---------------

export interface LaserOverlay {
  id: number;
  sourcePos: [number, number, number];
  targetPos: [number, number, number];
  code?: number;
  side?: Side;
  emitterId?: number;
  emitterName?: string;
  label: string;
}

// --------------- Enums & config ---------------

export type RenderLayer =
  | "entities"
  | "briefingMarkers"
  | "systemMarkers"
  | "projectileMarkers"
  | "grid"
  | "mapIcons"
  | "buildings3D";

export interface MapStyleInfo {
  label: string;
  available: boolean;
  previewUrl?: string;
}

export type RendererEvent = "zoom" | "dragstart" | "click" | "gridcontext";

export interface RendererControls {
  container?: HTMLElement;
}

export interface GridCamera {
  x: number;
  y: number;
  zoom: number;
  bearing: number;
  pitch: number;
  style: number;
}

export type Map3DEngine = "cesium";

export type Map3DPreset = "cesium-base" | "cesium-models";

export interface Map3DDiagnostics {
  engine: Map3DEngine;
  preset: Map3DPreset;
  mapProfile: "high" | "low" | "flat";
  demResolutionM: number | null;
  terrainPatches: number;
  unitModels: number;
  unitBillboards: number;
  unitFallbacks: number;
  buildingCount: number;
  buildingCatalogModels?: number;
  buildingMode: "none" | "extrusion" | "roofed" | "catalog";
  frameTimeMs: number;
  fps: number;
  fallbackReason?: string;
}

export interface Map3DOptions {
  terrain: boolean;
  terrainExaggeration: number;
  terrainQuality?: "low" | "high";
  buildings: boolean;
  sky: boolean;
  altitude: boolean;
  firelines: boolean;
  engine?: Map3DEngine;
  unitModels?: boolean;
  buildingModels?: boolean;
  vegetationModels?: boolean;
  textures3D?: boolean;
  labels?: boolean;
  terrainWireframe?: boolean;
  terrainOnlyPicking?: boolean;
  occludeIcons?: boolean;
  modelYard?: boolean;
}
