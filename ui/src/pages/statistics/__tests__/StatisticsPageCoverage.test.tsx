import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@solidjs/testing-library";
import { Route, Router } from "@solidjs/router";
import type { ArchiveStatistics, MissionStatistics } from "../../../data/types";
import { I18nProvider } from "../../../hooks/useLocale";
import { CustomizeProvider } from "../../../hooks/useCustomize";
import { buildStatisticsTimeline, StatisticsPage } from "../StatisticsPage";

function json(data: unknown, status = 200): Response {
  return {
    ok: status < 300,
    status,
    statusText: status < 300 ? "OK" : "Error",
    json: () => Promise.resolve(data),
    text: () => Promise.resolve(typeof data === "string" ? data : ""),
  } as unknown as Response;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeArchive(overrides: Partial<ArchiveStatistics> = {}): ArchiveStatistics {
  return {
    recordings: 1,
    indexedRecordings: 1,
    playerRecordings: 1,
    players: 5,
    appearances: 5,
    durationSeconds: 1200,
    combatRecordings: 1,
    shotRecordings: 1,
    shots: 10,
    hits: 4,
    kills: 2,
    deaths: 1,
    teamHits: 0,
    teamKills: 0,
    medicalRecordings: 1,
    incapacitations: 1,
    maps: Array.from({ length: 65 }, (_, i) => ({ name: `map_${String(i + 1).padStart(2, "0")}`, count: 100 - i })),
    roles: [{ name: "Rifleman", count: 5 }],
    groups: [{ name: "Alpha", count: 5 }],
    authors: [{ name: "Maker One", count: 1 }],
    months: [{ name: "2024-12", count: 1 }],
    assets: [
      { name: "Car B", className: "car_b", count: 2 },
      { name: "Car A", className: "car_a", count: 2 },
    ],
    weapons: [{ name: "Rifle", hits: 4, kills: 2 }],
    ...overrides,
  };
}

function makeMission(overrides: Partial<MissionStatistics> = {}): MissionStatistics {
  return {
    operationId: "7",
    missionName: "Op Synthetic",
    worldName: "altis",
    date: "not-a-date",
    filename: "op_synthetic",
    missionDuration: 1500,
    indexReady: true,
    weapons: [
      { name: "Weapon B", hits: 2, kills: 1, players: [] },
      { name: "Weapon A", hits: 2, kills: 1 },
    ],
    assets: [],
    players: [
      {
        operationId: "7",
        name: "Soldier One",
        worldName: "altis",
        missionName: "Op Synthetic",
        date: "2024-12-01",
        tag: "",
        filename: "op_synthetic",
        missionDuration: 1500,
        side: "WEST",
        role: "Rifleman",
        group: "Alpha",
        kills: 1,
        vehicleKills: 0,
        teamKills: 0,
        deaths: 0,
      },
    ],
    ...overrides,
  };
}

function renderPage(path = "/statistics") {
  window.history.replaceState(null, "", path);
  return render(() => (
    <Router root={(props) => <I18nProvider locale="en"><CustomizeProvider>{props.children}</CustomizeProvider></I18nProvider>}>
      <Route path="/statistics" component={StatisticsPage} />
      <Route path="/recording/:id/:name" component={() => <div data-testid="replay-route" />} />
    </Router>
  ));
}

describe("StatisticsPage coverage", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/v1/customize") return Promise.resolve(json({ enabled: false, disableKillCount: false }));
      if (url.pathname === "/api/v1/statistics") return Promise.resolve(json(makeArchive()));
      if (url.pathname === "/api/v1/operations/7/statistics") return Promise.resolve(json(makeMission()));
      if (url.pathname === "/api/v1/worlds") return Promise.resolve(json([]));
      return Promise.resolve(json({}, 404));
    }));
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  });

  it("buildStatisticsTimeline ignores invalid months and non-positive limits", () => {
    expect(buildStatisticsTimeline([{ name: "bad", count: 1 }, { name: "2024-13", count: 2 }])).toEqual([]);
    expect(buildStatisticsTimeline([{ name: "2024-12", count: 3 }], 0)).toEqual([]);
    expect(buildStatisticsTimeline([{ name: "2024-12", count: 3 }], -2)).toEqual([]);
  });

  it("drops archive and mission responses/errors that settle after unmount", async () => {
    const archiveDef = deferred<Response>();
    const worldsDef = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/v1/customize") return Promise.resolve(json({ enabled: false }));
      if (url.pathname === "/api/v1/statistics") return archiveDef.promise;
      if (url.pathname === "/api/v1/worlds") return worldsDef.promise;
      return Promise.resolve(json({}, 404));
    }));
    const view1 = renderPage();
    view1.unmount();
    archiveDef.resolve(json(makeArchive()));
    worldsDef.resolve(json([{ name: "altis", displayName: "Altis" }]));
    await Promise.resolve();

    const missionDef = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/v1/customize") return Promise.resolve(json({ enabled: false }));
      if (url.pathname === "/api/v1/operations/7/statistics") return missionDef.promise;
      if (url.pathname === "/api/v1/worlds") return Promise.resolve(json([]));
      return Promise.resolve(json({}, 404));
    }));
    const view2 = renderPage("/statistics?mission=7");
    view2.unmount();
    missionDef.reject(new Error("aborted"));
    await Promise.resolve();

    const missionResDef = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/v1/customize") return Promise.resolve(json({ enabled: false }));
      if (url.pathname === "/api/v1/operations/7/statistics") return missionResDef.promise;
      if (url.pathname === "/api/v1/worlds") return Promise.resolve(json([]));
      return Promise.resolve(json({}, 404));
    }));
    const view3 = renderPage("/statistics?mission=7");
    view3.unmount();
    missionResDef.resolve(json(makeMission()));
    await Promise.resolve();
    expect(screen.queryByTestId("statistics-page")).toBeNull();
  });

  it("renders archive zero/unavailable fallbacks, single-year month labels, and ranked pagination", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/v1/customize") return Promise.resolve(json({ enabled: false }));
      if (url.pathname === "/api/v1/statistics") {
        return Promise.resolve(json(makeArchive({
          indexedRecordings: undefined,
          playerRecordings: 0,
          appearances: 0,
          recordings: 0,
          combatRecordings: 0,
          shotRecordings: 0,
          medicalRecordings: 0,
          durationSeconds: 0,
          months: [{ name: "2024-12", count: 1 }],
          weapons: [],
          assets: [],
        })));
      }
      if (url.pathname === "/api/v1/worlds") return Promise.reject(new Error("worlds down"));
      return Promise.resolve(json({}, 404));
    }));

    renderPage();
    const report = await screen.findByTestId("archive-statistics");
    expect(report.textContent).toContain("0m");
    expect(report.textContent).toContain("Dec");
    expect(report.textContent).not.toContain("Dec 2024");

    // Expand ranked maps (> 50 entries) to cover pagination & search.
    const showAllBtn = screen.getByRole("button", { name: /show all/i });
    fireEvent.click(showAllBtn);
    const mapsSection = screen.getByLabelText("Maps");
    const nextBtn = within(mapsSection).getByRole("button", { name: /next/i });
    fireEvent.click(nextBtn);
    expect(within(mapsSection).getByText("map_51")).toBeTruthy();

    const prevBtn = within(mapsSection).getByRole("button", { name: /previous/i });
    fireEvent.click(prevBtn);
    expect(within(mapsSection).getByText("map_01")).toBeTruthy();

    const search = within(mapsSection).getByRole("searchbox");
    fireEvent.input(search, { target: { value: "map_60" } });
    expect(within(mapsSection).getByText("map_60")).toBeTruthy();

    fireEvent.input(search, { target: { value: "no-match" } });
    expect(within(mapsSection).queryByText("map_60")).toBeNull();

    // Collapse resets expansion and search.
    fireEvent.click(within(mapsSection).getByRole("button", { name: /show top/i }));
    expect(within(mapsSection).getByText("map_01")).toBeTruthy();
  });

  it("renders archive failure state and mission failure/missing states", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/v1/customize") return Promise.resolve(json({ enabled: false }));
      if (url.pathname === "/api/v1/statistics") return Promise.resolve(json({ error: "boom" }, 500));
      if (url.pathname === "/api/v1/worlds") return Promise.resolve(json([]));
      return Promise.resolve(json({}, 404));
    }));
    renderPage();
    expect(await screen.findByText(/could not load statistics/i)).toBeTruthy();
    cleanup();

    vi.stubGlobal("fetch", vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/v1/customize") return Promise.resolve(json({ enabled: false }));
      if (url.pathname === "/api/v1/operations/7/statistics") return Promise.resolve(json({ error: "boom" }, 500));
      if (url.pathname === "/api/v1/worlds") return Promise.resolve(json([]));
      return Promise.resolve(json({}, 404));
    }));
    renderPage("/statistics?mission=7");
    expect(await screen.findByText(/could not load|failed/i)).toBeTruthy();
  });

  it("renders mission report with missing author/tag/combat/participation and invalid date, plus view=weapons", async () => {
    const scrollIntoView = vi.fn();
    let rafCb: FrameRequestCallback | undefined;
    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafCb = cb;
      return 42;
    });
    const caf = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);
    const origScroll = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoView;

    try {
      renderPage("/statistics?mission=7&view=weapons");
      const report = await screen.findByTestId("mission-statistics");
      expect(report.textContent).toContain("not-a-date");
      expect(report.textContent).toContain("25m");
      expect(report.textContent).toContain("Soldier One");
      await vi.waitFor(() => expect(raf).toHaveBeenCalled());
      expect(document.getElementById("mission-weapons-title")).toBeTruthy();
      rafCb?.(0);
      expect(scrollIntoView).toHaveBeenCalled();
      cleanup();
      expect(caf).toHaveBeenCalledWith(42);
    } finally {
      HTMLElement.prototype.scrollIntoView = origScroll;
    }
  });
});
