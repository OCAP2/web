import { Switch, Match, For, Show, createEffect, createSignal, onCleanup } from "solid-js";
import type { Accessor, JSX } from "solid-js";
import { UsersIcon, ActivityIcon, BarChartIcon, RadioIcon, SitemapIcon, GaugeIcon, MessageSquareIcon, ChevronRightIcon } from "../../../components/Icons";
import { PanelResize } from "./PanelResize";
import { useI18n } from "../../../hooks/useLocale";
import { UnitsTab } from "./UnitsTab";
import { EventsTab } from "./EventsTab";
import { ChatTab } from "./ChatTab";
import { StatsTab } from "./StatsTab";
import { FpsTab } from "./FpsTab";
import { CommsTab } from "./CommsTab";
import { OrbatTab } from "./OrbatTab";
import styles from "./SidePanel.module.css";

/**
 * Panel width while the FPS tab is open. The graph is the point of that tab,
 * so it takes most of the screen, while leaving a strip of map beside it.
 * Set on the root so everything laid out against the panel (map controls, the
 * profile card) moves with it.
 */
const FPS_PANEL_WIDTH = "min(var(--pb-panel-available-width), clamp(var(--pb-panel-default-width), 62vw, 1120px))";

export interface SidePanelProps {
  visible?: Accessor<boolean>;
  onToggle?: () => void;
  activeTab: Accessor<string>;
  onTabChange: (tab: string) => void;
  blacklist?: Accessor<Set<number>>;
  markerCounts?: Accessor<Map<number, number>>;
  isAdmin?: Accessor<boolean>;
  onToggleBlacklist?: (playerEntityId: number) => void;
  /** Moves playback to a frame, outside the focus range too. */
  onSeek?: (frame: number) => void;
}

export function SidePanel(props: SidePanelProps): JSX.Element {
  const { t } = useI18n();
  const visible = () => props.visible?.() ?? true;
  const [width, setWidth] = createSignal<number>();
  const [fpsWidth, setFpsWidth] = createSignal<number>();
  const fps = () => props.activeTab() === "fps";

  const tabs = [
    { id: "units" as const, labelKey: "units", Icon: UsersIcon },
    { id: "events" as const, labelKey: "events", Icon: ActivityIcon },
    { id: "chat" as const, labelKey: "chat_messages", Icon: MessageSquareIcon },
    { id: "orbat" as const, labelKey: "orbat", Icon: SitemapIcon },
    { id: "comms" as const, labelKey: "comms", Icon: RadioIcon },
    { id: "stats" as const, labelKey: "stats", Icon: BarChartIcon },
    { id: "fps" as const, labelKey: "fps", Icon: GaugeIcon },
  ];

  createEffect(() => {
    const root = document.documentElement.style;
    const preferred = fps() ? fpsWidth() : width();
    if (!visible()) root.setProperty("--pb-panel-width", "0px");
    else if (preferred) root.setProperty("--pb-panel-width", `min(var(--pb-panel-available-width), ${preferred}px)`);
    else if (fps()) root.setProperty("--pb-panel-width", FPS_PANEL_WIDTH);
    else root.removeProperty("--pb-panel-width");
  });
  onCleanup(() => document.documentElement.style.removeProperty("--pb-panel-width"));

  return (
    <>
      <Show when={props.onToggle}>
        <button
          type="button"
          class={styles.edgeToggle}
          aria-expanded={visible()}
          aria-label={t("shortcut_toggle_panel")}
          title={`${t("shortcut_toggle_panel")} (E)`}
          onClick={props.onToggle}
        >
          <ChevronRightIcon size={16} />
        </button>
      </Show>
      <Show when={visible()}>
        <div class={styles.panel}>
          <PanelResize
            edge="right"
            label={t("resize_sidebar")}
            minimum={288}
            onResize={(value) => fps() ? setFpsWidth(value) : setWidth(value)}
          />
          <div class={styles.tabs}>
            <For each={tabs}>
              {(tab) => (
                <button
                  class={styles.tab}
                  classList={{ [styles.tabActive]: props.activeTab() === tab.id }}
                  onClick={() => props.onTabChange(tab.id)}
                  title={t(tab.labelKey)}
                >
                  <tab.Icon size={14} />
                  <span class={styles.tabLabel}>{t(tab.labelKey)}</span>
                </button>
              )}
            </For>
          </div>

          <Switch>
            <Match when={props.activeTab() === "units"}>
              <UnitsTab
                blacklist={props.blacklist}
                markerCounts={props.markerCounts}
                isAdmin={props.isAdmin}
                onToggleBlacklist={props.onToggleBlacklist}
              />
            </Match>
            <Match when={props.activeTab() === "events"}>
              <EventsTab />
            </Match>
            <Match when={props.activeTab() === "chat"}>
              <ChatTab onSeek={props.onSeek} />
            </Match>
            <Match when={props.activeTab() === "orbat"}>
              <OrbatTab />
            </Match>
            <Match when={props.activeTab() === "comms"}>
              <CommsTab />
            </Match>
            <Match when={props.activeTab() === "stats"}>
              <StatsTab />
            </Match>
            <Match when={props.activeTab() === "fps"}>
              <FpsTab />
            </Match>
          </Switch>
        </div>
      </Show>
    </>
  );
}
