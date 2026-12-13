import { describe, it, expect, vi } from "vitest";
import {
  formatElapsedTime,
  formatMissionTime,
  formatSystemTime,
  formatTime,
  type TimeMode,
} from "../time";

// ---------------------------------------------------------------------------
// formatElapsedTime
// ---------------------------------------------------------------------------
describe("formatElapsedTime", () => {
  it("frame 0 → 0:00:00", () => {
    expect(formatElapsedTime(0, 1000)).toBe("0:00:00");
  });

  it("frame 60 with 1000ms delay → 0:01:00", () => {
    expect(formatElapsedTime(60, 1000)).toBe("0:01:00");
  });

  it("frame 3661 with 1000ms delay → 1:01:01", () => {
    expect(formatElapsedTime(3661, 1000)).toBe("1:01:01");
  });

  it("respects non-default capture delay", () => {
    // 500ms delay: frame 120 = 60 000ms = 1 minute
    expect(formatElapsedTime(120, 500)).toBe("0:01:00");
  });

  it("handles large frame counts (> 24 hours)", () => {
    // 100 000 frames at 1000ms = 100 000s = 27:46:40
    expect(formatElapsedTime(100_000, 1000)).toBe("27:46:40");
  });

  it("handles zero capture delay", () => {
    expect(formatElapsedTime(9999, 0)).toBe("0:00:00");
  });
});

// ---------------------------------------------------------------------------
// formatMissionTime
// ---------------------------------------------------------------------------
describe("formatMissionTime", () => {
  const baseDate = "2035-06-10T05:30:00Z";

  it("frame 0 returns the mission start time", () => {
    expect(formatMissionTime(0, baseDate, 1, 1000)).toBe("5:30:00");
  });

  it("advances by real time with multiplier 1", () => {
    // 3600 frames × 1000ms × 1 = 1 hour → 6:30:00
    expect(formatMissionTime(3600, baseDate, 1, 1000)).toBe("6:30:00");
  });

  it("applies time multiplier correctly", () => {
    // 3600 frames × 1000ms × 4 = 4 hours → 9:30:00
    expect(formatMissionTime(3600, baseDate, 4, 1000)).toBe("9:30:00");
  });

  it("wraps past midnight", () => {
    // Start at 23:00, advance 2 hours → 1:00:00 next day
    const lateDate = "2035-06-10T23:00:00Z";
    expect(formatMissionTime(7200, lateDate, 1, 1000)).toBe("1:00:00");
  });

  it("handles fractional multipliers", () => {
    // 7200 frames × 1000ms × 0.5 = 3600s = 1 hour → 6:30:00
    expect(formatMissionTime(7200, baseDate, 0.5, 1000)).toBe("6:30:00");
  });

  it("parses timezone-less mission dates as UTC instead of browser local time", () => {
    const parseSpy = vi.spyOn(Date, "parse");
    try {
      expect(formatMissionTime(0, "2035-06-10T05:01:00", 1, 1000)).toBe("5:01:00");
      expect(parseSpy).toHaveBeenCalledWith("2035-06-10T05:01:00Z");
      expect(formatMissionTime(600, "2035-06-10T05:01:00", 0.1, 1000)).toBe("5:02:00");
    } finally {
      parseSpy.mockRestore();
    }
  });

  it("returns 0:00:00 for empty or invalid mission dates", () => {
    expect(formatMissionTime(0, "", 1, 1000)).toBe("0:00:00");
    expect(formatMissionTime(0, "   ", 1, 1000)).toBe("0:00:00");
    expect(formatMissionTime(0, "not-a-date", 1, 1000)).toBe("0:00:00");
  });
});

// ---------------------------------------------------------------------------
// formatSystemTime
// ---------------------------------------------------------------------------
describe("formatSystemTime", () => {
  it("returns 0:00:00 for empty times array", () => {
    expect(formatSystemTime(0, [])).toBe("0:00:00");
  });

  it("single entry, frame 0 returns that entry's time", () => {
    const times = [{ frameNum: 0, systemTimeUtc: "2024-01-15T14:30:00" }];
    expect(formatSystemTime(0, times)).toBe("14:30:00");
  });

  it("single entry, extrapolates at 1000ms/frame", () => {
    const times = [{ frameNum: 0, systemTimeUtc: "2024-01-15T14:30:00" }];
    // frame 60 → +60 000ms = +60s → 14:31:00
    expect(formatSystemTime(60, times)).toBe("14:31:00");
  });

  it("interpolates between two time points", () => {
    const times = [
      { frameNum: 0, systemTimeUtc: "2024-01-15T14:00:00" },
      { frameNum: 100, systemTimeUtc: "2024-01-15T14:01:40" }, // +100s
    ];
    // Rate = 100 000ms / 100 frames = 1000ms/frame
    // frame 50 → 14:00:00 + 50 000ms = 14:00:50
    expect(formatSystemTime(50, times)).toBe("14:00:50");
  });

  it("extrapolates past the last entry using last known rate", () => {
    const times = [
      { frameNum: 0, systemTimeUtc: "2024-01-15T14:00:00" },
      { frameNum: 100, systemTimeUtc: "2024-01-15T14:01:40" }, // +100s
    ];
    // Rate = 1000ms/frame. frame 160 → 14:01:40 + 60 000ms = 14:02:40
    expect(formatSystemTime(160, times)).toBe("14:02:40");
  });

  it("binary-searches correctly with many entries", () => {
    const times = [
      { frameNum: 0, systemTimeUtc: "2024-01-15T10:00:00" },
      { frameNum: 1000, systemTimeUtc: "2024-01-15T10:16:40" }, // +1000s
      { frameNum: 2000, systemTimeUtc: "2024-01-15T10:33:20" }, // +1000s
      { frameNum: 3000, systemTimeUtc: "2024-01-15T10:50:00" }, // +1000s
    ];
    // frame 2500 → between entries [2] and [3]
    // Rate = (10:50:00 - 10:33:20) / 1000 = 1000ms/frame
    // 10:33:20 + 500*1000ms = 10:33:20 + 500s = 10:41:40
    expect(formatSystemTime(2500, times)).toBe("10:41:40");
  });

  it("uses first entry when frame is before first sample", () => {
    // Edge case: times don't start at frame 0
    const times = [
      { frameNum: 100, systemTimeUtc: "2024-01-15T14:00:00" },
      { frameNum: 200, systemTimeUtc: "2024-01-15T14:01:40" },
    ];
    // frame 50 < 100 → binary search yields idx 0 (first entry still)
    // Actually, since 50 < 100, the binary search lo=0, hi=1:
    //   mid=0 → times[0].frameNum=100 > 50 → hi = -1
    // So idx stays 0 (initial value). But entry.frameNum=100 > frame=50,
    // so frameDelta = -50. Forward rate = 1000ms/frame.
    // 14:00:00 - 50*1000ms = 14:00:00 - 50s = 13:59:10
    expect(formatSystemTime(50, times)).toBe("13:59:10");
  });

  it("handles non-uniform rates between segments", () => {
    const times = [
      { frameNum: 0, systemTimeUtc: "2024-01-15T12:00:00" },
      { frameNum: 100, systemTimeUtc: "2024-01-15T12:01:40" }, // 1000ms/frame
      { frameNum: 200, systemTimeUtc: "2024-01-15T12:05:00" }, // 2000ms/frame
    ];
    // frame 150 → between entries [1] and [2]
    // Rate = (12:05:00 - 12:01:40) / 100 = 200 000ms / 100 = 2000ms/frame
    // 12:01:40 + 50*2000ms = 12:01:40 + 100s = 12:03:20
    expect(formatSystemTime(150, times)).toBe("12:03:20");
  });

  it("handles systemTimeUtc strings that already end with Z", () => {
    const parseSpy = vi.spyOn(Date, "parse");
    try {
      const times = [
        { frameNum: 0, systemTimeUtc: "2024-01-15T12:00:00Z" },
        { frameNum: 100, systemTimeUtc: "2024-01-15T12:01:40Z" },
      ];
      expect(formatSystemTime(0, times)).toBe("12:00:00");
      expect(parseSpy).toHaveBeenCalledWith("2024-01-15T12:00:00Z");
      expect(formatSystemTime(50, times)).toBe("12:00:50");
    } finally {
      parseSpy.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// formatTime (dispatcher)
// ---------------------------------------------------------------------------
describe("formatTime", () => {
  const config = {
    captureDelayMs: 1000,
    missionDate: "2035-06-10T05:30:00Z",
    missionTimeMultiplier: 2,
    times: [{ frameNum: 0, systemTimeUtc: "2024-01-15T14:30:00" }],
  };

  it("dispatches 'elapsed' mode", () => {
    expect(formatTime(3661, "elapsed", config)).toBe(
      formatElapsedTime(3661, 1000),
    );
  });

  it("dispatches 'mission' mode", () => {
    expect(formatTime(3600, "mission", config)).toBe(
      formatMissionTime(3600, "2035-06-10T05:30:00Z", 2, 1000),
    );
  });

  it("dispatches 'system' mode", () => {
    expect(formatTime(60, "system", config)).toBe(
      formatSystemTime(60, config.times),
    );
  });

  it("defaults missionDate to empty string when not provided", () => {
    const minimal = { captureDelayMs: 1000 };
    // Should not throw
    expect(() => formatTime(0, "mission", minimal)).not.toThrow();
  });

  it("defaults missionTimeMultiplier to 1 when not provided", () => {
    const partial = { captureDelayMs: 1000, missionDate: "2035-06-10T05:30:00Z" };
    expect(formatTime(3600, "mission", partial)).toBe("6:30:00");
  });

  it("defaults times to empty array when not provided", () => {
    const partial = { captureDelayMs: 1000 };
    expect(formatTime(0, "system", partial)).toBe("0:00:00");
  });

  it("tracks per-sample mission dates and mid-mission timeMultiplier changes", () => {
    const sampleConfig = {
      captureDelayMs: 1000,
      missionDate: "2035-06-10T08:02:00",
      missionTimeMultiplier: 0.1,
      times: [
        { frameNum: 0, systemTimeUtc: "2025-01-01T16:00:00", date: "2035-06-10T08:02:00", timeMultiplier: 0.1 },
        { frameNum: 300, systemTimeUtc: "2025-01-01T16:05:00", date: "2035-06-10T08:02:00", timeMultiplier: 0.1 },
        { frameNum: 600, systemTimeUtc: "2025-01-01T16:10:00", date: "2035-06-10T08:03:00", timeMultiplier: 0.1 },
        { frameNum: 4000, systemTimeUtc: "2025-01-01T17:06:40", date: "2035-06-10T08:09:00", timeMultiplier: 1 },
        { frameNum: 4030, systemTimeUtc: "2025-01-01T17:07:10", date: "2035-06-10T08:09:00", timeMultiplier: 1 },
        { frameNum: 4060, systemTimeUtc: "2025-01-01T17:07:40", date: "2035-06-10T08:10:00", timeMultiplier: 1 },
        { frameNum: 7060, systemTimeUtc: "2025-01-01T17:57:40", date: "2035-06-10T09:00:00", timeMultiplier: 1 },
      ],
    };

    // Anchors to frame 0 across repeated 08:02:00 samples (no backward jump at frame 300)
    expect(formatTime(100, "mission", sampleConfig)).toBe("8:02:10");
    expect(formatTime(300, "mission", sampleConfig)).toBe("8:02:30");
    // Advances into 08:03:00 at frame 600
    expect(formatTime(600, "mission", sampleConfig)).toBe("8:03:00");
    // Mid-mission multiplier switched to 1x at frame 4000 (08:09:00)
    expect(formatTime(4030, "mission", sampleConfig)).toBe("8:09:30");
    // Reaches 09:00:00 and extrapolates past the last sample
    expect(formatTime(7060, "mission", sampleConfig)).toBe("9:00:00");
    expect(formatTime(7090, "mission", sampleConfig)).toBe("9:00:30");
  });

  it("keeps running estimate for sparse start/stop samples whose minute matches", () => {
    // Constant 1x recording with only start, early, and stop samples.
    // Arma truncates seconds on the stop sample (05:02:59 -> 05:02:00), so the
    // clock must keep advancing through 05:02 instead of freezing at 05:01:59.
    const sparse = {
      captureDelayMs: 1000,
      missionDate: "2035-06-10T05:01:00",
      missionTimeMultiplier: 1,
      times: [
        { frameNum: 0, systemTimeUtc: "2025-01-01T16:00:00", date: "2035-06-10T05:01:00", timeMultiplier: 1 },
        { frameNum: 9, systemTimeUtc: "2025-01-01T16:00:09", date: "2035-06-10T05:01:00", timeMultiplier: 1 },
        { frameNum: 119, systemTimeUtc: "2025-01-01T16:01:59", date: "2035-06-10T05:02:00", timeMultiplier: 1 },
      ],
    };

    expect(formatTime(0, "mission", sparse)).toBe("5:01:00");
    expect(formatTime(9, "mission", sparse)).toBe("5:01:09");
    expect(formatTime(59, "mission", sparse)).toBe("5:01:59");
    expect(formatTime(60, "mission", sparse)).toBe("5:02:00");
    expect(formatTime(90, "mission", sparse)).toBe("5:02:30");
    expect(formatTime(118, "mission", sparse)).toBe("5:02:58");
    expect(formatTime(119, "mission", sparse)).toBe("5:02:59");
  });

  it("reconciles mission time smoothly across sparse slowdowns without freezing", () => {
    // Default addon behavior (periodic tracking off): samples only at start,
    // frame 10, and stop. Slowdown from 1x to 0.1x at frame 60 means the stop
    // sample at frame 1200 reports 05:03:00 (05:03:54 truncated). The clock
    // must advance across the gap rather than parking at 5:03:59 from frame 179.
    const sparseSlowdown = {
      captureDelayMs: 1000,
      missionDate: "2035-06-10T05:01:00",
      missionTimeMultiplier: 1,
      times: [
        { frameNum: 0, systemTimeUtc: "2025-01-01T16:00:00", date: "2035-06-10T05:01:00", timeMultiplier: 1 },
        { frameNum: 10, systemTimeUtc: "2025-01-01T16:00:10", date: "2035-06-10T05:01:00", timeMultiplier: 1 },
        { frameNum: 1200, systemTimeUtc: "2025-01-01T16:20:00", date: "2035-06-10T05:03:00", timeMultiplier: 0.1 },
      ],
    };

    expect(formatTime(10, "mission", sparseSlowdown)).toBe("5:01:10");
    expect(formatTime(180, "mission", sparseSlowdown)).toBe("5:01:34");
    expect(formatTime(605, "mission", sparseSlowdown)).toBe("5:02:34");
    expect(formatTime(1000, "mission", sparseSlowdown)).toBe("5:03:30");
    expect(formatTime(1199, "mission", sparseSlowdown)).toBe("5:03:58");
    expect(formatTime(1200, "mission", sparseSlowdown)).toBe("5:03:59");
  });

  it("reconciles mission time when samples prove server lag or drift", () => {
    // Frame 70 still reports 05:01:00 (proving the game has not reached 05:02
    // yet), and an invalid date entry in between is skipped.
    const lagged = {
      captureDelayMs: 1000,
      times: [
        { frameNum: 0, systemTimeUtc: "2025-01-01T16:00:00", date: "2035-06-10T05:01:00", timeMultiplier: 1 },
        { frameNum: 35, systemTimeUtc: "2025-01-01T16:00:35", date: "not-a-date", timeMultiplier: 1 },
        { frameNum: 70, systemTimeUtc: "2025-01-01T16:01:10", date: "2035-06-10T05:01:00", timeMultiplier: 1 },
        { frameNum: 75, systemTimeUtc: "2025-01-01T16:01:15", date: "2035-06-10T05:02:00", timeMultiplier: 1 },
      ],
    };

    expect(formatTime(59, "mission", lagged)).toBe("5:01:49");
    expect(formatTime(65, "mission", lagged)).toBe("5:01:54");
    expect(formatTime(70, "mission", lagged)).toBe("5:01:59");
    expect(formatTime(74, "mission", lagged)).toBe("5:02:03");
    expect(formatTime(75, "mission", lagged)).toBe("5:02:04");
  });

  it("handles backward setDate jumps without clamping earlier frames", () => {
    const rewound = {
      captureDelayMs: 1000,
      times: [
        { frameNum: 0, systemTimeUtc: "2025-01-01T16:00:00", date: "2035-06-10T09:00:00", timeMultiplier: 1 },
        { frameNum: 60, systemTimeUtc: "2025-01-01T16:01:00", date: "2035-06-10T05:00:00", timeMultiplier: 1 },
      ],
    };

    expect(formatTime(30, "mission", rewound)).toBe("9:00:30");
    expect(formatTime(60, "mission", rewound)).toBe("5:00:00");
    expect(formatTime(75, "mission", rewound)).toBe("5:00:15");
  });

  it("applies a same-minute timeMultiplier slowdown only from its sample onward", () => {
    const slowed = {
      captureDelayMs: 1000,
      missionDate: "2035-06-10T05:01:00",
      missionTimeMultiplier: 1,
      times: [
        { frameNum: 0, systemTimeUtc: "2025-01-01T16:00:00", date: "2035-06-10T05:01:00", timeMultiplier: 1 },
        { frameNum: 40, systemTimeUtc: "2025-01-01T16:00:40", date: "2035-06-10T05:01:00", timeMultiplier: 0.1 },
        { frameNum: 240, systemTimeUtc: "2025-01-01T16:04:00", date: "2035-06-10T05:02:00", timeMultiplier: 0.1 },
      ],
    };

    expect(formatTime(39, "mission", slowed)).toBe("5:01:39");
    expect(formatTime(40, "mission", slowed)).toBe("5:01:40");
    expect(formatTime(50, "mission", slowed)).toBe("5:01:41");
    expect(formatTime(230, "mission", slowed)).toBe("5:01:59");
    expect(formatTime(240, "mission", slowed)).toBe("5:02:00");
  });

  it("accumulates multiple same-minute multiplier changes and carries forward omitted multipliers", () => {
    const varied = {
      captureDelayMs: 1000,
      missionTimeMultiplier: 1,
      times: [
        { frameNum: 0, systemTimeUtc: "2025-01-01T16:00:00", date: "2035-06-10T05:01:00", timeMultiplier: 1 },
        { frameNum: 20, systemTimeUtc: "2025-01-01T16:00:20", date: "2035-06-10T05:01:00", timeMultiplier: 0.5 },
        { frameNum: 40, systemTimeUtc: "2025-01-01T16:00:40", date: "2035-06-10T05:01:00" },
        { frameNum: 60, systemTimeUtc: "2025-01-01T16:01:00", date: "2035-06-10T05:01:00", timeMultiplier: 2 },
      ],
    };

    // 20s @ 1x + 20s @ 0.5x = 30s
    expect(formatTime(40, "mission", varied)).toBe("5:01:30");
    // + 20s @ carried-forward 0.5x = 40s
    expect(formatTime(60, "mission", varied)).toBe("5:01:40");
    // + 5s @ 2x = 50s
    expect(formatTime(65, "mission", varied)).toBe("5:01:50");
  });

  it("handles mid-mission skipTime jumps and frames before the first dated sample", () => {
    const skipped = {
      captureDelayMs: 1000,
      missionTimeMultiplier: 1,
      times: [
        { frameNum: 100, systemTimeUtc: "2025-01-01T16:01:40", date: "2035-06-10T05:10:00" },
        { frameNum: 200, systemTimeUtc: "2025-01-01T16:03:20", date: "2035-06-10T09:00:00" },
      ],
    };

    expect(formatTime(40, "mission", skipped)).toBe("5:09:00");
    expect(formatTime(200, "mission", skipped)).toBe("9:00:00");
  });

  it("exhaustive: TypeScript prevents unknown modes at compile time", () => {
    // Runtime check that an unexpected mode throws (cast to bypass TS)
    expect(() =>
      formatTime(0, "unknown" as TimeMode, { captureDelayMs: 1000 }),
    ).toThrow();
  });
});
