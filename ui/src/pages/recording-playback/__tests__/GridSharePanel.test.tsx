import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSignal } from "solid-js";
import { GridSharePanel } from "../components/GridSharePanel";
import { readDeepLink, type GridShare } from "../deepLink";
import { createTestEngine, makeManifest, TestProviders } from "./testHelpers";

const cell = { x: 1200, y: 3400, size: 100 };
const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");

function setup(ready = true, initial: GridShare | null = null) {
  const { engine, renderer } = createTestEngine();
  engine.loadRecording(makeManifest([], [], 360));
  engine.seekTo(120);
  const on = vi.spyOn(renderer, "on");
  const select = vi.spyOn(renderer, "setSelectedGrid");
  const [shared, setShared] = createSignal(initial);
  render(() => (
    <TestProviders engine={engine} renderer={renderer}>
      <GridSharePanel ready={() => ready} shared={shared} onClear={() => setShared(null)} />
    </TestProviders>
  ));
  const open = () => on.mock.calls.find(([event]) => event === "gridcontext")![1](cell, 500, 300);
  return { engine, renderer, select, open };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  if (clipboardDescriptor) Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
  else Reflect.deleteProperty(navigator, "clipboard");
  window.history.replaceState(null, "", "/");
});

describe("GridSharePanel", () => {
  it("shares the selected grid at the latest playhead via a prefixed link", async () => {
    window.history.replaceState(null, "", "/ocap/recording/42/sample?renderer=dom&u=1");
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    const { open, select, renderer, engine } = setup();
    open();
    expect(select).toHaveBeenCalledWith(cell);
    expect(screen.getByText("Coordinate grid")).toBeTruthy();
    expect(screen.getByText("012 034")).toBeTruthy();
    expect(screen.getByText("100 m × 100 m")).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
    engine.seekTo(215);
    const button = screen.getByRole("button", { name: "Share grid" }) as HTMLButtonElement;
    fireEvent.click(button);
    await vi.waitFor(() => expect(screen.getByText("Link copied!")).toBeTruthy());
    const url = new URL(writeText.mock.calls[0][0]);
    expect(url.pathname).toBe("/ocap/recording/42/sample");
    expect(url.searchParams.get("renderer")).toBe("dom");
    expect(readDeepLink(url.search)).toEqual({ frame: 215, grid: { cell } });
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("button", { name: "Share grid" })).toBeNull();
    expect(select).toHaveBeenLastCalledWith(null);
    cleanup();
    expect(renderer.listenerCount("gridcontext")).toBe(0);
  });

  it("keeps a manually copyable URL when clipboard access fails and selects the link on focus", async () => {
    Object.assign(navigator, { clipboard: { writeText: vi.fn().mockRejectedValue(new Error("unavailable")) } });
    const { open } = setup();
    open();
    fireEvent.click(screen.getByRole("button", { name: "Share grid" }));
    const input = screen.getByLabelText("Copy link") as HTMLInputElement;
    expect(input.value).toContain("grid=");
    const selectSpy = vi.spyOn(input, "select");
    fireEvent.focus(input);
    expect(selectSpy).toHaveBeenCalledOnce();
    await Promise.resolve();
    expect(screen.queryByText("Link copied!")).toBeNull();
  });

  it("ignores right-click before loading, and restores the linked grid after closing the menu", () => {
    const { open } = setup(false);
    open();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("button", { name: "Share grid" })).toBeNull();
    cleanup();
    const shared = { cell: { x: 1000, y: 2000, size: 1000 } };
    const { open: reopen, select } = setup(true, shared);
    reopen();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(select).toHaveBeenLastCalledWith(shared.cell);
    fireEvent.click(screen.getByRole("button", { name: /01 02/ }));
    expect(select).toHaveBeenLastCalledWith(shared.cell, true);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByText(/01 02/)).toBeNull();
  });

  it("restores a shared 3D camera on recenter and falls back to fitting the cell without restoreGridCamera", () => {
    const camera = { x: 1500, y: 2500, zoom: 14, bearing: 30, pitch: 55, style: 2 };
    const shared: GridShare = {
      cell: { x: 1000, y: 2000, size: 1000 },
      camera,
      range: { inFrame: 10, outFrame: 60 },
    };
    const restoreGridCamera = vi.fn();
    const { renderer, select } = setup(true, shared);
    Object.assign(renderer, { restoreGridCamera });
    fireEvent.click(screen.getByRole("button", { name: /01 02/ }));
    expect(select).toHaveBeenLastCalledWith(shared.cell, false);
    expect(restoreGridCamera).toHaveBeenCalledWith(camera);

    cleanup();
    const { select: fallbackSelect } = setup(true, shared);
    fireEvent.click(screen.getByRole("button", { name: /01 02/ }));
    expect(fallbackSelect).toHaveBeenLastCalledWith(shared.cell, true);
  });

  it("ignores a stale share click when nothing is selected", () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    const { open } = setup();
    open();
    const shareButton = screen.getByRole("button", { name: "Share grid" });
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(shareButton);
    expect(writeText).not.toHaveBeenCalled();
  });
});
