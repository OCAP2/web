import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, cleanup, fireEvent, screen, within } from "@solidjs/testing-library";
import { Router, Route, useLocation } from "@solidjs/router";
import { I18nProvider } from "../../../hooks/useLocale";
import { PlayersPage } from "..";
import { PLAYER_SEARCH_DEBOUNCE_MS, killDeathRatio } from "../PlayersPage";
import type { PlayerProfile, PlayerSummary } from "../../../data/types";

const VIPER_UID = "76561190000000005";

const players: PlayerSummary[] = [
  { name: "Nosey", missions: 3, kills: 5, deaths: 1, lastPlayed: "2024-05-01" },
  { name: "Nomad", missions: 1, kills: 0, deaths: 2, lastPlayed: "2024-04-01" },
  { uid: VIPER_UID, name: "Viper", missions: 2, kills: 4, deaths: 0, lastPlayed: "2024-06-01" },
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
  recordings: [
    { operationId: "7", missionName: "Op Thunder", worldName: "altis", date: "2024-05-01", tag: "TvT", filename: "op_thunder", missionDuration: 3600, name: "Nosey", side: "WEST", role: "Rifleman", group: "Alpha", kills: 3, vehicleKills: 1, teamKills: 0, deaths: 1 },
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
      case "/api/v1/players": {
        const q = (url.searchParams.get("q") ?? "").toLowerCase();
        return Promise.resolve(json(players.filter((p) => p.name.toLowerCase().includes(q))));
      }
      case "/api/v1/players/profile":
        if (url.searchParams.get("uid") === VIPER_UID) return Promise.resolve(json(viperProfile));
        return Promise.resolve(url.searchParams.get("name") === "Nosey" ? json(profile) : json({ detail: "player not found" }, 404));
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
    <Router root={(p) => <I18nProvider locale="en">{p.children}</I18nProvider>}>
      <Route path="/players" component={PlayersPage} />
      <Route path="/" component={RouteStub} />
      <Route path="/recording/:id/:name" component={RouteStub} />
    </Router>
  ));
}

describe("PlayersPage", () => {
  beforeEach(() => mockServer());
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    window.history.replaceState(null, "", "/");
  });

  it("lists the most active players before a search", async () => {
    renderPage();
    expect(screen.getByText("Most active players")).toBeDefined();
    expect(screen.getByText("Pick a player to see their profile")).toBeDefined();
    const nosey = await screen.findByTestId("player-Nosey");
    expect(nosey.textContent).toContain("3 missions · 5/1");
    expect(requests("/api/v1/players")[0].searchParams.get("limit")).toBe("50");
  });

  it("marks the players recorded without a Steam UID", async () => {
    renderPage();
    expect((await screen.findByTestId("player-Nosey")).textContent).toContain("no Steam ID");
    expect(screen.getByTestId(`player-${VIPER_UID}`).textContent).not.toContain("no Steam ID");
  });

  it("links a player with a Steam UID by it and shows their other names", async () => {
    renderPage();
    fireEvent.click(await screen.findByTestId(`player-${VIPER_UID}`));
    const card = await screen.findByTestId("player-profile");
    expect(window.location.search).toBe(`?uid=${VIPER_UID}`);
    expect(screen.getByTestId(`player-${VIPER_UID}`).className).toContain("listItemActive");
    expect(screen.getByTestId("player-Nosey").className).not.toContain("listItemActive");
    expect(within(card).getByRole("heading", { name: "Viper" })).toBeDefined();
    expect(screen.getByTestId("player-identity").textContent).toBe(`Steam ID ${VIPER_UID}`);
    expect(screen.getByTestId("player-aliases").textContent).toBe("Other names: Ghost, V1per");
    expect(requests("/api/v1/players/profile")[0].searchParams.get("uid")).toBe(VIPER_UID);

    // A player without a UID replaces the uid in the link with their name.
    fireEvent.click(screen.getByTestId("player-Nosey"));
    await vi.waitFor(() => expect(window.location.search).toBe("?name=Nosey"));
    expect(await screen.findByText("Recorded without a Steam ID, so matched by in-game name")).toBeDefined();
    expect(screen.queryByTestId("player-aliases")).toBeNull();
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
    expect(await screen.findByText("No players found", undefined, { timeout: 1500 })).toBeDefined();
    fireEvent.input(screen.getByTestId("players-search"), { target: { value: "broken" } });
    await vi.waitFor(() => expect(requests("/api/v1/players").some((u) => u.searchParams.get("q") === "broken")).toBe(true), { timeout: 1500 });
    expect(await screen.findByText("No players found")).toBeDefined();
  });

  it("shows a player's profile and links it", async () => {
    renderPage();
    fireEvent.click(await screen.findByTestId("player-Nosey"));
    const card = await screen.findByTestId("player-profile");
    expect(window.location.search).toBe("?name=Nosey");
    expect(screen.getByTestId("player-Nosey").className).toContain("listItemActive");

    expect(within(card).getByRole("heading", { name: "Nosey" })).toBeDefined();
    expect(card.textContent).toContain("First played 2024-01-01 · Last played 2024-05-01");
    for (const [label, value] of [["Missions", "3"], ["Kills", "5"], ["Deaths", "2"], ["K/D", "2.50"], ["Vehicle kills", "1"], ["Team kills", "1"]]) {
      const tile = within(card).getAllByText(label).map((el) => el.parentElement!).find((el) => el.textContent === value + label);
      expect(tile, label).toBeDefined();
    }
    expect(card.textContent).toContain("BLUFOR · 2");
    expect(card.textContent).toContain("LOGIC · 1");

    const thunder = screen.getByTestId("player-recording-7");
    expect(thunder.textContent).toContain("Altis Island");
    expect(thunder.textContent).toContain("BLUFOR");
    expect(thunder.textContent).toContain("Rifleman");
    expect(screen.getByTestId("player-recording-8").textContent).toContain("stratis");
  });

  it("opens a recording from the profile", async () => {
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
    fireEvent.click(screen.getByTestId(`player-${VIPER_UID}`));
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
    expect(screen.getByTestId(`player-${VIPER_UID}`)).toBeDefined();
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

  it("goes back to the recordings", async () => {
    renderPage();
    fireEvent.click(screen.getByTestId("players-back"));
    expect((await screen.findByTestId("route-stub")).textContent).toContain("/");
  });
});

describe("killDeathRatio", () => {
  it("divides kills by deaths, counting no deaths as one", () => {
    expect(killDeathRatio(5, 2)).toBe("2.50");
    expect(killDeathRatio(3, 0)).toBe("3.00");
    expect(killDeathRatio(0, 4)).toBe("0.00");
  });
});
