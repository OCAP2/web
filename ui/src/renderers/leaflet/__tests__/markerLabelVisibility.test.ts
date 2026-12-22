import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MarkerDef } from "../../../data/types";
import { MarkerManager } from "../../../playback/markerManager";
import { LeafletRenderer } from "../leafletRenderer";

describe("marker label zoom visibility", () => {
  let container: HTMLDivElement;
  let renderer: LeafletRenderer;

  beforeEach(() => {
    container = document.createElement("div");
    container.style.cssText = "width:400px;height:400px";
    document.body.appendChild(container);
    renderer = new LeafletRenderer();
    renderer.init(container, {
      worldName: "test", worldSize: 10000, imageSize: 10000,
      maxZoom: 6, minZoom: 0, multiplier: 1, tileBaseUrl: "",
    });
  });

  afterEach(() => {
    renderer.dispose();
    container.remove();
  });

  function zoom(level: number): void {
    renderer.setView([5000, 5000], level, false);
    expect(renderer.getZoom()).toBe(level);
  }

  function createLabels(): HTMLElement[] {
    for (const [textClass, text, layer] of [
      ["zeus-ping-label", "[Zeus ping] - Alice - 00:01", "systemMarkers"],
      ["zeus-module-label", "[Zeus module] - Bob - 00:02", "systemMarkers"],
      ["sector-label", "Sector Alpha", "briefingMarkers"],
    ] as const) {
      renderer.createBriefingMarker({
        shape: "ICON", type: "Empty", color: "FFFFFF", side: "GLOBAL",
        text, textClass, layer,
      });
    }
    const labels = Array.from(container.querySelectorAll<HTMLElement>(".marker-text-label"));
    expect(labels).toHaveLength(3);
    return labels;
  }

  it.each([
    ["text-only label", "Empty", "briefingMarkers", ".marker-text-label"],
    ["icon popup", "hd_dot", "briefingMarkers", ".leaflet-popup-content"],
    ["projectile popup", "mil_dot", "projectileMarkers", ".leaflet-popup-content"],
  ] as const)("shows a recorded name literally in a %s", (_name, type, layer, selector) => {
    zoom(5);
    const text = `<img src=x onerror="alert(1)"> & <b>HQ</b> &amp;`;
    renderer.createBriefingMarker({ shape: "ICON", type, color: "000000", side: "GLOBAL", text, layer });
    // Leaflet renders popup content again whenever it is reopened.
    for (const level of [5, 4, 5]) zoom(level);

    const label = container.querySelector(selector)!;
    expect(label.textContent).toBe(text);
    expect(label.querySelector("img, b")).toBeNull();
  });

  it.each([4, 5])("refreshes existing labels in both zoom directions after creation at zoom %s", (initialZoom) => {
    zoom(initialZoom);
    const labels = createLabels();
    for (const label of labels) expect(label.style.display).toBe(initialZoom <= 4 ? "none" : "");

    // Only the camera changes, as when playback is paused: no marker updates
    // or recreation can repair visibility for the renderer.
    for (const level of initialZoom === 4 ? [5, 4] : [4, 5]) {
      zoom(level);
      for (const label of labels) {
        expect(label.isConnected).toBe(true);
        expect(label.style.display).toBe(level <= 4 ? "none" : "");
      }
    }
  });

  it.each([true, false])("preserves projectile labels across zoom and marker-label changes (enabled: %s)", (enabled) => {
    zoom(4);
    renderer.setProjectileLabelsVisible(enabled);
    renderer.createBriefingMarker({
      shape: "ICON", type: "mil_dot", color: "FFFFFF", side: "GLOBAL",
      text: "Projectile label", layer: "projectileMarkers",
    });
    const labels = createLabels();
    const hasProjectileLabel = () => Array.from(container.querySelectorAll(".leaflet-popup-content"))
      .some((element) => element.textContent === "Projectile label");
    expect(hasProjectileLabel()).toBe(enabled);
    for (const level of [5, 4, 5]) {
      zoom(level);
      expect(hasProjectileLabel()).toBe(enabled);
    }
    renderer.setMarkerDisplayMode("noLabels");
    for (const label of labels) expect(label.style.display).toBe("none");
    expect(hasProjectileLabel()).toBe(enabled);
    renderer.setMarkerDisplayMode("all");
    for (const label of labels) expect(label.style.display).toBe("");
    expect(hasProjectileLabel()).toBe(enabled);
  });

  describe.each([
    ["briefing", "hd_dot"],
    ["projectile", "mil_triangle"],
  ])("a %s marker recorded with alpha 0", (_name, type) => {
    const caption = () => Array.from(container.querySelectorAll(".leaflet-popup-content"), (el) => el.textContent);
    const entry = (frame: number, alpha: number, text: string): MarkerDef["positions"][number] =>
      [frame, [5000, 5000, 0], 0, alpha, text, "000000", [1, 1], type, "Solid", "ICON"];

    // Placed unnamed and hidden at 0, named at 5, revealed at 10, hidden at 15.
    function play(): MarkerManager {
      zoom(5);
      const manager = new MarkerManager(renderer);
      manager.loadMarkers([{
        shape: "ICON", type, side: "GLOBAL", color: "000000", player: -1, alpha: 0, startFrame: 0, endFrame: -1,
        positions: [entry(0, 0, ""), entry(5, 0, "Rally North"), entry(10, 1, "Rally North"), entry(15, 0, "Rally North")],
      }]);
      return manager;
    }

    it("shows its name only while it is revealed", () => {
      const manager = play();
      for (const [frame, expected] of [[0, []], [5, []], [10, ["Rally North"]], [15, []], [10, ["Rally North"]], [5, []]] as const) {
        manager.updateFrame(frame);
        expect(caption()).toEqual(expected);
      }
    });

    it.each([5, 15])("stays unnamed at frame %i when labels and layers are switched off and on", (frame) => {
      const manager = play();
      manager.updateFrame(10);
      manager.updateFrame(frame);
      const layer = type === "mil_triangle" ? "projectileMarkers" : "briefingMarkers";

      zoom(4);
      zoom(5);
      expect(caption()).toEqual([]);
      renderer.setMarkerDisplayMode("none");
      renderer.setMarkerDisplayMode("all");
      expect(caption()).toEqual([]);
      renderer.setProjectileLabelsVisible(false);
      renderer.setProjectileLabelsVisible(true);
      expect(caption()).toEqual([]);
      renderer.setLayerVisible(layer, false);
      renderer.setLayerVisible(layer, true);
      expect(caption()).toEqual([]);

      manager.updateFrame(10);
      expect(caption()).toEqual(["Rally North"]);
    });

    it("stays unnamed when it is revealed while labels are off", () => {
      const manager = play();
      renderer.setMarkerDisplayMode("noLabels");
      renderer.setProjectileLabelsVisible(false);
      manager.updateFrame(5);
      manager.updateFrame(10);
      expect(caption()).toEqual([]);
      renderer.setMarkerDisplayMode("all");
      renderer.setProjectileLabelsVisible(true);
      expect(caption()).toEqual(["Rally North"]);
    });
  });

  it("fades a text-only label with its marker", () => {
    zoom(5);
    const handle = renderer.createBriefingMarker({
      shape: "ICON", type: "Empty", color: "FFFFFF", side: "GLOBAL", text: "Rally North", layer: "briefingMarkers",
    });
    const label = container.querySelector<HTMLElement>(".marker-text-label")!;
    for (const alpha of [0, 1, 0]) {
      renderer.updateBriefingMarker(handle, { position: [5000, 5000], direction: 0, alpha });
      zoom(4);
      zoom(5);
      expect(label.style.opacity).toBe(String(alpha));
    }
  });
});
