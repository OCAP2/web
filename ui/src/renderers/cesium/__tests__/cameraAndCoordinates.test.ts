import { afterEach, describe, expect, it, vi } from "vitest";
import * as Cesium from "cesium";
import { LocalWorldFrame, orthonormalBasisFromDirUp } from "../coordinates";
import { LocalOrbitCamera } from "../camera";

function makePointerEvent(type: string, init: PointerEventInit): PointerEvent {
  if (typeof PointerEvent !== "undefined") {
    return new PointerEvent(type, { bubbles: true, cancelable: true, ...init });
  }
  const ev = new MouseEvent(type, { bubbles: true, cancelable: true, ...init }) as PointerEvent;
  Object.defineProperty(ev, "pointerId", { value: init.pointerId ?? 1 });
  Object.defineProperty(ev, "pointerType", { value: init.pointerType ?? "mouse" });
  return ev;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("LocalWorldFrame uncovered paths", () => {
  const frame = new LocalWorldFrame(Cesium, 4096);

  it("converts Arma <-> local ENU coordinates with default and explicit z", () => {
    expect(frame.armaToLocal(2048, 2048)).toEqual([0, 0, 0]);
    expect(frame.armaToLocal(2148, 1948, 50)).toEqual([100, -100, 50]);
    expect(frame.localToArma(0, 0)).toEqual([2048, 2048, 0]);
    expect(frame.localToArma(100, -100, 50)).toEqual([2148, 1948, 50]);
  });

  it("supports optional result outputs and fixedDirectionToLocal including zero vector", () => {
    const out = new Cesium.Cartesian3();
    expect(frame.armaToFixed(100, 200, 10, out)).toBe(out);
    expect(frame.localDirectionToFixed(1, 0, 0, out)).toBe(out);

    const localDir = frame.fixedDirectionToLocal(out);
    expect(localDir[0]).toBeCloseTo(1, 5);
    expect(localDir[1]).toBeCloseTo(0, 5);
    expect(localDir[2]).toBeCloseTo(0, 5);

    const zeroDir = frame.fixedDirectionToLocal(new Cesium.Cartesian3(0, 0, 0));
    expect(zeroDir).toEqual([0, 0, 0]);

    const matOut = new Cesium.Matrix4();
    expect(frame.unitModelMatrix(100, 200, 0, 45, 2, matOut)).toBe(matOut);
  });

  it("builds patchModelMatrix with default and explicit z and clamps Arma coords", () => {
    const m0 = frame.patchModelMatrix(2048, 2048);
    const p0 = frame.fixedToArma(
      Cesium.Matrix4.multiplyByPoint(m0, new Cesium.Cartesian3(0, 0, 0), new Cesium.Cartesian3()),
    );
    expect(p0[0]).toBeCloseTo(2048, 4);
    expect(p0[1]).toBeCloseTo(2048, 4);
    expect(p0[2]).toBeCloseTo(0, 4);

    const m1 = frame.patchModelMatrix(500, 600, 25);
    const p1 = frame.fixedToArma(
      Cesium.Matrix4.multiplyByPoint(m1, new Cesium.Cartesian3(10, 20, 5), new Cesium.Cartesian3()),
    );
    expect(p1[0]).toBeCloseTo(510, 4);
    expect(p1[1]).toBeCloseTo(620, 4);
    expect(p1[2]).toBeCloseTo(30, 4);

    expect(frame.clampArma([-50, 5000])).toEqual([0, 4096]);
    expect(frame.clampArma([100, 200])).toEqual([100, 200]);
  });

  it("handles zero-length and parallel degenerate vectors in orthonormalBasisFromDirUp", () => {
    // Zero-length dir and up default to forward=(0,1,0), up=(0,0,1).
    const zBasis = orthonormalBasisFromDirUp([0, 0, 0], [0, 0, 0]);
    expect(zBasis.forward).toEqual([0, 1, 0]);
    expect(zBasis.up).toEqual([0, 0, 1]);
    expect(zBasis.right).toEqual([1, 0, 0]);

    // Parallel with |fz| < 0.9 uses fallback axis (0, 0, 1).
    const horizParallel = orthonormalBasisFromDirUp([0, 1, 0], [0, 1, 0]);
    expect(Math.hypot(...horizParallel.right)).toBeCloseTo(1, 5);
    expect(Math.hypot(...horizParallel.up)).toBeCloseTo(1, 5);

    // Parallel with |fz| >= 0.9 uses fallback axis (1, 0, 0).
    const vertParallel = orthonormalBasisFromDirUp([0, 0, 1], [0, 0, 1]);
    expect(Math.hypot(...vertParallel.right)).toBeCloseTo(1, 5);
    expect(Math.hypot(...vertParallel.up)).toBeCloseTo(1, 5);
  });
});

describe("LocalOrbitCamera uncovered paths", () => {
  function setup(opts?: { fovy?: number | undefined; noFrustum?: boolean; worldSize?: number }) {
    const frame = new LocalWorldFrame(Cesium, opts?.worldSize ?? 8192);
    const setView = vi.fn();
    const fakeCesiumCamera = {
      frustum: opts?.noFrustum ? undefined : { fovy: opts?.fovy ?? Math.PI / 3, near: 1, far: 50000 },
      setView,
    } as unknown as Cesium.Camera;
    const el = document.createElement("div");
    const callbacks = {
      sampleGroundZ: vi.fn(() => 10),
      getViewportSize: vi.fn(() => ({ width: 1280, height: 720 })),
      onChanged: vi.fn(),
      onBearingChange: vi.fn(),
      onDragStart: vi.fn(),
      onZoom: vi.fn(),
      onClick: vi.fn(),
      onContextMenu: vi.fn(),
    };
    const cam = new LocalOrbitCamera(
      Cesium,
      fakeCesiumCamera,
      frame,
      el,
      [2000, 3000],
      14,
      callbacks,
    );
    return { cam, el, setView, callbacks };
  }

  it("handles missing frustum, zero fovy fallback, setView, fitBounds, resetCamera, and -180 bearing", () => {
    const { cam, callbacks } = setup({ noFrustum: true });
    expect(cam.getDistance()).toBeGreaterThan(0);

    cam.setView([2500, 3500]);
    expect(cam.getCenter()).toEqual([2500, 3500]);

    cam.setView([1000, 1200], 16);
    expect(cam.getCenter()).toEqual([1000, 1200]);

    cam.fitBounds([1000, 2000], [1400, 2600]);
    expect(cam.getCenter()).toEqual([1200, 2300]);

    // Degenerate zero-span bounds clamp to minimum 25m span.
    cam.fitBounds([2000, 2000], [2000, 2000]);
    expect(cam.getDistance()).toBeGreaterThanOrEqual(20);

    // Bearing -180 normalizes to +180 and triggers bearing callback.
    cam.restoreCamera({ x: 2000, y: 2000, zoom: 15, bearing: -180, pitch: 50, style: 0 });
    expect(cam.getBearing()).toBe(180);
    expect(callbacks.onBearingChange).toHaveBeenCalledWith(180);

    // resetCamera resets bearing to 0 and pitch to default 55.
    cam.resetCamera();
    expect(cam.getBearing()).toBe(0);
    expect(cam.getPitch()).toBe(55);
    expect(callbacks.onBearingChange).toHaveBeenLastCalledWith(0);

    // Bearing change <= 0.2 does not emit onBearingChange again.
    const callsBefore = callbacks.onBearingChange.mock.calls.length;
    cam.restoreCamera({ x: 2000, y: 2000, zoom: 15, bearing: 0.1, pitch: 55, style: 0 });
    expect(callbacks.onBearingChange.mock.calls.length).toBe(callsBefore);

    cam.dispose();
  });

  it("handles pointer capture failures, middle/ctrl orbit, ignored buttons, and double-click timeout/distance", () => {
    const { cam, el, callbacks } = setup();
    el.setPointerCapture = vi.fn(() => {
      throw new Error("cannot capture");
    });
    el.releasePointerCapture = vi.fn(() => {
      throw new Error("cannot release");
    });

    // Ignored button (e.g. button 3) does not start drag.
    el.dispatchEvent(makePointerEvent("pointerdown", { pointerId: 90, pointerType: "mouse", button: 3, clientX: 50, clientY: 50 }));
    window.dispatchEvent(makePointerEvent("pointermove", { pointerId: 90, pointerType: "mouse", clientX: 120, clientY: 120 }));
    window.dispatchEvent(makePointerEvent("pointerup", { pointerId: 90, pointerType: "mouse", clientX: 120, clientY: 120 }));
    expect(callbacks.onDragStart).not.toHaveBeenCalled();

    // Small mouse move (<= 4px) does not trigger drag.
    el.dispatchEvent(makePointerEvent("pointerdown", { pointerId: 1, pointerType: "mouse", button: 0, clientX: 100, clientY: 100 }));
    // Second pointerdown while activeDrag exists is ignored.
    el.dispatchEvent(makePointerEvent("pointerdown", { pointerId: 2, pointerType: "mouse", button: 0, clientX: 10, clientY: 10 }));
    // Move with mismatched pointerId is ignored.
    window.dispatchEvent(makePointerEvent("pointermove", { pointerId: 99, pointerType: "mouse", clientX: 300, clientY: 300 }));
    // Small move <= 4px stays non-dragged.
    window.dispatchEvent(makePointerEvent("pointermove", { pointerId: 1, pointerType: "mouse", clientX: 102, clientY: 102 }));
    expect(callbacks.onDragStart).not.toHaveBeenCalled();
    // Up with mismatched pointerId is ignored.
    window.dispatchEvent(makePointerEvent("pointerup", { pointerId: 99, pointerType: "mouse", clientX: 102, clientY: 102 }));
    // Release click triggers onClick count 1.
    window.dispatchEvent(makePointerEvent("pointerup", { pointerId: 1, pointerType: "mouse", clientX: 102, clientY: 102 }));
    expect(callbacks.onClick).toHaveBeenLastCalledWith(102, 102, 1);

    // Click far away resets click count to 1.
    el.dispatchEvent(makePointerEvent("pointerdown", { pointerId: 3, pointerType: "mouse", button: 0, clientX: 400, clientY: 400 }));
    window.dispatchEvent(makePointerEvent("pointerup", { pointerId: 3, pointerType: "mouse", clientX: 400, clientY: 400 }));
    expect(callbacks.onClick).toHaveBeenLastCalledWith(400, 400, 1);

    // Middle-button orbit changes bearing and notifies callback.
    const bearingBeforeMid = cam.getBearing();
    el.dispatchEvent(makePointerEvent("pointerdown", { pointerId: 4, pointerType: "mouse", button: 1, clientX: 200, clientY: 200 }));
    window.dispatchEvent(makePointerEvent("pointermove", { pointerId: 4, pointerType: "mouse", clientX: 240, clientY: 180 }));
    // Second move during the same drag does not emit onDragStart again.
    const dragsBeforeSecond = callbacks.onDragStart.mock.calls.length;
    window.dispatchEvent(makePointerEvent("pointermove", { pointerId: 4, pointerType: "mouse", clientX: 250, clientY: 175 }));
    expect(callbacks.onDragStart.mock.calls.length).toBe(dragsBeforeSecond);
    window.dispatchEvent(makePointerEvent("pointerup", { pointerId: 4, pointerType: "mouse", clientX: 250, clientY: 175 }));
    expect(cam.getBearing()).not.toBe(bearingBeforeMid);
    expect(callbacks.onBearingChange).toHaveBeenCalled();

    // Ctrl+left-button orbit adjusts both bearing and pitch.
    const bearingBeforeCtrl = cam.getBearing();
    const pitchBeforeCtrl = cam.getPitch();
    el.dispatchEvent(makePointerEvent("pointerdown", { pointerId: 5, pointerType: "mouse", button: 0, ctrlKey: true, clientX: 200, clientY: 200 }));
    window.dispatchEvent(makePointerEvent("pointermove", { pointerId: 5, pointerType: "mouse", clientX: 250, clientY: 190 }));
    window.dispatchEvent(makePointerEvent("pointerup", { pointerId: 5, pointerType: "mouse", clientX: 250, clientY: 190 }));
    expect(cam.getBearing()).not.toBe(bearingBeforeCtrl);
    expect(cam.getPitch()).not.toBe(pitchBeforeCtrl);

    // Pointercancel with non-matching pointerId keeps drag active; lostpointercapture clears it so later moves are ignored.
    el.dispatchEvent(makePointerEvent("pointerdown", { pointerId: 6, pointerType: "mouse", button: 0, clientX: 50, clientY: 50 }));
    window.dispatchEvent(makePointerEvent("pointercancel", { pointerId: 999, pointerType: "mouse" }));
    const centerBeforeDrag = cam.getCenter();
    window.dispatchEvent(makePointerEvent("pointermove", { pointerId: 6, pointerType: "mouse", clientX: 80, clientY: 80 }));
    const centerAfterDrag = cam.getCenter();
    expect(centerAfterDrag).not.toEqual(centerBeforeDrag);
    el.dispatchEvent(makePointerEvent("lostpointercapture", { pointerId: 6, pointerType: "mouse" }));
    const changedAfterLost = callbacks.onChanged.mock.calls.length;
    window.dispatchEvent(makePointerEvent("pointermove", { pointerId: 6, pointerType: "mouse", clientX: 160, clientY: 160 }));
    expect(cam.getCenter()).toEqual(centerAfterDrag);
    expect(callbacks.onChanged.mock.calls.length).toBe(changedAfterLost);

    cam.dispose();
  });

  it("handles touch edge cases: capture throw, unknown move, pinch with small distance, cancel, and 3-finger touch", () => {
    const { cam, el, callbacks } = setup();
    el.setPointerCapture = vi.fn(() => {
      throw new Error("no touch capture");
    });
    el.releasePointerCapture = vi.fn(() => {
      throw new Error("no touch release");
    });

    // Move for unknown touch pointerId is ignored.
    window.dispatchEvent(makePointerEvent("pointermove", { pointerId: 55, pointerType: "touch", clientX: 10, clientY: 10 }));

    // 1-finger move <= 6px keeps moved false, > 6px marks moved and calls onDragStart.
    el.dispatchEvent(makePointerEvent("pointerdown", { pointerId: 10, pointerType: "touch", clientX: 100, clientY: 100 }));
    window.dispatchEvent(makePointerEvent("pointermove", { pointerId: 10, pointerType: "touch", clientX: 103, clientY: 100 }));
    expect(callbacks.onDragStart).not.toHaveBeenCalled();
    window.dispatchEvent(makePointerEvent("pointermove", { pointerId: 10, pointerType: "touch", clientX: 120, clientY: 100 }));
    expect(callbacks.onDragStart).toHaveBeenCalledTimes(1);
    window.dispatchEvent(makePointerEvent("pointerup", { pointerId: 10, pointerType: "touch", clientX: 120, clientY: 100 }));
    expect(callbacks.onClick).not.toHaveBeenCalled();

    // 2-finger pinch with initial distance <= 10 skips zoom update; 3rd finger ignored.
    el.dispatchEvent(makePointerEvent("pointerdown", { pointerId: 20, pointerType: "touch", clientX: 100, clientY: 100 }));
    el.dispatchEvent(makePointerEvent("pointerdown", { pointerId: 21, pointerType: "touch", clientX: 104, clientY: 100 }));
    window.dispatchEvent(makePointerEvent("pointermove", { pointerId: 21, pointerType: "touch", clientX: 106, clientY: 100 }));
    expect(callbacks.onZoom).not.toHaveBeenCalled();

    // 3rd and 4th fingers leave camera center/distance unchanged and cancel cleanly.
    const centerBefore3 = cam.getCenter();
    const distBefore3 = cam.getDistance();
    const changedBefore3 = callbacks.onChanged.mock.calls.length;
    el.dispatchEvent(makePointerEvent("pointerdown", { pointerId: 22, pointerType: "touch", clientX: 300, clientY: 300 }));
    window.dispatchEvent(makePointerEvent("pointermove", { pointerId: 22, pointerType: "touch", clientX: 350, clientY: 350 }));
    expect(cam.getCenter()).toEqual(centerBefore3);
    expect(cam.getDistance()).toBe(distBefore3);
    expect(callbacks.onChanged.mock.calls.length).toBe(changedBefore3);
    // Cancel one of 4 touch pointers (still >= 2 remaining), lift one, then cancel remaining pointers.
    el.dispatchEvent(makePointerEvent("pointerdown", { pointerId: 23, pointerType: "touch", clientX: 400, clientY: 400 }));
    window.dispatchEvent(makePointerEvent("pointerup", { pointerId: 23, pointerType: "touch", clientX: 400, clientY: 400 }));
    window.dispatchEvent(makePointerEvent("pointercancel", { pointerId: 22, pointerType: "touch" }));
    window.dispatchEvent(makePointerEvent("pointercancel", { pointerId: 21, pointerType: "touch" }));
    window.dispatchEvent(makePointerEvent("pointercancel", { pointerId: 20, pointerType: "touch" }));
    // After all pointers are cancelled, stray moves have no effect and no click fires.
    window.dispatchEvent(makePointerEvent("pointermove", { pointerId: 20, pointerType: "touch", clientX: 500, clientY: 500 }));
    expect(cam.getCenter()).toEqual(centerBefore3);
    expect(cam.getDistance()).toBe(distBefore3);
    expect(callbacks.onChanged.mock.calls.length).toBe(changedBefore3);
    expect(callbacks.onClick).not.toHaveBeenCalled();

    // Touch cancel when touchTap matches clears tap.
    el.dispatchEvent(makePointerEvent("pointerdown", { pointerId: 30, pointerType: "touch", clientX: 50, clientY: 50 }));
    window.dispatchEvent(makePointerEvent("pointercancel", { pointerId: 30, pointerType: "touch" }));
    window.dispatchEvent(makePointerEvent("pointerup", { pointerId: 30, pointerType: "touch", clientX: 50, clientY: 50 }));
    expect(callbacks.onClick).not.toHaveBeenCalled();

    // Disposed guards ignore subsequent events and applyToCesium calls.
    cam.dispose();
    const onChangedCount = callbacks.onChanged.mock.calls.length;
    cam.applyToCesium();
    el.dispatchEvent(makePointerEvent("pointerdown", { pointerId: 40, pointerType: "mouse", button: 0, clientX: 10, clientY: 10 }));
    window.dispatchEvent(makePointerEvent("pointermove", { pointerId: 40, pointerType: "mouse", clientX: 100, clientY: 100 }));
    el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -100 }));
    expect(callbacks.onChanged.mock.calls.length).toBe(onChangedCount);
  });

  it("supports smooth WASD camera panning relative to bearing, Shift boost, input guards, blur, and dispose", () => {
    const rafQueue = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    });
    const cancelSpy = vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation((id: number) => {
      rafQueue.delete(id);
    });
    const stepRaf = (ts: number) => {
      const entries = Array.from(rafQueue.entries());
      rafQueue.clear();
      for (const [, cb] of entries) cb(ts);
    };

    const { cam, callbacks } = setup();
    const startCenter = cam.getCenter();

    // Non-WASD, modifier combos, and editable targets are ignored.
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyQ", key: "q" }));
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyW", key: "w", ctrlKey: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyA", key: "a", altKey: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyS", key: "s", metaKey: true }));
    for (const tag of ["input", "textarea", "select"] as const) {
      const field = document.createElement(tag);
      document.body.appendChild(field);
      field.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyW", key: "w", bubbles: true }));
      field.remove();
    }
    const editable = document.createElement("div");
    Object.defineProperty(editable, "isContentEditable", { value: true });
    document.body.appendChild(editable);
    editable.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyW", key: "w", bubbles: true }));
    editable.remove();
    expect(rafQueue.size).toBe(0);

    // Pressing W at bearing 0 moves north (+Y) and notifies onDragStart once.
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyW", key: "w" }));
    expect(rafQueue.size).toBe(1);
    stepRaf(100);
    const afterFirstW = cam.getCenter();
    expect(afterFirstW[1]).toBeGreaterThan(startCenter[1]);
    expect(afterFirstW[0]).toBeCloseTo(startCenter[0], 5);
    expect(callbacks.onDragStart).toHaveBeenCalledTimes(1);

    // Second frame with Shift held moves faster (2.5x).
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "ShiftLeft", key: "Shift", shiftKey: true }));
    stepRaf(120);
    const stepShiftDist = cam.getCenter()[1] - afterFirstW[1];
    window.dispatchEvent(new KeyboardEvent("keyup", { code: "ShiftLeft", key: "Shift", shiftKey: false }));
    const beforeNormal = cam.getCenter()[1];
    stepRaf(140);
    const stepNormalDist = cam.getCenter()[1] - beforeNormal;
    expect(stepShiftDist).toBeGreaterThan(stepNormalDist * 2.0);

    // Opposing W+S keys cancel movement without error.
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyS", key: "s" }));
    const beforeCancel = cam.getCenter();
    stepRaf(160);
    expect(cam.getCenter()).toEqual(beforeCancel);

    // Releasing W leaves S moving south; adding A moves diagonally (normalized) at bearing 90.
    window.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyW", key: "w" }));
    window.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyQ", key: "q" })); // unrelated keyup ignored
    cam.restoreCamera({ x: 4000, y: 4000, zoom: 14, bearing: 90, pitch: 55, style: 0 });
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyA", key: "a" }));
    stepRaf(180);
    const afterDiag = cam.getCenter();
    // At bearing 90: fwd = (+X), right = (-Y), so S (-fwd = -X) and A (-right = +Y)
    expect(afterDiag[0]).toBeLessThan(4000);
    expect(afterDiag[1]).toBeGreaterThan(4000);

    // Releasing remaining keys stops the rAF loop.
    window.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyS", key: "s" }));
    window.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyA", key: "a" }));
    expect(rafQueue.size).toBe(0);
    expect(cancelSpy).toHaveBeenCalled();

    // Clamping at world edge (0, 0) while holding S does not emit redundant onChanged.
    cam.setView([0, 0]);
    const changedAtEdge = callbacks.onChanged.mock.calls.length;
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyS", key: "s" }));
    stepRaf(200);
    expect(cam.getCenter()).toEqual([0, 0]);
    expect(callbacks.onChanged.mock.calls.length).toBe(changedAtEdge);

    // Window blur clears held keys and stops loop.
    window.dispatchEvent(new Event("blur"));
    expect(rafQueue.size).toBe(0);

    // KeyD moves east at bearing 0, and dispose clears loop + ignores further keydown.
    cam.restoreCamera({ x: 2000, y: 2000, zoom: 14, bearing: 0, pitch: 55, style: 0 });
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyD", key: "d" }));
    stepRaf(220);
    expect(cam.getCenter()[0]).toBeGreaterThan(2000);

    // Stepping after dispose exits cleanly, and keydown after dispose is ignored.
    const pendingCb = Array.from(rafQueue.values())[0];
    cam.dispose();
    pendingCb?.(240);
    window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyW", key: "w" }));
    expect(rafQueue.size).toBe(0);
  });
});
