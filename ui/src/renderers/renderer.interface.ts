import type { ArmaCoord } from "../utils/coordinates";
import type { WorldConfig } from "../data/types";
import type { GridCell } from "./leaflet/gridUtils";
import type {
  MarkerHandle,
  EntityMarkerOpts,
  EntityMarkerState,
  BriefingMarkerHandle,
  BriefingMarkerDef,
  BriefingMarkerState,
  LineHandle,
  LineOpts,
  LaserOverlay,
  RenderLayer,
  MapStyleInfo,
  GridCamera,
  Map3DDiagnostics,
  Map3DOptions,
  RendererEvent,
  RendererControls,
} from "./renderer.types";

export interface MapRenderer {
  // Lifecycle
  init(container: HTMLElement, world: WorldConfig): void;
  dispose(): void;

  // Camera
  getZoom(): number;
  setView(armaPos: ArmaCoord, zoom?: number, animate?: boolean): void;
  fitBounds(sw: ArmaCoord, ne: ArmaCoord): void;
  getCenter(): ArmaCoord;
  setSelectedGrid(cell: GridCell | null, fit?: boolean): void;

  // Map measurement overlay, independent of recording layers.
  setMeasurementPath(points: readonly ArmaCoord[], drawing: boolean): void;

  // Entity markers
  createEntityMarker(id: number, opts: EntityMarkerOpts): MarkerHandle;
  updateEntityMarker(handle: MarkerHandle, state: EntityMarkerState): void;
  removeEntityMarker(handle: MarkerHandle): void;

  // Briefing markers
  createBriefingMarker(def: BriefingMarkerDef): BriefingMarkerHandle;
  updateBriefingMarker(
    handle: BriefingMarkerHandle,
    state: BriefingMarkerState,
  ): void;
  removeBriefingMarker(handle: BriefingMarkerHandle): void;

  // Transient lines (fire lines, kill lines)
  /** True when the renderer animates `LineOpts.animated` trajectories over sub-frame time. */
  readonly supportsAnimatedLines?: boolean;
  addLine(from: ArmaCoord, to: ArmaCoord, opts: LineOpts): LineHandle;
  removeLine(handle: LineHandle): void;

  // Layer visibility (signal accessors)
  layerVisibility: () => Record<string, boolean>;
  setLayerVisible(layer: RenderLayer, visible: boolean): void;

  // Marker display mode (signal accessor)
  markerDisplayMode: () => "all" | "noLabels" | "none";
  setMarkerDisplayMode(mode: "all" | "noLabels" | "none"): void;

  // Projectile label visibility (signal accessor)
  projectileLabelsVisible: () => boolean;
  setProjectileLabelsVisible(visible: boolean): void;

  // Map styles (signal accessors)
  mapStyles: () => MapStyleInfo[];
  activeStyleIndex: () => number;
  setMapStyle(index: number): void;

  // Settings
  /**
   * Enable or disable sub-frame smoothing.
   *
   * `frameIntervalSec` is the wall-clock duration between consecutive
   * position updates (i.e. `captureDelayMs / 1000 / playbackSpeed`). The
   * renderer sizes its tween to that interval so positions reach their
   * target before the next update arrives — otherwise lag accumulates and
   * fast markers (e.g. projectiles) appear to step.
   */
  setSmoothingEnabled(enabled: boolean, frameIntervalSec?: number): void;
  nameDisplayMode: () => "players" | "all" | "none";
  setNameDisplayMode(mode: "players" | "all" | "none"): void;

  // Events
  on(event: RendererEvent, cb: (...args: any[]) => void): void;
  off(event: RendererEvent, cb: (...args: any[]) => void): void;

  // Controls
  getControls(): RendererControls;

  // Optional 3D view mode (available on MapLibre/PMTiles maps)
  supports3D?: () => boolean;
  is3DMode?: () => boolean;
  set3DMode?: (enabled: boolean) => void;
  getGridCamera?: () => GridCamera | undefined;
  restoreGridCamera?: (camera: GridCamera) => void;
  get3DBearing?: () => number;
  reset3DCamera?: () => void;
  adjust3DPitch?: (deltaDeg: number) => void;
  set3DOptions?: (opts: Partial<Map3DOptions>) => void;
  setMissionStructures3D?: (structures: readonly import("../data/types").MissionStructureDef[]) => void;
  setTerrainHideZones3D?: (zones: readonly import("../data/types").TerrainHideZoneDef[]) => void;
  setLasers?: (lasers: readonly LaserOverlay[]) => void;
  get3DDiagnostics?: () => Map3DDiagnostics | null;
}
