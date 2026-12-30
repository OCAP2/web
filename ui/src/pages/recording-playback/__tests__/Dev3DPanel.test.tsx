import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { Dev3DPanel, parseLocalComparisonUrl } from "../components/Dev3DPanel";
import { createTestEngine, TestProviders } from "./testHelpers";
import type { Map3DDiagnostics } from "../../../renderers/renderer.types";
import type { WorldConfig } from "../../../data/types";
import {
  active3DPreset,
  apply3DPreset,
  buildingModels3DEnabled,
  labels3DEnabled,
  modelYard3DEnabled,
  occludeIcons3DEnabled,
  setBuildingModels3DEnabled,
  setLabels3DEnabled,
  setModelYard3DEnabled,
  setOccludeIcons3DEnabled,
  setTerrainOnlyPicking3DEnabled,
  setTerrainWireframe3DEnabled,
  setTextures3DEnabled,
  setUnitModels3DEnabled,
  setVegetationModels3DEnabled,
  terrainOnlyPicking3DEnabled,
  terrainWireframe3DEnabled,
  textures3DEnabled,
  unitModels3DEnabled,
  vegetationModels3DEnabled,
} from "../viewOptions";

function resetViewOptions(): void {
  apply3DPreset("cesium-models");
  setUnitModels3DEnabled(true);
  setBuildingModels3DEnabled(true);
  setVegetationModels3DEnabled(true);
  setTextures3DEnabled(true);
  setLabels3DEnabled(true);
  setTerrainWireframe3DEnabled(false);
  setTerrainOnlyPicking3DEnabled(false);
  setOccludeIcons3DEnabled(false);
  setModelYard3DEnabled(false);
}

beforeEach(() => {
  window.history.replaceState(null, "", "/");
  localStorage.clear();
  resetViewOptions();
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
  localStorage.clear();
  resetViewOptions();
});

describe("parseLocalComparisonUrl", () => {
  it("rejects empty, invalid, parameterless, and out-of-bounds URLs", () => {
    expect(parseLocalComparisonUrl("   ", "op_a", 8192)).toEqual({
      status: "Paste a share URL first.",
      ok: false,
    });
    expect(parseLocalComparisonUrl("http://[::1", "op_a", 8192)).toEqual({
      status: "Invalid URL format.",
      ok: false,
    });
    expect(parseLocalComparisonUrl("https://example.invalid/recording/1/op_a", "op_a", 8192)).toEqual({
      status: "No t=, grid=, or cam3d= parameters found.",
      ok: false,
    });
    expect(parseLocalComparisonUrl("?grid=9000,100,100", "op_a", 8192)).toEqual({
      status: "Shared grid lies outside current world bounds.",
      ok: false,
    });
    expect(parseLocalComparisonUrl("?grid=100,9000,100", "op_a", 8192)).toEqual({
      status: "Shared grid lies outside current world bounds.",
      ok: false,
    });
  });

  it("parses relative and absolute URLs for frame, grid, cam3d, and filename mismatch", () => {
    const tOnly = parseLocalComparisonUrl("?t=450", "op_a", 8192);
    expect(tOnly).toEqual({ frame: 450, grid: undefined, status: "Synced t=450", ok: true });

    const gridOnly = parseLocalComparisonUrl("/recording/1/op_a?grid=1000,2000,100", "op_a", 8192);
    expect(gridOnly.ok).toBe(true);
    expect(gridOnly.status).toBe("Synced t=current + grid (1000, 2000)");

    const gridWithFrame = parseLocalComparisonUrl("?t=120&grid=1000,2000,100", "op_a", 8192);
    expect(gridWithFrame.ok).toBe(true);
    expect(gridWithFrame.status).toBe("Synced t=120 + grid (1000, 2000)");

    const camNoFrame = parseLocalComparisonUrl(
      "http://example.invalid/recording/1/op_a?grid=1000,2000,100&cam3d=1010,2020,16,30,50,1",
      "op_a",
      8192,
    );
    expect(camNoFrame.ok).toBe(true);
    expect(camNoFrame.status).toBe("Synced t=current + 3D camera (1010, 2020)");

    const mismatch = parseLocalComparisonUrl(
      "https://example.invalid/recording/1/other%20op?t=99",
      "op_a",
      8192,
    );
    expect(mismatch.ok).toBe(true);
    expect(mismatch.status).toBe(
      "Applied params (warning: URL is for other op, loaded is op_a)",
    );
  });
});

describe("Dev3DPanel", () => {
  function mountPanel(opts?: {
    supports3D?: boolean;
    initial3D?: boolean;
    diagnostics?: Map3DDiagnostics | null;
    worldConfig?: WorldConfig;
    filename?: string | null;
  }) {
    const { engine, renderer } = createTestEngine();
    const [is3D, setIs3D] = createSignal(opts?.initial3D ?? false);
    const [diag, setDiag] = createSignal<Map3DDiagnostics | null>(opts?.diagnostics ?? null);
    const set3DMode = vi.fn((next: boolean) => setIs3D(next));
    const onApplySharedLink = vi.fn();

    Object.assign(renderer, {
      supports3D: () => opts?.supports3D ?? true,
      is3DMode: is3D,
      set3DMode,
      get3DDiagnostics: diag,
    });

    const result = render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <Dev3DPanel
          worldConfig={() => opts?.worldConfig}
          recordingFilename={() => opts?.filename ?? null}
          onApplySharedLink={onApplySharedLink}
        />
      </TestProviders>
    ));

    return { ...result, setIs3D, setDiag, set3DMode, onApplySharedLink };
  }

  it("stays hidden when 3D is unsupported or lab flag is not enabled", () => {
    window.history.replaceState(null, "", "/?dev3d=1");
    const unsupported = mountPanel({ supports3D: false });
    expect(screen.queryByTestId("dev-3d-panel")).toBeNull();
    unsupported.unmount();

    window.history.replaceState(null, "", "/");
    const noFlag = mountPanel({ supports3D: true });
    expect(screen.queryByTestId("dev-3d-panel")).toBeNull();
    noFlag.unmount();

    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage blocked");
    });
    const blockedStorage = mountPanel({ supports3D: true });
    expect(screen.queryByTestId("dev-3d-panel")).toBeNull();
    blockedStorage.unmount();

    // Hide cleanly when window becomes undefined during reactive re-evaluation.
    const { engine, renderer } = createTestEngine();
    const [supports3D, setSupports3D] = createSignal(false);
    Object.assign(renderer, { supports3D });
    const winLess = render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <Dev3DPanel
          worldConfig={() => undefined}
          recordingFilename={() => null}
          onApplySharedLink={vi.fn()}
        />
      </TestProviders>
    ));
    vi.stubGlobal("window", undefined);
    setSupports3D(true);
    expect(screen.queryByTestId("dev-3d-panel")).toBeNull();
    vi.unstubAllGlobals();
    winLess.unmount();
  });

  it("shows when enabled via ?yard or localStorage and toggles open/closed", () => {
    window.history.replaceState(null, "", "/?yard=1");
    const yard = mountPanel({ initial3D: false });
    const toggle = screen.getByTestId("dev-3d-toggle");
    expect(toggle.textContent).toContain("(2D)");
    expect(screen.queryByText("3D Comparison Presets")).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByText("3D Comparison Presets")).toBeTruthy();
    expect(screen.getByText("2D")).toBeTruthy();
    fireEvent.click(toggle);
    expect(screen.queryByText("3D Comparison Presets")).toBeNull();
    yard.unmount();

    window.history.replaceState(null, "", "/");
    localStorage.setItem("ocap-3d-lab", "true");
    const ls = mountPanel({ initial3D: true });
    expect(screen.getByTestId("dev-3d-toggle").textContent).toContain("(cesium-models)");
    ls.unmount();
  });

  it("auto-opens on ?preset3d, switches presets, and toggles all checkboxes", () => {
    window.history.replaceState(null, "", "/?preset3d=cesium-base");
    const { set3DMode } = mountPanel({ initial3D: false });
    expect(screen.getByText("3D Comparison Presets")).toBeTruthy();

    // Selecting cesium-base enables 3D when currently 2D.
    fireEvent.click(screen.getByTestId("preset-cesium-base"));
    expect(active3DPreset()).toBe("cesium-base");
    expect(set3DMode).toHaveBeenCalledTimes(1);
    expect(set3DMode).toHaveBeenLastCalledWith(true);
    expect(screen.getByText("3D ON")).toBeTruthy();

    // Selecting cesium-models while already 3D does not call set3DMode again.
    fireEvent.click(screen.getByTestId("preset-cesium-models"));
    expect(active3DPreset()).toBe("cesium-models");
    expect(set3DMode).toHaveBeenCalledTimes(1);

    // Toggle every switch checkbox.
    const toggles: Array<[string, () => boolean]> = [
      ["Unit 3D models", unitModels3DEnabled],
      ["Building roof models", buildingModels3DEnabled],
      ["Trees & bushes", vegetationModels3DEnabled],
      ["3D surface textures", textures3DEnabled],
      ["Unit & marker labels", labels3DEnabled],
      ["Terrain wireframe", terrainWireframe3DEnabled],
      ["Terrain-only picking", terrainOnlyPicking3DEnabled],
      ["Occlude icons behind terrain", occludeIcons3DEnabled],
    ];
    for (const [label, getter] of toggles) {
      const before = getter();
      const checkbox = screen.getByLabelText(label) as HTMLInputElement;
      fireEvent.click(checkbox);
      expect(getter()).toBe(!before);
    }

    // Switch back to cesium-base, then enable model yard -> auto-switches to cesium-models.
    fireEvent.click(screen.getByTestId("preset-cesium-base"));
    expect(active3DPreset()).toBe("cesium-base");
    const yardCb = screen.getByLabelText("Local model yard (airfield)") as HTMLInputElement;
    fireEvent.click(yardCb);
    expect(modelYard3DEnabled()).toBe(true);
    expect(active3DPreset()).toBe("cesium-models");

    // Unchecking model yard keeps cesium-models active.
    fireEvent.click(yardCb);
    expect(modelYard3DEnabled()).toBe(false);
    expect(active3DPreset()).toBe("cesium-models");
  });

  it("renders diagnostics for flat, low, high profiles, fallback banner, and building catalog count", () => {
    window.history.replaceState(null, "", "/?preset3d=cesium-models");
    const baseDiag: Map3DDiagnostics = {
      engine: "cesium",
      preset: "cesium-models",
      mapProfile: "flat",
      demResolutionM: null,
      terrainPatches: 4,
      unitModels: 2,
      unitBillboards: 3,
      unitFallbacks: 1,
      buildingCount: 10,
      buildingCatalogModels: 0,
      buildingMode: "extrusion",
      frameTimeMs: 12.3,
      fps: 81,
    };

    const { setDiag } = mountPanel({ initial3D: true, diagnostics: null });
    expect(screen.queryByTestId("dev-3d-diagnostics")).toBeNull();

    setDiag(baseDiag);
    expect(screen.getByTestId("dev-3d-diagnostics").textContent).toContain("Flat");
    expect(screen.getByTestId("dev-3d-diagnostics").textContent).toContain("10 (extrusion)");
    expect(screen.getByTestId("dev-3d-diagnostics").textContent).toContain("2 / 3 / 1");
    expect(screen.getByTestId("dev-3d-diagnostics").textContent).toContain("12.3 ms (81 fps)");

    setDiag({ ...baseDiag, mapProfile: "low", demResolutionM: null });
    expect(screen.getByTestId("dev-3d-diagnostics").textContent).toContain("Low");

    setDiag({ ...baseDiag, mapProfile: "low", demResolutionM: 16 });
    expect(screen.getByTestId("dev-3d-diagnostics").textContent).toContain("Low (16m)");

    setDiag({ ...baseDiag, mapProfile: "high", demResolutionM: null });
    expect(screen.getByTestId("dev-3d-diagnostics").textContent).toContain("High");

    setDiag({
      ...baseDiag,
      mapProfile: "high",
      demResolutionM: 4,
      buildingCatalogModels: 7,
      buildingMode: "roofed",
      fallbackReason: "Using fallback DEM",
    });
    expect(screen.getByText("Using fallback DEM")).toBeTruthy();
    expect(screen.getByTestId("dev-3d-diagnostics").textContent).toContain("High (4m)");
    expect(screen.getByTestId("dev-3d-diagnostics").textContent).toContain("7 GLB / 10 (roofed)");
  });

  it("handles share URL sync via button and Enter key with valid and invalid inputs", () => {
    window.history.replaceState(null, "", "/?preset3d=cesium-models");
    const { onApplySharedLink } = mountPanel({
      initial3D: true,
      filename: "sample_op",
      worldConfig: {
        worldName: "test",
        worldSize: 4096,
        imageSize: 4096,
        multiplier: 1,
        maxZoom: 6,
        minZoom: 0,
        maplibre: false,
      },
    });

    const input = screen.getByPlaceholderText(/recording/i) as HTMLInputElement;
    // Empty submit via Enter shows error without calling callback.
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByText("Paste a share URL first.")).toBeTruthy();
    expect(onApplySharedLink).not.toHaveBeenCalled();

    // Non-Enter key does nothing.
    fireEvent.keyDown(input, { key: "a" });
    expect(onApplySharedLink).not.toHaveBeenCalled();

    // Valid URL via Sync button calls callback.
    fireEvent.input(input, {
      target: { value: "https://example.invalid/recording/1/sample_op?t=300&grid=1000,1200,100" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Sync" }));
    expect(screen.getByText("Synced t=300 + grid (1000, 1200)")).toBeTruthy();
    expect(onApplySharedLink).toHaveBeenCalledWith({
      frame: 300,
      grid: { cell: { x: 1000, y: 1200, size: 100 } },
    });
  });

  it("falls back to 8192 worldSize when worldConfig is undefined", () => {
    window.history.replaceState(null, "", "/?preset3d=cesium-models");
    const { onApplySharedLink } = mountPanel({ initial3D: true, worldConfig: undefined });
    const input = screen.getByPlaceholderText(/recording/i) as HTMLInputElement;
    fireEvent.input(input, { target: { value: "?grid=6000,6000,100" } });
    fireEvent.click(screen.getByRole("button", { name: "Sync" }));
    expect(onApplySharedLink).toHaveBeenCalledTimes(1);
  });
});
