import { createSignal, createMemo, Show, For } from "solid-js";
import type { JSX, Accessor } from "solid-js";
import { SettingsIcon } from "../../../components/Icons";
import { useEngine } from "../../../hooks/useEngine";
import { useRenderer } from "../../../hooks/useRenderer";
import { useI18n } from "../../../hooks/useLocale";
import { useClickOutside } from "../../../hooks/useClickOutside";
import type { TimeMode } from "../../../playback/time";
import type { RenderLayer } from "../../../renderers/renderer.types";
import type { WorldConfig } from "../../../data/types";
import {
  TERRAIN_EXAGGERATION_VALUES,
  altitude3DEnabled,
  buildingModels3DEnabled,
  constructionLabelsVisible,
  deathHeatmapVisible,
  explosionsVisible,
  firelines3DEnabled,
  lasersVisible,
  setAltitude3DEnabled,
  setBuildingModels3DEnabled,
  setConstructionLabelsVisible,
  setDeathHeatmapVisible,
  setExplosionsVisible,
  setFirelines3DEnabled,
  setLasersVisible,
  setSky3DEnabled,
  setTerrain3DEnabled,
  setTerrain3DExaggeration,
  setTerrainQuality,
  setTextures3DEnabled,
  setTrailMode,
  setTrajectoryMode,
  setTransmissionsVisible,
  setUnitModels3DEnabled,
  setVegetationModels3DEnabled,
  sky3DEnabled,
  terrain3DEnabled,
  terrain3DExaggeration,
  terrainQualityFor,
  textures3DEnabled,
  trailMode,
  trajectoryMode,
  transmissionsVisible,
  unitModels3DEnabled,
  vegetationModels3DEnabled,
  type TrailMode,
  type TrajectoryMode,
} from "../viewOptions";
import { hasTrajectoryMetadata } from "../../../playback/ballistics";
import styles from "./ViewSettings.module.css";

type NameMode = "all" | "players" | "none";
type MarkerMode = "all" | "noLabels" | "none";

const TIME_MODES: TimeMode[] = ["elapsed", "mission", "system"];
const TIME_MODE_KEYS: Record<TimeMode, string> = {
  elapsed: "time_elapsed",
  mission: "time_mission",
  system: "time_system",
};

const NAME_MODES: NameMode[] = ["all", "players", "none"];

const TRAIL_MODES: TrailMode[] = ["off", "followed", "players"];

const TRAIL_MODE_KEYS: Record<TrailMode, string> = {
  off: "trails_off",
  followed: "trails_followed",
  players: "trails_players",
};

const TRAJECTORY_MODES: TrajectoryMode[] = ["advanced", "simple"];

const TRAJECTORY_MODE_KEYS: Record<TrajectoryMode, string> = {
  advanced: "trajectories_advanced",
  simple: "trajectories_simple",
};
const NAME_MODE_KEYS: Record<NameMode, string> = {
  all: "names_all",
  players: "names_players",
  none: "names_none",
};

const MARKER_MODES: MarkerMode[] = ["all", "noLabels", "none"];
const MARKER_MODE_KEYS: Record<MarkerMode, string> = {
  all: "markers_all",
  noLabels: "markers_no_labels",
  none: "markers_none",
};

export interface ViewSettingsProps {
  timeMode: Accessor<TimeMode>;
  onTimeMode: (mode: TimeMode) => void;
  worldConfig: Accessor<WorldConfig | undefined>;
}

export function ViewSettings(props: ViewSettingsProps): JSX.Element {
  const engine = useEngine();
  const renderer = useRenderer();
  const { t } = useI18n();

  const [open, setOpen] = createSignal(false);
  let panelRef: HTMLDivElement | undefined;
  useClickOutside(() => panelRef, setOpen);

  const isMapLibre = () => !!props.worldConfig()?.maplibre;
  const hasHeightmap = () => !!props.worldConfig()?.hasHeightmap;
  const is3D = () => !!renderer.is3DMode?.();

  const layerItems = createMemo(() => {
    const items: Array<{ key: string; label: string }> = [
      { key: "entities", label: t("layer_entities") },
      { key: "systemMarkers", label: t("layer_side_markers") },
      { key: "projectileMarkers", label: t("layer_projectiles") },
      { key: "grid", label: t("grid") },
    ];
    if (isMapLibre()) {
      items.push({ key: "mapIcons", label: t("layer_map_icons") });
      items.push({ key: "buildings3D", label: t("layer_buildings_3d") });
    }
    return items;
  });

  const toggleLayer = (key: string) => {
    renderer.setLayerVisible(key as RenderLayer, !renderer.layerVisibility()[key]);
  };

  const isTimeModeAvailable = (mode: TimeMode): boolean => {
    if (mode === "elapsed") return true;
    if (mode === "system") {
      const times = engine.timeConfig.times;
      return !!times && times.length > 0;
    }
    return !!engine.timeConfig.missionDate;
  };

  const advancedTrajectoriesAvailable = () =>
    !!renderer.supportsAnimatedLines &&
    hasTrajectoryMetadata(engine.captureDelayMs(), engine.getMunitionsCatalog());

  const effectiveTrajectoryMode = (): TrajectoryMode =>
    advancedTrajectoriesAvailable() ? trajectoryMode() : "simple";

  return (
    <div
      ref={(el) => {
        panelRef = el;
      }}
      class={styles.host}
    >
      <button
        class={styles.settingsBtn}
        classList={{ [styles.settingsBtnActive]: open() }}
        title={t("view_settings")}
        onClick={() => setOpen((v) => !v)}
      >
        <SettingsIcon size={16} />
      </button>

      <Show when={open()}>
        <div class={styles.panel} data-testid="view-settings-panel">
          {/* ── Map Layers ── */}
          <div class={styles.sectionLabel}>{t("section_map_layers")}</div>
          <For each={layerItems()}>
            {(item) => {
              const active = () => !!renderer.layerVisibility()[item.key];
              return (
                <button class={styles.checkItem} onClick={() => toggleLayer(item.key)}>
                  <div
                    class={styles.checkbox}
                    classList={{
                      [styles.checkboxActive]: active(),
                      [styles.checkboxInactive]: !active(),
                    }}
                  >
                    <Show when={active()}>
                      <div class={styles.checkboxDot} />
                    </Show>
                  </div>
                  <span
                    class={styles.itemText}
                    classList={{
                      [styles.itemTextActive]: active(),
                      [styles.itemTextInactive]: !active(),
                    }}
                  >
                    {item.label}
                  </span>
                </button>
              );
            }}
          </For>

          {/* Projectile labels — toggle name labels while keeping icons */}
          <button
            class={styles.checkItem}
            onClick={() =>
              renderer.setProjectileLabelsVisible(!renderer.projectileLabelsVisible())
            }
          >
            <div
              class={styles.checkbox}
              classList={{
                [styles.checkboxActive]: renderer.projectileLabelsVisible(),
                [styles.checkboxInactive]: !renderer.projectileLabelsVisible(),
              }}
            >
              <Show when={renderer.projectileLabelsVisible()}>
                <div class={styles.checkboxDot} />
              </Show>
            </div>
            <span
              class={styles.itemText}
              classList={{
                [styles.itemTextActive]: renderer.projectileLabelsVisible(),
                [styles.itemTextInactive]: !renderer.projectileLabelsVisible(),
              }}
            >
              {t("layer_projectile_labels")}
            </span>
          </button>

          {/* Construction labels — trench and fortification captions, icons stay */}
          <button
            class={styles.checkItem}
            onClick={() => setConstructionLabelsVisible(!constructionLabelsVisible())}
          >
            <div
              class={styles.checkbox}
              classList={{
                [styles.checkboxActive]: constructionLabelsVisible(),
                [styles.checkboxInactive]: !constructionLabelsVisible(),
              }}
            >
              <Show when={constructionLabelsVisible()}>
                <div class={styles.checkboxDot} />
              </Show>
            </div>
            <span
              class={styles.itemText}
              classList={{
                [styles.itemTextActive]: constructionLabelsVisible(),
                [styles.itemTextInactive]: !constructionLabelsVisible(),
              }}
            >
              {t("layer_construction_labels")}
            </span>
          </button>

          {/* Laser designators - beams, target spots, and laser codes */}
          <button
            class={styles.checkItem}
            data-testid="toggle-lasers"
            onClick={() => setLasersVisible(!lasersVisible())}
          >
            <div
              class={styles.checkbox}
              classList={{
                [styles.checkboxActive]: lasersVisible(),
                [styles.checkboxInactive]: !lasersVisible(),
              }}
            >
              <Show when={lasersVisible()}>
                <div class={styles.checkboxDot} />
              </Show>
            </div>
            <span
              class={styles.itemText}
              classList={{
                [styles.itemTextActive]: lasersVisible(),
                [styles.itemTextInactive]: !lasersVisible(),
              }}
            >
              {t("layer_lasers")}
            </span>
          </button>

          {/* ── 3D View Options ── */}
          <Show when={isMapLibre() && !!renderer.supports3D?.()}>
            <div class={`${styles.sectionLabel} ${styles.sectionBorder}`}>
              {t("section_3d_view")}
            </div>

            <button
              class={styles.checkItem}
              onClick={() => renderer.set3DMode?.(!is3D())}
            >
              <div
                class={styles.checkbox}
                classList={{
                  [styles.checkboxActive]: is3D(),
                  [styles.checkboxInactive]: !is3D(),
                }}
              >
                <Show when={is3D()}>
                  <div class={styles.checkboxDot} />
                </Show>
              </div>
              <span
                class={styles.itemText}
                classList={{
                  [styles.itemTextActive]: is3D(),
                  [styles.itemTextInactive]: !is3D(),
                }}
              >
                {t("option_3d_mode")}
              </span>
            </button>

            <button
              class={styles.checkItem}
              classList={{ [styles.radioItemDisabled]: !hasHeightmap() }}
              disabled={!hasHeightmap()}
              onClick={() => setTerrain3DEnabled(!terrain3DEnabled())}
            >
              <div
                class={styles.checkbox}
                classList={{
                  [styles.checkboxActive]: hasHeightmap() && terrain3DEnabled(),
                  [styles.checkboxInactive]: !hasHeightmap() || !terrain3DEnabled(),
                }}
              >
                <Show when={hasHeightmap() && terrain3DEnabled()}>
                  <div class={styles.checkboxDot} />
                </Show>
              </div>
              <span
                class={styles.itemText}
                classList={{
                  [styles.itemTextActive]: hasHeightmap() && terrain3DEnabled(),
                  [styles.itemTextInactive]: !hasHeightmap() || !terrain3DEnabled(),
                }}
              >
                {t("option_3d_terrain")}
              </span>
            </button>

            <button
              class={styles.checkItem}
              onClick={() => setSky3DEnabled(!sky3DEnabled())}
            >
              <div
                class={styles.checkbox}
                classList={{
                  [styles.checkboxActive]: sky3DEnabled(),
                  [styles.checkboxInactive]: !sky3DEnabled(),
                }}
              >
                <Show when={sky3DEnabled()}>
                  <div class={styles.checkboxDot} />
                </Show>
              </div>
              <span
                class={styles.itemText}
                classList={{
                  [styles.itemTextActive]: sky3DEnabled(),
                  [styles.itemTextInactive]: !sky3DEnabled(),
                }}
              >
                {t("option_3d_sky")}
              </span>
            </button>

            <button
              class={styles.checkItem}
              onClick={() => setAltitude3DEnabled(!altitude3DEnabled())}
            >
              <div
                class={styles.checkbox}
                classList={{
                  [styles.checkboxActive]: altitude3DEnabled(),
                  [styles.checkboxInactive]: !altitude3DEnabled(),
                }}
              >
                <Show when={altitude3DEnabled()}>
                  <div class={styles.checkboxDot} />
                </Show>
              </div>
              <span
                class={styles.itemText}
                classList={{
                  [styles.itemTextActive]: altitude3DEnabled(),
                  [styles.itemTextInactive]: !altitude3DEnabled(),
                }}
              >
                {t("option_3d_altitude")}
              </span>
            </button>

            <button
              class={styles.checkItem}
              onClick={() => setFirelines3DEnabled(!firelines3DEnabled())}
            >
              <div
                class={styles.checkbox}
                classList={{
                  [styles.checkboxActive]: firelines3DEnabled(),
                  [styles.checkboxInactive]: !firelines3DEnabled(),
                }}
              >
                <Show when={firelines3DEnabled()}>
                  <div class={styles.checkboxDot} />
                </Show>
              </div>
              <span
                class={styles.itemText}
                classList={{
                  [styles.itemTextActive]: firelines3DEnabled(),
                  [styles.itemTextInactive]: !firelines3DEnabled(),
                }}
              >
                {t("option_3d_firelines")}
              </span>
            </button>

            <button
              class={styles.checkItem}
              onClick={() => setUnitModels3DEnabled(!unitModels3DEnabled())}
            >
              <div
                class={styles.checkbox}
                classList={{
                  [styles.checkboxActive]: unitModels3DEnabled(),
                  [styles.checkboxInactive]: !unitModels3DEnabled(),
                }}
              >
                <Show when={unitModels3DEnabled()}>
                  <div class={styles.checkboxDot} />
                </Show>
              </div>
              <span
                class={styles.itemText}
                classList={{
                  [styles.itemTextActive]: unitModels3DEnabled(),
                  [styles.itemTextInactive]: !unitModels3DEnabled(),
                }}
              >
                {t("option_3d_unit_models")}
              </span>
            </button>

            <button
              class={styles.checkItem}
              onClick={() => setBuildingModels3DEnabled(!buildingModels3DEnabled())}
            >
              <div
                class={styles.checkbox}
                classList={{
                  [styles.checkboxActive]: buildingModels3DEnabled(),
                  [styles.checkboxInactive]: !buildingModels3DEnabled(),
                }}
              >
                <Show when={buildingModels3DEnabled()}>
                  <div class={styles.checkboxDot} />
                </Show>
              </div>
              <span
                class={styles.itemText}
                classList={{
                  [styles.itemTextActive]: buildingModels3DEnabled(),
                  [styles.itemTextInactive]: !buildingModels3DEnabled(),
                }}
              >
                {t("option_3d_building_models")}
              </span>
            </button>

            <button
              class={styles.checkItem}
              onClick={() => setVegetationModels3DEnabled(!vegetationModels3DEnabled())}
              data-testid="toggle-3d-vegetation"
            >
              <div
                class={styles.checkbox}
                classList={{
                  [styles.checkboxActive]: vegetationModels3DEnabled(),
                  [styles.checkboxInactive]: !vegetationModels3DEnabled(),
                }}
              >
                <Show when={vegetationModels3DEnabled()}>
                  <div class={styles.checkboxDot} />
                </Show>
              </div>
              <span
                class={styles.itemText}
                classList={{
                  [styles.itemTextActive]: vegetationModels3DEnabled(),
                  [styles.itemTextInactive]: !vegetationModels3DEnabled(),
                }}
              >
                {t("option_3d_vegetation_models")}
              </span>
            </button>

            <button
              class={styles.checkItem}
              onClick={() => setTextures3DEnabled(!textures3DEnabled())}
              data-testid="toggle-3d-textures"
            >
              <div
                class={styles.checkbox}
                classList={{
                  [styles.checkboxActive]: textures3DEnabled(),
                  [styles.checkboxInactive]: !textures3DEnabled(),
                }}
              >
                <Show when={textures3DEnabled()}>
                  <div class={styles.checkboxDot} />
                </Show>
              </div>
              <span
                class={styles.itemText}
                classList={{
                  [styles.itemTextActive]: textures3DEnabled(),
                  [styles.itemTextInactive]: !textures3DEnabled(),
                }}
              >
                {t("option_3d_textures")}
              </span>
            </button>

            <Show when={renderer.get3DDiagnostics?.()?.fallbackReason}>
              {(reason) => (
                <div
                  data-testid="terrain-fallback-notice"
                  style={{
                    padding: "4px 10px 6px",
                    "font-size": "11px",
                    color: "#f5c451",
                    "line-height": "1.35",
                  }}
                >
                  {reason()}
                </div>
              )}
            </Show>

            <Show when={props.worldConfig()?.terrainQualities?.includes("high")}>
              <div class={styles.exagRow} role="group" aria-label={t("option_3d_quality")}>
                <span class={styles.exagLabel}>{t("option_3d_quality")}</span>
                <div class={styles.exagButtons}>
                  <For each={["low", "high"] as const}>
                    {(value) => (
                      <button
                        class={styles.exagBtn}
                        classList={{ [styles.exagBtnActive]: terrainQualityFor(props.worldConfig()) === value }}
                        aria-pressed={terrainQualityFor(props.worldConfig()) === value}
                        data-testid={`terrain-quality-${value}`}
                        onClick={() => setTerrainQuality(value)}
                      >
                        {t(`quality_${value}`)}
                      </button>
                    )}
                  </For>
                </div>
              </div>
            </Show>

            <Show when={hasHeightmap() && terrain3DEnabled()}>
              <div class={styles.exagRow}>
                <span class={styles.exagLabel}>{t("option_3d_exaggeration")}</span>
                <div class={styles.exagButtons}>
                  <For each={TERRAIN_EXAGGERATION_VALUES}>
                    {(val) => (
                      <button
                        class={styles.exagBtn}
                        classList={{
                          [styles.exagBtnActive]: terrain3DExaggeration() === val,
                        }}
                        onClick={() => setTerrain3DExaggeration(val)}
                      >
                        {val}x
                      </button>
                    )}
                  </For>
                </div>
              </div>
            </Show>
          </Show>

          {/* ── Analysis overlays ── */}
          <div class={`${styles.sectionLabel} ${styles.sectionBorder}`}>
            {t("section_overlays")}
          </div>

          <button
            class={styles.checkItem}
            onClick={() => setExplosionsVisible(!explosionsVisible())}
          >
            <div
              class={styles.checkbox}
              classList={{
                [styles.checkboxActive]: explosionsVisible(),
                [styles.checkboxInactive]: !explosionsVisible(),
              }}
            >
              <Show when={explosionsVisible()}>
                <div class={styles.checkboxDot} />
              </Show>
            </div>
            <span
              class={styles.itemText}
              classList={{
                [styles.itemTextActive]: explosionsVisible(),
                [styles.itemTextInactive]: !explosionsVisible(),
              }}
            >
              {t("overlay_explosions")}
            </span>
          </button>

          <button
            class={styles.checkItem}
            onClick={() => setDeathHeatmapVisible(!deathHeatmapVisible())}
          >
            <div
              class={styles.checkbox}
              classList={{
                [styles.checkboxActive]: deathHeatmapVisible(),
                [styles.checkboxInactive]: !deathHeatmapVisible(),
              }}
            >
              <Show when={deathHeatmapVisible()}>
                <div class={styles.checkboxDot} />
              </Show>
            </div>
            <span
              class={styles.itemText}
              classList={{
                [styles.itemTextActive]: deathHeatmapVisible(),
                [styles.itemTextInactive]: !deathHeatmapVisible(),
              }}
            >
              {t("overlay_death_heatmap")}
            </span>
          </button>

          <button
            class={styles.checkItem}
            onClick={() => setTransmissionsVisible(!transmissionsVisible())}
          >
            <div
              class={styles.checkbox}
              classList={{
                [styles.checkboxActive]: transmissionsVisible(),
                [styles.checkboxInactive]: !transmissionsVisible(),
              }}
            >
              <Show when={transmissionsVisible()}>
                <div class={styles.checkboxDot} />
              </Show>
            </div>
            <span
              class={styles.itemText}
              classList={{
                [styles.itemTextActive]: transmissionsVisible(),
                [styles.itemTextInactive]: !transmissionsVisible(),
              }}
            >
              {t("overlay_radio_transmissions")}
            </span>
          </button>

          <For each={TRAIL_MODES}>
            {(mode) => {
              const active = () => trailMode() === mode;
              return (
                <button
                  class={styles.radioItem}
                  classList={{ [styles.radioItemActive]: active() }}
                  onClick={() => setTrailMode(mode)}
                >
                  <div
                    class={styles.radio}
                    classList={{
                      [styles.radioActive]: active(),
                      [styles.radioInactive]: !active(),
                    }}
                  >
                    <Show when={active()}>
                      <div class={styles.radioDot} />
                    </Show>
                  </div>
                  <span
                    class={styles.itemText}
                    classList={{
                      [styles.itemTextActive]: active(),
                      [styles.itemTextInactive]: !active(),
                    }}
                  >
                    {t(TRAIL_MODE_KEYS[mode])}
                  </span>
                </button>
              );
            }}
          </For>

          {/* ── Bullet Trajectories ── */}
          <div class={`${styles.sectionLabel} ${styles.sectionBorder}`}>
            {t("section_bullet_trajectories")}
          </div>
          <For each={TRAJECTORY_MODES}>
            {(mode) => {
              const active = () => effectiveTrajectoryMode() === mode;
              const disabled = () => mode === "advanced" && !advancedTrajectoriesAvailable();
              return (
                <button
                  class={styles.radioItem}
                  classList={{
                    [styles.radioItemActive]: active(),
                    [styles.radioItemDisabled]: disabled(),
                  }}
                  disabled={disabled()}
                  onClick={() => setTrajectoryMode(mode)}
                >
                  <div
                    class={styles.radio}
                    classList={{
                      [styles.radioActive]: active(),
                      [styles.radioInactive]: !active(),
                    }}
                  >
                    <Show when={active()}>
                      <div class={styles.radioDot} />
                    </Show>
                  </div>
                  <span
                    class={styles.itemText}
                    classList={{
                      [styles.itemTextActive]: active(),
                      [styles.itemTextInactive]: !active(),
                    }}
                  >
                    {t(TRAJECTORY_MODE_KEYS[mode])}
                  </span>
                </button>
              );
            }}
          </For>

          {/* ── Time Format ── */}
          <div class={`${styles.sectionLabel} ${styles.sectionBorder}`}>
            {t("section_time_format")}
          </div>
          <For each={TIME_MODES}>
            {(mode) => {
              const active = () => props.timeMode() === mode;
              const disabled = () => !isTimeModeAvailable(mode);
              return (
                <button
                  class={styles.radioItem}
                  classList={{
                    [styles.radioItemActive]: active(),
                    [styles.radioItemDisabled]: disabled(),
                  }}
                  disabled={disabled()}
                  onClick={() => props.onTimeMode(mode)}
                >
                  <div
                    class={styles.radio}
                    classList={{
                      [styles.radioActive]: active(),
                      [styles.radioInactive]: !active(),
                    }}
                  >
                    <Show when={active()}>
                      <div class={styles.radioDot} />
                    </Show>
                  </div>
                  <span
                    class={styles.itemText}
                    classList={{
                      [styles.itemTextActive]: active(),
                      [styles.itemTextInactive]: !active(),
                    }}
                  >
                    {t(TIME_MODE_KEYS[mode])}
                  </span>
                </button>
              );
            }}
          </For>

          {/* ── Unit Labels ── */}
          <div class={`${styles.sectionLabel} ${styles.sectionBorder}`}>
            {t("section_unit_labels")}
          </div>
          <For each={NAME_MODES}>
            {(mode) => {
              const active = () => renderer.nameDisplayMode() === mode;
              return (
                <button
                  class={styles.radioItem}
                  classList={{ [styles.radioItemActive]: active() }}
                  onClick={() => renderer.setNameDisplayMode(mode)}
                >
                  <div
                    class={styles.radio}
                    classList={{
                      [styles.radioActive]: active(),
                      [styles.radioInactive]: !active(),
                    }}
                  >
                    <Show when={active()}>
                      <div class={styles.radioDot} />
                    </Show>
                  </div>
                  <span
                    class={styles.itemText}
                    classList={{
                      [styles.itemTextActive]: active(),
                      [styles.itemTextInactive]: !active(),
                    }}
                  >
                    {t(NAME_MODE_KEYS[mode])}
                  </span>
                </button>
              );
            }}
          </For>

          {/* ── Markers ── */}
          <div class={`${styles.sectionLabel} ${styles.sectionBorder}`}>
            {t("section_markers")}
          </div>
          <For each={MARKER_MODES}>
            {(mode) => {
              const active = () => renderer.markerDisplayMode() === mode;
              return (
                <button
                  class={styles.radioItem}
                  classList={{ [styles.radioItemActive]: active() }}
                  onClick={() => renderer.setMarkerDisplayMode(mode)}
                >
                  <div
                    class={styles.radio}
                    classList={{
                      [styles.radioActive]: active(),
                      [styles.radioInactive]: !active(),
                    }}
                  >
                    <Show when={active()}>
                      <div class={styles.radioDot} />
                    </Show>
                  </div>
                  <span
                    class={styles.itemText}
                    classList={{
                      [styles.itemTextActive]: active(),
                      [styles.itemTextInactive]: !active(),
                    }}
                  >
                    {t(MARKER_MODE_KEYS[mode])}
                  </span>
                </button>
              );
            }}
          </For>
        </div>
      </Show>
    </div>
  );
}
