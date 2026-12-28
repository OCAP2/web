import { createSignal, createMemo, Show, For } from "solid-js";
import type { JSX } from "solid-js";
import { useRenderer } from "../../../hooks/useRenderer";
import { useI18n } from "../../../hooks/useLocale";
import { MapMeasurement } from "./MapMeasurement";
import styles from "./MapControls.module.css";

/**
 * Map zoom controls (right-center) and style switcher (bottom-right).
 */
export function MapControls(): JSX.Element {
  const renderer = useRenderer();
  const { t } = useI18n();
  const [hoveredPreview, setHoveredPreview] = createSignal<string | null>(null);

  const handleZoomIn = () => {
    const zoom = renderer.getZoom();
    renderer.setView(renderer.getCenter(), zoom + 1);
  };

  const handleZoomOut = () => {
    const zoom = renderer.getZoom();
    renderer.setView(renderer.getCenter(), zoom - 1);
  };

  const availableStyles = createMemo(() =>
    renderer.mapStyles()
      .map((s, i) => ({ ...s, index: i }))
      .filter((s) => s.available),
  );

  const supports3D = () => !!renderer.supports3D?.();
  const is3D = () => !!renderer.is3DMode?.();
  const bearing3D = () => renderer.get3DBearing?.() ?? 0;

  const toggle3D = () => {
    renderer.set3DMode?.(!is3D());
  };

  return (
    <>
      <div class={styles.zoomControls}>
        <Show when={supports3D()}>
          <button
            class={`${styles.zoomBtn} ${styles.mode3DBtn} ${is3D() ? styles.mode3DActive : ""}`}
            onClick={toggle3D}
            title={is3D() ? t("switch_to_2d") : t("switch_to_3d")}
            aria-pressed={is3D()}
            data-testid="toggle-3d-btn"
          >
            {is3D() ? "3D" : "2D"}
          </button>
          <Show when={is3D()}>
            <button
              class={`${styles.zoomBtn} ${styles.camera3DBtn}`}
              onClick={() => renderer.reset3DCamera?.()}
              title={t("reset_3d_camera")}
              data-testid="reset-3d-camera-btn"
            >
              <span
                class={styles.compassNeedle}
                style={{ transform: `rotate(${-bearing3D()}deg)` }}
              >
                N
              </span>
            </button>
            <button
              class={`${styles.zoomBtn} ${styles.camera3DBtn}`}
              onClick={() => renderer.adjust3DPitch?.(15)}
              title={t("tilt_3d_more")}
              data-testid="tilt-3d-up-btn"
            >
              {"\u25B2"}
            </button>
            <button
              class={`${styles.zoomBtn} ${styles.camera3DBtn}`}
              onClick={() => renderer.adjust3DPitch?.(-15)}
              title={t("tilt_3d_less")}
              data-testid="tilt-3d-down-btn"
            >
              {"\u25BC"}
            </button>
          </Show>
        </Show>
        <button class={styles.zoomBtn} onClick={handleZoomIn} title={t("zoom_in")}>
          +
        </button>
        <button
          class={styles.zoomBtn}
          onClick={handleZoomOut}
          title={t("zoom_out")}
        >
          {"\u2212"}
        </button>
        <MapMeasurement />
      </div>
      <Show when={availableStyles().length > 1}>
        <div class={styles.styleSwitcher}>
          <For each={availableStyles()}>
            {(opt) => (
              <button
                class={`${styles.styleBtn} ${
                  renderer.activeStyleIndex() === opt.index
                    ? styles.styleBtnActive
                    : styles.styleBtnDefault
                }`}
                onClick={() => renderer.setMapStyle(opt.index)}
                title={opt.label}
                onMouseEnter={() => setHoveredPreview(opt.previewUrl ?? null)}
                onMouseLeave={() => setHoveredPreview(null)}
              >
                {opt.label}
              </button>
            )}
          </For>
        </div>
        <Show when={hoveredPreview()}>
          <div class={styles.previewTooltip}>
            <img
              class={styles.previewImage}
              src={hoveredPreview()!}
              alt="Style preview"
            />
          </div>
        </Show>
      </Show>
    </>
  );
}
