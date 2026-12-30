import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@solidjs/testing-library";
import { Route, Router, useLocation } from "@solidjs/router";
import { I18nProvider } from "../../../hooks/useLocale";
import { CustomizeProvider } from "../../../hooks/useCustomize";
import { buildActivityMonths, PlayersPage, PLAYER_SEARCH_DEBOUNCE_MS } from "../PlayersPage";
import type { PlayerLeaderboardEntry, PlayerMission, PlayerProfile, PlayerSummary } from "../../../data/types";

let disableKillCount = false;

const samplePlayers: PlayerSummary[] = [
  { uid: "76561190000000101", name: "Alpha", missions: 4, kills: 8, deaths: 2, lastPlayed: "2024-12-01", teamKills: 0, vehicleKills: 1 },
  { name: "Bravo", missions: 2, kills: 1, deaths: 0, lastPlayed: "2024-11-01", teamKills: 0, vehicleKills: 0 },
];

const sampleLeaderboard: PlayerLeaderboardEntry[] = [
  { ...samplePlayers[0], combat: { shots: 20, hits: 10, teamHits: 1 }, accuracy: 50, killRate: 40, kd: 4, killsPerMission: 2 },
  { ...samplePlayers[1], kd: 1, killsPerMission: 0.5 },
];

function makeProfile(overrides: Partial<PlayerProfile> = {}): PlayerProfile {
  return {
    uid: "76561190000000101",
    name: "Alpha",
    aliases: ["A1"],
    missions: 2,
    kills: 4,
    vehicleKills: 1,
    teamKills: 0,
    deaths: 1,
    firstPlayed: "2024-01-10",
    lastPlayed: "2024-12-15",
    sides: { WEST: 2 },
    authoredRecordings: [
      {
        operationId: "20",
        missionName: "Op Maker Zero",
        worldName: "altis",
        date: "2024-12-01",
        tag: "TvT",
        filename: "op_maker_zero",
        missionDuration: 0,
        playerCount: 12,
      },
    ],
    recordings: [
      {
        operationId: "1",
        missionName: "Op December",
        worldName: "altis",
        date: "2024-12-15",
        tag: "TvT",
        filename: "op_december",
        missionDuration: 0,
        name: "Alpha",
        side: "WEST",
        role: "Leader",
        group: "Alpha 1",
        kills: 3,
        vehicleKills: 1,
        teamKills: 0,
        deaths: 1,
        combat: { hits: 5, teamHits: 1 },
        participation: { playTimeSeconds: 900, distanceTraveledMeters: 1200, commander: true },
      },
      {
        operationId: "2",
        missionName: "Op Empty",
        worldName: "stratis",
        date: "2024-02-01",
        tag: "COOP",
        filename: "op_empty",
        missionDuration: 1800,
        name: "Alpha",
        side: "EAST",
        role: "Rifleman",
        group: "Bravo 1",
        kills: 1,
        vehicleKills: 0,
        teamKills: 0,
        deaths: 0,
        combat: { shots: 10, hits: 2, teamHits: 0, longestKillDistance: 325 },
      },
    ],
    ...overrides,
  };
}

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

function mockServer(route?: (url: URL) => Promise<Response> | undefined) {
  const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    const custom = route?.(url);
    if (custom) return custom;
    switch (url.pathname) {
      case "/api/v1/customize":
        return Promise.resolve(json({ enabled: false, disableKillCount }));
      case "/api/v1/players":
        return Promise.resolve(json(samplePlayers));
      case "/api/v1/players/leaderboard":
        return Promise.resolve(json({
          players: sampleLeaderboard,
          total: sampleLeaderboard.length,
          recordings: 10,
          indexedRecordings: 10,
        }));
      case "/api/v1/players/profile":
        return Promise.resolve(json(makeProfile()));
      case "/api/v1/players/summary":
        return Promise.resolve(json({ players: 2, recordings: 10, participations: 15, kills: 9, deaths: 2 }));
      case "/api/v1/operations/summary":
        return Promise.resolve(json({ total: 10, worlds: ["altis"], tags: ["TvT", "COOP"], maxPlayers: 20, totalKills: 9 }));
      case "/api/v1/worlds":
        return Promise.resolve(json([{ name: "altis", displayName: "Altis Island" }]));
      default:
        return Promise.resolve(json({}));
    }
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function RouteStub() {
  const location = useLocation();
  const state = () => location.state as { missionName?: string; missionDuration?: number } | undefined;
  return <div data-testid="route-stub">{location.pathname}|{state()?.missionName ?? ""}|{state()?.missionDuration ?? ""}</div>;
}

function renderPage(path = "/players") {
  window.history.replaceState(null, "", path);
  return render(() => (
    <Router root={(props) => <I18nProvider locale="en"><CustomizeProvider>{props.children}</CustomizeProvider></I18nProvider>}>
      <Route path="/players" component={PlayersPage} />
      <Route path="/recording/:id/:name" component={RouteStub} />
      <Route path="/statistics" component={RouteStub} />
    </Router>
  ));
}

describe("PlayersPage coverage", () => {
  beforeEach(() => {
    disableKillCount = false;
    mockServer();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    window.history.replaceState(null, "", "/");
  });

  it("buildActivityMonths handles missing and invalid dates", () => {
    expect(buildActivityMonths([])).toEqual([]);
    expect(buildActivityMonths([{ date: undefined } as unknown as PlayerMission, { date: "invalid" }, { date: "2024-13-01" }])).toEqual([]);
    const singleYear = buildActivityMonths([{ date: "2024-12-10" }, { date: "2024-12-20" }, { date: "2024-03-01" }]);
    expect(singleYear).toHaveLength(12);
    expect(singleYear[0]).toEqual(["2024-01", 0]);
    expect(singleYear[2]).toEqual(["2024-03", 1]);
    expect(singleYear[11]).toEqual(["2024-12", 2]);
  });

  it("drops summary responses and rejections that settle after unmount", async () => {
    const playersSummary = deferred<Response>();
    const opsSummary = deferred<Response>();
    mockServer((url) => {
      if (url.pathname === "/api/v1/players/summary") return playersSummary.promise;
      if (url.pathname === "/api/v1/operations/summary") return opsSummary.promise;
      return undefined;
    });
    const view = renderPage();
    view.unmount();
    playersSummary.resolve(json({ players: 1, recordings: 1, participations: 1, kills: 0, deaths: 0 }));
    opsSummary.reject(new Error("aborted"));
    await Promise.resolve();
    await Promise.resolve();

    const playersSummaryFail = deferred<Response>();
    const opsSummaryOk = deferred<Response>();
    mockServer((url) => {
      if (url.pathname === "/api/v1/players/summary") return playersSummaryFail.promise;
      if (url.pathname === "/api/v1/operations/summary") return opsSummaryOk.promise;
      return undefined;
    });
    const view2 = renderPage();
    view2.unmount();
    playersSummaryFail.reject(new Error("aborted"));
    opsSummaryOk.resolve(json({ total: 1, worlds: [], tags: ["X"], maxPlayers: 1, totalKills: 0 }));
    await Promise.resolve();
    await Promise.resolve();
    expect(screen.queryByTestId("players-page")).toBeNull();
  });

  it("ignores stale leaderboard rejection when a newer request succeeds", async () => {
    const first = deferred<Response>();
    let call = 0;
    mockServer((url) => {
      if (url.pathname === "/api/v1/players/leaderboard") {
        call++;
        if (call === 1) return first.promise;
        return Promise.resolve(json({
          players: sampleLeaderboard,
          total: sampleLeaderboard.length,
          recordings: 10,
          indexedRecordings: 10,
        }));
      }
      return undefined;
    });

    renderPage();
    const tagBtn = await screen.findByTestId("player-tag-TvT");
    fireEvent.click(tagBtn);
    await screen.findByTestId("leaderboard-player-Alpha");

    first.reject(new Error("stale failure"));
    await Promise.resolve();
    await Promise.resolve();

    expect(screen.getByTestId("leaderboard-player-Alpha")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("toggles tags off and sorts leaderboard by name ascending and other columns descending", async () => {
    renderPage();
    const tagBtn = await screen.findByTestId("player-tag-TvT") as HTMLInputElement;
    fireEvent.click(tagBtn);
    await vi.waitFor(() => {
      expect(tagBtn.checked).toBe(true);
    });
    fireEvent.click(tagBtn);
    await vi.waitFor(() => {
      expect(tagBtn.checked).toBe(false);
    });

    const playerSort = await screen.findByRole("button", { name: /^Player/ });
    fireEvent.click(playerSort);
    await vi.waitFor(() => {
      const urls = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls
        .map(([u]) => new URL(String(u), "http://localhost"))
        .filter((u) => u.pathname === "/api/v1/players/leaderboard");
      expect(urls[urls.length - 1].searchParams.get("sort")).toBe("name");
      expect(urls[urls.length - 1].searchParams.get("dir")).toBe("asc");
    });

    const missionsSort = await screen.findByRole("button", { name: /^Missions/ });
    fireEvent.click(missionsSort);
    await vi.waitFor(() => {
      const urls = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls
        .map(([u]) => new URL(String(u), "http://localhost"))
        .filter((u) => u.pathname === "/api/v1/players/leaderboard");
      expect(urls[urls.length - 1].searchParams.get("sort")).toBe("missions");
      expect(urls[urls.length - 1].searchParams.get("dir")).toBe("desc");
    });
  });

  it("handles keyboard navigation across profile tabs, single-year month labels, maker open, and combat rows", async () => {
    mockServer((url) => {
      if (url.pathname === "/api/v1/players/profile") {
        return Promise.resolve(json(makeProfile()));
      }
      return undefined;
    });

    renderPage("/players?uid=76561190000000101");
    await screen.findByTestId("player-profile");

    const main = document.querySelector("main")!;
    main.scrollTop = 120;

    // Single-year timeline omits year suffix on month labels, and populated sides render "Sides played".
    expect(screen.getByLabelText("Sides played")).toBeTruthy();
    const monthList = screen.getByRole("list", { name: "Recorded missions by month" });
    expect(within(monthList).getByText("Jan")).toBeTruthy();
    expect(within(monthList).getByText("Dec")).toBeTruthy();
    expect(within(monthList).queryByText(/2024/)).toBeNull();

    const tabs = screen.getAllByRole("tab");
    // Unhandled key does nothing.
    fireEvent.keyDown(tabs[0], { key: "a" });
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");

    // ArrowRight moves to maker tab and resets scrollTop.
    fireEvent.keyDown(tabs[0], { key: "ArrowRight" });
    await vi.waitFor(() => expect(tabs[1].getAttribute("aria-selected")).toBe("true"));
    expect(main.scrollTop).toBe(0);

    // End moves to other stats tab.
    fireEvent.keyDown(tabs[1], { key: "End" });
    await vi.waitFor(() => expect(tabs[3].getAttribute("aria-selected")).toBe("true"));
    const otherPanel = document.getElementById("panel-player-other")!;
    expect(otherPanel.textContent).toContain("325 m");
    expect(otherPanel.textContent).toContain("Op December");
    expect(otherPanel.textContent).toContain("—");

    // Home returns to activity tab.
    fireEvent.keyDown(tabs[3], { key: "Home" });
    await vi.waitFor(() => expect(tabs[0].getAttribute("aria-selected")).toBe("true"));

    // ArrowLeft wraps to other stats tab.
    fireEvent.keyDown(tabs[0], { key: "ArrowLeft" });
    await vi.waitFor(() => expect(tabs[3].getAttribute("aria-selected")).toBe("true"));

    // Open authored recording from maker tab.
    fireEvent.click(tabs[1]);
    const openBtn = await screen.findByRole("button", { name: "Open recording" });
    fireEvent.click(openBtn);
    const stub = await screen.findByTestId("route-stub");
    expect(stub.textContent).toBe("/recording/20/op_maker_zero|Op Maker Zero|0");
  });

  it("handles profile with missing authoredRecordings, zero combat missions, debounced search, and 404 vs 500 profile errors", async () => {
    const fetchMock = mockServer((url) => {
      if (url.pathname === "/api/v1/players/profile") {
        if (url.searchParams.get("uid") === "missing-404") {
          return Promise.resolve(json({ error: "not found" }, 404));
        }
        if (url.searchParams.get("uid") === "broken-500") {
          return Promise.resolve(json({ error: "server error" }, 500));
        }
        return Promise.resolve(json(makeProfile({
          authoredRecordings: undefined,
          recordings: [],
          sides: {},
        })));
      }
      return undefined;
    });

    renderPage("/players?uid=76561190000000101");
    await screen.findByTestId("player-profile");
    const tabs = screen.getAllByRole("tab");
    fireEvent.click(tabs[1]);
    expect(await screen.findByText("No recordings are credited to this player by author name.")).toBeTruthy();
    fireEvent.click(tabs[3]);
    await vi.waitFor(() => {
      const otherPanel = document.getElementById("panel-player-other")!;
      expect(otherPanel.textContent).toContain("—");
    });

    // Verify debounced search triggers a leaderboard query with q=Bravo after PLAYER_SEARCH_DEBOUNCE_MS.
    vi.useFakeTimers();
    const input = screen.getByTestId("players-search");
    fireEvent.input(input, { target: { value: "Bravo" } });
    const beforeDebounce = fetchMock.mock.calls
      .map(([u]) => new URL(String(u), "http://localhost"))
      .filter((u) => u.pathname === "/api/v1/players/leaderboard" && u.searchParams.get("q") === "Bravo");
    expect(beforeDebounce).toHaveLength(0);
    vi.advanceTimersByTime(PLAYER_SEARCH_DEBOUNCE_MS);
    vi.useRealTimers();
    await vi.waitFor(() => {
      const afterDebounce = fetchMock.mock.calls
        .map(([u]) => new URL(String(u), "http://localhost"))
        .filter((u) => u.pathname === "/api/v1/players/leaderboard" && u.searchParams.get("q") === "Bravo");
      expect(afterDebounce.length).toBeGreaterThanOrEqual(1);
    });

    // Exercise PlayersPage 404 (missing) vs 500 (failed) profile error rendering.
    cleanup();
    renderPage("/players?uid=missing-404");
    expect(await screen.findByTestId("player-missing")).toBeTruthy();
    expect(screen.queryByTestId("player-failed")).toBeNull();

    cleanup();
    renderPage("/players?uid=broken-500");
    expect(await screen.findByTestId("player-failed")).toBeTruthy();
    expect(screen.queryByTestId("player-missing")).toBeNull();
  });

  it("handles profile row click navigation, recording link stopPropagation, and missing/empty sides", async () => {
    const baseProfile = makeProfile();
    const profileWithEmptySide = makeProfile({
      sides: {},
      recordings: [
        {
          ...baseProfile.recordings[0],
          side: "",
        },
      ],
    });
    mockServer((url) => {
      if (url.pathname === "/api/v1/players/profile") {
        return Promise.resolve(json(profileWithEmptySide));
      }
      return undefined;
    });

    renderPage("/players?uid=76561190000000101");
    await screen.findByTestId("player-profile");
    expect(screen.queryByLabelText("Sides played")).toBeNull();

    const row = screen.getByTestId("player-recording-1");
    const cells = row.querySelectorAll("td");
    expect(cells[3].textContent).toBe("");

    // Clicking the recording link calls stopPropagation so Solid's delegated row onClick does not double-navigate.
    const pushStateSpy = vi.spyOn(window.history, "pushState");
    const link = within(row).getByRole("link", { name: "Op December" });
    const clickEvent = new MouseEvent("click", { bubbles: true, cancelable: true });
    const stopSpy = vi.spyOn(clickEvent, "stopPropagation");
    link.dispatchEvent(clickEvent);
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect((await screen.findByTestId("route-stub")).textContent).toBe("/recording/1/op_december|Op December|0");
    expect(pushStateSpy).toHaveBeenCalledTimes(1);

    // Clicking the row directly also navigates to the recording.
    cleanup();
    renderPage("/players?uid=76561190000000101");
    await screen.findByTestId("player-profile");
    fireEvent.click(screen.getByTestId("player-recording-1"));
    expect((await screen.findByTestId("route-stub")).textContent).toBe("/recording/1/op_december|Op December|0");
  });
});
