import { describe, it, expect, vi, afterEach } from "vitest";
import { render, cleanup, fireEvent, screen } from "@solidjs/testing-library";
import { Router, Route, useLocation, useNavigate } from "@solidjs/router";
import { App } from "../App";
import { RecordingSelector } from "../pages/recording-selector";
import { DashboardLayout } from "../pages/recording-selector/DashboardLayout";
import type { RouteSectionProps } from "@solidjs/router";

const originalFetch = globalThis.fetch;

function CallbackRoute() {
  const navigate = useNavigate();
  const location = useLocation();
  return (
    <>
      <button onClick={() => navigate("/statistics?mission=1")}>Open Mission Statistics</button>
      <div data-testid="callback-route">{location.pathname}{location.search}</div>
    </>
  );
}

function CallbackLayout(props: RouteSectionProps) {
  return <>{props.children}</>;
}

// Mock LeafletRenderer to avoid Leaflet in jsdom
vi.mock("../renderers/leaflet/leafletRenderer", () => ({
  LeafletRenderer: vi.fn().mockImplementation(() => ({
    init: vi.fn(),
    dispose: vi.fn(),
    getZoom: vi.fn().mockReturnValue(1),
    setView: vi.fn(),
    fitBounds: vi.fn(),
    getCenter: vi.fn().mockReturnValue([0, 0]),
    createEntityMarker: vi.fn(),
    updateEntityMarker: vi.fn(),
    removeEntityMarker: vi.fn(),
    createBriefingMarker: vi.fn(),
    updateBriefingMarker: vi.fn(),
    removeBriefingMarker: vi.fn(),
    addLine: vi.fn(),
    removeLine: vi.fn(),
    addPulse: vi.fn(),
    removePulse: vi.fn(),
    setLayerVisible: vi.fn(),
    setSmoothingEnabled: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    getControls: vi.fn().mockReturnValue({}),
  })),
}));

describe("App", () => {
  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    window.history.replaceState(null, "", "/");
    sessionStorage.removeItem("ocap_return_to");
    sessionStorage.removeItem("ocap_token");
  });

  it("renders without crashing", () => {
    const { container } = render(() => (
      <Router root={App}>
        <Route path="/" component={DashboardLayout}>
          <Route path="/" component={RecordingSelector} />
        </Route>
      </Router>
    ));
    expect(container).toBeDefined();
  });

  it("renders the recording selector on /", () => {
    const { getByTestId } = render(() => (
      <Router root={App}>
        <Route path="/" component={DashboardLayout}>
          <Route path="/" component={RecordingSelector} />
        </Route>
      </Router>
    ));
    expect(getByTestId("recording-selector")).toBeDefined();
  });

  it("keeps newer prefixed statistics navigation when auth config resolves late", async () => {
    window.history.replaceState(null, "", "/archive/?auth_token=callback-token");
    sessionStorage.setItem("ocap_return_to", "/archive/old-bookmark");
    let resolveConfig!: (response: Response) => void;
    let authCheckCompleted = false;
    globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/v1/auth/config") {
        return new Promise<Response>((resolve) => { resolveConfig = resolve; });
      }
      if (url.pathname === "/api/v1/auth/me") {
        return Promise.resolve({
          ok: true, status: 200, statusText: "OK",
          json: () => {
            authCheckCompleted = true;
            return Promise.resolve({ authenticated: true, role: "viewer" });
          },
        } as Response);
      }
      return Promise.resolve({
        ok: true, status: 200, statusText: "OK",
        json: () => Promise.resolve({}),
      } as Response);
    });

    render(() => (
      <Router base="/archive" root={App}>
        <Route path="/" component={CallbackLayout}>
          <Route path="/" component={CallbackRoute} />
          <Route path="/statistics" component={CallbackRoute} />
        </Route>
      </Router>
    ));

    expect(window.location.pathname + window.location.search).toBe("/archive/");
    fireEvent.click(await screen.findByRole("button", { name: "Open Mission Statistics" }));
    await vi.waitFor(() => {
      expect(window.location.pathname + window.location.search).toBe("/archive/statistics?mission=1");
    });
    resolveConfig({
      ok: true, status: 200, statusText: "OK",
      json: () => Promise.resolve({ mode: "public" }),
    } as Response);

    await vi.waitFor(() => expect(authCheckCompleted).toBe(true));
    expect(window.location.pathname + window.location.search).toBe("/archive/statistics?mission=1");
    expect(screen.getByTestId("callback-route").textContent).toBe("/archive/statistics?mission=1");
    expect(sessionStorage.getItem("ocap_return_to")).toBeNull();

    // The callback entry Back returns to no longer carries the token.
    window.history.back();
    await vi.waitFor(() => {
      expect(screen.getByTestId("callback-route").textContent).toBe("/archive/");
    });
    expect(window.location.pathname + window.location.search).toBe("/archive/");
  });
});
