import type { CesiumModule } from "./cesiumLoader";
import type { Camera, PerspectiveFrustum } from "cesium";
import type { ArmaCoord } from "../../utils/coordinates";
import { METERS_PER_DEGREE } from "../../utils/coordinates";
import type { GridCamera } from "../renderer.types";
import type { LocalWorldFrame } from "./coordinates";

const DEFAULT_PITCH_DEG = 55;
const MIN_PITCH_DEG = 2;
const MAX_PITCH_DEG = 82;
const MIN_DISTANCE_M = 20;
const WORLD_TILE_METERS = 360 * METERS_PER_DEGREE; // ~40,075 km at equator

export interface LocalCameraCallbacks {
  sampleGroundZ: (x: number, y: number) => number;
  getViewportSize: () => { width: number; height: number };
  onChanged: () => void;
  onBearingChange: (bearing: number) => void;
  onDragStart: () => void;
  onZoom: () => void;
  onClick: (clientX: number, clientY: number, detail: number) => void;
  onContextMenu: (clientX: number, clientY: number) => void;
}

/**
 * Local flat-world orbit/pan/zoom camera for CesiumJS.
 *
 * Replaces Cesium's Earth-oriented ScreenSpaceCameraController so orbit stays
 * smooth around a stable local pivot, pitch clamps cleanly before nadir/horizon
 * singularities, horizontal bearing never flips through north, and OCAP
 * GridCamera share links convert deterministically to/from Cesium views.
 */
export class LocalOrbitCamera {
  private readonly Cesium: CesiumModule;
  private readonly camera: Camera;
  private readonly frame: LocalWorldFrame;
  private readonly element: HTMLElement;
  private readonly callbacks: LocalCameraCallbacks;

  private targetX: number;
  private targetY: number;
  private distance: number;
  private bearingDeg = 0;
  private pitchDeg = DEFAULT_PITCH_DEG;
  private lastReportedBearing = 0;

  private activeDrag:
    | {
        mode: "pan" | "orbit";
        startX: number;
        startY: number;
        lastX: number;
        lastY: number;
        moved: boolean;
        notifiedDrag: boolean;
      }
    | null = null;

  private touchPoints = new Map<number, { x: number; y: number }>();
  private lastPinchDist = 0;
  private suppressNextContextMenu = false;
  private disposed = false;

  constructor(
    Cesium: CesiumModule,
    camera: Camera,
    frame: LocalWorldFrame,
    element: HTMLElement,
    initialCenter: ArmaCoord,
    initialLeafletZoom: number,
    callbacks: LocalCameraCallbacks,
  ) {
    this.Cesium = Cesium;
    this.camera = camera;
    this.frame = frame;
    this.element = element;
    this.callbacks = callbacks;

    this.targetX = initialCenter[0];
    this.targetY = initialCenter[1];
    this.distance = this.glZoomToDistance(Math.max(8, initialLeafletZoom - 1));
    this.applyToCesium();
    this.bindEvents();
  }

  private getFovY(): number {
    const frustum = this.camera.frustum as PerspectiveFrustum;
    return typeof frustum?.fovy === "number" && frustum.fovy > 0
      ? frustum.fovy
      : Math.PI / 3;
  }

  glZoomToDistance(glZoom: number): number {
    const { height } = this.callbacks.getViewportSize();
    const h = Math.max(100, height);
    const metersPerPixel = WORLD_TILE_METERS / (512 * 2 ** glZoom);
    const fovy = this.getFovY();
    const d = (h * 0.5 * metersPerPixel) / Math.tan(fovy * 0.5);
    return this.clampDistance(d);
  }

  distanceToGlZoom(dist: number): number {
    const { height } = this.callbacks.getViewportSize();
    const h = Math.max(100, height);
    const fovy = this.getFovY();
    const metersPerPixel = (2 * dist * Math.tan(fovy * 0.5)) / h;
    const z = Math.log2(WORLD_TILE_METERS / (512 * Math.max(1e-6, metersPerPixel)));
    return Math.max(4, Math.min(22, z));
  }

  private clampDistance(d: number): number {
    const maxDist = Math.max(2500, this.frame.worldSize * 2.2);
    return Math.max(MIN_DISTANCE_M, Math.min(maxDist, d));
  }

  private normalizeBearing(deg: number): number {
    let b = ((deg + 180) % 360 + 360) % 360 - 180;
    if (b === -180) b = 180;
    return b;
  }

  getCenter(): ArmaCoord {
    return [this.targetX, this.targetY];
  }

  getEyeArma(): [number, number, number] {
    const targetZ = Math.max(0, this.callbacks.sampleGroundZ(this.targetX, this.targetY));
    const bRad = (this.bearingDeg * Math.PI) / 180;
    const pRad = (this.pitchDeg * Math.PI) / 180;
    const horiz = this.distance * Math.sin(pRad);
    const vert = this.distance * Math.cos(pRad);
    const eyeX = this.targetX - Math.sin(bRad) * horiz;
    const eyeY = this.targetY - Math.cos(bRad) * horiz;
    const minEyeZ = Math.max(0, this.callbacks.sampleGroundZ(eyeX, eyeY)) + 4;
    const eyeZ = Math.max(minEyeZ, targetZ + vert);
    return [eyeX, eyeY, eyeZ];
  }

  getZoom(): number {
    return this.distanceToGlZoom(this.distance) + 1;
  }

  getBearing(): number {
    return this.bearingDeg;
  }

  getPitch(): number {
    return this.pitchDeg;
  }

  getDistance(): number {
    return this.distance;
  }

  getPixelsPerMeter(): number {
    const { height } = this.callbacks.getViewportSize();
    const h = Math.max(1, height);
    const visibleMeters = 2 * this.distance * Math.tan(this.getFovY() * 0.5);
    return h / Math.max(1e-4, visibleMeters);
  }

  gridCamera(style: number): GridCamera {
    return {
      x: this.targetX,
      y: this.targetY,
      zoom: this.distanceToGlZoom(this.distance),
      bearing: this.bearingDeg,
      pitch: this.pitchDeg,
      style,
    };
  }

  restoreCamera(cam: GridCamera): void {
    const [cx, cy] = this.frame.clampArma([cam.x, cam.y]);
    this.targetX = cx;
    this.targetY = cy;
    this.distance = this.glZoomToDistance(cam.zoom);
    this.bearingDeg = this.normalizeBearing(cam.bearing);
    this.pitchDeg = Math.max(MIN_PITCH_DEG, Math.min(MAX_PITCH_DEG, cam.pitch));
    this.applyToCesium();
    this.reportBearingIfChanged();
    this.callbacks.onChanged();
  }

  setView(armaPos: ArmaCoord, leafletZoom?: number): void {
    const [cx, cy] = this.frame.clampArma(armaPos);
    this.targetX = cx;
    this.targetY = cy;
    if (leafletZoom !== undefined) {
      this.distance = this.glZoomToDistance(Math.max(8, leafletZoom - 1));
    }
    this.applyToCesium();
    this.callbacks.onChanged();
  }

  fitBounds(sw: ArmaCoord, ne: ArmaCoord): void {
    const cx = (sw[0] + ne[0]) * 0.5;
    const cy = (sw[1] + ne[1]) * 0.5;
    const spanX = Math.max(25, Math.abs(ne[0] - sw[0]));
    const spanY = Math.max(25, Math.abs(ne[1] - sw[1]));
    const { width, height } = this.callbacks.getViewportSize();
    const aspect = Math.max(0.25, width / Math.max(1, height));
    const fovy = this.getFovY();
    const distY = (spanY * 1.15) / Math.tan(fovy * 0.5);
    const distX = (spanX * 1.15) / (Math.tan(fovy * 0.5) * aspect);
    this.targetX = Math.max(0, Math.min(this.frame.worldSize, cx));
    this.targetY = Math.max(0, Math.min(this.frame.worldSize, cy));
    this.distance = this.clampDistance(Math.max(distX, distY));
    this.applyToCesium();
    this.callbacks.onChanged();
  }

  resetCamera(): void {
    this.bearingDeg = 0;
    this.pitchDeg = DEFAULT_PITCH_DEG;
    this.applyToCesium();
    this.reportBearingIfChanged();
    this.callbacks.onChanged();
  }

  adjustPitch(deltaDeg: number): void {
    this.pitchDeg = Math.max(
      MIN_PITCH_DEG,
      Math.min(MAX_PITCH_DEG, this.pitchDeg + deltaDeg),
    );
    this.applyToCesium();
    this.callbacks.onChanged();
  }

  applyToCesium(): void {
    if (this.disposed) return;
    const C = this.Cesium;
    const targetZ = Math.max(0, this.callbacks.sampleGroundZ(this.targetX, this.targetY));
    const [eyeX, eyeY, eyeZ] = this.getEyeArma();

    const dx = this.targetX - eyeX;
    const dy = this.targetY - eyeY;
    const dz = targetZ - eyeZ;
    const len = Math.hypot(dx, dy, dz) || 1;
    const dirLocal: [number, number, number] = [dx / len, dy / len, dz / len];

    // Right vector in ENU is perpendicular to horizontal look bearing.
    const bRad = (this.bearingDeg * Math.PI) / 180;
    const rightX = Math.cos(bRad);
    const rightY = -Math.sin(bRad);
    const rightZ = 0;

    // Up = right x dir (ensures zero flip when crossing north or near nadir).
    const upX = rightY * dirLocal[2] - rightZ * dirLocal[1];
    const upY = rightZ * dirLocal[0] - rightX * dirLocal[2];
    const upZ = rightX * dirLocal[1] - rightY * dirLocal[0];

    const destination = this.frame.armaToFixed(eyeX, eyeY, eyeZ);
    const direction = this.frame.localDirectionToFixed(
      dirLocal[0],
      dirLocal[1],
      dirLocal[2],
    );
    const up = this.frame.localDirectionToFixed(upX, upY, upZ);

    const frustum = this.camera.frustum as PerspectiveFrustum;
    if (frustum) {
      frustum.near = Math.max(1, Math.min(20, this.distance * 0.005));
      frustum.far = Math.max(this.frame.worldSize * 5, this.distance * 10);
    }

    this.camera.setView({
      destination,
      orientation: { direction, up },
    });
    void C;
  }

  private reportBearingIfChanged(): void {
    if (Math.abs(this.bearingDeg - this.lastReportedBearing) > 0.2) {
      this.lastReportedBearing = this.bearingDeg;
      this.callbacks.onBearingChange(this.bearingDeg);
    }
  }

  private readonly onMouseDown = (ev: MouseEvent): void => {
    if (this.disposed) return;
    if (ev.button === 0 && !ev.ctrlKey) {
      this.activeDrag = {
        mode: "pan",
        startX: ev.clientX,
        startY: ev.clientY,
        lastX: ev.clientX,
        lastY: ev.clientY,
        moved: false,
        notifiedDrag: false,
      };
    } else if (ev.button === 2 || ev.button === 1 || (ev.button === 0 && ev.ctrlKey)) {
      this.activeDrag = {
        mode: "orbit",
        startX: ev.clientX,
        startY: ev.clientY,
        lastX: ev.clientX,
        lastY: ev.clientY,
        moved: false,
        notifiedDrag: false,
      };
      ev.preventDefault();
    }
  };

  private readonly onMouseMove = (ev: MouseEvent): void => {
    if (this.disposed || !this.activeDrag) return;
    const d = this.activeDrag;
    const dx = ev.clientX - d.lastX;
    const dy = ev.clientY - d.lastY;
    d.lastX = ev.clientX;
    d.lastY = ev.clientY;

    if (!d.moved && Math.hypot(ev.clientX - d.startX, ev.clientY - d.startY) > 4) {
      d.moved = true;
    }
    if (!d.moved) return;

    if (!d.notifiedDrag) {
      d.notifiedDrag = true;
      this.callbacks.onDragStart();
    }

    if (d.mode === "pan") {
      const mpp = 1 / Math.max(1e-4, this.getPixelsPerMeter());
      const bRad = (this.bearingDeg * Math.PI) / 180;
      const rightX = Math.cos(bRad);
      const rightY = -Math.sin(bRad);
      const fwdX = Math.sin(bRad);
      const fwdY = Math.cos(bRad);
      // Scale forward pan gently by pitch foreshortening so drag feels anchored.
      const pitchScale = 1 / Math.max(0.28, Math.cos((this.pitchDeg * Math.PI) / 180));
      const moveX = (-dx * rightX + dy * fwdX * Math.min(2.6, pitchScale)) * mpp;
      const moveY = (-dx * rightY + dy * fwdY * Math.min(2.6, pitchScale)) * mpp;
      const [cx, cy] = this.frame.clampArma([
        this.targetX + moveX,
        this.targetY + moveY,
      ]);
      this.targetX = cx;
      this.targetY = cy;
      this.applyToCesium();
      this.callbacks.onChanged();
    } else {
      this.bearingDeg = this.normalizeBearing(this.bearingDeg + dx * 0.35);
      this.pitchDeg = Math.max(
        MIN_PITCH_DEG,
        Math.min(MAX_PITCH_DEG, this.pitchDeg - dy * 0.28),
      );
      this.applyToCesium();
      this.reportBearingIfChanged();
      this.callbacks.onChanged();
    }
  };

  private readonly onMouseUp = (ev: MouseEvent): void => {
    const d = this.activeDrag;
    this.activeDrag = null;
    if (!d || this.disposed) return;

    if (d.mode === "orbit" && d.moved) {
      this.suppressNextContextMenu = true;
      return;
    }

    if (d.mode === "pan" && !d.moved && ev.button === 0) {
      this.callbacks.onClick(ev.clientX, ev.clientY, ev.detail);
    }
  };

  private readonly onContextMenu = (ev: MouseEvent): void => {
    ev.preventDefault();
    if (this.suppressNextContextMenu) {
      this.suppressNextContextMenu = false;
      return;
    }
    this.callbacks.onContextMenu(ev.clientX, ev.clientY);
  };

  private readonly onWheel = (ev: WheelEvent): void => {
    if (this.disposed) return;
    ev.preventDefault();
    const factor = Math.exp(ev.deltaY * 0.0012);
    this.distance = this.clampDistance(this.distance * factor);
    this.applyToCesium();
    this.callbacks.onZoom();
    this.callbacks.onChanged();
  };

  private readonly onWindowBlur = (): void => {
    this.activeDrag = null;
    this.touchPoints.clear();
  };

  private readonly onTouchStart = (ev: TouchEvent): void => {
    for (const t of Array.from(ev.changedTouches)) {
      this.touchPoints.set(t.identifier, { x: t.clientX, y: t.clientY });
    }
    if (this.touchPoints.size === 2) {
      const pts = Array.from(this.touchPoints.values());
      this.lastPinchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
    }
  };

  private readonly onTouchMove = (ev: TouchEvent): void => {
    if (this.disposed) return;
    const prev = new Map(this.touchPoints);
    for (const t of Array.from(ev.changedTouches)) {
      this.touchPoints.set(t.identifier, { x: t.clientX, y: t.clientY });
    }
    if (this.touchPoints.size === 1) {
      const t = ev.changedTouches[0];
      const p = prev.get(t.identifier);
      if (!p) return;
      ev.preventDefault();
      const dx = t.clientX - p.x;
      const dy = t.clientY - p.y;
      const mpp = 1 / Math.max(1e-4, this.getPixelsPerMeter());
      const bRad = (this.bearingDeg * Math.PI) / 180;
      const moveX = (-dx * Math.cos(bRad) + dy * Math.sin(bRad)) * mpp;
      const moveY = (dx * Math.sin(bRad) + dy * Math.cos(bRad)) * mpp;
      const [cx, cy] = this.frame.clampArma([this.targetX + moveX, this.targetY + moveY]);
      this.targetX = cx;
      this.targetY = cy;
      this.applyToCesium();
      this.callbacks.onChanged();
    } else if (this.touchPoints.size === 2) {
      ev.preventDefault();
      const pts = Array.from(this.touchPoints.values());
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      if (this.lastPinchDist > 10 && dist > 10) {
        this.distance = this.clampDistance(this.distance * (this.lastPinchDist / dist));
        this.applyToCesium();
        this.callbacks.onZoom();
        this.callbacks.onChanged();
      }
      this.lastPinchDist = dist;
    }
  };

  private readonly onTouchEnd = (ev: TouchEvent): void => {
    for (const t of Array.from(ev.changedTouches)) {
      this.touchPoints.delete(t.identifier);
    }
    if (this.touchPoints.size < 2) this.lastPinchDist = 0;
  };

  private bindEvents(): void {
    this.element.addEventListener("mousedown", this.onMouseDown);
    window.addEventListener("mousemove", this.onMouseMove);
    window.addEventListener("mouseup", this.onMouseUp);
    this.element.addEventListener("contextmenu", this.onContextMenu);
    this.element.addEventListener("wheel", this.onWheel, { passive: false });
    window.addEventListener("blur", this.onWindowBlur);
    this.element.addEventListener("touchstart", this.onTouchStart, { passive: true });
    this.element.addEventListener("touchmove", this.onTouchMove, { passive: false });
    this.element.addEventListener("touchend", this.onTouchEnd);
    this.element.addEventListener("touchcancel", this.onTouchEnd);
  }

  dispose(): void {
    this.disposed = true;
    this.element.removeEventListener("mousedown", this.onMouseDown);
    window.removeEventListener("mousemove", this.onMouseMove);
    window.removeEventListener("mouseup", this.onMouseUp);
    this.element.removeEventListener("contextmenu", this.onContextMenu);
    this.element.removeEventListener("wheel", this.onWheel);
    window.removeEventListener("blur", this.onWindowBlur);
    this.element.removeEventListener("touchstart", this.onTouchStart);
    this.element.removeEventListener("touchmove", this.onTouchMove);
    this.element.removeEventListener("touchend", this.onTouchEnd);
    this.element.removeEventListener("touchcancel", this.onTouchEnd);
  }
}
