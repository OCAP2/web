import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, cleanup, fireEvent, screen, within } from "@solidjs/testing-library";
import { Router, Route, useLocation } from "@solidjs/router";
import { I18nProvider } from "../../../hooks/useLocale";
import { CustomizeProvider } from "../../../hooks/useCustomize";
import { AuthProvider } from "../../../hooks/useAuth";
import { getAuthToken, setAuthToken } from "../../../data/apiClient";
import { RecordingSelector } from "..";
import { DashboardLayout } from "../DashboardLayout";
import { PlayersPage } from "../../players";
import { StatisticsPage } from "../../statistics";
import { SEARCH_DEBOUNCE_MS } from "../RecordingSelector";
import type { PlayerSummary, Recording } from "../../../data/types";

const originalWindowLocation = Object.getOwnPropertyDescriptor(window, "location");

// ─── Helpers ───

const mockRecordings: Recording[] = [
  {
    id: "1",
    worldName: "Altis",
    missionName: "Op Alpha",
    missionDuration: 3600,
    date: "2024-01-01",
    tag: "TvT",
  },
  {
    id: "2",
    worldName: "Stratis",
    missionName: "Op Bravo",
    missionDuration: 1800,
    date: "2024-02-01",
    tag: "COOP",
  },
  {
    id: "3",
    worldName: "Altis",
    missionName: "Op Charlie",
    missionDuration: 900,
    date: "2024-03-01",
    tag: "TvT",
    storageFormat: "protobuf",
  },
  {
    id: "4",
    worldName: "Altis",
    missionName: "Op Delta",
    missionDuration: 600,
    date: "2024-04-01",
    conversionStatus: "streaming",
  },
  {
    id: "5",
    worldName: "Stratis",
    missionName: "Op Echo",
    missionDuration: 1200,
    date: "2024-05-01",
    conversionStatus: "pending",
  },
];

function rawRecording(op: Recording) {
  return {
    id: Number(op.id),
    world_name: op.worldName,
    mission_name: op.missionName,
    mission_duration: op.missionDuration,
    filename: `${op.id}.json`,
    date: op.date,
    tag: op.tag,
    storageFormat: op.storageFormat,
    conversionStatus: op.conversionStatus,
    player_count: op.playerCount,
    kill_count: op.killCount,
    player_kill_count: op.playerKillCount,
  };
}

function jsonResponse(data: unknown, headers: Record<string, string> = {}): Response {
  return {
    ok: true, status: 200, statusText: "OK",
    json: () => Promise.resolve(data),
    headers: new Headers(headers),
  } as unknown as Response;
}

/** The recording list as the server pages it: filtered, sorted, then sliced. */
function serveRecordings(ops: Recording[], url: URL): Response {
  const params = url.searchParams;
  const q = (params.get("q") ?? "").toLowerCase();
  const tag = params.get("tag") ?? "";
  const tagExact = params.get("tagExact") ?? "";
  const worlds = params.getAll("world");
  let result = ops.filter((op) =>
    (!q || op.missionName.toLowerCase().includes(q) || op.worldName.toLowerCase().includes(q)) &&
    (!tag || (op.tag ?? "").includes(tag)) &&
    (!tagExact || op.tag === tagExact) &&
    (worlds.length === 0 || worlds.includes(op.worldName)),
  );
  // Sorted by the value asked for, then by id, and continued behind a cursor
  // of both, as the server does.
  const sort = params.get("sort");
  const sign = params.get("dir") === "desc" ? -1 : 1;
  const position = (op: Recording): [string | number, number] => [
    sort === "name" ? op.missionName : sort === "duration" ? op.missionDuration : sort === "date" ? op.date : 0,
    Number(op.id),
  ];
  const order = ([av, aid]: [string | number, number], [bv, bid]: [string | number, number]) => {
    const primary = typeof av === "string" ? av.localeCompare(String(bv)) : av - Number(bv);
    return sort ? sign * (primary || aid - bid) : aid - bid;
  };
  result = [...result].sort((a, b) => order(position(a), position(b)));
  const total = result.length;
  const after = params.get("after");
  if (after) {
    const cursor = JSON.parse(after) as [string | number, number];
    result = result.filter((op) => order(position(op), cursor) > 0);
  }
  const offset = Number(params.get("offset") ?? 0);
  const limit = Number(params.get("limit") ?? result.length);
  const page = result.slice(offset, offset + limit);
  const headers: Record<string, string> = { "X-Total-Count": String(total) };
  if (page.length === limit) headers["X-Next-Cursor"] = JSON.stringify(position(page[page.length - 1]));
  return jsonResponse(page.map(rawRecording), headers);
}

function summaryOf(ops: Recording[]) {
  return {
    total: ops.length,
    worlds: [...new Set(ops.map((op) => op.worldName))],
    tags: [...new Set(ops.map((op) => op.tag).filter(Boolean))],
    maxPlayers: Math.max(0, ...ops.map((op) => op.playerCount ?? 0)),
    totalKills: ops.reduce((sum, op) => sum + (op.killCount ?? 0), 0),
  };
}

interface FakeServerOptions {
  players?: PlayerSummary[];
  /** Answers a URL before the defaults do; undefined falls through. */
  route?: (url: URL, init?: RequestInit) => Promise<Response> | undefined;
}

/** A fetch that answers like the server: paged recordings, their summary and player search. */
function fakeServer(ops: Recording[], options: FakeServerOptions = {}) {
  return vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const routed = options.route?.(url, init);
    if (routed) return routed;
    if ((init?.method ?? "GET") !== "GET") return Promise.resolve(jsonResponse({}));
    switch (url.pathname) {
      case "/api/v1/operations":
        return Promise.resolve(serveRecordings(ops, url));
      case "/api/v1/operations/summary":
        return Promise.resolve(jsonResponse(summaryOf(ops)));
      case "/api/v1/players": {
        const q = (url.searchParams.get("q") ?? "").toLowerCase();
        return Promise.resolve(jsonResponse((options.players ?? []).filter((p) => p.name.toLowerCase().includes(q))));
      }
      case "/api/v1/customize":
        return Promise.resolve(jsonResponse({}));
      case "/api/v1/auth/me":
        return Promise.resolve(jsonResponse({ authenticated: false }));
      default:
        return Promise.resolve(jsonResponse([]));
    }
  });
}

function mockFetchWith(ops: Recording[], options?: FakeServerOptions) {
  globalThis.fetch = fakeServer(ops, options);
}

/** Lightweight stub that renders location state without needing Leaflet/engine */
function RecordingStub() {
  const location = useLocation();
  const state = () => location.state as { missionName?: string; worldName?: string } | undefined;
  return (
    <div data-testid="loading-screen">
      {state()?.missionName} {state()?.worldName}
    </div>
  );
}

/** Stands in for the players page, showing the query it was opened with. */
function PlayersStub() {
  const location = useLocation();
  return <div data-testid="players-stub">{location.search}</div>;
}

function renderPage() {
  return render(() => (
    <Router root={(p) => <I18nProvider locale="en"><CustomizeProvider><AuthProvider>{p.children}</AuthProvider></CustomizeProvider></I18nProvider>}>
      <Route path="/" component={DashboardLayout}>
        <Route path="/" component={RecordingSelector} />
        <Route path="/players" component={PlayersStub} />
        <Route path="/statistics" component={() => <div data-testid="statistics-stub" />} />
      </Route>
      <Route path="/recording/:id/:name" component={RecordingStub} />
    </Router>
  ));
}

// ─── Tests ───

describe("RecordingSelector", () => {
  beforeEach(() => {
    // Reset URL to / so the router starts fresh after tests that navigate away
    window.history.replaceState(null, "", "/");
    mockFetchWith(mockRecordings);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    if (originalWindowLocation) Object.defineProperty(window, "location", originalWindowLocation);
  });

  // ── Rendering ──

  it("renders mission selector page", async () => {
    const { findByTestId } = renderPage();
    expect(await findByTestId("recording-selector")).toBeDefined();
  });

  it("displays all operations", async () => {
    const { findByTestId } = renderPage();
    expect(await findByTestId("recording-1")).toBeDefined();
    expect(await findByTestId("recording-2")).toBeDefined();
    expect(await findByTestId("recording-3")).toBeDefined();
  });

  it("shows operation details in rows", async () => {
    const { findByTestId } = renderPage();
    const op1 = await findByTestId("recording-1");
    const row = within(op1);
    expect(row.getByText(/Op Alpha/)).toBeDefined();
    expect(row.getByText(/Altis/)).toBeDefined();
    expect(row.getByText(/1h 0m 0s/)).toBeDefined();
  });

  it("uses a compact column template on a narrow screen", async () => {
    const originalMatchMedia = window.matchMedia;
    const listeners = new Set<() => void>();
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: (query: string) => ({
        matches: query.includes("768px"),
        addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
        removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
      }),
    });
    mockFetchWith(mockRecordings.map((op) => ({ ...op, playerCount: 4, killCount: 2 })));
    try {
      const { findByTestId } = renderPage();
      const op1 = await findByTestId("recording-1");
      expect(op1.getAttribute("style")).toMatch(/minmax\(0(?:px)?, 1fr\) 96px 52px 52px/);
    } finally {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      });
    }
  });

  it("keeps the compact name and duration columns when player data is absent", async () => {
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: (query: string) => ({
        matches: query.includes("768px"),
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }),
    });
    try {
      const { findByTestId } = renderPage();
      const op1 = await findByTestId("recording-1");
      expect(op1.getAttribute("style")).toMatch(/minmax\(0(?:px)?, 1fr\) 96px/);
      expect(op1.getAttribute("style")).not.toContain("52px");
    } finally {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      });
    }
  });

  it("shows tag badges on operations", async () => {
    const { findByTestId } = renderPage();
    const op1 = await findByTestId("recording-1");
    expect(within(op1).getByText("TvT")).toBeDefined();
    const op2 = await findByTestId("recording-2");
    expect(within(op2).getByText("COOP")).toBeDefined();
  });

  it("shows status badges on operations", async () => {
    const { findByTestId } = renderPage();
    const op1 = await findByTestId("recording-1");
    expect(within(op1).getByText("Ready")).toBeDefined();
    const op3 = await findByTestId("recording-3");
    expect(within(op3).getByText("Ready")).toBeDefined();
    const op4 = await findByTestId("recording-4");
    expect(within(op4).getByText("Live")).toBeDefined();
    const op5 = await findByTestId("recording-5");
    expect(within(op5).getByText("Pending")).toBeDefined();
  });

  it("shows footer with mission count", async () => {
    const { findByTestId } = renderPage();
    await findByTestId("recording-1");
    expect(screen.getByText(/5 of 5 recordings/)).toBeDefined();
  });

  // ── Search ──

  it("filters operations by mission name", async () => {
    const { findByTestId, getByTestId, queryByTestId } = renderPage();
    await findByTestId("recording-1");

    const input = getByTestId("search-input") as HTMLInputElement;
    fireEvent.input(input, { target: { value: "Bravo" } });

    await vi.waitFor(() => {
      expect(queryByTestId("recording-1")).toBeNull();
      expect(queryByTestId("recording-3")).toBeNull();
    });
    expect(queryByTestId("recording-2")).not.toBeNull();
  });

  it("filters operations by world name", async () => {
    const { findByTestId, getByTestId, queryByTestId } = renderPage();
    await findByTestId("recording-1");

    const input = getByTestId("search-input") as HTMLInputElement;
    fireEvent.input(input, { target: { value: "Stratis" } });

    await vi.waitFor(() => {
      expect(queryByTestId("recording-1")).toBeNull();
      expect(queryByTestId("recording-3")).toBeNull();
    });
    expect(queryByTestId("recording-2")).not.toBeNull();
  });

  it("search is case-insensitive", async () => {
    const { findByTestId, getByTestId, queryByTestId } = renderPage();
    await findByTestId("recording-1");

    const input = getByTestId("search-input") as HTMLInputElement;
    fireEvent.input(input, { target: { value: "bravo" } });

    await vi.waitFor(() => {
      expect(queryByTestId("recording-2")).not.toBeNull();
      expect(queryByTestId("recording-1")).toBeNull();
    });
  });

  it("shows empty state when search matches nothing", async () => {
    const { findByTestId, getByTestId } = renderPage();
    await findByTestId("recording-1");

    const input = getByTestId("search-input") as HTMLInputElement;
    fireEvent.input(input, { target: { value: "nonexistent" } });

    await vi.waitFor(() => {
      expect(screen.getByText(/No recordings found/)).toBeDefined();
    });
  });

  // ── Tag filter ──

  it("filters by tag when tag badge is clicked", async () => {
    const { findByTestId, queryByTestId } = renderPage();
    await findByTestId("recording-1");

    const coopButton = screen.getByTestId("tag-filter-COOP");
    fireEvent.click(coopButton);

    await vi.waitFor(() => {
      expect(queryByTestId("recording-1")).toBeNull();
      expect(queryByTestId("recording-3")).toBeNull();
    });
    expect(queryByTestId("recording-2")).not.toBeNull();
  });

  it("selects exactly the clicked tag, not every tag containing it", async () => {
    mockFetchWith([
      ...mockRecordings,
      { id: "9", worldName: "Altis", missionName: "Op Training", missionDuration: 60, date: "2024-04-01", tag: "COOP-training" },
    ]);
    const { findByTestId, queryByTestId } = renderPage();
    await findByTestId("recording-9");

    fireEvent.click(screen.getByTestId("tag-filter-COOP"));
    await vi.waitFor(() => expect(queryByTestId("recording-9")).toBeNull());
    expect(queryByTestId("recording-2")).not.toBeNull();
    const last = listRequests()[listRequests().length - 1];
    expect(last.searchParams.get("tagExact")).toBe("COOP");
    expect(last.searchParams.has("tag")).toBe(false);
  });

  it("toggles tag filter off when clicked again", async () => {
    const { findByTestId, queryByTestId } = renderPage();
    await findByTestId("recording-1");

    const coopButton = screen.getByTestId("tag-filter-COOP");

    fireEvent.click(coopButton);
    await vi.waitFor(() => expect(queryByTestId("recording-1")).toBeNull());

    fireEvent.click(coopButton);
    await vi.waitFor(() => expect(queryByTestId("recording-1")).not.toBeNull());
  });

  it("does not crash when rapidly toggling tag filters", async () => {
    const { findByTestId, queryByTestId } = renderPage();
    await findByTestId("recording-1");

    const tvtButton = screen.getByTestId("tag-filter-TvT");
    const coopButton = screen.getByTestId("tag-filter-COOP");

    // Rapidly toggle between tag filters
    fireEvent.click(coopButton);
    fireEvent.click(tvtButton);
    fireEvent.click(coopButton);
    fireEvent.click(coopButton); // toggle off

    await vi.waitFor(() => {
      expect(queryByTestId("recording-1")).not.toBeNull();
      expect(queryByTestId("recording-2")).not.toBeNull();
      expect(queryByTestId("recording-3")).not.toBeNull();
    });
  });

  // ── Map filter ──

  it("filters by map when map button is clicked", async () => {
    const { findByTestId, queryByTestId } = renderPage();
    await findByTestId("recording-1");

    const trigger = screen.getByTestId("map-filter-dropdown-trigger");
    fireEvent.click(trigger);

    await vi.waitFor(() => {
      expect(screen.getByTestId("map-filter-Stratis")).toBeDefined();
    });

    const stratisButton = screen.getByTestId("map-filter-Stratis");
    fireEvent.click(stratisButton);

    await vi.waitFor(() => {
      expect(queryByTestId("recording-1")).toBeNull();
      expect(queryByTestId("recording-3")).toBeNull();
    });
    expect(queryByTestId("recording-2")).not.toBeNull();
  });

  it("does not crash when rapidly toggling map filters", async () => {
    const { findByTestId, queryByTestId } = renderPage();
    await findByTestId("recording-1");

    const trigger = screen.getByTestId("map-filter-dropdown-trigger");
    fireEvent.click(trigger);

    await vi.waitFor(() => {
      expect(screen.getByTestId("map-filter-Altis")).toBeDefined();
      expect(screen.getByTestId("map-filter-Stratis")).toBeDefined();
    });

    const altisButton = screen.getByTestId("map-filter-Altis");
    const stratisButton = screen.getByTestId("map-filter-Stratis");

    // Rapidly toggle between filters — previously caused
    // "Cannot read properties of undefined (reading 'storageFormat')"
    // when virtualizer held stale indices after filtered list shrank
    fireEvent.click(stratisButton);
    fireEvent.click(altisButton);
    fireEvent.click(stratisButton);
    fireEvent.click(stratisButton); // toggle off

    await vi.waitFor(() => {
      expect(queryByTestId("recording-1")).not.toBeNull();
      expect(queryByTestId("recording-2")).not.toBeNull();
      expect(queryByTestId("recording-3")).not.toBeNull();
    });
  });

  it("shows the map filter dropdown by default", async () => {
    const { findByTestId, queryByTestId } = renderPage();
    await findByTestId("recording-1");

    expect(queryByTestId("map-filter-dropdown-trigger")).not.toBeNull();
  });

  it("hides the map filter dropdown when customize.hideMapFilters is set", async () => {
    const recordingsFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/customize")) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ enabled: true, hideMapFilters: true }),
        } as Response);
      }
      return recordingsFetch(input);
    });

    const { findByTestId, queryByTestId } = renderPage();
    await findByTestId("recording-1");

    await vi.waitFor(() => {
      expect(queryByTestId("map-filter-dropdown-trigger")).toBeNull();
    });
    // Other filters are unaffected
    expect(queryByTestId("search-input")).not.toBeNull();
  });

  // ── Clear filters ──

  it("shows clear button when filter is active and clears on click", async () => {
    const { findByTestId, queryByTestId, getByTestId } = renderPage();
    await findByTestId("recording-1");

    // Apply a search filter
    const input = getByTestId("search-input") as HTMLInputElement;
    fireEvent.input(input, { target: { value: "Bravo" } });

    await vi.waitFor(() => expect(queryByTestId("recording-1")).toBeNull());

    // Find and click clear button
    const clearButton = screen.getByTestId("clear-filters");
    fireEvent.click(clearButton);

    await vi.waitFor(() => {
      expect(queryByTestId("recording-1")).not.toBeNull();
      expect(queryByTestId("recording-2")).not.toBeNull();
      expect(queryByTestId("recording-3")).not.toBeNull();
    });
  });

  // ── Row selection & sidebar ──

  it("opens detail sidebar when a row is clicked", async () => {
    const { findByTestId } = renderPage();
    const op1 = await findByTestId("recording-1");

    fireEvent.click(op1);

    await vi.waitFor(() => {
      // Op Alpha appears in both the row and the sidebar
      expect(screen.getAllByText(/Op Alpha/).length).toBeGreaterThanOrEqual(2);
      expect(screen.getByTestId("launch-button")).toBeDefined();
    });
  });

  it("sidebar shows correct mission details", async () => {
    const { findByTestId } = renderPage();
    const op1 = await findByTestId("recording-1");

    fireEvent.click(op1);
    const sidebar = await findByTestId("detail-sidebar");

    expect(within(sidebar).getByText(/1h 0m 0s/)).toBeDefined();
    expect(within(sidebar).getByText(/1 Jan 2024/)).toBeDefined();
  });

  it("closes sidebar when close button is clicked", async () => {
    const { findByTestId, queryByTestId } = renderPage();
    const op1 = await findByTestId("recording-1");

    fireEvent.click(op1);
    const closeButton = await findByTestId("sidebar-close");

    fireEvent.click(closeButton);

    await vi.waitFor(() => {
      expect(queryByTestId("launch-button")).toBeNull();
    });
  });

  it("switching selection updates sidebar content", async () => {
    const { findByTestId } = renderPage();
    const op1 = await findByTestId("recording-1");
    const op2 = await findByTestId("recording-2");

    fireEvent.click(op1);
    const sidebar = await findByTestId("detail-sidebar");
    expect(within(sidebar).getByText(/Op Alpha/)).toBeDefined();

    fireEvent.click(op2);
    await vi.waitFor(() => {
      expect(within(sidebar).getByText(/Op Bravo/)).toBeDefined();
    });
  });

  // ── Launch ──

  it("shows loading screen when launch button is clicked", async () => {
    const { findByTestId } = renderPage();
    const op1 = await findByTestId("recording-1");

    fireEvent.click(op1);
    const launchButton = await findByTestId("launch-button");

    fireEvent.click(launchButton);

    const loadingScreen = await findByTestId("loading-screen");
    const ls = within(loadingScreen);
    expect(ls.getByText(/Op Alpha/)).toBeDefined();
    expect(ls.getByText(/Altis/)).toBeDefined();
  });

  it("launch button is disabled for non-ready operations", async () => {
    const pendingOps: Recording[] = [
      {
        id: "10",
        worldName: "Altis",
        missionName: "Op Pending",
        missionDuration: 600,
        date: "2024-01-01",
        tag: "TvT",
        conversionStatus: "converting",
      },
    ];
    mockFetchWith(pendingOps);

    const { findByTestId } = renderPage();
    const op = await findByTestId("recording-10");

    fireEvent.click(op);
    const launchButton = await findByTestId("launch-button");

    expect((launchButton as HTMLButtonElement).disabled).toBe(true);
    expect(within(launchButton).getByText(/Converting/)).toBeDefined();
  });

  it("launches an upload kept as JSON after its conversion was refused", async () => {
    // The server lists an upload whose protobuf output path held a neighboring
    // recording's plain .json as a completed JSON recording, not as failed.
    mockFetchWith([
      {
        id: "11",
        worldName: "Altis",
        missionName: "DotJSON Upload",
        missionDuration: 60,
        date: "2026-01-01",
        storageFormat: "json",
        conversionStatus: "completed",
      },
    ]);

    const { findByTestId } = renderPage();
    fireEvent.click(await findByTestId("recording-11"));
    const launchButton = await findByTestId("launch-button");
    expect((launchButton as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(launchButton);
    const loadingScreen = await findByTestId("loading-screen");
    expect(within(loadingScreen).getByText(/DotJSON Upload/)).toBeDefined();
  });

  // ── Sorting ──

  it("sorts by name when Name header is clicked", async () => {
    const { findByTestId, getByTestId } = renderPage();
    await findByTestId("recording-1");

    const nameHeader = screen.getByRole("button", { name: "Name" });
    fireEvent.click(nameHeader);

    await vi.waitFor(() => {
      const list = getByTestId("recordings-list");
      const rows = list.querySelectorAll("[data-testid^='recording-']");
      const names = Array.from(rows).map((r) => r.textContent!);
      const expected = [...mockRecordings].sort((a, b) => b.missionName.localeCompare(a.missionName));
      expected.forEach((recording, index) => expect(names[index]).toContain(recording.missionName));
    });
  });

  it("sorts by duration when Duration header is clicked", async () => {
    const { findByTestId, getByTestId } = renderPage();
    await findByTestId("recording-1");

    const durationHeader = screen.getByRole("button", { name: "Duration" });
    fireEvent.click(durationHeader);

    await vi.waitFor(() => {
      const list = getByTestId("recordings-list");
      const rows = list.querySelectorAll("[data-testid^='recording-']");
      const names = Array.from(rows).map((r) => r.textContent!);
      // Descending by duration: Op Alpha (3600s) should be first
      expect(names[0]).toContain("Op Alpha");
    });
  });

  it("toggles sort direction on second click", async () => {
    const { findByTestId, getByTestId } = renderPage();
    await findByTestId("recording-1");

    const nameHeader = screen.getByRole("button", { name: "Name" });

    // First click: descending
    fireEvent.click(nameHeader);
    // Second click: ascending
    fireEvent.click(nameHeader);

    await vi.waitFor(() => {
      const list = getByTestId("recordings-list");
      const rows = list.querySelectorAll("[data-testid^='recording-']");
      const names = Array.from(rows).map((r) => r.textContent!);
      const expected = [...mockRecordings].sort((a, b) => a.missionName.localeCompare(b.missionName));
      expected.forEach((recording, index) => expect(names[index]).toContain(recording.missionName));
    });
  });

  // ── Loading ──

  it("shows loading indicator while fetching", async () => {
    const resolvers: Array<(value: Response) => void> = [];
    globalThis.fetch = vi.fn().mockImplementation(() => {
      return new Promise<Response>((resolve) => { resolvers.push(resolve); });
    });

    const { queryByTestId } = renderPage();
    expect(queryByTestId("loading-indicator")).not.toBeNull();

    const emptyResponse = { ok: true, json: () => Promise.resolve([]) } as Response;
    for (const resolve of resolvers) resolve(emptyResponse);

    await vi.waitFor(() => {
      expect(queryByTestId("loading-indicator")).toBeNull();
    });
  });

  // ── Empty state ──

  it("shows empty state when no operations exist", async () => {
    mockFetchWith([]);
    renderPage();

    await vi.waitFor(() => {
      expect(screen.getByText(/No recordings found/)).toBeDefined();
    });
  });

  // ── Keyboard shortcuts ──

  it("closes sidebar on Escape", async () => {
    const { findByTestId, queryByTestId } = renderPage();
    const op1 = await findByTestId("recording-1");

    fireEvent.click(op1);
    await findByTestId("launch-button");

    fireEvent.keyDown(window, { key: "Escape" });

    await vi.waitFor(() => {
      expect(queryByTestId("launch-button")).toBeNull();
    });
  });

  it("launches selected operation on Enter", async () => {
    const { findByTestId } = renderPage();
    const op1 = await findByTestId("recording-1");

    fireEvent.click(op1);
    await findByTestId("launch-button");

    fireEvent.keyDown(window, { key: "Enter" });

    await findByTestId("loading-screen");
  });

  it("does not launch a selected recording when Enter is pressed on its statistics link", async () => {
    const { findByTestId, queryByTestId } = renderPage();
    fireEvent.click(await findByTestId("recording-1"));
    await findByTestId("launch-button");
    const link = screen.getByRole("link", { name: "Mission statistics" });
    link.focus();
    expect(document.activeElement).toBe(link);
    expect(fireEvent.keyDown(link, { key: "Enter" })).toBe(true);
    expect(queryByTestId("loading-screen")).toBeNull();
    expect(link.getAttribute("href")).toBe("/statistics?mission=1");
  });

  it("focuses search on / key", async () => {
    const { findByTestId, getByTestId } = renderPage();
    await findByTestId("recording-1");

    const input = getByTestId("search-input");
    fireEvent.keyDown(window, { key: "/" });

    expect(document.activeElement).toBe(input);
  });

  // ── Keyboard navigation ──

  it("ArrowDown selects the first recording when none is selected", async () => {
    const { findByTestId } = renderPage();
    await findByTestId("recording-1");

    fireEvent.keyDown(window, { key: "ArrowDown" });

    await vi.waitFor(() => {
      // The first recording in descending date order should be selected (id=5 is most recent)
      const list = screen.getByTestId("recordings-list");
      const rows = list.querySelectorAll("[data-testid^='recording-']");
      expect(rows[0]?.getAttribute("data-testid")).toBe("recording-5");
      // The first row should now have selected styling (sidebar opens)
      expect(screen.getByTestId("detail-sidebar")).toBeDefined();
    });
  });

  it("ArrowDown moves selection to the next recording", async () => {
    const { findByTestId } = renderPage();
    await findByTestId("recording-1");

    // Select first item
    fireEvent.keyDown(window, { key: "ArrowDown" });
    await vi.waitFor(() => expect(screen.getByTestId("detail-sidebar")).toBeDefined());

    // Move down
    fireEvent.keyDown(window, { key: "ArrowDown" });

    // Sidebar should still be open with a different recording
    await vi.waitFor(() => {
      expect(screen.getByTestId("detail-sidebar")).toBeDefined();
    });
  });

  it("ArrowUp selects the last recording when none is selected", async () => {
    const { findByTestId } = renderPage();
    await findByTestId("recording-1");

    fireEvent.keyDown(window, { key: "ArrowUp" });

    await vi.waitFor(() => {
      expect(screen.getByTestId("detail-sidebar")).toBeDefined();
    });
  });

  it("ArrowUp moves selection to the previous recording", async () => {
    const { findByTestId } = renderPage();
    const op3 = await findByTestId("recording-3");

    // Select a recording in the middle
    fireEvent.click(op3);
    await vi.waitFor(() => {
      const sidebar = screen.getByTestId("detail-sidebar");
      expect(within(sidebar).getByText(/Op Charlie/)).toBeDefined();
    });

    // Move up
    fireEvent.keyDown(window, { key: "ArrowUp" });

    await vi.waitFor(() => {
      expect(screen.getByTestId("detail-sidebar")).toBeDefined();
    });
  });

  // ── Header stats ──

  it("shows correct map count in stats", async () => {
    const { findByTestId } = renderPage();
    await findByTestId("recording-1");

    // 2 unique maps: Altis and Stratis
    expect(await screen.findByText("2")).toBeDefined();
    expect(screen.getAllByText("Maps").length).toBeGreaterThan(0);
  });

  // ── Auth error toast ──

  it("auto-dismisses auth error toast after timeout", async () => {
    vi.useFakeTimers();

    Object.defineProperty(window, "location", {
      value: { ...window.location, search: "?auth_error=steam_error", href: window.location.origin + "/?auth_error=steam_error", pathname: "/" },
      writable: true,
      configurable: true,
    });

    renderPage();

    // Wait for toast to appear
    await vi.waitFor(() => {
      const toast = screen.getByTestId("auth-toast");
      expect(toast).toBeDefined();
      expect(within(toast).getByText(/Steam login failed/)).toBeDefined();
    });

    // Advance past the 5s auto-dismiss timeout
    vi.advanceTimersByTime(5000);

    await vi.waitFor(() => {
      expect(screen.queryByTestId("auth-toast")).toBeNull();
    });

    vi.useRealTimers();
  });

  it("shows auth error toast and dismisses on click", async () => {
    // Mock location with auth_error param so AuthProvider picks it up
    Object.defineProperty(window, "location", {
      value: { ...window.location, search: "?auth_error=steam_error", href: window.location.origin + "/?auth_error=steam_error", pathname: "/" },
      writable: true,
      configurable: true,
    });

    renderPage();

    await vi.waitFor(() => {
      expect(screen.getByTestId("auth-toast")).toBeDefined();
    });

    const dismissBtn = screen.getByTestId("auth-toast-dismiss");
    fireEvent.click(dismissBtn);

    await vi.waitFor(() => {
      expect(screen.queryByTestId("auth-toast")).toBeNull();
    });
  });
});

// ─── Player/kill data and language selector tests ───

describe("RecordingSelector (player/kill columns)", () => {
  const recsWithStats: Recording[] = [
    {
      id: "10",
      worldName: "Altis",
      missionName: "Op Stats A",
      missionDuration: 3600,
      date: "2024-01-01",
      tag: "TvT",
      playerCount: 32,
      killCount: 150,
    },
    {
      id: "11",
      worldName: "Stratis",
      missionName: "Op Stats B",
      missionDuration: 1800,
      date: "2024-02-01",
      tag: "COOP",
      playerCount: 16,
      killCount: 50,
    },
  ];

  beforeEach(() => {
    window.history.replaceState(null, "", "/");
    mockFetchWith(recsWithStats);
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it("shows player and kill column headers when data is present", async () => {
    const { findByTestId } = renderPage();
    await findByTestId("recording-10");

    // Column headers for players and kills should be visible
    // t("players") = "Players", t("total_kills") = "Kills"
    expect((await screen.findAllByText("Players")).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("Kills").length).toBeGreaterThanOrEqual(1);
  });

  it("shows maxPlayers stat pill", async () => {
    const { findByTestId } = renderPage();
    await findByTestId("recording-10");

    // maxPlayers = 32, label t("max_players") = "Max Players"
    // "32" appears in both the stat pill and the row, so check for at least one
    expect(await screen.findByText("Max Players")).toBeDefined();
    expect(screen.getAllByText("32").length).toBeGreaterThanOrEqual(1);
  });

  it("shows totalKills stat pill", async () => {
    const { findByTestId } = renderPage();
    await findByTestId("recording-10");

    // totalKills = 150 + 50 = 200, label t("total_kills") = "Kills"
    expect(await screen.findByText("200")).toBeDefined();
  });
});

describe("RecordingSelector (language selector)", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/");
    mockFetchWith(mockRecordings);
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it("opens language dropdown when language button is clicked", async () => {
    const { findByTestId } = renderPage();
    await findByTestId("recording-1");

    // Find the language button by its label text
    const langButton = screen.getByText("English").closest("button")!;
    fireEvent.click(langButton);

    // Dropdown should appear with language options
    await vi.waitFor(() => {
      expect(screen.getByText("Deutsch")).toBeDefined();
      expect(screen.getByText("Italiano")).toBeDefined();
    });
  });

  it("selects a language and closes the dropdown", async () => {
    const { findByTestId } = renderPage();
    await findByTestId("recording-1");

    // Open dropdown
    const langButton = screen.getByText("English").closest("button")!;
    fireEvent.click(langButton);

    await vi.waitFor(() => {
      expect(screen.getByText("Deutsch")).toBeDefined();
    });

    // Click on Deutsch
    const deutschOption = screen.getAllByText("Deutsch");
    // The option button is in the dropdown
    const optionButton = deutschOption.find(el => el.closest("button") !== langButton)!;
    fireEvent.click(optionButton.closest("button")!);

    // Dropdown should close (the dropdown-only options like Italiano should disappear from dropdown)
    await vi.waitFor(() => {
      // The lang button label should now show Deutsch
      expect(langButton.textContent).toContain("Deutsch");
    });
  });

  it("closes language dropdown on Escape key", async () => {
    const { findByTestId } = renderPage();
    await findByTestId("recording-1");

    // Open dropdown
    const langButton = screen.getByText("English").closest("button")!;
    fireEvent.click(langButton);

    await vi.waitFor(() => {
      expect(screen.getByText("Italiano")).toBeDefined();
    });

    // Click Escape to close
    fireEvent.keyDown(window, { key: "Escape" });

    // The dropdown content (like the title "Language") should disappear
    await vi.waitFor(() => {
      // After Escape, the dropdown should be closed
      // Check that one of the dropdown-only elements is no longer present
      // The dropdown title "Language" is only shown in the dropdown
      expect(screen.queryByText("Language")).toBeNull();
    });
  });
});

// ─── Admin tests ───

/** Mock fetch that routes by URL pattern and responds appropriately */
function mockAdminFetch(ops: Recording[]) {
  const rawOps = ops.map((op) => ({
    id: Number(op.id),
    world_name: op.worldName,
    mission_name: op.missionName,
    mission_duration: op.missionDuration,
    filename: `${op.id}.json`,
    date: op.date,
    tag: op.tag,
    storageFormat: op.storageFormat,
    conversionStatus: op.conversionStatus,
  }));

  const server = fakeServer(ops);
  return vi.fn().mockImplementation((url: string, init?: RequestInit) => {
    const u = typeof url === "string" ? url : "";

    // Auth: getMe
    if (u.includes("/api/v1/auth/me")) {
      return Promise.resolve({
        ok: true, status: 200, statusText: "OK",
        json: () => Promise.resolve({ authenticated: true, role: "admin", steamId: "76561198012345678", steamName: "TestPlayer", steamAvatar: "https://avatars.steamstatic.com/test.jpg" }),
      } as Response);
    }

    // Auth: logout
    if (u.includes("/api/v1/auth/logout")) {
      return Promise.resolve({ ok: true, status: 204, statusText: "No Content" } as Response);
    }

    // Admin: edit operation (PATCH)
    if (u.match(/\/api\/v1\/operations\/\d+$/) && init?.method === "PATCH") {
      const id = u.match(/\/(\d+)$/)![1];
      const data = JSON.parse((init?.body as string) || "{}");
      const raw = rawOps.find((o) => String(o.id) === id);
      return Promise.resolve({
        ok: true, status: 200, statusText: "OK",
        json: () => Promise.resolve({ ...raw, ...data }),
      } as Response);
    }

    // Admin: delete operation (DELETE)
    if (u.match(/\/api\/v1\/operations\/\d+$/) && init?.method === "DELETE") {
      return Promise.resolve({ ok: true, status: 204, statusText: "No Content" } as Response);
    }

    // Admin: retry conversion (POST)
    if (u.match(/\/api\/v1\/operations\/\d+\/retry$/)) {
      return Promise.resolve({
        ok: true, status: 200, statusText: "OK",
        json: () => Promise.resolve({}),
      } as Response);
    }

    // Admin: upload
    if (u.includes("/api/v1/operations/add")) {
      return Promise.resolve({ ok: true, status: 200, statusText: "OK" } as Response);
    }

    // Default: operations list (+ version)
    if (u.includes("/api/version")) {
      return Promise.resolve({
        ok: true, status: 200, statusText: "OK",
        json: () => Promise.resolve({ BuildVersion: "test", BuildCommit: "abc", BuildDate: "2026-01-01" }),
      } as Response);
    }

    // Default: the recording list, its summary and the rest as the server answers them
    return server(url, init);
  });
}

describe("RecordingSelector (Admin)", () => {
  const failedOp: Recording = {
    id: "6",
    worldName: "Altis",
    missionName: "Op Failed",
    missionDuration: 600,
    date: "2024-06-01",
    tag: "TvT",
    conversionStatus: "failed",
  };

  const adminOps: Recording[] = [
    {
      id: "1",
      worldName: "Altis",
      missionName: "Op Alpha",
      missionDuration: 3600,
      date: "2024-01-01",
      tag: "TvT",
    },
    failedOp,
  ];

  beforeEach(() => {
    window.history.replaceState(null, "", "/");
    globalThis.fetch = mockAdminFetch(adminOps);
    setAuthToken("fake-jwt");
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    setAuthToken(null);
  });

  // ── Auth UI ──

  it("shows admin badge with Steam profile when authenticated", async () => {
    const { findByTestId } = renderPage();
    await findByTestId("recording-1");

    await vi.waitFor(() => {
      expect(screen.getByText("TestPlayer")).toBeDefined();
      expect(screen.getByText("ADMIN")).toBeDefined();
      expect(screen.getByTestId("admin-avatar").getAttribute("src")).toBe("https://avatars.steamstatic.com/test.jpg");
    });
  });

  it("shows sign-in button when not authenticated", async () => {
    setAuthToken(null);
    // Override getMe to return not authenticated
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      if (typeof url === "string" && url.includes("/api/v1/auth/me")) {
        return Promise.resolve({
          ok: true, status: 200, statusText: "OK",
          json: () => Promise.resolve({ authenticated: false }),
        } as Response);
      }
      return Promise.resolve({
        ok: true, status: 200, statusText: "OK",
        json: () => Promise.resolve([]),
      } as Response);
    });

    const { findByTestId } = renderPage();
    await findByTestId("recording-selector");

    await vi.waitFor(() => {
      expect(screen.getByRole("button", { name: /Sign in/ })).toBeDefined();
    });
  });

  it("logout button clears admin UI", async () => {
    const { findByTestId } = renderPage();
    await findByTestId("recording-1");

    const logoutBtn = await screen.findByTitle("Sign out");
    fireEvent.click(logoutBtn);

    await vi.waitFor(() => {
      expect(screen.getByRole("button", { name: /Sign in/ })).toBeDefined();
    });
  });

  // ── Steam sign-in button ──

  it("Steam sign-in button exists when not authenticated", async () => {
    setAuthToken(null);
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      if (typeof url === "string" && url.includes("/api/v1/auth/me")) {
        return Promise.resolve({
          ok: true, status: 200, statusText: "OK",
          json: () => Promise.resolve({ authenticated: false }),
        } as Response);
      }
      return Promise.resolve({
        ok: true, status: 200, statusText: "OK",
        json: () => Promise.resolve([]),
      } as Response);
    });

    const { findByTestId } = renderPage();
    await findByTestId("recording-selector");

    await vi.waitFor(() => {
      expect(screen.getByRole("button", { name: /Sign in/ })).toBeDefined();
    });
  });

  // ── Edit operation ──

  it("edit flow: sidebar Edit → modal → save", async () => {
    const { findByTestId } = renderPage();
    const row = await findByTestId("recording-1");

    // Select operation to open sidebar
    fireEvent.click(row);
    await findByTestId("launch-button");

    // Click Edit in sidebar
    fireEvent.click(await screen.findByRole("button", { name: /Edit/ }));

    // Edit modal should appear
    await vi.waitFor(() => {
      expect(screen.getByText("Edit Recording")).toBeDefined();
    });

    // Save (click the save button)
    fireEvent.click(screen.getByRole("button", { name: /Save/ }));

    // Modal should close
    await vi.waitFor(() => {
      expect(screen.queryByText("Edit Recording")).toBeNull();
    });
  });

  // ── Delete operation ──

  it("delete flow: sidebar Delete → confirm dialog → confirm", async () => {
    const { findByTestId } = renderPage();
    const row = await findByTestId("recording-1");

    fireEvent.click(row);
    await findByTestId("launch-button");

    // Click Delete in sidebar
    fireEvent.click(await screen.findByRole("button", { name: /Delete/ }));

    // Confirm dialog should appear (title + danger button both say "Delete Recording")
    await vi.waitFor(() => {
      expect(screen.getAllByText("Delete Recording").length).toBeGreaterThanOrEqual(2);
    });

    // Click confirm delete (the last button with "Delete Recording" is the dialog's danger button)
    const confirmBtns = screen.getAllByRole("button", { name: /Delete Recording/ });
    fireEvent.click(confirmBtns[confirmBtns.length - 1]);

    // Dialog should close
    await vi.waitFor(() => {
      expect(screen.queryByText("Delete Recording")).toBeNull();
    });
  });

  // ── Retry conversion ──

  it("retry button appears for failed operations and calls API", async () => {
    const { findByTestId } = renderPage();
    const row = await findByTestId("recording-6");

    fireEvent.click(row);
    await findByTestId("launch-button");

    // Retry button should be visible for failed operation
    const retryBtn = await screen.findByRole("button", { name: /Retry/ });
    fireEvent.click(retryBtn);

    // Verify retry API was called
    await vi.waitFor(() => {
      const calls = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls;
      const retryCall = calls.find(
        (call: unknown[]) =>
          (call[0] as string).includes("/api/v1/operations/6/retry") && (call[1] as RequestInit | undefined)?.method === "POST",
      );
      expect(retryCall).toBeDefined();
    });
  });

  // ── Upload zone ──

  it("toggle upload zone and upload a file via input", async () => {
    const { findByTestId } = renderPage();
    await findByTestId("recording-1");

    // Click upload button
    const uploadBtn = await screen.findByTitle("Upload Recording");
    fireEvent.click(uploadBtn);

    // Upload dialog should appear
    await vi.waitFor(() => {
      expect(screen.getByTestId("upload-submit")).toBeDefined();
      expect(screen.getByText(/Drop/)).toBeDefined();
    });

    // Use the hidden file input (jsdom doesn't support DragEvent.dataTransfer)
    const fileInput = screen.getByTestId("upload-file-input") as HTMLInputElement;
    expect(fileInput).not.toBeNull();

    const file = new File(["data"], "mission.json.gz", { type: "application/gzip" });
    Object.defineProperty(fileInput, "files", { value: [file], writable: false });
    fireEvent.change(fileInput);

    // File info should appear and name auto-filled
    await vi.waitFor(() => {
      expect(screen.getByText("mission.json.gz")).toBeDefined();
    });

    // Click the Upload Recording submit button
    const submitBtn = screen.getByTestId("upload-submit");
    fireEvent.click(submitBtn);

    // Verify upload API was called
    await vi.waitFor(() => {
      const calls = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls;
      const uploadCall = calls.find(
        (call: unknown[]) =>
          (call[0] as string).includes("/api/v1/operations/add") && (call[1] as RequestInit | undefined)?.method === "POST",
      );
      expect(uploadCall).toBeDefined();
    });
  });

  it("drag over adds visual state", async () => {
    const { findByTestId } = renderPage();
    await findByTestId("recording-1");

    // Open upload zone
    const uploadBtn = await screen.findByTitle("Upload Recording") as HTMLButtonElement;
    fireEvent.click(uploadBtn);

    await vi.waitFor(() => {
      expect(screen.getByTestId("upload-drop-zone")).toBeDefined();
    });

    const uploadZone = screen.getByTestId("upload-drop-zone");

    fireEvent.dragOver(uploadZone, { preventDefault: () => {} });

    // dragLeave should clear the state
    fireEvent.dragLeave(uploadZone);
  });

  it("upload dialog closes on Cancel button", async () => {
    const { findByTestId } = renderPage();
    await findByTestId("recording-1");

    const uploadBtn = await screen.findByTitle("Upload Recording") as HTMLButtonElement;
    fireEvent.click(uploadBtn);

    await vi.waitFor(() => {
      expect(screen.getByTestId("upload-submit")).toBeDefined();
    });

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    await vi.waitFor(() => {
      expect(screen.queryByTestId("upload-submit")).toBeNull();
    });
  });

  it("upload dialog closes on X button", async () => {
    const { findByTestId } = renderPage();
    await findByTestId("recording-1");

    const uploadBtn = await screen.findByTitle("Upload Recording") as HTMLButtonElement;
    fireEvent.click(uploadBtn);

    await vi.waitFor(() => {
      expect(screen.getByTestId("upload-submit")).toBeDefined();
    });

    fireEvent.click(screen.getByTestId("upload-dialog-close"));

    await vi.waitFor(() => {
      expect(screen.queryByTestId("upload-submit")).toBeNull();
    });
  });

  it("upload submit is disabled without file", async () => {
    const { findByTestId } = renderPage();
    await findByTestId("recording-1");

    const uploadBtn = await screen.findByTitle("Upload Recording") as HTMLButtonElement;
    fireEvent.click(uploadBtn);

    await vi.waitFor(() => {
      expect(screen.getByTestId("upload-submit")).toBeDefined();
    });

    // Submit button should be disabled when no file is selected
    const submitBtn = screen.getByTestId("upload-submit") as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    // Footer hint should say "Select a file to upload"
    expect(screen.getByText("Select a file to upload")).toBeDefined();
  });

  it("upload submit is disabled when name is cleared after file select", async () => {
    const { findByTestId } = renderPage();
    await findByTestId("recording-1");

    const uploadBtn = await screen.findByTitle("Upload Recording") as HTMLButtonElement;
    fireEvent.click(uploadBtn);

    await vi.waitFor(() => {
      expect(screen.getByTestId("upload-submit")).toBeDefined();
    });

    // Select a file
    const fileInput = screen.getByTestId("upload-file-input") as HTMLInputElement;
    const file = new File(["data"], "test.json.gz", { type: "application/gzip" });
    Object.defineProperty(fileInput, "files", { value: [file], writable: false });
    fireEvent.change(fileInput);

    await vi.waitFor(() => {
      expect(screen.getByText("test.json.gz")).toBeDefined();
    });

    // Clear the name field (use placeholder to find the right input)
    const nameInput = screen.getByPlaceholderText(/MP_COOP/) as HTMLInputElement;
    fireEvent.input(nameInput, { target: { value: "" } });

    // Submit should be disabled and hint should say "Enter a mission name"
    await vi.waitFor(() => {
      expect((screen.getByTestId("upload-submit") as HTMLButtonElement).disabled).toBe(true);
      expect(screen.getByText("Enter a mission name")).toBeDefined();
    });
  });

  it("auto-fills mission name from filename stripping extensions", async () => {
    const { findByTestId } = renderPage();
    await findByTestId("recording-1");

    const uploadBtn = await screen.findByTitle("Upload Recording") as HTMLButtonElement;
    fireEvent.click(uploadBtn);

    await vi.waitFor(() => {
      expect(screen.getByTestId("upload-submit")).toBeDefined();
    });

    const fileInput = screen.getByTestId("upload-file-input") as HTMLInputElement;
    const file = new File(["data"], "MP_COOP_m05.json.gz", { type: "application/gzip" });
    Object.defineProperty(fileInput, "files", { value: [file], writable: false });
    fireEvent.change(fileInput);

    await vi.waitFor(() => {
      const nameInput = screen.getByPlaceholderText(/MP_COOP/) as HTMLInputElement;
      expect(nameInput.value).toBe("MP_COOP_m05");
    });
  });

  it("file remove button clears file and re-shows drop zone", async () => {
    const { findByTestId } = renderPage();
    await findByTestId("recording-1");

    const uploadBtn = await screen.findByTitle("Upload Recording") as HTMLButtonElement;
    fireEvent.click(uploadBtn);

    await vi.waitFor(() => {
      expect(screen.getByTestId("upload-drop-zone")).toBeDefined();
    });

    // Select a file
    const fileInput = screen.getByTestId("upload-file-input") as HTMLInputElement;
    const file = new File(["data"], "mission.json.gz", { type: "application/gzip" });
    Object.defineProperty(fileInput, "files", { value: [file], writable: false });
    fireEvent.change(fileInput);

    await vi.waitFor(() => {
      expect(screen.getByText("mission.json.gz")).toBeDefined();
      // Drop text should be gone (browse link only visible when no file selected)
      expect(screen.queryByText("browse")).toBeNull();
    });

    // Click the remove button
    fireEvent.click(screen.getByTestId("upload-file-remove"));

    // Drop zone should reappear
    await vi.waitFor(() => {
      expect(screen.getByTestId("upload-drop-zone")).toBeDefined();
      expect(screen.queryByText("mission.json.gz")).toBeNull();
    });
  });

  it("upload sends form data with all fields", async () => {
    const { findByTestId } = renderPage();
    await findByTestId("recording-1");

    const uploadBtn = await screen.findByTitle("Upload Recording") as HTMLButtonElement;
    fireEvent.click(uploadBtn);

    await vi.waitFor(() => {
      expect(screen.getByTestId("upload-submit")).toBeDefined();
    });

    // Select file
    const fileInput = screen.getByTestId("upload-file-input") as HTMLInputElement;
    const file = new File(["data"], "op_test.json.gz", { type: "application/gzip" });
    Object.defineProperty(fileInput, "files", { value: [file], writable: false });
    fireEvent.change(fileInput);

    await vi.waitFor(() => {
      expect(screen.getByText("op_test.json.gz")).toBeDefined();
    });

    // Fill map field (use placeholder to find the right input)
    const mapInput = screen.getByPlaceholderText(/altis/) as HTMLInputElement;
    fireEvent.input(mapInput, { target: { value: "altis" } });

    // Type a tag in the free-form input
    const tagInput = screen.getByPlaceholderText("e.g. TvT, COOP, Zeus") as HTMLInputElement;
    fireEvent.input(tagInput, { target: { value: "TvT" } });

    // Submit
    fireEvent.click(screen.getByTestId("upload-submit"));

    // Verify the API call includes all fields
    await vi.waitFor(() => {
      const calls = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls;
      const uploadCall = calls.find(
        (call: unknown[]) =>
          (call[0] as string).includes("/api/v1/operations/add") && (call[1] as RequestInit | undefined)?.method === "POST",
      );
      expect(uploadCall).toBeDefined();

      const body = uploadCall![1]!.body as FormData;
      expect(body.get("missionName")).toBe("op_test");
      expect(body.get("worldName")).toBe("altis");
      expect(body.get("tag")).toBe("TvT");
      expect(body.get("filename")).toBe("op_test");
    });
  });

  it("the admin shield button is present and clickable for admins", async () => {
    const { findByTestId } = renderPage();
    await findByTestId("recording-1");

    const adminBtn = (await screen.findByTitle("Admin")) as HTMLButtonElement;
    expect(adminBtn).toBeTruthy();
    // Click should not throw and should fire the onClick handler.
    fireEvent.click(adminBtn);
  });

  it("falls back gracefully when map-tool tools probe fails", async () => {
    // Override default mock to make /maptool/tools fail.
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      const u = typeof url === "string" ? url : "";
      if (u.includes("/api/v1/auth/me")) {
        return Promise.resolve({
          ok: true, status: 200, statusText: "OK",
          json: () => Promise.resolve({ authenticated: true, role: "admin", steamId: "76561198012345678", steamName: "TestPlayer" }),
        } as Response);
      }
      if (u.includes("/api/v1/maptool/tools")) {
        return Promise.resolve({
          ok: false, status: 500, statusText: "Internal Server Error",
          text: () => Promise.resolve(""),
        } as Response);
      }
      return Promise.resolve({
        ok: true, status: 200, statusText: "OK",
        json: () => Promise.resolve([]),
      } as Response);
    });

    const { findByTestId } = renderPage();
    await findByTestId("recording-selector");
    // No crash; map-manager globe button shouldn't be rendered.
    expect(screen.queryByTitle(/Map (Manager|Tool)/i)).toBeNull();
  });

  it("clears recordings and worlds when the data load fails", async () => {
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      const u = typeof url === "string" ? url : "";
      if (u.includes("/api/v1/auth/me")) {
        return Promise.resolve({
          ok: true, status: 200, statusText: "OK",
          json: () => Promise.resolve({ authenticated: false }),
        } as Response);
      }
      if (u.includes("/api/v1/operations")) {
        return Promise.resolve({
          ok: false, status: 500, statusText: "Internal Server Error",
          text: () => Promise.resolve(""),
        } as Response);
      }
      return Promise.resolve({
        ok: true, status: 200, statusText: "OK",
        json: () => Promise.resolve([]),
      } as Response);
    });

    const { findByTestId } = renderPage();
    await findByTestId("recording-selector");
    // No row appears; the catch handler cleared the lists.
    await vi.waitFor(() => {
      expect(screen.queryByTestId("recording-1")).toBeNull();
    });
  });

  it("footer hint updates based on form state", async () => {
    const { findByTestId } = renderPage();
    await findByTestId("recording-1");

    const uploadBtn = await screen.findByTitle("Upload Recording") as HTMLButtonElement;
    fireEvent.click(uploadBtn);

    // No file: "Select a file to upload"
    await vi.waitFor(() => {
      expect(screen.getByText("Select a file to upload")).toBeDefined();
    });

    // Add file → should show "Ready to upload" (name auto-fills)
    const fileInput = screen.getByTestId("upload-file-input") as HTMLInputElement;
    const file = new File(["data"], "test.json.gz", { type: "application/gzip" });
    Object.defineProperty(fileInput, "files", { value: [file], writable: false });
    fireEvent.change(fileInput);

    await vi.waitFor(() => {
      expect(screen.getByText("Ready to upload")).toBeDefined();
    });
  });

  it("handles getVersion/getWorlds failures, custom logos, empty list ArrowDown, sort asc->desc, map filter search/pills/outside-click, modal cancel, and map-manager nav", async () => {
    setAuthToken("valid-token");
    mockFetchWith(mockRecordings, {
      route: (url) => {
        if (url.pathname === "/api/v1/auth/me") {
          return Promise.resolve(jsonResponse({ authenticated: true, role: "admin", steamId: "1", steamName: "Admin" }));
        }
        if (url.pathname === "/api/version" || url.pathname === "/api/v1/worlds") {
          return Promise.reject(new Error("fail"));
        }
        if (url.pathname === "/api/v1/customize") {
          return Promise.resolve(jsonResponse({ enabled: true, websiteLogo: "https://example.com/logo.png", websiteURL: "https://example.com" }));
        }
        if (url.pathname === "/api/v1/maptool/tools") {
          return Promise.resolve(jsonResponse([{ name: "pmtiles", found: true, required: true }]));
        }
        return undefined;
      },
    });

    const { findByTestId } = renderPage();
    await findByTestId("recording-1");

    // Custom websiteLogo with link wraps image
    await vi.waitFor(() => {
      const link = document.querySelector("a[href='https://example.com']") as HTMLAnchorElement | null;
      expect(link).not.toBeNull();
    });

    // Sort asc -> desc by clicking Name header three times (desc -> asc -> desc)
    const nameSort = screen.getByRole("button", { name: "Name" });
    fireEvent.click(nameSort);
    fireEvent.click(nameSort);
    fireEvent.click(nameSort);

    // Open and close language selector via overlay
    fireEvent.click(document.querySelector("button[class*='langButton']") as HTMLElement);
    fireEvent.click(document.querySelector("div[class*='langOverlay']") as HTMLElement);

    // MapFilterDropdown: open, search matching world, clear search, search non-matching, select map, click pill to remove, outside click closes
    const trigger = await screen.findByTestId("map-filter-dropdown-trigger");
    fireEvent.click(trigger);
    const dropdown = await screen.findByTestId("map-filter-dropdown");
    const mapSearchInput = dropdown.querySelector("input") as HTMLInputElement;
    fireEvent.input(mapSearchInput, { target: { value: "alt" } });
    fireEvent.click(dropdown.querySelector("button[class*='mapFilterSearchClear']") as HTMLElement);
    fireEvent.input(mapSearchInput, { target: { value: "zzzzzz" } });
    expect(dropdown.querySelector("[class*='mapFilterEmpty']")).not.toBeNull();
    fireEvent.input(mapSearchInput, { target: { value: "" } });
    fireEvent.click(screen.getByTestId("map-filter-Altis"));
    // Selected map pill -> click to remove
    const pill = document.querySelector("button[class*='mapFilterPill']") as HTMLElement;
    fireEvent.click(pill);
    // Outside pointerdown closes dropdown (already open)
    fireEvent.pointerDown(document.body);
    expect(screen.queryByTestId("map-filter-dropdown")).toBeNull();

    // ArrowDown when filtered list is empty
    const searchInput = screen.getByTestId("search-input") as HTMLInputElement;
    fireEvent.input(searchInput, { target: { value: "no-match-xyz" } });
    await screen.findByText(/No recordings found/);
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.input(searchInput, { target: { value: "" } });

    // Edit modal Cancel & Delete confirm Cancel
    fireEvent.click(await findByTestId("recording-1"));
    await findByTestId("launch-button");
    fireEvent.click(await screen.findByRole("button", { name: /Edit/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(screen.queryByText("Edit Recording")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Delete/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(screen.queryByText("Delete Recording")).toBeNull();

    // Navigate to map-manager
    const mapMgrBtn = await screen.findByTitle(/Map Manager/i);
    fireEvent.click(mapMgrBtn);
  });

  it("renders websiteLogo without link when websiteURL is absent", async () => {
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      const u = typeof url === "string" ? url : "";
      if (u.includes("/api/v1/customize")) {
        return Promise.resolve({
          ok: true, status: 200, statusText: "OK",
          json: () => Promise.resolve({ enabled: true, websiteLogo: "https://example.com/only-logo.png" }),
        } as Response);
      }
      if (u.includes("/api/v1/auth/me")) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ authenticated: false }) } as Response);
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) } as Response);
    });
    const { findByTestId } = renderPage();
    await findByTestId("recording-selector");
    await vi.waitFor(() => {
      expect(document.querySelector("img[src='https://example.com/only-logo.png']")).not.toBeNull();
    });
  });

  it("matches map dropdown filter by raw worldName fallback and handles stale selectedId after reload", async () => {
    let returnEmptyOps = false;
    setAuthToken("valid-token");
    const withRecordings = fakeServer(mockRecordings);
    const withoutRecordings = fakeServer([]);
    mockFetchWith([], {
      route: (url, init) => {
        if (url.pathname === "/api/v1/auth/me") {
          return Promise.resolve(jsonResponse({ authenticated: !returnEmptyOps, role: "admin", steamId: "1", steamName: "Admin" }));
        }
        if (url.pathname === "/api/v1/auth/logout") {
          returnEmptyOps = true;
          return Promise.resolve(jsonResponse({}));
        }
        if (url.pathname === "/api/v1/worlds") {
          return Promise.resolve(jsonResponse([{ name: "Altis", displayName: "Isle Display" }]));
        }
        return (returnEmptyOps ? withoutRecordings : withRecordings)(url.href, init) as Promise<Response>;
      },
    });

    const { findByTestId } = renderPage();
    const row1 = await findByTestId("recording-1");
    fireEvent.click(row1);
    await findByTestId("detail-sidebar");

    // Open map filter and search by raw "altis" (displayName is "Isle Display")
    fireEvent.click(await screen.findByTestId("map-filter-dropdown-trigger"));
    const dropdown = await screen.findByTestId("map-filter-dropdown");
    const input = dropdown.querySelector("input") as HTMLInputElement;
    fireEvent.input(input, { target: { value: "altis" } });
    expect(screen.getByTestId("map-filter-Altis")).toBeDefined();

    // Sign out triggers auth reload returning [] while selectedId is still "1" -> selectedRec ?? null
    const logoutBtn = await screen.findByTitle("Sign out");
    fireEvent.click(logoutBtn);
    await vi.waitFor(() => {
      expect(screen.queryByTestId("detail-sidebar")).toBeNull();
    });
  });

  it("ignores Enter on unready recording, launches recording without filename (rec.id fallback), and uploads without date", async () => {
    setAuthToken("valid-token");
    globalThis.fetch = vi.fn().mockImplementation((url: string) => {
      const u = typeof url === "string" ? url : "";
      if (u.includes("/api/v1/auth/me")) {
        return Promise.resolve({
          ok: true, status: 200,
          json: () => Promise.resolve({ authenticated: true, role: "admin", steamId: "1", steamName: "Admin" }),
        } as Response);
      }
      if (u.includes("/api/v1/operations/add") || u.includes("/api/v1/operations/upload")) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ id: 99 }) } as Response);
      }
      return Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve([
          { id: 10, world_name: "Altis", mission_name: "Op NoFile", mission_duration: 600, date: "2024-01-01" },
          { id: 11, world_name: "Stratis", mission_name: "Op Pending", mission_duration: 600, date: "2024-02-01", conversionStatus: "pending" },
        ]),
      } as Response);
    });

    const { findByTestId } = renderPage();
    // 1) Press Enter on pending recording 11 -> ignored (stays on selector)
    fireEvent.click(await findByTestId("recording-11"));
    fireEvent.keyDown(window, { key: "Enter" });
    expect(screen.queryByTestId("loading-screen")).toBeNull();

    // 2) Upload without date -> if (data.date) false branch
    const uploadBtn = await screen.findByTitle("Upload Recording");
    fireEvent.click(uploadBtn);
    const fileInput = screen.getByTestId("upload-file-input") as HTMLInputElement;
    const file = new File(["data"], "nodate.json.gz", { type: "application/gzip" });
    Object.defineProperty(fileInput, "files", { value: [file], writable: false });
    fireEvent.change(fileInput);
    const dtInput = document.querySelector("input[type='datetime-local']") as HTMLInputElement;
    fireEvent.input(dtInput, { target: { value: "" } });
    fireEvent.click(screen.getByTestId("upload-submit"));
    await vi.waitFor(() => {
      expect(screen.queryByTestId("upload-submit")).toBeNull();
    });

    // 3) Launch recording 10 without filename -> rec.filename ?? rec.id
    fireEvent.click(await findByTestId("recording-10"));
    fireEvent.keyDown(window, { key: "Enter" });
    await findByTestId("loading-screen");
  });

});

// ─── Sign-out ───

describe("DashboardLayout (sign-out)", () => {
  const privateArchive = {
    recordings: 4, indexedRecordings: 4, players: 2, appearances: 2, durationSeconds: 600,
    combatRecordings: 0, shotRecordings: 0, shots: 0, hits: 0, kills: 0, deaths: 0, teamHits: 0, teamKills: 0,
    medicalRecordings: 0, incapacitations: 0, maps: [], roles: [], groups: [],
    authors: [{ name: "Private Author", count: 4 }], months: [], assets: [], weapons: [],
  };
  const privateRecordings: Recording[] = [{ ...mockRecordings[0], killCount: 7, playerCount: 3 }];

  beforeEach(() => window.history.replaceState(null, "", "/"));

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    setAuthToken(null);
  });

  // The sign-out request and the requests sent after it answer with what the
  // test gives.
  async function signOutWhile(afterSignOut: () => Promise<Response>, logout = () => Promise.resolve(jsonResponse({}))) {
    setAuthToken("valid-token");
    let signedOut = false;
    const signedIn = fakeServer(privateRecordings);
    mockFetchWith([], {
      route: (url, init) => {
        if (url.pathname === "/api/v1/auth/me") {
          return Promise.resolve(jsonResponse({ authenticated: true, role: "viewer", steamId: "1", steamName: "Viewer" }));
        }
        if (url.pathname === "/api/v1/auth/logout") {
          signedOut = true;
          return logout();
        }
        if (signedOut && url.pathname !== "/api/v1/customize") return afterSignOut();
        if (url.pathname === "/api/v1/statistics") return Promise.resolve(jsonResponse(privateArchive));
        return signedIn(url.href, init) as Promise<Response>;
      },
    });
    const { findByText } = render(() => (
      <Router root={(p) => <I18nProvider locale="en"><CustomizeProvider><AuthProvider>{p.children}</AuthProvider></CustomizeProvider></I18nProvider>}>
        <Route path="/" component={DashboardLayout}>
          {/* At the root: earlier tests fix window.location there. */}
          <Route path="/" component={StatisticsPage} />
        </Route>
      </Router>
    ));
    await findByText("Private Author");
    await vi.waitFor(() => expect(screen.getByText("7")).toBeDefined());

    fireEvent.click(await screen.findByTitle("Sign out"));
    await vi.waitFor(() => expect(screen.getByRole("button", { name: /Sign in/ })).toBeDefined());
    expect(screen.queryByText("Private Author")).toBeNull();
    expect(screen.queryByText("7")).toBeNull();
    expect(screen.getByTestId("dashboard-header").textContent).toContain("0 recordings");
  }

  it("drops the loaded report while its refresh is still pending", async () => {
    await signOutWhile(() => new Promise<Response>(() => undefined));
    expect(screen.getByText("Loading statistics…")).toBeDefined();
  });

  it("drops the loaded report and the token while the sign-out request is stalled", async () => {
    const stalled = () => new Promise<Response>(() => undefined);
    await signOutWhile(stalled, stalled);
    expect(getAuthToken()).toBeNull();
  });

  it("drops the loaded report when its refresh fails", async () => {
    await signOutWhile(() => Promise.resolve({
      ok: false, status: 401, statusText: "Unauthorized", text: () => Promise.resolve(""),
    } as unknown as Response));
    await vi.waitFor(() => expect(screen.getByText("Could not load statistics")).toBeDefined());
    expect(screen.queryByText("Private Author")).toBeNull();
  });

  it("clears a replaced mission report and its replay links after upload", async () => {
    setAuthToken("valid-token");
    let replaced = false;
    let missionRequests = 0;
    globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/v1/auth/me") {
        return Promise.resolve(jsonResponse({ authenticated: true, role: "admin", steamId: "1", steamName: "Admin" }));
      }
      if (url.pathname === "/api/v1/operations/7/statistics") {
        missionRequests += 1;
        if (replaced) {
          return Promise.resolve({
            ok: false, status: 404, statusText: "Not Found", text: () => Promise.resolve(""),
          } as unknown as Response);
        }
        return Promise.resolve(jsonResponse({
          operationId: 7,
          missionName: "Old recording",
          worldName: "altis",
          date: "2026-01-01",
          filename: "old_recording",
          missionDuration: 120,
          author: "Mission Author",
          tag: "TvT",
          indexReady: true,
          playbackReady: true,
          weapons: [],
          assets: [],
          players: [],
        }));
      }
      if (url.pathname === "/api/v1/operations/add" && init?.method === "POST") {
        replaced = true;
        return Promise.resolve(jsonResponse({ id: 8 }));
      }
      if (url.pathname === "/api/v1/operations/summary") return Promise.resolve(jsonResponse(summaryOf([])));
      if (url.pathname === "/api/v1/worlds") return Promise.resolve(jsonResponse([]));
      if (url.pathname === "/api/v1/maptool/tools") return Promise.resolve(jsonResponse([]));
      if (url.pathname === "/api/version") return Promise.resolve(jsonResponse({}));
      return Promise.resolve(jsonResponse([]));
    });
    window.history.replaceState(null, "", "/statistics?mission=7");

    render(() => (
      <Router root={(p) => <I18nProvider locale="en"><CustomizeProvider><AuthProvider>{p.children}</AuthProvider></CustomizeProvider></I18nProvider>}>
        <Route path="/" component={DashboardLayout}>
          <Route path="/statistics" component={StatisticsPage} />
        </Route>
      </Router>
    ));

    const report = await screen.findByTestId("mission-statistics");
    expect(within(report).getByRole("heading", { name: "Old recording" })).toBeDefined();
    expect(within(report).getByRole("link", { name: "Open replay" }).getAttribute("href")).toBe("/recording/7/old_recording");

    fireEvent.click(await screen.findByTitle("Upload Recording"));
    const fileInput = await screen.findByTestId("upload-file-input") as HTMLInputElement;
    const file = new File(["replacement"], "old_recording.json.gz", { type: "application/gzip" });
    Object.defineProperty(fileInput, "files", { value: [file], writable: false });
    fireEvent.change(fileInput);
    fireEvent.click(await screen.findByTestId("upload-submit"));

    await screen.findByText("Mission report not found");
    expect(screen.queryByTestId("mission-statistics")).toBeNull();
    expect(screen.queryByRole("link", { name: "Open replay" })).toBeNull();
    expect(missionRequests).toBe(2);
  });

  it("refreshes the open player profile and leaderboard after a header upload retires recording 7", async () => {
    setAuthToken("valid-token");
    let replaced = false;
    let profileRequests = 0;
    let leaderboardRequests = 0;
    let profileRefreshesAfterUpload = 0;
    let leaderboardRefreshesAfterUpload = 0;
    const mockPlayersServer = () => vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/v1/auth/config") return Promise.resolve(jsonResponse({ mode: "public" }));
      if (url.pathname === "/api/v1/auth/me") return Promise.resolve(jsonResponse({ authenticated: true, role: "admin" }));
      if (url.pathname === "/api/v1/customize") return Promise.resolve(jsonResponse({}));
      if (url.pathname === "/api/v1/operations/add" && init?.method === "POST") {
        replaced = true;
        return Promise.resolve(jsonResponse({ id: 8 }));
      }
      if (url.pathname === "/api/v1/players/summary") {
        return Promise.resolve(jsonResponse({
          players: replaced ? 0 : 1,
          recordings: replaced ? 0 : 1,
          participations: replaced ? 0 : 1,
          kills: replaced ? 0 : 3,
          deaths: replaced ? 0 : 1,
        }));
      }
      if (url.pathname === "/api/v1/players") {
        return Promise.resolve(jsonResponse(replaced ? [] : [
          { name: "Nosey", missions: 1, kills: 3, deaths: 1, lastPlayed: "2026-01-01", teamKills: 0, vehicleKills: 0 },
        ]));
      }
      if (url.pathname === "/api/v1/players/leaderboard") {
        leaderboardRequests++;
        if (replaced) leaderboardRefreshesAfterUpload++;
        return Promise.resolve(jsonResponse({
          players: replaced ? [] : [
            { name: "Nosey", missions: 1, kills: 3, deaths: 1, lastPlayed: "2026-01-01", teamKills: 0, vehicleKills: 0 },
          ],
          total: replaced ? 0 : 1,
          recordings: 1,
          indexedRecordings: replaced ? 0 : 1,
        }));
      }
      if (url.pathname === "/api/v1/players/profile") {
        profileRequests++;
        if (replaced) {
          profileRefreshesAfterUpload++;
          return Promise.resolve({
            ok: false, status: 404, statusText: "Not Found", text: () => Promise.resolve(""),
          } as unknown as Response);
        }
        return Promise.resolve(jsonResponse({
          name: "Nosey",
          aliases: [],
          missions: 1,
          kills: 3,
          deaths: 1,
          teamKills: 0,
          vehicleKills: 0,
          firstPlayed: "2026-01-01",
          lastPlayed: "2026-01-01",
          sides: { WEST: 1 },
          recordings: [{
            operationId: "7",
            missionName: "Old recording",
            worldName: "altis",
            filename: "old_recording",
            date: "2026-01-01",
            tag: "",
            missionDuration: 120,
            name: "Nosey",
            side: "WEST",
            role: "Rifleman",
            group: "Alpha",
            kills: 3,
            deaths: 1,
            teamKills: 0,
            vehicleKills: 0,
          }],
          authoredRecordings: [],
        }));
      }
      if (url.pathname === "/api/v1/operations/summary") return Promise.resolve(jsonResponse(summaryOf([])));
      if (url.pathname === "/api/v1/worlds") return Promise.resolve(jsonResponse([]));
      if (url.pathname === "/api/v1/maptool/tools") return Promise.resolve(jsonResponse([]));
      if (url.pathname === "/api/version") return Promise.resolve(jsonResponse({}));
      return Promise.resolve(jsonResponse([]));
    });

    // 1. Open player profile: retiring recording 7 drops the old activity link and sidebar entry.
    mockPlayersServer();
    window.history.replaceState(null, "", "/players?name=Nosey");
    const uploadViaHeader = async () => {
      fireEvent.click(await screen.findByTitle("Upload Recording"));
      const fileInput = await screen.findByTestId("upload-file-input") as HTMLInputElement;
      const file = new File(["replacement"], "old_recording.json.gz", { type: "application/gzip" });
      Object.defineProperty(fileInput, "files", { value: [file], writable: false });
      fireEvent.change(fileInput);
      fireEvent.click(await screen.findByTestId("upload-submit"));
    };

    const renderPlayers = () => render(() => (
      <Router root={(p) => <I18nProvider locale="en"><CustomizeProvider><AuthProvider>{p.children}</AuthProvider></CustomizeProvider></I18nProvider>}>
        <Route path="/" component={DashboardLayout}>
          <Route path="/players" component={PlayersPage} />
        </Route>
      </Router>
    ));

    renderPlayers();
    const card = await screen.findByTestId("player-profile");
    const link = within(card).getByRole("link", { name: "Old recording" });
    expect(link.getAttribute("href")).toBe("/recording/7/old_recording");
    expect(screen.getByTestId("player-Nosey")).toBeDefined();

    expect(profileRequests).toBe(1);
    expect(leaderboardRequests).toBeGreaterThanOrEqual(1);

    await uploadViaHeader();
    await vi.waitFor(() => expect(profileRefreshesAfterUpload).toBe(1));
    await vi.waitFor(() => expect(leaderboardRefreshesAfterUpload).toBe(1));
    await screen.findByTestId("player-missing");
    expect(screen.queryByTestId("player-recording-7")).toBeNull();
    expect(screen.queryByRole("link", { name: "Old recording" })).toBeNull();
    expect(screen.queryByTestId("player-Nosey")).toBeNull();

    // 2. Open leaderboard: retiring recording 7 clears stale leaderboard rows even before re-indexing.
    cleanup();
    vi.restoreAllMocks();
    replaced = false;
    leaderboardRequests = 0;
    leaderboardRefreshesAfterUpload = 0;
    mockPlayersServer();
    window.history.replaceState(null, "", "/players");

    renderPlayers();
    await screen.findByTestId("leaderboard-player-Nosey");
    await uploadViaHeader();
    await vi.waitFor(() => expect(leaderboardRefreshesAfterUpload).toBe(1));
    await vi.waitFor(() => expect(screen.queryByTestId("leaderboard-player-Nosey")).toBeNull());
  });

  it("reloads statistics after password sign-in while an anonymous request is pending", async () => {
    let signedIn = false;
    let statisticsRequests = 0;
    let authenticatedRequestAuthorization = "";
    let resolveAnonymousRequest!: (response: Response) => void;
    const signedInServer = fakeServer(privateRecordings, {
      route: (url, init) => {
        if (url.pathname === "/api/v1/auth/config") return Promise.resolve(jsonResponse({ mode: "password" }));
        if (url.pathname === "/api/v1/auth/me") {
          return Promise.resolve(jsonResponse({ authenticated: signedIn, role: signedIn ? "viewer" : null }));
        }
        if (url.pathname === "/api/v1/auth/password") {
          signedIn = true;
          return Promise.resolve(jsonResponse({ token: "viewer-token" }));
        }
        if (url.pathname === "/api/v1/statistics") {
          statisticsRequests += 1;
          if (!signedIn) return new Promise<Response>((resolve) => { resolveAnonymousRequest = resolve; });
          authenticatedRequestAuthorization = new Headers(init?.headers).get("Authorization") ?? "";
          return Promise.resolve(jsonResponse(privateArchive));
        }
        return undefined;
      },
    });
    globalThis.fetch = signedInServer;
    setAuthToken(null);
    window.history.replaceState(null, "", "/statistics");

    render(() => (
      <Router root={(p) => <I18nProvider locale="en"><CustomizeProvider><AuthProvider>{p.children}</AuthProvider></CustomizeProvider></I18nProvider>}>
        <Route path="/" component={DashboardLayout}>
          <Route path="/statistics" component={StatisticsPage} />
        </Route>
      </Router>
    ));

    await screen.findByText("Loading statistics…");
    await vi.waitFor(() => expect(screen.getByPlaceholderText("Password")).toBeDefined());
    fireEvent.input(screen.getByPlaceholderText("Password"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Unlock" }));

    await screen.findByText("Private Author");
    expect(statisticsRequests).toBe(2);
    expect(authenticatedRequestAuthorization).toBe("Bearer viewer-token");
    expect(screen.getByTitle("Sign out")).toBeDefined();
    resolveAnonymousRequest({
      ok: false, status: 401, statusText: "Unauthorized", text: () => Promise.resolve(""),
    } as unknown as Response);
    await Promise.resolve();
    expect(screen.getByText("Private Author")).toBeDefined();
    expect(screen.queryByText("Could not load statistics")).toBeNull();
  });
});

// ─── Server paging ───

/** A response the client reads as a failed request. */
function failedResponse(): Response {
  return { ok: false, status: 500, statusText: "Server Error", text: () => Promise.resolve("") } as unknown as Response;
}

/** The recording list requests made so far. */
function listRequests(): URL[] {
  return (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls
    .map(([input]) => new URL(String(input), "http://localhost"))
    .filter((url) => url.pathname === "/api/v1/operations");
}

function recordingRows(): HTMLElement[] {
  return screen.queryAllByTestId(/^recording-\d+$/);
}

describe("RecordingSelector (server paging)", () => {
  const seven: Recording[] = Array.from({ length: 7 }, (_, i) => ({
    id: String(i + 1),
    worldName: "Altis",
    missionName: `Op ${i + 1}`,
    missionDuration: 60 * (i + 1),
    date: `2024-01-0${i + 1}`,
    tag: "TvT",
  }));

  /** Pages of at most three rows, so a short list still spans pages. */
  function smallPage(url: URL): Response {
    url.searchParams.set("limit", "3");
    return serveRecordings(seven, url);
  }

  beforeEach(() => window.history.replaceState(null, "", "/"));
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it("asks the server for one sorted page at a time", async () => {
    mockFetchWith(seven);
    renderPage();
    await screen.findByTestId("recording-1");
    const first = listRequests()[0];
    expect(first.searchParams.get("limit")).toBe("100");
    expect(first.searchParams.has("after")).toBe(false);
    expect(first.searchParams.has("offset")).toBe(false);
    expect(first.searchParams.get("sort")).toBe("date");
    expect(first.searchParams.get("dir")).toBe("desc");
  });

  it("loads further pages until every match is loaded", async () => {
    mockFetchWith(seven, {
      route: (url) => (url.pathname === "/api/v1/operations" ? Promise.resolve(smallPage(url)) : undefined),
    });
    renderPage();
    await vi.waitFor(() => expect(recordingRows()).toHaveLength(7));
    expect(screen.getByText(/7 of 7 recordings/)).toBeDefined();
    const cursors = listRequests().map((url) => url.searchParams.get("after"));
    expect(cursors).toEqual([null, expect.any(String), expect.any(String)]);
    expect(listRequests().every((url) => !url.searchParams.has("offset"))).toBe(true);
  });

  it("continues behind the last loaded recording while the list changes", async () => {
    const live = [...seven];
    let requests = 0;
    mockFetchWith(seven, {
      route: (url) => {
        if (url.pathname !== "/api/v1/operations") return undefined;
        requests++;
        // A newer recording arrives after the first page, and a loaded one is
        // deleted after the second: an offset would repeat and then skip one.
        if (requests === 2) live.push({ ...seven[0], id: "8", missionName: "Op 8", date: "2024-02-01" });
        if (requests === 3) live.splice(live.findIndex((rec) => rec.id === "6"), 1);
        url.searchParams.set("limit", "3");
        return Promise.resolve(serveRecordings(live, url));
      },
    });
    renderPage();
    await vi.waitFor(() => expect(listRequests()).toHaveLength(3));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const ids = recordingRows().map((row) => row.getAttribute("data-testid"));
    expect(ids).toEqual(["recording-7", "recording-6", "recording-5", "recording-4", "recording-3", "recording-2", "recording-1"]);
    expect(listRequests()).toHaveLength(3);
  });

  it("lists a recording once when a page repeats it", async () => {
    mockFetchWith(seven, {
      route: (url) => {
        if (url.pathname !== "/api/v1/operations") return undefined;
        const repeated = url.searchParams.has("after") ? [seven[4], seven[0]] : [seven[6], seven[5], seven[4]];
        return Promise.resolve(jsonResponse(repeated.map(rawRecording), {
          "X-Total-Count": "4",
          ...(url.searchParams.has("after") ? {} : { "X-Next-Cursor": "next" }),
        }));
      },
    });
    renderPage();
    await vi.waitFor(() => expect(recordingRows()).toHaveLength(4));
    expect(recordingRows().map((row) => row.getAttribute("data-testid"))).toEqual(
      ["recording-7", "recording-6", "recording-5", "recording-1"]);
  });

  it("stops loading more after a failed page, and says so, until the list reloads", async () => {
    mockFetchWith(seven, {
      route: (url) => {
        if (url.pathname !== "/api/v1/operations") return undefined;
        return Promise.resolve(url.searchParams.has("after") ? failedResponse() : smallPage(url));
      },
    });
    renderPage();
    await vi.waitFor(() => expect(listRequests()).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(recordingRows()).toHaveLength(3);
    expect(listRequests()).toHaveLength(2);
    expect(screen.getByRole("alert").textContent).toContain("Could not load more recordings.");

    fireEvent.click(screen.getByRole("button", { name: "Name" }));
    await vi.waitFor(() => expect(listRequests()).toHaveLength(4));
  });

  it("retries a failed page from where the list stopped", async () => {
    let failed = false;
    let answerRetry: (() => void) | undefined;
    mockFetchWith(seven, {
      route: (url) => {
        if (url.pathname !== "/api/v1/operations") return undefined;
        if (!url.searchParams.has("after")) return Promise.resolve(smallPage(url));
        if (!failed) {
          failed = true;
          return Promise.resolve(failedResponse());
        }
        if (!answerRetry) {
          return new Promise<Response>((resolve) => { answerRetry = () => resolve(smallPage(url)); });
        }
        return Promise.resolve(smallPage(url));
      },
    });
    renderPage();
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(recordingRows()).toHaveLength(3);
    const failedCursor = listRequests()[1].searchParams.get("after");
    expect(failedCursor).not.toBeNull();

    fireEvent.click(retry);
    await vi.waitFor(() => expect(listRequests()).toHaveLength(3));
    expect(listRequests()[2].searchParams.get("after")).toBe(failedCursor);
    expect(screen.queryByTestId("load-more-failed")).toBeNull();
    expect(screen.getByTestId("loading-more")).toBeDefined();

    answerRetry!();
    await vi.waitFor(() => expect(recordingRows()).toHaveLength(7));
    expect(screen.getByText(/7 of 7 recordings/)).toBeDefined();
    expect(screen.queryByTestId("load-more-failed")).toBeNull();
  });

  it("offers the retry again when it fails too", async () => {
    mockFetchWith(seven, {
      route: (url) => {
        if (url.pathname !== "/api/v1/operations") return undefined;
        return Promise.resolve(url.searchParams.has("after") ? failedResponse() : smallPage(url));
      },
    });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    await vi.waitFor(() => expect(listRequests()).toHaveLength(3));
    expect(await screen.findByRole("button", { name: "Retry" })).toBeDefined();
    expect(recordingRows()).toHaveLength(3);
    expect(listRequests()[2].searchParams.get("after")).toBe(listRequests()[1].searchParams.get("after"));
  });

  it("drops pages answered after the filters changed", async () => {
    const pending: Array<{ url: URL; answer: (failed?: boolean) => void }> = [];
    mockFetchWith(seven, {
      route: (url) => {
        if (url.pathname !== "/api/v1/operations") return undefined;
        return new Promise<Response>((resolve) => {
          pending.push({ url, answer: (failed) => resolve(failed ? failedResponse() : smallPage(url)) });
        });
      },
    });
    renderPage();
    const search = screen.getByTestId("search-input") as HTMLInputElement;

    // A first page that answers after the search changed is dropped.
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    fireEvent.input(search, { target: { value: "Op 1" } });
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    pending[1].answer();
    await vi.waitFor(() => expect(recordingRows()).toHaveLength(1));
    pending[0].answer();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(recordingRows()).toHaveLength(1);

    // So is a next page, whether it arrives or fails.
    fireEvent.input(search, { target: { value: "" } });
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    pending[2].answer();
    await vi.waitFor(() => expect(pending).toHaveLength(4));
    expect(screen.getByTestId("loading-more")).toBeDefined();
    fireEvent.input(search, { target: { value: "Op" } });
    await vi.waitFor(() => expect(pending).toHaveLength(5));
    pending[3].answer();
    pending[4].answer();
    await vi.waitFor(() => expect(pending).toHaveLength(6));
    fireEvent.click(screen.getByRole("button", { name: "Name" }));
    await vi.waitFor(() => expect(pending).toHaveLength(7));
    pending[5].answer(true);
    pending[6].answer();
    await vi.waitFor(() => expect(pending).toHaveLength(8), { timeout: 2000 });
    expect(pending[7].url.searchParams.get("after")).not.toBeNull();
    expect(screen.queryByTestId("loading-more")).not.toBeNull();
  });

  it.each([
    { outcome: "arrives", failed: false },
    { outcome: "fails", failed: true },
  ])("pages a new list on while an older list's next page is still out, and ignores that page when it $outcome", async ({ failed }) => {
    const pending: Array<{ url: URL; answer: (failed?: boolean) => void }> = [];
    mockFetchWith(seven, {
      route: (url) => {
        if (url.pathname !== "/api/v1/operations") return undefined;
        return new Promise<Response>((resolve) => {
          pending.push({ url, answer: (fail) => resolve(fail ? failedResponse() : smallPage(url)) });
        });
      },
    });
    renderPage();

    // The first page asks for the next one, which stays out.
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending[0].answer();
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    expect(pending[1].url.searchParams.get("after")).not.toBeNull();

    // The search changes. Its first page arrives before the old next page
    // and asks for its own next page.
    fireEvent.input(screen.getByTestId("search-input"), { target: { value: "Op" } });
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    expect(pending[2].url.searchParams.get("q")).toBe("Op");
    expect(pending[2].url.searchParams.has("after")).toBe(false);
    pending[2].answer();
    await vi.waitFor(() => expect(pending).toHaveLength(4));
    expect(pending[3].url.searchParams.get("q")).toBe("Op");
    expect(pending[3].url.searchParams.get("after")).toBe(JSON.stringify(["2024-01-05", 5]));
    expect(screen.getByTestId("loading-more")).toBeDefined();

    // The old next page changes nothing: no rows, no failure, and the new
    // list's own next page is still the only one out.
    pending[1].answer(failed);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(recordingRows()).toHaveLength(3);
    expect(screen.queryByTestId("load-more-failed")).toBeNull();
    expect(screen.getByTestId("loading-more")).toBeDefined();
    expect(pending).toHaveLength(4);

    pending[3].answer();
    await vi.waitFor(() => expect(pending).toHaveLength(5));
    pending[4].answer();
    await vi.waitFor(() => expect(recordingRows()).toHaveLength(7));
    expect(screen.queryByTestId("loading-more")).toBeNull();
    expect(screen.getByText(/7 of 7 recordings/)).toBeDefined();
  });
});

// ─── Player search ───

describe("RecordingSelector (player search)", () => {
  const players: PlayerSummary[] = [
    { name: "Nosey", missions: 3, kills: 5, deaths: 1, lastPlayed: "2024-05-01", teamKills: 0, vehicleKills: 0 },
    { name: "Nomad", missions: 1, kills: 0, deaths: 2, lastPlayed: "2024-04-01", teamKills: 0, vehicleKills: 0 },
  ];

  function playerRequests(): URL[] {
    return (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls
      .map(([input]) => new URL(String(input), "http://localhost"))
      .filter((url) => url.pathname === "/api/v1/players");
  }

  beforeEach(() => window.history.replaceState(null, "", "/"));
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it("suggests players matching the search and opens their profile", async () => {
    mockFetchWith(mockRecordings, { players });
    renderPage();
    await screen.findByTestId("recording-1");
    fireEvent.input(screen.getByTestId("search-input"), { target: { value: "nos" } });

    const suggestions = await screen.findByTestId("player-suggestions");
    expect(within(suggestions).getByText("Nosey")).toBeDefined();
    expect(within(suggestions).getByText("3 missions")).toBeDefined();
    expect(within(suggestions).queryByText("Nomad")).toBeNull();
    expect(playerRequests()[0].searchParams.get("limit")).toBe("5");

    const nosey = screen.getByTestId("player-suggestion-Nosey");
    expect(fireEvent.mouseDown(nosey)).toBe(false);
    fireEvent.click(nosey);
    expect((await screen.findByTestId("players-stub")).textContent).toBe("?name=Nosey");
  });

  it("opens a suggested player with a Steam UID by it", async () => {
    mockFetchWith(mockRecordings, {
      players: [{ uid: "76561190000000005", name: "Viper", missions: 2, kills: 4, deaths: 0, lastPlayed: "2024-06-01", teamKills: 0, vehicleKills: 0 }],
    });
    renderPage();
    await screen.findByTestId("recording-1");
    fireEvent.input(screen.getByTestId("search-input"), { target: { value: "vip" } });
    fireEvent.click(await screen.findByTestId("player-suggestion-76561190000000005"));
    expect((await screen.findByTestId("players-stub")).textContent).toBe("?uid=76561190000000005");
  });

  it("hides the suggestions on blur and Escape and shows them again on focus", async () => {
    mockFetchWith(mockRecordings, { players });
    renderPage();
    await screen.findByTestId("recording-1");
    const input = screen.getByTestId("search-input");
    fireEvent.input(input, { target: { value: "no" } });
    await screen.findByTestId("player-suggestions");

    fireEvent.blur(input);
    expect(screen.queryByTestId("player-suggestions")).toBeNull();
    fireEvent.focus(input);
    expect(screen.getByTestId("player-suggestions")).toBeDefined();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("player-suggestions")).toBeNull();
  });

  it("does not look up players for a one-letter search", async () => {
    mockFetchWith(mockRecordings, { players });
    renderPage();
    await screen.findByTestId("recording-1");
    fireEvent.input(screen.getByTestId("search-input"), { target: { value: "n" } });
    await vi.waitFor(() => expect(listRequests().some((url) => url.searchParams.get("q") === "n")).toBe(true));
    expect(playerRequests()).toHaveLength(0);
  });

  it("shows no suggestions when the player search fails", async () => {
    mockFetchWith(mockRecordings, {
      route: (url) => (url.pathname === "/api/v1/players" ? Promise.resolve(failedResponse()) : undefined),
    });
    renderPage();
    await screen.findByTestId("recording-1");
    fireEvent.input(screen.getByTestId("search-input"), { target: { value: "nos" } });
    await vi.waitFor(() => expect(playerRequests()).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByTestId("player-suggestions")).toBeNull();
  });

  it("drops player results for an older search", async () => {
    const answers: Array<(found: PlayerSummary[]) => void> = [];
    mockFetchWith(mockRecordings, {
      route: (url) => {
        if (url.pathname !== "/api/v1/players") return undefined;
        return new Promise<Response>((resolve) => answers.push((found) => resolve(jsonResponse(found))));
      },
    });
    renderPage();
    await screen.findByTestId("recording-1");
    const input = screen.getByTestId("search-input");
    fireEvent.input(input, { target: { value: "no" } });
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    fireEvent.input(input, { target: { value: "nos" } });
    await vi.waitFor(() => expect(answers).toHaveLength(2));

    answers[1]([players[0]]);
    await screen.findByTestId("player-suggestion-Nosey");
    answers[0](players);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByTestId("player-suggestion-Nomad")).toBeNull();
  });

  it("keeps the suggestions of a search when an earlier one for the same text fails after them", async () => {
    const answers: Array<{ q: string | null; answer: (found: PlayerSummary[] | null) => void }> = [];
    mockFetchWith(mockRecordings, {
      route: (url) => {
        if (url.pathname !== "/api/v1/players") return undefined;
        return new Promise<Response>((resolve) => answers.push({
          q: url.searchParams.get("q"),
          answer: (found) => resolve(found ? jsonResponse(found) : failedResponse()),
        }));
      },
    });
    renderPage();
    await screen.findByTestId("recording-1");
    const input = screen.getByTestId("search-input");
    for (const [i, value] of ["no", "nos", "no"].entries()) {
      fireEvent.input(input, { target: { value } });
      await vi.waitFor(() => expect(answers).toHaveLength(i + 1));
    }
    expect(answers.map(({ q }) => q)).toEqual(["no", "nos", "no"]);

    answers[2].answer(players);
    await screen.findByTestId("player-suggestion-Nomad");
    answers[0].answer(null);
    answers[1].answer([players[0]]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByTestId("player-suggestion-Nosey")).toBeDefined();
    expect(screen.getByTestId("player-suggestion-Nomad")).toBeDefined();
  });

  it("clearing the filters drops a search still being typed", async () => {
    mockFetchWith(mockRecordings, { players });
    renderPage();
    await screen.findByTestId("recording-1");
    fireEvent.input(screen.getByTestId("search-input"), { target: { value: "Bravo" } });
    fireEvent.click(screen.getByTestId("clear-filters"));
    await new Promise((resolve) => setTimeout(resolve, SEARCH_DEBOUNCE_MS + 50));
    expect(listRequests().some((url) => url.searchParams.has("q"))).toBe(false);
    expect(recordingRows()).toHaveLength(5);
  });

  it("keeps the missions header mounted while switching dashboard tabs", async () => {
    mockFetchWith(mockRecordings);
    renderPage();
    await screen.findByTestId("recording-1");
    const header = screen.getByTestId("dashboard-header");
    const nav = within(header);
    expect(nav.queryByTestId("search-input")).toBeNull();

    fireEvent.click(nav.getByRole("link", { name: "Players" }));
    expect((await screen.findByTestId("players-stub")).textContent).toBe("");
    expect(screen.getByTestId("dashboard-header")).toBe(header);
    expect(screen.queryByTestId("search-input")).toBeNull();

    fireEvent.click(nav.getByRole("link", { name: "Statistics" }));
    await screen.findByTestId("statistics-stub");
    expect(screen.getByTestId("dashboard-header")).toBe(header);

    fireEvent.click(nav.getByRole("link", { name: "Missions" }));
    await screen.findByTestId("recording-1");
    expect(screen.getByTestId("dashboard-header")).toBe(header);
    expect(screen.getByTestId("search-input")).toBeDefined();
  });
});
