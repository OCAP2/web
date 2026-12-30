import { afterEach, describe, expect, it, vi } from "vitest";
import * as Cesium from "cesium";
import { LocalWorldFrame } from "../coordinates";
import type { CesiumTerrainManager } from "../terrain";
import { pickEntityAtPixel, pickTerrainAtPixel } from "../picking";
import {
  loadCesium,
  resetCesiumLoaderForTests,
  resolveCesiumBaseUrl,
} from "../cesiumLoader";

afterEach(() => {
  resetCesiumLoaderForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (globalThis as Record<string, unknown>).__BASE_PATH__;
  delete (globalThis as Record<string, unknown>).CESIUM_BASE_URL;
});

describe("cesiumLoader", () => {
  it("resolves self-hosted cesium asset URL from default origin and root base path", () => {
    expect(resolveCesiumBaseUrl()).toBe(`${window.location.origin}/cesium/`);
  });

  it("resolves subpath base URL and localhost fallback when window is undefined", async () => {
    (globalThis as Record<string, unknown>).__BASE_PATH__ = "/ocap/sub/";
    vi.resetModules();
    const subLoader = await import("../cesiumLoader");
    expect(subLoader.resolveCesiumBaseUrl()).toBe(`${window.location.origin}/ocap/sub/cesium/`);

    vi.stubGlobal("window", undefined);
    expect(subLoader.resolveCesiumBaseUrl()).toBe("http://localhost/ocap/sub/cesium/");
  });

  it("lazy-loads cesium once, sets CESIUM_BASE_URL, and clears Ion config", async () => {
    const p1 = loadCesium();
    const p2 = loadCesium();
    expect(p1).toBe(p2);
    const mod = await p1;
    expect((globalThis as Record<string, unknown>).CESIUM_BASE_URL).toBe(
      `${window.location.origin}/cesium/`,
    );
    expect(mod.Ion.defaultAccessToken).toBe("");
    expect(mod.Ion.defaultServer).toBe("");

    resetCesiumLoaderForTests();
    const p3 = loadCesium();
    expect(p3).not.toBe(p1);
    await p3;
  });

  it("ignores read-only Ion properties when clearing defaults throws", async () => {
    vi.resetModules();
    vi.doMock("cesium", () => ({
      Ion: Object.defineProperty(
        Object.defineProperty({}, "defaultAccessToken", {
          set() {
            throw new Error("read-only");
          },
          get() {
            return "locked";
          },
        }),
        "defaultServer",
        {
          set() {
            throw new Error("read-only");
          },
          get() {
            return "locked";
          },
        },
      ),
    }));
    try {
      const loader = await import("../cesiumLoader");
      loader.resetCesiumLoaderForTests();
      const mod = await loader.loadCesium();
      expect(mod.Ion.defaultAccessToken).toBe("locked");
    } finally {
      vi.doUnmock("cesium");
      vi.resetModules();
    }
  });
});

describe("pickTerrainAtPixel", () => {
  const frame = new LocalWorldFrame(Cesium, 8192);

  it("returns arma coordinates and elevation when camera ray hits terrain", () => {
    const origin = frame.armaToFixed(1000, 2000, 300);
    const direction = frame.localDirectionToFixed(0, 0, -1);
    const getPickRay = vi.fn(() => ({ origin, direction }));
    const scene = { camera: { getPickRay } } as unknown as Cesium.Scene;
    const raycastTerrainOrSea = vi.fn(() => [1010, 2020, 45.5] as [number, number, number]);
    const terrain = { raycastTerrainOrSea } as unknown as CesiumTerrainManager;

    const result = pickTerrainAtPixel(Cesium, scene, frame, terrain, 320, 240);
    expect(result).toEqual({ arma: [1010, 2020], elevation: 45.5 });
    expect(getPickRay).toHaveBeenCalledTimes(1);
    expect(raycastTerrainOrSea).toHaveBeenCalledTimes(1);
  });

  it("returns null when camera has no pick ray or terrain raycast misses", () => {
    const terrainHit = {
      raycastTerrainOrSea: vi.fn(() => [1, 2, 3] as [number, number, number]),
    } as unknown as CesiumTerrainManager;
    const noRayScene = { camera: { getPickRay: () => undefined } } as unknown as Cesium.Scene;
    expect(pickTerrainAtPixel(Cesium, noRayScene, frame, terrainHit, 10, 20)).toBeNull();
    expect(terrainHit.raycastTerrainOrSea).not.toHaveBeenCalled();

    const origin = frame.armaToFixed(1000, 2000, 300);
    const direction = frame.localDirectionToFixed(0, 0, 1);
    const missScene = { camera: { getPickRay: () => ({ origin, direction }) } } as unknown as Cesium.Scene;
    const missTerrain = {
      raycastTerrainOrSea: vi.fn(() => null),
    } as unknown as CesiumTerrainManager;
    expect(pickTerrainAtPixel(Cesium, missScene, frame, missTerrain, 10, 20)).toBeNull();
  });
});

describe("pickEntityAtPixel", () => {
  it("skips scene.pick when terrainOnly is true", () => {
    const pick = vi.fn();
    const scene = { pick } as unknown as Cesium.Scene;
    expect(pickEntityAtPixel(Cesium, scene, 50, 60, true)).toBeNull();
    expect(pick).not.toHaveBeenCalled();
  });

  it("extracts entity ID from picked.id or picked.primitive.id", () => {
    const sceneDirect = {
      pick: vi.fn(() => ({ id: { ocapEntityId: 42 } })),
    } as unknown as Cesium.Scene;
    expect(pickEntityAtPixel(Cesium, sceneDirect, 50, 60, false)).toEqual({ entityId: 42 });

    const scenePrimitive = {
      pick: vi.fn(() => ({ primitive: { id: { ocapEntityId: 99 } } })),
    } as unknown as Cesium.Scene;
    expect(pickEntityAtPixel(Cesium, scenePrimitive, 50, 60, false)).toEqual({ entityId: 99 });
  });

  it("returns null for empty, non-matching, non-numeric, or throwing scene.pick results", () => {
    const nullPick = { pick: vi.fn(() => undefined) } as unknown as Cesium.Scene;
    expect(pickEntityAtPixel(Cesium, nullPick, 1, 2, false)).toBeNull();

    const primitiveIdPick = { pick: vi.fn(() => ({ id: "plain-string" })) } as unknown as Cesium.Scene;
    expect(pickEntityAtPixel(Cesium, primitiveIdPick, 1, 2, false)).toBeNull();

    const missingKeyPick = { pick: vi.fn(() => ({ id: { other: 1 } })) } as unknown as Cesium.Scene;
    expect(pickEntityAtPixel(Cesium, missingKeyPick, 1, 2, false)).toBeNull();

    const nonNumPick = { pick: vi.fn(() => ({ id: { ocapEntityId: "42" } })) } as unknown as Cesium.Scene;
    expect(pickEntityAtPixel(Cesium, nonNumPick, 1, 2, false)).toBeNull();

    const nullIdPick = { pick: vi.fn(() => ({ id: null, primitive: { id: null } })) } as unknown as Cesium.Scene;
    expect(pickEntityAtPixel(Cesium, nullIdPick, 1, 2, false)).toBeNull();

    const throwingPick = {
      pick: vi.fn(() => {
        throw new Error("context lost");
      }),
    } as unknown as Cesium.Scene;
    expect(pickEntityAtPixel(Cesium, throwingPick, 1, 2, false)).toBeNull();
  });
});
