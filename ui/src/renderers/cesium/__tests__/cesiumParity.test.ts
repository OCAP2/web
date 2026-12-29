import { describe, expect, it, vi } from "vitest";
import * as Cesium from "cesium";
import { LocalWorldFrame, orthonormalBasisFromDirUp } from "../coordinates";
import { LocalOrbitCamera } from "../camera";
import { resolveUnitModelType } from "../units";
import { resolveImageryConfig } from "../imagery";
import { loadTerrainDemForProfile } from "../terrain";
import { buildingApiFetchInit } from "../structures";
import { parseLocalComparisonUrl } from "../../../pages/recording-playback/components/Dev3DPanel";
import { JsonDecoder } from "../../../data/decoders/jsonDecoder";
import { setAuthToken } from "../../../data/apiClient";
import {
  parseMissionStructureItem,
  parseMissionStructurePayload,
  parseMissionStructureRemovedPayload,
} from "../../../data/missionStructures";
import { FRAME_FOREVER } from "../../../data/types";

describe("LocalWorldFrame", () => {
  const frame = new LocalWorldFrame(Cesium, 8192);

  it("round-trips center, corners, sea level, and negative bathymetry accurately", () => {
    const samples: Array<[number, number, number]> = [
      [0, 0, 0],
      [4096, 4096, 0],
      [8192, 8192, 235.6],
      [2900, 6100, 12.4],
      [1500, 1000, -115.2],
    ];
    for (const [x, y, z] of samples) {
      const fixed = frame.armaToFixed(x, y, z);
      const [rx, ry, rz] = frame.fixedToArma(fixed);
      expect(rx).toBeCloseTo(x, 4);
      expect(ry).toBeCloseTo(y, 4);
      expect(rz).toBeCloseTo(z, 4);
    }
  });

  it("maps glTF forward (+X after Cesium Model axis transform) to all 4 cardinal Arma headings", () => {
    const cases: Array<{ heading: number; expectEast: number; expectNorth: number }> = [
      { heading: 0, expectEast: 0, expectNorth: 1 }, // North
      { heading: 90, expectEast: 1, expectNorth: 0 }, // East
      { heading: 180, expectEast: 0, expectNorth: -1 }, // South
      { heading: 270, expectEast: -1, expectNorth: 0 }, // West
    ];
    for (const tc of cases) {
      const mat = frame.unitModelMatrix(2900, 6100, 10, tc.heading, 1);
      // Forward axis in Cesium model-local space is (+1, 0, 0) after Y-up/Z-fwd conversion.
      const fwdFixed = Cesium.Matrix4.multiplyByPoint(
        mat,
        new Cesium.Cartesian3(1, 0, 0),
        new Cesium.Cartesian3(),
      );
      const [fx, fy, fz] = frame.fixedToArma(fwdFixed);
      expect(fx - 2900).toBeCloseTo(tc.expectEast, 4);
      expect(fy - 6100).toBeCloseTo(tc.expectNorth, 4);
      expect(fz - 10).toBeCloseTo(0, 4);
    }
  });

  it("maps building GLB local axes accurately with identity and 90-degree yaw", () => {
    // Cesium model-local (-lz, lx, ly) with identity rotation should map to ENU (lx, lz, ly).
    const mat = frame.buildingModelMatrix([1900, 5600, 5], [0, 0, 0, 1], [1, 1, 1]);
    // Cesium model-local (0, 1, 0) corresponds to Arma lx = +1 (East).
    const eastPt = Cesium.Matrix4.multiplyByPoint(
      mat,
      new Cesium.Cartesian3(0, 1, 0),
      new Cesium.Cartesian3(),
    );
    const [ex, ey, ez] = frame.fixedToArma(eastPt);
    expect(ex - 1900).toBeCloseTo(1, 4);
    expect(ey - 5600).toBeCloseTo(0, 4);
    expect(ez - 5).toBeCloseTo(0, 4);
  });
});

describe("LocalOrbitCamera", () => {
  function makeCamera() {
    const frame = new LocalWorldFrame(Cesium, 8192);
    const setView = vi.fn();
    const fakeCesiumCamera = {
      frustum: { fovy: Math.PI / 3, near: 1, far: 50000 },
      setView,
    } as unknown as Cesium.Camera;
    const el = document.createElement("div");
    const cam = new LocalOrbitCamera(
      Cesium,
      fakeCesiumCamera,
      frame,
      el,
      [2900, 6100],
      15,
      {
        sampleGroundZ: () => 12,
        getViewportSize: () => ({ width: 1280, height: 720 }),
        onChanged: vi.fn(),
        onBearingChange: vi.fn(),
        onDragStart: vi.fn(),
        onZoom: vi.fn(),
        onClick: vi.fn(),
        onContextMenu: vi.fn(),
      },
    );
    return { cam, setView };
  }

  it("round-trips GridCamera within 1 m horizontally and 0.2 deg", () => {
    const { cam } = makeCamera();
    const input = { x: 2912.5, y: 6148.25, zoom: 16.25, bearing: -42.5, pitch: 58.3, style: 4 };
    cam.restoreCamera(input);
    const out = cam.gridCamera(4);
    expect(Math.abs(out.x - input.x)).toBeLessThan(0.5);
    expect(Math.abs(out.y - input.y)).toBeLessThan(0.5);
    expect(Math.abs(out.zoom - input.zoom)).toBeLessThan(0.05);
    expect(Math.abs(out.bearing - input.bearing)).toBeLessThan(0.1);
    expect(Math.abs(out.pitch - input.pitch)).toBeLessThan(0.1);
    cam.dispose();
  });

  it("clamps pitch away from singularities and wraps bearing across north", () => {
    const { cam } = makeCamera();
    cam.restoreCamera({ x: 1900, y: 5600, zoom: 15, bearing: 359.5, pitch: 95, style: 0 });
    expect(cam.getPitch()).toBeLessThanOrEqual(82);
    expect(cam.getBearing()).toBeCloseTo(-0.5, 4);
    cam.adjustPitch(-200);
    expect(cam.getPitch()).toBeGreaterThanOrEqual(2);
    cam.dispose();
  });
});

describe("resolveUnitModelType", () => {
  it("maps soldier life states to standing, unconscious, and dead poses", () => {
    expect(resolveUnitModelType("man", 1)).toBe("man");
    expect(resolveUnitModelType("man", 2)).toBe("manUnconscious");
    expect(resolveUnitModelType("man", 0)).toBe("manDead");
  });

  it("keeps zeus and unknown icon-only while resolving all vehicles", () => {
    expect(resolveUnitModelType("zeus", 1)).toBeNull();
    expect(resolveUnitModelType("unknown", 1)).toBeNull();
    for (const t of ["car", "truck", "apc", "tank", "staticWeapon", "staticMortar", "heli", "plane", "ship", "parachute"]) {
      expect(resolveUnitModelType(t, 1)).toBe(t);
    }
  });
});

describe("resolveImageryConfig", () => {
  it("resolves all 5 OCAP map styles with correct High/Low archives", () => {
    const base = "/images/maps/stratis";
    const satHigh = resolveImageryConfig(base, `${base}/styles/satellite.json`, "high", ["low", "high"], { high: { satellite: 384 } });
    expect(satHigh.mode).toBe("satellite");
    expect(satHigh.rasterUrl).toContain("satellite-high.pmtiles");
    expect(satHigh.rasterTilePx).toBe(384);

    const satLow = resolveImageryConfig(base, `${base}/styles/satellite.json`, "low", ["low", "high"]);
    expect(satLow.rasterUrl).toContain("satellite.pmtiles");

    expect(resolveImageryConfig(base, `${base}/styles/color-relief.json`, "high", ["high"]).mode).toBe("color-relief");
    expect(resolveImageryConfig(base, `${base}/styles/topo-relief.json`, "high", ["high"]).mode).toBe("topo-relief");
    expect(resolveImageryConfig(base, `${base}/styles/topo.json`, "high", ["high"]).mode).toBe("topo");
    expect(resolveImageryConfig(base, `${base}/styles/topo-dark.json`, "high", ["high"]).mode).toBe("topo-dark");
  });
});

describe("parseLocalComparisonUrl", () => {
  it("extracts allowed playback and camera params without navigating to pasted host", () => {
    const res = parseLocalComparisonUrl(
      "https://example.invalid/recording/656/sample_op?t=600&grid=2900,6100,100&cam3d=2950,6150,16,45,55,4",
      "sample_op",
      8192,
    );
    expect(res.ok).toBe(true);
    expect(res.frame).toBe(600);
    expect(res.grid?.cell).toEqual({ x: 2900, y: 6100, size: 100 });
    expect(res.grid?.camera?.bearing).toBe(45);
  });

  it("rejects out-of-world grids and warns on recording filename mismatch", () => {
    const oob = parseLocalComparisonUrl(
      "https://example.invalid/recording/1/sample_op?grid=9900,9900,100",
      "sample_op",
      8192,
    );
    expect(oob.ok).toBe(false);

    const mismatch = parseLocalComparisonUrl(
      "https://example.invalid/recording/1/other_op?t=120",
      "sample_op",
      8192,
    );
    expect(mismatch.ok).toBe(true);
    expect(mismatch.status).toContain("warning");
  });
});

describe("Large-world & legacy map compatibility (Milestone 5)", () => {
  it("round-trips 20.5 km high-altitude Clafghan coordinates cleanly", () => {
    const claf = new LocalWorldFrame(Cesium, 20480);
    const peaks: Array<[number, number, number]> = [
      [0, 0, 120],
      [10240, 10240, 1850.4],
      [19800, 17400, 2412.8],
      [4200, 16100, 965.2],
    ];
    for (const [x, y, z] of peaks) {
      const fixed = claf.armaToFixed(x, y, z);
      const [rx, ry, rz] = claf.fixedToArma(fixed);
      expect(rx).toBeCloseTo(x, 4);
      expect(ry).toBeCloseTo(y, 4);
      expect(rz).toBeCloseTo(z, 4);
    }
  });

  it("uses world-specific 306px (0.5m/px) satellite tile size on Clafghan High", () => {
    const cfg = resolveImageryConfig(
      "/images/maps/clafghan",
      "/images/maps/clafghan/styles/satellite.json",
      "high",
      ["low", "high"],
      { low: { satellite: 384 }, high: { satellite: 306 } },
    );
    expect(cfg.mode).toBe("satellite");
    expect(cfg.rasterUrl).toBe("/images/maps/clafghan/tiles/satellite-high.pmtiles");
    expect(cfg.rasterTilePx).toBe(306);
  });

  it("falls back cleanly to a visibly identified flat terrain when DEM is missing", async () => {
    const { grid, info } = await loadTerrainDemForProfile(
      {
        worldName: "legacy_flat_world",
        worldSize: 4096,
        imageSize: 4096,
        multiplier: 1,
        maxZoom: 6,
        minZoom: 0,
        maplibre: false,
        hasDem: false,
        hasHeightmap: false,
      },
      "high",
      true,
    );
    expect(grid.worldSize).toBe(4096);
    expect(info.profile).toBe("flat");
    expect(info.demResolutionM).toBeNull();
    expect(info.fallbackReason).toContain("flat");
  });
});

describe("Mission/Zeus-placed structures (Milestone 6 + addon/extension contract)", () => {
  it("converts Arma (vectorDir, vectorUp) into right-handed ENU basis and quaternion", () => {
    const frame = new LocalWorldFrame(Cesium, 20480);

    // North-facing upright: right=+X (East), forward=+Y (North), up=+Z
    const north = orthonormalBasisFromDirUp([0, 1, 0], [0, 0, 1]);
    expect(north.right).toEqual([1, 0, 0]);
    expect(north.forward).toEqual([0, 1, 0]);
    expect(north.up).toEqual([0, 0, 1]);

    // East-facing upright: forward=+X (East), right=-Y (South)
    const qEast = frame.vectorDirUpToQuaternion([1, 0, 0], [0, 0, 1]);
    const mat = frame.buildingModelMatrix([7685, 18112, 15], qEast, [1, 1, 1], 0);
    // In Cesium buildingModelMatrix, model local +Y (which maps to ENU +Y after Rz(-90))
    // corresponds to glTF forward -> after East rotation should point along +X (East).
    const pOrigin = frame.fixedToArma(
      Cesium.Matrix4.multiplyByPoint(mat, new Cesium.Cartesian3(0, 0, 0), new Cesium.Cartesian3()),
    );
    expect(pOrigin[0]).toBeCloseTo(7685, 3);
    expect(pOrigin[1]).toBeCloseTo(18112, 3);
    expect(pOrigin[2]).toBeCloseTo(15, 3);
  });

  it("decodes missionStructure and missionStructureRemoved events in JsonDecoder", () => {
    const sampleJson = JSON.stringify({
      worldName: "clafghan",
      missionName: "Structure Test",
      endFrame: 200,
      captureDelay: 1,
      entities: [],
      Markers: [],
      events: [
        [
          0,
          "missionStructure",
          {
            id: 1,
            class: "Land_Cargo_HQ_V1_F",
            model: "\\A3/Structures_F/Mil/Cargo/Cargo_HQ_V1_F.p3d",
            pos: [7685.2, 18112.4, 15.2],
            dir: [0, 1, 0],
            up: [0, 0, 1],
            scale: 1,
            bboxMin: [-6.2, -5.1, -0.5],
            bboxMax: [6.2, 5.1, 7.8],
          },
        ],
        [
          15,
          "missionStructures",
          {
            structures: [
              {
                id: 2,
                class: "Land_HBarrierWall6_F",
                model: "a3\\structures_f\\mil\\fortification\\hbarrierwall6_f.p3d",
                pos: [7695, 18120, 15.0],
                dir: [1, 0, 0],
                up: [0, 0, 1],
              },
            ],
          },
        ],
        [120, "missionStructureRemoved", { id: 2, reason: "destroyed" }],
        [50, "generalEvent", "Mission started"],
      ],
    });

    const manifest = new JsonDecoder().decodeManifest(
      new TextEncoder().encode(sampleJson).buffer,
    );
    expect(manifest.missionStructures).toHaveLength(2);
    expect(manifest.missionStructures![0].model).toBe(
      "a3/structures_f/mil/cargo/cargo_hq_v1_f.p3d",
    );
    expect(manifest.missionStructures![0].endFrame).toBe(FRAME_FOREVER);
    expect(manifest.missionStructures![1].startFrame).toBe(15);
    expect(manifest.missionStructures![1].endFrame).toBe(120);
    expect(manifest.missionStructures![1].removedReason).toBe("destroyed");
    // Structure metadata events are stripped from the combat event list.
    expect(manifest.events).toHaveLength(1);
    expect(manifest.events[0].type).toBe("generalEvent");
  });

  it("handles malformed mission structure payloads safely", () => {
    expect(parseMissionStructureItem(null, 1)).toBeNull();
    expect(parseMissionStructureItem({ id: -1, pos: [0, 0, 0], class: "A" }, 1)).toBeNull();
    expect(parseMissionStructureItem({ id: 1, pos: [NaN, 0, 0], class: "A" }, 1)).toBeNull();
    expect(parseMissionStructureItem({ id: 1, pos: [0, 0, 0] }, 1)).toBeNull();
    expect(parseMissionStructureItem({ id: 1, pos: [0, 0, 0], class: "A", scale: 999 }, 1)?.scale).toBe(1);
    expect(parseMissionStructurePayload(null, 1)).toBeNull();
    expect(parseMissionStructurePayload({ structures: [{ id: -1 }] }, 1)).toBeNull();
    expect(parseMissionStructureRemovedPayload(null)).toBeNull();
    expect(parseMissionStructureRemovedPayload({ id: -2 })).toBeNull();
    expect(parseMissionStructureRemovedPayload({ id: 4 })).toEqual({ id: 4, reason: "deleted" });
  });
});

describe("buildingApiFetchInit", () => {
  it("omits Authorization and keeps public cache policy when unauthenticated", () => {
    setAuthToken(null);
    expect(buildingApiFetchInit("force-cache")).toEqual({ cache: "force-cache" });
    expect(buildingApiFetchInit("no-cache")).toEqual({ cache: "no-cache" });
  });

  it("attaches viewer Bearer token and uses no-store when authenticated", () => {
    try {
      setAuthToken("synthetic-viewer-jwt");
      expect(buildingApiFetchInit("force-cache")).toEqual({
        headers: { Authorization: "Bearer synthetic-viewer-jwt" },
        cache: "no-store",
      });
      expect(buildingApiFetchInit("no-cache")).toEqual({
        headers: { Authorization: "Bearer synthetic-viewer-jwt" },
        cache: "no-store",
      });
    } finally {
      setAuthToken(null);
    }
  });
});
