import type { AliveState, Side } from "../../data/types";
import { SIDE_CLASS } from "../../config/sideColors";
import { basePath } from "../../data/basePath";

// --------------- Icon metadata (mirrors leafletIcons.ts) ---------------

const ICON_SIZES: Record<string, [number, number]> = {
  man: [16, 16],
  ship: [28, 28],
  parachute: [20, 20],
  heli: [32, 32],
  plane: [32, 32],
  truck: [28, 28],
  car: [24, 24],
  apc: [28, 28],
  tank: [28, 28],
  staticMortar: [20, 20],
  staticWeapon: [20, 20],
  zeus: [22, 22],
  unknown: [28, 28],
};

const ICON_PATHS: Record<string, string> = {
  man: `${basePath}images/markers/man/`,
  ship: `${basePath}images/markers/ship/`,
  parachute: `${basePath}images/markers/parachute/`,
  heli: `${basePath}images/markers/heli/`,
  plane: `${basePath}images/markers/plane/`,
  truck: `${basePath}images/markers/truck/`,
  car: `${basePath}images/markers/car/`,
  apc: `${basePath}images/markers/apc/`,
  tank: `${basePath}images/markers/tank/`,
  staticMortar: `${basePath}images/markers/static-mortar/`,
  staticWeapon: `${basePath}images/markers/static-weapon/`,
  zeus: `${basePath}images/markers/zeus/`,
  unknown: `${basePath}images/markers/unknown/`,
};

const ICON_VARIANTS = [
  "blufor", "opfor", "ind", "civ", "virtual", "logic",
  "unknown", "dead", "hit", "unconscious",
] as const;

// --------------- Variant resolution ---------------

/** Map alive state + side to the icon variant filename. */
export function resolveVariant(
  alive: AliveState,
  side: Side | null,
  isHit: boolean,
): string {
  if (isHit && alive !== 0) return "hit";
  if (alive === 0) return "dead";
  if (alive === 2) return "unconscious";
  if (!side) return "dead"; // match leafletIcons: null-side alive entities use dead variant
  return SIDE_CLASS[side] ?? "unknown";
}

// --------------- Icon cache ---------------

function cacheKey(type: string, variant: string): string {
  return `${type}:${variant}`;
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Failed to load: ${url}`));
    img.src = url;
  });
}

export type CanvasIconSource = HTMLCanvasElement | HTMLImageElement;

function rasterizeIcon(
  img: HTMLImageElement,
  size: [number, number],
): CanvasIconSource {
  if (typeof document === "undefined") return img;
  const canvas = document.createElement("canvas");
  const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 2;
  const scale = Math.min(3, Math.max(2, Math.ceil(dpr)));
  canvas.width = Math.max(1, Math.ceil(size[0] * scale));
  canvas.height = Math.max(1, Math.ceil(size[1] * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) return img;
  try {
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas;
  } catch {
    return img;
  }
}

/**
 * Pre-loads SVG entity icons and pre-rasterizes them onto offscreen canvases
 * for fast GPU-accelerated canvas drawImage() blits.
 * Icons are loaded once and cached for the lifetime of the renderer.
 */
export class CanvasIconCache {
  private cache = new Map<string, CanvasIconSource>();
  private _version = 0;

  /** Monotonic version bumped whenever an icon finishes loading into the cache. */
  get version(): number {
    return this._version;
  }

  /** Fire-and-forget preload of all type × variant combos. */
  async preloadAll(): Promise<void> {
    const promises: Promise<void>[] = [];
    for (const [type, path] of Object.entries(ICON_PATHS)) {
      const size = ICON_SIZES[type] ?? ICON_SIZES.unknown;
      for (const variant of ICON_VARIANTS) {
        const url = `${path}${variant}.svg`;
        const key = cacheKey(type, variant);
        promises.push(
          loadImage(url).then(
            (img) => {
              this.cache.set(key, rasterizeIcon(img, size));
              this._version++;
            },
            () => { /* Some type/variant combos may not exist — skip silently */ },
          ),
        );
      }
    }
    await Promise.all(promises);
  }

  /** Get cached icon bitmap (or fallback image), or null if not yet loaded. */
  get(type: string, variant: string): CanvasIconSource | null {
    return this.cache.get(cacheKey(type, variant)) ?? null;
  }

  /** Get icon draw size in CSS pixels for a given entity type. */
  getSize(iconType: string): [number, number] {
    return ICON_SIZES[iconType] ?? ICON_SIZES.unknown;
  }

  /** Resolve an iconType to its canonical key (falling back to "unknown"). */
  resolveType(iconType: string): string {
    return ICON_SIZES[iconType] ? iconType : "unknown";
  }

  private loading = new Set<string>();

  /**
   * Get a cached image by URL, or trigger an async load on first request.
   * Returns null until the image finishes loading. Failed loads are silently
   * ignored (returns null forever). Does not re-trigger loads for the same URL.
   */
  getOrLoad(url: string, size?: [number, number]): CanvasIconSource | null {
    const existing = this.cache.get(url);
    if (existing) return existing;
    if (this.loading.has(url)) return null;
    this.loading.add(url);
    loadImage(url).then(
      (img) => {
        const shouldRasterize =
          size !== undefined &&
          (url.endsWith(".svg") ||
            img.naturalWidth > size[0] * 3 ||
            img.naturalHeight > size[1] * 3);
        this.cache.set(url, shouldRasterize ? rasterizeIcon(img, size) : img);
        this._version++;
      },
      () => { /* Failed to load — skip silently */ },
    );
    return null;
  }
}
