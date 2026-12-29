import { createSignal, Show, type Accessor, type JSX } from "solid-js";
import type { WorldConfig } from "../../../data/types";
import type { Map3DPreset } from "../../../renderers/renderer.types";
import { useRenderer } from "../../../hooks/useRenderer";
import { readDeepLink, type GridShare } from "../deepLink";
import {
  active3DPreset,
  apply3DPreset,
  buildingModels3DEnabled,
  labels3DEnabled,
  modelYard3DEnabled,
  occludeIcons3DEnabled,
  setBuildingModels3DEnabled,
  setLabels3DEnabled,
  setModelYard3DEnabled,
  setOccludeIcons3DEnabled,
  setTerrainOnlyPicking3DEnabled,
  setTerrainWireframe3DEnabled,
  setTextures3DEnabled,
  setUnitModels3DEnabled,
  setVegetationModels3DEnabled,
  terrainOnlyPicking3DEnabled,
  terrainWireframe3DEnabled,
  textures3DEnabled,
  unitModels3DEnabled,
  vegetationModels3DEnabled,
} from "../viewOptions";
import styles from "./Dev3DPanel.module.css";

export interface Dev3DPanelProps {
  worldConfig: Accessor<WorldConfig | undefined>;
  recordingFilename: Accessor<string | null>;
  onApplySharedLink: (opts: {
    frame?: number;
    grid?: GridShare;
    warning?: string;
  }) => void;
}

/**
 * Parse a pasted OCAP share URL without navigating to its host.
 * Extracts only allowed playback and camera parameters (`t`, `grid`, `cam3d`)
 * and checks whether the recording filename matches the loaded replay.
 */
export function parseLocalComparisonUrl(
  rawInput: string,
  currentFilename: string | null,
  worldSize: number,
): { frame?: number; grid?: GridShare; status: string; ok: boolean } {
  const trimmed = rawInput.trim();
  if (!trimmed) return { status: "Paste a share URL first.", ok: false };

  let parsed: URL;
  try {
    parsed = trimmed.startsWith("http://") || trimmed.startsWith("https://")
      ? new URL(trimmed)
      : new URL(trimmed, window.location.origin);
  } catch {
    return { status: "Invalid URL format.", ok: false };
  }

  const link = readDeepLink(parsed.search);
  if (link.frame === undefined && !link.grid) {
    return { status: "No t=, grid=, or cam3d= parameters found.", ok: false };
  }

  if (
    link.grid &&
    (link.grid.cell.x >= worldSize || link.grid.cell.y >= worldSize)
  ) {
    return { status: "Shared grid lies outside current world bounds.", ok: false };
  }

  const parts = parsed.pathname.split("/").filter(Boolean);
  const recIdx = parts.indexOf("recording");
  const pastedFilename = recIdx >= 0 && parts.length > recIdx + 2 ? decodeURIComponent(parts[recIdx + 2]) : null;
  let note: string;
  if (pastedFilename && currentFilename && pastedFilename !== currentFilename) {
    note = `Applied params (warning: URL is for ${pastedFilename}, loaded is ${currentFilename})`;
  } else if (link.grid?.camera) {
    note = `Synced t=${link.frame ?? "current"} + 3D camera (${Math.round(link.grid.camera.x)}, ${Math.round(link.grid.camera.y)})`;
  } else if (link.grid) {
    note = `Synced t=${link.frame ?? "current"} + grid (${link.grid.cell.x}, ${link.grid.cell.y})`;
  } else {
    note = `Synced t=${link.frame}`;
  }

  return { frame: link.frame, grid: link.grid, status: note, ok: true };
}

/**
 * Local 3D trial development menu for side-by-side comparison of Reference
 * MapLibre 3D, Cesium base, and Cesium models presets, independent switches,
 * live diagnostics, Model Yard, and safe share-link comparison.
 */
export function Dev3DPanel(props: Dev3DPanelProps): JSX.Element {
  const renderer = useRenderer();
  const [open, setOpen] = createSignal(
    typeof window !== "undefined" &&
      new URLSearchParams(window.location.search).has("preset3d"),
  );
  const [pasteUrl, setPasteUrl] = createSignal("");
  const [compareStatus, setCompareStatus] = createSignal("");

  const showLabPanel = () => {
    if (typeof window === "undefined") return false;
    const params = new URLSearchParams(window.location.search);
    if (params.has("dev3d") || params.has("preset3d") || params.has("yard")) return true;
    try {
      return localStorage.getItem("ocap-3d-lab") === "true";
    } catch {
      return false;
    }
  };
  const isSupported = () => Boolean(renderer.supports3D?.()) && showLabPanel();
  const is3D = () => Boolean(renderer.is3DMode?.());
  const diag = () => renderer.get3DDiagnostics?.() ?? null;

  const selectPreset = (preset: Map3DPreset) => {
    apply3DPreset(preset);
    if (!is3D()) {
      renderer.set3DMode?.(true);
    }
  };

  const handleApplyUrl = () => {
    const ws = props.worldConfig()?.worldSize ?? 8192;
    const res = parseLocalComparisonUrl(pasteUrl(), props.recordingFilename(), ws);
    setCompareStatus(res.status);
    if (res.ok) {
      props.onApplySharedLink({ frame: res.frame, grid: res.grid });
    }
  };

  const profileLabel = () => {
    const d = diag();
    if (!d) return "-";
    if (d.mapProfile === "high") {
      return d.demResolutionM ? `High (${d.demResolutionM}m)` : "High";
    }
    if (d.mapProfile === "low") {
      return d.demResolutionM ? `Low (${d.demResolutionM}m)` : "Low";
    }
    return "Flat";
  };

  return (
    <Show when={isSupported()}>
      <div class={styles.container} data-testid="dev-3d-panel">
        <button
          class={styles.toggleChip}
          classList={{ [styles.toggleChipActive]: open() }}
          onClick={() => setOpen((v) => !v)}
          data-testid="dev-3d-toggle"
        >
          3D Lab {is3D() ? `(${active3DPreset()})` : "(2D)"}
        </button>

        <Show when={open()}>
          <div class={styles.panel}>
            <div class={styles.header}>
              <span>3D Comparison Presets</span>
              <span>{is3D() ? "3D ON" : "2D"}</span>
            </div>

            <div class={styles.presetRow}>
              <button
                class={styles.presetBtn}
                classList={{ [styles.presetBtnActive]: is3D() && active3DPreset() === "cesium-base" }}
                onClick={() => selectPreset("cesium-base")}
                data-testid="preset-cesium-base"
              >
                Cesium base
              </button>
              <button
                class={styles.presetBtn}
                classList={{ [styles.presetBtnActive]: is3D() && active3DPreset() === "cesium-models" }}
                onClick={() => selectPreset("cesium-models")}
                data-testid="preset-cesium-models"
              >
                Cesium models
              </button>
            </div>

            <div class={styles.switchGrid}>
              <label class={styles.switchRow}>
                <span>Unit 3D models</span>
                <input
                  type="checkbox"
                  checked={unitModels3DEnabled()}
                  onChange={(e) => setUnitModels3DEnabled(e.currentTarget.checked)}
                />
              </label>
              <label class={styles.switchRow}>
                <span>Building roof models</span>
                <input
                  type="checkbox"
                  checked={buildingModels3DEnabled()}
                  onChange={(e) => setBuildingModels3DEnabled(e.currentTarget.checked)}
                />
              </label>
              <label class={styles.switchRow}>
                <span>Trees &amp; bushes</span>
                <input
                  type="checkbox"
                  checked={vegetationModels3DEnabled()}
                  onChange={(e) => setVegetationModels3DEnabled(e.currentTarget.checked)}
                />
              </label>
              <label class={styles.switchRow}>
                <span>3D surface textures</span>
                <input
                  type="checkbox"
                  checked={textures3DEnabled()}
                  onChange={(e) => setTextures3DEnabled(e.currentTarget.checked)}
                />
              </label>
              <label class={styles.switchRow}>
                <span>Unit &amp; marker labels</span>
                <input
                  type="checkbox"
                  checked={labels3DEnabled()}
                  onChange={(e) => setLabels3DEnabled(e.currentTarget.checked)}
                />
              </label>
              <label class={styles.switchRow}>
                <span>Terrain wireframe</span>
                <input
                  type="checkbox"
                  checked={terrainWireframe3DEnabled()}
                  onChange={(e) => setTerrainWireframe3DEnabled(e.currentTarget.checked)}
                />
              </label>
              <label class={styles.switchRow}>
                <span>Terrain-only picking</span>
                <input
                  type="checkbox"
                  checked={terrainOnlyPicking3DEnabled()}
                  onChange={(e) => setTerrainOnlyPicking3DEnabled(e.currentTarget.checked)}
                />
              </label>
              <label class={styles.switchRow}>
                <span>Occlude icons behind terrain</span>
                <input
                  type="checkbox"
                  checked={occludeIcons3DEnabled()}
                  onChange={(e) => setOccludeIcons3DEnabled(e.currentTarget.checked)}
                />
              </label>
              <label class={styles.switchRow}>
                <span>Local model yard (airfield)</span>
                <input
                  type="checkbox"
                  checked={modelYard3DEnabled()}
                  onChange={(e) => {
                    const next = e.currentTarget.checked;
                    setModelYard3DEnabled(next);
                    if (next && active3DPreset() !== "cesium-models") {
                      selectPreset("cesium-models");
                    }
                  }}
                />
              </label>
            </div>

            <Show when={diag()}>
              {(d) => (
                <>
                  <Show when={d().fallbackReason}>
                    <div class={styles.fallbackBanner}>{d().fallbackReason}</div>
                  </Show>
                  <div class={styles.diagBox} data-testid="dev-3d-diagnostics">
                    <span>Engine</span>
                    <span class={styles.diagVal}>CesiumJS</span>
                    <span>Map profile</span>
                    <span class={styles.diagVal}>{profileLabel()}</span>
                    <span>Terrain patches</span>
                    <span class={styles.diagVal}>{d().terrainPatches}</span>
                    <span>Units (3D / icon / fb)</span>
                    <span class={styles.diagVal}>
                      {d().unitModels} / {d().unitBillboards} / {d().unitFallbacks}
                    </span>
                    <span>Buildings</span>
                    <span class={styles.diagVal}>
                      {d().buildingCatalogModels
                        ? `${d().buildingCatalogModels} GLB / ${d().buildingCount} (${d().buildingMode})`
                        : `${d().buildingCount} (${d().buildingMode})`}
                    </span>
                    <span>Frame time / FPS</span>
                    <span class={styles.diagVal}>
                      {d().frameTimeMs} ms ({d().fps} fps)
                    </span>
                  </div>
                </>
              )}
            </Show>

            <div class={styles.compareBox}>
              <span>Paste share URL (local only)</span>
              <div class={styles.compareRow}>
                <input
                  class={styles.compareInput}
                  type="text"
                  placeholder="https://.../recording/...?t=600&grid=...&cam3d=..."
                  value={pasteUrl()}
                  onInput={(e) => setPasteUrl(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") handleApplyUrl();
                  }}
                />
                <button class={styles.compareBtn} onClick={handleApplyUrl}>
                  Sync
                </button>
              </div>
              <Show when={compareStatus()}>
                <div class={styles.statusMsg}>{compareStatus()}</div>
              </Show>
            </div>
          </div>
        </Show>
      </div>
    </Show>
  );
}
