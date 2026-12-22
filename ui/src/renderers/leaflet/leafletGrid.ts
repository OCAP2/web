/**
 * L.Layer.Grid — Coordinate grid overlay for Leaflet maps.
 * Displays grid lines at zoom-adaptive intervals with coordinate labels
 * in the Arma coordinate system.
 *
 * TypeScript port of static/leaflet/L.Layer.Grid.js
 */
import L from "leaflet";
import type { ArmaCoord } from "../../utils/coordinates";
import { getGridLevelsForScale, computeGridLines, formatCoordLabel } from "./gridUtils";

// --------------- Types ---------------

export interface GridLayerOptions extends L.LayerOptions {
  /** Grid line color. Default: semi-transparent white */
  lineColor?: string;
  /** Grid line weight in pixels. Default: 1 */
  lineWeight?: number;
}

export interface GridLayerConfig {
  /** Arma world size in meters */
  worldSize: number;
  /** Canvas mode draws its own lines and shares the same edge labels. */
  renderer?: L.Renderer;
  /** Convert Arma [x,y] to Leaflet LatLng */
  armaToLatLng: (coords: ArmaCoord) => L.LatLng;
  /** Convert Leaflet LatLng to Arma [x,y] */
  latLngToArma: (latlng: L.LatLng) => ArmaCoord;
}

// --------------- Default options ---------------

const DEFAULT_OPTIONS: Required<GridLayerOptions> = {
  lineColor: "rgba(255, 255, 255, 0.3)",
  lineWeight: 1,
  pane: "overlayPane",
  attribution: "",
};

// --------------- Grid Layer ---------------

/**
 * Creates a Leaflet LayerGroup that draws an adaptive coordinate grid
 * with labels in the Arma coordinate system.
 */
export class GridLayer extends L.LayerGroup {
  private readonly edges = document.createElement("div");
  private resizeObserver?: ResizeObserver;
  private _gridOpts: Required<GridLayerOptions>;
  private _config: GridLayerConfig;

  constructor(config: GridLayerConfig, options?: GridLayerOptions) {
    super([], options);
    this._config = config;
    this._gridOpts = { ...DEFAULT_OPTIONS, ...options };
    this.edges.className = "ocap-grid-edges";
    this.edges.setAttribute("aria-hidden", "true");
  }

  onAdd(map: L.Map): this {
    super.onAdd(map);
    map.getContainer().appendChild(this.edges);
    this.updateLabels();
    this.updateLines();
    map.on("move", this.updateLabels, this);
    map.on("moveend", this.updateLines, this);
    if (typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver(() => this.updateLabels());
      this.resizeObserver.observe(this.edges);
    }
    return this;
  }

  onRemove(map: L.Map): this {
    map.off("move", this.updateLabels, this);
    map.off("moveend", this.updateLines, this);
    this.resizeObserver?.disconnect();
    this.edges.remove();
    this.clearLayers();
    super.onRemove(map);
    return this;
  }

  private updateLabels(): void {
    const map = this._map;
    if (!map) return;
    const { worldSize, armaToLatLng, latLngToArma } = this._config;
    const { offsetLeft, offsetTop, clientWidth, clientHeight } = this.edges;
    const project = (point: ArmaCoord) =>
      map.latLngToContainerPoint(armaToLatLng(point)).subtract([offsetLeft, offsetTop]);
    const sw = project([0, 0]);
    const ne = project([worldSize, worldSize]);
    const left = Math.max(0, sw.x);
    const right = Math.min(clientWidth, ne.x);
    const top = Math.max(0, ne.y);
    const bottom = Math.min(clientHeight, sw.y);
    if (right - left < 50 || bottom - top < 32) {
      this.edges.replaceChildren();
      return;
    }

    const { major, minor } = getGridLevelsForScale(Math.abs(project([10000, 0]).x - sw.x) / 10000);
    const size = minor ?? major;
    const min = latLngToArma(map.containerPointToLatLng([left + offsetLeft, bottom + offsetTop]));
    const max = latLngToArma(map.containerPointToLatLng([right + offsetLeft, top + offsetTop]));
    const lines = computeGridLines({ minX: min[0], maxX: max[0], minY: min[1], maxY: max[1] }, size, worldSize);

    // Reuse the text nodes while dragging or following a moving unit.
    let count = 0;
    const place = (edge: string, value: number, x: number, y: number) => {
      let label = this.edges.children[count++] as HTMLElement | undefined;
      if (!label) {
        label = document.createElement("span");
        label.className = "ocap-grid-label";
        this.edges.appendChild(label);
      }
      const text = formatCoordLabel(value, size);
      if (label.textContent !== text) label.textContent = text;
      label.dataset.edge = edge;
      label.style.left = `${x}px`;
      label.style.top = `${y}px`;
    };
    // Outside the terrain at overview zoom, just inside the viewport when zoomed in.
    const topLabel = Math.max(13, top - 13);
    const bottomLabel = Math.min(clientHeight - 13, bottom + 13);
    const leftLabel = Math.max(20, left - 20);
    const rightLabel = Math.min(clientWidth - 20, right + 20);
    const zoomCenter = map.getSize().y / 2 - offsetTop;
    const columns: number[] = [];
    for (const value of lines.x) {
      const { x } = project([value, 0]);
      if (value < 0 || x < 18 || x > clientWidth - 18) continue;
      columns.push(x);
      place("top", value, x, topLabel);
      place("bottom", value, x, bottomLabel);
    }
    for (const value of lines.y) {
      const { y } = project([0, value]);
      if (value < 0 || y < 12 || y > clientHeight - 12) continue;
      const nearCorner = Math.abs(y - topLabel) < 20 || Math.abs(y - bottomLabel) < 20;
      const start = y < 66 ? Math.max(leftLabel, 40) : leftLabel;
      const end = Math.abs(y - zoomCenter) < 68 ? Math.min(rightLabel, clientWidth - 70) : rightLabel;
      if (!nearCorner || !columns.some(x => Math.abs(x - start) < 36)) place("left", value, start, y);
      if (end - start >= 36 && (!nearCorner || !columns.some(x => Math.abs(x - end) < 36))) {
        place("right", value, end, y);
      }
    }
    while (this.edges.childElementCount > count) this.edges.lastElementChild!.remove();
  }

  private updateLines(): void {
    const { worldSize, renderer, armaToLatLng, latLngToArma } = this._config;
    if (!renderer) return;
    this.clearLayers();
    const map = this._map;

    const bounds = map.getBounds();
    const pixelsPerMeter = Math.abs(map.latLngToContainerPoint(armaToLatLng([10000, 0])).x - map.latLngToContainerPoint(armaToLatLng([0, 0])).x) / 10000;
    const { major, minor } = getGridLevelsForScale(pixelsPerMeter);

    // Convert map bounds to Arma coordinates
    const sw = latLngToArma(bounds.getSouthWest());
    const ne = latLngToArma(bounds.getNorthEast());

    const finest = minor ?? major;
    const armaBounds = {
      minX: Math.max(0, Math.floor(sw[0] / finest) * finest),
      maxX: Math.min(worldSize, Math.ceil(ne[0] / finest) * finest),
      minY: Math.max(0, Math.floor(sw[1] / finest) * finest),
      maxY: Math.min(worldSize, Math.ceil(ne[1] / finest) * finest),
    };
    if (armaBounds.minX >= armaBounds.maxX || armaBounds.minY >= armaBounds.maxY) return;

    const minorWeight = Math.max(0.5, this._gridOpts.lineWeight * 0.5);
    const majorWeight = this._gridOpts.lineWeight;

    // --- Minor grid lines ---
    if (minor) {
      const minorLines = computeGridLines(armaBounds, minor, worldSize);
      for (const x of minorLines.x) {
        if (x % major === 0) continue; // skip major positions
        const line = L.polyline(
          [armaToLatLng([x, armaBounds.minY]), armaToLatLng([x, armaBounds.maxY])],
          { renderer, color: this._gridOpts.lineColor, weight: minorWeight, opacity: 0.4, interactive: false },
        );
        this.addLayer(line);
      }
      for (const y of minorLines.y) {
        if (y % major === 0) continue;
        const line = L.polyline(
          [armaToLatLng([armaBounds.minX, y]), armaToLatLng([armaBounds.maxX, y])],
          { renderer, color: this._gridOpts.lineColor, weight: minorWeight, opacity: 0.4, interactive: false },
        );
        this.addLayer(line);
      }
    }

    // --- Major grid lines ---
    const majorBounds = {
      minX: Math.max(0, Math.floor(sw[0] / major) * major),
      maxX: Math.min(worldSize, Math.ceil(ne[0] / major) * major),
      minY: Math.max(0, Math.floor(sw[1] / major) * major),
      maxY: Math.min(worldSize, Math.ceil(ne[1] / major) * major),
    };
    const majorLines = computeGridLines(majorBounds, major, worldSize);

    for (const x of majorLines.x) {
      const line = L.polyline(
        [armaToLatLng([x, armaBounds.minY]), armaToLatLng([x, armaBounds.maxY])],
        { renderer, color: this._gridOpts.lineColor, weight: majorWeight, interactive: false },
      );
      this.addLayer(line);
    }

    for (const y of majorLines.y) {
      const line = L.polyline(
        [armaToLatLng([armaBounds.minX, y]), armaToLatLng([armaBounds.maxX, y])],
        { renderer, color: this._gridOpts.lineColor, weight: majorWeight, interactive: false },
      );
      this.addLayer(line);
    }
  }
}

/**
 * Factory function for creating a GridLayer.
 */
export function createGridLayer(
  config: GridLayerConfig,
  options?: GridLayerOptions,
): GridLayer {
  return new GridLayer(config, options);
}
