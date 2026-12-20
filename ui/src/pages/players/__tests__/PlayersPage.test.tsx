import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, cleanup, fireEvent, screen, within } from "@solidjs/testing-library";
import { Router, Route, useLocation } from "@solidjs/router";
import { I18nProvider } from "../../../hooks/useLocale";
import { CustomizeProvider } from "../../../hooks/useCustomize";
import { PlayersPage } from "..";
import { buildActivityMonths, PLAYER_SEARCH_DEBOUNCE_MS, killDeathRatio } from "../PlayersPage";
import type { PlayerLeaderboardEntry, PlayerProfile, PlayerSummary } from "../../../data/types";

const VIPER_UID = "76561190000000005";
let disableKillCount = false;

const players: PlayerSummary[] = [
  { name: "Nosey", missions: 3, kills: 5, deaths: 1, lastPlayed: "2024-05-01", teamKills: 0, vehicleKills: 0 },
  { name: "Nomad", missions: 1, kills: 0, deaths: 2, lastPlayed: "2024-04-01", teamKills: 0, vehicleKills: 0 },
  { uid: VIPER_UID, name: "Viper", missions: 2, kills: 4, deaths: 0, lastPlayed: "2024-06-01", teamKills: 0, vehicleKills: 0 },
];

// The shape the server sends: measured zero counts and K/D are always present,
// ratios without a denominator are omitted.
const leaderboardPlayers: PlayerLeaderboardEntry[] = [
  { ...players[0], combat: { shots: 10, hits: 4, teamHits: 1 }, teamKills: 1, accuracy: 40, killRate: 50, kd: 5, killsPerMission: 1.67 },
  { ...players[1], combat: { hits: 0, teamHits: 0 }, kd: 0, killsPerMission: 0 },
  { ...players[2], combat: { shots: 20, hits: 6, teamHits: 2 }, vehicleKills: 1, accuracy: 30, killRate: 20, kd: 4, killsPerMission: 2 },
];

const profile: PlayerProfile = {
  name: "Nosey",
  aliases: [],
  missions: 3,
  kills: 5,
  vehicleKills: 1,
  teamKills: 1,
  deaths: 2,
  firstPlayed: "2024-01-01",
  lastPlayed: "2024-05-01",
  sides: { WEST: 2, LOGIC: 1 },
  authoredRecordings: [{ operationId: "10", missionName: "Op Thunder", worldName: "altis", date: "2024-05-01", tag: "TvT", filename: "op_thunder", missionDuration: 3600, playerCount: 18 }],
  recordings: [
    { operationId: "7", missionName: "Op Thunder", worldName: "altis", date: "2024-05-01", tag: "TvT", filename: "op_thunder", missionDuration: 3600, name: "Nosey", side: "WEST", role: "Rifleman", group: "Alpha", kills: 3, vehicleKills: 1, teamKills: 0, deaths: 1, medical: { samples: 2, incapacitations: 1 } },
    { operationId: "8", missionName: "Op Zeus", worldName: "stratis", date: "2024-01-01", tag: "", filename: "op_zeus", missionDuration: 600, name: "Nosey", side: "", role: "", group: "", kills: 0, vehicleKills: 0, teamKills: 0, deaths: 0 },
  ],
};

const viperProfile: PlayerProfile = {
  ...profile,
  uid: VIPER_UID,
  name: "Viper",
  aliases: ["Ghost", "V1per"],
  recordings: [{ ...profile.recordings[0], operationId: "9", name: "Viper" }],
};

function json(data: unknown, status = 200): Response {
  return {
    ok: status < 300, status, statusText: status < 300 ? "OK" : "Error",
    json: () => Promise.resolve(data),
    text: () => Promise.resolve(""),
  } as unknown as Response;
}

interface ServerOptions {
  /** Answers a URL before the defaults do; undefined falls through. */
  route?: (url: URL) => Promise<Response> | undefined;
}

function mockServer(options: ServerOptions = {}) {
  globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    const routed = options.route?.(url);
    if (routed) return routed;
    switch (url.pathname) {
      case "/api/v1/customize":
        return Promise.resolve(json({ enabled: false, disableKillCount }));
      case "/api/v1/players": {
        const q = (url.searchParams.get("q") ?? "").toLowerCase();
        return Promise.resolve(json(players.filter((p) => p.name.toLowerCase().includes(q))));
      }
      case "/api/v1/players/leaderboard": {
        const q = (url.searchParams.get("q") ?? "").toLowerCase();
        const tags = url.searchParams.getAll("tag");
        const filtered = leaderboardPlayers.filter((player) => player.name.toLowerCase().includes(q) && (!tags.length || tags.includes("TvT")));
        const start = Number(url.searchParams.get("after") ?? 0);
        const limit = Number(url.searchParams.get("limit") ?? 50);
        return Promise.resolve(json({
          players: filtered.slice(start, start + limit),
          nextCursor: start + limit < filtered.length ? String(start + limit) : undefined,
          total: filtered.length,
          recordings: 120,
          indexedRecordings: 110,
        }));
      }
      case "/api/v1/players/profile":
        if (url.searchParams.get("uid") === VIPER_UID) return Promise.resolve(json(viperProfile));
        return Promise.resolve(url.searchParams.get("name") === "Nosey" ? json(profile) : json({ detail: "player not found" }, 404));
      case "/api/v1/players/summary":
        return Promise.resolve(json({ players: 75, recordings: 15, participations: 315, kills: 415, deaths: 86 }));
      case "/api/v1/operations/summary":
        return Promise.resolve(json({ total: 15, worlds: ["altis"], tags: ["COOP", "TvT"], maxPlayers: 40, totalKills: 415 }));
      case "/api/v1/worlds":
        return Promise.resolve(json([{ name: "altis", displayName: "Altis Island" }]));
      default:
        return Promise.resolve(json({}));
    }
  });
}

function requests(pathname: string): URL[] {
  return (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls
    .map(([input]) => new URL(String(input), "http://localhost"))
    .filter((url) => url.pathname === pathname);
}

function RouteStub() {
  const location = useLocation();
  const state = () => location.state as { missionName?: string } | undefined;
  return <div data-testid="route-stub">{location.pathname} {state()?.missionName}</div>;
}

function renderPage(path = "/players") {
  window.history.replaceState(null, "", path);
  return render(() => (
    <Router root={(p) => <I18nProvider locale="en"><CustomizeProvider>{p.children}</CustomizeProvider></I18nProvider>}>
      <Route path="/players" component={PlayersPage} />
      <Route path="/" component={RouteStub} />
      <Route path="/recording/:id/:name" component={RouteStub} />
    </Router>
  ));
}

describe("PlayersPage", () => {
  beforeEach(() => { disableKillCount = false; mockServer(); });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    window.history.replaceState(null, "", "/");
  });

  it("hides personal kill counts and kill rankings when the privacy setting is enabled", async () => {
    disableKillCount = true;
    mockServer();
    renderPage("/players?name=Nosey");
    const card = await screen.findByTestId("player-profile");
    await vi.waitFor(() => expect(within(card).queryByText("K/D")).toBeNull());
    expect(screen.queryByText("5 / 2")).toBeNull();
    expect(within(card).queryByRole("columnheader", { name: "Kills" })).toBeNull();
    expect(within(card).queryByRole("columnheader", { name: "Deaths" })).toBeNull();
    expect(within(card).queryByText("Longest kill")).toBeNull();
  });

  it("keeps the leaderboard usable when both summaries fail", async () => {
    mockServer({ route: (url) => url.pathname.endsWith("/summary") ? Promise.resolve(json({}, 503)) : undefined });
    renderPage();
    expect(await screen.findByTestId("leaderboard-player-Nosey")).toBeDefined();
    expect(screen.queryByTestId("player-tag-COOP")).toBeNull();
    expect(requests("/api/v1/players/summary")).toHaveLength(1);
    expect(requests("/api/v1/operations/summary")).toHaveLength(1);
  });

  it("reloads the last remaining page when the leaderboard shrinks", async () => {
    const cursors: (string | null)[] = [];
    mockServer({
      route(url) {
        if (url.pathname !== "/api/v1/players/leaderboard") return;
        const after = url.searchParams.get("after");
        cursors.push(after);
        return Promise.resolve(json({
          players: after ? [] : leaderboardPlayers.slice(0, 1),
          total: cursors.includes("second") ? 1 : 51,
          nextCursor: cursors.includes("second") ? undefined : "second",
          recordings: 1,
          indexedRecordings: 1,
        }));
      },
    });
    renderPage();
    await screen.findByTestId("leaderboard-player-Nosey");
    await vi.waitFor(() => expect(screen.getByTestId("player-leaderboard").getAttribute("aria-busy")).toBe("false"));
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    await vi.waitFor(() => expect(cursors.slice(-3)).toEqual([null, "second", null]));
    expect(await screen.findByTestId("leaderboard-player-Nosey")).toBeDefined();
  });

  it("lists the most active players before a search", async () => {
    renderPage();
    expect(screen.getByText("Most active players")).toBeDefined();
    const nosey = await screen.findByTestId("player-Nosey");
    expect(nosey.textContent).toContain("3 missions · 5/1");
    expect(requests("/api/v1/players")[0].searchParams.get("limit")).toBe("50");
    const row = await screen.findByTestId("leaderboard-player-Nosey");
    expect(row.textContent).toContain("40.0%");
    expect(row.textContent).toContain("1.67");
    expect(within(row).queryByText(VIPER_UID)).toBeNull();
    expect(requests("/api/v1/players/leaderboard")[0].searchParams.get("limit")).toBe("50");
  });

  it("shows measured zero counts and the profile's K/D on the leaderboard", async () => {
    renderPage();
    const cells = (name: string) => Array.from(screen.getByTestId("leaderboard-player-" + name).querySelectorAll("td"), (cell) => cell.textContent);
    await screen.findByTestId("leaderboard-player-Viper");
    // Columns: missions, shots, hits, accuracy, kills, kill rate, deaths, K/D,
    // team hits, team kills, vehicle kills, kills per mission.
    const viper = cells("Viper");
    expect(viper[7]).toBe(killDeathRatio(4, 0));
    expect(viper[7]).toBe("4.00");
    expect(viper[9]).toBe("0");
    expect(viper[10]).toBe("1");
    const nomad = cells("Nomad");
    // Missing data is still distinguished from a measured zero.
    expect(nomad[1]).toBe("No data");
    expect(nomad[3]).toBe("No data");
    expect(nomad[7]).toBe("0.00");
    expect(nomad[9]).toBe("0");
    expect(nomad[10]).toBe("0");
  });

  it("filters and pages the full leaderboard and requests server-side sorting", async () => {
    const manyPlayers = Array.from({ length: 120 }, (_, index) => ({
      ...players[0],
      name: `Player ${index}`,
      kills: index,
      accuracy: 50,
      killRate: 20,
      kd: 2,
      killsPerMission: index / 2,
    }));
    mockServer({
      route: (url) => {
        if (url.pathname !== "/api/v1/players/leaderboard") return undefined;
        const q = (url.searchParams.get("q") ?? "").toLowerCase();
        const selected = url.searchParams.getAll("tag");
        const filtered = manyPlayers.filter((player) => player.name.toLowerCase().includes(q) && (!selected.length || selected.includes("COOP")));
        const start = Number(url.searchParams.get("after") ?? 0);
        const limit = Number(url.searchParams.get("limit") ?? 50);
        return Promise.resolve(json({
          players: filtered.slice(start, start + limit),
          nextCursor: start + limit < filtered.length ? String(start + limit) : undefined,
          total: filtered.length,
          recordings: 120,
          indexedRecordings: 110,
        }));
      },
    });
    renderPage();
    await screen.findByTestId("leaderboard-player-Player 49");
    expect(screen.queryByTestId("leaderboard-player-Player 50")).toBeNull();
    expect(screen.getByText("Showing 1–50 of 120 players")).toBeDefined();
    expect(screen.getByText("110 of 120 recordings indexed")).toBeDefined();

    expect(screen.getByRole("columnheader", { name: "Kills" }).getAttribute("aria-sort")).toBe("descending");
    fireEvent.click(screen.getByRole("button", { name: "Kills" }));
    await vi.waitFor(() => expect(requests("/api/v1/players/leaderboard").length).toBeGreaterThan(1));
    const sortedRequests = requests("/api/v1/players/leaderboard");
    const sortedRequest = sortedRequests[sortedRequests.length - 1];
    expect(sortedRequest.searchParams.get("sort")).toBe("kills");
    expect(sortedRequest.searchParams.get("dir")).toBe("asc");

    fireEvent.click(screen.getByTestId("player-tag-COOP"));
    await vi.waitFor(() => {
      const current = requests("/api/v1/players/leaderboard");
      expect(current[current.length - 1]?.searchParams.getAll("tag")).toEqual(["COOP"]);
    });
    await vi.waitFor(() => expect(screen.getByTestId("player-leaderboard").getAttribute("aria-busy")).toBe("false"));
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    await vi.waitFor(() => {
      const current = requests("/api/v1/players/leaderboard");
      expect(current[current.length - 1]?.searchParams.get("after")).toBe("50");
    });
    await screen.findByTestId("leaderboard-player-Player 50");
    const pagedRequests = requests("/api/v1/players/leaderboard");
    expect(pagedRequests[pagedRequests.length - 1]?.searchParams.get("after")).toBe("50");
    expect(screen.getByText("Showing 51–100 of 120 players")).toBeDefined();
    await vi.waitFor(() => expect(screen.getByTestId("player-leaderboard").getAttribute("aria-busy")).toBe("false"));
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    await screen.findByTestId("leaderboard-player-Player 119");
    await vi.waitFor(() => expect(screen.getByTestId("player-leaderboard").getAttribute("aria-busy")).toBe("false"));
    expect((screen.getByRole("button", { name: "Next page" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Previous page" }));
    await screen.findByTestId("leaderboard-player-Player 50");

    expect(screen.getByRole("columnheader", { name: "Kills" }).getAttribute("aria-sort")).toBe("ascending");
    fireEvent.click(screen.getByRole("button", { name: "Kills" }));
    await vi.waitFor(() => {
      const current = requests("/api/v1/players/leaderboard");
      expect(current[current.length - 1]?.searchParams.has("after")).toBe(false);
    });
    expect(requests("/api/v1/players/leaderboard")).toHaveLength(pagedRequests.length + 3);

    fireEvent.click(screen.getByRole("button", { name: "Player" }));
    await vi.waitFor(() => {
      const current = requests("/api/v1/players/leaderboard");
      expect(current[current.length - 1]?.searchParams.get("sort")).toBe("name");
      expect(current[current.length - 1]?.searchParams.get("dir")).toBe("asc");
    });
  });

  it("uses the UID in links while hiding it from the roster and profile", async () => {
    renderPage();
    const row = await screen.findByTestId("player-Viper");
    fireEvent.click(row);
    const card = await screen.findByTestId("player-profile");
    expect(window.location.search).toBe(`?uid=${VIPER_UID}`);
    expect(row.className).toContain("listItemActive");
    expect(screen.getByTestId("player-Nosey").className).not.toContain("listItemActive");
    expect(within(card).getByRole("heading", { name: "Viper" })).toBeDefined();
    expect(screen.getByTestId("players-page").textContent).not.toMatch(new RegExp(`Steam ID|${VIPER_UID}`));
    expect(screen.getByTestId("player-aliases").textContent).toBe("Other names: Ghost, V1per");
    expect(requests("/api/v1/players/profile")[0].searchParams.get("uid")).toBe(VIPER_UID);

    // A player without a UID replaces the uid in the link with their name.
    fireEvent.click(screen.getByTestId("player-Nosey"));
    await vi.waitFor(() => expect(window.location.search).toBe("?name=Nosey"));
    expect(await screen.findByRole("heading", { name: "Nosey" })).toBeDefined();
    expect(screen.queryByTestId("player-aliases")).toBeNull();
  });

  it("replaces a legacy name or alias that is a raw Steam UID", async () => {
    mockServer({
      route: (url) => {
        if (url.pathname === "/api/v1/players/leaderboard") {
          return Promise.resolve(json({ players: [{ ...players[2], name: VIPER_UID }], total: 1 }));
        }
        if (url.pathname === "/api/v1/players") return Promise.resolve(json([{ ...players[2], name: VIPER_UID }]));
        if (url.pathname === "/api/v1/players/profile") {
          return Promise.resolve(json({ ...viperProfile, name: VIPER_UID, aliases: [VIPER_UID] }));
        }
        return undefined;
      },
    });
    renderPage();
    const leaderboardRow = await screen.findByTestId("leaderboard-player-unknown");
    fireEvent.click(within(leaderboardRow).getByRole("button", { name: "No data available" }));
    const card = await screen.findByTestId("player-profile");
    expect(screen.getByTestId("players-page").textContent).not.toContain(VIPER_UID);
    expect(screen.getByTestId("player-unknown").textContent).not.toContain(VIPER_UID);
    expect(within(card).getByRole("heading", { name: "No data available" })).toBeDefined();
    expect(screen.getByTestId("player-aliases").textContent).not.toContain(VIPER_UID);
  });

  it("opens a linked Steam UID even when it is not in the list", async () => {
    mockServer({ route: (url) => (url.pathname === "/api/v1/players" ? Promise.resolve(json([])) : undefined) });
    renderPage(`/players?uid=${VIPER_UID}&name=ignored`);
    expect(await screen.findByTestId("player-profile")).toBeDefined();
    expect(requests("/api/v1/players/profile")[0].searchParams.toString()).toBe(`uid=${VIPER_UID}`);
  });

  it("searches by name once typing pauses", async () => {
    renderPage();
    await screen.findByTestId("player-Nomad");
    fireEvent.input(screen.getByTestId("players-search"), { target: { value: " nos " } });
    await vi.waitFor(() => expect(screen.queryByTestId("player-Nomad")).toBeNull(), { timeout: PLAYER_SEARCH_DEBOUNCE_MS + 1000 });
    expect(screen.getByTestId("player-Nosey")).toBeDefined();
    expect(screen.queryByText("Most active players")).toBeNull();
    const searches = requests("/api/v1/players");
    expect(searches[searches.length - 1].searchParams.get("q")).toBe("nos");
  });

  it("says when no player matches, also when the search fails", async () => {
    mockServer({ route: (url) => (url.searchParams.get("q") === "broken" ? Promise.resolve(json({}, 500)) : undefined) });
    renderPage();
    await screen.findByTestId("player-Nosey");
    fireEvent.input(screen.getByTestId("players-search"), { target: { value: "zzz" } });
    expect((await screen.findAllByText("No players found", undefined, { timeout: 1500 })).length).toBeGreaterThan(0);
    fireEvent.input(screen.getByTestId("players-search"), { target: { value: "broken" } });
    await vi.waitFor(() => expect(requests("/api/v1/players").some((u) => u.searchParams.get("q") === "broken")).toBe(true), { timeout: 1500 });
    expect((await screen.findAllByText("No players found")).length).toBeGreaterThan(0);
  });

  it("shows a player's profile and links it", async () => {
    const observedRecordings = [
      { ...profile.recordings[0], participation: { playTimeSeconds: 1800, distanceTraveledMeters: 850, commander: true } },
      { ...profile.recordings[1], participation: { playTimeSeconds: 300, distanceTraveledMeters: 125, commander: false } },
    ];
    mockServer({
      route: (url) => url.pathname === "/api/v1/players/profile"
        ? Promise.resolve(json({ ...profile, recordings: observedRecordings }))
        : undefined,
    });
    renderPage();
    fireEvent.click(await screen.findByTestId("player-Nosey"));
    const card = await screen.findByTestId("player-profile");
    expect(window.location.search).toBe("?name=Nosey");
    expect(card.textContent).toContain("Observed time in game");
    expect(screen.getByTestId("player-Nosey").className).toContain("listItemActive");

    expect(within(card).getByRole("heading", { name: "Nosey" })).toBeDefined();
    expect(card.textContent).toContain("First played 2024-01-01 · Last played 2024-05-01");
    for (const [label, value] of [["Missions", "3"], ["K/D", "2.50"], ["Mission recording time", "1h 10m"]]) {
      const tile = within(card).getAllByText(label).map((el) => el.parentElement!).find((el) => el.querySelector("span")?.textContent === value);
      expect(tile, label).toBeDefined();
    }
    for (const [label, value] of [["Observed time in game", "35m"], ["Distance traveled", "975 m"], ["Command roles", "1"]]) {
      const tile = within(card).getAllByText(label).map((el) => el.parentElement!).find((el) => el.querySelector("span")?.textContent === value);
      expect(tile, label).toBeDefined();
    }
    expect(card.textContent).toContain("BLUFOR · 2");
    expect(card.textContent).toContain("LOGIC · 1");

    const thunder = screen.getByTestId("player-recording-7");
    expect(thunder.textContent).toContain("Altis Island");
    expect(thunder.textContent).toContain("BLUFOR");
    expect(thunder.textContent).toContain("Rifleman");
    expect(screen.getByTestId("player-recording-8").textContent).toContain("stratis");
    expect(screen.getByText("Recorded missions by month")).toBeDefined();
    expect(within(card).getByRole("tablist", { name: "Player profile sections" })).toBeDefined();
    expect(within(card).getByRole("tab", { name: "Activity", selected: true })).toBeDefined();
    expect(within(card).getAllByRole("tabpanel")).toHaveLength(1);
    expect(within(card).queryByRole("heading", { name: "Combat record" })).toBeNull();
  });

  it("shows only the active statistics tab and keeps it in the profile link", async () => {
    renderPage("/players?name=Nosey");
    const card = await screen.findByTestId("player-profile");

    fireEvent.click(within(card).getByRole("tab", { name: "Activity", selected: true }));
    expect(window.location.hash).toBe("");
    expect(requests("/api/v1/players/profile")).toHaveLength(1);
    const activity = within(card).getByRole("tabpanel", { name: "Activity" });
    expect(activity.textContent).toContain("3 missions");
    expect(activity.textContent).not.toContain("player_missions_count");
    const monthChart = within(activity).getByRole("list", { name: "Recorded missions by month" });
    const monthLabels = within(monthChart).getAllByRole("listitem").map((el) => el.getAttribute("aria-label"));
    expect(monthLabels).toContain("2024-01: 1 missions");
    expect(monthLabels.every((label) => label !== null && !label.includes("player_missions_count"))).toBe(true);

    fireEvent.click(within(card).getByRole("tab", { name: "Mission maker" }));
    const maker = await within(card).findByRole("tabpanel", { name: "Mission maker" });
    expect(maker.textContent).toContain("Credited missions");
    expect(within(card).getAllByRole("tabpanel")).toEqual([maker]);
    expect(window.location.pathname + window.location.search + window.location.hash).toBe("/players?name=Nosey#player-maker");

    fireEvent.click(within(card).getByRole("tab", { name: "Medical" }));
    const medical = await within(card).findByRole("tabpanel", { name: "Medical" });
    expect(medical.textContent).toContain("1 missions / 2 missions");
    expect(medical.textContent).not.toContain("player_missions_count");
    expect(medical.textContent).toContain("1.0 per measured mission");
    expect(within(card).getAllByRole("tabpanel")).toEqual([medical]);

    fireEvent.click(within(card).getByRole("tab", { name: "Combat record" }));
    const combat = await within(card).findByRole("tabpanel", { name: "Combat record" });
    expect(combat.textContent).toContain("2 missions");
    expect(combat.textContent).not.toContain("player_missions_count");
    expect(within(combat).getByRole("row", { name: /Kills 3 1\.5/ })).toBeDefined();
    expect(within(combat).getByRole("columnheader", { name: "Average / mission" })).toBeDefined();
    expect(within(card).getAllByRole("tabpanel")).toEqual([combat]);
  });

  it("shows years on the activity chart when its months cross a year boundary", async () => {
    mockServer({
      route: (url) => url.pathname === "/api/v1/players/profile"
        ? Promise.resolve(json({
            ...profile,
            recordings: [
              { ...profile.recordings[0], date: "2024-01-01" },
              { ...profile.recordings[1], date: "2023-12-01" },
            ],
          }))
        : undefined,
    });
    renderPage("/players?name=Nosey");
    const chart = await screen.findByRole("list", { name: "Recorded missions by month" });
    expect(within(chart).getByText("Dec 2023")).toBeDefined();
    expect(within(chart).getByText("Jan 2024")).toBeDefined();
  });

  it("shows aggregate player index totals", async () => {
    renderPage();
    const index = await screen.findByLabelText("Indexed player data");
    expect(index.textContent).toContain("75Players");
    expect(index.textContent).toContain("315Player appearances");
    expect(requests("/api/v1/players/summary")).toHaveLength(1);
  });

  it("opens a profile from the full leaderboard", async () => {
    mockServer({
      route: (url) => url.pathname === "/api/v1/players/leaderboard"
        ? Promise.resolve(json({ players: [{ ...players[0], combat: { shots: 12, hits: 4, teamHits: 1 } }], total: 1 }))
        : undefined,
    });
    renderPage();
    const row = await screen.findByTestId("leaderboard-player-Nosey");
    fireEvent.click(within(row).getByRole("button", { name: "Nosey" }));
    expect(await screen.findByRole("heading", { name: "Nosey" })).toBeDefined();
  });

  it("averages measured shots and links individual mission combat reports", async () => {
    const measured = { ...profile.recordings[0], combat: { shots: 20, hits: 6, teamHits: 2, longestKillDistance: 340 } };
    mockServer({
      route: (url) => url.pathname === "/api/v1/players/profile"
        ? Promise.resolve(json({ ...profile, recordings: [measured, profile.recordings[1]] }))
        : undefined,
    });
    renderPage("/players?name=Nosey#player-other");
    const panel = await screen.findByRole("tabpanel", { name: "Combat record" });
    expect(within(panel).getByRole("row", { name: /Recorded shots 20 20\.0/ })).toBeDefined();
    expect(within(panel).getByRole("row", { name: /Op Thunder.*340 m/ })).toBeDefined();
    expect(within(panel).getByRole("link", { name: "Op Thunder" }).getAttribute("href")).toBe("/statistics?mission=7");
  });

  it("keeps missing medical tracking distinct from measured zero events", async () => {
    mockServer({ route: (url) => (url.pathname === "/api/v1/players/profile" ? Promise.resolve(json({ ...profile, authoredRecordings: [], recordings: profile.recordings.map(({ medical: _medical, ...mission }) => mission) })) : undefined) });
    renderPage("/players?name=Nosey#player-medical");
    const medical = await screen.findByRole("tabpanel", { name: "Medical" });
    expect(medical.textContent).toContain("0 missions / 2 missions");
    expect(medical.textContent).not.toContain("player_missions_count");
    expect(await screen.findByText("No medical snapshots are available in these recordings.")).toBeDefined();
    fireEvent.click(screen.getByRole("tab", { name: "Mission maker" }));
    expect(await screen.findByText("No recordings are credited to this player by author name.")).toBeDefined();
  });

  it("opens a recording from the profile", async () => {
    renderPage("/players?name=Nosey");
    const link = await screen.findByRole("link", { name: "Op Thunder" });
    expect(link.getAttribute("href")).toBe("/recording/7/op_thunder");
    link.focus();
    expect(document.activeElement).toBe(link);
    fireEvent.click(link);
    expect((await screen.findByTestId("route-stub")).textContent).toBe("/recording/7/op_thunder Op Thunder");
  });

  it("opens a linked tab as soon as the profile loads", async () => {
    renderPage("/players?name=Nosey#player-medical");
    const panel = await screen.findByRole("tabpanel", { name: "Medical" });
    const tab = screen.getByRole("tab", { name: "Medical", selected: true });
    expect(tab.getAttribute("aria-controls")).toBe(panel.id);
    expect(screen.getAllByRole("tabpanel")).toEqual([panel]);
    expect(screen.queryByTestId("player-recording-7")).toBeNull();
  });

  it("wraps keyboard navigation and keeps only the active tab in the focus order", async () => {
    renderPage("/players?name=Nosey");
    const activity = await screen.findByRole("tab", { name: "Activity", selected: true });
    activity.focus();
    fireEvent.keyDown(activity, { key: "Tab" });
    expect(document.activeElement).toBe(activity);
    fireEvent.keyDown(activity, { key: "ArrowLeft" });
    const combat = await screen.findByRole("tab", { name: "Combat record", selected: true });
    expect(document.activeElement).toBe(combat);
    expect(activity.tabIndex).toBe(-1);
    expect(combat.tabIndex).toBe(0);

    fireEvent.keyDown(combat, { key: "ArrowRight" });
    expect(await screen.findByRole("tab", { name: "Activity", selected: true })).toBe(document.activeElement);
    fireEvent.keyDown(activity, { key: "End" });
    expect(await screen.findByRole("tab", { name: "Combat record", selected: true })).toBe(document.activeElement);
    fireEvent.keyDown(combat, { key: "Home" });
    expect(await screen.findByRole("tab", { name: "Activity", selected: true })).toBe(document.activeElement);
  });

  it("preserves click-row recording navigation", async () => {
    renderPage("/players?name=Nosey");
    fireEvent.click(await screen.findByTestId("player-recording-7"));
    expect((await screen.findByTestId("route-stub")).textContent).toBe("/recording/7/op_thunder Op Thunder");
  });

  it("hides the sides of a player who never had one", async () => {
    mockServer({
      route: (url) => (url.pathname === "/api/v1/players/profile" ? Promise.resolve(json({ ...profile, sides: {} })) : undefined),
    });
    renderPage("/players?name=Nosey");
    const card = await screen.findByTestId("player-profile");
    expect(card.textContent).not.toContain("Sides played");
  });

  it("explains a player without indexed recordings", async () => {
    renderPage("/players?name=Ghost");
    expect(await screen.findByTestId("player-missing")).toBeDefined();
  });

  it("explains a profile that failed to load", async () => {
    mockServer({ route: (url) => (url.pathname === "/api/v1/players/profile" ? Promise.resolve(json({}, 500)) : undefined) });
    renderPage("/players?name=Nosey");
    expect(await screen.findByTestId("player-failed")).toBeDefined();
  });

  it("keeps a player's profile when an earlier request for them fails after it", async () => {
    const answers: Array<{ url: URL; answer: (r: Response) => void }> = [];
    mockServer({
      route: (url) => (url.pathname === "/api/v1/players/profile"
        ? new Promise<Response>((resolve) => answers.push({ url, answer: resolve }))
        : undefined),
    });
    renderPage();
    fireEvent.click(await screen.findByTestId("player-Nosey"));
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    fireEvent.click(screen.getByTestId("player-Viper"));
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    fireEvent.click(screen.getByTestId("player-Nosey"));
    await vi.waitFor(() => expect(answers).toHaveLength(3));
    expect(answers.map(({ url }) => url.searchParams.toString())).toEqual(["name=Nosey", `uid=${VIPER_UID}`, "name=Nosey"]);

    answers[2].answer(json(profile));
    expect(within(await screen.findByTestId("player-profile")).getByRole("heading", { name: "Nosey" })).toBeDefined();
    answers[0].answer(json({}, 500));
    answers[1].answer(json(viperProfile));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByTestId("player-failed")).toBeNull();
    expect(within(screen.getByTestId("player-profile")).getByRole("heading", { name: "Nosey" })).toBeDefined();
  });

  it("keeps a search's players when an earlier request for it fails after them", async () => {
    const answers: Array<{ q: string | null; answer: (r: Response) => void }> = [];
    mockServer({
      route: (url) => (url.pathname === "/api/v1/players"
        ? new Promise<Response>((resolve) => answers.push({ q: url.searchParams.get("q"), answer: resolve }))
        : undefined),
    });
    renderPage();
    const search = screen.getByTestId("players-search");
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    fireEvent.input(search, { target: { value: "nos" } });
    await vi.waitFor(() => expect(answers).toHaveLength(2), { timeout: PLAYER_SEARCH_DEBOUNCE_MS + 1000 });
    fireEvent.input(search, { target: { value: "" } });
    await vi.waitFor(() => expect(answers).toHaveLength(3), { timeout: PLAYER_SEARCH_DEBOUNCE_MS + 1000 });
    expect(answers.map(({ q }) => q)).toEqual(["", "nos", ""]);

    answers[2].answer(json(players));
    expect(await screen.findByTestId("player-Nomad")).toBeDefined();
    answers[0].answer(json({}, 500));
    answers[1].answer(json([players[0]]));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText("No players found")).toBeNull();
    expect(screen.getByTestId("player-Nomad")).toBeDefined();
    expect(screen.getByTestId("player-Viper")).toBeDefined();
  });

  it("shows the profile as loading until it arrives", async () => {
    let answer: (r: Response) => void = () => {};
    mockServer({
      route: (url) => (url.pathname === "/api/v1/players/profile" ? new Promise<Response>((resolve) => { answer = resolve; }) : undefined),
    });
    renderPage("/players?name=Nosey");
    await vi.waitFor(() => expect(requests("/api/v1/players/profile")).toHaveLength(1));
    expect(screen.getAllByText("Loading...").length).toBeGreaterThan(0);
    answer(json(profile));
    expect(await screen.findByTestId("player-profile")).toBeDefined();
  });

  it("falls back to stored world names when the maps cannot be read", async () => {
    mockServer({ route: (url) => (url.pathname === "/api/v1/worlds" ? Promise.reject(new Error("offline")) : undefined) });
    renderPage("/players?name=Nosey");
    expect((await screen.findByTestId("player-recording-7")).textContent).toContain("altis");
  });

  it("hides kill counts and avoids kill-derived ranking while /customize is pending or failed", async () => {
    let resolveCustomize!: (r: Response) => void;
    mockServer({
      route: (url) => (url.pathname === "/api/v1/customize" ? new Promise<Response>((resolve) => { resolveCustomize = resolve; }) : undefined),
    });
    renderPage("/players");
    await screen.findByTestId("player-leaderboard");
    expect(requests("/api/v1/players/leaderboard")[0].searchParams.get("sort")).toBe("missions");
    expect(screen.queryByRole("columnheader", { name: /Kills/i })).toBeNull();

    resolveCustomize(json({ enabled: false, disableKillCount: true }));
    await new Promise((r) => setTimeout(r, 10));
    expect(screen.queryByRole("columnheader", { name: /Kills/i })).toBeNull();

    cleanup();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockServer({
      route: (url) => (url.pathname === "/api/v1/customize" ? Promise.reject(new Error("offline")) : undefined),
    });
    renderPage("/players");
    await screen.findByTestId("player-leaderboard");
    await vi.waitFor(() => expect(errSpy).toHaveBeenCalled());
    expect(requests("/api/v1/players/leaderboard")[0].searchParams.get("sort")).toBe("missions");
    expect(screen.queryByRole("columnheader", { name: /Kills/i })).toBeNull();
  });

});

describe("killDeathRatio", () => {
  it("divides kills by deaths, counting no deaths as one", () => {
    expect(killDeathRatio(5, 2)).toBe("2.50");
    expect(killDeathRatio(3, 0)).toBe("3.00");
    expect(killDeathRatio(0, 4)).toBe("0.00");
  });
});

describe("buildActivityMonths", () => {
  it("returns the latest twelve calendar months in chronological order with quiet months", () => {
    expect(buildActivityMonths([
      { date: "2025-11-30" },
      { date: "2026-02-01" },
      { date: "not-a-date" },
    ])).toEqual([
      ["2025-03", 0], ["2025-04", 0], ["2025-05", 0], ["2025-06", 0],
      ["2025-07", 0], ["2025-08", 0], ["2025-09", 0], ["2025-10", 0],
      ["2025-11", 1], ["2025-12", 0], ["2026-01", 0], ["2026-02", 1],
    ]);
  });
});
