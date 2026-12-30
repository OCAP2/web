import { createSignal } from "solid-js";
import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent } from "@solidjs/testing-library";
import { ViewSettings } from "../components/ViewSettings";
import type { TimeMode } from "../../../playback/time";
import type { WorldConfig } from "../../../data/types";
import type { Manifest } from "../../../data/types";
import {
  createTestEngine,
  TestProviders,
  makeManifest,
} from "./testHelpers";
import {
  altitude3DEnabled,
  constructionLabelsVisible,
  explosionsVisible,
  firelines3DEnabled,
  setAltitude3DEnabled,
  setConstructionLabelsVisible,
  setExplosionsVisible,
  setFirelines3DEnabled,
  setSky3DEnabled,
  setTerrain3DEnabled,
  setTerrain3DExaggeration,
  setTerrainQuality,
  setTrajectoryMode,
  setTransmissionsVisible,
  sky3DEnabled,
  terrain3DEnabled,
  terrain3DExaggeration,
  terrainQualityFor,
  trajectoryMode,
  transmissionsVisible,
} from "../viewOptions";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderViewSettings(overrides?: {
  manifest?: Manifest;
  worldConfig?: WorldConfig | undefined;
}) {
  const { engine, renderer } = createTestEngine();
  engine.loadRecording(overrides?.manifest ?? makeManifest([], [], 200));

  const [timeMode, setTimeMode] = createSignal<TimeMode>("elapsed");
  const onTimeMode = vi.fn((mode: TimeMode) => setTimeMode(mode));
  const [worldConfig] = createSignal<WorldConfig | undefined>(
    overrides?.worldConfig,
  );

  const result = render(() => (
    <TestProviders engine={engine} renderer={renderer}>
      <ViewSettings
        timeMode={timeMode}
        onTimeMode={onTimeMode}
        worldConfig={worldConfig}
      />
    </TestProviders>
  ));

  return { engine, renderer, onTimeMode, ...result };
}

function openPanel() {
  const btn = screen.getByTitle("View Settings");
  fireEvent.click(btn);
}

describe("ViewSettings - panel", () => {
  it("opens on click and shows sections", () => {
    renderViewSettings();

    // Panel should be closed initially
    expect(screen.queryByText("MAP LAYERS")).toBeNull();

    openPanel();

    expect(screen.getByTestId("view-settings-panel")).toBeTruthy();
    // All sections visible
    expect(screen.getByText("MAP LAYERS")).toBeTruthy();
    expect(screen.getByText("BULLET TRAJECTORIES")).toBeTruthy();
    expect(screen.getByText("TIME FORMAT")).toBeTruthy();
    expect(screen.getByText("UNIT LABELS")).toBeTruthy();
    expect(screen.getByText("MARKERS")).toBeTruthy();
  });

  it("closes on second click", () => {
    renderViewSettings();
    openPanel();
    expect(screen.getByText("MAP LAYERS")).toBeTruthy();

    // Click again to close
    fireEvent.click(screen.getByTitle("View Settings"));
    expect(screen.queryByText("MAP LAYERS")).toBeNull();
  });

  it("closes when clicking outside", () => {
    renderViewSettings();
    openPanel();
    expect(screen.getByText("MAP LAYERS")).toBeTruthy();

    fireEvent(document, new MouseEvent("pointerdown", { bubbles: true }));
    expect(screen.queryByText("MAP LAYERS")).toBeNull();
  });
});

describe("ViewSettings - map layers", () => {
  it("shows base layer items", () => {
    renderViewSettings();
    openPanel();

    expect(screen.getByText("Units & vehicles")).toBeTruthy();
    expect(screen.getByText("Side markers")).toBeTruthy();
    expect(screen.getByText("Projectiles")).toBeTruthy();
    expect(screen.getByText("Coordinate grid")).toBeTruthy();
  });

  it("toggles a layer via renderer.setLayerVisible", () => {
    const { renderer } = renderViewSettings();
    const spy = vi.spyOn(renderer, "setLayerVisible");
    openPanel();

    fireEvent.click(screen.getByText("Units & vehicles"));
    expect(spy).toHaveBeenCalledWith("entities", false);

    fireEvent.click(screen.getByText("Units & vehicles"));
    expect(spy).toHaveBeenCalledWith("entities", true);
  });

  it("shows MapLibre-specific layers when worldConfig has maplibre", () => {
    renderViewSettings({
      worldConfig: {
        worldName: "Altis",
        worldSize: 30720,
        imageSize: 30720,
        maxZoom: 18,
        minZoom: 10,
        maplibre: true,
      },
    });
    openPanel();

    expect(screen.getByText("Map icons")).toBeTruthy();
    expect(screen.getByText("3D Buildings")).toBeTruthy();
  });
});

describe("ViewSettings - projectile labels", () => {
  it("shows the projectile labels checkbox (checked by default)", () => {
    const { renderer } = renderViewSettings();
    openPanel();

    expect(screen.getByText("Projectile labels")).toBeTruthy();
    expect(renderer.projectileLabelsVisible()).toBe(true);
  });

  it("toggles projectile labels via renderer.setProjectileLabelsVisible", () => {
    const { renderer } = renderViewSettings();
    const spy = vi.spyOn(renderer, "setProjectileLabelsVisible");
    openPanel();

    fireEvent.click(screen.getByText("Projectile labels"));
    expect(spy).toHaveBeenCalledWith(false);

    fireEvent.click(screen.getByText("Projectile labels"));
    expect(spy).toHaveBeenCalledWith(true);
  });
});

describe("ViewSettings - fortification labels", () => {
  afterEach(() => setConstructionLabelsVisible(true));

  it("toggles fortification labels (shown by default)", () => {
    renderViewSettings();
    openPanel();

    expect(constructionLabelsVisible()).toBe(true);
    fireEvent.click(screen.getByText("Fortification labels"));
    expect(constructionLabelsVisible()).toBe(false);
    fireEvent.click(screen.getByText("Fortification labels"));
    expect(constructionLabelsVisible()).toBe(true);
  });
});

describe("ViewSettings - radio transmissions", () => {
  afterEach(() => setTransmissionsVisible(false));

  it("toggles transmissions (hidden by default)", () => {
    renderViewSettings();
    openPanel();

    expect(transmissionsVisible()).toBe(false);
    fireEvent.click(screen.getByText("Radio transmissions"));
    expect(transmissionsVisible()).toBe(true);
    fireEvent.click(screen.getByText("Radio transmissions"));
    expect(transmissionsVisible()).toBe(false);
  });
});

describe("ViewSettings - time format", () => {
  it("selects a time mode and calls onTimeMode", () => {
    const manifest = makeManifest([], [], 200);
    manifest.times = [
      {
        frameNum: 0,
        systemTimeUtc: "2024-01-15T12:00:00",
        date: "2035-06-10T05:30:00",
        timeMultiplier: 1,
      },
    ];
    const { onTimeMode } = renderViewSettings({ manifest });
    openPanel();

    fireEvent.click(screen.getByText("In-Game World Time"));
    expect(onTimeMode).toHaveBeenCalledWith("mission");
  });

  it("disables 'system' time mode when no times array", () => {
    renderViewSettings();
    openPanel();

    const systemOption = screen.getByText("Server Time UTC").closest("button")! as HTMLButtonElement;
    expect(systemOption.disabled).toBe(true);
  });

  it("disables 'mission' time mode when no missionDate", () => {
    renderViewSettings();
    openPanel();

    const missionOption = screen.getByText("In-Game World Time").closest("button")! as HTMLButtonElement;
    expect(missionOption.disabled).toBe(true);
  });

  it("enables 'system' time mode when times array is populated", () => {
    const manifest = makeManifest([], [], 200);
    manifest.times = [
      { frameNum: 0, systemTimeUtc: "2024-01-15T12:00:00" },
      { frameNum: 100, systemTimeUtc: "2024-01-15T12:01:40" },
    ];
    renderViewSettings({ manifest });
    openPanel();

    const systemOption = screen.getByText("Server Time UTC").closest("button")! as HTMLButtonElement;
    expect(systemOption.disabled).toBe(false);
  });

  it("enables 'mission' time mode when missionDate is present", () => {
    const manifest = makeManifest([], [], 200);
    manifest.times = [
      {
        frameNum: 0,
        systemTimeUtc: "2024-01-15T12:00:00",
        date: "2035-06-10T05:30:00",
        timeMultiplier: 1,
      },
    ];
    renderViewSettings({ manifest });
    openPanel();

    const missionOption = screen.getByText("In-Game World Time").closest("button")! as HTMLButtonElement;
    expect(missionOption.disabled).toBe(false);
  });

  it("'elapsed' mode is always available", () => {
    renderViewSettings();
    openPanel();

    const elapsedOption = screen.getByText("Recording Time Elapsed").closest("button")! as HTMLButtonElement;
    expect(elapsedOption.disabled).toBe(false);
  });
});

describe("ViewSettings - unit labels", () => {
  it("selects 'All Names' and calls renderer.setNameDisplayMode", () => {
    const { renderer } = renderViewSettings();
    const spy = vi.spyOn(renderer, "setNameDisplayMode");
    openPanel();

    fireEvent.click(screen.getByText("All Names"));
    expect(spy).toHaveBeenCalledWith("all");
  });

  it("selects 'Hide All' and calls renderer.setNameDisplayMode", () => {
    const { renderer } = renderViewSettings();
    const spy = vi.spyOn(renderer, "setNameDisplayMode");
    openPanel();

    fireEvent.click(screen.getByText("Hide All"));
    expect(spy).toHaveBeenCalledWith("none");
  });
});

describe("ViewSettings - markers", () => {
  it("selects 'Markers only' and calls renderer.setMarkerDisplayMode", () => {
    const { renderer } = renderViewSettings();
    const spy = vi.spyOn(renderer, "setMarkerDisplayMode");
    openPanel();

    fireEvent.click(screen.getByText("Markers only"));
    expect(spy).toHaveBeenCalledWith("noLabels");
  });

  it("selects 'Hide markers' and calls renderer.setMarkerDisplayMode", () => {
    const { renderer } = renderViewSettings();
    const spy = vi.spyOn(renderer, "setMarkerDisplayMode");
    openPanel();

    fireEvent.click(screen.getByText("Hide markers"));
    expect(spy).toHaveBeenCalledWith("none");
  });

  it("toggles death heatmap and selects trail modes, closing on outside pointerdown", () => {
    renderViewSettings();
    openPanel();
    fireEvent.click(screen.getByText("Death heatmap"));
    fireEvent.click(screen.getByText("Trail for followed unit"));
    fireEvent.click(screen.getByText("Trails for all players"));
    fireEvent.click(screen.getByText("No movement trails"));
    fireEvent.click(screen.getByText("Death heatmap"));
    fireEvent.pointerDown(document.body);
    expect(screen.queryByText("Death heatmap")).toBeNull();
  });
});

describe("ViewSettings - trajectories and explosions", () => {
  afterEach(() => {
    setTrajectoryMode("advanced");
    setExplosionsVisible(true);
  });

  it("defaults to Advanced trajectories and toggles between Advanced and Simple", () => {
    renderViewSettings();
    openPanel();

    expect(trajectoryMode()).toBe("advanced");
    fireEvent.click(screen.getByText("Simple (instant lines)"));
    expect(trajectoryMode()).toBe("simple");

    fireEvent.click(screen.getByText("Advanced (ballistic)"));
    expect(trajectoryMode()).toBe("advanced");
  });

  it("toggles explosion blast radii overlay", () => {
    renderViewSettings();
    openPanel();

    expect(explosionsVisible()).toBe(true);
    fireEvent.click(screen.getByText("Explosion blast radii"));
    expect(explosionsVisible()).toBe(false);
    fireEvent.click(screen.getByText("Explosion blast radii"));
    expect(explosionsVisible()).toBe(true);
  });

  it("keeps recorded explosions toggle visible when catalog explosives are disabled, while disabling advanced ballistics when ballistics are disabled", () => {
    const { engine } = renderViewSettings();
    engine.setMunitionsCatalog({
      schemaVersion: 1,
      features: { explosives: false, ballistics: false },
      sourceCount: 0,
      munitionCount: 0,
      munitions: [],
    });
    openPanel();

    expect(screen.getByText("Explosion blast radii")).toBeTruthy();
    const advBtn = screen.getByText("Advanced (ballistic)").closest("button")!;
    expect(advBtn.disabled).toBe(true);
  });

  it("disables Advanced trajectories when the renderer does not support animated lines (DOM mode)", () => {
    const { renderer } = renderViewSettings();
    (renderer as any).supportsAnimatedLines = false;
    openPanel();

    const advBtn = screen.getByText("Advanced (ballistic)").closest("button")!;
    expect(advBtn.disabled).toBe(true);
  });
});

describe("ViewSettings - 3D view options", () => {
  afterEach(() => {
    setTerrain3DEnabled(true);
    setTerrain3DExaggeration(1);
    setTerrainQuality("high");
    setSky3DEnabled(true);
    setAltitude3DEnabled(true);
    setFirelines3DEnabled(true);
    localStorage.clear();
  });

  it("hides 3D view settings when the renderer does not support 3D (e.g. DOM mode)", () => {
    renderViewSettings({
      worldConfig: {
        worldName: "Altis",
        worldSize: 30720,
        imageSize: 30720,
        maxZoom: 18,
        minZoom: 10,
        maplibre: true,
        hasHeightmap: true,
      },
    });
    openPanel();

    expect(screen.queryByText("3D VIEW")).toBeNull();
  });

  it("toggles 3D mode, terrain, sky, altitude, firelines, quality, and exaggeration", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(makeManifest([], [], 200));
    const [active3D, setActive3D] = createSignal(false);
    const set3DMode = vi.fn(setActive3D);
    Object.assign(renderer, {
      supports3D: () => true,
      is3DMode: active3D,
      set3DMode,
    });
    const worldConfig: WorldConfig = {
      worldName: "Altis",
      worldSize: 30720,
      imageSize: 30720,
      maxZoom: 18,
      minZoom: 10,
      maplibre: true,
      hasHeightmap: true,
      terrainQualities: ["low", "high"],
    };

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <ViewSettings timeMode={() => "elapsed"} onTimeMode={() => {}} worldConfig={() => worldConfig} />
      </TestProviders>
    ));
    openPanel();

    fireEvent.click(screen.getByText("3D Map Mode"));
    expect(set3DMode).toHaveBeenCalledWith(true);
    fireEvent.click(screen.getByText("3D Map Mode"));
    expect(set3DMode).toHaveBeenCalledWith(false);

    fireEvent.click(screen.getByText("3D Sky & Atmosphere"));
    expect(sky3DEnabled()).toBe(false);
    fireEvent.click(screen.getByText("3D Unit Altitude & Drop-Lines"));
    expect(altitude3DEnabled()).toBe(false);
    fireEvent.click(screen.getByText("3D Shot Lines"));
    expect(firelines3DEnabled()).toBe(false);

    fireEvent.click(screen.getByTestId("terrain-quality-low"));
    expect(terrainQualityFor(worldConfig)).toBe("low");
    fireEvent.click(screen.getByTestId("terrain-quality-high"));
    expect(terrainQualityFor(worldConfig)).toBe("high");

    fireEvent.click(screen.getByText("1.5x"));
    expect(terrain3DExaggeration()).toBe(1.5);
    fireEvent.click(screen.getByText("2x"));
    expect(terrain3DExaggeration()).toBe(2);

    fireEvent.click(screen.getByText("3D Terrain Elevation"));
    expect(terrain3DEnabled()).toBe(false);
    expect(screen.queryByText("1.5x")).toBeNull();
  });

  it("disables terrain and hides quality/exaggeration when heightmap and high quality are absent", () => {
    const { engine, renderer } = createTestEngine();
    engine.loadRecording(makeManifest([], [], 200));
    Object.assign(renderer, { supports3D: () => true, is3DMode: () => false });
    const worldConfig: WorldConfig = {
      worldName: "Flat",
      worldSize: 4096,
      imageSize: 4096,
      maxZoom: 18,
      minZoom: 10,
      maplibre: true,
      hasHeightmap: false,
    };

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <ViewSettings timeMode={() => "elapsed"} onTimeMode={() => {}} worldConfig={() => worldConfig} />
      </TestProviders>
    ));
    openPanel();

    const terrainBtn = screen.getByText("3D Terrain Elevation").closest("button") as HTMLButtonElement;
    expect(terrainBtn.disabled).toBe(true);
    expect(screen.queryByTestId("terrain-quality-high")).toBeNull();
    expect(screen.queryByText("2x")).toBeNull();
  });
});
