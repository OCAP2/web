import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import { Route, Router, useLocation } from "@solidjs/router";
import { I18nProvider } from "../../../hooks/useLocale";
import { CustomizeProvider } from "../../../hooks/useCustomize";
import { AuthProvider } from "../../../hooks/useAuth";
import { setAuthToken } from "../../../data/apiClient";
import type { Recording } from "../../../data/types";

const mockBase = vi.hoisted(() => ({ value: "/" }));
vi.mock("../../../data/basePath", () => ({
  get basePath() {
    return mockBase.value;
  },
}));

import { DashboardLayout, useDashboard } from "../DashboardLayout";
import { DetailSidebar } from "../DetailSidebar";
import { RecordingRow } from "../RecordingRow";
import { DashboardNav } from "../../../components/DashboardNav";

function json(data: unknown, status = 200): Response {
  return {
    ok: status < 300,
    status,
    statusText: status < 300 ? "OK" : "Error",
    json: () => Promise.resolve(data),
    text: () => Promise.resolve(typeof data === "string" ? data : ""),
    headers: new Headers(),
  } as unknown as Response;
}

const sampleRec: Recording = {
  id: "42",
  worldName: "altis",
  missionName: "Op Synthetic Author",
  missionDuration: 1800,
  date: "2024-06-01",
  tag: "COOP",
  missionAuthor: "Synthetic Maker",
  playerCount: 16,
  killCount: 5,
};

describe("Selector and navigation coverage", () => {
  beforeEach(() => {
    mockBase.value = "/";
    setAuthToken("admin-token");
    vi.stubGlobal("fetch", vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/v1/customize") return Promise.resolve(json({ enabled: false }));
      if (url.pathname === "/api/v1/auth/me") return Promise.resolve(json({ authenticated: true, role: "admin" }));
      if (url.pathname === "/api/v1/operations/summary") {
        return Promise.resolve(json({ total: 1, worlds: ["altis"], tags: ["COOP"], maxPlayers: 16, totalKills: 5 }));
      }
      if (url.pathname === "/api/v1/maptool/tools") return Promise.resolve(json({ tools: [] }));
      if (url.pathname === "/api/v1/version") return Promise.resolve(json({ version: "2.0.0" }));
      return Promise.resolve(json({}));
    }));
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setAuthToken(null);
    mockBase.value = "/";
    window.history.replaceState(null, "", "/");
  });

  it("useDashboard throws outside DashboardLayout", () => {
    function Orphan() {
      useDashboard();
      return <div />;
    }
    expect(() => render(() => <Orphan />)).toThrow("Missing dashboard layout");
  });

  it("DashboardLayout navigates to players and toggles UploadDialog open/cancel", async () => {
    function LocationStub() {
      const loc = useLocation();
      return <div data-testid="loc">{loc.pathname}</div>;
    }

    window.history.replaceState(null, "", "/");
    render(() => (
      <Router root={(props) => (
        <I18nProvider locale="en">
          <CustomizeProvider>
            <AuthProvider>
              <DashboardLayout {...props} />
            </AuthProvider>
          </CustomizeProvider>
        </I18nProvider>
      )}>
        <Route path="/" component={LocationStub} />
        <Route path="/players" component={LocationStub} />
      </Router>
    ));

    const uploadBtn = await screen.findByTitle("Upload Recording");
    fireEvent.click(uploadBtn);
    const cancelBtn = await screen.findByRole("button", { name: "Cancel" });
    fireEvent.click(cancelBtn);
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();

    fireEvent.click(screen.getByTestId("players-button"));
    await vi.waitFor(() => {
      expect(screen.getByTestId("loc").textContent).toBe("/players");
    });
  });

  it("DetailSidebar and RecordingRow render missionAuthor when provided", () => {
    render(() => (
      <Router root={(props) => <I18nProvider locale="en">{props.children}</I18nProvider>}>
        <Route path="/" component={() => (
          <div>
            <DetailSidebar
              rec={sampleRec}
              worldDisplayName="Altis Island"
              onClose={vi.fn()}
              onLaunch={vi.fn()}
              isAdmin={false}
            />
            <RecordingRow
              rec={sampleRec}
              selected={false}
              onSelect={vi.fn()}
              onLaunch={vi.fn()}
              showPlayers
              showKills
              gridColumns="1fr 130px 100px 70px 70px 70px 100px 40px"
              worldDisplayName="Altis Island"
            />
          </div>
        )} />
      </Router>
    ));
    expect(screen.getAllByText(/Synthetic Maker/)).toHaveLength(2);
  });

  it("DashboardNav handles basePath prefix matching and active aria-current states", () => {
    mockBase.value = "/ocap/";

    window.history.replaceState(null, "", "/ocap/players/");
    render(() => (
      <Router root={(props) => <I18nProvider locale="en">{props.children}</I18nProvider>}>
        <Route path="/ocap/players" component={() => <DashboardNav />} />
        <Route path="/ocap/statistics" component={() => <DashboardNav />} />
        <Route path="/ocap" component={() => <DashboardNav />} />
      </Router>
    ));
    expect(screen.getByTestId("dashboard-nav").querySelector('a[href="/players"]')?.getAttribute("aria-current")).toBe("page");
    cleanup();

    window.history.replaceState(null, "", "/ocap/statistics");
    render(() => (
      <Router root={(props) => <I18nProvider locale="en">{props.children}</I18nProvider>}>
        <Route path="/ocap/statistics" component={() => <DashboardNav />} />
      </Router>
    ));
    expect(screen.getByTestId("dashboard-nav").querySelector('a[href="/statistics"]')?.getAttribute("aria-current")).toBe("page");
    cleanup();

    window.history.replaceState(null, "", "/ocap");
    render(() => (
      <Router root={(props) => <I18nProvider locale="en">{props.children}</I18nProvider>}>
        <Route path="/ocap" component={() => <DashboardNav />} />
      </Router>
    ));
    expect(screen.getByTestId("dashboard-nav").querySelector('a[href="/"]')?.getAttribute("aria-current")).toBe("page");
  });
});
