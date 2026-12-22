import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import type { JSX } from "solid-js";
import { useRenderer } from "../../../hooks/useRenderer";
import { useI18n } from "../../../hooks/useLocale";
import type { ArmaCoord } from "../../../utils/coordinates";
import { formatMeasurementDistance, INFANTRY_PACES, polylineDistance } from "../../../utils/measurement";
import { formatDuration } from "../../recording-selector/helpers";
import styles from "./MapControls.module.css";
import { PanelResize } from "./PanelResize";

export function MapMeasurement(): JSX.Element {
  const renderer = useRenderer();
  const { t } = useI18n();
  const [mode, setMode] = createSignal<"closed" | "drawing" | "finished">("closed");
  const [points, setPoints] = createSignal<ArmaCoord[]>([]);
  const [width, setWidth] = createSignal<number>();
  const [customSpeed, setCustomSpeed] = createSignal("50");
  const [speedUnit, setSpeedUnit] = createSignal<"km/h" | "m/s">("km/h");
  const total = createMemo(() => polylineDistance(points()));
  const customMetersPerSecond = createMemo(() => {
    const speed = Number(customSpeed());
    return speedUnit() === "km/h" ? speed / 3.6 : speed;
  });
  const customTravelTime = createMemo(() => {
    const speed = customMetersPerSecond();
    const seconds = total() / speed;
    return points().length >= 2 && speed > 0 && Number.isFinite(speed) && Number.isFinite(seconds)
      ? formatDuration(seconds)
      : "—";
  });

  const addPoint = (point: ArmaCoord) => {
    if (mode() === "drawing") setPoints((previous) => [...previous, point]);
  };

  renderer.on("click", addPoint);
  onCleanup(() => {
    renderer.off("click", addPoint);
    renderer.setMeasurementPath([], false);
  });

  createEffect(() => renderer.setMeasurementPath(points(), mode() === "drawing"));

  const toggle = () => {
    setPoints([]);
    setMode(mode() === "closed" ? "drawing" : "closed");
  };

  return (
    <>
      <button
        class={styles.zoomBtn}
        classList={{ [styles.measurementActive]: mode() !== "closed" }}
        title={t("measurement_tool")}
        aria-label={t("measurement_tool")}
        aria-expanded={mode() !== "closed"}
        onClick={toggle}
      >
        <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="m3 16 13-13 5 5L8 21zM12 7l3 3m-7 1 3 3m-7 1 3 3" />
        </svg>
      </button>
      <Show when={mode() !== "closed"}>
        <section class={styles.measurementPanel} aria-label={t("measurement_tool")} style={{ width: `${width() ?? 304}px` }}>
          <PanelResize edge="left" label={t("resize_measurement")} minimum={248} onResize={setWidth} />
          <div class={styles.measurementContent}>
            <header class={styles.measurementHeader}>
              <strong>{t("measurement_tool")}</strong>
              <button type="button" class={styles.measurementClose} onClick={toggle} title={t("close")} aria-label={t("close")}>&times;</button>
            </header>
            <div class={styles.measurementDistance} aria-live="polite">
              <span>{t("measurement_total")}</span>
              <strong>{formatMeasurementDistance(total())}</strong>
            </div>
            <Show when={mode() === "drawing"}>
              <p class={styles.measurementHint}>{t("measurement_hint")}</p>
            </Show>
            <div class={styles.measurementActions}>
              <button type="button" disabled={!points().length} onClick={() => setPoints((previous) => previous.slice(0, -1))}>{t("measurement_undo")}</button>
              <button type="button" disabled={!points().length} onClick={() => { setPoints([]); setMode("drawing"); }}>{t("clear")}</button>
              <button type="button" class={styles.measurementFinish} disabled={mode() === "drawing" && points().length < 2} onClick={() => setMode(mode() === "drawing" ? "finished" : "drawing")}>
                {mode() === "drawing" ? t("measurement_finish") : t("measurement_continue")}
              </button>
            </div>
            <Show when={points().length >= 2}>
              <div class={styles.measurementTimes}>
                <strong>{t("measurement_travel_time")}</strong>
                <For each={INFANTRY_PACES}>
                  {(pace) => (
                    <div class={styles.measurementTimeRow}>
                      <span>{t(pace.label)} <small>{pace.metersPerSecond} m/s</small></span>
                      <span>{formatDuration(total() / pace.metersPerSecond)}</span>
                    </div>
                  )}
                </For>
                <p class={styles.measurementHint}>{t("measurement_estimate_note")}</p>
              </div>
            </Show>
            <div class={styles.measurementCustomSpeed}>
              <div class={styles.measurementTimeRow}>
                <label for="measurement-custom-speed">{t("measurement_custom_speed")}</label>
                <output aria-live="polite" aria-label={t("measurement_custom_time")}>{customTravelTime()}</output>
              </div>
              <div class={styles.measurementSpeedControls}>
                <input
                  id="measurement-custom-speed"
                  type="number"
                  min="0"
                  step="any"
                  value={customSpeed()}
                  onInput={(event) => setCustomSpeed(event.currentTarget.value)}
                />
                <select
                  aria-label={t("measurement_speed_unit")}
                  value={speedUnit()}
                  onChange={(event) => setSpeedUnit(event.currentTarget.value as "km/h" | "m/s")}
                >
                  <option value="km/h">km/h</option>
                  <option value="m/s">m/s</option>
                </select>
              </div>
            </div>
          </div>
        </section>
      </Show>
    </>
  );
}
