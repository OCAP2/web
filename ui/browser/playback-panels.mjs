import assert from "node:assert/strict";

export const playbackAnswers = {
  "/api/v1/operations/1": () => ({
    id: 1, mission_name: "Panel test", world_name: "synthetic", filename: "panels",
    mission_duration: 10, date: "2026-01-01", storageFormat: "json",
  }),
  "/images/maps/synthetic/map.json": () => ({ worldSize: 1024, imageSize: 1024, maxZoom: 2 }),
  "/data/panels.json.gz": () => ({
    worldName: "synthetic", missionName: "Panel test", endFrame: 9, captureDelay: 1,
    entities: [{
      id: 1, type: "unit", name: "Scout", side: "WEST", group: "Alpha", isPlayer: 1,
      startFrameNum: 0, positions: [[[10, 10], 0, 1, 0, "Scout", 1]],
    }],
  }),
};

export async function checkPlaybackPanels({ page, evaluate, until, base }) {
  const viewport = width => page("Emulation.setDeviceMetricsOverride", {
    width, height: 720, deviceScaleFactor: 1, mobile: false,
  });
  const point = label => evaluate(`(() => {
    const element = document.querySelector('[aria-label="' + ${JSON.stringify(label)} + '"]');
    if (!element) return null;
    const box = element.getBoundingClientRect();
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    return element.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
  })()`);
  const mouse = async (label, dx = 0) => {
    const start = await until(label, () => point(label));
    const end = { x: start.x + dx, y: start.y };
    await page("Input.dispatchMouseEvent", { type: "mousePressed", ...start, button: "left", clickCount: 1 });
    if (dx) await page("Input.dispatchMouseEvent", { type: "mouseMoved", ...end, button: "left", buttons: 1 });
    await page("Input.dispatchMouseEvent", { type: "mouseReleased", ...end, button: "left", clickCount: 1 });
  };
  const sidebar = "Resize side panel";
  const measure = "Resize measurement panel";
  await viewport(920);
  await page("Page.navigate", { url: base + "/recording/1/panels" });
  await until("unit row", () => point("Open profile for Scout"));
  await mouse("Measure distance");
  await until(measure, () => point(measure));
  assert.ok(await point(sidebar), "measurement covers the sidebar handle at 920px");
  await viewport(390);
  await until("stacked sidebar handle", () => point(sidebar));
  assert.ok(await point(measure), "measurement handle is covered on a narrow screen");
  await viewport(1280);
  const before = await until(measure, () => point(measure));
  await mouse(measure, -700);
  assert.ok(await point(sidebar), "expanded measurement covers the sidebar handle");
  assert.ok((await point(measure))?.x < before.x, "measurement did not expand");
  await mouse("Measure distance");
  await mouse(sidebar, 690);
  assert.ok((await point(sidebar))?.x > 1200, "expanded sidebar handle is unreachable");
  await mouse("Open profile for Scout");
  await until("profile", () => evaluate('!!document.querySelector("aside")'));
  const width = await evaluate('document.querySelector("aside").getBoundingClientRect().width');
  assert.ok(width >= 480, `profile squeezed to ${width}px`);
  await mouse("Close player profile");
  await until("closed profile", () => evaluate('!document.querySelector("aside")'));
  const toggle = `document.querySelector('button[aria-label="Toggle side panel"]')`;
  await evaluate(`${toggle}.focus()`);
  for (const type of ["keyDown", "keyUp"]) {
    await page("Input.dispatchKeyEvent", { type, key: " ", code: "Space", windowsVirtualKeyCode: 32 });
  }
  await until("Space to collapse the sidebar", () => evaluate(`${toggle}.ariaExpanded === "false"`));
  console.log("replay: both resize handles and the player profile are reachable");

  // A real right-click must select the same square whose reference is visible
  // in the map, and a copied link must restore the square and playhead on reload.
  await page("Page.navigate", { url: base + "/recording/1/panels?renderer=dom&t=4" });
  const labelPoint = await until("visible default grid label", () => evaluate(`(() => {
    for (const label of document.querySelectorAll(".ocap-grid-label")) {
      const box = label.getBoundingClientRect();
      const x = box.x + box.width / 2, y = box.y + box.height / 2;
      if (document.elementFromPoint(x, y)?.closest(".map-container")) return { x, y, text: label.textContent };
    }
    return null;
  })()`));
  for (const type of ["mousePressed", "mouseReleased"]) {
    await page("Input.dispatchMouseEvent", { type, x: labelPoint.x, y: labelPoint.y, button: "right", clickCount: 1 });
  }
  const menu = 'document.querySelector(\'section[aria-label="Share grid"]\')';
  await until("grid share menu", () => evaluate(`!!${menu}`));
  assert.ok(await evaluate(`${menu}.textContent.includes(${JSON.stringify(labelPoint.text)})`));
  assert.equal(await evaluate(`${menu}.querySelectorAll("input").length`), 0);
  await evaluate(`[...${menu}.querySelectorAll("button")].find(button => button.textContent === "Share grid").click()`);
  const url = await until("grid share URL", () => evaluate(`${menu}?.querySelector('input[readonly]')?.value`));
  const link = new URL(url);
  assert.equal(link.pathname, new URL(base + "/recording/1/panels").pathname);
  assert.equal(link.searchParams.get("grid").split(",").length, 3);
  assert.equal(link.searchParams.get("t"), "4");
  await page("Page.navigate", { url });
  await until("restored grid", () => evaluate(`!!document.querySelector("aside") && document.body.innerText.includes(${JSON.stringify(labelPoint.text)}) && document.body.innerText.includes("0:00:04")`));
  console.log("replay: visible grid, context selection and shared playhead round-trip");
}
