/** Time display mode for the playback UI. */
export type TimeMode = "elapsed" | "mission" | "system";

/** A known time sample point from the mission manifest. */
export interface TimeSample {
  frameNum: number;
  systemTimeUtc: string;
  date?: string;
  timeMultiplier?: number;
}

/** Configuration passed to the unified `formatTime` dispatcher. */
export interface TimeConfig {
  captureDelayMs: number;
  missionDate?: string;
  missionTimeMultiplier?: number;
  times?: TimeSample[];
}

/**
 * Pad a number to at least two digits with a leading zero.
 */
function pad2(n: number): string {
  return n < 10 ? "0" + n : String(n);
}

/**
 * Format milliseconds as HH:MM:SS.
 * Handles arbitrarily large values (hours can exceed 23).
 */
function msToHHMMSS(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  const seconds = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const minutes = totalMinutes % 60;
  const hours = Math.floor(totalMinutes / 60);
  return hours + ":" + pad2(minutes) + ":" + pad2(seconds);
}

const TZ_SUFFIX_RE = /(?:[zZ]|[+-]\d{2}:?\d{2})$/;

/**
 * Parse an ISO-8601 date/time string as UTC whether or not it has a trailing
 * timezone suffix. Arma 3 emits timezone-less timestamps (e.g.
 * "2035-06-10T05:30:00"), which `new Date()` would otherwise parse in the
 * browser's local timezone while `dateToHHMMSS` reads UTC components.
 */
function parseUtcMs(iso: string): number {
  const trimmed = iso.trim();
  if (!trimmed) return Number.NaN;
  return Date.parse(TZ_SUFFIX_RE.test(trimmed) ? trimmed : trimmed + "Z");
}

/**
 * Format a Date as HH:MM:SS using its UTC components.
 */
function dateToHHMMSS(date: Date): string {
  return (
    date.getUTCHours() +
    ":" +
    pad2(date.getUTCMinutes()) +
    ":" +
    pad2(date.getUTCSeconds())
  );
}

/**
 * Convert a frame number to an elapsed-time string (HH:MM:SS).
 *
 * Pure arithmetic — no Date object needed.
 *
 * @param frame           Current frame number (0-based).
 * @param captureDelayMs  Milliseconds between consecutive frames (e.g. 1000).
 *
 * @example
 *   formatElapsedTime(0, 1000)    // "0:00:00"
 *   formatElapsedTime(60, 1000)   // "0:01:00"
 *   formatElapsedTime(3661, 1000) // "1:01:01"
 */
export function formatElapsedTime(
  frame: number,
  captureDelayMs: number,
): string {
  return msToHHMMSS(frame * captureDelayMs);
}

/**
 * Format the in-game mission time at a given frame (HH:MM:SS).
 *
 * Arma missions can run with a time multiplier (e.g. 4x), meaning each
 * real-world second advances the in-game clock by `multiplier` seconds.
 *
 * @param frame                   Current frame number (0-based).
 * @param missionDate             ISO-8601 date+time string for the mission
 *                                start (e.g. "2035-06-10T05:30:00").
 * @param missionTimeMultiplier   In-game time acceleration factor.
 * @param captureDelayMs          Milliseconds between consecutive frames.
 *
 * @example
 *   formatMissionTime(0, "2035-06-10T05:30:00", 1, 1000)
 *   // "05:30:00"
 */
export function formatMissionTime(
  frame: number,
  missionDate: string,
  missionTimeMultiplier: number,
  captureDelayMs: number,
): string {
  const base = parseUtcMs(missionDate);
  if (Number.isNaN(base)) {
    return "0:00:00";
  }
  const elapsed = frame * captureDelayMs * missionTimeMultiplier;
  return dateToHHMMSS(new Date(base + elapsed));
}

const MINUTE_MS = 60_000;
const MINUTE_CLAMP_MS = 59_000;

interface MissionTimelineSample {
  frameNum: number;
  sampleMs: number;
  clockMs: number;
  mult: number;
}

interface CachedMissionTimeline {
  captureDelayMs: number;
  fallbackMultiplier: number;
  samples: MissionTimelineSample[];
}

const missionTimelineCache = new WeakMap<TimeSample[], CachedMissionTimeline>();

function buildMissionTimeline(
  times: TimeSample[],
  fallbackMultiplier: number,
  captureDelayMs: number,
): MissionTimelineSample[] {
  const cached = missionTimelineCache.get(times);
  if (
    cached &&
    cached.captureDelayMs === captureDelayMs &&
    cached.fallbackMultiplier === fallbackMultiplier
  ) {
    return cached.samples;
  }

  const samples: MissionTimelineSample[] = [];
  for (const t of times) {
    if (!t.date) continue;
    const sampleMs = parseUtcMs(t.date);
    if (Number.isNaN(sampleMs)) continue;

    if (samples.length === 0) {
      samples.push({
        frameNum: t.frameNum,
        sampleMs,
        clockMs: sampleMs,
        mult: t.timeMultiplier ?? fallbackMultiplier,
      });
      continue;
    }

    const prev = samples[samples.length - 1];
    let clockMs =
      prev.clockMs + (t.frameNum - prev.frameNum) * captureDelayMs * prev.mult;

    // Arma 3's `date` truncates seconds, so a sample with `sampleMs` indicates
    // the true clock lies in [sampleMs, sampleMs + 60s). Keep the running
    // estimate whenever it agrees with that minute, and only reconcile it when
    // the recorded minute reveals drift or a skipTime/setDate jump.
    if (clockMs < sampleMs) {
      clockMs = sampleMs;
    } else if (clockMs >= sampleMs + MINUTE_MS) {
      clockMs = sampleMs < prev.sampleMs ? sampleMs : sampleMs + MINUTE_CLAMP_MS;
    }

    samples.push({
      frameNum: t.frameNum,
      sampleMs,
      clockMs,
      mult: t.timeMultiplier ?? prev.mult,
    });
  }

  missionTimelineCache.set(times, {
    captureDelayMs,
    fallbackMultiplier,
    samples,
  });
  return samples;
}

/**
 * Format the in-game mission time using per-frame `times` samples when
 * available so mid-mission `timeMultiplier` changes, `skipTime`/`setDate`
 * jumps, and server FPS drift stay accurate.
 *
 * Arma 3's `date` has minute granularity (`:00` seconds), so each sample
 * constrains the clock to `[sampleMs, sampleMs + 60s)` rather than marking an
 * exact `:00` boundary. The running estimate is kept whenever it agrees with
 * the recorded minute and only corrected when a sample proves drift or a jump.
 */
function formatMissionTimeFromSamples(
  frame: number,
  times: TimeSample[],
  fallbackDate: string,
  fallbackMultiplier: number,
  captureDelayMs: number,
): string {
  const timeline = buildMissionTimeline(times, fallbackMultiplier, captureDelayMs);
  if (timeline.length === 0) {
    return formatMissionTime(frame, fallbackDate, fallbackMultiplier, captureDelayMs);
  }

  let lo = 0;
  let hi = timeline.length - 1;
  let idx = 0;

  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (timeline[mid].frameNum <= frame) {
      idx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  const entry = timeline[idx];
  const frameDelta = frame - entry.frameNum;
  let clockMs = entry.clockMs + frameDelta * captureDelayMs * entry.mult;

  if (frameDelta > 0 && idx + 1 < timeline.length) {
    const next = timeline[idx + 1];
    const spanFrames = next.frameNum - entry.frameNum;
    if (
      next.sampleMs >= entry.sampleMs &&
      entry.clockMs + spanFrames * captureDelayMs * entry.mult >=
        next.sampleMs + MINUTE_MS
    ) {
      clockMs =
        entry.clockMs +
        (frameDelta / spanFrames) * (next.clockMs - entry.clockMs);
    }
  }

  return dateToHHMMSS(new Date(clockMs));
}

/**
 * Format the real-world (system) time at a given frame (HH:MM:SS).
 *
 * The manifest provides one or more `{frameNum, systemTimeUtc}` samples.
 * This function performs a binary search for the sample whose `frameNum`
 * is closest to (and <=) the requested frame, then interpolates:
 *
 *  - If a subsequent sample exists, the ms-per-frame rate is derived from
 *    the two bounding samples: `(nextTime - thisTime) / (nextFrame - thisFrame)`.
 *  - Otherwise the rate from the preceding pair is used, falling back to
 *    1 000 ms/frame (the OCAP default capture delay).
 *
 * @param frame  Current frame number (0-based).
 * @param times  Sorted array of system-time samples from the manifest.
 */
export function formatSystemTime(
  frame: number,
  times: TimeSample[],
): string {
  if (times.length === 0) {
    return "0:00:00";
  }

  // Binary search: find the largest index whose frameNum <= frame.
  let lo = 0;
  let hi = times.length - 1;
  let idx = 0;

  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (times[mid].frameNum <= frame) {
      idx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  const entry = times[idx];
  const baseMs = parseUtcMs(entry.systemTimeUtc);
  const frameDelta = frame - entry.frameNum;

  if (frameDelta === 0) {
    return dateToHHMMSS(new Date(baseMs));
  }

  // Derive the ms-per-frame rate from bounding samples.
  let msPerFrame: number;

  if (idx + 1 < times.length) {
    // Forward rate from next sample.
    const next = times[idx + 1];
    const nextMs = parseUtcMs(next.systemTimeUtc);
    msPerFrame = (nextMs - baseMs) / (next.frameNum - entry.frameNum);
  } else if (idx > 0) {
    // Backward rate from previous sample.
    const prev = times[idx - 1];
    const prevMs = parseUtcMs(prev.systemTimeUtc);
    msPerFrame = (baseMs - prevMs) / (entry.frameNum - prev.frameNum);
  } else {
    // Single entry — assume the OCAP default of 1 000 ms/frame.
    msPerFrame = 1000;
  }

  return dateToHHMMSS(new Date(baseMs + frameDelta * msPerFrame));
}

/**
 * Unified time-formatting dispatcher.
 *
 * Delegates to the mode-specific formatter based on `mode`.
 *
 * @param frame   Current frame number.
 * @param mode    Which clock to display.
 * @param config  Configuration bag with capture delay and optional fields.
 */
export function formatTime(
  frame: number,
  mode: TimeMode,
  config: TimeConfig,
): string {
  switch (mode) {
    case "elapsed":
      return formatElapsedTime(frame, config.captureDelayMs);

    case "mission":
      return formatMissionTimeFromSamples(
        frame,
        config.times ?? [],
        config.missionDate ?? "",
        config.missionTimeMultiplier ?? 1,
        config.captureDelayMs,
      );

    case "system":
      return formatSystemTime(frame, config.times ?? []);

    default: {
      const _exhaustive: never = mode;
      throw new Error(`Unknown time mode: ${_exhaustive}`);
    }
  }
}
