import { createRoot } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import { useMediaQuery } from "../useMediaQuery";

const original = window.matchMedia;

afterEach(() => {
  Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: original });
});

it("treats a missing matchMedia implementation as unmatched", () => {
  Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: undefined });
  const dispose = createRoot((cleanup) => {
    expect(useMediaQuery("(max-width: 768px)")()).toBe(false);
    return cleanup;
  });
  dispose();
});

it("reads the current match and follows change events", () => {
  const listeners = new Set<(event: MediaQueryListEvent) => void>();
  const media = {
    matches: true,
    addEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => {
      listeners.add(listener);
    },
    removeEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => {
      listeners.delete(listener);
    },
  };
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: vi.fn(() => media),
  });

  let matches!: () => boolean;
  const dispose = createRoot((cleanup) => {
    matches = useMediaQuery("(max-width: 768px)");
    return cleanup;
  });
  expect(matches()).toBe(true);

  media.matches = false;
  for (const listener of listeners) listener({} as MediaQueryListEvent);
  expect(matches()).toBe(false);

  dispose();
  media.matches = true;
  for (const listener of listeners) listener({} as MediaQueryListEvent);
  expect(matches()).toBe(false);
});

it("falls back to addListener when addEventListener is missing", () => {
  const listeners = new Set<(event: MediaQueryListEvent) => void>();
  const media = {
    matches: false,
    addListener: (listener: (event: MediaQueryListEvent) => void) => {
      listeners.add(listener);
    },
    removeListener: (listener: (event: MediaQueryListEvent) => void) => {
      listeners.delete(listener);
    },
  };
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: vi.fn(() => media),
  });

  let matches!: () => boolean;
  const dispose = createRoot((cleanup) => {
    matches = useMediaQuery("(max-width: 640px)");
    return cleanup;
  });
  expect(matches()).toBe(false);
  media.matches = true;
  for (const listener of listeners) listener({} as MediaQueryListEvent);
  expect(matches()).toBe(true);
  dispose();
  expect(listeners.size).toBe(0);
});
