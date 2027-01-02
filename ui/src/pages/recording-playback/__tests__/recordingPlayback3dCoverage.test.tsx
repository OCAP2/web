import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot } from "solid-js";
import { render, cleanup, screen } from "@solidjs/testing-library";
import { Router, Route } from "@solidjs/router";
import { I18nProvider } from "../../../hooks/useLocale";
import { CustomizeProvider } from "../../../hooks/useCustomize";
import { AuthProvider } from "../../../hooks/useAuth";
import { MockRenderer } from "../../../renderers/mockRenderer";
import { PlaybackEngine } from "../../../playback/engine";
import { MarkerManager } from "../../../playback/markerManager";
import { useRenderBridge } from "../useRenderBridge";
import {
  setLasersVisible,
  setModelYard3DEnabled,
  modelYard3DEnabled,
  setTrajectoryMode,
  setTransmissionsVisible,
  setExplosionsVisible,
} from "../viewOptions";
import { setLeftPanelVisible } from "../shortcuts";
import { setAuthToken } from "../../../data/apiClient";
import { FRAME_FOREVER, type MissionStructureDef } from "../../../data/types";
import type { GridCamera, LaserOverlay, Map3DOptions } from "../../../renderers/renderer.types";
import type { GridShare } from "../deepLink";
import { makeManifest, unitDef } from "./testHelpers";

let capturedOnApplySharedLink:
  | ((opts: { frame?: number; grid?: GridShare }) => void)
  | undefined;

let mockRendererInstance: MockRenderer & {
  supports3D: ReturnType<typeof vi.fn<() => boolean>>;
  is3DMode: ReturnType<typeof vi.fn<() => boolean>>;
  set3DMode: ReturnType<typeof vi.fn<(enabled: boolean) => void>>;
  restoreGridCamera: ReturnType<typeof vi.fn<(camera: GridCamera) => void>>;
  set3DOptions: ReturnType<typeof vi.fn<(opts: Partial<Map3DOptions>) => void>>;
  setLasers: ReturnType<typeof vi.fn<(lasers: readonly LaserOverlay[]) => void>>;
  setMissionStructures3D: ReturnType<typeof vi.fn<(structures: readonly MissionStructureDef[]) => void>>;
  setTerrainHideZones3D: ReturnType<typeof vi.fn<(zones: readonly import("../../../data/types").TerrainHideZoneDef[]) => void>>;
};

function make3DMockRenderer() {
  const r = new MockRenderer() as typeof mockRendererInstance;
  r.supports3D = vi.fn<() => boolean>(() => true);
  r.is3DMode = vi.fn<() => boolean>(() => false);
  r.set3DMode = vi.fn<(enabled: boolean) => void>();
  r.restoreGridCamera = vi.fn<(camera: GridCamera) => void>();
  r.set3DOptions = vi.fn<(opts: Partial<Map3DOptions>) => void>();
  r.setLasers = vi.fn<(lasers: readonly LaserOverlay[]) => void>();
  r.setMissionStructures3D = vi.fn<(structures: readonly MissionStructureDef[]) => void>();
  r.setTerrainHideZones3D = vi.fn<(zones: readonly import("../../../data/types").TerrainHideZoneDef[]) => void>();
  return r;
}

vi.mock("../../../renderers/leaflet/canvasLeafletRenderer", () => ({
  CanvasLeafletRenderer: vi.fn().mockImplementation(function () {
    mockRendererInstance = make3DMockRenderer();
    return mockRendererInstance;
  }),
}));

vi.mock("../../../renderers/leaflet/leafletRenderer", () => ({
  LeafletRenderer: vi.fn().mockImplementation(function () {
    mockRendererInstance = make3DMockRenderer();
    return mockRendererInstance;
  }),
}));

vi.mock("../components/Dev3DPanel", () => ({
  Dev3DPanel: (props: {
    onApplySharedLink?: (opts: { frame?: number; grid?: GridShare }) => void;
  }) => {
    capturedOnApplySharedLink = props.onApplySharedLink;
    return <div data-testid="dev-3d-panel-stub" />;
  },
}));

const mockLoadRecording = vi.fn();
vi.mock("../loadRecording", () => ({
  loadRecording: (...args: unknown[]) => mockLoadRecording(...args),
}));

import { RecordingPlayback } from "../RecordingPlayback";

function flush(): Promise<void> {
  return new Promise((resolve) => queueMicrotask(resolve));
}

describe("useRenderBridge 3D, structures, lasers, and fired-only observedWeapons", () => {
  afterEach(() => {
    setLasersVisible(true);
    setLeftPanelVisible(true);
    setTrajectoryMode("simple");
    setTransmissionsVisible(false);
    setExplosionsVisible(false);
    vi.restoreAllMocks();
  });

  it("triggers 3D snapshot loading, resolves fired-only weapons, syncs mission structures, and maps laser overlays", async () => {
    const renderer = make3DMockRenderer();
    renderer.is3DMode.mockReturnValue(true);
    const engine = new PlaybackEngine(renderer);
    const markerManager = new MarkerManager(renderer);

    const hasSnapSpy = vi.spyOn(engine, "hasPlayerSnapshots").mockReturnValue(true);
    const ensureSnapSpy = vi.spyOn(engine, "ensurePlayerSnapshots").mockResolvedValue(undefined);
    const structuresSpy = vi.spyOn(engine, "getMissionStructures").mockReturnValue([
      {
        id: 1,
        className: "Land_Bunker",
        model: "bunker.p3d",
        positionASL: [100, 100, 0],
        vectorDir: [0, 1, 0],
        vectorUp: [0, 0, 1],
        scale: 1,
        startFrame: 0,
        endFrame: FRAME_FOREVER,
      },
      {
        id: 2,
        className: "Land_Tent",
        model: "tent.p3d",
        positionASL: [200, 200, 0],
        vectorDir: [0, 1, 0],
        vectorUp: [0, 0, 1],
        scale: 1,
        startFrame: 0,
        endFrame: 2,
      },
      {
        id: 3,
        className: "Land_Wall",
        model: "wall.p3d",
        positionASL: [300, 300, 0],
        vectorDir: [0, 1, 0],
        vectorUp: [0, 0, 1],
        scale: 1,
        startFrame: 10,
        endFrame: 20,
      },
    ]);
    const hideZonesSpy = vi.spyOn(engine, "getTerrainHideZones").mockReturnValue([
      { frameNum: 0, pos: [100, 100], a: 5, b: 5, angle: 0, rect: false, filter: 15, hide: true },
      { frameNum: 10, pos: [200, 200], a: 8, b: 8, angle: 0, rect: false, filter: 4, hide: false },
    ]);
    const lasersSpy = vi.spyOn(engine, "getActiveLasersAt").mockReturnValue([
      {
        id: 1,
        sourcePos: [10, 20, 30],
        targetPos: [110, 120, 0],
        code: 1688,
        side: "WEST",
        emitterId: 1,
      },
      {
        id: 2,
        sourcePos: [50, 60, 10],
        targetPos: [150, 160, 0],
        code: 1711,
        emitterId: 2,
      },
      {
        id: 3,
        sourcePos: [0, 0, 10],
        targetPos: [200, 200, 0],
      },
    ]);

    const dispose = createRoot((d) => {
      useRenderBridge(engine, renderer, markerManager);
      return d;
    });

    try {
      engine.loadRecording(
        makeManifest(
          [
            unitDef({
              id: 1,
              name: "JTAC",
              isPlayer: true,
              positions: [
                { position: [100, 100, 0], direction: 0, alive: 1 },
                { position: [105, 100, 0], direction: 0, alive: 1 },
                { position: [110, 100, 0], direction: 0, alive: 1 },
              ],
            }),
            unitDef({
              id: 2,
              name: "Spotter",
              isPlayer: false,
              startFrame: 5,
              endFrame: 10,
              positions: [{ position: [50, 60, 0], direction: 0, alive: 1 }],
            }),
          ],
          [],
          10,
        ),
      );
      const u1 = engine.entityManager.getEntity(1) as unknown as {
        getObservedFiredWeapons: () => string[];
        roleAtFrame: (frame: number) => string;
        role: string;
      };
      u1.role = "Rifleman";
      vi.spyOn(u1, "roleAtFrame").mockReturnValue("");
      const firedSpy = vi.spyOn(u1, "getObservedFiredWeapons").mockReturnValue(["LMG_Mk200_F"]);
      const updateMarkerSpy = vi.spyOn(renderer, "updateEntityMarker");

      engine.seekTo(2);
      await flush();

      expect(hasSnapSpy).toHaveBeenCalledWith(1);
      expect(ensureSnapSpy).toHaveBeenCalledWith(1);
      expect(firedSpy).toHaveBeenCalled();
      expect(updateMarkerSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ name: "JTAC", weaponKind: "mg" }),
      );

      expect(structuresSpy).toHaveBeenCalled();
      expect(renderer.setMissionStructures3D).toHaveBeenLastCalledWith([
        expect.objectContaining({ id: 1 }),
      ]);
      expect(hideZonesSpy).toHaveBeenCalled();
      expect(renderer.setTerrainHideZones3D).toHaveBeenLastCalledWith([
        expect.objectContaining({ frameNum: 0, filter: 15 }),
      ]);

      expect(lasersSpy).toHaveBeenCalledWith(2);
      const laserCalls = renderer.setLasers.mock.calls;
      const lastLasers = laserCalls[laserCalls.length - 1][0];
      expect(lastLasers).toHaveLength(3);
      expect(lastLasers[0].emitterName).toBe("JTAC");
      expect(lastLasers[0].label).toContain("1688");
      expect(lastLasers[1].emitterName).toBe("Spotter");
      expect(lastLasers[2].emitterName).toBeUndefined();

      // Turning lasers off clears them
      setLasersVisible(false);
      await flush();
      expect(renderer.setLasers).toHaveBeenLastCalledWith([]);

      // Turning lasers on with no active lasers also clears them
      lasersSpy.mockReturnValue([]);
      setLasersVisible(true);
      await flush();
      expect(renderer.setLasers).toHaveBeenLastCalledWith([]);
    } finally {
      dispose();
    }
  });

  it("covers explosion without outer ring, transmission without speaker radio snapshot, and advanced firedMeta magazine-only fallback", async () => {
    const renderer = make3DMockRenderer();
    (renderer as unknown as { supportsAnimatedLines: boolean }).supportsAnimatedLines = true;
    const engine = new PlaybackEngine(renderer);
    const markerManager = new MarkerManager(renderer);

    vi.spyOn(engine, "getMunitionsCatalog").mockReturnValue({
      version: 1,
      features: { ballistics: true, explosions: false, weapons: false },
      weapons: {},
      magazines: {
        "30Rnd_65x39_caseless_mag": { speedMps: 820, airFriction: -0.001 },
      },
      resolveBallistic: () => undefined,
      resolveWeapon: () => undefined,
    } as unknown as ReturnType<typeof engine.getMunitionsCatalog>);
    vi.spyOn(engine.eventManager, "getActiveExplosions").mockReturnValue([
      { id: 77, frameNum: 1, position: [100, 100], radius: 10, outerRadius: 10, label: "Grenade" },
    ] as unknown as ReturnType<typeof engine.eventManager.getActiveExplosions>);
    vi.spyOn(engine.eventManager, "getRadioTransmissions").mockReturnValue([
      { frameNum: 1, payload: { type: "start", unitId: 1, frequency: 50, channel: 1 } },
      { frameNum: 3, payload: { type: "stop", unitId: 1, frequency: 50, channel: 1 } },
    ] as unknown as ReturnType<typeof engine.eventManager.getRadioTransmissions>);
    vi.spyOn(engine.eventManager, "getPlayerSnapshotUnitIds").mockReturnValue([2]);
    vi.spyOn(engine.eventManager, "getLatestPlayerSnapshot").mockImplementation((unitId, kind) => {
      if (unitId === 1 && kind === "inventorySnapshot") {
        return {
          frameNum: 1,
          payload: {
            primary: { weapon: "arifle_MX_F", magazine: "30Rnd_65x39_caseless_mag" },
          },
        } as never;
      }
      if (unitId === 2 && kind === "radioSnapshot") {
        return {
          frameNum: 1,
          payload: {
            radios: [{ mod: "TFAR", class: "TFAR_anprc152", active: true, frequency: 50, channel: 1, rangeMeters: 5000 }],
          },
        } as never;
      }
      return undefined;
    });

    const addLineSpy = vi.spyOn(renderer, "addLine");
    const createBriefingSpy = vi.spyOn(renderer, "createBriefingMarker");
    setExplosionsVisible(true);
    setTransmissionsVisible(true);
    setTrajectoryMode("advanced");

    const dispose = createRoot((d) => {
      useRenderBridge(engine, renderer, markerManager);
      return d;
    });

    try {
      engine.loadRecording(
        makeManifest(
          [
            unitDef({
              id: 1,
              name: "Speaker",
              isPlayer: true,
              framesFired: [
                [1, [200, 100, 0]],
                [1, [220, 100, 0]],
              ],
              positions: [
                { position: [100, 100, 0], direction: 0, alive: 1 },
                { position: [100, 100, 0], direction: 0, alive: 1 },
              ],
            }),
            unitDef({
              id: 2,
              name: "Listener",
              isPlayer: true,
              positions: [
                { position: [150, 100, 0], direction: 0, alive: 1 },
                { position: [150, 100, 0], direction: 0, alive: 1 },
              ],
            }),
          ],
          [],
          5,
        ),
      );
      const speaker = engine.entityManager.getEntity(1) as unknown as {
        firedMetaOnFrame: (f: number) => Array<{ weapon?: string; magazine?: string }> | undefined;
      };
      vi.spyOn(speaker, "firedMetaOnFrame").mockReturnValue([
        { magazine: "30Rnd_65x39_caseless_mag" },
        {},
      ]);

      engine.seekTo(1);
      await flush();

      // Explosion created only inner circle (no outerCircle since outerRadius === radius)
      expect(createBriefingSpy).toHaveBeenCalledTimes(1);
      // Fired lines emitted for both shots (magazine-only metadata + inventory magazineClass fallback)
      expect(addLineSpy).toHaveBeenCalled();
    } finally {
      dispose();
    }
  });
});

describe("RecordingPlayback 3D URL params and Dev3DPanel shared link callback", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    capturedOnApplySharedLink = undefined;
    setModelYard3DEnabled(false);
    originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes("/api/v1/operations/")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              id: 42,
              world_name: "Altis",
              mission_name: "Op Test",
              mission_duration: 600,
              filename: "test-42",
              date: "2024-01-15",
              storageFormat: "json",
            }),
        });
      }
      if (url.includes("/api/v1/customize")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({}),
        });
      }
      return Promise.resolve({ ok: false, status: 404, statusText: "Not Found" });
    });

    mockLoadRecording.mockResolvedValue({
      worldConfig: {
        worldName: "Altis",
        worldSize: 8192,
        maxZoom: 6,
        minZoom: 0,
      },
      missionName: "Op Test",
      recordingId: "42",
      recordingFilename: "test-42",
      extensionVersion: "1.0.0",
      addonVersion: "2.0.0",
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    globalThis.fetch = originalFetch;
    setAuthToken(null);
    setModelYard3DEnabled(false);
    setLeftPanelVisible(true);
    window.history.pushState({}, "", "/");
  });

  function renderAt(path: string) {
    window.history.pushState({}, "", path);
    return render(() => (
      <Router
        root={(p) => (
          <I18nProvider locale="en">
            <CustomizeProvider>
              <AuthProvider>{p.children}</AuthProvider>
            </CustomizeProvider>
          </I18nProvider>
        )}
      >
        <Route path="/recording/:id/:name" component={RecordingPlayback} />
      </Router>
    ));
  }

  it("applies URL style, preset3d, and yard params once map styles are ready", async () => {
    renderAt("/recording/42/test-42?style=sat&yard=1");

    await vi.waitFor(() => {
      expect(screen.getByTestId("loading-screen").style.opacity).toBe("0");
    });

    const setMapStyleSpy = vi.spyOn(mockRendererInstance, "setMapStyle");
    // Trigger mapStyles signal on MockRenderer
    (
      mockRendererInstance as unknown as {
        _setMapStyles: (s: Array<{ label: string; available: boolean }>) => void;
      }
    )._setMapStyles?.([
      { label: "Topo", available: true },
      { label: "Satellite", available: true },
    ]);

    await vi.waitFor(() => {
      expect(setMapStyleSpy).toHaveBeenCalledWith(1);
    });
    expect(modelYard3DEnabled()).toBe(true);
    expect(mockRendererInstance.set3DMode).toHaveBeenCalledWith(true);
  });

  it("applies shared links from Dev3DPanel both with and without a 3D camera", async () => {
    renderAt("/recording/42/test-42");

    await vi.waitFor(() => {
      expect(screen.getByTestId("loading-screen").style.opacity).toBe("0");
    });
    expect(capturedOnApplySharedLink).toBeDefined();

    const setLayerSpy = vi.spyOn(mockRendererInstance, "setLayerVisible");
    const setGridSpy = vi.spyOn(mockRendererInstance, "setSelectedGrid");

    // With grid and NO camera -> fits bounds
    capturedOnApplySharedLink!({
      frame: 5,
      grid: { cell: { x: 1000, y: 2000, size: 1000 } },
    });
    expect(setLayerSpy).toHaveBeenCalledWith("grid", true);
    expect(setGridSpy).toHaveBeenCalledWith({ x: 1000, y: 2000, size: 1000 }, true);

    // With grid AND camera -> skips fitBounds and calls restoreGridCamera
    const cam = { x: 1500, y: 2500, zoom: 14, bearing: 10, pitch: 45, style: 0 };
    capturedOnApplySharedLink!({
      grid: { cell: { x: 1000, y: 2000, size: 1000 }, camera: cam },
    });
    expect(setGridSpy).toHaveBeenLastCalledWith({ x: 1000, y: 2000, size: 1000 }, false);
    expect(mockRendererInstance.restoreGridCamera).toHaveBeenCalledWith(cam);
  });

  it("restores a deep-linked grid cell with no frame and no range", async () => {
    const setLayerSpy = vi.spyOn(MockRenderer.prototype, "setLayerVisible");
    const setGridSpy = vi.spyOn(MockRenderer.prototype, "setSelectedGrid");
    renderAt("/recording/42/test-42?grid=1000,2000,1000");

    await vi.waitFor(() => {
      expect(screen.getByTestId("loading-screen").style.opacity).toBe("0");
    });
    expect(setLayerSpy).toHaveBeenCalledWith("grid", true);
    expect(setGridSpy).toHaveBeenCalledWith({ x: 1000, y: 2000, size: 1000 }, true);
  });
});
