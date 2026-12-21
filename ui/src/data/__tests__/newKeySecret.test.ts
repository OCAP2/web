import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient, ApiError, setAuthToken } from "../apiClient";
import {
  createdKeys,
  creatingKey,
  dismissKeySecret,
  forgetNewKey,
  forgetRejectedSession,
  issueKey,
  newKeySecret,
  tokenExpiry,
} from "../newKeySecret";

const created = {
  key: {
    id: 1,
    name: "stats-bot",
    role: "viewer",
    prefix: "ocap_ab12",
    tools: [],
    createdAt: "2026-01-02T03:04:05Z",
    createdBy: "login:76561198000000001",
    status: "active" as const,
  },
  secret: "ocap_synthetic_secret",
};

describe("newKeySecret", () => {
  afterEach(() => {
    forgetNewKey();
    setAuthToken(null);
  });

  it("shows a secret only to the session that created it", async () => {
    setAuthToken("first-session");
    const before = createdKeys();
    await issueKey(async () => created);
    expect(newKeySecret()).toBe("ocap_synthetic_secret");
    expect(createdKeys()).toBe(before + 1);
    expect(creatingKey()).toBe(false);

    setAuthToken("second-session");
    expect(newKeySecret()).toBeNull();
  });

  it("keeps nothing from a creation that fails", async () => {
    await expect(issueKey(() => Promise.reject(new Error("409 Conflict")))).rejects.toThrow("409 Conflict");
    expect(newKeySecret()).toBeNull();
    expect(creatingKey()).toBe(false);
  });
});

/** A session token whose exp claim is at expiresAt, in milliseconds. */
function sessionToken(expiresAt: number): string {
  const claims = btoa(JSON.stringify({ sub: "synthetic-admin", exp: Math.floor(expiresAt / 1000) }));
  return `header.${claims.replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_")}.signature`;
}

describe("newKeySecret session end", () => {
  afterEach(() => {
    forgetNewKey();
    setAuthToken(null);
    vi.useRealTimers();
  });

  it("reads the expiry of a session token", () => {
    expect(tokenExpiry(sessionToken(Date.UTC(2026, 0, 1, 12)))).toBe(Date.UTC(2026, 0, 1, 12));
    expect(tokenExpiry(null)).toBeNull();
    expect(tokenExpiry("opaque")).toBeNull();
    expect(tokenExpiry("header.%%%.signature")).toBeNull();
    expect(tokenExpiry(`header.${btoa(JSON.stringify({ exp: "soon" }))}.signature`)).toBeNull();
  });

  it("drops a displayed secret when its session expires", async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
    setAuthToken(sessionToken(Date.now() + 60_000));
    await issueKey(async () => created);
    expect(newKeySecret()).toBe("ocap_synthetic_secret");
    vi.advanceTimersByTime(59_000);
    expect(newKeySecret()).toBe("ocap_synthetic_secret");
    vi.advanceTimersByTime(1_000);
    expect(newKeySecret()).toBeNull();
  });

  it("drops a creation still running when its session expires", async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
    setAuthToken(sessionToken(Date.now() + 60_000));
    let finish: (value: typeof created) => void = () => undefined;
    const pending = issueKey(() => new Promise((resolve) => (finish = resolve)));
    expect(creatingKey()).toBe(true);
    vi.advanceTimersByTime(60_000);
    expect(creatingKey()).toBe(false);
    finish(created);
    await pending;
    expect(newKeySecret()).toBeNull();
  });

  it("waits out an expiry past the longest timer", async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
    setAuthToken(sessionToken(Date.now() + 2 ** 31 + 60_000));
    await issueKey(async () => created);
    vi.advanceTimersByTime(2 ** 31 - 1);
    expect(newKeySecret()).toBe("ocap_synthetic_secret");
    vi.advanceTimersByTime(61_000);
    expect(newKeySecret()).toBeNull();
  });

  it("keeps nothing created by a session already expired", async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
    setAuthToken(sessionToken(Date.now() - 1_000));
    await issueKey(async () => created);
    expect(newKeySecret()).toBeNull();
  });

  it("drops the secret of a session the server refused, and only that one", async () => {
    setAuthToken("refused-session");
    await issueKey(async () => created);
    forgetRejectedSession(new Error("offline"), "refused-session");
    forgetRejectedSession(new ApiError("500", 500, "Internal Server Error"), "refused-session");
    forgetRejectedSession(new ApiError("401", 401, "Unauthorized"), "earlier-session");
    expect(newKeySecret()).toBe("ocap_synthetic_secret");
    forgetRejectedSession(new ApiError("401", 401, "Unauthorized"), "refused-session");
    expect(newKeySecret()).toBeNull();

    // A creation still running for the refused session keeps nothing.
    let finish: (value: typeof created) => void = () => undefined;
    const pending = issueKey(() => new Promise((resolve) => (finish = resolve)));
    forgetRejectedSession(new ApiError("401", 401, "Unauthorized"), "refused-session");
    expect(creatingKey()).toBe(false);
    finish(created);
    await pending;
    expect(newKeySecret()).toBeNull();
    forgetRejectedSession(new ApiError("401", 401, "Unauthorized"), "refused-session");
  });

  it("keeps the expiry watch of a creation that runs past a dismissal", async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
    setAuthToken(sessionToken(Date.now() + 60_000));
    await issueKey(async () => created);
    let finish: (value: typeof created) => void = () => undefined;
    const pending = issueKey(() => new Promise((resolve) => (finish = resolve)));
    dismissKeySecret();
    vi.advanceTimersByTime(60_000);
    expect(creatingKey()).toBe(false);
    finish(created);
    await pending;
    expect(newKeySecret()).toBeNull();
  });
});

describe("admin panel session rejection", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    forgetNewKey();
    setAuthToken(null);
  });

  it("clears a displayed key when an admin upload rejects the session", async () => {
    setAuthToken("upload-session");
    await issueKey(async () => created);
    vi.stubGlobal("XMLHttpRequest", class {
      open = vi.fn();
      setRequestHeader = vi.fn();
      status = 401;
      statusText = "Unauthorized";
      responseText = "{}";
      onload!: () => void;
      send() { this.onload(); }
    });
    const upload = new ApiClient().importMapToolZip(new File(["sample"], "test.zip"));
    await expect(upload).rejects.toMatchObject({ status: 401 });
    expect(newKeySecret()).toBeNull();
  });

  it.each(["getAuditLog", "getAllowlist"] as const)("discards a late key after %s refuses the session", async (method) => {
    setAuthToken("issuing-session");
    const client = new ApiClient("/synthetic");
    let finish!: (value: typeof created) => void;
    const issued = issueKey(() => new Promise((resolve) => (finish = resolve)));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 401 })));
    await expect(client[method]()).rejects.toMatchObject({ status: 401 });
    expect(creatingKey()).toBe(false);
    finish(created);
    await issued;
    expect(newKeySecret()).toBeNull();
  });
});
