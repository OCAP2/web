import { createContext, createEffect, createSignal, on, onCleanup, onMount, Show, For, useContext } from "solid-js";
import type { Accessor, JSX } from "solid-js";
import { useNavigate } from "@solidjs/router";
import type { RouteSectionProps } from "@solidjs/router";
import { ApiClient, type BuildInfo } from "../../data/apiClient";
import { basePath } from "../../data/basePath";
import type { RecordingsSummary } from "../../data/types";
import { useAuth } from "../../hooks/useAuth";
import { useCustomize } from "../../hooks/useCustomize";
import { useI18n } from "../../hooks/useLocale";
import { LOCALES } from "../../i18n/i18n";
import { AuthBadge } from "../../components/AuthBadge";
import { DashboardNav } from "../../components/DashboardNav";
import { AlertTriangleIcon, BookOpenIcon, ChevronDownIcon, CrosshairIcon, GlobeIcon, ShieldCheckIcon, UploadIcon, UsersIcon, XIcon } from "../../components/Icons";
import { LOCALE_LABELS } from "./constants";
import { StatPill } from "./components";
import { UploadDialog } from "./dialogs";
import { stripRecordingExtension } from "./helpers";
import styles from "./RecordingSelector.module.css";

const EMPTY_SUMMARY: RecordingsSummary = { total: 0, worlds: [], tags: [], maxPlayers: 0, totalKills: 0 };

const DashboardContext = createContext<{
  summary: Accessor<RecordingsSummary>;
  buildInfo: Accessor<BuildInfo | null>;
  uploadRevision: Accessor<number>;
  refreshSummary: () => Promise<void>;
}>();

export function useDashboard() {
  const dashboard = useContext(DashboardContext);
  if (!dashboard) throw new Error("Missing dashboard layout");
  return dashboard;
}

export function useDashboardUploadRevision(): Accessor<number> {
  return useContext(DashboardContext)?.uploadRevision ?? (() => 0);
}

export function DashboardLayout(props: RouteSectionProps): JSX.Element {
  const { t, locale, setLocale } = useI18n();
  const customize = useCustomize();
  const { authenticated, sessionVersion, isAdmin, authError, dismissAuthError } = useAuth();
  const navigate = useNavigate();
  const api = new ApiClient();
  const [summary, setSummary] = createSignal<RecordingsSummary>(EMPTY_SUMMARY);
  const [buildInfo, setBuildInfo] = createSignal<BuildInfo | null>(null);
  const [showUpload, setShowUpload] = createSignal(false);
  const [uploading, setUploading] = createSignal(false);
  const [uploadRevision, setUploadRevision] = createSignal(0);
  const [mapToolEnabled, setMapToolEnabled] = createSignal(false);
  const [langOpen, setLangOpen] = createSignal(false);
  let summaryRequest = 0;

  const refreshSummary = async () => {
    const request = ++summaryRequest;
    const updated = await api.getRecordingsSummary().catch(() => EMPTY_SUMMARY);
    if (request === summaryRequest) setSummary(updated);
  };

  // Pages keep what they loaded for the signed-in user. Signing out starts the
  // page again and drops the summary, so none of it stays on screen while the
  // requests for the signed-out state are pending or fail.
  createEffect(on(authenticated, (signedIn, wasSignedIn) => {
    if (wasSignedIn && !signedIn) {
      setSummary(EMPTY_SUMMARY);
    }
  }));

  createEffect(() => {
    void authenticated();
    void refreshSummary();
    void api.getMapToolTools().then(() => setMapToolEnabled(true)).catch(() => setMapToolEnabled(false));
  });

  const closeLanguageMenu = (event: KeyboardEvent) => {
    if (event.key === "Escape") setLangOpen(false);
  };
  onMount(() => {
    window.addEventListener("keydown", closeLanguageMenu);
    void api.getVersion().then(setBuildInfo).catch(() => undefined);
  });
  onCleanup(() => window.removeEventListener("keydown", closeLanguageMenu));

  const handleUpload = async (data: { file: File; name: string; map: string; tag: string; date: string }) => {
    setUploading(true);
    try {
      const formData = new FormData();
      formData.append("file", data.file);

      const baseName = stripRecordingExtension(data.file.name);
      formData.append("filename", baseName);
      formData.append("worldName", data.map || "unknown");
      formData.append("missionName", data.name);
      formData.append("missionDuration", "0");
      if (data.tag) formData.append("tag", data.tag);
      if (data.date) formData.append("date", data.date);

      await api.uploadRecording(formData);
      setShowUpload(false);
      setUploadRevision((revision) => revision + 1);
      await refreshSummary();
    } finally {
      setUploading(false);
    }
  };

  return (
    <DashboardContext.Provider value={{ summary, buildInfo, uploadRevision, refreshSummary }}>
      <div class={styles.dashboard}>
        <Show when={authError()}>
          {(msg) => <Toast message={msg()} onDismiss={() => dismissAuthError()} />}
        </Show>
        <header class={styles.header} data-testid="dashboard-header">
          <div class={styles.headerRow}>
            <div class={styles.logoArea}>
              <img src={`${basePath}ocap-logo.png`} height="60" alt="OCAP" />
              <Show when={customize().websiteLogo}>
                {(logo) => {
                  const img = <img src={logo()} height="60" alt="" />;
                  return customize().websiteURL
                    ? <a href={customize().websiteURL} target="_blank" rel="noopener noreferrer">{img}</a>
                    : img;
                }}
              </Show>
              <div>
                <div class={styles.titleGroup}>
                  <span class={styles.title}>{customize().headerTitle || "OCAP"}</span>
                  <Show when={!customize().headerTitle}>
                    <span class={styles.versionBadge}>v2</span>
                  </Show>
                </div>
                <div class={styles.subtitle}>
                  {customize().headerSubtitle || <>Operation Capture and Playback &middot; {summary().total} {t("recordings")}</>}
                </div>
              </div>
            </div>

            {/* Right side: stats + language */}
            <div class={styles.statsArea}>
              <div class={styles.statPills}>
                <StatPill icon={<GlobeIcon />} value={summary().worlds.length} label={t("maps_label")} />
                <Show when={summary().maxPlayers > 0}>
                  <StatPill icon={<UsersIcon />} value={summary().maxPlayers} label={t("max_players")} />
                </Show>
                <Show when={summary().totalKills > 0}>
                  <StatPill icon={<CrosshairIcon />} value={summary().totalKills} label={t("total_kills")} />
                </Show>
              </div>

              <div class={styles.divider} />

              {/* Language Selector */}
              <div class={styles.langSelector}>
                <button class={styles.langButton} onClick={() => setLangOpen(!langOpen())}>
                  <span class={styles.langFlag}>{LOCALE_LABELS[locale()]?.flag}</span>
                  <span class={styles.langLabel}>{LOCALE_LABELS[locale()]?.label}</span>
                  <span class={`${styles.langChevron} ${langOpen() ? styles.langChevronOpen : ""}`}>
                    <ChevronDownIcon />
                  </span>
                </button>
                <Show when={langOpen()}>
                  <div class={styles.langOverlay} onClick={() => setLangOpen(false)} />
                  <div class={styles.langDropdown}>
                    <div class={styles.langDropdownTitle}>{t("language_label")}</div>
                    <For each={LOCALES}>
                      {(loc) => (
                        <button
                          class={`${styles.langOption} ${locale() === loc ? styles.langOptionActive : ""}`}
                          onClick={() => { setLocale(loc); setLangOpen(false); }}
                        >
                          <span class={styles.langOptionFlag}>{LOCALE_LABELS[loc]?.flag}</span>
                          <span class={`${styles.langOptionLabel} ${locale() === loc ? styles.langOptionLabelActive : ""}`}>
                            {LOCALE_LABELS[loc]?.label}
                          </span>
                          <Show when={locale() === loc}>
                            <span class={styles.langOptionCheck}>{"\u2713"}</span>
                          </Show>
                        </button>
                      )}
                    </For>
                  </div>
                </Show>
              </div>

              <div class={styles.divider} />

              <div class={styles.adminArea}>
                <AuthBadge />
                <button
                  class={styles.adminIconButton}
                  data-testid="players-button"
                  onClick={() => navigate("/players")}
                  title={t("players_button")}
                >
                  <UsersIcon />
                </button>
                <Show when={isAdmin()}>
                  <button
                    class={styles.adminIconButton}
                    onClick={() => navigate("/admin")}
                    title={t("admin_icon_button_tooltip")}
                  >
                    <ShieldCheckIcon />
                  </button>
                  <a
                    class={styles.adminIconButton}
                    href={`${basePath}swagger/`}
                    target="_blank"
                    rel="noopener noreferrer"
                    title={t("api_docs")}
                  >
                    <BookOpenIcon />
                  </a>
                  <Show when={mapToolEnabled()}>
                    <button
                      class={styles.adminIconButton}
                      onClick={() => navigate("/map-manager")}
                      title={t("map_manager")}
                    >
                      <GlobeIcon />
                    </button>
                  </Show>
                  <button
                    class={`${styles.adminIconButton} ${showUpload() ? styles.adminIconButtonActive : ""}`}
                    onClick={() => setShowUpload(u => !u)}
                    title={t("upload_recording")}
                  >
                    <UploadIcon />
                  </button>
                </Show>
              </div>
            </div>
          </div>

          <DashboardNav />
        </header>

        <Show when={showUpload() && isAdmin()}>
          <UploadDialog
            maps={[...summary().worlds].sort((a, b) => a.localeCompare(b))}
            tags={[...summary().tags].sort((a, b) => a.localeCompare(b))}
            onUpload={handleUpload}
            onCancel={() => setShowUpload(false)}
            uploading={uploading()}
          />
        </Show>
        <Show when={sessionVersion() + 1} keyed>{props.children}</Show>
      </div>
    </DashboardContext.Provider>
  );
}

function Toast(props: { message: string; onDismiss: () => void }): JSX.Element {
  let timer: ReturnType<typeof setTimeout> | undefined;

  onMount(() => {
    timer = setTimeout(() => props.onDismiss(), 5000);
  });

  onCleanup(() => clearTimeout(timer));

  return (
    <div class={styles.toast} data-testid="auth-toast">
      <AlertTriangleIcon />
      <span>{props.message}</span>
      <button class={styles.toastClose} onClick={() => props.onDismiss()} data-testid="auth-toast-dismiss">
        <XIcon />
      </button>
    </div>
  );
}
