import { createSignal, onCleanup, onMount } from "solid-js";
import type { Accessor } from "solid-js";

function readMatch(query: string): boolean {
  return typeof window.matchMedia === "function" ? window.matchMedia(query).matches : false;
}

/** Tracks a CSS media query. Missing `matchMedia` (jsdom) counts as unmatched. */
export function useMediaQuery(query: string): Accessor<boolean> {
  const [matches, setMatches] = createSignal(readMatch(query));

  onMount(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia(query);
    const update = () => setMatches(media.matches);
    update();
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", update);
      onCleanup(() => media.removeEventListener("change", update));
      return;
    }
    media.addListener(update);
    onCleanup(() => media.removeListener(update));
  });

  return matches;
}
