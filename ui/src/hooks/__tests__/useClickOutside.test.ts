import { createRoot } from "solid-js";
import { expect, it, vi } from "vitest";
import { useClickOutside } from "../useClickOutside";

it("ignores pointer events before mount and stops listening on disposal", () => {
  let element: HTMLDivElement | undefined;
  const close = vi.fn();
  const dispose = createRoot((cleanup) => {
    useClickOutside(() => element, close);
    return cleanup;
  });
  document.dispatchEvent(new MouseEvent("pointerdown"));
  expect(close).not.toHaveBeenCalled();
  element = document.createElement("div");
  document.dispatchEvent(new MouseEvent("pointerdown"));
  expect(close).toHaveBeenCalledExactlyOnceWith(false);
  dispose();
  document.dispatchEvent(new MouseEvent("pointerdown"));
  expect(close).toHaveBeenCalledOnce();
});
