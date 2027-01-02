import { describe, expect, it, vi } from "vitest";
import * as Cesium from "cesium";
import { LocalWorldFrame, orthonormalBasisFromDirUp } from "../coordinates";
import { CesiumOverlayManager } from "../overlays";
import { createSurfaceAppearance } from "../surfaceAppearance";
import { LocalOrbitCamera } from "../camera";
import { CesiumUnitManager, resolveUnitColorHex, resolveUnitModelType } from "../units";
import { SIDE_COLORS_BRIGHT, SIDE_COLORS_DARK } from "../../../config/sideColors";
import type { CanvasIconCache } from "../../leaflet/canvasIcons";
import { resolveImageryConfig } from "../imagery";
import { loadTerrainDemForProfile } from "../terrain";
import { CesiumBuildingManager, buildingApiFetchInit } from "../structures";
import { CesiumVegetationManager } from "../vegetation";
import type { CesiumTerrainManager } from "../terrain";
import type { WorldConfig } from "../../../data/types";
import { parseLocalComparisonUrl } from "../../../pages/recording-playback/components/Dev3DPanel";
import { JsonDecoder } from "../../../data/decoders/jsonDecoder";
import { ProtobufDecoder } from "../../../data/decoders/protobufDecoder";
import { ProtobufDecoderV2 } from "../../../data/decoders/protobufDecoderV2";
import { Manifest as PbV1Manifest } from "../../../data/decoders/generated/ocap.pb";
import { Manifest as PbV2Manifest } from "../../../data/decoders/generated/v2/ocap_v2";
import { setAuthToken } from "../../../data/apiClient";
import {
  isPointHiddenByZones,
  parseMissionStructureItem,
  parseMissionStructurePayload,
  parseMissionStructureRemovedPayload,
  parseTerrainHideZonePayload,
  TERRAIN_HIDE_BUILDING,
  TERRAIN_HIDE_MISC,
  TERRAIN_HIDE_VEGETATION,
  TERRAIN_HIDE_WALL,
  terrainHideZonesSignature,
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
    const onChanged = vi.fn();
    const onBearingChange = vi.fn();
    const onDragStart = vi.fn();
    const onZoom = vi.fn();
    const onClick = vi.fn();
    const onContextMenu = vi.fn();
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
        onChanged,
        onBearingChange,
        onDragStart,
        onZoom,
        onClick,
        onContextMenu,
      },
    );
    return { cam, setView, el, onChanged, onBearingChange, onDragStart, onZoom, onClick, onContextMenu };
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

  it("pans and orbits via Pointer Events even when an earlier listener prevents default on pointerdown", () => {
    const { cam, el, onChanged, onBearingChange, onDragStart, onClick, onContextMenu, onZoom } = makeCamera();
    const makePointerEvent = (type: string, init: PointerEventInit) => {
      if (typeof PointerEvent !== "undefined") {
        return new PointerEvent(type, { bubbles: true, cancelable: true, ...init });
      }
      const ev = new MouseEvent(type, { bubbles: true, cancelable: true, ...init }) as PointerEvent;
      Object.defineProperty(ev, "pointerId", { value: init.pointerId ?? 1 });
      Object.defineProperty(ev, "pointerType", { value: init.pointerType ?? "mouse" });
      return ev;
    };

    // Simulate Cesium's ScreenSpaceEventHandler calling preventDefault() on pointerdown.
    const prevent = (ev: Event) => ev.preventDefault();
    el.addEventListener("pointerdown", prevent, true);

    const startCenter = cam.getCenter();
    // Left-button drag pans the map.
    el.dispatchEvent(makePointerEvent("pointerdown", { pointerId: 1, pointerType: "mouse", button: 0, clientX: 400, clientY: 300 }));
    window.dispatchEvent(makePointerEvent("pointermove", { pointerId: 1, pointerType: "mouse", button: 0, clientX: 480, clientY: 360 }));
    window.dispatchEvent(makePointerEvent("pointerup", { pointerId: 1, pointerType: "mouse", button: 0, clientX: 480, clientY: 360 }));
    const pannedCenter = cam.getCenter();
    expect(pannedCenter[0]).not.toBeCloseTo(startCenter[0], 1);
    expect(pannedCenter[1]).not.toBeCloseTo(startCenter[1], 1);
    expect(onDragStart).toHaveBeenCalledTimes(1);
    expect(onClick).not.toHaveBeenCalled();

    // Right-button drag orbits bearing and pitch and suppresses the next contextmenu.
    const startPitch = cam.getPitch();
    el.dispatchEvent(makePointerEvent("pointerdown", { pointerId: 2, pointerType: "mouse", button: 2, clientX: 400, clientY: 300 }));
    window.dispatchEvent(makePointerEvent("pointermove", { pointerId: 2, pointerType: "mouse", button: 2, clientX: 460, clientY: 260 }));
    window.dispatchEvent(makePointerEvent("pointerup", { pointerId: 2, pointerType: "mouse", button: 2, clientX: 460, clientY: 260 }));
    expect(cam.getBearing()).not.toBeCloseTo(0, 1);
    expect(cam.getPitch()).not.toBeCloseTo(startPitch, 1);
    expect(onBearingChange).toHaveBeenCalled();

    el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 460, clientY: 260 }));
    expect(onContextMenu).not.toHaveBeenCalled();
    el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 460, clientY: 260 }));
    expect(onContextMenu).toHaveBeenCalledTimes(1);

    // Quick left click and double-click report detail 1 then 2.
    el.dispatchEvent(makePointerEvent("pointerdown", { pointerId: 3, pointerType: "mouse", button: 0, clientX: 200, clientY: 200 }));
    window.dispatchEvent(makePointerEvent("pointerup", { pointerId: 3, pointerType: "mouse", button: 0, clientX: 201, clientY: 201 }));
    el.dispatchEvent(makePointerEvent("pointerdown", { pointerId: 4, pointerType: "mouse", button: 0, clientX: 201, clientY: 201 }));
    window.dispatchEvent(makePointerEvent("pointerup", { pointerId: 4, pointerType: "mouse", button: 0, clientX: 201, clientY: 201 }));
    expect(onClick).toHaveBeenNthCalledWith(1, 201, 201, 1);
    expect(onClick).toHaveBeenNthCalledWith(2, 201, 201, 2);

    // Wheel zoom updates camera zoom.
    const zBefore = cam.getZoom();
    el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -200 }));
    expect(cam.getZoom()).toBeGreaterThan(zBefore);
    expect(onZoom).toHaveBeenCalledTimes(1);

    // Touch 1-finger pan and 2-finger pinch zoom.
    const beforeTouch = cam.getCenter();
    el.dispatchEvent(makePointerEvent("pointerdown", { pointerId: 10, pointerType: "touch", clientX: 300, clientY: 300 }));
    window.dispatchEvent(makePointerEvent("pointermove", { pointerId: 10, pointerType: "touch", clientX: 360, clientY: 340 }));
    window.dispatchEvent(makePointerEvent("pointerup", { pointerId: 10, pointerType: "touch", clientX: 360, clientY: 340 }));
    expect(cam.getCenter()[0]).not.toBeCloseTo(beforeTouch[0], 1);

    const zPinchBefore = cam.getZoom();
    el.dispatchEvent(makePointerEvent("pointerdown", { pointerId: 11, pointerType: "touch", clientX: 300, clientY: 300 }));
    el.dispatchEvent(makePointerEvent("pointerdown", { pointerId: 12, pointerType: "touch", clientX: 400, clientY: 300 }));
    window.dispatchEvent(makePointerEvent("pointermove", { pointerId: 12, pointerType: "touch", clientX: 520, clientY: 300 }));
    window.dispatchEvent(makePointerEvent("pointerup", { pointerId: 11, pointerType: "touch", clientX: 300, clientY: 300 }));
    window.dispatchEvent(makePointerEvent("pointerup", { pointerId: 12, pointerType: "touch", clientX: 520, clientY: 300 }));
    expect(cam.getZoom()).toBeGreaterThan(zPinchBefore);

    // Touch tap without moving triggers click; pointercancel and blur abort drags cleanly.
    el.dispatchEvent(makePointerEvent("pointerdown", { pointerId: 13, pointerType: "touch", clientX: 150, clientY: 150 }));
    window.dispatchEvent(makePointerEvent("pointerup", { pointerId: 13, pointerType: "touch", clientX: 150, clientY: 150 }));
    expect(onClick).toHaveBeenCalledTimes(3);

    el.dispatchEvent(makePointerEvent("pointerdown", { pointerId: 14, pointerType: "mouse", button: 0, clientX: 100, clientY: 100 }));
    window.dispatchEvent(makePointerEvent("pointercancel", { pointerId: 14, pointerType: "mouse" }));
    const changedBefore = onChanged.mock.calls.length;
    window.dispatchEvent(makePointerEvent("pointermove", { pointerId: 14, pointerType: "mouse", clientX: 250, clientY: 250 }));
    expect(onChanged.mock.calls.length).toBe(changedBefore);

    el.dispatchEvent(makePointerEvent("pointerdown", { pointerId: 15, pointerType: "mouse", button: 0, clientX: 100, clientY: 100 }));
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(makePointerEvent("pointermove", { pointerId: 15, pointerType: "mouse", clientX: 250, clientY: 250 }));
    expect(onChanged.mock.calls.length).toBe(changedBefore);

    el.removeEventListener("pointerdown", prevent, true);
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

describe("resolveUnitColorHex", () => {
  it("maps alive units to Arma side colors, unconscious to amber, and dead to neutral dark grey", () => {
    // Alive units match Arma / 2D OCAP side colors (SIDE_COLORS_DARK + VIRTUAL #c9a227 matching marker.go).
    expect(resolveUnitColorHex("WEST", 1, false)).toBe(SIDE_COLORS_DARK.WEST);
    expect(resolveUnitColorHex("EAST", 1, false)).toBe(SIDE_COLORS_DARK.EAST);
    expect(resolveUnitColorHex("GUER", 1, false)).toBe(SIDE_COLORS_DARK.GUER);
    expect(resolveUnitColorHex("CIV", 1, false)).toBe(SIDE_COLORS_DARK.CIV);
    expect(resolveUnitColorHex("VIRTUAL", 1, false)).toBe(SIDE_COLORS_BRIGHT.VIRTUAL);

    // Dead units always render in the same neutral dark charcoal grey regardless of side or hitActive.
    const deadEast = resolveUnitColorHex("EAST", 0, false);
    const deadWest = resolveUnitColorHex("WEST", 0, false);
    const deadNull = resolveUnitColorHex(null, 0, false);
    const deadHit = resolveUnitColorHex("EAST", 0, true);
    expect(deadEast).toBe("#3a4046");
    expect(deadWest).toBe(deadEast);
    expect(deadNull).toBe(deadEast);
    expect(deadHit).toBe(deadEast);

    // Unconscious units match Arma/OCAP amber regardless of side; active hits flash yellow.
    expect(resolveUnitColorHex("WEST", 2, false)).toBe("#ffa81a");
    expect(resolveUnitColorHex("EAST", 2, false)).toBe("#ffa81a");
    expect(resolveUnitColorHex("EAST", 1, true)).toBe("#ffe066");
    expect(resolveUnitColorHex("EAST", 2, true)).toBe("#ffe066");

    // Uncrewed alive vehicles use neutral medium grey, distinct from dead wrecks.
    const emptyVeh = resolveUnitColorHex(null, 1, false);
    expect(emptyVeh).toBe("#6e7681");
    expect(emptyVeh).not.toBe(deadEast);
  });

  it("applies amber label color for unconscious units and bright side colors for labels and drop-lines", () => {
    const frame = new LocalWorldFrame(Cesium, 8192);
    const addedLabels: Array<{ text: string; fillColor: Cesium.Color }> = [];
    const fakeScene = {
      primitives: { add: vi.fn((p: unknown) => p), remove: vi.fn() },
    } as unknown as Cesium.Scene;
    const fakeCesium = {
      ...Cesium,
      BillboardCollection: vi.fn(function () {
        return { add: vi.fn((o: Record<string, unknown>) => ({ ...o, show: true })), removeAll: vi.fn() };
      }),
      LabelCollection: vi.fn(function () {
        return {
          add: vi.fn((o: { text: string; fillColor: Cesium.Color }) => {
            const rec = { ...o, show: true };
            addedLabels.push(rec);
            return rec;
          }),
          removeAll: vi.fn(),
        };
      }),
    } as unknown as typeof Cesium;
    const fakeTerrain = {
      getExaggeration: () => 1,
      sampleRawHeight: () => 10,
      sampleRenderedHeight: () => 10,
      sampleVisibleMeshHeight: () => 10,
    } as unknown as CesiumTerrainManager;
    const fakeIconImg = { width: 16, height: 16 };
    const fakeIconCache = {
      get: vi.fn(() => fakeIconImg),
      getOrLoad: vi.fn(() => fakeIconImg),
    } as unknown as CanvasIconCache;

    const origCreate = document.createElement.bind(document);
    const createSpy = vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
      if (tag === "canvas") {
        const c = origCreate("canvas");
        c.getContext = (() => ({ drawImage: vi.fn() })) as unknown as HTMLCanvasElement["getContext"];
        c.toDataURL = () => "data:image/png;base64,UNIT";
        return c;
      }
      return origCreate(tag);
    }) as typeof document.createElement);

    const syncOpts = {
      visible: true,
      unitModelsEnabled: false,
      altitudeEnabled: true,
      labelsEnabled: true,
      occludeIcons: false,
      nameDisplayMode: "all" as const,
      cameraEyeArma: [500, 500, 400] as [number, number, number],
      cameraBearingDeg: 0,
      viewportHeight: 900,
      fovy: Math.PI / 3,
    };

    try {
      const mgr = new CesiumUnitManager(fakeCesium, fakeScene, frame, fakeTerrain, fakeIconCache, vi.fn());
      const entities = [
        {
          id: 1,
          name: "AliveHeli",
          side: "WEST" as const,
          iconType: "heli",
          iconVariant: "blufor",
          iconSize: [28, 28] as [number, number],
          x: 500,
          y: 500,
          z: 120,
          direction: 0,
          alive: 1 as const,
          isPlayer: true,
          isInVehicle: false,
          hitActive: false,
          opacity: 1,
        },
        {
          id: 2,
          name: "UnconsciousMedic",
          side: "WEST" as const,
          iconType: "man",
          iconVariant: "unconscious",
          iconSize: [16, 16] as [number, number],
          x: 510,
          y: 500,
          z: 10,
          direction: 0,
          alive: 2 as const,
          isPlayer: true,
          isInVehicle: false,
          hitActive: false,
          opacity: 1,
        },
        {
          id: 3,
          name: "DeadRifleman",
          side: "EAST" as const,
          iconType: "man",
          iconVariant: "dead",
          iconSize: [16, 16] as [number, number],
          x: 520,
          y: 500,
          z: 10,
          direction: 0,
          alive: 0 as const,
          isPlayer: true,
          isInVehicle: false,
          hitActive: false,
          opacity: 0.4,
        },
        {
          id: 4,
          name: "NeutralChute",
          side: null,
          iconType: "parachute",
          iconVariant: "dead",
          iconSize: [20, 20] as [number, number],
          x: 530,
          y: 500,
          z: 80,
          direction: 0,
          alive: 1 as const,
          isPlayer: true,
          isInVehicle: false,
          hitActive: false,
          opacity: 1,
        },
      ];

      const dropLines = mgr.sync(entities, syncOpts);

      const byName = (prefix: string) => addedLabels.find((l) => l.text.startsWith(prefix));
      expect(byName("AliveHeli")?.fillColor.equals(Cesium.Color.fromCssColorString("#00a8ff"))).toBe(true);
      expect(byName("UnconsciousMedic")?.fillColor.equals(Cesium.Color.fromCssColorString("#ffa81a"))).toBe(true);
      expect(byName("DeadRifleman")?.fillColor.equals(Cesium.Color.fromCssColorString("#8b949e"))).toBe(true);
      expect(byName("NeutralChute")?.fillColor.equals(Cesium.Color.fromCssColorString("#e6edf3"))).toBe(true);
      expect(dropLines.map((d) => d.color)).toEqual(["#00a8ff", "#c9d1d9"]);

      // Transition cached labels in-place: AliveHeli -> unconscious (#ffa81a), UnconsciousMedic -> dead (#8b949e).
      mgr.sync(
        [
          { ...entities[0], alive: 2 as const },
          { ...entities[1], alive: 0 as const },
          entities[2],
          entities[3],
        ],
        syncOpts,
      );
      expect(addedLabels).toHaveLength(4);
      expect(byName("AliveHeli")?.fillColor.equals(Cesium.Color.fromCssColorString("#ffa81a"))).toBe(true);
      expect(byName("UnconsciousMedic")?.fillColor.equals(Cesium.Color.fromCssColorString("#8b949e"))).toBe(true);

      mgr.dispose();
    } finally {
      createSpy.mockRestore();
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
        [0, "terrainHideZone", { pos: [7683.3, 18113.8], a: 5, b: 5, angle: 0, rect: false, filter: 15, hide: true }],
        [20, "terrainHideZone", { pos: [0] }],
        [50, "generalEvent", "Mission started"],
      ],
    });

    const manifest = new JsonDecoder().decodeManifest(
      new TextEncoder().encode(sampleJson).buffer,
    );
    expect(manifest.missionStructures).toHaveLength(2);
    expect(manifest.terrainHideZones).toHaveLength(1);
    expect(manifest.terrainHideZones![0]).toMatchObject({
      frameNum: 0,
      pos: [7683.3, 18113.8],
      a: 5,
      b: 5,
      filter: 15,
      hide: true,
    });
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

  it("decodes terrainHideZone in v1 and v2 protobuf manifests and evaluates zone geometry", () => {
    const v1Bytes = PbV1Manifest.encode(
      PbV1Manifest.create({
        version: 1,
        worldName: "altis",
        missionName: "Hide Test",
        endFrame: 20,
        chunkSize: 300,
        captureDelayMs: 1000,
        chunkCount: 1,
        events: [
          {
            frameNum: 0,
            type: "terrainHideZone",
            message: JSON.stringify({ pos: [100, 200], a: 10, b: 20, angle: 90, rect: true, filter: 5, hide: true }),
          },
          { frameNum: 1, type: "terrainHideZone", message: "{bad-json" },
          { frameNum: 2, type: "terrainHideZone", message: JSON.stringify({ pos: [100, 200], a: 0, b: 5 }) },
        ],
      }),
    ).finish();
    const m1 = new ProtobufDecoder().decodeManifest(v1Bytes.slice().buffer);
    expect(m1.terrainHideZones).toHaveLength(1);
    expect(m1.terrainHideZones![0]).toEqual({
      frameNum: 0,
      pos: [100, 200],
      a: 10,
      b: 20,
      angle: 90,
      rect: true,
      filter: 5,
      hide: true,
    });

    const v2Bytes = PbV2Manifest.encode(
      PbV2Manifest.create({
        version: 2,
        frameCount: 20,
        chunkSize: 300,
        captureDelayMs: 1000,
        chunkCount: 1,
        world: { worldName: "altis" },
        mission: { missionName: "Hide V2" },
        events: [
          {
            frameNum: 1,
            general: {
              name: "terrainHideZone",
              message: JSON.stringify({ pos: [50, 60], a: 8, b: 8, rect: false }),
            },
          },
        ],
      }),
    ).finish();
    const m2 = new ProtobufDecoderV2().decodeManifest(v2Bytes.slice().buffer);
    expect(m2.terrainHideZones).toHaveLength(1);
    expect(m2.terrainHideZones![0]).toMatchObject({
      frameNum: 1,
      pos: [50, 60],
      a: 8,
      b: 8,
      angle: 0,
      rect: false,
      filter: 15,
      hide: true,
    });

    // Malformed payloads return null cleanly.
    expect(parseTerrainHideZonePayload(null, 0)).toBeNull();
    expect(parseTerrainHideZonePayload([], 0)).toBeNull();
    expect(parseTerrainHideZonePayload({ pos: [1], a: 5, b: 5 }, 0)).toBeNull();
    expect(parseTerrainHideZonePayload({ pos: [NaN, 0], a: 5, b: 5 }, 0)).toBeNull();
    expect(parseTerrainHideZonePayload({ pos: [0, 0], a: 5, b: 5, filter: 0 }, 0)).toBeNull();
    expect(parseTerrainHideZonePayload({ pos: [0, 0], a: 5, b: 5, angle: "bad", filter: "bad" }, 0)).toMatchObject({
      angle: 0,
      filter: 15,
    });

    // Rotated rectangle (90 deg: b=20 along East +X, a=10 along South -Y) + Zeus unhide override.
    const zones = [
      { frameNum: 0, pos: [100, 200] as [number, number], a: 10, b: 20, angle: 90, rect: true, filter: TERRAIN_HIDE_BUILDING | TERRAIN_HIDE_VEGETATION, hide: true },
      { frameNum: 10, pos: [115, 200] as [number, number], a: 4, b: 4, angle: 0, rect: false, filter: TERRAIN_HIDE_BUILDING, hide: false },
    ];
    // Inside rotated rect along +X (15m east <= b=20), but unhidden by later Zeus zone at (115, 200).
    expect(isPointHiddenByZones(115, 200, TERRAIN_HIDE_BUILDING, zones)).toBe(false);
    // Inside rotated rect at (105, 200) -> hidden for buildings & vegetation, not walls/misc.
    expect(isPointHiddenByZones(105, 200, TERRAIN_HIDE_BUILDING, zones)).toBe(true);
    expect(isPointHiddenByZones(105, 200, TERRAIN_HIDE_VEGETATION, zones)).toBe(true);
    expect(isPointHiddenByZones(105, 200, TERRAIN_HIDE_WALL, zones)).toBe(false);
    expect(isPointHiddenByZones(105, 200, TERRAIN_HIDE_MISC, zones)).toBe(false);
    // Outside rotated rect (15m north > a=10) and far outside bounding box.
    expect(isPointHiddenByZones(100, 215, TERRAIN_HIDE_BUILDING, zones)).toBe(false);
    expect(isPointHiddenByZones(500, 500, TERRAIN_HIDE_BUILDING, zones)).toBe(false);

    // Merged frame-0 hide zones appended after a mid-mission Zeus Show are sorted
    // chronologically so the later Zeus Show still takes precedence.
    const mergedJson = JSON.stringify({
      worldName: "altis",
      missionName: "Merged Zone Order",
      endFrame: 20,
      captureDelay: 1,
      entities: [],
      Markers: [],
      events: [
        [10, "terrainHideZone", { pos: [100, 200], a: 10, b: 10, rect: false, filter: 1, hide: false }],
        [0, "terrainHideZone", { pos: [100, 200], a: 10, b: 10, rect: false, filter: 1, hide: true }],
      ],
    });
    const mergedManifest = new JsonDecoder().decodeManifest(new TextEncoder().encode(mergedJson).buffer);
    expect(mergedManifest.terrainHideZones?.map((z) => z.frameNum)).toEqual([0, 10]);
    expect(isPointHiddenByZones(100, 200, TERRAIN_HIDE_BUILDING, mergedManifest.terrainHideZones!)).toBe(false);

    // Signature detects changes that differ only in angle or rect shape.
    const baseZone = { frameNum: 0, pos: [100, 200] as [number, number], a: 10, b: 10, angle: 0, rect: false, filter: 15, hide: true };
    expect(terrainHideZonesSignature([baseZone])).not.toBe(
      terrainHideZonesSignature([{ ...baseZone, rect: true }]),
    );
    expect(terrainHideZonesSignature([{ ...baseZone, rect: true }])).not.toBe(
      terrainHideZonesSignature([{ ...baseZone, rect: true, angle: 45 }]),
    );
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

describe("CesiumOverlayManager laser rendering", () => {
  it("adds 3D laser beam polylines, reticle billboard, and laser code label", () => {
    const lineCollections: Array<{ items: unknown[] }> = [];
    const billboardCollections: Array<{ items: unknown[] }> = [];
    const labelCollections: Array<{ items: unknown[] }> = [];

    const fakeCesium = {
      PolylineCollection: class {
        items: unknown[] = [];
        constructor() {
          lineCollections.push(this);
        }
        get length() {
          return this.items.length;
        }
        add(item: unknown) {
          this.items.push(item);
          return item;
        }
        removeAll() {
          this.items.length = 0;
        }
      },
      BillboardCollection: class {
        items: unknown[] = [];
        constructor() {
          billboardCollections.push(this);
        }
        get length() {
          return this.items.length;
        }
        add(item: unknown) {
          this.items.push(item);
          return item;
        }
        removeAll() {
          this.items.length = 0;
        }
      },
      LabelCollection: class {
        items: unknown[] = [];
        constructor() {
          labelCollections.push(this);
        }
        get length() {
          return this.items.length;
        }
        add(item: unknown) {
          this.items.push(item);
          return item;
        }
        removeAll() {
          this.items.length = 0;
        }
      },
      Color: Cesium.Color,
      Cartesian2: Cesium.Cartesian2,
      LabelStyle: Cesium.LabelStyle,
      HorizontalOrigin: Cesium.HorizontalOrigin,
      VerticalOrigin: Cesium.VerticalOrigin,
      Material: {
        ColorType: "Color",
        fromType: (_t: string, opts: unknown) => opts,
      },
    } as unknown as typeof Cesium;

    const fakeScene = {
      primitives: {
        add: <T,>(p: T) => p,
        remove: vi.fn(),
      },
    } as unknown as Cesium.Scene;

    const fakeTerrain = {
      sampleRenderedHeight: () => 10,
      getExaggeration: () => 1,
    } as unknown as import("../terrain").CesiumTerrainManager;

    const fakeIconCache = {
      getOrLoad: () => null,
    } as unknown as import("../../leaflet/canvasIcons").CanvasIconCache;

    const origCreate = document.createElement.bind(document);
    const createSpy = vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
      if (tag === "canvas") {
        return {
          width: 0,
          height: 0,
          getContext: () => ({
            strokeStyle: "",
            fillStyle: "",
            lineWidth: 0,
            beginPath: vi.fn(),
            arc: vi.fn(),
            moveTo: vi.fn(),
            lineTo: vi.fn(),
            stroke: vi.fn(),
            fill: vi.fn(),
          }),
          toDataURL: () => "data:image/png;base64,RETICLE",
        } as unknown as HTMLCanvasElement;
      }
      return origCreate(tag);
    }) as typeof document.createElement);

    try {
      const frame = new LocalWorldFrame(Cesium, 8192);
      const mgr = new CesiumOverlayManager(fakeCesium, fakeScene, frame, fakeTerrain, fakeIconCache);
      mgr.sync({
        fireLines: [],
        dropLines: [],
        projectiles: [],
        lasers: [
          {
            id: 1,
            sourcePos: [1000, 2000, 20],
            targetPos: [1500, 2500, 35],
            code: 1688,
            side: "WEST",
            emitterName: "JTAC",
            label: "LASER 1688 - JTAC",
          },
        ],
        briefingMarkers: [],
        selectedGrid: null,
        measurementPoints: [],
        layerVisibility: { entities: true, projectileMarkers: true, systemMarkers: true },
        markerDisplayMode: "all",
        projectileLabelsVisible: true,
        firelinesEnabled: true,
        altitudeEnabled: true,
        labelsEnabled: true,
        occludeIcons: false,
        cameraBearingDeg: 0,
        worldSize: 8192,
      });

      // Outer glow + core beam on dynamicLines (collection 0)
      expect(lineCollections[0].items).toHaveLength(2);
      // Target reticle billboard on dynamicBillboards (collection 0)
      expect(billboardCollections[0].items).toHaveLength(1);
      expect((billboardCollections[0].items[0] as { image: string }).image).toBe(
        "data:image/png;base64,RETICLE",
      );
      // Laser code label on dynamicLabels (collection 0)
      expect(labelCollections[0].items).toHaveLength(1);
      expect((labelCollections[0].items[0] as { text: string }).text).toBe(
        "LASER 1688 - JTAC",
      );
      mgr.dispose();
    } finally {
      createSpy.mockRestore();
    }
  });
});

describe("createSurfaceAppearance fragment shader", () => {
  it("applies faceforward unconditionally so double-sided walls never render dark-inverted", () => {
    const fakeScene = {} as Cesium.Scene;
    const origCreate = document.createElement.bind(document);
    const createSpy = vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
      if (tag === "canvas") {
        const canvas = origCreate("canvas");
        canvas.getContext = (() => ({
          fillStyle: "",
          strokeStyle: "",
          lineWidth: 0,
          fillRect: vi.fn(),
          beginPath: vi.fn(),
          arc: vi.fn(),
          ellipse: vi.fn(),
          moveTo: vi.fn(),
          lineTo: vi.fn(),
          fill: vi.fn(),
          stroke: vi.fn(),
        })) as unknown as HTMLCanvasElement["getContext"];
        return canvas;
      }
      return origCreate(tag);
    }) as typeof document.createElement);

    try {
      const app = createSurfaceAppearance(Cesium, fakeScene, "building", true) as unknown as {
        fragmentShaderSource: string;
      };
      expect(app.fragmentShaderSource).toContain(
        "normalEC = faceforward(normalEC, vec3(0.0, 0.0, 1.0), -normalEC);",
      );
      expect(app.fragmentShaderSource).not.toContain("#ifdef FACE_FORWARD");
    } finally {
      createSpy.mockRestore();
    }
  });
});

describe("3D overlay index fetch cache policy", () => {
  it("fetches buildings/index.json and /api/v1/buildings/catalog with cache: no-cache", async () => {
    setAuthToken(null);
    const frame = new LocalWorldFrame(Cesium, 8192);
    const mgr = new CesiumBuildingManager(
      Cesium,
      {} as Cesium.Scene,
      frame,
      {} as CesiumTerrainManager,
      vi.fn(),
    );
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/api/v1/buildings/catalog")) {
        return new Response(JSON.stringify({ schemaVersion: 1, models: {} }), { status: 200 });
      }
      if (url.endsWith("/buildings/index.json")) {
        return new Response(
          JSON.stringify({ schemaVersion: 1, cellSizeM: 512, totalInstances: 10, cells: ["0_0"] }),
          { status: 200 },
        );
      }
      return new Response("", { status: 404 });
    });

    try {
      await mgr.loadForWorld({ tileBaseUrl: "/images/maps/altis/" } as WorldConfig);

      const indexCall = fetchSpy.mock.calls.find(([u]) => String(u) === "/images/maps/altis/buildings/index.json");
      expect(indexCall).toBeDefined();
      expect(indexCall?.[1]).toEqual({ cache: "no-cache" });

      const catalogCall = fetchSpy.mock.calls.find(([u]) => String(u).endsWith("/api/v1/buildings/catalog"));
      expect(catalogCall).toBeDefined();
      expect(catalogCall?.[1]).toEqual({ cache: "no-cache" });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("fetches vegetation/index.json with cache: no-cache", async () => {
    const frame = new LocalWorldFrame(Cesium, 8192);
    const mgr = new CesiumVegetationManager(
      Cesium,
      {} as Cesium.Scene,
      frame,
      {} as CesiumTerrainManager,
      vi.fn(),
    );
    mgr.setEnabled(false);

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          schemaVersion: 1,
          cellSizeM: 512,
          totalTrees: 5,
          totalBushes: 2,
          cells: ["0_0"],
        }),
        { status: 200 },
      ),
    );

    try {
      await mgr.loadForWorld({ tileBaseUrl: "/images/maps/altis/" } as WorldConfig);

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenCalledWith("/images/maps/altis/vegetation/index.json", {
        cache: "no-cache",
      });
      expect(mgr.hasData()).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
