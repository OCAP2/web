import { createSignal, onCleanup, Show, type Accessor, type JSX } from "solid-js";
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

export function GridSharePanel(props: Props): JSX.Element {
  const engine = useEngine();
  const renderer = useRenderer();
  const { t } = useI18n();
  const [selection, setSelection] = createSignal<{ cell: GridCell; x: number; y: number } | null>(null);
  const [link, setLink] = createSignal("");
  const [copied, setCopied] = createSignal(false);

  const open = (cell: GridCell, x: number, y: number) => {
    if (!props.ready()) return;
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
    if (!selected) return;
    const url = deepLinkUrl({ frame: engine.currentFrame(), grid: { cell: selected.cell, camera: renderer.getGridCamera?.() } });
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
              const { cell, camera } = shared();
              const restore = camera && renderer.restoreGridCamera;
              renderer.setSelectedGrid(cell, !restore);
              if (camera && restore) renderer.restoreGridCamera?.(camera);
            }}>
              <strong>{t("grid")} {formatGridCell(shared().cell)}</strong>
              <span>
                {formatGridLabel(shared().cell.size)}
                <Show when={shared().range}>
                  {(range) => <> · {formatElapsedTime(range().inFrame, engine.captureDelayMs())} – {formatElapsedTime(range().outFrame, engine.captureDelayMs())}</>}
                </Show>
              </span>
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
            top: `clamp(8px, ${selected.y}px, calc(100dvh - 220px))`,
          }}>
            <header class={styles.header}>
              <div>
                <span>{t("grid")}</span>
                <strong>{formatGridCell(selected.cell)}</strong>
                <small>{formatGridLabel(selected.cell.size)} × {formatGridLabel(selected.cell.size)}</small>
              </div>
              <button type="button" class={styles.close} aria-label={t("close")} onClick={close}>×</button>
            </header>
            <button type="button" class={styles.share} onClick={() => void share()}>{t("share_grid")}</button>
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
