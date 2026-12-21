import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, cleanup, fireEvent, waitFor } from "@solidjs/testing-library";
import { I18nProvider } from "../../../hooks/useLocale";
import { AuditLogPanel, AUDIT_PAGE_SIZE } from "../AuditLogPanel";
import type { AuditEntry, AuditQuery } from "../../../data/apiClient";

const { mockGetAuditLog } = vi.hoisted(() => ({ mockGetAuditLog: vi.fn() }));

vi.mock("../../../data/apiClient", async () => {
  const actual = await vi.importActual<typeof import("../../../data/apiClient")>("../../../data/apiClient");
  return {
    ...actual,
    ApiClient: class {
      getAuditLog = mockGetAuditLog;
    },
  };
});

function entry(overrides: Partial<AuditEntry> = {}): AuditEntry {
  return {
    id: 1,
    at: "2026-01-02T03:04:05Z",
    subject: "key:stats-bot",
    role: "admin",
    action: "delete_recordings",
    arguments: { filenames: ["synthetic_op"] },
    status: 200,
    ok: true,
    durationMs: 12,
    clientIp: "192.0.2.1",
    ...overrides,
  };
}

function renderPanel(): { screen: ReturnType<typeof render>; notify: ReturnType<typeof vi.fn> } {
  const notify = vi.fn();
  const screen = render(() => (
    <I18nProvider locale="en">
      <AuditLogPanel notify={notify} describeError={(err) => (err as Error).message} />
    </I18nProvider>
  ));
  return { screen, notify };
}

function lastQuery(): Record<string, unknown> {
  return mockGetAuditLog.mock.calls[mockGetAuditLog.mock.calls.length - 1][0];
}

describe("AuditLogPanel", () => {
  beforeEach(() => {
    mockGetAuditLog.mockReset();
  });
  afterEach(() => cleanup());

  it("keeps a failed read visible until a successful retry", async () => {
    mockGetAuditLog.mockRejectedValue(new Error("offline"));
    const { screen, notify } = renderPanel();
    await waitFor(() => expect(notify).toHaveBeenCalledWith("error", "offline"));
    expect(screen.queryByText("No entries match.")).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("offline");
    mockGetAuditLog.mockResolvedValue({ entries: [], total: 0 });
    fireEvent.click(screen.getByText("Retry"));
    await screen.findByText("No entries match.");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Older")).toBeNull();
  });

  it("renders entries with their arguments and results", async () => {
    mockGetAuditLog.mockResolvedValue({
      total: 3,
      entries: [
        entry(),
        entry({ id: 2, subject: "login:76561198000000001", arguments: null, clientIp: undefined, action: "POST /api/v1/admin/cleanup" }),
        entry({ id: 3, arguments: {}, ok: false, status: 409, errorCode: "conflict" }),
      ],
    });
    const { screen } = renderPanel();
    await screen.findByText("login:76561198000000001");
    expect(screen.getByText('{"filenames":["synthetic_op"]}')).toBeTruthy();
    expect(screen.getAllByText(/192\.0\.2\.1/).length).toBe(2);
    expect(screen.getByText("409 conflict")).toBeTruthy();
    expect(screen.getByText("1–3 of 3")).toBeTruthy();
    expect((screen.getByText("Newer") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByText("Older") as HTMLButtonElement).disabled).toBe(true);
  });

  /** Answers like the server: newest first, `beforeId` exclusive. */
  function serveLog(ids: number[]): void {
    mockGetAuditLog.mockImplementation(async (query: AuditQuery) => {
      const matching = ids.filter((id) => query.beforeId === undefined || id < query.beforeId);
      const shown = matching.slice(0, AUDIT_PAGE_SIZE);
      return {
        total: ids.length,
        entries: shown.map((id) => entry({ id, subject: `key:${id}` })),
        nextBeforeId: matching.length > shown.length ? shown[shown.length - 1] : undefined,
      };
    });
  }

  function descending(from: number): number[] {
    return Array.from({ length: from }, (_, i) => from - i);
  }

  const button = (screen: ReturnType<typeof render>, name: string): HTMLButtonElement =>
    screen.getByText(name) as HTMLButtonElement;

  it("pages from an entry, so a growing log repeats and skips nothing", async () => {
    const ids = descending(AUDIT_PAGE_SIZE * 2 + 20);
    serveLog(ids);
    const { screen } = renderPanel();
    await screen.findByText("1–50 of 120");
    expect(lastQuery()).toEqual({ subject: "", action: "", failed: false, limit: AUDIT_PAGE_SIZE, beforeId: undefined });
    expect(button(screen, "Newer").disabled).toBe(true);

    ids.unshift(123, 122, 121);
    fireEvent.click(button(screen, "Older"));
    expect(button(screen, "Older").disabled).toBe(true);
    await screen.findByText("51–100 of 120");
    expect(lastQuery()).toMatchObject({ beforeId: 71 });
    expect(screen.queryByText("key:71")).toBeNull();
    expect(screen.getByText("key:70")).toBeTruthy();

    fireEvent.click(button(screen, "Older"));
    await screen.findByText("101–120 of 120");
    expect(lastQuery()).toMatchObject({ beforeId: 21 });
    expect(button(screen, "Older").disabled).toBe(true);

    fireEvent.click(button(screen, "Newer"));
    await screen.findByText("51–100 of 120");
    expect(lastQuery()).toMatchObject({ beforeId: 71 });

    fireEvent.click(screen.getByTitle("Refresh"));
    await screen.findByText("1–50 of 123");
    expect(screen.getByText("key:123")).toBeTruthy();
  });

  it("returns to the newest page when a filter changes", async () => {
    serveLog(descending(AUDIT_PAGE_SIZE + 20));
    const { screen } = renderPanel();
    await screen.findByText("1–50 of 70");
    fireEvent.click(button(screen, "Older"));
    await screen.findByText("51–70 of 70");
    const calls = mockGetAuditLog.mock.calls.length;
    fireEvent.input(screen.getByPlaceholderText(/Who/), { target: { value: " key:bot " } });
    await screen.findByText("1–50 of 70");
    expect(lastQuery()).toMatchObject({ subject: "key:bot", beforeId: undefined });
    expect(mockGetAuditLog.mock.calls.length).toBe(calls + 1);
    fireEvent.input(screen.getByPlaceholderText(/Action/), { target: { value: "edit" } });
    await waitFor(() => expect(lastQuery()).toMatchObject({ action: "edit" }));
    fireEvent.change(screen.getByLabelText("Failed only"), { target: { checked: true } });
    await waitFor(() => expect(lastQuery()).toMatchObject({ failed: true }));
  });

  it("retries the page that failed and can leave an older page that has emptied", async () => {
    const ids = descending(AUDIT_PAGE_SIZE + 20);
    serveLog(ids);
    const { screen } = renderPanel();
    await screen.findByText("1–50 of 70");
    mockGetAuditLog.mockRejectedValueOnce(new Error("offline"));
    fireEvent.click(button(screen, "Older"));
    await screen.findByRole("alert");
    ids.length = AUDIT_PAGE_SIZE;
    fireEvent.click(screen.getByText("Retry"));
    await screen.findByText("No entries match.");
    expect(lastQuery()).toMatchObject({ beforeId: 21 });
    expect(screen.queryByText(/ of 70/)).toBeNull();
    fireEvent.click(button(screen, "Newer"));
    await screen.findByText("1–50 of 50");
  });
});
