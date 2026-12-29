import { describe, expect, it } from "vitest";
import {
  extractLaserTracks,
  formatLaserLabel,
  parseLaserOffPayload,
  parseLaserStatePayload,
  sampleActiveLasers,
} from "../lasers";
import { FRAME_FOREVER, type EventDef } from "../types";

describe("lasers data helpers", () => {
  it("parses valid laserState payloads from objects and JSON strings", () => {
    const fromObj = parseLaserStatePayload(
      {
        id: 1,
        emitterId: 42,
        side: "west",
        code: 1688,
        src: [1000.5, 2000.25, 35.1],
        tgt: [1400.75, 2400.5, 42.0],
      },
      12,
    );
    expect(fromObj).toEqual({
      id: 1,
      keyframe: {
        frameNum: 12,
        emitterId: 42,
        side: "WEST",
        code: 1688,
        sourcePos: [1000.5, 2000.25, 35.1],
        targetPos: [1400.75, 2400.5, 42.0],
      },
    });

    const fromJson = parseLaserStatePayload(
      JSON.stringify({
        id: 2,
        side: "INDEPENDENT",
        src: [500, 600],
        tgt: [700, 800],
      }),
      -5,
    );
    expect(fromJson).toEqual({
      id: 2,
      keyframe: {
        frameNum: 0,
        side: "GUER",
        sourcePos: [500, 600, 0],
        targetPos: [700, 800, 0],
      },
    });

    expect(
      parseLaserStatePayload({ id: 3, side: "OPFOR", src: [1, 2, 3], tgt: [4, 5, 6] }, 1)?.keyframe.side,
    ).toBe("EAST");
    expect(
      parseLaserStatePayload({ id: 4, side: "CIVILIAN", src: [1, 2, 3], tgt: [4, 5, 6] }, 1)?.keyframe.side,
    ).toBe("CIV");
    expect(
      parseLaserStatePayload({ id: 5, side: "LOGIC", src: [1, 2, 3], tgt: [4, 5, 6] }, 1)?.keyframe.side,
    ).toBe("VIRTUAL");
    expect(
      parseLaserStatePayload(
        { id: 6, side: "UNKNOWN", emitterId: -1, code: 0, src: [1, 2], tgt: [3, 4] },
        1,
      )?.keyframe,
    ).toEqual({
      frameNum: 1,
      sourcePos: [1, 2, 0],
      targetPos: [3, 4, 0],
    });
  });

  it("rejects malformed laserState and laserOff payloads", () => {
    expect(parseLaserStatePayload(null, 1)).toBeNull();
    expect(parseLaserStatePayload([], 1)).toBeNull();
    expect(parseLaserStatePayload("{bad", 1)).toBeNull();
    expect(parseLaserStatePayload({ id: -1, src: [1, 2], tgt: [3, 4] }, 1)).toBeNull();
    expect(parseLaserStatePayload({ id: 1.5, src: [1, 2], tgt: [3, 4] }, 1)).toBeNull();
    expect(parseLaserStatePayload({ id: 1, src: [1], tgt: [3, 4] }, 1)).toBeNull();
    expect(parseLaserStatePayload({ id: 1, src: [1, Number.NaN], tgt: [3, 4] }, 1)).toBeNull();
    expect(parseLaserStatePayload({ id: 1, src: [1, 2], tgt: "bad" }, 1)).toBeNull();

    expect(parseLaserOffPayload({ id: 7 })).toEqual({ id: 7 });
    expect(parseLaserOffPayload(JSON.stringify({ id: 8 }))).toEqual({ id: 8 });
    expect(parseLaserOffPayload(null)).toBeNull();
    expect(parseLaserOffPayload("{bad")).toBeNull();
    expect(parseLaserOffPayload({ id: -1 })).toBeNull();
  });

  it("extracts laser tracks, strips metadata events, and supports code changes and sampling", () => {
    const events: EventDef[] = [
      { frameNum: 5, type: "connected", unitName: "JTAC" },
      {
        frameNum: 10,
        type: "laserState",
        laserId: 1,
        keyframe: {
          frameNum: 10,
          sourcePos: [100, 200, 10],
          targetPos: [500, 600, 20],
        },
      },
      // Same-frame update overwrites previous keyframe and fills metadata.
      {
        frameNum: 10,
        type: "laserState",
        laserId: 1,
        keyframe: {
          frameNum: 10,
          emitterId: 7,
          side: "WEST",
          code: 1111,
          sourcePos: [101, 201, 10],
          targetPos: [505, 605, 20],
        },
      },
      // Out-of-order earlier keyframe plus later code change.
      {
        frameNum: 25,
        type: "laserState",
        laserId: 1,
        keyframe: {
          frameNum: 25,
          emitterId: 7,
          side: "WEST",
          code: 1688,
          sourcePos: [110, 210, 10],
          targetPos: [700, 800, 25],
        },
      },
      {
        frameNum: 8,
        type: "laserState",
        laserId: 1,
        keyframe: {
          frameNum: 8,
          emitterId: 7,
          side: "WEST",
          code: 1111,
          sourcePos: [99, 199, 10],
          targetPos: [490, 590, 20],
        },
      },
      { frameNum: 40, type: "laserOff", laserId: 1 },
      // Unmatched laserOff is ignored.
      { frameNum: 41, type: "laserOff", laserId: 999 },
      // Second laser that stays on until mission end (FRAME_FOREVER).
      {
        frameNum: 30,
        type: "laserState",
        laserId: 2,
        keyframe: {
          frameNum: 30,
          code: 1555,
          sourcePos: [200, 300, 50],
          targetPos: [900, 900, 15],
        },
      },
    ];

    const { events: remaining, lasers } = extractLaserTracks(events);
    expect(remaining).toEqual([{ frameNum: 5, type: "connected", unitName: "JTAC" }]);
    expect(lasers).toHaveLength(2);
    expect(lasers[0]).toMatchObject({
      id: 1,
      emitterId: 7,
      side: "WEST",
      code: 1111,
      startFrame: 8,
      endFrame: 40,
    });
    expect(lasers[0].keyframes.map((k) => k.frameNum)).toEqual([8, 10, 25]);
    expect(lasers[1]).toMatchObject({
      id: 2,
      code: 1555,
      startFrame: 30,
      endFrame: FRAME_FOREVER,
    });

    expect(sampleActiveLasers([], 10)).toEqual([]);
    expect(sampleActiveLasers(lasers, 7)).toEqual([]);
    expect(sampleActiveLasers(lasers, 15)).toEqual([
      {
        id: 1,
        emitterId: 7,
        side: "WEST",
        code: 1111,
        sourcePos: [101, 201, 10],
        targetPos: [505, 605, 20],
      },
    ]);
    expect(sampleActiveLasers(lasers, 35)).toEqual([
      {
        id: 1,
        emitterId: 7,
        side: "WEST",
        code: 1688,
        sourcePos: [110, 210, 10],
        targetPos: [700, 800, 25],
      },
      {
        id: 2,
        emitterId: undefined,
        side: undefined,
        code: 1555,
        sourcePos: [200, 300, 50],
        targetPos: [900, 900, 15],
      },
    ]);
    // At endFrame 40 laser 1 is off, laser 2 remains active.
    expect(sampleActiveLasers(lasers, 40).map((l) => l.id)).toEqual([2]);
    // Empty keyframes track is safely skipped.
    expect(
      sampleActiveLasers(
        [{ id: 9, startFrame: 0, endFrame: FRAME_FOREVER, keyframes: [] }],
        5,
      ),
    ).toEqual([]);
  });

  it("formats laser labels cleanly with and without codes and emitter names", () => {
    expect(formatLaserLabel(1688, "JTAC 1-1")).toBe("LASER 1688 - JTAC 1-1");
    expect(formatLaserLabel(1688)).toBe("LASER 1688");
    expect(formatLaserLabel(undefined, "Alpha 1")).toBe("LASER - Alpha 1");
    expect(formatLaserLabel(0, "  ")).toBe("LASER");
  });
});
