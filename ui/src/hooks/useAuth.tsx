import { batch, createContext, useContext, createSignal, createMemo, onMount } from "solid-js";
import type { JSX, Accessor } from "solid-js";
import { ApiClient, getAuthToken } from "../data/apiClient";
import { forgetNewKey } from "../data/newKeySecret";

export interface Auth {
  authenticated: Accessor<boolean>;
  sessionVersion: Accessor<number>;
  role: Accessor<string | null>;
  isAdmin: Accessor<boolean>;
  steamId: Accessor<string | null>;
  steamName: Accessor<string | null>;
  steamAvatar: Accessor<string | null>;
  authError: Accessor<string | null>;
  authMode: Accessor<string>;
  dismissAuthError: () => void;
  loginWithSteam: () => void;
  loginWithPassword: (password: string) => Promise<void>;
  logout: () => Promise<void>;
}

const AUTH_ERROR_MESSAGES: Record<string, string> = {
  steam_error: "Steam login failed. Please try again.",
  not_allowed: "You are not on the allowlist. Contact an admin for access.",
};

const AuthContext = createContext<Auth>();

/**
 * Provider that checks session state on mount and exposes Steam login/logout actions app-wide.
 */
export function AuthProvider(props: { children: JSX.Element }): JSX.Element {
  const [authenticated, setAuthenticated] = createSignal(false);
  const [sessionVersion, setSessionVersion] = createSignal(0);
  const [role, setRole] = createSignal<string | null>(null);
  const isAdmin = createMemo(() => role() === "admin");
  const [steamId, setSteamId] = createSignal<string | null>(null);
  const [steamName, setSteamName] = createSignal<string | null>(null);
  const [steamAvatar, setSteamAvatar] = createSignal<string | null>(null);
  const [authError, setAuthError] = createSignal<string | null>(null);
  const [authMode, setAuthMode] = createSignal<string>("public");
  const api = new ApiClient();

  // The dashboard mounts while auth configuration is loading. Install the
  // callback token before its protected requests can start.
  const params = new URLSearchParams(window.location.search);
  const hadToken = api.consumeAuthToken(params);
  const callbackError = params.get("auth_error");
  // Strip the callback parameters from this history entry before the user can
  // navigate. Back would otherwise reopen the URL with the token, and the next
  // load would sign in again: server logout does not revoke tokens. The
  // router's _depth in history.state is kept.
  if (params.has("auth_token") || params.has("auth_error")) {
    const kept = new URLSearchParams(params);
    kept.delete("auth_error");
    kept.delete("auth_token");
    const qs = kept.toString();
    window.history.replaceState(window.history.state, "", window.location.pathname + (qs ? "?" + qs : "") + window.location.hash);
  }
  const callbackLocation = window.location.pathname + window.location.search + window.location.hash;
  // Consume the callback bookmark before any asynchronous work. If the user
  // navigates while auth configuration loads, an unused callback path must not
  // be restored by a later login.
  const callbackReturnTo = hadToken ? api.popReturnTo() : null;

  const restoreReturnTo = (returnTo: string | null): boolean => {
    if (!returnTo || returnTo === "/") {
      return false;
    }
    // replaceState + popstate triggers the SolidJS router to re-evaluate
    window.history.replaceState({}, "", returnTo);
    window.dispatchEvent(new PopStateEvent("popstate"));
    return true;
  };

  onMount(async () => {
    // Fetch auth config first
    try {
      const config = await api.getAuthConfig();
      setAuthMode(config.mode);
    } catch {
      // Default to public if endpoint fails
    }

    // Only the callback page shows its error or moves to the pre-login path:
    // the user may have navigated while auth configuration loaded.
    const callbackStillOpen = window.location.pathname + window.location.search + window.location.hash === callbackLocation;
    if (callbackStillOpen && callbackError) {
      setAuthError(AUTH_ERROR_MESSAGES[callbackError] ?? "Authentication failed.");
    }
    if (callbackStillOpen) {
      restoreReturnTo(callbackReturnTo);
    }

    if (!getAuthToken()) {
      setAuthenticated(false);
      return;
    }
    try {
      const state = await api.getMe();
      setAuthenticated(state.authenticated);
      setRole(state.role ?? null);
      setSteamId(state.steamId ?? null);
      setSteamName(state.steamName ?? null);
      setSteamAvatar(state.steamAvatar ?? null);
    } catch {
      setAuthenticated(false);
    }
  });

  const dismissAuthError = () => setAuthError(null);

  const loginWithPassword = async (password: string): Promise<void> => {
    setAuthError(null);
    try {
      await api.passwordLogin(password);
      const state = await api.getMe();
      batch(() => {
        setAuthenticated(state.authenticated);
        setRole(state.role ?? null);
        setSteamId(state.steamId ?? null);
        setSteamName(state.steamName ?? null);
        setSteamAvatar(state.steamAvatar ?? null);
        if (state.authenticated) setSessionVersion((current) => current + 1);
      });
      if (state.authenticated) {
        restoreReturnTo(api.popReturnTo());
      }
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : "Login failed");
    }
  };

  const loginWithSteam = () => {
    setAuthError(null);
    window.location.href = api.getSteamLoginUrl(
      window.location.pathname + window.location.search + window.location.hash,
    );
  };

  const logout = async (): Promise<void> => {
    // api.logout discards the token before its request starts. Clear the
    // session here as well without waiting for the server, so a stalled
    // request cannot leave private pages on screen.
    const request = api.logout();
    forgetNewKey();
    batch(() => {
      setAuthenticated(false);
      setRole(null);
      setSteamId(null);
      setSteamName(null);
      setSteamAvatar(null);
      setSessionVersion((current) => current + 1);
    });
    await request;
  };

  return (
    <AuthContext.Provider value={{ authenticated, sessionVersion, role, isAdmin, steamId, steamName, steamAvatar, authError, authMode, dismissAuthError, loginWithSteam, loginWithPassword, logout }}>
      {props.children}
    </AuthContext.Provider>
  );
}

/**
 * Hook to access auth state and actions from any component within the AuthProvider.
 */
export function useAuth(): Auth {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return ctx;
}
