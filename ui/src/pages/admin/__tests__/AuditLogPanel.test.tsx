import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, cleanup, fireEvent, waitFor } from "@solidjs/testing-library";
import { I18nProvider } from "../../../hooks/useLocale";
import { AuditLogPanel, AUDIT_PAGE_SIZE } from "../AuditLogPanel";
import type { AuditEntry } from "../../../data/apiClient";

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

  it("filters, pages and refreshes", async () => {
    mockGetAuditLog.mockResolvedValue({ total: AUDIT_PAGE_SIZE + 20, entries: [entry()] });
    const { screen } = renderPanel();
    await screen.findByText("key:stats-bot");
    expect(lastQuery()).toEqual({ subject: "", action: "", failed: false, limit: AUDIT_PAGE_SIZE, offset: 0 });

    fireEvent.click(screen.getByText("Older"));
    await waitFor(() => expect(lastQuery()).toMatchObject({ offset: AUDIT_PAGE_SIZE }));
    expect(await screen.findByText(`51–70 of 70`)).toBeTruthy();
    expect((screen.getByText("Older") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByText("Newer"));
    await waitFor(() => expect(lastQuery()).toMatchObject({ offset: 0 }));

    fireEvent.click(screen.getByText("Older"));
    await waitFor(() => expect(lastQuery()).toMatchObject({ offset: AUDIT_PAGE_SIZE }));
    fireEvent.input(screen.getByPlaceholderText(/Who/), { target: { value: " key:bot " } });
    await waitFor(() => expect(lastQuery()).toMatchObject({ subject: "key:bot", offset: 0 }));
    fireEvent.input(screen.getByPlaceholderText(/Action/), { target: { value: "edit" } });
    await waitFor(() => expect(lastQuery()).toMatchObject({ action: "edit" }));
    fireEvent.change(screen.getByLabelText("Failed only"), { target: { checked: true } });
    await waitFor(() => expect(lastQuery()).toMatchObject({ failed: true }));

    const calls = mockGetAuditLog.mock.calls.length;
    fireEvent.click(screen.getByTitle("Refresh"));
    await waitFor(() => expect(mockGetAuditLog.mock.calls.length).toBe(calls + 1));
  });
});
