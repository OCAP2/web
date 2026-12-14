import { afterEach, describe, expect, it } from "vitest";
import { setAuthToken } from "../apiClient";
import { createdKeys, creatingKey, forgetNewKey, issueKey, newKeySecret } from "../newKeySecret";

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
