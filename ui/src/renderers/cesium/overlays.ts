import type { CesiumModule } from "./cesiumLoader";
import type {
  Billboard,
  BillboardCollection,
  Cartesian3,
  LabelCollection,
  PolylineCollection,
  Primitive,
  Scene,
} from "cesium";
import type { ArmaCoord } from "../../utils/coordinates";
import { distance2D } from "../../utils/math";
import { formatMeasurementDistance } from "../../utils/measurement";
import { ballisticProgress } from "../../playback/ballistics";
import type { CanvasIconCache } from "../leaflet/canvasIcons";
import { briefingIcon } from "../leaflet/briefingIcon";
import type { GridCell } from "../leaflet/gridUtils";
import type {
  Briefing3DRecord,
  FireLine3DSnapshot,
  Laser3DSnapshot,
  Projectile3DSnapshot,
} from "../map3d.types";
import type { LocalWorldFrame } from "./coordinates";
import type { CesiumTerrainManager } from "./terrain";
import type { DropLineSegment } from "./units";

/**
 * Tactical overlays in CesiumJS: firelines/tracers, airborne drop-lines,
 * projectiles, briefing polygons/polylines/icons/labels, selected grid square,
 * and terrain-draped measurement ruler.
 */
export class CesiumOverlayManager {
  private readonly Cesium: CesiumModule;
  private readonly scene: Scene;
  private readonly frame: LocalWorldFrame;
  private readonly terrain: CesiumTerrainManager;
  private readonly iconCache: CanvasIconCache;

  private readonly dynamicLines: PolylineCollection;
  private readonly staticLines: PolylineCollection;
  private readonly dynamicBillboards: BillboardCollection;
  private readonly staticBillboards: BillboardCollection;
  private readonly dynamicLabels: LabelCollection;
  private readonly staticLabels: LabelCollection;
  private polygonFillPrimitive: Primitive | null = null;
  private staticBillboardRotations: Array<{ bb: Billboard; dirDeg: number }> = [];
  private lastStaticSignature = "";
  private lastFillSignature = "";
  private readonly iconDataUrls = new Map<string, string>();
  private laserReticleDataUrl: string | null = null;
  private disposed = false;

  constructor(
    Cesium: CesiumModule,
    scene: Scene,
    frame: LocalWorldFrame,
    terrain: CesiumTerrainManager,
    iconCache: CanvasIconCache,
  ) {
    this.Cesium = Cesium;
    this.scene = scene;
    this.frame = frame;
    this.terrain = terrain;
    this.iconCache = iconCache;

    this.dynamicLines = scene.primitives.add(new Cesium.PolylineCollection());
    this.staticLines = scene.primitives.add(new Cesium.PolylineCollection());
    this.dynamicBillboards = scene.primitives.add(new Cesium.BillboardCollection({ scene }));
    this.staticBillboards = scene.primitives.add(new Cesium.BillboardCollection({ scene }));
    this.dynamicLabels = scene.primitives.add(new Cesium.LabelCollection({ scene }));
    this.staticLabels = scene.primitives.add(new Cesium.LabelCollection({ scene }));
  }

  private sampleSurfaceHeight(x: number, y: number): number {
    const fine = this.terrain.sampleRenderedHeight(x, y);
    const vis = typeof this.terrain.sampleVisibleMeshHeight === "function"
      ? this.terrain.sampleVisibleMeshHeight(x, y)
      : fine;
    return Math.max(0, fine, vis);
  }

  /** Force static overlay geometry (polylines, polygon fills, briefing icons) to rebuild on next sync. */
  invalidateStatic(): void {
    this.lastStaticSignature = "";
    this.lastFillSignature = "";
  }

  private drapePolyline(points: readonly ArmaCoord[], liftMeters = 1.6): Cartesian3[] {
    if (points.length < 2) return [];
    const out: Cartesian3[] = [];
    for (let i = 0; i < points.length - 1; i++) {
      const a = points[i];
      const b = points[i + 1];
      const dist = Math.hypot(b[0] - a[0], b[1] - a[1]);
      // Subdivide long tactical lines finely enough to clear sloped ridges and coarse LOD mesh seams.
      const steps = Math.max(1, Math.min(160, Math.ceil(dist / 20)));
      for (let s = 0; s < steps; s++) {
        const t = s / steps;
        const x = a[0] + (b[0] - a[0]) * t;
        const y = a[1] + (b[1] - a[1]) * t;
        const z = this.sampleSurfaceHeight(x, y) + liftMeters;
        out.push(this.frame.armaToFixed(x, y, z));
      }
    }
    const last = points[points.length - 1];
    const lastZ = this.sampleSurfaceHeight(last[0], last[1]) + liftMeters;
    out.push(this.frame.armaToFixed(last[0], last[1], lastZ));
    return out;
  }

  private buildBriefingRing(rec: Briefing3DRecord): ArmaCoord[] | null {
    const st = rec.state;
    if (!st) return null;
    if (rec.def.shape === "POLYGON") {
      if (!st.points || st.points.length < 3) return null;
      return [...st.points, st.points[0]];
    }
    const [cx, cy] = st.position;
    const rx = rec.def.size?.[0] ?? 100;
    const ry = rec.def.size?.[1] ?? 100;
    const rad = (-st.direction * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const rot = (dx: number, dy: number): ArmaCoord => [
      cx + dx * cos - dy * sin,
      cy + dx * sin + dy * cos,
    ];
    if (rec.def.shape === "RECTANGLE") {
      const p1 = rot(-rx, -ry);
      return [p1, rot(rx, -ry), rot(rx, ry), rot(-rx, ry), p1];
    }
    if (rec.def.shape === "ELLIPSE") {
      const segs = 32;
      const pts: ArmaCoord[] = [];
      for (let i = 0; i <= segs; i++) {
        const th = (i / segs) * Math.PI * 2;
        pts.push(rot(Math.cos(th) * rx, Math.sin(th) * ry));
      }
      return pts;
    }
    return null;
  }

  private getImageDataUrl(url: string, size: [number, number]): string | undefined {
    const cached = this.iconDataUrls.get(url);
    if (cached) return cached;
    const img = this.iconCache.getOrLoad(url, size);
    if (!img) return undefined;
    try {
      const c = document.createElement("canvas");
      c.width = img.width || size[0];
      c.height = img.height || size[1];
      const ctx = c.getContext("2d");
      if (!ctx) return undefined;
      ctx.drawImage(img, 0, 0, c.width, c.height);
      const out = c.toDataURL();
      this.iconDataUrls.set(url, out);
      return out;
    } catch {
      return undefined;
    }
  }

  private getLaserReticleDataUrl(): string | undefined {
    if (this.laserReticleDataUrl) return this.laserReticleDataUrl;
    try {
      const size = 32;
      const c = document.createElement("canvas");
      c.width = size;
      c.height = size;
      const ctx = c.getContext("2d");
      if (!ctx) return undefined;
      const mid = size / 2;

      ctx.strokeStyle = "rgba(0, 0, 0, 0.85)";
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.arc(mid, mid, 8.5, 0, Math.PI * 2);
      ctx.stroke();

      ctx.strokeStyle = "#ff3b3b";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(mid, mid, 8.5, 0, Math.PI * 2);
      ctx.moveTo(2, mid);
      ctx.lineTo(10, mid);
      ctx.moveTo(22, mid);
      ctx.lineTo(30, mid);
      ctx.moveTo(mid, 2);
      ctx.lineTo(mid, 10);
      ctx.moveTo(mid, 22);
      ctx.lineTo(mid, 30);
      ctx.stroke();

      ctx.fillStyle = "#ffe6e6";
      ctx.beginPath();
      ctx.arc(mid, mid, 2.5, 0, Math.PI * 2);
      ctx.fill();

      this.laserReticleDataUrl = c.toDataURL();
      return this.laserReticleDataUrl;
    } catch {
      return undefined;
    }
  }

  sync(params: {
    fireLines: FireLine3DSnapshot[];
    dropLines: DropLineSegment[];
    projectiles: Projectile3DSnapshot[];
    lasers?: Laser3DSnapshot[];
    briefingMarkers: Briefing3DRecord[];
    selectedGrid: GridCell | null;
    measurementPoints: readonly ArmaCoord[];
    layerVisibility: Record<string, boolean>;
    markerDisplayMode: "all" | "noLabels" | "none";
    projectileLabelsVisible: boolean;
    firelinesEnabled: boolean;
    altitudeEnabled: boolean;
    labelsEnabled: boolean;
    occludeIcons: boolean;
    cameraBearingDeg: number;
    worldSize: number;
  }): void {
    if (this.disposed) return;
    const C = this.Cesium;
    if (this.dynamicLines.length > 0) this.dynamicLines.removeAll();
    if (this.dynamicBillboards.length > 0) this.dynamicBillboards.removeAll();
    if (this.dynamicLabels.length > 0) this.dynamicLabels.removeAll();

    const exag = this.terrain.getExaggeration();
    const bearingRad = (params.cameraBearingDeg * Math.PI) / 180;
    const depthDist = params.occludeIcons ? 0 : Number.POSITIVE_INFINITY;

    // 1. Airborne drop-lines
    for (const seg of params.dropLines) {
      const col = C.Color.fromCssColorString(seg.color).withAlpha(0.65);
      this.dynamicLines.add({
        positions: [
          this.frame.armaToFixed(seg.from[0], seg.from[1], seg.from[2]),
          this.frame.armaToFixed(seg.to[0], seg.to[1], seg.to[2]),
        ],
        width: 1.5,
        material: C.Material.fromType(C.Material.ColorType, { color: col }),
      });
    }

    // 2. Firelines / ballistic tracers
    if (params.firelinesEnabled && params.layerVisibility.entities !== false) {
      for (const fl of params.fireLines) {
        const gFrom = Math.max(0, this.terrain.sampleRenderedHeight(fl.fromX, fl.fromY));
        const gTo = Math.max(0, this.terrain.sampleRenderedHeight(fl.toX, fl.toY));
        const zFrom = Math.max(
          params.altitudeEnabled && fl.fromZ !== 0 ? fl.fromZ * exag : gFrom,
          gFrom + 1.5,
        );
        const zTo = Math.max(
          params.altitudeEnabled && fl.toZ !== 0 ? fl.toZ * exag : gTo,
          gTo + 1.5,
        );

        let alpha = Math.min(1, fl.opacity + 0.3);
        let pA: [number, number, number] = [fl.fromX, fl.fromY, zFrom];
        let pB: [number, number, number] = [fl.toX, fl.toY, zTo];

        if (
          fl.animated &&
          fl.distanceMeters &&
          fl.flightTimeSec &&
          (fl.started || (fl.elapsedSec ?? 0) > 0)
        ) {
          const elapsed = (fl.elapsedSec ?? 0) - (fl.launchOffsetSec ?? 0);
          const settleSec = Math.max(0.25, (fl.captureDelaySec ?? 1) * 0.45);
          const postImpact = elapsed - fl.flightTimeSec;
          if (elapsed <= 0 || postImpact >= settleSec) continue;

          const headT = ballisticProgress(
            elapsed,
            fl.distanceMeters,
            fl.speedMps ?? 800,
            fl.airFriction ?? -0.0005,
          );
          if (postImpact > 0) alpha *= 1 - postImpact / settleSec;
          const tailT = Math.max(0, headT - 0.22);
          pA = [
            fl.fromX + (fl.toX - fl.fromX) * tailT,
            fl.fromY + (fl.toY - fl.fromY) * tailT,
            zFrom + (zTo - zFrom) * tailT,
          ];
          pB = [
            fl.fromX + (fl.toX - fl.fromX) * headT,
            fl.fromY + (fl.toY - fl.fromY) * headT,
            zFrom + (zTo - zFrom) * headT,
          ];
        }

        const col = C.Color.fromCssColorString(fl.color).withAlpha(alpha);
        this.dynamicLines.add({
          positions: [
            this.frame.armaToFixed(pA[0], pA[1], pA[2]),
            this.frame.armaToFixed(pB[0], pB[1], pB[2]),
          ],
          width: Math.max(1.8, fl.weight),
          material: C.Material.fromType(C.Material.ColorType, { color: col }),
        });
      }
    }

    // 3. Projectiles
    if (params.layerVisibility.projectileMarkers !== false) {
      for (const proj of params.projectiles) {
        if (proj.opacity <= 0) continue;
        const gZ = Math.max(0, this.terrain.sampleRenderedHeight(proj.x, proj.y));
        const z =
          params.altitudeEnabled && proj.z !== 0
            ? Math.max(proj.z * exag, gZ + 1.2)
            : gZ + 1.2;
        const pos = this.frame.armaToFixed(proj.x, proj.y, z);
        const img = this.getImageDataUrl(proj.iconUrl, proj.iconSize);
        if (img) {
          this.dynamicBillboards.add({
            position: pos,
            image: img,
            width: proj.iconSize[0],
            height: proj.iconSize[1],
            rotation: -((proj.direction * Math.PI) / 180 - bearingRad),
            color: new C.Color(1, 1, 1, proj.opacity),
            disableDepthTestDistance: depthDist,
          });
        }
        if (params.labelsEnabled && params.projectileLabelsVisible && proj.text) {
          this.dynamicLabels.add({
            position: pos,
            text: proj.text,
            font: "500 10px ui-monospace, SFMono-Regular, Menlo, monospace",
            fillColor: C.Color.fromCssColorString("#ffd36a"),
            outlineColor: C.Color.fromCssColorString("rgba(10, 14, 20, 0.9)"),
            outlineWidth: 2,
            style: C.LabelStyle.FILL_AND_OUTLINE,
            pixelOffset: new C.Cartesian2(12, 0),
            disableDepthTestDistance: depthDist,
          });
        }
      }
    }

    // 3b. Active laser designators (3D beam + target reticle + laser code label)
    const lasers = params.lasers ?? [];
    if (lasers.length > 0) {
      const reticleUrl = this.getLaserReticleDataUrl();
      for (const laser of lasers) {
        const [sx, sy, sz] = laser.sourcePos;
        const [tx, ty, tz] = laser.targetPos;
        const gSrc = Math.max(0, this.terrain.sampleRenderedHeight(sx, sy));
        const gTgt = Math.max(0, this.terrain.sampleRenderedHeight(tx, ty));
        const zSrc = Math.max(
          params.altitudeEnabled && sz !== 0 ? sz * exag : gSrc,
          gSrc + 1.4,
        );
        const zTgt = Math.max(
          params.altitudeEnabled && tz !== 0 ? tz * exag : gTgt,
          gTgt + 0.8,
        );
        const srcFixed = this.frame.armaToFixed(sx, sy, zSrc);
        const tgtFixed = this.frame.armaToFixed(tx, ty, zTgt);

        if (Math.hypot(tx - sx, ty - sy, zTgt - zSrc) > 1) {
          this.dynamicLines.add({
            positions: [srcFixed, tgtFixed],
            width: 5,
            material: C.Material.fromType(C.Material.ColorType, {
              color: C.Color.fromCssColorString("#ff2e2e").withAlpha(0.28),
            }),
          });
          this.dynamicLines.add({
            positions: [srcFixed, tgtFixed],
            width: 2,
            material: C.Material.fromType(C.Material.ColorType, {
              color: C.Color.fromCssColorString("#ff4d4d").withAlpha(0.95),
            }),
          });
        }

        if (reticleUrl) {
          this.dynamicBillboards.add({
            position: tgtFixed,
            image: reticleUrl,
            width: 24,
            height: 24,
            disableDepthTestDistance: depthDist,
          });
        }

        if (params.labelsEnabled && laser.label) {
          this.dynamicLabels.add({
            position: tgtFixed,
            text: laser.label,
            font: "600 11px ui-monospace, SFMono-Regular, Menlo, monospace",
            fillColor: C.Color.fromCssColorString("#ffd0d0"),
            outlineColor: C.Color.fromCssColorString("rgba(10, 14, 20, 0.95)"),
            outlineWidth: 3,
            style: C.LabelStyle.FILL_AND_OUTLINE,
            horizontalOrigin: C.HorizontalOrigin.CENTER,
            verticalOrigin: C.VerticalOrigin.BOTTOM,
            pixelOffset: new C.Cartesian2(0, -16),
            disableDepthTestDistance: depthDist,
          });
        }
      }
    }

    // Static overlays (briefing markers, selected grid, draped ruler): skip rebuild when unchanged!
    // Include visible terrain LOD revision so overlays re-drape whenever coarse/fine terrain patches swap.
    const terrainRev = typeof this.terrain.getVisibleRevision === "function"
      ? this.terrain.getVisibleRevision()
      : 0;
    let briefHash = `${terrainRev}|${params.briefingMarkers.length}|${params.markerDisplayMode}|${params.layerVisibility.systemMarkers !== false ? 1 : 0}|${params.labelsEnabled ? 1 : 0}|${params.occludeIcons ? 1 : 0}|${exag.toFixed(2)}`;
    for (let i = 0; i < params.briefingMarkers.length; i++) {
      const rec = params.briefingMarkers[i];
      const st = rec.state;
      if (st && st.alpha > 0) {
        const ptsLen = st.points?.length ?? 0;
        const ptsEnd = ptsLen > 0
          ? `${Math.round(st.points![ptsLen - 1][0])},${Math.round(st.points![ptsLen - 1][1])}`
          : "";
        briefHash += `;${i}:${Math.round(st.position[0])},${Math.round(st.position[1])},${st.alpha.toFixed(1)},${ptsLen}:${ptsEnd}`;
      }
    }
    const gridHash = params.selectedGrid
      ? `${params.selectedGrid.x},${params.selectedGrid.y},${params.selectedGrid.size}`
      : "";
    const rulerHash = params.measurementPoints
      .map((p) => `${Math.round(p[0])},${Math.round(p[1])}`)
      .join(";");
    const staticSig = `${briefHash}#${gridHash}#${rulerHash}`;
    if (staticSig === this.lastStaticSignature) {
      for (let i = 0; i < this.staticBillboardRotations.length; i++) {
        const entry = this.staticBillboardRotations[i];
        entry.bb.rotation = -((entry.dirDeg * Math.PI) / 180 - bearingRad);
      }
      return;
    }
    let missingStaticIcon = false;

    this.staticLines.removeAll();
    this.staticBillboards.removeAll();
    this.staticLabels.removeAll();
    this.staticBillboardRotations = [];
    const fillPolys: Array<{ ring: ArmaCoord[]; cssColor: string; fillAlpha: number }> = [];

    // 4. Briefing markers (shapes, polylines, icons, labels)
    for (const rec of params.briefingMarkers) {
      const st = rec.state;
      if (!st || st.alpha <= 0) continue;
      const layerKey = rec.def.layer ?? "briefingMarkers";
      if (layerKey === "briefingMarkers" && params.markerDisplayMode === "none") continue;
      if (layerKey === "systemMarkers" && params.layerVisibility.systemMarkers === false) continue;
      if (layerKey === "projectileMarkers") continue;

      const cssColor = `#${rec.def.color.replace(/^#/, "")}`;
      const col = C.Color.fromCssColorString(cssColor).withAlpha(Math.min(1, st.alpha));

      if (rec.def.shape === "POLYLINE" && st.points && st.points.length >= 2) {
        this.staticLines.add({
          positions: this.drapePolyline(st.points, 1.8),
          width: 2.5,
          material: C.Material.fromType(C.Material.ColorType, { color: col }),
        });
      } else if (
        rec.def.shape === "ELLIPSE" ||
        rec.def.shape === "RECTANGLE" ||
        rec.def.shape === "POLYGON"
      ) {
        const ring = this.buildBriefingRing(rec);
        if (ring && ring.length >= 4) {
          this.staticLines.add({
            positions: this.drapePolyline(ring, 1.8),
            width: 2.2,
            material: C.Material.fromType(C.Material.ColorType, { color: col }),
          });
          const isBorder = (rec.def.brush ?? "").toLowerCase() === "border";
          if (!isBorder) {
            fillPolys.push({
              ring,
              cssColor,
              fillAlpha: Math.min(0.42, st.alpha * 0.32),
            });
          }
        }
      } else if (rec.def.shape === "ICON") {
        const gZ = this.sampleSurfaceHeight(st.position[0], st.position[1]);
        const pos = this.frame.armaToFixed(st.position[0], st.position[1], gZ + 2.0);
        const isEmpty = rec.def.type.includes("Empty");
        if (!isEmpty) {
          const { iconUrl, iconSize } = briefingIcon(rec.def);
          const img = this.getImageDataUrl(iconUrl, iconSize);
          if (img) {
            const bb = this.staticBillboards.add({
              position: pos,
              image: img,
              width: iconSize[0],
              height: iconSize[1],
              rotation: -((st.direction * Math.PI) / 180 - bearingRad),
              color: new C.Color(1, 1, 1, Math.min(1, st.alpha)),
              disableDepthTestDistance: depthDist,
            });
            this.staticBillboardRotations.push({ bb, dirDeg: st.direction });
          } else {
            missingStaticIcon = true;
          }
        }
        if (params.labelsEnabled && rec.def.text && params.markerDisplayMode !== "noLabels") {
          this.staticLabels.add({
            position: pos,
            text: rec.def.text,
            font: "600 11px ui-monospace, SFMono-Regular, Menlo, monospace",
            fillColor: isEmpty ? col : C.Color.fromCssColorString("#e6edf3"),
            outlineColor: C.Color.fromCssColorString("rgba(10, 14, 20, 0.9)"),
            outlineWidth: 3,
            style: C.LabelStyle.FILL_AND_OUTLINE,
            pixelOffset: new C.Cartesian2(10, 0),
            disableDepthTestDistance: depthDist,
          });
        }
      }
    }

    // 5. Selected grid cell
    if (params.selectedGrid) {
      const { x, y, size } = params.selectedGrid;
      const maxX = Math.min(params.worldSize, x + size);
      const maxY = Math.min(params.worldSize, y + size);
      const ring: ArmaCoord[] = [
        [x, y],
        [maxX, y],
        [maxX, maxY],
        [x, maxY],
        [x, y],
      ];
      this.staticLines.add({
        positions: this.drapePolyline(ring, 1.8),
        width: 3,
        material: C.Material.fromType(C.Material.ColorType, {
          color: C.Color.fromCssColorString("#ffbd50"),
        }),
      });
    }

    this.syncPolygonFills(fillPolys, terrainRev);

    // Commit cache signature only when all static icons have loaded, so late-arriving
    // briefing icons retry cleanly on the next sync without requiring marker data changes.
    this.lastStaticSignature = missingStaticIcon ? "" : staticSig;

    // 6. Terrain-draped measurement ruler (preserves exact horizontal metres)
    if (params.measurementPoints.length >= 2) {
      const draped = this.drapePolyline(params.measurementPoints, 2.2);
      this.staticLines.add({
        positions: draped,
        width: 5,
        material: C.Material.fromType(C.Material.ColorType, {
          color: C.Color.fromCssColorString("#18212c").withAlpha(0.9),
        }),
      });
      this.staticLines.add({
        positions: draped,
        width: 3,
        material: C.Material.fromType(C.Material.ColorType, {
          color: C.Color.fromCssColorString("#ffd36a"),
        }),
      });

      for (let i = 1; i < params.measurementPoints.length; i++) {
        const a = params.measurementPoints[i - 1];
        const b = params.measurementPoints[i];
        const midX = (a[0] + b[0]) * 0.5;
        const midY = (a[1] + b[1]) * 0.5;
        const midZ = this.sampleSurfaceHeight(midX, midY) + 4.5;
        this.staticLabels.add({
          position: this.frame.armaToFixed(midX, midY, midZ),
          text: formatMeasurementDistance(distance2D(a, b)),
          font: "600 12px ui-monospace, SFMono-Regular, Menlo, monospace",
          fillColor: C.Color.fromCssColorString("#ffd36a"),
          outlineColor: C.Color.fromCssColorString("#18212c"),
          outlineWidth: 4,
          style: C.LabelStyle.FILL_AND_OUTLINE,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        });
      }
    }
  }

  private syncPolygonFills(
    polys: Array<{ ring: ArmaCoord[]; cssColor: string; fillAlpha: number }>,
    terrainRev: number,
  ): void {
    const sig = `${terrainRev}#` + polys
      .map((p) => {
        const verts = p.ring.map((pt) => `${Math.round(pt[0])},${Math.round(pt[1])}`).join(";");
        return `${p.cssColor}:${p.fillAlpha.toFixed(2)}:${verts}`;
      })
      .join("|");
    if (sig === this.lastFillSignature) return;
    this.lastFillSignature = sig;

    if (this.polygonFillPrimitive) {
      this.scene.primitives.remove(this.polygonFillPrimitive);
      this.polygonFillPrimitive = null;
    }
    if (polys.length === 0) return;

    const C = this.Cesium;
    const positions: number[] = [];
    const colors: number[] = [];
    const indices: number[] = [];

    for (const poly of polys) {
      const n = poly.ring.length - 1;
      if (n < 3) continue;
      // Subdivide perimeter edges so large rectangles/polygons conform to sloped hills.
      const perimeter: ArmaCoord[] = [];
      for (let i = 0; i < n; i++) {
        const a = poly.ring[i];
        const b = poly.ring[i + 1];
        const edgeDist = Math.hypot(b[0] - a[0], b[1] - a[1]);
        const segs = Math.max(1, Math.min(16, Math.ceil(edgeDist / 35)));
        for (let s = 0; s < segs; s++) {
          const t = s / segs;
          perimeter.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
        }
      }
      const m = perimeter.length;
      if (m < 3) continue;

      let cx = 0;
      let cy = 0;
      for (let i = 0; i < m; i++) {
        cx += perimeter[i][0];
        cy += perimeter[i][1];
      }
      cx /= m;
      cy /= m;
      let maxRadius = 0;
      for (let i = 0; i < m; i++) {
        const r = Math.hypot(perimeter[i][0] - cx, perimeter[i][1] - cy);
        if (r > maxRadius) maxRadius = r;
      }
      const rings = Math.max(1, Math.min(6, Math.ceil(maxRadius / 45)));

      const col = C.Color.fromCssColorString(poly.cssColor);
      const rgba: [number, number, number, number] = [
        Math.round(col.red * 255),
        Math.round(col.green * 255),
        Math.round(col.blue * 255),
        Math.round(poly.fillAlpha * 255),
      ];
      const base = positions.length / 3;
      const cz = this.sampleSurfaceHeight(cx, cy) + 1.5;
      const [lcx, lcy, lcz] = this.frame.armaToLocal(cx, cy, cz);
      positions.push(lcx, lcy, lcz);
      colors.push(...rgba);

      for (let r = 1; r <= rings; r++) {
        const frac = r / rings;
        for (let i = 0; i < m; i++) {
          const px = cx + (perimeter[i][0] - cx) * frac;
          const py = cy + (perimeter[i][1] - cy) * frac;
          const pz = this.sampleSurfaceHeight(px, py) + 1.5;
          const [lx, ly, lz] = this.frame.armaToLocal(px, py, pz);
          positions.push(lx, ly, lz);
          colors.push(...rgba);
        }
      }

      // Inner fan (center -> ring 1)
      const ring1Start = base + 1;
      for (let i = 0; i < m; i++) {
        indices.push(base, ring1Start + i, ring1Start + ((i + 1) % m));
      }
      // Concentric quad strips (ring r -> ring r+1)
      for (let r = 1; r < rings; r++) {
        const inner = base + 1 + (r - 1) * m;
        const outer = base + 1 + r * m;
        for (let i = 0; i < m; i++) {
          const next = (i + 1) % m;
          indices.push(inner + i, outer + i, outer + next);
          indices.push(inner + i, outer + next, inner + next);
        }
      }
    }

    if (indices.length === 0) return;
    const attrs = new C.GeometryAttributes();
    attrs.position = new C.GeometryAttribute({
      componentDatatype: C.ComponentDatatype.DOUBLE,
      componentsPerAttribute: 3,
      values: new Float64Array(positions),
    });
    attrs.color = new C.GeometryAttribute({
      componentDatatype: C.ComponentDatatype.UNSIGNED_BYTE,
      componentsPerAttribute: 4,
      normalize: true,
      values: new Uint8Array(colors),
    });
    const geom = new C.Geometry({
      attributes: attrs,
      indices: positions.length / 3 > 65535 ? new Uint32Array(indices) : new Uint16Array(indices),
      primitiveType: C.PrimitiveType.TRIANGLES,
      boundingSphere: C.BoundingSphere.fromVertices(positions),
    });
    this.polygonFillPrimitive = new C.Primitive({
      geometryInstances: new C.GeometryInstance({
        geometry: geom,
        modelMatrix: this.frame.enuToFixed,
      }),
      appearance: new C.PerInstanceColorAppearance({
        flat: true,
        translucent: true,
        closed: false,
      }),
      asynchronous: false,
      allowPicking: false,
      releaseGeometryInstances: true,
    });
    this.scene.primitives.add(this.polygonFillPrimitive);
  }

  dispose(): void {
    this.disposed = true;
    if (this.polygonFillPrimitive) {
      this.scene.primitives.remove(this.polygonFillPrimitive);
      this.polygonFillPrimitive = null;
    }
    this.scene.primitives.remove(this.dynamicLines);
    this.scene.primitives.remove(this.staticLines);
    this.scene.primitives.remove(this.dynamicBillboards);
    this.scene.primitives.remove(this.staticBillboards);
    this.scene.primitives.remove(this.dynamicLabels);
    this.scene.primitives.remove(this.staticLabels);
  }
}
