import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@solidjs/testing-library";
import { Route, Router } from "@solidjs/router";
import type { ArchiveStatistics, MissionStatistics } from "../../../data/types";
import { I18nProvider } from "../../../hooks/useLocale";
import { CustomizeProvider } from "../../../hooks/useCustomize";
import { buildStatisticsTimeline, StatisticsPage } from "../StatisticsPage";

const rawUid = "76561190000000001";
let disableKillCount = false;

const archive: ArchiveStatistics = {
  recordings: 3,
  indexedRecordings: 2,
  playerRecordings: 2,
  players: 12,
  appearances: 27,
  durationSeconds: 10800,
  combatRecordings: 2,
  shotRecordings: 1,
  shots: 42,
  hits: 19,
  kills: 16,
  deaths: 12,
  teamHits: 2,
  teamKills: 1,
  medicalRecordings: 1,
  incapacitations: 4,
  maps: [{ name: "altis", count: 2 }, { name: "stratis", count: 1 }],
  roles: [{ name: "Rifleman", count: 4 }],
  groups: [{ name: "Alpha", count: 4 }],
  authors: [{ name: "Mission Maker", count: 3 }, { name: rawUid, count: 2 }],
  months: [{ name: "2025-11", count: 2 }, { name: "2026-02", count: 1 }],
  assets: [{ name: "T-100 Varsuk", className: "O_T_MBT_02_cannon_ghex_F", count: 7 }],
  weapons: [{ name: "MX 6.5 mm", hits: 10, kills: 5, averageHitDistance: 73, averageKillDistance: 122 }],
};

const mission: MissionStatistics = {
  operationId: "7",
  missionName: "Operation Thunder",
  worldName: "altis",
  date: "2026-02-02",
  filename: "op_thunder",
  missionDuration: 3600,
  author: "Mission Maker",
  tag: "TvT",
  indexReady: false,
  weapons: [{
    name: "MX 6.5 mm", hits: 10, kills: 5, teamHits: 1, teamKills: 0, averageHitDistance: 73, averageKillDistance: 122,
    players: [{ name: "Viper", hits: 4, kills: 3, teamHits: 1, teamKills: 0 }],
  }],
  assets: [{ name: "T-100 Varsuk", className: "O_T_MBT_02_cannon_ghex_F", count: 7 }],
  players: [{
    operationId: "7",
    uid: rawUid,
    name: "Viper",
    worldName: "altis",
    missionName: "Operation Thunder",
    date: "2026-02-02",
    tag: "TvT",
    filename: "op_thunder",
    missionDuration: 3600,
    side: "WEST",
    role: "Rifleman",
    group: "Alpha",
    kills: 3,
    vehicleKills: 1,
    teamKills: 1,
    deaths: 2,
    combat: { shots: 9, hits: 4, teamHits: 1, longestKillDistance: 270 },
    participation: { playTimeSeconds: 1275, distanceTraveledMeters: 660, commander: true },
  }],
};

function json(data: unknown, status = 200): Response {
  return {
    ok: status < 300,
    status,
    statusText: status < 300 ? "OK" : "Error",
    json: () => Promise.resolve(data),
    text: () => Promise.resolve(typeof data === "string" ? data : ""),
  } as unknown as Response;
}

function mockServer({ archiveStatus = 200, missionStatus = 200, archiveData = archive, missionData = mission }: { archiveStatus?: number; missionStatus?: number; archiveData?: ArchiveStatistics; missionData?: MissionStatistics } = {}) {
  globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/v1/customize") return Promise.resolve(json({ enabled: false, disableKillCount }));
    if (url.pathname === "/api/v1/statistics") return Promise.resolve(json(archiveData, archiveStatus));
    if (url.pathname === "/api/v1/operations/7/statistics") return Promise.resolve(json(missionData, missionStatus));
    if (url.pathname === "/api/v1/worlds") return Promise.resolve(json([{ name: "altis", displayName: "Altis Island" }]));
    return Promise.resolve(json({}, 404));
  });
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

describe("StatisticsPage", () => {
  beforeEach(() => { disableKillCount = false; mockServer(); });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    window.history.replaceState(null, "", "/");
  });

  it("shows archive totals, rankings, weapons, and assets without exposing raw UIDs", async () => {
    renderPage();
    const report = await screen.findByTestId("archive-statistics");
    expect(screen.getByRole("heading", { name: "Archive statistics" })).toBeDefined();
    expect(report.textContent).toContain("12");
    expect(report.textContent).toContain("Altis Island");
    expect(report.textContent).toContain("Mission Maker");
    expect(report.textContent).toContain("MX 6.5 mm");
    expect(report.textContent).toContain("O_T_MBT_02_cannon_ghex_F");
    expect(report.textContent).not.toContain(rawUid);
    expect(report.textContent).toContain("several hit events");
    expect(report.textContent).toContain("2 of 3 recordings indexed");
  });

  it("shows a mission report with profile and prefix-aware replay links", async () => {
    renderPage("/statistics?mission=7");
    const report = await screen.findByTestId("mission-statistics");
    expect(within(report).getByRole("heading", { name: "Operation Thunder" })).toBeDefined();
    expect(report.textContent).toContain("Altis Island");
    expect(within(report).getByRole("link", { name: "Viper" }).getAttribute("href")).toBe("/players?uid=76561190000000001");
    expect(within(report).getByRole("link", { name: "Open replay" }).getAttribute("href")).toBe("/recording/7/op_thunder");
    expect(within(report).getByRole("link", { name: "View event log" }).getAttribute("href")).toBe("/recording/7/op_thunder?tab=events");
    expect(report.textContent).not.toContain(rawUid);
    const roster = within(report).getByRole("region", { name: "Player roster" });
    expect(within(roster).getByRole("columnheader", { name: "Friendly-fire hits" })).toBeDefined();
    expect(within(roster).getByRole("cell", { name: "21m 15s" })).toBeDefined();
    expect(within(roster).getByRole("cell", { name: "660 m" })).toBeDefined();
    expect(report.textContent).toContain("Command roles");
    expect(within(report).getByRole("status").textContent).toContain("Indexing is incomplete");
    expect(within(report).getByText("Viper · Hits 4 · Kills 3")).toBeDefined();
  });

  it("averages player counts over recordings with player rows and duration over all recordings", async () => {
    mockServer({ archiveData: {
      ...archive, recordings: 2, indexedRecordings: 1, playerRecordings: 1, players: 2,
      appearances: 2, kills: 10, deaths: 0, durationSeconds: 7200,
    } });
    renderPage();
    const report = within(await screen.findByTestId("archive-statistics"));
    expect(report.getByText("2.0 per recording with player data")).toBeDefined();
    expect(report.getByText("10.0 per recording with player data")).toBeDefined();
    expect(report.getByText("0.0 per recording with player data")).toBeDefined();
    expect(report.getByText("Average length: 1h 0m")).toBeDefined();
  });

  it("withholds player counts and averages when the archive has no coverage", async () => {
    mockServer({ archiveData: {
      ...archive, indexedRecordings: 0, playerRecordings: 0, appearances: 0, players: 0, kills: 0, deaths: 0,
    } });
    renderPage();
    const report = within(await screen.findByTestId("archive-statistics"));
    const summary = within(report.getByRole("region", { name: "Summary" }));
    const combat = within(report.getByRole("region", { name: "Combat events" }));
    expect(summary.getByText("Player appearances").previousElementSibling?.textContent).toBe("—");
    expect(summary.getByText("Unique players").previousElementSibling?.textContent).toBe("—");
    expect(combat.getByText("Kills").previousElementSibling?.textContent).toBe("—");
    expect(combat.getByText("Deaths").previousElementSibling?.textContent).toBe("—");
    expect(report.queryByText(/per recording with player data/)).toBeNull();
  });

  it.each([
    { name: "pending roster", indexReady: false, players: [], expected: "—" },
    { name: "indexed empty roster", indexReady: true, players: [], expected: "—" },
    { name: "measured zero", indexReady: true, players: [{ ...mission.players[0], kills: 0, deaths: 0, teamKills: 0 }], expected: "0" },
  ])("shows combat coverage for a $name", async ({ indexReady, players, expected }) => {
    mockServer({ missionData: { ...mission, playbackReady: true, indexReady, players } });
    renderPage("/statistics?mission=7");
    const summary = within(await screen.findByRole("region", { name: "Mission summary" }));
    for (const label of ["Kills", "Deaths", "Friendly-fire kills"]) {
      expect(summary.getByText(label).previousElementSibling?.textContent).toBe(expected);
    }
  });

  it("hides measured totals and replay links while a recording is live", async () => {
    mockServer();
    const liveMission = { ...mission, playbackReady: false };
    globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/v1/customize") return Promise.resolve(json({ enabled: false }));
      if (url.pathname === "/api/v1/operations/7/statistics") return Promise.resolve(json(liveMission));
      if (url.pathname === "/api/v1/worlds") return Promise.resolve(json([]));
      return Promise.resolve(json({}, 404));
    });

    renderPage("/statistics?mission=7");
    const report = await screen.findByTestId("mission-statistics-unavailable");
    expect(report.textContent).toContain("Statistics and replay are unavailable");
    expect(within(report).queryByRole("link", { name: "Open replay" })).toBeNull();
    expect(within(report).queryByRole("link", { name: "View event log" })).toBeNull();
    expect(screen.queryByTestId("mission-statistics")).toBeNull();
  });

  it("keeps aggregate mission totals and hides named personal kill counts when configured", async () => {
    disableKillCount = true;
    mockServer();
    renderPage("/statistics?mission=7");
    const report = await screen.findByTestId("mission-statistics");
    const roster = within(report).getByRole("region", { name: "Player roster" });
    await vi.waitFor(() => expect(within(roster).queryByRole("columnheader", { name: "Kills" })).toBeNull());
    const summary = within(report).getByRole("region", { name: "Mission summary" });
    expect(summary.textContent).toContain("Kills");
    expect(within(report).queryByText("Viper · Hits 4 · Kills 3")).toBeNull();
    expect(within(roster).queryByRole("columnheader", { name: "Deaths" })).toBeNull();
  });

  it("hides personal kill counts while /customize is delayed and when it fails", async () => {
    let resolveCustomize!: (response: Response) => void;
    globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/v1/customize") {
        return new Promise<Response>((resolve) => { resolveCustomize = resolve; });
      }
      if (url.pathname === "/api/v1/operations/7/statistics") return Promise.resolve(json(mission));
      if (url.pathname === "/api/v1/worlds") return Promise.resolve(json([{ name: "altis", displayName: "Altis Island" }]));
      return Promise.resolve(json({}, 404));
    });

    renderPage("/statistics?mission=7");
    const report = await screen.findByTestId("mission-statistics");
    const roster = within(report).getByRole("region", { name: "Player roster" });

    // Before /customize resolves, named personal kill counts must stay hidden.
    expect(within(report).queryByText("Viper · Hits 4 · Kills 3")).toBeNull();
    expect(within(roster).queryByRole("columnheader", { name: "Kills" })).toBeNull();
    expect(within(roster).queryByRole("columnheader", { name: "Deaths" })).toBeNull();

    // Resolving with disableKillCount: true keeps them hidden.
    resolveCustomize(json({ enabled: false, disableKillCount: true }));
    await new Promise((r) => setTimeout(r, 10));
    expect(within(report).queryByText("Viper · Hits 4 · Kills 3")).toBeNull();
    expect(within(roster).queryByRole("columnheader", { name: "Kills" })).toBeNull();

    // If /customize fails, personal kill counts stay hidden.
    cleanup();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/v1/customize") return Promise.reject(new Error("customize unavailable"));
      if (url.pathname === "/api/v1/operations/7/statistics") return Promise.resolve(json(mission));
      if (url.pathname === "/api/v1/worlds") return Promise.resolve(json([]));
      return Promise.resolve(json({}, 404));
    });
    renderPage("/statistics?mission=7");
    const failedReport = await screen.findByTestId("mission-statistics");
    await vi.waitFor(() => expect(errSpy).toHaveBeenCalled());
    expect(within(failedReport).queryByText("Viper · Hits 4 · Kills 3")).toBeNull();
    const failedRoster = within(failedReport).getByRole("region", { name: "Player roster" });
    expect(within(failedRoster).queryByRole("columnheader", { name: "Kills" })).toBeNull();
  });

  it("expands, pages and searches the full archive ranking", async () => {
    mockServer({
      archiveData: {
        ...archive,
        roles: Array.from({ length: 60 }, (_, i) => ({ name: `Role ${i + 1}`, count: 60 - i })),
      },
    });
    renderPage();
    const roles = within(await screen.findByRole("region", { name: "Roles" }));
    expect(roles.getAllByRole("listitem")).toHaveLength(10);
    fireEvent.click(roles.getByRole("button", { name: "Show all (60)" }));
    expect(roles.getAllByRole("listitem")).toHaveLength(50);
    fireEvent.click(roles.getByRole("button", { name: "Next page" }));
    expect(roles.getByText("Role 60")).toBeDefined();
    fireEvent.input(roles.getByRole("searchbox"), { target: { value: "Role 42" } });
    expect(roles.getAllByRole("listitem")).toHaveLength(1);
    expect(roles.getByText("Role 42")).toBeDefined();
    fireEvent.click(roles.getByRole("button", { name: "Show top 10" }));
    expect(roles.getAllByRole("listitem")).toHaveLength(10);
  });

  it("scrolls to the mission weapons heading for a weapons link", async () => {
    const original = HTMLElement.prototype.scrollIntoView;
    const scroll = vi.fn();
    HTMLElement.prototype.scrollIntoView = scroll;
    try {
      renderPage("/statistics?mission=7&view=weapons");
      await vi.waitFor(() => expect(scroll).toHaveBeenCalled());
      expect(scroll.mock.contexts).toContain(document.getElementById("mission-weapons-title"));
    } finally {
      if (original) HTMLElement.prototype.scrollIntoView = original;
      else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    }
  });

  it("opens the replay event log from a historical event link", async () => {
    renderPage("/statistics?mission=7&view=events");
    expect(await screen.findByTestId("replay-route")).toBeDefined();
    expect(window.location.search).toBe("?tab=events");
  });

  it("does not auto-open the replay for a legacy event link while the recording is live", async () => {
    globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/v1/operations/7/statistics") return Promise.resolve(json({ ...mission, playbackReady: false }));
      if (url.pathname === "/api/v1/worlds") return Promise.resolve(json([]));
      return Promise.resolve(json({}, 404));
    });
    renderPage("/statistics?mission=7&view=events");
    await screen.findByTestId("mission-statistics-unavailable");
    expect(screen.queryByTestId("replay-route")).toBeNull();
    expect(window.location.search).toBe("?mission=7&view=events");
  });

  it("distinguishes an absent archive from an archive load error", async () => {
    mockServer({ archiveStatus: 500 });
    renderPage();
    expect(await screen.findByText("Could not load statistics")).toBeDefined();
  });

  it("shows a not-found state for a missing mission report", async () => {
    mockServer({ missionStatus: 404 });
    renderPage("/statistics?mission=7");
    expect(await screen.findByText("Mission report not found")).toBeDefined();
  });
});

describe("buildStatisticsTimeline", () => {
  it("orders month buckets chronologically and fills gaps", () => {
    expect(buildStatisticsTimeline([{ name: "2025-11", count: 2 }, { name: "2026-02", count: 1 }], 4)).toEqual([
      { name: "2025-11", count: 2 },
      { name: "2025-12", count: 0 },
      { name: "2026-01", count: 0 },
      { name: "2026-02", count: 1 },
    ]);
  });
});
