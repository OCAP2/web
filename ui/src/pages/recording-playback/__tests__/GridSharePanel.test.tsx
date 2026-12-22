import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSignal } from "solid-js";
import { GridSharePanel, formatGridTime, parseGridTime } from "../components/GridSharePanel";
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

describe("grid timeframe", () => {
  it("round-trips an elapsed time over a day and a fractional frame", () => {
    expect(formatGridTime(360001, 250)).toBe("25:00:00.250");
    expect(parseGridTime("25:00:00.250", 250)).toBe(360001);
    expect(formatGridTime(10, 1000)).toBe("0:00:10");
    expect(parseGridTime("0:00:10", 1000)).toBe(10);
  });

  it.each(["", "-1:00:00", "0:60:00", "0:00:60", "0:00", "0:00:00.1234", "99999999999999999999999:00:00"])("rejects invalid time %s", (time) => {
    expect(parseGridTime(time, 1000)).toBeUndefined();
  });
});

describe("GridSharePanel", () => {
  it("shares the selected grid and edited time range via a prefixed link", async () => {
    window.history.replaceState(null, "", "/ocap/recording/42/sample?renderer=dom&u=1");
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    const { open, select, renderer } = setup();
    open();
    expect(select).toHaveBeenCalledWith(cell);
    expect(screen.getByText(/012 034/)).toBeTruthy();
    const start = screen.getByLabelText("Start (elapsed)") as HTMLInputElement;
    const end = screen.getByLabelText("End (elapsed)") as HTMLInputElement;
    expect(start.value).toBe("0:02:00");
    expect(end.value).toBe("0:03:00");
    fireEvent.input(end, { target: { value: "0:01:00" } });
    const button = screen.getByRole("button", { name: "Share grid" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.input(start, { target: { value: "invalid" } });
    expect(button.disabled).toBe(true);
    fireEvent.input(start, { target: { value: "0:02:00" } });
    fireEvent.input(end, { target: { value: "0:06:01" } });
    expect(button.disabled).toBe(true);
    fireEvent.input(end, { target: { value: "0:03:35" } });
    fireEvent.click(button);
    await vi.waitFor(() => expect(screen.getByText("Link copied!")).toBeTruthy());
    const url = new URL(writeText.mock.calls[0][0]);
    expect(url.pathname).toBe("/ocap/recording/42/sample");
    expect(url.searchParams.get("renderer")).toBe("dom");
    expect(readDeepLink(url.search)).toEqual({ frame: 120, grid: { cell, inFrame: 120, outFrame: 215 } });
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("button", { name: "Share grid" })).toBeNull();
    expect(select).toHaveBeenLastCalledWith(null);
    cleanup();
    expect(renderer.listenerCount("gridcontext")).toBe(0);
  });

  it("keeps a manually copyable URL when clipboard access fails", async () => {
    Object.assign(navigator, { clipboard: { writeText: vi.fn().mockRejectedValue(new Error("unavailable")) } });
    const { open } = setup();
    open();
    fireEvent.click(screen.getByRole("button", { name: "Share grid" }));
    expect((screen.getByLabelText("Copy link") as HTMLInputElement).value).toContain("grid=");
    await Promise.resolve();
    expect(screen.queryByText("Link copied!")).toBeNull();
  });

  it("ignores right-click before loading, and restores the linked grid after closing the menu", () => {
    const { open } = setup(false);
    open();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("button", { name: "Share grid" })).toBeNull();
    cleanup();
    const shared = { cell: { x: 1000, y: 2000, size: 1000 }, inFrame: 1, outFrame: 20 };
    const { open: reopen, select } = setup(true, shared);
    reopen();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(select).toHaveBeenLastCalledWith(shared.cell);
    fireEvent.click(screen.getByRole("button", { name: /01 02/ }));
    expect(select).toHaveBeenLastCalledWith(shared.cell, true);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByText(/01 02/)).toBeNull();
  });
});
