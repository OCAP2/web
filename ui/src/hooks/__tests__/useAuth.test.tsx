import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, cleanup } from "@solidjs/testing-library";
import { AuthProvider, useAuth } from "../useAuth";
import type { Auth } from "../useAuth";
import { setAuthToken, type CreatedApiKey } from "../../data/apiClient";
import { issueKey, newKeySecret } from "../../data/newKeySecret";

// ─── Mock ApiClient ───

const mockGetMe = vi.fn();
const mockLogout = vi.fn();
const mockGetSteamLoginUrl = vi.fn().mockReturnValue("/api/v1/auth/steam");
const mockConsumeAuthToken = vi.fn().mockReturnValue(false);
const mockPopReturnTo = vi.fn().mockReturnValue(null);
const mockGetAuthConfig = vi.fn().mockResolvedValue({ mode: "public" });
const mockPasswordLogin = vi.fn();

vi.mock("../../data/apiClient", async () => {
  const actual = await vi.importActual<typeof import("../../data/apiClient")>("../../data/apiClient");
  return {
    ...actual,
    ApiClient: class {
      getMe = mockGetMe;
      logout = mockLogout;
      getSteamLoginUrl = mockGetSteamLoginUrl;
      consumeAuthToken = mockConsumeAuthToken;
      popReturnTo = mockPopReturnTo;
      getAuthConfig = mockGetAuthConfig;
      passwordLogin = mockPasswordLogin;
    },
  };
});

// ─── Test helpers ───

function TestConsumer(props: { onAuth: (auth: Auth) => void }) {
  const auth = useAuth();
  props.onAuth(auth);
  return <div data-testid="authenticated">{String(auth.authenticated())}</div>;
}

function renderAuth(onAuth: (a: Auth) => void = () => {}) {
  return render(() => (
    <AuthProvider>
      <TestConsumer onAuth={onAuth} />
    </AuthProvider>
  ));
}

// ─── Tests ───

describe("useAuth", () => {
  beforeEach(() => {
    mockGetMe.mockResolvedValue({ authenticated: false });
    mockLogout.mockResolvedValue(undefined);
    mockConsumeAuthToken.mockReturnValue(false);
    mockPopReturnTo.mockReturnValue(null);
    mockGetAuthConfig.mockResolvedValue({ mode: "public" });
    mockPasswordLogin.mockResolvedValue("pw-token");
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.restoreAllMocks();
    setAuthToken(null);
  });

  it("throws when used outside AuthProvider", () => {
    expect(() => {
      render(() => {
        useAuth();
        return <div />;
      });
    }).toThrow("useAuth must be used within an AuthProvider");
  });

  it("skips getMe when no token is stored", async () => {
    const { findByTestId } = renderAuth();

    await findByTestId("authenticated");
    expect(mockGetMe).not.toHaveBeenCalled();
  });

  it("consumes auth token from URL params on mount", async () => {
    const { findByTestId } = renderAuth();

    await findByTestId("authenticated");
    expect(mockConsumeAuthToken).toHaveBeenCalled();
  });

  it("falls back to unauthenticated when getMe throws", async () => {
    setAuthToken("stored-jwt");
    mockGetMe.mockRejectedValue(new Error("network error"));

    const { findByText } = renderAuth();

    expect(await findByText("false")).toBeDefined();
  });

  it("checks session on mount via getMe when token exists", async () => {
    setAuthToken("stored-jwt");
    mockGetMe.mockResolvedValue({ authenticated: true, steamId: "76561198012345678" });

    const { findByText } = renderAuth();

    expect(await findByText("true")).toBeDefined();
    expect(mockGetMe).toHaveBeenCalledOnce();
  });

  it("loginWithSteam redirects to Steam login URL with current path", async () => {
    // Mock window.location with pathname and search
    const hrefSetter = vi.fn();
    Object.defineProperty(window, "location", {
      value: {
        ...window.location,
        pathname: "/recording/42/my-mission",
        search: "?tab=events",
        hash: "#mission-weapons-title",
        get href() { return "http://localhost/recording/42/my-mission?tab=events#mission-weapons-title"; },
        set href(v: string) { hrefSetter(v); },
      },
      writable: true,
      configurable: true,
    });

    let authRef!: Auth;
    renderAuth((a) => { authRef = a; });

    await vi.waitFor(() => {
      expect(authRef).toBeDefined();
    });

    authRef.loginWithSteam();
    expect(hrefSetter).toHaveBeenCalledWith("/api/v1/auth/steam");
    expect(mockGetSteamLoginUrl).toHaveBeenCalledWith("/recording/42/my-mission?tab=events#mission-weapons-title");
  });

  it("restores saved path after successful auth callback", async () => {
    mockConsumeAuthToken.mockReturnValue(true);
    mockPopReturnTo.mockReturnValue("/recording/42/my-mission");

    const replaceStateSpy = vi.spyOn(window.history, "replaceState");
    const dispatchEventSpy = vi.spyOn(window, "dispatchEvent");

    Object.defineProperty(window, "location", {
      value: { ...window.location, search: "?auth_token=jwt123", href: window.location.origin + "/?auth_token=jwt123", pathname: "/" },
      writable: true,
      configurable: true,
    });

    const { findByTestId } = renderAuth();
    await findByTestId("authenticated");

    expect(mockPopReturnTo).toHaveBeenCalled();
    expect(replaceStateSpy).toHaveBeenCalledWith({}, "", "/recording/42/my-mission");
    expect(dispatchEventSpy).toHaveBeenCalledWith(expect.any(PopStateEvent));

    replaceStateSpy.mockRestore();
    dispatchEventSpy.mockRestore();
  });

  it("restores a protected statistics bookmark after a prefixed Steam callback", async () => {
    const bookmark = "/archive/statistics?mission=1&view=weapons";
    mockConsumeAuthToken.mockReturnValue(true);
    mockPopReturnTo.mockReturnValue(bookmark);
    const replaceStateSpy = vi.spyOn(window.history, "replaceState");
    Object.defineProperty(window, "location", {
      value: { ...window.location, search: "?auth_token=jwt123", href: window.location.origin + "/archive/?auth_token=jwt123", pathname: "/archive/" },
      writable: true,
      configurable: true,
    });

    const { findByTestId } = renderAuth(() => {
      expect(mockConsumeAuthToken).toHaveBeenCalledWith(new URLSearchParams("auth_token=jwt123"));
    });
    await findByTestId("authenticated");
    expect(replaceStateSpy).toHaveBeenCalledWith({}, "", bookmark);
    replaceStateSpy.mockRestore();
  });

  it("reads auth_error from URL and sets authError signal", async () => {
    Object.defineProperty(window, "location", {
      value: { ...window.location, search: "?auth_error=steam_error", href: window.location.origin + "/?auth_error=steam_error", pathname: "/" },
      writable: true,
      configurable: true,
    });

    let authRef!: Auth;
    renderAuth((a) => { authRef = a; });

    await vi.waitFor(() => {
      expect(authRef).toBeDefined();
      expect(authRef.authError()).toBe("Steam login failed. Please try again.");
    });
  });

  it("dismissAuthError clears the error", async () => {
    Object.defineProperty(window, "location", {
      value: { ...window.location, search: "?auth_error=steam_error", href: window.location.origin + "/?auth_error=steam_error", pathname: "/" },
      writable: true,
      configurable: true,
    });

    let authRef!: Auth;
    renderAuth((a) => { authRef = a; });

    await vi.waitFor(() => {
      expect(authRef.authError()).toBe("Steam login failed. Please try again.");
    });

    authRef.dismissAuthError();
    expect(authRef.authError()).toBeNull();
  });

  it("populates steamName and steamAvatar from getMe", async () => {
    setAuthToken("stored-jwt");
    mockGetMe.mockResolvedValue({
      authenticated: true,
      steamId: "76561198012345678",
      steamName: "TestPlayer",
      steamAvatar: "https://avatars.steamstatic.com/abc.jpg",
    });

    let authRef!: Auth;
    renderAuth((a) => { authRef = a; });

    await vi.waitFor(() => {
      expect(authRef.steamName()).toBe("TestPlayer");
      expect(authRef.steamAvatar()).toBe("https://avatars.steamstatic.com/abc.jpg");
    });
  });

  it("logout clears steamName and steamAvatar", async () => {
    setAuthToken("stored-jwt");
    await issueKey(async () => ({ secret: "ocap_synthetic_secret" }) as CreatedApiKey);
    mockGetMe.mockResolvedValue({
      authenticated: true,
      steamId: "76561198012345678",
      steamName: "TestPlayer",
      steamAvatar: "https://avatars.steamstatic.com/abc.jpg",
    });
    mockLogout.mockResolvedValue(undefined);

    let authRef!: Auth;
    const { findByText } = renderAuth((a) => { authRef = a; });

    // Wait until authenticated is true from getMe
    await findByText("true");
    expect(authRef.authenticated()).toBe(true);
    expect(authRef.steamName()).toBe("TestPlayer");
    expect(authRef.steamAvatar()).toBe("https://avatars.steamstatic.com/abc.jpg");

    await authRef.logout();
    expect(newKeySecret()).toBeNull(); // the secret ends with the session
    expect(authRef.authenticated()).toBe(false);
    expect(authRef.steamName()).toBeNull();
    expect(authRef.steamAvatar()).toBeNull();
    expect(mockLogout).toHaveBeenCalledOnce();
  });

  it("logout clears the session without waiting for the server", async () => {
    setAuthToken("stored-jwt");
    mockGetMe.mockResolvedValue({ authenticated: true, role: "viewer", steamId: "76561198012345678" });
    mockLogout.mockReturnValue(new Promise(() => {}));

    let authRef!: Auth;
    const { findByText } = renderAuth((a) => { authRef = a; });
    await findByText("true");
    const version = authRef.sessionVersion();

    void authRef.logout();
    expect(authRef.authenticated()).toBe(false);
    expect(authRef.role()).toBeNull();
    expect(authRef.steamId()).toBeNull();
    expect(authRef.sessionVersion()).toBe(version + 1);
  });

  it("exposes role and isAdmin from getMe", async () => {
    setAuthToken("stored-jwt");
    mockGetMe.mockResolvedValue({
      authenticated: true,
      role: "admin",
      steamId: "76561198012345678",
    });

    let authRef!: Auth;
    renderAuth((a) => { authRef = a; });

    await vi.waitFor(() => {
      expect(authRef.role()).toBe("admin");
      expect(authRef.isAdmin()).toBe(true);
    });
  });

  it("viewer role sets isAdmin to false", async () => {
    setAuthToken("stored-jwt");
    mockGetMe.mockResolvedValue({
      authenticated: true,
      role: "viewer",
      steamId: "76561198012345678",
    });

    let authRef!: Auth;
    renderAuth((a) => { authRef = a; });

    await vi.waitFor(() => {
      expect(authRef.role()).toBe("viewer");
      expect(authRef.isAdmin()).toBe(false);
    });
  });

  it("logout clears role", async () => {
    setAuthToken("stored-jwt");
    mockGetMe.mockResolvedValue({
      authenticated: true,
      role: "admin",
      steamId: "76561198012345678",
    });
    mockLogout.mockResolvedValue(undefined);

    let authRef!: Auth;
    const { findByText } = renderAuth((a) => { authRef = a; });

    await findByText("true");
    expect(authRef.role()).toBe("admin");
    expect(authRef.isAdmin()).toBe(true);

    await authRef.logout();
    expect(authRef.role()).toBeNull();
    expect(authRef.isAdmin()).toBe(false);
  });

  it("authMode defaults to public", async () => {
    let authRef!: Auth;
    const { findByTestId } = renderAuth((a) => { authRef = a; });

    await findByTestId("authenticated");
    await vi.waitFor(() => {
      expect(authRef.authMode()).toBe("public");
    });
  });

  it("authMode reflects server config", async () => {
    mockGetAuthConfig.mockResolvedValue({ mode: "password" });

    let authRef!: Auth;
    const { findByTestId } = renderAuth((a) => { authRef = a; });

    await findByTestId("authenticated");
    await vi.waitFor(() => {
      expect(authRef.authMode()).toBe("password");
    });
  });

  it("authMode defaults to public when getAuthConfig fails", async () => {
    mockGetAuthConfig.mockRejectedValue(new Error("network error"));

    let authRef!: Auth;
    const { findByTestId } = renderAuth((a) => { authRef = a; });

    await findByTestId("authenticated");
    await vi.waitFor(() => {
      expect(authRef.authMode()).toBe("public");
    });
  });

  it("loginWithPassword success sets authenticated state", async () => {
    mockPasswordLogin.mockResolvedValue("pw-token");
    mockGetMe.mockResolvedValue({
      authenticated: true,
      role: "viewer",
      steamId: null,
      steamName: null,
      steamAvatar: null,
    });

    let authRef!: Auth;
    const { findByTestId } = renderAuth((a) => { authRef = a; });

    await findByTestId("authenticated");
    await authRef.loginWithPassword("secret123");

    expect(mockPasswordLogin).toHaveBeenCalledWith("secret123");
    expect(authRef.authenticated()).toBe(true);
    expect(authRef.role()).toBe("viewer");
    mockGetMe.mockResolvedValue({ authenticated: true });
    await authRef.loginWithPassword("secret123");
    expect(authRef.role()).toBeNull();
  });

  it("loginWithPassword restores saved return-to path including query and fragment", async () => {
    mockPasswordLogin.mockResolvedValue("pw-token");
    mockGetMe.mockResolvedValue({ authenticated: true, role: "viewer" });
    mockPopReturnTo.mockReturnValue("/archive/statistics?mission=7#mission-weapons-title");

    const replaceStateSpy = vi.spyOn(window.history, "replaceState");
    const dispatchEventSpy = vi.spyOn(window, "dispatchEvent");

    let authRef!: Auth;
    const { findByTestId } = renderAuth((a) => { authRef = a; });
    await findByTestId("authenticated");
    await authRef.loginWithPassword("secret123");

    expect(mockPopReturnTo).toHaveBeenCalled();
    expect(replaceStateSpy).toHaveBeenCalledWith({}, "", "/archive/statistics?mission=7#mission-weapons-title");
    expect(dispatchEventSpy).toHaveBeenCalledWith(expect.any(PopStateEvent));
  });

  it("loginWithPassword keeps the saved return-to path when the session is not authenticated", async () => {
    mockPasswordLogin.mockResolvedValue("pw-token");
    mockGetMe.mockResolvedValue({ authenticated: false });

    let authRef!: Auth;
    const { findByTestId } = renderAuth((a) => { authRef = a; });
    await findByTestId("authenticated");
    const version = authRef.sessionVersion();
    await authRef.loginWithPassword("secret123");

    expect(authRef.authenticated()).toBe(false);
    expect(authRef.sessionVersion()).toBe(version);
    expect(mockPopReturnTo).not.toHaveBeenCalled();
  });

  it("loginWithPassword failure sets authError", async () => {
    mockPasswordLogin.mockRejectedValue(new Error("Invalid password"));

    let authRef!: Auth;
    const { findByTestId } = renderAuth((a) => { authRef = a; });

    await findByTestId("authenticated");
    await authRef.loginWithPassword("wrong");

    expect(authRef.authError()).toBe("Invalid password");
    expect(authRef.authenticated()).toBe(false);
  });

  it.each([
    ["not_allowed", "You are not on the allowlist. Contact an admin for access."],
    ["unknown", "Authentication failed."],
  ])("displays the error for %s while keeping unrelated query parameters", async (code, message) => {
    Object.defineProperty(window, "location", {
      value: { ...window.location, search: `?auth_error=${code}&view=list`, hash: "", href: window.location.origin + `/?auth_error=${code}&view=list`, pathname: "/" },
      writable: true,
      configurable: true,
    });

    const replace = vi.spyOn(window.history, "replaceState");
    const state = window.history.state;
    let authRef!: Auth;
    renderAuth((a) => { authRef = a; });
    await vi.waitFor(() => expect(authRef.authError()).toBe(message));
    expect(replace).toHaveBeenCalledWith(state, "", "/?view=list");
  });

  it("strips the callback token from history before auth configuration loads", async () => {
    mockConsumeAuthToken.mockReturnValue(true);
    mockGetAuthConfig.mockReturnValue(new Promise(() => {}));
    Object.defineProperty(window, "location", {
      value: { ...window.location, search: "?auth_token=jwt123&view=list", hash: "#top", href: window.location.origin + "/archive/?auth_token=jwt123&view=list#top", pathname: "/archive/" },
      writable: true,
      configurable: true,
    });
    const replace = vi.spyOn(window.history, "replaceState");
    const state = window.history.state;

    const { findByTestId } = renderAuth();
    await findByTestId("authenticated");
    expect(replace).toHaveBeenCalledExactlyOnceWith(state, "", "/archive/?view=list#top");
    expect(mockGetMe).not.toHaveBeenCalled();
  });
});

it("uses the generic message for non-Error login failures", async () => {
  mockPasswordLogin.mockRejectedValue("failed");
  let auth!: Auth;
  const { findByTestId } = renderAuth((value) => { auth = value; });
  await findByTestId("authenticated");
  await auth.loginWithPassword("wrong");
  expect(auth.authError()).toBe("Login failed");
});
