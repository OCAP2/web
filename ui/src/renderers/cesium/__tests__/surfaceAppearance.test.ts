import { afterEach, describe, expect, it, vi } from "vitest";
import * as Cesium from "cesium";
import type { CesiumModule } from "../cesiumLoader";
import type { SurfaceTextureKind } from "../surfaceAppearance";

function createFakeCanvasContext(): CanvasRenderingContext2D {
  return {
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 0,
    fillRect: vi.fn(),
    beginPath: vi.fn(),
    arc: vi.fn(),
    ellipse: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
  } as unknown as CanvasRenderingContext2D;
}

function makeFakeCesium(materialFactory?: (opts: { fabric: { type: string } }) => unknown): CesiumModule {
  const MaterialCtor = Object.assign(
    vi.fn(function (opts: { fabric: { type: string } }) {
      if (materialFactory) return materialFactory(opts);
      return {
        type: opts.fabric.type,
        uniforms: {} as Record<string, unknown>,
        destroyed: false,
        isDestroyed(this: { destroyed: boolean }) {
          return this.destroyed;
        },
        destroy: vi.fn(function (this: { destroyed: boolean }) {
          this.destroyed = true;
        }),
      };
    }),
    { DefaultImageId: Cesium.Material.DefaultImageId },
  );

  const MaterialAppearanceCtor = vi.fn(function (opts: unknown) {
    return { kind: "material", ...(opts as object) };
  }) as unknown as typeof Cesium.MaterialAppearance & {
    MaterialSupport: typeof Cesium.MaterialAppearance.MaterialSupport;
  };
  MaterialAppearanceCtor.MaterialSupport = Cesium.MaterialAppearance.MaterialSupport;

  const PerInstanceColorAppearanceCtor = vi.fn(function (opts: unknown) {
    return { kind: "perInstance", ...(opts as object) };
  });

  return {
    Material: MaterialCtor,
    MaterialAppearance: MaterialAppearanceCtor,
    PerInstanceColorAppearance: PerInstanceColorAppearanceCtor,
  } as unknown as CesiumModule;
}

function mockCanvasElement() {
  const origCreate = document.createElement.bind(document);
  return vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
    if (tag === "canvas") {
      const canvas = origCreate("canvas");
      const ctx = createFakeCanvasContext();
      canvas.getContext = (() => ctx) as unknown as HTMLCanvasElement["getContext"];
      return canvas;
    }
    return origCreate(tag);
  }) as typeof document.createElement);
}

describe("surfaceAppearance", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("creates PerInstanceColorAppearance when textured is false without allocating materials", async () => {
    const mod = await import("../surfaceAppearance");
    const fakeCesium = makeFakeCesium();
    const scene = {} as Cesium.Scene;

    const app = mod.createSurfaceAppearance(fakeCesium, scene, "building", false) as unknown as {
      kind: string;
      flat: boolean;
      translucent: boolean;
      closed: boolean;
    };

    expect(app).toEqual({
      kind: "perInstance",
      flat: false,
      translucent: false,
      closed: false,
    });
    expect(fakeCesium.Material).not.toHaveBeenCalled();
  });

  it("builds all 4 triplanar surface materials once per scene and reuses cached instances", async () => {
    const createSpy = mockCanvasElement();
    const mod = await import("../surfaceAppearance");
    const fakeCesium = makeFakeCesium();
    const sceneA = { id: "A" } as unknown as Cesium.Scene;
    const sceneB = { id: "B" } as unknown as Cesium.Scene;

    const kinds: SurfaceTextureKind[] = ["building", "rock", "foliage", "unit"];
    const firstPass = kinds.map(
      (k) =>
        mod.createSurfaceAppearance(fakeCesium, sceneA, k, true) as unknown as {
          material: { type: string };
          fragmentShaderSource: string;
          vertexShaderSource: string;
        },
    );

    expect(firstPass.map((a) => a.material.type)).toEqual([
      "OcapBuildingTriplanar",
      "OcapRockTriplanar",
      "OcapFoliageTriplanar",
      "OcapUnitTriplanar",
    ]);
    expect(fakeCesium.Material).toHaveBeenCalledTimes(4);
    expect(createSpy).toHaveBeenCalledTimes(5); // building, rock, leaf, bark, unit canvases

    for (const app of firstPass) {
      expect(app.vertexShaderSource).toContain("v_enuPos");
      expect(app.fragmentShaderSource).toContain(
        "normalEC = faceforward(normalEC, vec3(0.0, 0.0, 1.0), -normalEC);",
      );
    }

    // Re-requesting on same scene reuses the cached material objects.
    const repeat = mod.createSurfaceAppearance(fakeCesium, sceneA, "rock", true) as unknown as {
      material: { type: string };
    };
    expect(repeat.material).toBe(firstPass[1].material);
    expect(fakeCesium.Material).toHaveBeenCalledTimes(4);

    // A second scene creates its own materials while reusing the cached procedural canvases.
    mod.createSurfaceAppearance(fakeCesium, sceneB, "unit", true);
    expect(fakeCesium.Material).toHaveBeenCalledTimes(8);
    expect(createSpy).toHaveBeenCalledTimes(5);

    mod.destroySurfaceMaterials(sceneA);
    mod.destroySurfaceMaterials(sceneB);
  });

  it("destroys cached materials safely across missing scenes, already-destroyed entries, and thrown errors", async () => {
    mockCanvasElement();
    const mod = await import("../surfaceAppearance");
    const scene = {} as Cesium.Scene;

    // No-op when scene has no cached materials.
    expect(() => mod.destroySurfaceMaterials(scene)).not.toThrow();

    const destroyNormal = vi.fn();
    const destroyNoIsDestroyed = vi.fn();
    const destroyAlreadyDead = vi.fn();
    const destroyThrows = vi.fn(() => {
      throw new Error("context lost");
    });

    const materials: Record<string, unknown> = {
      OcapBuildingTriplanar: { uniforms: {}, isDestroyed: () => false, destroy: destroyNormal },
      OcapRockTriplanar: { uniforms: {}, destroy: destroyNoIsDestroyed },
      OcapFoliageTriplanar: { uniforms: {}, isDestroyed: () => true, destroy: destroyAlreadyDead },
      OcapUnitTriplanar: { uniforms: {}, isDestroyed: () => false, destroy: destroyThrows },
    };

    const fakeCesium = makeFakeCesium((opts) => materials[opts.fabric.type]);
    mod.createSurfaceAppearance(fakeCesium, scene, "building", true);

    expect(() => mod.destroySurfaceMaterials(scene)).not.toThrow();
    expect(destroyNormal).toHaveBeenCalledTimes(1);
    expect(destroyNoIsDestroyed).toHaveBeenCalledTimes(1);
    expect(destroyAlreadyDead).not.toHaveBeenCalled();
    expect(destroyThrows).toHaveBeenCalledTimes(1);

    // Calling destroy again is a no-op because the cache entry was deleted.
    mod.destroySurfaceMaterials(scene);
    expect(destroyNormal).toHaveBeenCalledTimes(1);

    // Recreating on the same scene allocates a fresh material map.
    mod.createSurfaceAppearance(fakeCesium, scene, "building", true);
    expect(fakeCesium.Material).toHaveBeenCalledTimes(8);
  });

  it("ignores non-destroyable material entries during teardown", async () => {
    mockCanvasElement();
    const mod = await import("../surfaceAppearance");
    const scene = {} as Cesium.Scene;

    const materials: Record<string, unknown> = {
      OcapBuildingTriplanar: { uniforms: {} },
      OcapRockTriplanar: { uniforms: {} },
      OcapFoliageTriplanar: { uniforms: {} },
      OcapUnitTriplanar: { uniforms: {}, destroy: "not-a-function" },
    };

    const fakeCesium = makeFakeCesium((opts) => materials[opts.fabric.type]);
    mod.createSurfaceAppearance(fakeCesium, scene, "building", true);

    expect(() => mod.destroySurfaceMaterials(scene)).not.toThrow();
  });

  it("re-initializes real Cesium.Material across multiple scenes without hitting clone Illegal constructor", async () => {
    mockCanvasElement();
    const mod = await import("../surfaceAppearance");
    const scene1 = { id: "real-1" } as unknown as Cesium.Scene;
    const scene2 = { id: "real-2" } as unknown as Cesium.Scene;

    const kinds: SurfaceTextureKind[] = ["building", "rock", "foliage", "unit"];
    const first = kinds.map(
      (k) => mod.createSurfaceAppearance(Cesium, scene1, k, true) as Cesium.MaterialAppearance,
    );
    // Second scene hits Cesium's global Material._materialCache and deep-clones each fabric template.
    const second = kinds.map(
      (k) => mod.createSurfaceAppearance(Cesium, scene2, k, true) as Cesium.MaterialAppearance,
    );

    const expectedUniforms: Array<[number, string]> = [
      [0, "buildingTex"],
      [1, "rockTex"],
      [2, "leafTex"],
      [2, "barkTex"],
      [3, "unitTex"],
    ];
    for (const [idx, key] of expectedUniforms) {
      const m1 = first[idx].material as Cesium.Material & { fabric: { uniforms: Record<string, unknown> } };
      const m2 = second[idx].material as Cesium.Material & { fabric: { uniforms: Record<string, unknown> } };
      expect(m1).not.toBe(m2);
      expect(m1.fabric.uniforms[key]).toBe(Cesium.Material.DefaultImageId);
      expect(m2.fabric.uniforms[key]).toBe(Cesium.Material.DefaultImageId);
      expect(m1.uniforms[key]).toBeInstanceOf(HTMLCanvasElement);
      expect(m2.uniforms[key]).toBeInstanceOf(HTMLCanvasElement);
      expect(m2.uniforms[key]).toBe(m1.uniforms[key]);
    }

    mod.destroySurfaceMaterials(scene1);
    mod.destroySurfaceMaterials(scene2);
  });
});
