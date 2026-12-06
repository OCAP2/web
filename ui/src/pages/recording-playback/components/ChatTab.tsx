import { createMemo, createSignal, For, Show } from "solid-js";
import type { JSX } from "solid-js";
import { useEngine } from "../../../hooks/useEngine";
import { useI18n } from "../../../hooks/useLocale";
import { ChatEvent } from "../../../playback/events/chatEvent";
import { formatElapsedTime } from "../../../playback/time";
import { ClockIcon, MessageSquareIcon } from "../../../components/Icons";
import styles from "./SidePanel.module.css";

/** Arma's default chat channel colours, keyed by lower-cased channel name. */
const CHANNEL_COLORS: Record<string, string> = {
  global: "#d9d9d9",
  side: "#46c8ff",
  command: "#ffeb5c",
  group: "#b6f25c",
  vehicle: "#ffc533",
  direct: "#ffffff",
  system: "#8f8f8f",
};

const OTHER_CHANNEL_COLOR = "var(--text-secondary)";

/** The colour Arma shows a chat channel in; custom channels get a neutral one. */
export function channelColor(channel: string): string {
  return CHANNEL_COLORS[channel.trim().toLowerCase()] ?? OTHER_CHANNEL_COLOR;
}

export interface ChatTabProps {
  /**
   * Moves playback to a message's frame; without it the engine seeks there.
   * The playback page leaves the focus range for a frame outside it, as a
   * message before the range is: the list shows every one up to the playhead.
   */
  onSeek?: (frame: number) => void;
}

/**
 * Chat messages up to the current frame, newest first, filterable by channel
 * and text. Clicking a message moves playback to it. #login commands never
 * become chat events, so they are not listed.
 */
export function ChatTab(props: ChatTabProps): JSX.Element {
  const engine = useEngine();
  const { t } = useI18n();
  const seek = (frame: number) => (props.onSeek ? props.onSeek(frame) : engine.seekTo(frame));
  const [filterText, setFilterText] = createSignal("");
  const [channel, setChannel] = createSignal<string | null>(null);

  // Every message in the recording: it decides between the empty state and
  // the list, and which channels can be filtered.
  const allMessages = createMemo(() => {
    engine.recordingVersion();
    return engine.eventManager.getAll().filter((e): e is ChatEvent => e instanceof ChatEvent);
  });

  const channels = createMemo(() =>
    [...new Set(allMessages().map((m) => m.channel).filter(Boolean))].sort((a, b) => a.localeCompare(b)),
  );

  const visible = createMemo(() => {
    const text = filterText().trim().toLowerCase();
    const selected = channel();
    return engine
      .activeEvents()
      .filter((e): e is ChatEvent => e instanceof ChatEvent)
      .filter((m) => selected === null || m.channel === selected)
      .filter((m) => !text || `${m.fromName} ${m.message}`.toLowerCase().includes(text))
      .reverse();
  });

  const chipStyle = (value: string | null): JSX.CSSProperties => {
    const active = channel() === value;
    const color = value === null ? "var(--text-primary)" : channelColor(value);
    return {
      background: active ? "rgba(255, 255, 255, 0.08)" : "transparent",
      color: active ? color : "var(--text-dimmer)",
    };
  };

  return (
    <Show
      when={allMessages().length > 0}
      fallback={
        <div class={styles.tabContent}>
          <div class={styles.placeholder}>{t("chat_unavailable")}</div>
        </div>
      }
    >
      <div class={styles.filterBar}>
        <input
          class={styles.filterInput}
          type="text"
          data-testid="chat-search"
          placeholder={t("search_chat")}
          value={filterText()}
          onInput={(e) => setFilterText(e.currentTarget.value)}
        />
      </div>

      <Show when={channels().length > 1}>
        <div class={styles.sideTabs} data-testid="chat-channels">
          <button
            class={styles.sideTab}
            classList={{ [styles.sideTabActive]: channel() === null }}
            style={chipStyle(null)}
            onClick={() => setChannel(null)}
          >
            {t("all")}
          </button>
          <For each={channels()}>
            {(name) => (
              <button
                class={styles.sideTab}
                classList={{ [styles.sideTabActive]: channel() === name }}
                style={chipStyle(name)}
                data-testid={`chat-channel-${name}`}
                onClick={() => setChannel(channel() === name ? null : name)}
              >
                <span class={styles.sideDot} style={{ background: channelColor(name) }} />
                {name}
              </button>
            )}
          </For>
        </div>
      </Show>

      <div class={styles.tabContent}>
        <Show when={visible().length > 0} fallback={<div class={styles.placeholder}>{t("no_chat_messages")}</div>}>
          <For each={visible()}>
            {(message) => {
              const color = channelColor(message.channel);
              return (
                <button
                  data-testid={`chat-row-${message.id}`}
                  class={`${styles.eventRow} ${styles.eventBorder}`}
                  style={{ "border-left-color": color }}
                  onClick={() => seek(message.frameNum)}
                >
                  <span class={styles.eventIcon} style={{ color }}>
                    <MessageSquareIcon size={16} />
                  </span>
                  <span class={styles.eventContent}>
                    <span class={styles.eventMessage}>
                      <span style={{ color }}>{message.fromName || t("chat_system")}</span>:{" "}
                      <span style={{ color: "var(--text-secondary)" }}>{message.message}</span>
                    </span>
                    <span class={styles.eventMeta}>
                      <span class={styles.eventTime}>
                        <ClockIcon size={14} />
                        {formatElapsedTime(message.frameNum, engine.captureDelayMs())}
                      </span>
                      <Show when={message.channel}>
                        <span class={styles.eventWeapon}>{message.channel}</span>
                      </Show>
                    </span>
                  </span>
                </button>
              );
            }}
          </For>
        </Show>
      </div>
    </Show>
  );
}
