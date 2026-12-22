// Drive the built admin and replay pages with synthetic API answers. Check
// mouse scrolling, paging and panel hit targets in a real browser.
// jsdom has no layout, so the unit tests cannot see content that is cut off.
//
// Run `npm run build` first. CHROME_PATH selects a browser other than the
// installed Chrome, Chromium or Edge.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { checkPlaybackPanels, playbackAnswers } from "./playback-panels.mjs";

const PREFIX = "/ocap";
const VIEWPORT = { width: 1280, height: 720 };
const PAGE_SIZE = 50;
const TOTAL = 2 * PAGE_SIZE;
const TIMEOUT_MS = 20_000;

const dist = fileURLToPath(new URL("../../internal/frontend/dist/", import.meta.url));
const types = {
  ".css": "text/css",
  ".js": "text/javascript",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

function auditPage(params) {
  const before = Number(params.get("beforeId") ?? TOTAL + 1);
  const ids = Array.from({ length: Math.min(PAGE_SIZE, before - 1) }, (_, i) => before - 1 - i);
  return {
    total: TOTAL,
    entries: ids.map((id) => ({
      id,
      at: "2026-01-02T03:04:05Z",
      subject: `key:entry-${id}`,
      role: "admin",
      action: "edit_recording",
      arguments: { id },
      status: 200,
      ok: true,
      durationMs: 5,
      clientIp: "192.0.2.1",
    })),
    nextBeforeId: ids.at(-1) > 1 ? ids.at(-1) : undefined,
  };
}

const steamIds = Array.from({ length: TOTAL }, (_, i) => String(76561198000000001n + BigInt(i)));
const answers = {
  ...playbackAnswers,
  "/api/v1/auth/config": () => ({ mode: "public" }),
  "/api/v1/auth/admin-config": () => ({ mode: "public", adminSteamIds: [], steamApiKeyConfigured: false, sessionTtl: "24h" }),
  "/api/v1/auth/me": () => ({ authenticated: true, role: "admin" }),
  "/api/v1/auth/allowlist": () => ({ steamIds }),
  "/api/v1/customize": () => ({}),
  "/api/v1/admin/audit": auditPage,
};

function serve(req, res) {
  const url = new URL(req.url, "http://localhost");
  const path = url.pathname.slice(PREFIX.length);
  if (path.startsWith("/api/") || Object.hasOwn(answers, path)) {
    const answer = answers[path];
    res.writeHead(answer ? 200 : 404, { "Content-Type": "application/json" });
    res.end(JSON.stringify(answer ? answer(url.searchParams) : { error: "not stubbed" }));
    return;
  }
  const file = join(dist, normalize(path));
  if (file.startsWith(dist) && existsSync(file) && statSync(file).isFile() && !file.endsWith("index.html")) {
    res.writeHead(200, { "Content-Type": types[extname(file)] ?? "application/octet-stream" });
    res.end(readFileSync(file));
    return;
  }
  const head = `<head><base href="${PREFIX}/" /><script>window.__BASE_PATH__="${PREFIX}";</script>`;
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(readFileSync(join(dist, "index.html"), "utf8").replace("<head>", head));
}

function findBrowser() {
  const candidates = [
    process.env.CHROME_PATH,
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    ...[process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(Boolean).flatMap((dir) => [
      join(dir, "Google/Chrome/Application/chrome.exe"),
      join(dir, "Microsoft/Edge/Application/msedge.exe"),
    ]),
  ];
  const found = candidates.find((path) => path && existsSync(path));
  if (!found) throw new Error("no Chrome, Chromium or Edge found; set CHROME_PATH");
  return found;
}

function launch(profile) {
  const child = spawn(findBrowser(), [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--accept-lang=en-US",
    "--disable-background-networking",
    "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });
  const endpoint = new Promise((resolve, reject) => {
    let output = "";
    child.stderr.on("data", (data) => {
      output += data;
      const match = /DevTools listening on (ws:\S+)/.exec(output);
      if (match) resolve(match[1]);
    });
    child.on("error", reject);
    child.on("exit", (code) => reject(new Error(`browser exited with ${code}: ${output}`)));
  });
  return { child, endpoint };
}

/** Sends DevTools protocol commands, to one page when sessionId is given. */
async function connect(endpoint) {
  const socket = new WebSocket(endpoint);
  const pending = new Map();
  let lastId = 0;
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error("cannot connect to the browser"));
  });
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    const waiting = pending.get(message.id);
    if (!waiting) return;
    pending.delete(message.id);
    if (message.error) waiting.reject(new Error(message.error.message));
    else waiting.resolve(message.result);
  };
  socket.onclose = () => {
    for (const waiting of pending.values()) waiting.reject(new Error("browser disconnected"));
    pending.clear();
  };
  const send = (method, params = {}, sessionId = undefined) => new Promise((resolve, reject) => {
    const id = ++lastId;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params, sessionId }));
  });
  return { send, close: () => socket.close() };
}

async function check(send, origin) {
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  const page = (method, params) => send(method, params, sessionId);
  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await page("Runtime.evaluate", { expression, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  const until = async (description, probe) => {
    const deadline = Date.now() + TIMEOUT_MS;
    for (;;) {
      const value = await probe();
      if (value) return value;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${description}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  // The centre of the innermost element with this text, if a click there would hit it.
  const clickPoint = (text) => evaluate(`(() => {
    const element = [...document.querySelectorAll("body *")].findLast((e) => e.textContent.trim() === ${JSON.stringify(text)});
    if (!element) return null;
    const box = element.getBoundingClientRect();
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    const hit = document.elementFromPoint(x, y);
    return hit && (element.contains(hit) || hit.contains(element)) ? { x, y } : null;
  })()`);
  const click = async (text) => {
    const point = await until(`"${text}" to be clickable`, () => clickPoint(text));
    for (const type of ["mousePressed", "mouseReleased"]) {
      await page("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
    }
  };
  const wheelTo = async (text) => {
    for (let turn = 0; turn < 100; turn++) {
      if (await clickPoint(text)) return;
      await page("Input.dispatchMouseEvent", { type: "mouseWheel", x: 700, y: 400, deltaX: 0, deltaY: 120 });
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    assert.fail(`the mouse wheel does not reach "${text}"`);
  };
  const showsText = (text) => until(`"${text}"`, () => evaluate(`document.body.innerText.includes(${JSON.stringify(text)})`));

  await page("Emulation.setDeviceMetricsOverride", { ...VIEWPORT, deviceScaleFactor: 1, mobile: false });
  await page("Page.navigate", { url: `${origin}${PREFIX}/admin` });

  await showsText(steamIds[0]);
  await wheelTo(steamIds.at(-1));

  await click("Audit log");
  await showsText(`key:entry-${TOTAL}`);
  assert.equal(await clickPoint("Older"), null, "the page must be taller than the viewport for this check");
  await wheelTo("Older");
  await click("Older");
  await showsText(`key:entry-${PAGE_SIZE}`);
  await wheelTo("Newer");
  await click("Newer");
  await showsText(`key:entry-${TOTAL}`);
  console.log("admin page: every row and the audit pager are reachable with the mouse");
  await checkPlaybackPanels({ page, evaluate, until, base: origin + PREFIX });
}

assert.ok(existsSync(join(dist, "index.html")), "no built UI; run `npm run build` first");
const server = createServer(serve);
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const profile = mkdtempSync(join(tmpdir(), "ocap-browser-"));
const browser = launch(profile);
const exited = new Promise((resolve) => browser.child.once("exit", resolve));
try {
  const { send, close } = await connect(await browser.endpoint);
  try {
    await check(send, `http://127.0.0.1:${server.address().port}`);
  } finally {
    await send("Browser.close").catch(() => browser.child.kill());
    close();
    await exited;
  }
} finally {
  browser.child.kill();
  server.close();
  server.closeAllConnections();
  try {
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (err) {
    // Windows can hold the profile for a moment after the browser exits.
    console.warn(`left ${profile}: ${err.message}`);
  }
}
