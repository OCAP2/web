import type { CesiumModule } from "./cesiumLoader";
import type { Appearance, Scene } from "cesium";

export type SurfaceTextureKind = "building" | "rock" | "foliage" | "unit";

interface TextureSet {
  building: HTMLCanvasElement;
  rock: HTMLCanvasElement;
  leaf: HTMLCanvasElement;
  bark: HTMLCanvasElement;
  unit: HTMLCanvasElement;
}

let cachedTextures: TextureSet | null = null;

/** Deterministic fast PRNG for reproducible seamless surface textures. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeCanvas(size: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement("canvas");
  c.width = size;
  c.height = size;
  const ctx = c.getContext("2d")!;
  return [c, ctx];
}

/**
 * Paint a clean, material-agnostic weathered concrete / stucco / architectural stone
 * grain (no artificial brick grids or forced roof colors so concrete, metal, plaster,
 * piers, and roofs all keep their original model appearance intact).
 */
function createBuildingSurfaceTexture(): HTMLCanvasElement {
  const S = 512;
  const [c, ctx] = makeCanvas(S);
  const rand = mulberry32(101);

  ctx.fillStyle = "#c8c8c8";
  ctx.fillRect(0, 0, S, S);

  // Broad, soft multi-scale weathered plaster / concrete tonal clouds (seamless)
  for (let i = 0; i < 420; i++) {
    const x = rand() * S;
    const y = rand() * S;
    const r = 16 + rand() * 58;
    const dark = rand() > 0.48;
    ctx.fillStyle = dark ? "rgba(70, 68, 64, 0.065)" : "rgba(255, 254, 250, 0.075)";
    for (const ox of [-S, 0, S]) {
      for (const oy of [-S, 0, S]) {
        if (x + ox + r < 0 || x + ox - r > S || y + oy + r < 0 || y + oy - r > S) continue;
        ctx.beginPath();
        ctx.arc(x + ox, y + oy, r, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  // Medium organic surface variation blotches
  for (let i = 0; i < 650; i++) {
    const x = rand() * S;
    const y = rand() * S;
    const rx = 6 + rand() * 22;
    const ry = 4 + rand() * 16;
    const ang = rand() * Math.PI * 2;
    const lum = Math.round(130 + rand() * 110);
    ctx.fillStyle = `rgba(${lum}, ${lum}, ${lum - 2}, 0.14)`;
    for (const ox of [-S, 0, S]) {
      for (const oy of [-S, 0, S]) {
        if (x + ox + rx < 0 || x + ox - rx > S || y + oy + rx < 0 || y + oy - rx > S) continue;
        ctx.beginPath();
        ctx.ellipse(x + ox, y + oy, rx, ry, ang, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  // Fine mineral / stucco aggregate speckle
  for (let i = 0; i < 5500; i++) {
    const x = rand() * S;
    const y = rand() * S;
    ctx.fillStyle = rand() > 0.5 ? "rgba(45, 44, 42, 0.16)" : "rgba(255, 255, 252, 0.14)";
    ctx.fillRect(x, y, 2, 2);
  }

  return c;
}

/** Paint a natural weathered granite / earth rock texture for boulders and dug trenches. */
function createRockTexture(): HTMLCanvasElement {
  const S = 512;
  const [c, ctx] = makeCanvas(S);
  const rand = mulberry32(303);

  ctx.fillStyle = "#bebcb6";
  ctx.fillRect(0, 0, S, S);

  // Layered stone facets & mineral mottling
  for (let i = 0; i < 460; i++) {
    const x = rand() * S;
    const y = rand() * S;
    const rx = 14 + rand() * 58;
    const ry = 8 + rand() * 30;
    const shade = Math.round(80 + rand() * 155);
    ctx.fillStyle = `rgba(${shade}, ${shade - 1}, ${shade - 4}, 0.28)`;
    for (const ox of [-S, 0, S]) {
      for (const oy of [-S, 0, S]) {
        if (x + ox + rx < 0 || x + ox - rx > S || y + oy + ry < 0 || y + oy - ry > S) continue;
        ctx.beginPath();
        ctx.ellipse(x + ox, y + oy, rx, ry, (rand() - 0.5) * 0.7, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  // Organic dark mineral veins / subtle rock fractures
  for (let i = 0; i < 65; i++) {
    let x = rand() * S;
    let y = rand() * S;
    ctx.beginPath();
    ctx.moveTo(x, y);
    const segs = 4 + Math.floor(rand() * 5);
    for (let s = 0; s < segs; s++) {
      x += (rand() - 0.5) * 76;
      y += (rand() - 0.35) * 46;
      ctx.lineTo(x, y);
    }
    ctx.strokeStyle = "rgba(28, 27, 24, 0.44)";
    ctx.lineWidth = 1.8 + rand() * 2.4;
    ctx.stroke();

    ctx.strokeStyle = "rgba(248, 246, 240, 0.20)";
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  // Fine mineral grain
  for (let i = 0; i < 3600; i++) {
    const x = rand() * S;
    const y = rand() * S;
    ctx.fillStyle = rand() > 0.5 ? "rgba(28, 26, 24, 0.22)" : "rgba(250, 248, 242, 0.18)";
    ctx.fillRect(x, y, 2, 2);
  }

  return c;
}

/** Paint a natural multi-layered dappled leaf-cluster canopy texture. */
function createLeafTexture(): HTMLCanvasElement {
  const S = 512;
  const [c, ctx] = makeCanvas(S);
  const rand = mulberry32(404);

  ctx.fillStyle = "#566846";
  ctx.fillRect(0, 0, S, S);

  const passes: Array<{ count: number; minR: number; maxR: number; lumMin: number; lumMax: number }> = [
    { count: 280, minR: 20, maxR: 44, lumMin: 75, lumMax: 125 },
    { count: 460, minR: 12, maxR: 28, lumMin: 135, lumMax: 200 },
    { count: 420, minR: 7, maxR: 17, lumMin: 195, lumMax: 245 },
  ];

  for (const pass of passes) {
    for (let i = 0; i < pass.count; i++) {
      const x = rand() * S;
      const y = rand() * S;
      const rx = pass.minR + rand() * (pass.maxR - pass.minR);
      const ry = rx * (0.52 + rand() * 0.4);
      const ang = rand() * Math.PI * 2;
      const lum = Math.round(pass.lumMin + rand() * (pass.lumMax - pass.lumMin));
      const gBoost = Math.min(255, lum + 14);
      const bDrop = Math.max(20, lum - 18);
      ctx.fillStyle = `rgba(${lum}, ${gBoost}, ${bDrop}, 0.85)`;
      for (const ox of [-S, 0, S]) {
        for (const oy of [-S, 0, S]) {
          if (x + ox + rx < 0 || x + ox - rx > S || y + oy + rx < 0 || y + oy - rx > S) continue;
          ctx.beginPath();
          ctx.ellipse(x + ox, y + oy, rx, ry, ang, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
  }

  return c;
}

/** Paint a vertical furrowed tree-bark texture. */
function createBarkTexture(): HTMLCanvasElement {
  const S = 256;
  const [c, ctx] = makeCanvas(S);
  const rand = mulberry32(505);

  ctx.fillStyle = "#a2927e";
  ctx.fillRect(0, 0, S, S);

  for (let i = 0; i < 120; i++) {
    const x = rand() * S;
    const w = 2 + rand() * 7;
    ctx.fillStyle = rand() > 0.45 ? "rgba(38, 28, 18, 0.42)" : "rgba(232, 218, 198, 0.24)";
    ctx.fillRect(x, 0, w, S);
  }
  for (let i = 0; i < 650; i++) {
    const x = rand() * S;
    const y = rand() * S;
    ctx.fillStyle = "rgba(30, 22, 14, 0.30)";
    ctx.fillRect(x, y, 2, 10 + rand() * 26);
  }
  return c;
}

/** Paint subtle matte tactical fabric/metal micro-grain for 3D units & vehicles. */
function createUnitTexture(): HTMLCanvasElement {
  const S = 256;
  const [c, ctx] = makeCanvas(S);
  const rand = mulberry32(606);

  ctx.fillStyle = "#d2d2d2";
  ctx.fillRect(0, 0, S, S);

  for (let i = 0; i < 2600; i++) {
    const x = rand() * S;
    const y = rand() * S;
    ctx.fillStyle = rand() > 0.5 ? "rgba(50, 54, 58, 0.14)" : "rgba(255, 255, 255, 0.12)";
    ctx.fillRect(x, y, 3, 3);
  }
  return c;
}

function getTextureSet(): TextureSet {
  if (!cachedTextures) {
    cachedTextures = {
      building: createBuildingSurfaceTexture(),
      rock: createRockTexture(),
      leaf: createLeafTexture(),
      bark: createBarkTexture(),
      unit: createUnitTexture(),
    };
  }
  return cachedTextures;
}

const TEXTURED_VERTEX_SHADER = `
in vec3 position3DHigh;
in vec3 position3DLow;
in vec3 normal;
in vec4 color;
in float batchId;

out vec3 v_positionEC;
out vec3 v_normalEC;
out vec4 v_color;
out vec3 v_enuPos;
out vec3 v_enuNormal;

void main()
{
    vec4 p = czm_computePosition();

    v_positionEC = (czm_modelViewRelativeToEye * p).xyz;
    v_normalEC = czm_normal * normal;
    v_color = color;

    // Continuous local ENU metres relative to the WGS84 anchor (lon=0, lat=0: E=Y, N=Z, U=X).
    // No mod() in the vertex shader so triangles never wrap or smear across grid boundaries.
    vec3 localEcef = (position3DHigh - vec3(6378137.0, 0.0, 0.0)) + position3DLow;
    v_enuPos = vec3(localEcef.y, localEcef.z, localEcef.x);
    v_enuNormal = vec3(normal.y, normal.z, normal.x);

    gl_Position = czm_modelViewProjectionRelativeToEye * p;
}
`;

const MATERIAL_FRAGMENT_SHADER = `
in vec3 v_positionEC;
in vec3 v_normalEC;

void main()
{
    vec3 positionToEyeEC = -v_positionEC;
    vec3 normalEC = normalize(v_normalEC);
    // Open/double-sided building and foliage meshes can contain single-plane walls
    // or inverted faces; always orient the lighting normal toward the viewer so
    // coplanar triangles on flat walls never render dark-inverted.
    normalEC = faceforward(normalEC, vec3(0.0, 0.0, 1.0), -normalEC);

    czm_materialInput materialInput;
    materialInput.normalEC = normalEC;
    materialInput.positionToEyeEC = positionToEyeEC;
    czm_material material = czm_getMaterial(materialInput);

    out_FragColor = czm_phong(normalize(positionToEyeEC), material, czm_lightDirectionEC);
}
`;

function createTriplanarMaterial(
  Cesium: CesiumModule,
  type: string,
  textures: Record<string, HTMLCanvasElement>,
  source: string,
) {
  // Cesium caches each custom fabric template globally by type and deep-clones
  // cachedMaterial.fabric via `new value.constructor()` on subsequent scenes.
  // Passing HTMLCanvasElement directly in fabric.uniforms throws
  // `TypeError: Illegal constructor` when re-entering 3D or switching
  // recordings. Use DefaultImageId placeholders in the template and bind the
  // live canvas elements on `material.uniforms` afterward.
  const defaultImage = Cesium.Material.DefaultImageId ?? "czm_defaultImage";
  const fabricUniforms: Record<string, string> = {};
  for (const key of Object.keys(textures)) {
    fabricUniforms[key] = defaultImage;
  }
  const material = new Cesium.Material({
    translucent: false,
    fabric: {
      type,
      uniforms: fabricUniforms,
      source,
    },
  });
  const uniforms = (material as { uniforms?: Record<string, unknown> }).uniforms;
  if (uniforms) {
    for (const [key, canvas] of Object.entries(textures)) {
      uniforms[key] = canvas;
    }
  }
  return material;
}

function createBuildingMaterial(Cesium: CesiumModule, tex: TextureSet) {
  return createTriplanarMaterial(
    Cesium,
    "OcapBuildingTriplanar",
    { buildingTex: tex.building },
    `
in vec4 v_color;
in vec3 v_enuPos;
in vec3 v_enuNormal;

czm_material czm_getMaterial(czm_materialInput materialInput)
{
    czm_material material = czm_getDefaultMaterial(materialInput);
    vec4 vc = czm_gammaCorrect(v_color);
    float dist = length(materialInput.positionToEyeEC);
    float texFade = 1.0 - smoothstep(260.0, 780.0, dist);

    vec3 w = pow(abs(normalize(v_enuNormal)), vec3(4.0));
    w /= max(0.001, w.x + w.y + w.z);
    vec3 tx = texture(buildingTex, fract(v_enuPos.yz * 0.14)).rgb;
    vec3 ty = texture(buildingTex, fract(v_enuPos.xz * 0.14)).rgb;
    vec3 tz = texture(buildingTex, fract(v_enuPos.xy * 0.14)).rgb;
    vec3 bTex = tx * w.x + ty * w.y + tz * w.z;

    // Gentle centered modulation preserves original model colors & geometry intact
    vec3 detail = mix(vec3(1.0), 0.72 + bTex * 0.36, texFade);

    material.diffuse = clamp(vc.rgb * detail, 0.0, 1.0);
    material.alpha = vc.a;
    return material;
}
`,
  );
}

function createRockMaterial(Cesium: CesiumModule, tex: TextureSet) {
  return createTriplanarMaterial(
    Cesium,
    "OcapRockTriplanar",
    { rockTex: tex.rock },
    `
in vec4 v_color;
in vec3 v_enuPos;
in vec3 v_enuNormal;

czm_material czm_getMaterial(czm_materialInput materialInput)
{
    czm_material material = czm_getDefaultMaterial(materialInput);
    vec4 vc = czm_gammaCorrect(v_color);
    float dist = length(materialInput.positionToEyeEC);
    float texFade = 1.0 - smoothstep(320.0, 900.0, dist);

    vec3 w = pow(abs(normalize(v_enuNormal)), vec3(4.0));
    w /= max(0.001, w.x + w.y + w.z);
    vec3 tx = texture(rockTex, fract(v_enuPos.yz * 0.13)).rgb;
    vec3 ty = texture(rockTex, fract(v_enuPos.xz * 0.13)).rgb;
    vec3 tz = texture(rockTex, fract(v_enuPos.xy * 0.13)).rgb;
    vec3 rTex = tx * w.x + ty * w.y + tz * w.z;
    vec3 detail = mix(vec3(1.0), 0.62 + rTex * 0.56, texFade);

    material.diffuse = clamp(vc.rgb * detail, 0.0, 1.0);
    material.alpha = vc.a;
    return material;
}
`,
  );
}

function createFoliageMaterial(Cesium: CesiumModule, tex: TextureSet) {
  return createTriplanarMaterial(
    Cesium,
    "OcapFoliageTriplanar",
    { leafTex: tex.leaf, barkTex: tex.bark },
    `
in vec4 v_color;
in vec3 v_enuPos;
in vec3 v_enuNormal;

czm_material czm_getMaterial(czm_materialInput materialInput)
{
    czm_material material = czm_getDefaultMaterial(materialInput);
    vec4 vc = czm_gammaCorrect(v_color);
    float dist = length(materialInput.positionToEyeEC);
    float texFade = 1.0 - smoothstep(260.0, 760.0, dist);

    vec3 w = pow(abs(normalize(v_enuNormal)), vec3(3.0));
    w /= max(0.001, w.x + w.y + w.z);
    vec3 lTex =
        texture(leafTex, fract(v_enuPos.yz * 0.20)).rgb * w.x +
        texture(leafTex, fract(v_enuPos.xz * 0.20)).rgb * w.y +
        texture(leafTex, fract(v_enuPos.xy * 0.20)).rgb * w.z;
    vec3 bTex = texture(barkTex, fract(vec2((v_enuPos.x + v_enuPos.y) * 0.35, v_enuPos.z * 0.20))).rgb;

    float isLeaf = step(v_color.r * 1.05, v_color.g);
    vec3 rawDetail = mix(0.64 + bTex * 0.56, 0.58 + lTex * 0.72, isLeaf);
    vec3 detail = mix(vec3(1.0), rawDetail, texFade);

    material.diffuse = clamp(vc.rgb * detail, 0.0, 1.0);
    material.alpha = vc.a;
    return material;
}
`,
  );
}

function createUnitMaterial(Cesium: CesiumModule, tex: TextureSet) {
  return createTriplanarMaterial(
    Cesium,
    "OcapUnitTriplanar",
    { unitTex: tex.unit },
    `
in vec4 v_color;
in vec3 v_enuPos;
in vec3 v_enuNormal;

czm_material czm_getMaterial(czm_materialInput materialInput)
{
    czm_material material = czm_getDefaultMaterial(materialInput);
    vec4 vc = czm_gammaCorrect(v_color);
    float dist = length(materialInput.positionToEyeEC);
    float texFade = 1.0 - smoothstep(160.0, 450.0, dist);

    vec3 w = pow(abs(normalize(v_enuNormal)), vec3(3.0));
    w /= max(0.001, w.x + w.y + w.z);
    vec3 uTex =
        texture(unitTex, fract(v_enuPos.yz * 0.45)).rgb * w.x +
        texture(unitTex, fract(v_enuPos.xz * 0.45)).rgb * w.y +
        texture(unitTex, fract(v_enuPos.xy * 0.45)).rgb * w.z;
    vec3 detail = mix(vec3(1.0), 0.84 + uTex * 0.22, texFade);

    material.diffuse = clamp(vc.rgb * detail, 0.0, 1.0);
    material.alpha = vc.a;
    return material;
}
`,
  );
}

const materialCache = new WeakMap<Scene, Record<SurfaceTextureKind, unknown>>();

/** Explicitly destroy cached surface materials & their GPU textures when a Scene is disposed. */
export function destroySurfaceMaterials(scene: Scene): void {
  const map = materialCache.get(scene);
  if (!map) return;
  for (const mat of Object.values(map)) {
    try {
      const m = mat as { isDestroyed?: () => boolean; destroy?: () => void };
      if (m && typeof m.destroy === "function" && (!m.isDestroyed || !m.isDestroyed())) {
        m.destroy();
      }
    } catch {
      // Ignore teardown errors during context loss.
    }
  }
  materialCache.delete(scene);
}

function getOrCreateMaterial(Cesium: CesiumModule, scene: Scene, kind: SurfaceTextureKind) {
  let map = materialCache.get(scene);
  if (!map) {
    const tex = getTextureSet();
    map = {
      building: createBuildingMaterial(Cesium, tex),
      rock: createRockMaterial(Cesium, tex),
      foliage: createFoliageMaterial(Cesium, tex),
      unit: createUnitMaterial(Cesium, tex),
    };
    materialCache.set(scene, map);
  }
  return map[kind];
}

/**
 * Create a batched vertex-color Cesium appearance with optional continuous
 * triplanar surface grain (weathered architectural plaster/concrete, natural
 * granite rock, dappled foliage/bark, and subtle matte unit grain) at zero
 * extra draw calls and without distorting model geometry or colors.
 */
export function createSurfaceAppearance(
  Cesium: CesiumModule,
  scene: Scene,
  kind: SurfaceTextureKind,
  textured: boolean,
): Appearance {
  if (!textured) {
    return new Cesium.PerInstanceColorAppearance({
      flat: false,
      translucent: false,
      closed: false,
    });
  }
  const material = getOrCreateMaterial(Cesium, scene, kind) as InstanceType<CesiumModule["Material"]>;
  return new Cesium.MaterialAppearance({
    material,
    materialSupport: Cesium.MaterialAppearance.MaterialSupport.BASIC,
    flat: false,
    translucent: false,
    closed: false,
    vertexShaderSource: TEXTURED_VERTEX_SHADER,
    fragmentShaderSource: MATERIAL_FRAGMENT_SHADER,
  });
}
