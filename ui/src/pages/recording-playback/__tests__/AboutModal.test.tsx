import { createSignal } from "solid-js";
import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent } from "@solidjs/testing-library";
import { AboutModal } from "../components/AboutModal";
import { I18nProvider } from "../../../hooks/useLocale";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderAboutModal(
  overrides: {
    open?: boolean;
    extensionVersion?: string;
    addonVersion?: string;
    recordingServerVersion?: string;
    recordingServerCommit?: string;
  } = {},
) {
  const [open, setOpen] = createSignal(overrides.open ?? true);
  const onClose = vi.fn();

  const extensionVersion = overrides.extensionVersion
    ? () => overrides.extensionVersion
    : undefined;
  const addonVersion = overrides.addonVersion
    ? () => overrides.addonVersion
    : undefined;
  const recordingServerVersion = overrides.recordingServerVersion !== undefined
    ? () => overrides.recordingServerVersion
    : undefined;
  const recordingServerCommit = overrides.recordingServerCommit !== undefined
    ? () => overrides.recordingServerCommit
    : undefined;

  const result = render(() => (
    <I18nProvider locale="en">
      <AboutModal
        open={open}
        onClose={onClose}
        extensionVersion={extensionVersion}
        addonVersion={addonVersion}
        recordingServerVersion={recordingServerVersion}
        recordingServerCommit={recordingServerCommit}
      />
    </I18nProvider>
  ));

  return { onClose, open, setOpen, ...result };
}

describe("AboutModal", () => {
  it("hidden when open is false", () => {
    renderAboutModal({ open: false });

    expect(screen.queryByTestId("about-modal")).toBeNull();
  });

  it("shows modal when open is true", () => {
    renderAboutModal({ open: true });

    expect(screen.getByTestId("about-modal")).toBeTruthy();
  });

  it("shows app name 'Operation Capture And Playback'", () => {
    renderAboutModal();

    expect(screen.getByText("Operation Capture And Playback")).toBeTruthy();
  });

  it("close button calls onClose", () => {
    const { onClose } = renderAboutModal();

    const closeBtn = screen.getByRole("button", { name: "Close" });
    fireEvent.click(closeBtn);

    expect(onClose).toHaveBeenCalledOnce();
  });

  it("shows keyboard shortcuts (Space, E)", () => {
    renderAboutModal();

    // The modal renders <kbd>Space</kbd> and <kbd>E</kbd>
    const kbds = screen.getByTestId("about-modal").querySelectorAll("kbd");
    const kbdTexts = Array.from(kbds).map((el) => el.textContent);

    expect(kbdTexts).toContain("Space");
    expect(kbdTexts).toContain("E");
  });

  it("shows extension version when provided", () => {
    renderAboutModal({ extensionVersion: "1.2.3" });

    expect(screen.getByText("1.2.3")).toBeTruthy();
  });

  it("shows language selector", () => {
    renderAboutModal();

    expect(screen.getByTestId("language-select")).toBeTruthy();
  });

  it("server version shows 'unknown' when API fails", () => {
    renderAboutModal();

    // Since no server is running, the API call fails and serverVersion falls back to "unknown"
    expect(screen.getByText("unknown")).toBeTruthy();
  });

  it("shows BuildVersion from API when available", async () => {
    const { ApiClient } = await import("../../../data/apiClient");
    vi.spyOn(ApiClient.prototype, "getVersion").mockResolvedValue({
      BuildVersion: "2.5.0",
      BuildCommit: "abc1234",
      BuildDate: "2025-01-01",
    });

    renderAboutModal();

    await vi.waitFor(() => {
      expect(screen.getByText("2.5.0")).toBeTruthy();
    });
  });

  it("falls back to BuildCommit when BuildVersion is empty", async () => {
    const { ApiClient } = await import("../../../data/apiClient");
    vi.spyOn(ApiClient.prototype, "getVersion").mockResolvedValue({
      BuildVersion: "",
      BuildCommit: "abc1234",
      BuildDate: "2025-01-01",
    });

    renderAboutModal();

    await vi.waitFor(() => {
      expect(screen.getByText("abc1234")).toBeTruthy();
    });
  });

  it("shows addon version when provided", () => {
    renderAboutModal({ addonVersion: "3.0.1" });

    expect(screen.getByText("3.0.1")).toBeTruthy();
  });

  it("hides addon version row when not provided", () => {
    renderAboutModal();

    // The addon version label should NOT appear
    expect(screen.queryByText(/Addon version/)).toBeNull();
    expect(screen.queryByText(/Last processed by server/)).toBeNull();
  });

  it("shows recorded server version and short commit hash when provided", () => {
    renderAboutModal({
      recordingServerVersion: "v2.2.0",
      recordingServerCommit: "abcdef1234567890",
    });

    expect(screen.getByText("v2.2.0 (abcdef12)")).toBeTruthy();
  });

  it("shows only commit hash or version when one is missing or unknown", () => {
    renderAboutModal({
      recordingServerVersion: "",
      recordingServerCommit: "1234567890abcdef",
    });
    expect(screen.getByText("12345678")).toBeTruthy();
    cleanup();

    renderAboutModal({
      recordingServerVersion: "v2.2.0-abcdef12",
      recordingServerCommit: "abcdef123456",
    });
    expect(screen.getByText("v2.2.0-abcdef12")).toBeTruthy();
    cleanup();

    renderAboutModal({
      recordingServerVersion: "v2.2.0",
      recordingServerCommit: "unknown",
    });
    expect(screen.getByText("v2.2.0")).toBeTruthy();
  });

  it("shows unknown when both BuildVersion and BuildCommit are empty, closes on overlay click only, and switches locale", async () => {
    const { ApiClient } = await import("../../../data/apiClient");
    vi.spyOn(ApiClient.prototype, "getVersion").mockResolvedValue({
      BuildVersion: "",
      BuildCommit: "",
      BuildDate: "",
    });
    const { onClose } = renderAboutModal();

    await vi.waitFor(() => {
      expect(screen.getByText("unknown")).toBeTruthy();
    });

    const select = screen.getByTestId("language-select") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "de" } });

    const overlay = screen.getByTestId("about-modal");
    fireEvent.click(overlay.firstElementChild!);
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(overlay);
    expect(onClose).toHaveBeenCalledOnce();
  });
});
