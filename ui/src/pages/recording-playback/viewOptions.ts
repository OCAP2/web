import { createSignal } from "solid-js";
import type { WorldConfig } from "../../data/types";
import type { Map3DEngine, Map3DPreset } from "../../renderers/renderer.types";

/**
 * Map overlays that are computed in the UI rather than drawn from the
 * recording's own markers. They live here, next to the other panel signals,
 * because both the settings menu that toggles them and the render bridge that
 * draws them need to read the same value.
 */

/**
 * Whose movement trail to draw.
 *
 * "off" is the default, so nobody pays for trails they did not ask for.
 * "followed" is the cheap one: a single trail for the unit the camera is
 * already following. "players" draws every player on foot and is meant for
 * looking at a manoeuvre after the fact.
 */
export type TrailMode = "off" | "followed" | "players";

export const [trailMode, setTrailMode] = createSignal<TrailMode>("off");

/** Seconds of movement history a trail covers. */
export const TRAIL_SECONDS = 120;

/** Positions sampled per trail; more is smoother and costs more to draw. */
export const TRAIL_SAMPLES = 40;

/**
 * Radio transmissions: the speaker-to-receiver lines on the map and the comms
 * share of the timeline heatmap. Off by default: a busy net buries everything
 * else, so they are shown only on request.
 */
export const [transmissionsVisible, setTransmissionsVisible] = createSignal(false);

/**
 * Labels on player-built structures ("Trench - Big - <builder> - 05:47"). The
 * icons stay either way; a dug-in position otherwise covers the map in text.
 */
export const [constructionLabelsVisible, setConstructionLabelsVisible] = createSignal(true);

const [_lasersVisible, _setLasersVisible] = createSignal<boolean>(
  readBoolPref("ocap-lasers-visible", true),
);
/** Active laser designator beams, target reticles, and ACE laser codes on the map. */
export const lasersVisible = _lasersVisible;
export function setLasersVisible(v: boolean): void {
  _setLasersVisible(v);
  writePref("ocap-lasers-visible", String(v));
}

/**
 * How fired rounds are rendered on the map.
 *
 * "advanced" extrapolates projectile flight using catalog muzzle velocity and
 * aerodynamic drag (or weapon/entity defaults when no catalog is installed),
 * smoothly extending the trajectory line as the round travels.
 * "simple" draws classic instant static firelines.
 */
export type TrajectoryMode = "advanced" | "simple";

export const [trajectoryMode, setTrajectoryMode] = createSignal<TrajectoryMode>("advanced");

/** Explosion blast circles (core + outer effective blast/frag ring) on the map. */
export const [explosionsVisible, setExplosionsVisible] = createSignal(true);

/** Death markers aggregated into a density overlay. */
export const [deathHeatmapVisible, setDeathHeatmapVisible] = createSignal(false);

/**
 * Grid cell for the death heatmap, in metres. Deaths inside one cell collapse
 * into a single blob whose size and opacity carry the count, which is what keeps
 * a 500-death mission from drawing 500 overlapping circles.
 */
export const DEATH_HEATMAP_CELL_M = 60;

// --------------- 3D view options ---------------

function readBoolPref(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(key);
    if (raw === "true") return true;
    if (raw === "false") return false;
  } catch {
    // Ignore storage errors in restricted contexts
  }
  return fallback;
}

function readNumPref(key: string, fallback: number, allowed: readonly number[]): number {
  try {
    const raw = localStorage.getItem(key);
    if (raw !== null) {
      const parsed = Number(raw);
      if (allowed.includes(parsed)) return parsed;
    }
  } catch {
    // Ignore storage errors
  }
  return fallback;
}

function writePref(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Ignore storage errors
  }
}

export const TERRAIN_EXAGGERATION_VALUES = [1, 1.5, 2] as const;

const qualityKey = "ocap-3d-quality-v2";
type Quality = "low" | "high";

function readQuality(): Quality {
  try {
    const saved = localStorage.getItem(qualityKey);
    if (saved === "low" || saved === "high") return saved;
  } catch {
    // Storage may be disabled.
  }
  return "high";
}

const [preferredQuality, setPreferredQuality] = createSignal<Quality>(readQuality());

export function terrainQualityFor(world?: WorldConfig): Quality {
  const choice = preferredQuality();
  return choice === "high" && world?.terrainQualities?.includes("high") ? "high" : "low";
}

export function setTerrainQuality(value: Quality): void {
  setPreferredQuality(value);
  writePref(qualityKey, value);
}

const [_terrain3D, _setTerrain3D] = createSignal<boolean>(
  readBoolPref("ocap-3d-terrain", true),
);
export const terrain3DEnabled = _terrain3D;
export function setTerrain3DEnabled(v: boolean): void {
  _setTerrain3D(v);
  writePref("ocap-3d-terrain", String(v));
}

const [_terrain3DExag, _setTerrain3DExag] = createSignal<number>(
  readNumPref("ocap-3d-exaggeration", 1, TERRAIN_EXAGGERATION_VALUES),
);
export const terrain3DExaggeration = _terrain3DExag;
export function setTerrain3DExaggeration(v: number): void {
  _setTerrain3DExag(v);
  writePref("ocap-3d-exaggeration", String(v));
}

const [_sky3D, _setSky3D] = createSignal<boolean>(
  readBoolPref("ocap-3d-sky", true),
);
export const sky3DEnabled = _sky3D;
export function setSky3DEnabled(v: boolean): void {
  _setSky3D(v);
  writePref("ocap-3d-sky", String(v));
}

const [_altitude3D, _setAltitude3D] = createSignal<boolean>(
  readBoolPref("ocap-3d-altitude", true),
);
export const altitude3DEnabled = _altitude3D;
export function setAltitude3DEnabled(v: boolean): void {
  _setAltitude3D(v);
  writePref("ocap-3d-altitude", String(v));
}

const [_firelines3D, _setFirelines3D] = createSignal<boolean>(
  readBoolPref("ocap-3d-firelines", true),
);
export const firelines3DEnabled = _firelines3D;
export function setFirelines3DEnabled(v: boolean): void {
  _setFirelines3D(v);
  writePref("ocap-3d-firelines", String(v));
}

// --------------- Better 3D trial presets & switches ---------------

function readPresetFromUrl(): Map3DPreset | null {
  try {
    if (typeof window === "undefined") return null;
    const raw = new URLSearchParams(window.location.search).get("preset3d");
    if (raw === "cesium-base" || raw === "cesium-models") {
      return raw;
    }
  } catch {
    // Ignore restricted location contexts.
  }
  return null;
}

function readModelPref(key: string, defaultForModels: boolean): boolean {
  const urlPreset = readPresetFromUrl();
  if (urlPreset === "cesium-base") return false;
  if (urlPreset === "cesium-models") return true;
  return readBoolPref(key, defaultForModels);
}

export const engine3D = (): Map3DEngine => "cesium";

const [_unitModels3D, _setUnitModels3D] = createSignal<boolean>(
  readModelPref("ocap-3d-unit-models", true),
);
export const unitModels3DEnabled = _unitModels3D;
export function setUnitModels3DEnabled(v: boolean): void {
  _setUnitModels3D(v);
  writePref("ocap-3d-unit-models", String(v));
}

const [_buildingModels3D, _setBuildingModels3D] = createSignal<boolean>(
  readModelPref("ocap-3d-building-models", true),
);
export const buildingModels3DEnabled = _buildingModels3D;
export function setBuildingModels3DEnabled(v: boolean): void {
  _setBuildingModels3D(v);
  writePref("ocap-3d-building-models", String(v));
}

const [_vegetationModels3D, _setVegetationModels3D] = createSignal<boolean>(
  readModelPref("ocap-3d-vegetation-models", true),
);
export const vegetationModels3DEnabled = _vegetationModels3D;
export function setVegetationModels3DEnabled(v: boolean): void {
  _setVegetationModels3D(v);
  writePref("ocap-3d-vegetation-models", String(v));
}

const [_textures3D, _setTextures3D] = createSignal<boolean>(
  readBoolPref("ocap-3d-textures", true),
);
export const textures3DEnabled = _textures3D;
export function setTextures3DEnabled(v: boolean): void {
  _setTextures3D(v);
  writePref("ocap-3d-textures", String(v));
}

const [_labels3D, _setLabels3D] = createSignal<boolean>(
  readBoolPref("ocap-3d-labels", true),
);
export const labels3DEnabled = _labels3D;
export function setLabels3DEnabled(v: boolean): void {
  _setLabels3D(v);
  writePref("ocap-3d-labels", String(v));
}

const [_terrainWireframe3D, _setTerrainWireframe3D] = createSignal<boolean>(false);
export const terrainWireframe3DEnabled = _terrainWireframe3D;
export function setTerrainWireframe3DEnabled(v: boolean): void {
  _setTerrainWireframe3D(v);
}

const [_terrainOnlyPicking3D, _setTerrainOnlyPicking3D] = createSignal<boolean>(false);
export const terrainOnlyPicking3DEnabled = _terrainOnlyPicking3D;
export function setTerrainOnlyPicking3DEnabled(v: boolean): void {
  _setTerrainOnlyPicking3D(v);
}

const [_occludeIcons3D, _setOccludeIcons3D] = createSignal<boolean>(
  readBoolPref("ocap-3d-occlude-icons", false),
);
export const occludeIcons3DEnabled = _occludeIcons3D;
export function setOccludeIcons3DEnabled(v: boolean): void {
  _setOccludeIcons3D(v);
  writePref("ocap-3d-occlude-icons", String(v));
}

const [_modelYard3D, _setModelYard3D] = createSignal<boolean>(false);
export const modelYard3DEnabled = _modelYard3D;
export function setModelYard3DEnabled(v: boolean): void {
  _setModelYard3D(v);
}

export function active3DPreset(): Map3DPreset {
  return _unitModels3D() || _buildingModels3D() ? "cesium-models" : "cesium-base";
}

export function apply3DPreset(preset: Map3DPreset): void {
  if (preset === "cesium-base") {
    setUnitModels3DEnabled(false);
    setBuildingModels3DEnabled(false);
    setVegetationModels3DEnabled(false);
  } else {
    setUnitModels3DEnabled(true);
    setBuildingModels3DEnabled(true);
    setVegetationModels3DEnabled(true);
  }
}
