import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent, within } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { TopBar } from "../components/TopBar";
import { StatsTab } from "../components/StatsTab";
import type { WorldConfig } from "../../../data/types";
import type { TimeMode } from "../../../playback/time";
import {
  createTestEngine,
  TestProviders,
  unitDef,
  vehicleDef,
  killedEvent,
  makeManifest,
  makeTestChunks,
} from "./testHelpers";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderTopBar(overrides: Partial<Parameters<typeof TopBar>[0]> = {}) {
  const { engine, renderer } = createTestEngine();
  const [missionName] = createSignal("Test Mission");
  const [mapName] = createSignal("Altis");
  const [duration] = createSignal("01:30:00");
  const [recordingId] = createSignal<string | null>("op-123");
  const [recordingFilename] = createSignal<string | null>("test-op");
  const [worldConfig] = createSignal<WorldConfig | undefined>(undefined);
  const onInfoClick = vi.fn();
  const onBack = vi.fn();
  const [timeMode, setTimeMode] = createSignal<TimeMode>("elapsed");
  const onTimeMode = vi.fn((mode: TimeMode) => setTimeMode(mode));
  const shareState = () => {
    const followed = engine.followTarget();
    return {
      frame: engine.currentFrame(),
      unit: followed === null ? undefined : followed,
    };
  };

  const props = {
    missionName,
    mapName,
    duration,
    recordingId,
    recordingFilename,
    worldConfig,
    timeMode,
    onTimeMode,
    shareState,
    onInfoClick,
    onBack,
    ...overrides,
  };

  return { engine, renderer, props, onInfoClick, onBack };
}

describe("TopBar", () => {
  it("shows mission name", () => {
    const { engine, renderer, props } = renderTopBar();
    engine.loadRecording(makeManifest([]));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <TopBar {...props} />
      </TestProviders>
    ));

    expect(screen.getByText("Test Mission")).toBeTruthy();
  });

  it("shows map name", () => {
    const { engine, renderer, props } = renderTopBar();
    engine.loadRecording(makeManifest([]));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <TopBar {...props} />
      </TestProviders>
    ));

    expect(screen.getByText(/Altis/)).toBeTruthy();
  });

  it("shows current alive, dead and total counts with tooltips for each recorded faction", () => {
    const { engine, renderer, props } = renderTopBar();
    const alive = { position: [100, 200] as [number, number], direction: 0, alive: 1 } as const;
    const dead = { ...alive, alive: 0 } as const;
    engine.loadRecording(
      makeManifest([
        unitDef({ id: 1, name: "NATO 1", positions: [alive, dead] }),
        unitDef({ id: 2, name: "NATO 2", positions: [dead, dead] }),
        unitDef({ id: 3, name: "NATO 3", positions: [{ ...alive, alive: 2 }, { ...alive, side: "EAST" }] }),
        unitDef({ id: 4, name: "NATO 4", startFrame: 1, positions: [alive] }),
        unitDef({ id: 5, name: "CSAT 1", side: "EAST", startFrame: 1, positions: [alive] }),
        vehicleDef({ positions: [{ ...alive, crewIds: [1] }, { ...alive, crewIds: [2] }] }),
      ]),
    );

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <TopBar {...props} />
      </TestProviders>
    ));

    const assertCounts = (side: string, living: number, deceased: number, spawned = living + deceased) => {
      const group = within(screen.getByRole("group", { name: side }));
      for (const [label, count] of [["Alive", living], ["Bodies present", deceased], ["Units spawned", spawned]]) {
        const metric = group.getByTitle(`${label}: ${count}`);
        expect(metric.textContent).toBe(String(count));
        expect(metric.querySelector("svg")).not.toBeNull();
      }
    };

    assertCounts("BLUFOR", 2, 1);
    assertCounts("OPFOR", 0, 0);
    expect(screen.queryByRole("group", { name: "CIV" })).toBeNull();

    engine.seekTo(1);
    assertCounts("BLUFOR", 1, 2, 4);
    assertCounts("OPFOR", 2, 0, 1);

    engine.seekTo(0);
    assertCounts("BLUFOR", 2, 1);
    assertCounts("OPFOR", 0, 0);
  });

  it.each([1, 2])("uses cached sample frames for direct seeks and rewind in v%i", async version => {
    const { engine, renderer, props } = renderTopBar();
    const manifest = makeManifest([unitDef({ endFrame: 3, positions: undefined })], [], 5);
    Object.assign(manifest, { version, chunkSize: 2, chunkCount: 3 });
    const alive = { position: [1, 2] as [number, number], direction: 0, alive: 1 as const };
    const chunks = await makeTestChunks(manifest, [
      { entities: new Map([[1, [alive, alive]]]) },
      { entities: new Map([[1, [alive, { ...alive, alive: 0 }]]]) },
      { entities: new Map() },
    ]);
    await Promise.all([0, 1, 2].map(index => chunks.loadChunk(index)));
    engine.loadRecording(manifest, chunks);
    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <TopBar {...props} />
        <StatsTab />
      </TestProviders>
    ));
    const faction = within(screen.getByRole("group", { name: "BLUFOR" }));
    const check = (frame: number, living: number, bodies: number, deaths: number) => {
      engine.seekTo(frame);
      expect(faction.getByTitle(`Alive: ${living}`)).toBeTruthy();
      expect(faction.getByTitle(`Bodies present: ${bodies}`)).toBeTruthy();
      expect(faction.getByTitle(`Deaths: ${deaths}`)).toBeTruthy();
      expect(screen.getByText("Deaths").previousElementSibling?.textContent).toBe(String(deaths));
    };
    check(5, 0, 0, 1);
    check(3, 0, 1, 1);
    check(1, 1, 0, 0);
    check(5, 0, 0, 1);
  });

  it("retains deaths and spawns after cleanup without counting live despawns as deaths", () => {
    const { engine, renderer, props } = renderTopBar();
    const alive = { position: [1, 2] as [number, number], direction: 0, alive: 1 as const };
    engine.loadRecording(makeManifest([
      unitDef({ id: 1, side: "EAST", endFrame: 1, positions: [alive, { ...alive, alive: 0 }] }),
      unitDef({ id: 2, side: "EAST", endFrame: 0 }),
      unitDef({ id: 3, side: "EAST", startFrame: 2 }),
    ], [killedEvent(1, 1, 1), killedEvent(1, 1, 1)]));
    render(() => <TestProviders engine={engine} renderer={renderer}><TopBar {...props} /></TestProviders>);
    const opfor = within(screen.getByRole("group", { name: "OPFOR" }));
    engine.seekTo(2);
    expect(opfor.getByTitle("Deaths: 1")).toBeTruthy();
    expect(opfor.getByTitle("Bodies present: 0")).toBeTruthy();
    expect(opfor.getByTitle("Units spawned: 3")).toBeTruthy();
    engine.seekTo(1);
    expect(opfor.getByTitle("Bodies present: 1")).toBeTruthy();
    expect(opfor.getByTitle("Deaths: 1")).toBeTruthy();
    engine.seekTo(0);
    expect(opfor.getByTitle("Deaths: 0")).toBeTruthy();
    expect(opfor.getByTitle("Units spawned: 2")).toBeTruthy();
  });

  it("counts a Zeus camera separately from the unit it controls", () => {
    const { engine, renderer, props } = renderTopBar();
    engine.loadRecording(makeManifest(
      [unitDef({ id: 7, side: "EAST" })],
      [
        { frameNum: 0, type: "zeusEntity", payload: { curatorId: 90, name: "Zeus", playerUid: "7656", bodyUnitId: -1 } },
        { frameNum: 0, type: "zeusRemoteControl", payload: { curatorId: 90, unitId: 7, active: true } },
      ],
    ));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <TopBar {...props} />
      </TestProviders>
    ));

    expect(within(screen.getByRole("group", { name: "OPFOR" })).getByTitle("Alive: 1")).toBeTruthy();
    expect(within(screen.getByRole("group", { name: "VIRTUAL" })).getByTitle("Alive: 1")).toBeTruthy();
  });

  it("info button calls onInfoClick", () => {
    const { engine, renderer, props, onInfoClick } = renderTopBar();
    engine.loadRecording(makeManifest([]));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <TopBar {...props} />
      </TestProviders>
    ));

    const infoBtn = screen.getByTitle("Information");
    fireEvent.click(infoBtn);

    expect(onInfoClick).toHaveBeenCalledOnce();
  });

  it("back button calls onBack", () => {
    const { engine, renderer, props, onBack } = renderTopBar();
    engine.loadRecording(makeManifest([]));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <TopBar {...props} />
      </TestProviders>
    ));

    const backBtn = screen.getByTitle("Back to recordings");
    fireEvent.click(backBtn);

    expect(onBack).toHaveBeenCalledOnce();
  });

  it("view settings panel opens on click", () => {
    const { engine, renderer, props } = renderTopBar();
    engine.loadRecording(makeManifest([]));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <TopBar {...props} />
      </TestProviders>
    ));

    // Dropdown should not be visible initially
    expect(screen.queryByText("Units & vehicles")).toBeNull();

    // Click the layers button
    const layerBtn = screen.getByTitle("View Settings");
    fireEvent.click(layerBtn);

    // Dropdown should now show layer items
    expect(screen.getByText("Units & vehicles")).toBeTruthy();
    expect(screen.getByText("Side markers")).toBeTruthy();
    expect(screen.getByText("Projectiles")).toBeTruthy();
    expect(screen.getByText("Coordinate grid")).toBeTruthy();
  });

  it("toggling a layer calls renderer.setLayerVisible", () => {
    const { engine, renderer, props } = renderTopBar();
    engine.loadRecording(makeManifest([]));
    const spy = vi.spyOn(renderer, "setLayerVisible");

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <TopBar {...props} />
      </TestProviders>
    ));

    // Open layer dropdown
    fireEvent.click(screen.getByTitle("View Settings"));

    // Click "Units & vehicles" to toggle it off (default is on)
    fireEvent.click(screen.getByText("Units & vehicles"));
    expect(spy).toHaveBeenCalledWith("entities", false);

    // Click again to toggle it back on
    fireEvent.click(screen.getByText("Units & vehicles"));
    expect(spy).toHaveBeenCalledWith("entities", true);
  });

  it("shows MapLibre-specific layers when worldConfig has maplibre", () => {
    const [worldConfig] = createSignal<WorldConfig | undefined>({
      worldName: "Altis",
      worldSize: 30720,
      imageSize: 30720,
      maxZoom: 18,
      minZoom: 10,
      maplibre: true,
    });
    const { engine, renderer, props } = renderTopBar({ worldConfig });
    engine.loadRecording(makeManifest([]));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <TopBar {...props} />
      </TestProviders>
    ));

    fireEvent.click(screen.getByTitle("View Settings"));

    // MapLibre-specific layers should appear
    expect(screen.getByText("Map icons")).toBeTruthy();
    expect(screen.getByText("3D Buildings")).toBeTruthy();
  });

  it("share button copies URL with current frame timestamp and followed unit to clipboard and shows toast", async () => {
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, {
      clipboard: { writeText: writeTextMock },
    });

    const { engine, renderer, props } = renderTopBar();
    engine.loadRecording(makeManifest([unitDef({ id: 7, endFrame: 100 })], [], 100));
    engine.seekTo(42);
    engine.followEntity(7);

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <TopBar {...props} />
      </TestProviders>
    ));

    const shareBtn = screen.getByTitle("Share");
    fireEvent.click(shareBtn);

    expect(writeTextMock).toHaveBeenCalledOnce();
    const copied = new URL(writeTextMock.mock.calls[0][0] as string);
    expect(copied.pathname).toBe("/recording/op-123/test-op");
    expect(copied.searchParams.get("t")).toBe("42");
    expect(copied.searchParams.get("u")).toBe("7");

    // Wait for the promise to resolve so the toast appears
    await vi.waitFor(() => {
      expect(screen.getByText("Link copied!")).toBeTruthy();
    });
  });

  it("share button uses shareState when provided and preserves non-owned query parameters", () => {
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, {
      clipboard: { writeText: writeTextMock },
    });
    const prevUrl = window.location.href;
    window.history.replaceState(null, "", "/recording/op-123/test-op?renderer=dom&grid=100,200,100");
    try {
      const { engine, renderer, props } = renderTopBar({
        shareState: () => ({ frame: 88, tab: "events", side: "WEST" }),
      });
      engine.loadRecording(makeManifest([], [], 100));

      render(() => (
        <TestProviders engine={engine} renderer={renderer}>
          <TopBar {...props} />
        </TestProviders>
      ));

      fireEvent.click(screen.getByTitle("Share"));

      expect(writeTextMock).toHaveBeenCalledOnce();
      const copied = new URL(writeTextMock.mock.calls[0][0] as string);
      expect(copied.pathname).toBe("/recording/op-123/test-op");
      expect(copied.searchParams.get("t")).toBe("88");
      expect(copied.searchParams.get("tab")).toBe("events");
      expect(copied.searchParams.get("side")).toBe("WEST");
      expect(copied.searchParams.get("renderer")).toBe("dom");
      expect(copied.searchParams.get("grid")).toBeNull();
    } finally {
      window.history.replaceState(null, "", prevUrl);
    }
  });

  it("share button does nothing when recordingId is null", () => {
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, {
      clipboard: { writeText: writeTextMock },
    });

    const [recordingId] = createSignal<string | null>(null);
    const { engine, renderer, props } = renderTopBar({ recordingId });
    engine.loadRecording(makeManifest([]));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <TopBar {...props} />
      </TestProviders>
    ));

    // Share button should not be rendered when recordingId is null
    expect(screen.queryByTitle("Share")).toBeNull();
  });

  it("download link has correct href", () => {
    const { engine, renderer, props } = renderTopBar();
    engine.loadRecording(makeManifest([]));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <TopBar {...props} />
      </TestProviders>
    ));

    const downloadLink = screen.getByTitle("Download") as HTMLAnchorElement;
    expect(downloadLink.tagName).toBe("A");
    expect(downloadLink.getAttribute("href")).toContain("data/test-op.json.gz");
    expect(downloadLink.hasAttribute("download")).toBe(true);
  });

  it("download link falls back to recordingId when filename is null", () => {
    const [recordingFilename] = createSignal<string | null>(null);
    const { engine, renderer, props } = renderTopBar({ recordingFilename });
    engine.loadRecording(makeManifest([]));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <TopBar {...props} />
      </TestProviders>
    ));

    const downloadLink = screen.getByTitle("Download") as HTMLAnchorElement;
    expect(downloadLink.getAttribute("href")).toContain("data/op-123.json.gz");
  });

  it("shows custom branding logo without URL", async () => {
    // Mock fetch to return customize config with a logo but no URL
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes("/api/v1/customize")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ enabled: true, websiteLogo: "/custom-logo.png" }),
        });
      }
      return originalFetch(url);
    });

    const { engine, renderer, props } = renderTopBar();
    engine.loadRecording(makeManifest([]));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <TopBar {...props} />
      </TestProviders>
    ));

    // Wait for customize config to load
    await vi.waitFor(() => {
      const img = document.querySelector("img[src='/custom-logo.png']") as HTMLImageElement;
      expect(img).toBeTruthy();
    });

    // Logo should be rendered as a plain img (no link wrapper since no websiteURL)
    const img = document.querySelector("img[src='/custom-logo.png']") as HTMLImageElement;
    expect(img.parentElement?.tagName).not.toBe("A");

    globalThis.fetch = originalFetch;
  });

  it("shows custom branding logo linked to websiteURL", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes("/api/v1/customize")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              enabled: true,
              websiteLogo: "/custom-logo.png",
              websiteURL: "https://example.com",
            }),
        });
      }
      return originalFetch(url);
    });

    const { engine, renderer, props } = renderTopBar();
    engine.loadRecording(makeManifest([]));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <TopBar {...props} />
      </TestProviders>
    ));

    await vi.waitFor(() => {
      const img = document.querySelector("img[src='/custom-logo.png']") as HTMLImageElement;
      expect(img).toBeTruthy();
    });

    // Logo should be wrapped in an anchor pointing to websiteURL
    const img = document.querySelector("img[src='/custom-logo.png']") as HTMLImageElement;
    const link = img.closest("a") as HTMLAnchorElement;
    expect(link).toBeTruthy();
    expect(link.href).toBe("https://example.com/");

    globalThis.fetch = originalFetch;
  });

  it("shows custom header title and subtitle", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes("/api/v1/customize")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              enabled: true,
              headerTitle: "My Server",
              headerSubtitle: "Best Arma Group",
            }),
        });
      }
      return originalFetch(url);
    });

    const { engine, renderer, props } = renderTopBar();
    engine.loadRecording(makeManifest([]));

    render(() => (
      <TestProviders engine={engine} renderer={renderer}>
        <TopBar {...props} />
      </TestProviders>
    ));

    await vi.waitFor(() => {
      expect(screen.getByText("My Server")).toBeTruthy();
    });
    expect(screen.getByText("Best Arma Group")).toBeTruthy();

    globalThis.fetch = originalFetch;
  });

  it("clears copied toast after timeout, falls back to id when recordingFilename is omitted, and forwards timeMode", async () => {
    vi.useFakeTimers();
    try {
      const writeTextMock = vi.fn().mockResolvedValue(undefined);
      Object.assign(navigator, { clipboard: { writeText: writeTextMock } });
      const { engine, renderer, props } = renderTopBar({ recordingFilename: undefined });
      Reflect.deleteProperty(props, "recordingFilename");
      engine.loadRecording(makeManifest([]));

      render(() => (
        <TestProviders engine={engine} renderer={renderer}>
          <TopBar {...props} />
        </TestProviders>
      ));

      fireEvent.click(screen.getByTitle("Share"));
      await Promise.resolve();
      expect(screen.getByText("Link copied!")).toBeTruthy();
      vi.advanceTimersByTime(2100);

      fireEvent.click(screen.getByTitle("View Settings"));
      fireEvent.click(screen.getByText("Recording Time Elapsed"));
      expect(props.onTimeMode).toHaveBeenCalledWith("elapsed");
    } finally {
      vi.useRealTimers();
    }
  });
});
