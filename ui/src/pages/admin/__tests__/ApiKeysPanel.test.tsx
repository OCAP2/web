import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, cleanup, fireEvent, waitFor } from "@solidjs/testing-library";
import { I18nProvider } from "../../../hooks/useLocale";
import { ApiKeysPanel, expiresAt, formatWhen, toolAllowed } from "../ApiKeysPanel";
import { ApiError, setAuthToken, type ApiKeyList, type ApiKeyRecord } from "../../../data/apiClient";
import { forgetNewKey } from "../../../data/newKeySecret";

const { mockGetApiKeys, mockCreateApiKey, mockRevokeApiKey } = vi.hoisted(() => ({
  mockGetApiKeys: vi.fn(),
  mockCreateApiKey: vi.fn(),
  mockRevokeApiKey: vi.fn(),
}));

vi.mock("../../../data/apiClient", async () => {
  const actual = await vi.importActual<typeof import("../../../data/apiClient")>("../../../data/apiClient");
  return {
    ...actual,
    ApiClient: class {
      getApiKeys = mockGetApiKeys;
      createApiKey = mockCreateApiKey;
      revokeApiKey = mockRevokeApiKey;
    },
  };
});

function key(overrides: Partial<ApiKeyRecord> = {}): ApiKeyRecord {
  return {
    id: 1,
    name: "stats-bot",
    role: "viewer",
    prefix: "ocap_ab12",
    tools: [],
    createdAt: "2026-01-02T03:04:05Z",
    createdBy: "login:76561198000000001",
    status: "active",
    ...overrides,
  };
}

function listFixture(overrides: Partial<ApiKeyList> = {}): ApiKeyList {
  return {
    keys: [key()],
    configKeys: { admin: 0, viewer: 0 },
    tools: [
      { name: "search_recordings", title: "Search recordings", access: "viewer" },
      { name: "delete_recordings", title: "Delete recordings", access: "admin" },
    ],
    ...overrides,
  };
}

function renderPanel(): {
  screen: ReturnType<typeof render>;
  notify: ReturnType<typeof vi.fn>;
} {
  const notify = vi.fn();
  const describeError = (err: unknown): string => (err instanceof Error ? err.message : "failed");
  const screen = render(() => (
    <I18nProvider locale="en">
      <ApiKeysPanel notify={notify} describeError={describeError} />
    </I18nProvider>
  ));
  return { screen, notify };
}

function nameInput(screen: ReturnType<typeof render>): HTMLInputElement {
  return screen.getByPlaceholderText(/What the key is for/) as HTMLInputElement;
}

function allowUnrestricted(screen: ReturnType<typeof render>): void {
  fireEvent.click(screen.getByLabelText(/Unrestricted access/));
}

describe("ApiKeysPanel helpers", () => {
  it("expiresAt is empty for never and an RFC 3339 time otherwise", () => {
    expect(expiresAt(0, 0)).toBe("");
    expect(expiresAt(30, Date.UTC(2026, 0, 1))).toBe("2026-01-31T00:00:00.000Z");
  });

  it("toolAllowed keeps admin tools for admin keys only", () => {
    const adminTool = { name: "delete_recordings", title: "", access: "admin" };
    const viewerTool = { name: "search_recordings", title: "", access: "viewer" };
    expect(toolAllowed("admin", adminTool)).toBe(true);
    expect(toolAllowed("viewer", adminTool)).toBe(false);
    expect(toolAllowed("viewer", viewerTool)).toBe(true);
  });

  it("formatWhen renders a date", () => {
    expect(formatWhen("2026-01-02T03:04:05Z")).toMatch(/2026/);
  });
});

describe("ApiKeysPanel", () => {
  beforeEach(() => {
    mockGetApiKeys.mockReset();
    mockCreateApiKey.mockReset();
    mockRevokeApiKey.mockReset();
    forgetNewKey();
  });
  afterEach(() => cleanup());

  it("reports a load failure", async () => {
    mockGetApiKeys.mockRejectedValue(new Error("boom"));
    const { screen, notify } = renderPanel();
    await waitFor(() => expect(notify).toHaveBeenCalledWith("error", "boom"));
    expect(screen.queryByText("No API keys yet.")).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("boom");
    mockGetApiKeys.mockResolvedValue(listFixture({ keys: [] }));
    fireEvent.click(screen.getByText("Retry"));
    await screen.findByText("No API keys yet.");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText(/Limit to tools/)).toBeTruthy();
  });

  it("requires an explicit scope while tools load and after the catalog fails", async () => {
    let reject: (error: Error) => void = () => undefined;
    mockGetApiKeys.mockReturnValue(new Promise((_, fail) => (reject = fail)));
    mockCreateApiKey.mockResolvedValue({ key: key(), secret: "ocap_explicit_secret" });
    const { screen, notify } = renderPanel();
    const create = screen.getByText("CREATE KEY").closest("button")!;
    fireEvent.input(nameInput(screen), { target: { value: "viewer-bot" } });
    expect(create.disabled).toBe(true);
    fireEvent.keyDown(nameInput(screen), { key: "Enter" });
    expect(mockCreateApiKey).not.toHaveBeenCalled();

    reject(new Error("catalog unavailable"));
    await waitFor(() => expect(notify).toHaveBeenCalledWith("error", "catalog unavailable"));
    expect(create.disabled).toBe(true);
    expect(screen.queryByText(/Limit to tools/)).toBeNull();
    allowUnrestricted(screen);
    fireEvent.click(create);
    await screen.findByText("ocap_explicit_secret");
    expect(mockCreateApiKey).toHaveBeenCalledWith({ name: "viewer-bot", role: "viewer", tools: [], expiresAt: "" });
  });

  it("lists active keys and shows inactive ones on request", async () => {
    mockGetApiKeys.mockResolvedValue(listFixture({
      configKeys: { admin: 1, viewer: 2 },
      keys: [
        key({ tools: ["search_recordings"], lastUsedAt: "2026-02-01T00:00:00Z", expiresAt: "2027-01-01T00:00:00Z" }),
        key({ id: 2, name: "old-bot", status: "expired" }),
        key({ id: 3, name: "gone-bot", status: "revoked", revokedAt: "2026-03-01T00:00:00Z" }),
      ],
    }));
    const { screen } = renderPanel();
    await screen.findByText("stats-bot");
    expect(screen.getByText(/1 admin and 2 viewer keys/)).toBeTruthy();
    expect(screen.getByText("search_recordings")).toBeTruthy();
    expect(screen.getByText(/last used/)).toBeTruthy();
    expect(screen.getByText(/expires/)).toBeTruthy();
    expect(screen.queryByText("old-bot")).toBeNull();

    fireEvent.change(screen.getByLabelText("Show revoked and expired"), { target: { checked: true } });
    await screen.findByText("old-bot");
    expect(screen.getByText("gone-bot")).toBeTruthy();
    expect(screen.getByText("EXPIRED")).toBeTruthy();
    expect(screen.getByText("REVOKED")).toBeTruthy();
    expect(screen.getAllByText(/never used/).length).toBe(2);
    expect(screen.getAllByText("All tools").length).toBe(2);
    expect(screen.getAllByTitle("Revoke key").length).toBe(1);
  });

  it("creates a key limited to tools and shows its secret once", async () => {
    mockGetApiKeys.mockResolvedValue(listFixture({ keys: [] }));
    mockCreateApiKey.mockResolvedValue({ key: key({ name: "ops-bot" }), secret: "ocap_synthetic_secret" });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const { screen, notify } = renderPanel();
    await screen.findByText("No API keys yet.");

    const create = screen.getByText("CREATE KEY").closest("button")!;
    expect(create.disabled).toBe(true);
    fireEvent.keyDown(nameInput(screen), { key: "Enter" });
    fireEvent.keyDown(nameInput(screen), { key: "a" });
    expect(mockCreateApiKey).not.toHaveBeenCalled();

    fireEvent.input(nameInput(screen), { target: { value: "  ops-bot " } });
    const [roleSelect, expirySelect] = screen.getAllByRole("combobox") as HTMLSelectElement[];
    fireEvent.change(roleSelect, { target: { value: "admin" } });
    fireEvent.change(expirySelect, { target: { value: "30" } });
    fireEvent.click(screen.getByText("Limit to tools"));
    fireEvent.click(screen.getByLabelText("delete_recordings"));
    fireEvent.click(screen.getByLabelText("search_recordings"));
    fireEvent.click(screen.getByLabelText("search_recordings"));
    fireEvent.click(screen.getByLabelText("search_recordings"));
    expect(screen.getByText("Limit to tools (2)")).toBeTruthy();

    // A viewer key cannot keep an admin tool.
    fireEvent.change(roleSelect, { target: { value: "viewer" } });
    expect(screen.queryByLabelText("delete_recordings")).toBeNull();
    expect(screen.getByText("Limit to tools (1)")).toBeTruthy();

    fireEvent.click(create);
    await screen.findByText("ocap_synthetic_secret");
    const sent = mockCreateApiKey.mock.calls[0][0];
    expect(sent).toMatchObject({ name: "ops-bot", role: "viewer", tools: ["search_recordings"] });
    expect(sent.expiresAt).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(notify).toHaveBeenCalledWith("success", "Created key ops-bot.");
    expect(mockGetApiKeys).toHaveBeenCalledTimes(2);
    expect(nameInput(screen).value).toBe("");

    fireEvent.click(screen.getByText(/COPY/));
    expect(writeText).toHaveBeenCalledWith("ocap_synthetic_secret");
    await waitFor(() => expect(notify).toHaveBeenCalledWith("success", "Copied to clipboard."));

    // Another key would replace the secret before it is dismissed.
    fireEvent.input(nameInput(screen), { target: { value: "second-bot" } });
    fireEvent.keyDown(nameInput(screen), { key: "Enter" });
    expect(screen.getByText("CREATE KEY").closest("button")!.disabled).toBe(true);
    expect(mockCreateApiKey).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByText("Limit to tools"));
    expect(screen.queryByLabelText("search_recordings")).toBeNull();
    fireEvent.click(screen.getByText("DONE"));
    expect(screen.queryByText("ocap_synthetic_secret")).toBeNull();
  });

  it("asks before a role change turns a scoped key into an unrestricted one", async () => {
    mockGetApiKeys.mockResolvedValue(listFixture());
    mockCreateApiKey.mockResolvedValue({ key: key({ name: "admin-bot" }), secret: "ocap_scoped_secret" });
    const { screen } = renderPanel();
    await screen.findByText("stats-bot");

    fireEvent.input(nameInput(screen), { target: { value: "admin-bot" } });
    const [roleSelect] = screen.getAllByRole("combobox") as HTMLSelectElement[];
    fireEvent.change(roleSelect, { target: { value: "admin" } });
    fireEvent.click(screen.getByText("Limit to tools"));
    fireEvent.click(screen.getByLabelText("delete_recordings"));

    // Viewer drops the only tool picked: the empty list would allow the
    // whole viewer role, so Create waits for an explicit choice.
    fireEvent.change(roleSelect, { target: { value: "viewer" } });
    const create = screen.getByText("CREATE KEY").closest("button")!;
    expect(create.disabled).toBe(true);
    fireEvent.keyDown(nameInput(screen), { key: "Enter" });
    expect(mockCreateApiKey).not.toHaveBeenCalled();

    // Picking a tool answers it.
    fireEvent.click(screen.getByLabelText("search_recordings"));
    expect(create.disabled).toBe(false);
    fireEvent.click(screen.getByLabelText("search_recordings"));
    expect(create.disabled).toBe(true);

    // The full-role choice is cleared explicitly on a role change.
    allowUnrestricted(screen);
    expect(create.disabled).toBe(false);
    fireEvent.change(roleSelect, { target: { value: "admin" } });
    expect(create.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText("delete_recordings"));
    expect(create.disabled).toBe(false);
    allowUnrestricted(screen);
    expect((screen.getByLabelText("delete_recordings") as HTMLInputElement).checked).toBe(false);
    allowUnrestricted(screen);
    expect(create.disabled).toBe(true);
    allowUnrestricted(screen);
    expect(create.disabled).toBe(false);
    fireEvent.click(create);
    await screen.findByText("ocap_scoped_secret");
    expect(mockCreateApiKey.mock.calls[0][0]).toEqual({ name: "admin-bot", role: "admin", tools: [], expiresAt: "" });
  });

  it.each([
    ["there is no clipboard API", undefined],
    ["the clipboard refuses", { writeText: vi.fn().mockRejectedValue(new Error("denied")) }],
  ])("offers a manual copy, without claiming success, when %s", async (_, clipboard) => {
    mockGetApiKeys.mockResolvedValue(listFixture({ keys: [], tools: [] }));
    mockCreateApiKey.mockResolvedValue({ key: key(), secret: "ocap_other_secret" });
    Object.defineProperty(navigator, "clipboard", { value: clipboard, configurable: true });
    const { screen, notify } = renderPanel();
    await screen.findByText("No API keys yet.");
    expect(screen.queryByText(/Limit to tools/)).toBeNull();

    fireEvent.input(nameInput(screen), { target: { value: "stats-bot" } });
    allowUnrestricted(screen);
    fireEvent.keyDown(nameInput(screen), { key: "Enter" });
    await screen.findByText("ocap_other_secret");
    expect(mockCreateApiKey.mock.calls[0][0]).toEqual({ name: "stats-bot", role: "viewer", tools: [], expiresAt: "" });

    fireEvent.click(screen.getByText(/COPY/));
    const field = (await screen.findByDisplayValue("ocap_other_secret")) as HTMLInputElement;
    expect(notify).toHaveBeenCalledWith("warn", "Copying failed. Select the key and copy it yourself.");
    expect(notify).not.toHaveBeenCalledWith("success", "Copied to clipboard.");
    expect(field.readOnly).toBe(true);
    await waitFor(() => expect(field.selectionEnd).toBe("ocap_other_secret".length));
    fireEvent.focus(field);

    fireEvent.click(screen.getByText("DONE"));
    expect(screen.queryByDisplayValue("ocap_other_secret")).toBeNull();
  });

  it("keeps a secret created while the panel was away", async () => {
    mockGetApiKeys.mockResolvedValue(listFixture({ keys: [] }));
    let finish: (value: unknown) => void = () => undefined;
    mockCreateApiKey.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const first = renderPanel();
    await first.screen.findByText("No API keys yet.");
    fireEvent.input(nameInput(first.screen), { target: { value: "bot" } });
    allowUnrestricted(first.screen);
    fireEvent.keyDown(nameInput(first.screen), { key: "Enter" });
    cleanup(); // another admin section

    const second = renderPanel();
    await second.screen.findByText("No API keys yet.");
    fireEvent.input(nameInput(second.screen), { target: { value: "other" } });
    allowUnrestricted(second.screen);
    fireEvent.keyDown(nameInput(second.screen), { key: "Enter" });
    expect(mockCreateApiKey).toHaveBeenCalledTimes(1);

    mockGetApiKeys.mockResolvedValue(listFixture({ keys: [key({ name: "bot" })] }));
    finish({ key: key({ name: "bot" }), secret: "ocap_pending_secret" });
    await second.screen.findByText("ocap_pending_secret");
    await second.screen.findByText("bot"); // the list includes the new key
    expect(first.notify).toHaveBeenCalledWith("success", "Created key bot.");
    cleanup();

    const third = renderPanel();
    await third.screen.findByText("ocap_pending_secret");
    fireEvent.click(third.screen.getByText("DONE"));
    expect(third.screen.queryByText("ocap_pending_secret")).toBeNull();
  });

  it.each([true, false])("drops a secret when the session ends (still pending: %s)", async (pending) => {
    mockGetApiKeys.mockResolvedValue(listFixture({ keys: [] }));
    let finish: (value: unknown) => void = () => undefined;
    mockCreateApiKey.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const { screen, notify } = renderPanel();
    await screen.findByText("No API keys yet.");
    fireEvent.input(nameInput(screen), { target: { value: "bot" } });
    allowUnrestricted(screen);
    fireEvent.keyDown(nameInput(screen), { key: "Enter" });

    if (pending) forgetNewKey();
    finish({ key: key({ name: "bot" }), secret: "ocap_session_secret" });
    if (pending) {
      await waitFor(() => expect(notify).toHaveBeenCalledWith("error", expect.stringContaining("revoke bot (ocap_ab12)")));
      expect(nameInput(screen).value).toBe("bot");
    } else {
      await waitFor(() => expect(notify).toHaveBeenCalledWith("success", "Created key bot."));
      forgetNewKey();
    }
    expect(screen.queryByText("ocap_session_secret")).toBeNull();
  });

  it("drops a shown key when the session is refused on returning to the panel", async () => {
    setAuthToken("synthetic-session-a");
    mockGetApiKeys.mockResolvedValue(listFixture({ keys: [] }));
    mockCreateApiKey.mockResolvedValue({ key: key({ name: "bot" }), secret: "ocap_refused_secret" });
    const first = renderPanel();
    await first.screen.findByText("No API keys yet.");
    fireEvent.input(nameInput(first.screen), { target: { value: "bot" } });
    allowUnrestricted(first.screen);
    fireEvent.keyDown(nameInput(first.screen), { key: "Enter" });
    await first.screen.findByText("ocap_refused_secret");
    cleanup(); // the admin leaves, and the session expires meanwhile

    mockGetApiKeys.mockRejectedValue(new ApiError("Unauthorized", 401, "Unauthorized"));
    const second = renderPanel();
    await waitFor(() => expect(second.notify).toHaveBeenCalledWith("error", "Unauthorized"));
    expect(second.screen.queryByText("ocap_refused_secret")).toBeNull();
    setAuthToken(null);
  });

  it("keeps nothing from a creation whose session is refused while it runs", async () => {
    setAuthToken("synthetic-session-b");
    mockGetApiKeys.mockResolvedValue(listFixture());
    let finish: (value: unknown) => void = () => undefined;
    mockCreateApiKey.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    mockRevokeApiKey.mockRejectedValue(new ApiError("Unauthorized", 401, "Unauthorized"));
    const { screen, notify } = renderPanel();
    await screen.findByText("stats-bot");
    fireEvent.input(nameInput(screen), { target: { value: "bot" } });
    allowUnrestricted(screen);
    fireEvent.keyDown(nameInput(screen), { key: "Enter" });

    fireEvent.click(screen.getByTitle("Revoke key"));
    fireEvent.click(screen.getByText("REVOKE"));
    await waitFor(() => expect(notify).toHaveBeenCalledWith("error", "Unauthorized"));
    finish({ key: key({ name: "bot" }), secret: "ocap_pending_refused" });
    await waitFor(() => expect(notify).toHaveBeenCalledWith("error", expect.stringContaining("revoke bot (ocap_ab12)")));
    expect(notify).not.toHaveBeenCalledWith("success", expect.anything());
    expect(screen.queryByText("ocap_pending_refused")).toBeNull();
    setAuthToken(null);
  });

  it("ignores a second create while one is running and reports a failure", async () => {
    mockGetApiKeys.mockResolvedValue(listFixture({ keys: [] }));
    let fail: (err: Error) => void = () => undefined;
    mockCreateApiKey.mockReturnValue(new Promise((_, reject) => (fail = reject)));
    const { screen, notify } = renderPanel();
    await screen.findByText("No API keys yet.");

    fireEvent.input(nameInput(screen), { target: { value: "bot" } });
    allowUnrestricted(screen);
    fireEvent.keyDown(nameInput(screen), { key: "Enter" });
    fireEvent.keyDown(nameInput(screen), { key: "Enter" });
    expect(mockCreateApiKey).toHaveBeenCalledTimes(1);
    fail(new Error("409 Conflict"));
    await waitFor(() => expect(notify).toHaveBeenCalledWith("error", "409 Conflict"));
    expect(nameInput(screen).value).toBe("bot");
  });

  it("revokes a key after confirmation", async () => {
    mockGetApiKeys.mockResolvedValue(listFixture());
    mockRevokeApiKey.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("404 Not Found"));
    const { screen, notify } = renderPanel();
    await screen.findByText("stats-bot");

    fireEvent.click(screen.getByTitle("Revoke key"));
    fireEvent.click(screen.getByText("Cancel"));
    expect(screen.queryByText("Revoke this key?")).toBeNull();

    fireEvent.click(screen.getByTitle("Revoke key"));
    fireEvent.click(screen.getByText("REVOKE"));
    await waitFor(() => expect(notify).toHaveBeenCalledWith("success", "Revoked key stats-bot."));
    expect(mockRevokeApiKey).toHaveBeenCalledWith(1);

    fireEvent.click(await screen.findByTitle("Revoke key"));
    fireEvent.click(screen.getByText("REVOKE"));
    await waitFor(() => expect(notify).toHaveBeenCalledWith("error", "404 Not Found"));
  });
});
