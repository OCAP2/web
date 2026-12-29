import fs from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";
import solidPlugin from "vite-plugin-solid";

const CESIUM_STATIC_DIRS = ["Workers", "Assets", "ThirdParty", "Widgets"] as const;

const MIME_TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".glb": "model/gltf-binary",
  ".xml": "application/xml",
  ".txt": "text/plain; charset=utf-8",
};

/**
 * Self-hosts CesiumJS static runtime assets (Workers, Assets, ThirdParty, Widgets)
 * under `<outDir>/cesium/` for production builds and serves them at `/cesium/` in dev.
 */
function cesiumStaticAssets(): Plugin {
  const cesiumBuildDir = path.resolve(import.meta.dirname, "node_modules/cesium/Build/Cesium");
  let outDir = path.resolve(import.meta.dirname, "../internal/frontend/dist");

  return {
    name: "ocap-cesium-static-assets",
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    configureServer(server) {
      server.middlewares.use("/cesium", (req, res, next) => {
        const rawUrl = (req.url ?? "/").split("?")[0];
        const rel = decodeURIComponent(rawUrl).replace(/^\/+/, "");
        const target = path.resolve(cesiumBuildDir, rel);
        if (!target.startsWith(cesiumBuildDir + path.sep) || !fs.existsSync(target) || fs.statSync(target).isDirectory()) {
          next();
          return;
        }
        const ext = path.extname(target).toLowerCase();
        res.setHeader("Content-Type", MIME_TYPES[ext] ?? "application/octet-stream");
        fs.createReadStream(target).pipe(res);
      });
    },
    closeBundle() {
      if (!fs.existsSync(cesiumBuildDir)) return;
      const destRoot = path.join(outDir, "cesium");
      for (const dir of CESIUM_STATIC_DIRS) {
        const src = path.join(cesiumBuildDir, dir);
        if (!fs.existsSync(src)) continue;
        fs.cpSync(src, path.join(destRoot, dir), { recursive: true, force: true });
      }
    },
  };
}

export default defineConfig({
  plugins: [solidPlugin(), cesiumStaticAssets()],
  base: "./",
  server: {
    proxy: {
      "/api/v1/maptool/events": {
        target: "http://localhost:5000",
        // SSE needs no timeout and no buffering
        timeout: 0,
        proxyTimeout: 0,
        headers: { "X-Forwarded-Host": "localhost:5173" },
      },
      "/api": {
        target: "http://localhost:5000",
        // Pass the browser's Host so Steam callback URLs point back here
        headers: { "X-Forwarded-Host": "localhost:5173" },
      },
      "/data": "http://localhost:5000",
      "/file": "http://localhost:5000",
      "/images": "http://localhost:5000",
    },
  },
  build: {
    target: "es2020",
    outDir: "../internal/frontend/dist",
    emptyOutDir: true,
  },
});
