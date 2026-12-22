import { createMemo, createSignal, onCleanup, Show, type Accessor, type JSX } from "solid-js";
import { useEngine } from "../../../hooks/useEngine";
import { useRenderer } from "../../../hooks/useRenderer";
import { useI18n } from "../../../hooks/useLocale";
import { formatElapsedTime } from "../../../playback/time";
import { formatGridCell, formatGridLabel, type GridCell } from "../../../renderers/leaflet/gridUtils";
import { deepLinkUrl, type GridShare } from "../deepLink";
import styles from "./GridSharePanel.module.css";

interface Props {
  ready: Accessor<boolean>;
  shared: Accessor<GridShare | null>;
  onClear: () => void;
}

/** Elapsed times can exceed a day and recordings can have sub-second frames. */
export function formatGridTime(frame: number, delay: number): string {
  const ms = Math.round(frame * delay);
  const suffix = ms % 1000;
  return formatElapsedTime(ms, 1) + (suffix ? `.${String(suffix).padStart(3, "0")}` : "");
}

export function parseGridTime(value: string, delay: number): number | undefined {
  const parts = /^(\d+):([0-5]\d):([0-5]\d(?:\.\d{1,3})?)$/.exec(value.trim());
  if (!parts) return;
  const frame = Math.round((Number(parts[1]) * 3600 + Number(parts[2]) * 60 + Number(parts[3])) * 1000 / delay);
  return Number.isSafeInteger(frame) && frame >= 0 ? frame : undefined;
}

export function GridSharePanel(props: Props): JSX.Element {
  const engine = useEngine();
  const renderer = useRenderer();
  const { t } = useI18n();
  const [selection, setSelection] = createSignal<{ cell: GridCell; x: number; y: number } | null>(null);
  const [start, setStart] = createSignal("");
  const [end, setEnd] = createSignal("");
  const [link, setLink] = createSignal("");
  const [copied, setCopied] = createSignal(false);

  const startFrame = () => parseGridTime(start(), engine.captureDelayMs());
  const endFrame = () => parseGridTime(end(), engine.captureDelayMs());
  const validRange = createMemo(() => {
    const from = startFrame();
    const to = endFrame();
    return from !== undefined && to !== undefined && from <= to && to <= engine.endFrame();
  });

  const open = (cell: GridCell, x: number, y: number) => {
    if (!props.ready()) return;
    const now = engine.currentFrame();
    const delay = engine.captureDelayMs();
    setStart(formatGridTime(now, delay));
    setEnd(formatGridTime(Math.min(engine.endFrame(), now + Math.round(60000 / delay)), delay));
    setLink("");
    setCopied(false);
    setSelection({ cell, x, y });
    renderer.setSelectedGrid(cell);
  };

  const close = () => {
    if (!selection()) return;
    setSelection(null);
    renderer.setSelectedGrid(props.shared()?.cell ?? null);
  };
  const escape = (event: KeyboardEvent) => { if (event.key === "Escape") close(); };
  renderer.on("gridcontext", open);
  renderer.on("click", close);
  renderer.on("dragstart", close);
  document.addEventListener("keydown", escape);
  onCleanup(() => {
    renderer.off("gridcontext", open);
    renderer.off("click", close);
    renderer.off("dragstart", close);
    document.removeEventListener("keydown", escape);
  });

  const share = async () => {
    const selected = selection();
    if (!selected || !validRange()) return;
    const inFrame = startFrame()!;
    const outFrame = endFrame()!;
    const url = deepLinkUrl({ frame: inFrame, grid: { cell: selected.cell, inFrame, outFrame } });
    setLink(url);
    setCopied(false);
    try {
      await navigator.clipboard.writeText(url);
      if (link() === url) setCopied(true);
    } catch {
      // The visible URL can also be copied manually in browsers without clipboard access.
    }
  };

  return (
    <>
      <Show when={props.shared()}>
        {(shared) => (
          <aside class={styles.shared}>
            <button type="button" class={styles.recenter} onClick={() => {
              setSelection(null);
              engine.unfollowEntity();
              renderer.setSelectedGrid(shared().cell, true);
            }}>
              <strong>{t("grid")} {formatGridCell(shared().cell)}</strong>
              <span>{formatGridLabel(shared().cell.size)} · {formatElapsedTime(shared().inFrame, engine.captureDelayMs())} – {formatElapsedTime(shared().outFrame, engine.captureDelayMs())}</span>
            </button>
            <button type="button" class={styles.close} aria-label={t("close")} onClick={() => {
              setSelection(null);
              props.onClear();
            }}>×</button>
          </aside>
        )}
      </Show>
      <Show when={selection()} keyed>
        {(selected) => (
          <section class={styles.menu} aria-label={t("share_grid")} style={{
            left: `clamp(8px, ${selected.x}px, calc(100vw - 300px))`,
            top: `clamp(8px, ${selected.y}px, calc(100dvh - 340px))`,
          }}>
            <header class={styles.header}>
              <div><strong>{t("grid")} {formatGridCell(selected.cell)}</strong><small>{formatGridLabel(selected.cell.size)} × {formatGridLabel(selected.cell.size)}</small></div>
              <button type="button" class={styles.close} aria-label={t("close")} onClick={close}>×</button>
            </header>
            <div class={styles.range}>
              <label>{t("grid_start_time")}
                <input type="text" placeholder="0:00:00" value={start()} onInput={(e) => { setStart(e.currentTarget.value); setLink(""); }} />
              </label>
              <label>{t("grid_end_time")}
                <input type="text" placeholder="0:00:00" value={end()} onInput={(e) => { setEnd(e.currentTarget.value); setLink(""); }} />
              </label>
            </div>
            <button type="button" class={styles.share} disabled={!validRange()} onClick={() => void share()}>{t("share_grid")}</button>
            <Show when={link()}>
              <input class={styles.link} aria-label={t("copy_link")} value={link()} readonly onFocus={(event) => event.currentTarget.select()} />
              <Show when={copied()}><small role="status">{t("link_copied")}</small></Show>
            </Show>
          </section>
        )}
      </Show>
    </>
  );
}
