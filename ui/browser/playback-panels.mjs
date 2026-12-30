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
  await evaluate(`document.querySelector('button[title="View Settings"]').click()`);
  const settingsBox = await until("view settings panel", () => evaluate(`(() => {
    const panel = document.querySelector('[data-testid="view-settings-panel"]');
    if (!panel) return null;
    const box = panel.getBoundingClientRect();
    return { left: box.left, right: box.right, width: box.width };
  })()`));
  assert.ok(settingsBox.left >= 0, `settings panel clipped on the left (${settingsBox.left})`);
  assert.ok(settingsBox.right <= 390, `settings panel clipped on the right (${settingsBox.right})`);
  assert.ok(settingsBox.width < 390, `settings panel measured the page instead of the dropdown (${settingsBox.width})`);
  await evaluate(`document.querySelector('button[title="View Settings"]').click()`);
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

  // The square immediately northeast of a crossing must match both edge numbers.
  await page("Page.navigate", { url: base + "/recording/1/panels?renderer=dom&t=4" });
  await until("1 km edge labels after fitting the map", () => evaluate(`
    document.body.innerText.includes("0:00:04") &&
    !document.querySelector(".leaflet-zoom-anim") &&
    [...document.querySelectorAll('.ocap-grid-label[data-edge="top"]')].some(el => el.textContent === "01")
  `));
  await evaluate('[...document.querySelectorAll("button")].find(b => b.textContent.trim() === "+").click()');
  const labelPoint = await until("100 m edge labels", () => evaluate(`(() => {
    const labels = edge => [...document.querySelectorAll('.ocap-grid-label[data-edge="' + edge + '"]')];
    const column = labels("top").find(el => el.textContent === "005");
    const row = labels("right").find(el => el.textContent === "005");
    if (!column || !row) return null;
    const colBox = column.getBoundingClientRect();
    const rowBox = row.getBoundingClientRect();
    const x = colBox.left + colBox.width / 2;
    const y = rowBox.top + rowBox.height / 2;
    const bottom = labels("bottom").find(el => el.textContent === column.textContent);
    const left = labels("left").find(el => el.textContent === row.textContent);
    if (bottom?.getBoundingClientRect().left !== colBox.left || left?.getBoundingClientRect().top !== rowBox.top) return null;
    return { x: x + 12, y: y - 12, text: column.textContent + " " + row.textContent };
  })()`));
  for (const type of ["mousePressed", "mouseReleased"]) {
    await page("Input.dispatchMouseEvent", { type, x: labelPoint.x, y: labelPoint.y, button: "right", clickCount: 1 });
  }
  const menu = 'document.querySelector(\'section[aria-label="Share grid"]\')';
  await until("grid share menu", () => evaluate(`!!${menu}`));
  assert.equal(await evaluate(`${menu}.querySelector("header strong").textContent`), labelPoint.text);
  assert.equal(await evaluate(`${menu}.querySelector("header small").textContent`), "100 m × 100 m");
  assert.ok(await evaluate(`(() => {
    const [title, coordinate, size] = ${menu}.querySelectorAll("header div > *");
    const range = document.createRange();
    range.selectNodeContents(coordinate);
    return range.getClientRects().length === 1 &&
      title.getBoundingClientRect().bottom <= coordinate.getBoundingClientRect().top &&
      coordinate.getBoundingClientRect().bottom <= size.getBoundingClientRect().top;
  })()`), "the grid reference should occupy its own single line");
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
