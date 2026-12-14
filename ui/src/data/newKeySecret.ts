import { batch, createSignal } from "solid-js";
import { getAuthToken, type CreatedApiKey } from "./apiClient";

/**
 * A new API key's secret is shown once and the server cannot show it again, so
 * it is kept here rather than in the panel: leaving the section or the page,
 * even while the key is being created, does not lose it. It lasts until it is
 * dismissed or the session that created it ends.
 */
const [secret, setSecret] = createSignal<{ value: string; session: string | null } | null>(null);
const [creating, setCreating] = createSignal(false);
const [created, setCreated] = createSignal(0);
let generation = 0;

/** Whether a key is being created. */
export const creatingKey = creating;

/** Counts the keys created, so a list can refresh after one it did not start. */
export const createdKeys = created;

/** The secret not yet dismissed, or null. */
export function newKeySecret(): string | null {
  const current = secret();
  return current && current.session === getAuthToken() ? current.value : null;
}

/** Runs a key creation and keeps its secret. */
export async function issueKey(request: () => Promise<CreatedApiKey>): Promise<CreatedApiKey> {
  const mine = generation;
  const session = getAuthToken();
  setCreating(true);
  try {
    const result = await request();
    if (mine === generation) {
      batch(() => {
        setSecret({ value: result.secret, session });
        setCreated((count) => count + 1);
      });
    }
    return result;
  } finally {
    if (mine === generation) setCreating(false);
  }
}

export function dismissKeySecret(): void {
  setSecret(null);
}

/** Drops the secret, and that of a creation still running, when the session ends. */
export function forgetNewKey(): void {
  generation++;
  batch(() => {
    setSecret(null);
    setCreating(false);
  });
}
