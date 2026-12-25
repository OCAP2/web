import { createSignal, onCleanup, Show, For } from "solid-js";
import type { JSX, Accessor } from "solid-js";
import { ActivityIcon, ArrowLeftIcon, DownloadIcon, InfoIcon, ShareIcon, SkullIcon, UsersIcon } from "../../../components/Icons";
import { AuthBadge } from "../../../components/AuthBadge";
import { useEngine, useFactionPopulation } from "../../../hooks/useEngine";
import { useCustomize } from "../../../hooks/useCustomize";
import { useI18n } from "../../../hooks/useLocale";
import { SIDE_COLORS_UI, SIDE_LABELS, SIDES } from "../../../config/sideColors";
import type { WorldConfig } from "../../../data/types";
import { basePath } from "../../../data/basePath";
import { buildDeepLinkSearch, type DeepLinkState } from "../deepLink";
import { ViewSettings } from "./ViewSettings";
import type { TimeMode } from "../../../playback/time";
import styles from "./TopBar.module.css";

export interface TopBarProps {
  missionName: Accessor<string>;
  mapName: Accessor<string>;
  duration: Accessor<string>;
  recordingId: Accessor<string | null>;
  recordingFilename: Accessor<string | null>;
  worldConfig: Accessor<WorldConfig | undefined>;
  timeMode: Accessor<TimeMode>;
  onTimeMode: (mode: TimeMode) => void;
  shareState?: Accessor<DeepLinkState>;
  onInfoClick?: () => void;
  onBack?: () => void;
}

/**
 * TopBar for the redesigned playback page.
 *
 * Three-column layout:
 *   Left   - logo mark + mission info
 *   Center - per-side force indicators (alive / bodies / deaths / spawned)
 *   Right  - layer toggle, download, share, info buttons
 */
export function TopBar(props: TopBarProps): JSX.Element {
  const engine = useEngine();
  const { counts: population } = useFactionPopulation();
  const customize = useCustomize();
  const { t } = useI18n();

  // ── Share ──

  const [showCopied, setShowCopied] = createSignal(false);
  let copiedTimer: ReturnType<typeof setTimeout> | undefined;

  const handleShare = () => {
    const id = props.recordingId()!;
    const name = props.recordingFilename?.() ?? id;
    const url = new URL(window.location.origin);
    url.pathname = `${basePath}recording/${encodeURIComponent(id)}/${encodeURIComponent(name)}`;
    const followed = engine.followTarget();
    const state: DeepLinkState = props.shareState?.() ?? {
      frame: engine.currentFrame(),
      unit: followed === null ? undefined : followed,
    };
    url.search = buildDeepLinkSearch(state);
    void navigator.clipboard.writeText(url.toString()).then(() => {
      clearTimeout(copiedTimer);
      setShowCopied(true);
      copiedTimer = setTimeout(() => setShowCopied(false), 2000);
    });
  };

  onCleanup(() => clearTimeout(copiedTimer));

  // ── Download ──

  const downloadHref = () => {
    const filename = props.recordingFilename?.() ?? props.recordingId()!;
    return `${basePath}data/${encodeURIComponent(filename)}.json.gz`;
  };

  return (
    <div class={styles.topBar}>
      {/* ── Left: back + logo + mission info ── */}
      <div class={styles.left}>
        <button class={styles.backBtn} title={t("back_to_recordings")} onClick={() => props.onBack?.()}>
          <ArrowLeftIcon size={16} />
        </button>
        <Show when={customize().websiteLogo}>
          {(logo) => {
            const img = (
              <img
                class={styles.customizeLogo}
                src={logo()}
                alt=""
                style={{ height: "28px" }}
              />
            );
            return (
              <Show when={customize().websiteURL} fallback={img}>
                {(url) => <a href={url()} target="_blank" rel="noopener noreferrer">{img}</a>}
              </Show>
            );
          }}
        </Show>
        <Show when={customize().headerTitle}>
          {(title) => (
            <div class={styles.branding}>
              <span class={styles.brandTitle}>{title()}</span>
              <Show when={customize().headerSubtitle}>
                {(sub) => <span class={styles.brandSubtitle}>{sub()}</span>}
              </Show>
            </div>
          )}
        </Show>
        <Show when={customize().websiteLogo || customize().headerTitle}>
          <div class={styles.divider} />
        </Show>
        <div class={styles.missionInfo}>
          <span class={styles.missionName}>{props.missionName()}</span>
          <span class={styles.missionSubtitle}>
            {props.mapName()} &middot; {props.duration()}
          </span>
        </div>
      </div>

      {/* ── Center: force indicators ── */}
      <div class={styles.center}>
        <For each={SIDES}>
          {(side) => (
            <Show when={population().get(side)}>
              {(counts) => (
                <div class={styles.forceIndicator} title={SIDE_LABELS[side]} role="group" aria-label={SIDE_LABELS[side]}>
                  <span class={styles.forceFaction}>
                    <span class={styles.forceDot} style={{ background: SIDE_COLORS_UI[side] }} />
                    {SIDE_LABELS[side]}
                  </span>
                  <span class={styles.forceCounts}>
                    <span class={`${styles.forceMetric} ${styles.forceAlive}`} title={`${t("alive")}: ${counts().alive}`}>
                      <span aria-hidden="true"><ActivityIcon size={12} /></span>{counts().alive}
                    </span>
                    <span class={`${styles.forceMetric} ${styles.forceDead}`}>
                      <span class={styles.forceMetric} title={`${t("bodies_present")}: ${counts().dead}`}>
                        <span aria-hidden="true"><SkullIcon size={12} /></span>{counts().dead}
                      </span>
                      <span aria-hidden="true">/</span>
                      <span title={`${t("deaths_label")}: ${counts().deaths}`}>{counts().deaths}</span>
                    </span>
                    <span class={styles.forceMetric} title={`${t("units_spawned")}: ${counts().spawned}`}>
                      <span aria-hidden="true"><UsersIcon size={12} /></span>{counts().spawned}
                    </span>
                  </span>
                </div>
              )}
            </Show>
          )}
        </For>
      </div>

      {/* ── Right: actions ── */}
      <div class={styles.right}>
        {/* View Settings (layers + time/name/marker modes) */}
        <ViewSettings
          timeMode={props.timeMode}
          onTimeMode={props.onTimeMode}
          worldConfig={props.worldConfig}
        />

        {/* Download */}
        <Show when={props.recordingId()}>
          <a
            class={styles.actionBtn}
            title={t("download")}
            href={downloadHref()}
            download=""
          >
            <DownloadIcon size={16} />
          </a>
        </Show>

        {/* Share */}
        <Show when={props.recordingId()}>
          <div style={{ position: "relative" }}>
            <button class={styles.actionBtn} title={t("share")} onClick={handleShare}>
              <ShareIcon size={16} />
            </button>
            <Show when={showCopied()}>
              <div class={styles.copiedToast}>{t("link_copied")}</div>
            </Show>
          </div>
        </Show>

        {/* Info */}
        <button
          class={styles.actionBtn}
          title={t("info")}
          onClick={() => props.onInfoClick?.()}
        >
          <InfoIcon size={16} />
        </button>

        <div class={styles.divider} />

        {/* Auth badge */}
        <AuthBadge />
      </div>
    </div>
  );
}
