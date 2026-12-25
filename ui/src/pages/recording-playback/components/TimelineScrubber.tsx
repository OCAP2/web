import { createSignal, createMemo, For, Show } from "solid-js";
import type { JSX, Accessor } from "solid-js";
import { useEngine } from "../../../hooks/useEngine";
import type { GameEvent } from "../../../playback/events/gameEvent";
import { HitKilledEvent } from "../../../playback/events/hitKilledEvent";
import { ExplosionEvent, RadioTransmissionEvent } from "../../../playback/events/supportEvents";
import { bookmarks } from "../bookmarks";
import { transmissionsVisible } from "../viewOptions";
import { ConnectEvent } from "../../../playback/events/connectEvent";
import { EndMissionEvent } from "../../../playback/events/endMissionEvent";
import { GeneralMissionEvent } from "../../../playback/events/generalEvent";
import { ChatEvent } from "../../../playback/events/chatEvent";
import { CapturedEvent } from "../../../playback/events/capturedEvent";
import { TerminalHackEvent } from "../../../playback/events/terminalHackEvent";
import { formatElapsedTime } from "../../../playback/time";
import type { FocusRange } from "./FocusToolbar";
import styles from "./BottomBar.module.css";

const BUCKET_COUNT = 120;
const HEATMAP_HEIGHT = 28;

interface HeatmapBucket {
  frameStart: number;
  frameEnd: number;
  kills: number;
  hits: number;
  /** Detonations: the loudest thing on the map that is not a hit. */
  explosions: number;
  /** Radio key-downs, so a busy net reads as activity in its own right. */
  comms: number;
  other: number;
}

function eventLabel(ev: GameEvent): string {
  if (ev instanceof HitKilledEvent) {
    const name = ev.victimName ?? "Unknown";
    return ev.type === "killed" ? `\u2620 ${name}` : `\u26A1 ${name}`;
  }
  if (ev instanceof ConnectEvent) return `${ev.type === "connected" ? "+" : "-"} ${ev.unitName}`;
  if (ev instanceof EndMissionEvent) return ev.message;
  if (ev instanceof GeneralMissionEvent) return ev.message;
  if (ev instanceof CapturedEvent) return `\u2691 ${ev.unitName}`;
  if (ev instanceof TerminalHackEvent) return `\u2328 ${ev.unitName}`;
  return "";
}

export interface TimelineScrubberProps {
  focusRange: Accessor<FocusRange | null>;
  editingFocus: Accessor<boolean>;
  focusDraft: Accessor<FocusRange | null>;
  onDraftChange: (draft: FocusRange) => void;
  /** When true, scrubber zooms into the focus range (0–100% = inFrame–outFrame). */
  constrainToFocus: Accessor<boolean>;
}

export function TimelineScrubber(props: TimelineScrubberProps): JSX.Element {
  const engine = useEngine();

  const [dragging, setDragging] = createSignal(false);
  const [hoverFrame, setHoverFrame] = createSignal<number | null>(null);
  const [draggingHandle, setDraggingHandle] = createSignal<"in" | "out" | null>(null);
  let trackRef!: HTMLDivElement;
  let wasPlaying = false;

  // Effective frame range: constrained = focus range, otherwise = full recording
  const rangeStart = () => {
    if (props.constrainToFocus()) {
      const f = props.focusRange();
      return f ? f.inFrame : 0;
    }
    return 0;
  };
  const rangeEnd = () => {
    if (props.constrainToFocus()) {
      const f = props.focusRange();
      return f ? f.outFrame : engine.endFrame();
    }
    return engine.endFrame();
  };
  const rangeSpan = () => rangeEnd() - rangeStart() || 1;

  /** Map a frame to 0–100% within the effective range. */
  const frameToPct = (frame: number) =>
    ((frame - rangeStart()) / rangeSpan()) * 100;

  /** Map a 0–1 fraction from a pointer event to a frame in the effective range. */
  const pctToFrame = (pct: number) =>
    Math.round(rangeStart() + pct * rangeSpan());

  const activeFocus = () => props.editingFocus() ? props.focusDraft() : props.focusRange();
  const focusInPct = (f: FocusRange) => frameToPct(f.inFrame);
  const focusOutPct = (f: FocusRange) => frameToPct(f.outFrame);

  const killEvents = createMemo(() => {
    engine.endFrame(); // reactive dependency
    return engine.eventManager
      .getAll()
      .filter(
        (e) => e instanceof HitKilledEvent && e.type === "killed",
      );
  });

  const heatmapData = createMemo(() => {
    const start = rangeStart();
    const end = rangeEnd();
    const span = end - start;
    if (span === 0) return { buckets: [] as HeatmapBucket[], maxVal: 1 };

    const buckets = Array.from({ length: BUCKET_COUNT }, (_, i) => ({
      frameStart: start + (i / BUCKET_COUNT) * span,
      frameEnd: start + ((i + 1) / BUCKET_COUNT) * span,
      kills: 0,
      hits: 0,
      explosions: 0,
      comms: 0,
      other: 0,
    }));

    const showComms = transmissionsVisible();
    for (const ev of engine.eventManager.getAll()) {
      if (ev.frameNum < start || ev.frameNum > end) continue;
      const idx = Math.min(Math.floor(((ev.frameNum - start) / span) * BUCKET_COUNT), BUCKET_COUNT - 1);
      if (ev instanceof HitKilledEvent) {
        if (ev.type === "killed") buckets[idx].kills++;
        else buckets[idx].hits++;
      } else if (ev instanceof ExplosionEvent) {
        buckets[idx].explosions++;
      } else if (ev instanceof RadioTransmissionEvent) {
        // Only the key-down: counting the release too would double every
        // transmission and make a chatty net look twice as busy as it was.
        // Hidden transmissions are dropped, not folded into "other".
        if (ev.isStart && showComms) buckets[idx].comms++;
      } else if (ev instanceof ChatEvent) {
        // Chat says nothing about the fight, and scripted vehicle messages
        // would make every engine start look like activity.
        continue;
      } else {
        buckets[idx].other++;
      }
    }

    const maxVal = Math.max(
      1,
      ...buckets.map((b) => b.kills + b.hits + b.explosions + b.comms + b.other),
    );
    return { buckets, maxVal };
  });

  /** Events in the heatmap bucket under the cursor (deduplicated, capped per type). */
  const hoverEvents = createMemo(() => {
    const frame = hoverFrame();
    if (frame === null) return [];
    const start = rangeStart();
    const span = rangeSpan();
    const idx = Math.min(
      Math.floor(((frame - start) / span) * BUCKET_COUNT),
      BUCKET_COUNT - 1,
    );
    const { buckets } = heatmapData();
    if (idx < 0 || idx >= buckets.length) return [];
    const bucket = buckets[idx];
    const nearby = engine.eventManager
      .getAll()
      .filter((e) => e.frameNum >= bucket.frameStart && e.frameNum < bucket.frameEnd)
      .filter((e) => transmissionsVisible() || !(e instanceof RadioTransmissionEvent))
      .filter((e) => !(e instanceof ChatEvent));

    // Deduplicate HitKilledEvents, then sort by priority: other > killed > hit
    const seen = new Set<string>();
    const deduped: typeof nearby = [];
    for (const ev of nearby) {
      if (ev instanceof HitKilledEvent) {
        const dedupKey = `${ev.type}:${ev.victimId}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
      }
      deduped.push(ev);
    }

    const priority = (ev: GameEvent) =>
      ev instanceof HitKilledEvent ? (ev.type === "killed" ? 1 : 2) : 0;
    deduped.sort((a, b) => priority(a) - priority(b));

    // Cap at 3 per event type, 8 total
    const MAX_PER_TYPE = 3;
    const MAX_TOTAL = 8;
    const typeCounts = new Map<string, number>();
    const result: typeof deduped = [];
    for (const ev of deduped) {
      if (result.length >= MAX_TOTAL) break;
      const count = typeCounts.get(ev.type) ?? 0;
      if (count >= MAX_PER_TYPE) continue;
      typeCounts.set(ev.type, count + 1);
      result.push(ev);
    }

    return result;
  });

  const progress = createMemo(() => {
    rangeSpan();
    return Math.max(0, Math.min(100, frameToPct(engine.currentFrame())));
  });

  const frameFromEvent = (e: PointerEvent): number => {
    const rect = trackRef.getBoundingClientRect();
    const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    return pctToFrame(pct);
  };

  const onPointerDown: JSX.EventHandler<HTMLDivElement, PointerEvent> = (e) => {
    if (!dragging()) {
      wasPlaying = engine.isPlaying();
      if (wasPlaying) engine.pause();
    }
    setDragging(true);
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const frame = frameFromEvent(e);
    engine.seekTo(frame);
  };

  const onPointerMove: JSX.EventHandler<HTMLDivElement, PointerEvent> = (e) => {
    const frame = frameFromEvent(e);
    setHoverFrame(frame);

    if (draggingHandle() && props.focusDraft()) {
      const d = props.focusDraft()!;
      if (draggingHandle() === "in") {
        props.onDraftChange({ ...d, inFrame: Math.max(0, Math.min(frame, d.outFrame - 1)) });
      } else {
        props.onDraftChange({ ...d, outFrame: Math.min(engine.endFrame(), Math.max(frame, d.inFrame + 1)) });
      }
      return;
    }

    if (dragging()) {
      engine.seekTo(frame);
    }
  };

  const onPointerUp: JSX.EventHandler<HTMLDivElement, PointerEvent> = () => {
    if (draggingHandle()) {
      setDraggingHandle(null);
      return;
    }
    setDragging(false);
    if (wasPlaying) {
      wasPlaying = false;
      engine.play();
    }
  };

  const onPointerLeave: JSX.EventHandler<HTMLDivElement, PointerEvent> = () => {
    setHoverFrame(null);
  };

  const constrained = () => props.constrainToFocus();
  // At >=10x speed the playhead already updates 10-60 times/sec; CSS transitions
  // on width/left would otherwise force full-rate layout interpolation every rAF.
  const smoothPlayhead = () => !dragging() && engine.playbackSpeed() < 10;

  return (
    <div class={styles.scrubberWrap}>
      <div
        ref={(el) => { trackRef = el; }}
        data-testid="scrubber-track"
        class={styles.scrubberTrack}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onPointerLeave={onPointerLeave}
      >
        {/* Activity heatmap bars */}
        <div class={styles.heatmapContainer}>
          <For each={heatmapData().buckets}>
            {(bucket) => {
              const total =
                bucket.kills + bucket.hits + bucket.explosions + bucket.comms + bucket.other;
              if (total === 0) return <div class={styles.heatmapBucketEmpty} />;
              const h = Math.max(2, (total / heatmapData().maxVal) * HEATMAP_HEIGHT);
              const killH = (bucket.kills / total) * h;
              const hitH = (bucket.hits / total) * h;
              const explosionH = (bucket.explosions / total) * h;
              const commsH = (bucket.comms / total) * h;
              const otherH = h - killH - hitH - explosionH - commsH;
              const isPast = createMemo(() => bucket.frameEnd <= engine.currentFrame());
              const isOutsideFocus = createMemo(() => {
                if (constrained()) return false; // everything visible IS the focus
                const focus = activeFocus();
                if (!focus) return false;
                const bucketMid = (bucket.frameStart + bucket.frameEnd) / 2;
                return bucketMid < focus.inFrame || bucketMid > focus.outFrame;
              });
              return (
                <div
                  class={styles.heatmapBucket}
                  classList={{ [styles.heatmapBucketPast]: isPast(), [styles.heatmapBucketDimmed]: isOutsideFocus() }}
                  style={{ height: `${h}px` }}
                  data-testid="heatmap-bucket"
                >
                  <Show when={bucket.other > 0}>
                    <div class={styles.heatmapOther} style={{ height: `${otherH}px` }} />
                  </Show>
                  <Show when={bucket.comms > 0}>
                    <div class={styles.heatmapComms} style={{ height: `${commsH}px` }} />
                  </Show>
                  <Show when={bucket.explosions > 0}>
                    <div class={styles.heatmapExplosion} style={{ height: `${explosionH}px` }} />
                  </Show>
                  <Show when={bucket.hits > 0}>
                    <div class={styles.heatmapHit} style={{ height: `${hitH}px` }} />
                  </Show>
                  <Show when={bucket.kills > 0}>
                    <div class={styles.heatmapKill} style={{ height: `${killH}px` }} />
                  </Show>
                </div>
              );
            }}
          </For>
        </div>

        {/* Thin scrub track at bottom */}
        <div class={styles.trackBar}>
          <div
            data-testid="scrubber-progress"
            class={styles.scrubberProgress}
            classList={{ [styles.scrubberProgressSmooth]: smoothPlayhead() }}
            style={{ width: `${progress()}%` }}
          />
        </div>

        {/* Kill tick marks */}
        <For each={killEvents()}>
          {(ev) => {
            const pct = () => frameToPct(ev.frameNum);
            // Hide markers outside the visible range
            if (constrained()) {
              const f = props.focusRange();
              if (f && (ev.frameNum < f.inFrame || ev.frameNum > f.outFrame)) return null;
            }
            return (
              <div
                data-testid="event-marker"
                class={styles.eventMarker}
                style={{ left: `${pct()}%` }}
              />
            );
          }}
        </For>

        {/* Bookmark ticks — the viewer's own marks, above the kill ticks */}
        <For each={bookmarks()}>
          {(bookmark) => {
            if (constrained()) {
              const f = props.focusRange();
              if (f && (bookmark.frame < f.inFrame || bookmark.frame > f.outFrame)) return null;
            }
            return (
              <div
                data-testid="bookmark-marker"
                class={styles.bookmarkMarker}
                style={{ left: `${frameToPct(bookmark.frame)}%` }}
                title={bookmark.label}
                onClick={(e) => {
                  // The track behind this seeks on click; without stopping here
                  // a bookmark click would both jump and re-scrub to the cursor.
                  e.stopPropagation();
                  engine.seekTo(bookmark.frame);
                }}
              />
            );
          }}
        </For>

        {/* Playhead: full-height vertical line + bottom knob */}
        <div
          class={styles.playheadLine}
          classList={{ [styles.playheadSmooth]: smoothPlayhead() }}
          style={{ left: `${progress()}%` }}
        >
          <div class={styles.playheadKnob} />
        </div>

        {/* Hover line + tooltip */}
        <Show when={hoverFrame() !== null}>
          <div
            class={styles.hoverLine}
            style={{ left: `${frameToPct(hoverFrame()!)}%` }}
          />
          <div
            class={styles.hoverTooltip}
            style={{ left: `${frameToPct(hoverFrame()!)}%` }}
          >
            <div class={styles.hoverTooltipTime}>
              {formatElapsedTime(hoverFrame()!, engine.captureDelayMs())}
            </div>
            <Show when={hoverEvents().length > 0}>
              <div class={styles.hoverTooltipEvents}>
                <For each={hoverEvents()}>
                  {(ev) => (
                    <div
                      data-testid="hover-tooltip-event"
                      class={styles.hoverTooltipEvent}
                      classList={{
                        [styles.hoverEventKill]: ev instanceof HitKilledEvent && ev.type === "killed",
                        [styles.hoverEventHit]: ev instanceof HitKilledEvent && ev.type === "hit",
                      }}
                    >
                      {eventLabel(ev)}
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </div>
        </Show>

        {/* Focus dim overlays (only in unconstrained mode) */}
        <Show when={!constrained() && activeFocus()}>
          {(focus) => (<>
            <Show when={focusInPct(focus()) > 0}>
              <div
                class={styles.focusDimOverlay}
                style={{ left: "0", width: `${focusInPct(focus())}%` }}
              />
            </Show>
            <Show when={focusOutPct(focus()) < 100}>
              <div
                class={styles.focusDimOverlay}
                style={{ right: "0", width: `${100 - focusOutPct(focus())}%` }}
              />
            </Show>

            {/* Gold accent line or dashed border in edit mode */}
            <Show when={props.editingFocus()} fallback={
              <div
                class={styles.focusAccentLine}
                style={{ left: `${focusInPct(focus())}%`, width: `${focusOutPct(focus()) - focusInPct(focus())}%` }}
              />
            }>
              <div
                class={styles.focusBorderEditing}
                style={{ left: `${focusInPct(focus())}%`, width: `${focusOutPct(focus()) - focusInPct(focus())}%` }}
              />
            </Show>

            {/* Focus tick marks (view mode) */}
            <Show when={!props.editingFocus()}>
              <div class={styles.focusTick} style={{ left: `${focusInPct(focus())}%` }} />
              <div class={styles.focusTick} style={{ left: `${focusOutPct(focus())}%` }} />
            </Show>
          </>)}
        </Show>

        {/* Focus handles (edit mode) */}
        <Show when={props.editingFocus() && props.focusDraft()}>
          {(draft) => (<>
            <div
              class={`${styles.focusHandle} ${styles.focusHandleIn}`}
              style={{ left: `${focusInPct(draft())}%` }}
              onPointerDown={(e) => {
                e.stopPropagation();
                setDraggingHandle("in");
                (e.currentTarget.parentElement as HTMLElement)?.setPointerCapture(e.pointerId);
              }}
            >
              <div class={styles.focusHandleGrip} />
            </div>
            <div
              class={`${styles.focusHandle} ${styles.focusHandleOut}`}
              style={{ left: `${focusOutPct(draft())}%` }}
              onPointerDown={(e) => {
                e.stopPropagation();
                setDraggingHandle("out");
                (e.currentTarget.parentElement as HTMLElement)?.setPointerCapture(e.pointerId);
              }}
            >
              <div class={styles.focusHandleGrip} />
            </div>
            <div class={styles.focusHandleLabel} style={{ left: `${focusInPct(draft())}%` }}>
              {formatElapsedTime(draft().inFrame, engine.captureDelayMs())}
            </div>
            <div class={styles.focusHandleLabel} style={{ left: `${focusOutPct(draft())}%` }}>
              {formatElapsedTime(draft().outFrame, engine.captureDelayMs())}
            </div>
          </>)}
        </Show>
      </div>
    </div>
  );
}
