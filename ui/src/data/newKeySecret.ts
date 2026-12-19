import { batch, createSignal } from "solid-js";
import { ApiError, getAuthToken, type CreatedApiKey } from "./apiClient";

/**
 * A new API key's secret is shown once and the server cannot show it again, so
 * it is kept here rather than in the panel: leaving the section or the page,
 * even while the key is being created, does not lose it. It lasts until it is
 * dismissed or the session that created it ends: by logout, by its token
 * expiring, or by the server refusing it.
 */
const [secret, setSecret] = createSignal<{ value: string; session: string | null } | null>(null);
const [creating, setCreating] = createSignal(false);
const [created, setCreated] = createSignal(0);
let generation = 0;
// The session of the creation still running; undefined when none is.
let pendingSession: string | null | undefined;
let expiryTimer: ReturnType<typeof setTimeout> | undefined;

/** The longest delay setTimeout keeps. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Whether a key is being created. */
export const creatingKey = creating;

/** Counts the keys created, so a list can refresh after one it did not start. */
export const createdKeys = created;

/**
 * When a session token expires, in milliseconds since the epoch, from its
 * `exp` claim; null for a token that does not say.
 */
export function tokenExpiry(token: string | null): number | null {
  const payload = token?.split(".")[1];
  if (!payload) return null;
  try {
    const claims = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))) as { exp?: unknown };
    return typeof claims.exp === "number" ? claims.exp * 1000 : null;
  } catch {
    return null;
  }
}

/** Forgets the secret, and a creation still running, once session expires. */
function watchExpiry(session: string | null): void {
  clearTimeout(expiryTimer);
  const expiry = tokenExpiry(session);
  if (expiry === null) return;
  const check = (): void => {
    const left = expiry - Date.now();
    if (left <= 0) forgetNewKey();
    else expiryTimer = setTimeout(check, Math.min(left, MAX_TIMER_MS));
  };
  check();
}

/** The secret not yet dismissed, or null. */
export function newKeySecret(): string | null {
  const current = secret();
  return current && current.session === getAuthToken() ? current.value : null;
}

/** Runs a key creation and keeps its secret. */
export async function issueKey(request: () => Promise<CreatedApiKey>): Promise<{ key: CreatedApiKey["key"]; retained: boolean }> {
  const mine = generation;
  const session = getAuthToken();
  pendingSession = session;
  setCreating(true);
  watchExpiry(session);
  try {
    const result = await request();
    const retained = mine === generation && session === getAuthToken();
    if (retained) {
      batch(() => {
        setSecret({ value: result.secret, session });
        setCreated((count) => count + 1);
      });
    }
    return { key: result.key, retained };
  } finally {
    if (mine === generation) {
      pendingSession = undefined;
      setCreating(false);
    }
  }
}

export function dismissKeySecret(): void {
  setSecret(null);
  if (!creating()) clearTimeout(expiryTimer);
}

/** Drops the secret, and that of a creation still running, when the session ends. */
export function forgetNewKey(): void {
  generation++;
  pendingSession = undefined;
  clearTimeout(expiryTimer);
  batch(() => {
    setSecret(null);
    setCreating(false);
  });
}

/**
 * Drops the secret, and a creation still running, when the server refused
 * session, the token a request was sent with: that session has ended, though
 * the page still holds its token.
 */
export function forgetRejectedSession(err: unknown, session: string | null): void {
  if (!(err instanceof ApiError) || err.status !== 401) return;
  rejectKeySession(session);
}

export function rejectKeySession(session: string | null): void {
  if (secret()?.session === session || (pendingSession !== undefined && pendingSession === session)) {
    forgetNewKey();
  }
}
