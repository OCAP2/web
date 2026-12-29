import { basePath } from "../../data/basePath";

export type CesiumModule = typeof import("cesium");

let cesiumPromise: Promise<CesiumModule> | null = null;

/**
 * Resolve the self-hosted CesiumJS static asset base URL relative to the
 * application base path so subpath hosting and embedded builds resolve
 * Workers, Assets, ThirdParty, and Widgets without external network calls.
 */
export function resolveCesiumBaseUrl(): string {
  const origin = typeof window !== "undefined" ? window.location.origin : "http://localhost";
  const absBase = new URL(basePath, origin).href;
  return `${absBase.replace(/\/$/, "")}/cesium/`;
}

/**
 * Lazy-load CesiumJS on first 3D entry. Sets `window.CESIUM_BASE_URL` before
 * importing the module and clears the Ion token so Cesium makes zero external
 * requests.
 */
export function loadCesium(): Promise<CesiumModule> {
  if (!cesiumPromise) {
    const baseUrl = resolveCesiumBaseUrl();
    (globalThis as unknown as { CESIUM_BASE_URL?: string }).CESIUM_BASE_URL = baseUrl;
    cesiumPromise = import("cesium").then((mod) => {
      try {
        mod.Ion.defaultAccessToken = "";
        mod.Ion.defaultServer = "";
      } catch {
        // Ignore if read-only in test mocks.
      }
      return mod;
    });
  }
  return cesiumPromise;
}

export function resetCesiumLoaderForTests(): void {
  cesiumPromise = null;
}
