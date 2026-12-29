import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const KEYS = [
  "ocap-3d-quality-v2",
  "ocap-3d-terrain",
  "ocap-3d-exaggeration",
  "ocap-3d-sky",
  "ocap-3d-altitude",
  "ocap-3d-firelines",
  "ocap-lasers-visible",
] as const;

beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("viewOptions 3D preferences", () => {
  it("defaults when storage is empty and persists updated values across module reloads", async () => {
    let opts = await import("../viewOptions");
    expect(opts.terrain3DEnabled()).toBe(true);
    expect(opts.terrain3DExaggeration()).toBe(1);
    expect(opts.sky3DEnabled()).toBe(true);
    expect(opts.altitude3DEnabled()).toBe(true);
    expect(opts.firelines3DEnabled()).toBe(true);
    expect(opts.lasersVisible()).toBe(true);
    expect(opts.terrainQualityFor({ worldName: "synthetic", worldSize: 1000, minZoom: 8, maxZoom: 18, terrainQualities: ["low", "high"] })).toBe("high");
    expect(opts.terrainQualityFor({ worldName: "synthetic", worldSize: 1000, minZoom: 8, maxZoom: 18, terrainQualities: ["low"] })).toBe("low");
    expect(opts.terrainQualityFor(undefined)).toBe("low");

    opts.setTerrainQuality("low");
    opts.setTerrain3DEnabled(false);
    opts.setTerrain3DExaggeration(2);
    opts.setSky3DEnabled(false);
    opts.setAltitude3DEnabled(false);
    opts.setFirelines3DEnabled(false);
    opts.setLasersVisible(false);

    vi.resetModules();
    opts = await import("../viewOptions");
    expect(opts.terrain3DEnabled()).toBe(false);
    expect(opts.terrain3DExaggeration()).toBe(2);
    expect(opts.sky3DEnabled()).toBe(false);
    expect(opts.altitude3DEnabled()).toBe(false);
    expect(opts.firelines3DEnabled()).toBe(false);
    expect(opts.lasersVisible()).toBe(false);
    expect(opts.terrainQualityFor({ worldName: "synthetic", worldSize: 1000, minZoom: 8, maxZoom: 18, terrainQualities: ["low", "high"] })).toBe("low");

    opts.setTerrainQuality("high");
    opts.setTerrain3DEnabled(true);
    opts.setTerrain3DExaggeration(1.5);
    opts.setSky3DEnabled(true);
    opts.setAltitude3DEnabled(true);
    opts.setFirelines3DEnabled(true);
    opts.setLasersVisible(true);

    vi.resetModules();
    opts = await import("../viewOptions");
    expect(opts.terrain3DEnabled()).toBe(true);
    expect(opts.terrain3DExaggeration()).toBe(1.5);
    expect(opts.sky3DEnabled()).toBe(true);
    expect(opts.altitude3DEnabled()).toBe(true);
    expect(opts.firelines3DEnabled()).toBe(true);
    expect(opts.lasersVisible()).toBe(true);
    expect(opts.lasersVisible()).toBe(true);
    expect(opts.terrainQualityFor({ worldName: "synthetic", worldSize: 1000, minZoom: 8, maxZoom: 18, terrainQualities: ["low", "high"] })).toBe("high");
  });

  it("ignores invalid stored values and handles throwing storage reads and writes", async () => {
    for (const key of KEYS) localStorage.setItem(key, "invalid");
    let opts = await import("../viewOptions");
    expect(opts.terrain3DEnabled()).toBe(true);
    expect(opts.terrain3DExaggeration()).toBe(1);
    expect(opts.sky3DEnabled()).toBe(true);
    expect(opts.altitude3DEnabled()).toBe(true);
    expect(opts.firelines3DEnabled()).toBe(true);
    expect(opts.terrainQualityFor({ worldName: "synthetic", worldSize: 1000, minZoom: 8, maxZoom: 18, terrainQualities: ["high"] })).toBe("high");

    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    vi.resetModules();
    opts = await import("../viewOptions");
    expect(opts.terrain3DEnabled()).toBe(true);
    expect(opts.terrain3DExaggeration()).toBe(1);
    expect(opts.terrainQualityFor({ worldName: "synthetic", worldSize: 1000, minZoom: 8, maxZoom: 18, terrainQualities: ["high"] })).toBe("high");
    expect(() => opts.setTerrain3DEnabled(false)).not.toThrow();
    expect(opts.terrain3DEnabled()).toBe(false);
  });

  it("persists 3D model, texture, label, and occlusion toggles and applies presets", async () => {
    let opts = await import("../viewOptions");
    expect(opts.engine3D()).toBe("cesium");
    expect(opts.unitModels3DEnabled()).toBe(true);
    expect(opts.buildingModels3DEnabled()).toBe(true);
    expect(opts.vegetationModels3DEnabled()).toBe(true);
    expect(opts.textures3DEnabled()).toBe(true);
    expect(opts.labels3DEnabled()).toBe(true);
    expect(opts.terrainWireframe3DEnabled()).toBe(false);
    expect(opts.terrainOnlyPicking3DEnabled()).toBe(false);
    expect(opts.occludeIcons3DEnabled()).toBe(false);
    expect(opts.modelYard3DEnabled()).toBe(false);
    expect(opts.active3DPreset()).toBe("cesium-models");

    opts.apply3DPreset("cesium-base");
    expect(opts.active3DPreset()).toBe("cesium-base");
    expect(opts.unitModels3DEnabled()).toBe(false);
    expect(opts.buildingModels3DEnabled()).toBe(false);
    expect(opts.vegetationModels3DEnabled()).toBe(false);

    opts.setTextures3DEnabled(false);
    opts.setLabels3DEnabled(false);
    opts.setOccludeIcons3DEnabled(true);
    opts.setTerrainWireframe3DEnabled(true);
    opts.setTerrainOnlyPicking3DEnabled(true);
    opts.setModelYard3DEnabled(true);
    expect(opts.terrainWireframe3DEnabled()).toBe(true);
    expect(opts.terrainOnlyPicking3DEnabled()).toBe(true);
    expect(opts.modelYard3DEnabled()).toBe(true);

    vi.resetModules();
    opts = await import("../viewOptions");
    expect(opts.unitModels3DEnabled()).toBe(false);
    expect(opts.buildingModels3DEnabled()).toBe(false);
    expect(opts.vegetationModels3DEnabled()).toBe(false);
    expect(opts.textures3DEnabled()).toBe(false);
    expect(opts.labels3DEnabled()).toBe(false);
    expect(opts.occludeIcons3DEnabled()).toBe(true);

    opts.apply3DPreset("cesium-models");
    expect(opts.active3DPreset()).toBe("cesium-models");
    expect(opts.unitModels3DEnabled()).toBe(true);
    expect(opts.buildingModels3DEnabled()).toBe(true);
    expect(opts.vegetationModels3DEnabled()).toBe(true);
  });

  it("reads preset3d overrides from URL search parameters", async () => {
    const orig = window.location.href;
    try {
      window.history.replaceState({}, "", "/?preset3d=cesium-base");
      vi.resetModules();
      let opts = await import("../viewOptions");
      expect(opts.unitModels3DEnabled()).toBe(false);
      expect(opts.buildingModels3DEnabled()).toBe(false);

      window.history.replaceState({}, "", "/?preset3d=cesium-models");
      vi.resetModules();
      opts = await import("../viewOptions");
      expect(opts.unitModels3DEnabled()).toBe(true);
      expect(opts.buildingModels3DEnabled()).toBe(true);
    } finally {
      window.history.replaceState({}, "", orig);
    }
  });
});
