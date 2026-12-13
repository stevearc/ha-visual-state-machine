#!/usr/bin/env node
// Browser check of the editor against the dev Home Assistant: creates a machine through the UI, adds
// states and transitions with the mouse, edits a name, saves, and checks what the backend stored.
//   node scripts/ui_test.mjs   (screenshots go to $OUT_DIR, default /tmp)
import { createRequire } from "node:module";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";

const root = new URL("..", import.meta.url).pathname;
const require = createRequire(`${root}frontend/package.json`);
const { chromium } = require("playwright");
const base = (process.env.HA_URL ?? "http://localhost:8123").replace(/\/$/, "");
const outDir = process.env.OUT_DIR ?? "/tmp";
const hadev = (...args) => execFileSync(`${root}scripts/hadev.py`, args).toString();
const ws = (msg) => JSON.parse(hadev("ws", JSON.stringify(msg)));

function findChrome() {
  if (process.env.CHROME) return process.env.CHROME;
  if (existsSync(chromium.executablePath())) return undefined;
  const cache = `${process.env.HOME}/.cache/ms-playwright`;
  for (const d of readdirSync(cache).filter((d) => d.startsWith("chromium_headless_shell-")).sort().reverse()) {
    const exe = `${cache}/${d}/chrome-headless-shell-linux64/chrome-headless-shell`;
    if (existsSync(exe)) return exe;
  }
  throw new Error("No browser found: run `npx playwright install chromium` in frontend/");
}

function check(cond, what) {
  if (!cond) throw new Error(`FAIL: ${what}`);
  console.log(`  ok: ${what}`);
}

const { refresh_token } = JSON.parse(readFileSync(process.env.HA_AUTH_FILE || `${root}dev/.auth.json`, "utf8"));
const access_token = hadev("token").trim();
const browser = await chromium.launch({ executablePath: findChrome() });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
// Shown as they happen, to tell why a page didn't load (in CI there's only the log and a screenshot).
page.on("console", (m) => {
  if (m.type() === "error") console.log(`  console: ${m.text()}`);
});
page.on("dialog", (d) => d.accept());
const tokens = {
  hassUrl: base, clientId: `${base}/`, access_token, refresh_token, token_type: "Bearer",
  expires_in: 1800, expires: Date.now() + 1800 * 1000,
};
await page.addInitScript((t) => localStorage.setItem("hassTokens", JSON.stringify(t)), tokens);

const node = (name) => page.locator("sm-graph g.node", { has: page.locator(`text="${name}"`) }).first();
async function center(locator) {
  const b = await locator.boundingBox();
  return { x: b.x + b.width / 2, y: b.y + b.height / 2, box: b };
}
async function drag(from, to) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 5 });
  await page.mouse.move(to.x, to.y, { steps: 5 });
  await page.mouse.up();
  await page.waitForTimeout(300);
}

let machineId;
const copies = [];
try {
  console.log("create from the list");
  await page.goto(`${base}/state-machines`);
  await page.locator("sm-machine-list input.text").fill("UI test");
  await page.locator("sm-machine-list button[type=submit]").click();
  await page.waitForURL(/\/state-machines\/edit\//);
  machineId = page.url().split("/").pop();
  await node("Idle").waitFor();
  check(true, `created ${machineId}, opened editor with its Idle state`);

  console.log("double-click adds a state");
  const graph = await page.locator("sm-graph").boundingBox();
  const idle = await center(node("Idle").locator("rect").first());
  await page.mouse.dblclick(idle.x + 300, idle.y + 50);
  await node("State 2").waitFor();
  check(await page.locator(".side .kind", { hasText: "State" }).isVisible(), "new state selected");

  console.log("rename it in the side panel");
  await page.locator(".side .field input").first().fill("Active");
  await node("Active").waitFor();
  check(true, "renamed to Active");

  console.log("info icons");
  // The middles of the icon and of the label's first line of text.
  const offsets = await page.locator(".side .check-row").evaluateAll((rows) =>
    rows.map((row) => {
      const text = [...row.querySelector("label").childNodes].find((n) => n.nodeType === 3 && n.data.trim());
      const range = document.createRange();
      range.selectNodeContents(text);
      const line = [...range.getClientRects()].find((r) => r.width > 1);
      const icon = row.querySelector("sm-info:not([wrap])").shadowRoot.querySelector("ha-icon").getBoundingClientRect();
      return icon.top + icon.height / 2 - (line.top + line.height / 2);
    }),
  );
  check(offsets.length === 2 && offsets.every((o) => Math.abs(o) <= 0.5), `level with the text (off by ${offsets.join(", ")} px)`);
  const info = page.locator(".side .check-row.initial sm-info");
  const tip = info.locator(".tip");
  check(!(await tip.isVisible()), "the explanation is hidden at first");
  await info.locator("button").hover();
  await tip.waitFor({ timeout: 1000 });
  check(true, "shown on hovering");
  await page.mouse.move(5, 5);
  await tip.waitFor({ state: "hidden", timeout: 1000 });
  check(true, "hidden on leaving");
  const initial = page.locator(".side .check-row.initial input");
  const wasInitial = await initial.isChecked();
  await info.locator("button").dispatchEvent("click"); // as a tap does, with no hover
  await tip.waitFor({ timeout: 1000 });
  check((await initial.isChecked()) === wasInitial, "a tap shows it without toggling the checkbox");
  await page.keyboard.press("Escape");
  await tip.waitFor({ state: "hidden", timeout: 1000 });
  check(await page.locator(".side .kind").isVisible(), "Esc hides it and nothing else");
  await page.locator(".side .check-row.rerun sm-info button").hover();
  await page.screenshot({ path: `${outDir}/ui_test_info_state.png` });

  console.log("drag the handle onto another state adds a transition");
  const handle = await center(node("Idle").locator(".handle circle"));
  const active = await center(node("Active").locator("rect").first());
  await page.mouse.move(idle.x, idle.y); // hover shows the handle
  await drag(handle, active);
  check(await page.locator(".side .kind", { hasText: "Transition" }).isVisible(), "transition selected");
  check((await page.locator("sm-graph g.edge").count()) === 1, "one edge drawn");

  console.log("after a time in the state");
  const durationField = (root, unit) => root.locator(`ha-selector input[name="${unit}"]`);
  const side = page.locator(".side");
  check((await durationField(side, "minutes").count()) === 0, "off at first");
  await side.locator(".check-row.after input").check();
  await page.locator("sm-graph g.edge", { hasText: "after 5 min" }).waitFor({ timeout: 5000 });
  await durationField(side, "minutes").fill("");
  await durationField(side, "minutes").blur();
  await side.locator(".field-error", { hasText: "longer than zero" }).waitFor({ timeout: 3000 });
  check(true, "a time of zero is pointed out");
  await durationField(side, "minutes").pressSequentially("1");
  await durationField(side, "seconds").fill("30");
  await durationField(side, "seconds").blur();
  await page.locator("sm-graph g.edge", { hasText: "after 1 min 30 s" }).waitFor({ timeout: 3000 });
  check((await side.locator(".field-error").count()) === 0, "until it's set");
  check(true, "the arrow says so");
  check((await page.locator("sm-graph g.edge.untriggered").count()) === 0, "and it isn't marked as untriggered");
  await page.screenshot({ path: `${outDir}/ui_test_after.png` });

  console.log("check on enter needs a condition");
  const onEnterBox = side.locator(".check-row.on-enter input");
  const why = side.locator(".why-disabled .tip");
  check(await onEnterBox.isDisabled(), "disabled without conditions");
  check(!(await why.isVisible()), "the reason is hidden at first");
  const boxAt = await center(onEnterBox);
  await page.mouse.move(boxAt.x, boxAt.y);
  await why.waitFor({ timeout: 1000 });
  check((await side.locator(".why-disabled").innerText()).includes("has no conditions"), "hovering the checkbox says why");
  await page.screenshot({ path: `${outDir}/ui_test_on_enter.png` });
  await page.mouse.move(5, 5);
  await why.waitFor({ state: "hidden", timeout: 1000 });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [boxAt] });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await why.waitFor({ timeout: 1000 });
  await page.waitForTimeout(500);
  check(await why.isVisible(), "so does tapping it, and it stays up");
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false });
  await page.keyboard.press("Escape");
  // As HA's condition editor reports a change.
  const setConditions = (value) =>
    side.locator("ha-automation-condition").evaluate(
      (el, v) => el.dispatchEvent(new CustomEvent("value-changed", { detail: { value: v }, bubbles: true, composed: true })),
      value,
    );
  await setConditions([{ condition: "state", entity_id: "input_boolean.away_mode", state: "on" }]);
  await side.locator(".check-row.on-enter input:enabled").waitFor({ timeout: 3000 });
  check((await side.locator(".why-disabled").count()) === 0, "enabled once there's a condition");
  await onEnterBox.check();
  await page.locator("sm-graph g.edge.on-enter").waitFor({ timeout: 3000 });
  await setConditions([]);
  await side.locator(".check-row.on-enter input:disabled").waitFor({ timeout: 3000 });
  check(!(await onEnterBox.isChecked()), "removing the last condition turns it off");

  console.log("self-transition");
  const activeHandle = await center(node("Active").locator(".handle circle"));
  await page.mouse.move(active.x, active.y);
  await drag(activeHandle, { x: active.x - 20, y: active.y });
  check((await page.locator("sm-graph g.edge").count()) === 2, "self-loop drawn");

  console.log("drag from the any-state node adds an any-state transition");
  const any = await center(page.locator("sm-graph g.node.any rect"));
  const idleNow = await center(node("Idle").locator("rect").first());
  await page.mouse.move(any.x, any.y);
  await drag(await center(page.locator("sm-graph g.node.any .handle circle")), idleNow);
  check((await page.locator("sm-graph g.edge").count()) === 3, "edge from Any state drawn");
  check(
    (await page.locator(".side select").first().inputValue()) === "*",
    "transition panel shows From: Any state",
  );

  console.log("click the handle, then click a state, adds a transition");
  const edges = () => page.locator("sm-graph g.edge").count();
  const hint = page.locator("sm-graph .connect-hint");
  let activeNow = await center(node("Active").locator("rect").first());
  await page.mouse.move(activeNow.x, activeNow.y);
  await page.mouse.click(...Object.values(await center(node("Active").locator(".handle circle"))).slice(0, 2));
  check(await hint.isVisible(), "hint shown after clicking the +");
  check((await page.locator("sm-graph g.node.drop-target").count()) === 2, "both states outlined as targets");
  let idleRect = await center(node("Idle").locator("rect").first());
  await page.mouse.move(idleRect.x, idleRect.y, { steps: 5 });
  check(await node("Idle").evaluate((n) => n.classList.contains("drop-hover")), "state under the pointer highlighted");
  await page.mouse.click(idleRect.x, idleRect.y);
  await page.waitForTimeout(300);
  check((await edges()) === 4 && !(await hint.isVisible()), "transition added, connecting over");

  console.log("Esc and a click on the background cancel connecting");
  activeNow = await center(node("Active").locator("rect").first());
  await page.mouse.move(activeNow.x, activeNow.y);
  await page.mouse.click(...Object.values(await center(node("Active").locator(".handle circle"))).slice(0, 2));
  check(await hint.isVisible(), "connecting");
  await page.keyboard.press("Escape");
  check(!(await hint.isVisible()), "Esc cancels");
  await page.mouse.move(activeNow.x, activeNow.y);
  await page.mouse.click(...Object.values(await center(node("Active").locator(".handle circle"))).slice(0, 2));
  await page.mouse.click(graph.x + 30, graph.y + graph.height - 60);
  await page.waitForTimeout(200);
  check(!(await hint.isVisible()) && (await edges()) === 4, "background click cancels, nothing added");

  console.log("drag a state moves it");
  await drag(active, { x: active.x + 60, y: active.y + 80 });
  const moved = await center(node("Active").locator("rect").first());
  check(Math.abs(moved.x - active.x - 60) < 3 && Math.abs(moved.y - active.y - 80) < 3, "moved");

  console.log("save");
  await page.locator(".toolbar .btn.primary").click();
  await page.locator(".toolbar .btn.primary", { hasText: "Saved" }).waitFor();
  const { machine } = ws({ type: "state_machine/get", machine_id: machineId });
  check(machine.states.map((s) => s.name).join() === "Idle,Active", "backend has Idle, Active");
  check(machine.transitions.length === 4, "backend has 4 transitions");
  check(machine.transitions.some((t) => t.from === "*" && t.to === machine.initial_state), "one from any state");
  check(JSON.stringify(machine.transitions[0].after) === '{"minutes":1,"seconds":30}', "the first one is after 1 min 30 s");

  console.log("a typed time is saved by going straight to Save");
  await page.locator("sm-graph g.edge", { hasText: "after 1 min 30 s" }).locator("text").first().click();
  await durationField(side, "seconds").fill("45");
  const saveAt = await center(page.locator(".toolbar .btn.primary"));
  await page.mouse.click(saveAt.x, saveAt.y); // as a person would, even if the button is disabled
  await page.waitForTimeout(1000);
  const typed = ws({ type: "state_machine/get", machine_id: machineId }).machine.transitions[0].after;
  check(JSON.stringify(typed) === '{"minutes":1,"seconds":45}', `saved ${JSON.stringify(typed)}`);

  console.log("selecting things doesn't make it dirty");
  await page.mouse.click(moved.x, moved.y);
  await page.waitForTimeout(1500);
  check(await page.locator(".toolbar .btn.primary", { hasText: "Saved" }).isVisible(), "still saved");

  console.log("area");
  const areaEntity = ws({ type: "state_machine/get", machine_id: machineId }).entity_id;
  await page.locator(".toolbar .area select").selectOption("kitchen");
  let areaId;
  for (let i = 0; i < 30; i++) {
    areaId = ws({ type: "config/entity_registry/get", entity_id: areaEntity }).area_id;
    if (areaId === "kitchen") break;
    await page.waitForTimeout(100);
  }
  check(areaId === "kitchen", "the entity's area is set");
  check(await page.locator(".toolbar .btn.primary", { hasText: "Saved" }).isVisible(), "saved at once, nothing to Save");

  console.log("activity panel");
  await page.locator(".toolbar .toolbar-btn").click();
  await page.locator("sm-activity .title", { hasText: "Started in Idle" }).first().waitFor();
  check(true, "shows the start");
  const { entity_id } = ws({ type: "state_machine/get", machine_id: machineId });
  ws({
    type: "call_service",
    domain: "select",
    service: "select_option",
    service_data: { entity_id, option: "Active" },
  });
  await page.locator("sm-activity .title", { hasText: "Idle → Active" }).waitFor({ timeout: 5000 });
  check(true, "a manual change shows up live");
  await page.screenshot({ path: `${outDir}/ui_test.png` });
  await page.locator("sm-activity .btn", { hasText: "Clear" }).click();
  await page.locator("sm-activity p.muted", { hasText: "Nothing yet" }).waitFor({ timeout: 3000 });
  check(true, "clearing empties it (as the server announces it)");

  console.log("context menu: set current state");
  const menu = page.locator("sm-graph .menu");
  const menuItem = (text) => menu.locator("button", { hasText: text });
  const rightClick = async (name) => {
    const c = await center(node(name).locator("rect").first());
    await page.mouse.click(c.x, c.y, { button: "right" });
    await menu.waitFor();
    return c;
  };
  await rightClick("Idle");
  check((await menu.locator(".menu-title").textContent()) === "Idle", "menu for Idle");
  await menuItem("Set current state").click();
  await page.locator("sm-activity .title", { hasText: "Active → Idle" }).waitFor({ timeout: 5000 });
  check(!(await menu.isVisible()), "machine moved to Idle, menu closed");
  await node("Active").locator("rect.flash-outline").waitFor({ timeout: 3000 });
  check(true, "the state it left flashed");
  await node("Active").locator("rect.flash-outline").waitFor({ state: "detached", timeout: 3000 });
  check(true, "and faded");
  await rightClick("Idle");
  check(await menuItem("Set current state").isDisabled(), "disabled for the current state");
  await page.keyboard.press("Escape");
  check(!(await menu.isVisible()), "Esc closes the menu");

  console.log("context menu: long press (touch)");
  const touchAt = async (name, type, dx = 0) => {
    const c = await center(node(name).locator("rect").first());
    const init = { pointerType: "touch", pointerId: 7, isPrimary: true, button: 0, buttons: 1,
                   clientX: c.x + dx, clientY: c.y, bubbles: true, composed: true };
    await node(name).locator("rect").first().dispatchEvent(type, init);
  };
  await touchAt("Active", "pointerdown");
  await page.waitForTimeout(700);
  check(await menu.isVisible(), "long press opens the menu");
  await touchAt("Active", "pointerup");
  check(await menu.isVisible(), "still open after lifting the finger");
  await page.keyboard.press("Escape");
  await touchAt("Active", "pointerdown");
  await touchAt("Active", "pointermove", 30);
  await page.waitForTimeout(700);
  check(!(await menu.isVisible()), "moving first is a drag, not a long press");
  await touchAt("Active", "pointerup", 30);

  console.log("context menu: new transition");
  await rightClick("Idle");
  await menuItem("New transition").click();
  check(await page.locator("sm-graph .connect-hint").isVisible(), "connecting from the menu");
  const target = await center(node("Active").locator("rect").first());
  await page.mouse.move(target.x, target.y, { steps: 5 });
  await page.mouse.click(target.x, target.y);
  await page.waitForTimeout(300);
  check((await page.locator("sm-graph g.edge").count()) === 5, "transition added");

  console.log("context menu: unsaved states");
  const graphNow = await page.locator("sm-graph").boundingBox();
  await page.mouse.dblclick(graphNow.x + 60, graphNow.y + graphNow.height - 60);
  await node("State 3").waitFor();
  await rightClick("State 3");
  check(await menuItem("Set current state").isDisabled(), "can't set an unsaved state current");
  await menuItem("Delete state").click();
  await page.waitForTimeout(300);
  check((await node("State 3").count()) === 0, "deleted from the menu");
  await page.locator(".toolbar .btn.primary").click();
  await page.locator(".toolbar .btn.primary", { hasText: "Saved" }).waitFor();

  console.log("status: lock for a while, unlock, turn off and on");
  const status = page.locator("sm-status-control .status");
  const attrs = () => ws({ type: "get_states" }).find((s) => s.entity_id === entity_id).attributes;
  check((await status.textContent()).includes("Running"), "shows Running");
  await status.click();
  const statusPanel = page.locator("sm-status-control .panel");
  await durationField(statusPanel, "hours").fill("0");
  await durationField(statusPanel, "minutes").fill("2");
  check(await statusPanel.locator('input[type="radio"]').nth(1).isChecked(), "setting a time picks \"For\"");
  await durationField(statusPanel, "minutes").fill("0");
  await statusPanel.locator("button", { hasText: "Lock" }).click();
  await statusPanel.locator(".error", { hasText: "longer than zero" }).waitFor({ timeout: 3000 });
  check(true, "a time of zero is refused");
  await durationField(statusPanel, "minutes").fill("2");
  await page.screenshot({ path: `${outDir}/ui_test_lock.png` });
  await statusPanel.locator("button", { hasText: "Lock" }).click();
  await page.locator("sm-status-control .status.locked").waitFor({ timeout: 3000 });
  check(/Locked · [12] min left/.test(await status.textContent()), `shows ${(await status.textContent()).trim()}`);
  const lockedUntil = new Date(attrs().locked_until).getTime();
  check(Math.abs(lockedUntil - Date.now() - 120_000) < 10_000, "locked for 2 minutes");
  check(!(await statusPanel.isVisible()), "the popup closed");
  await rightClick("Active");
  await menuItem("Set current state").click();
  const stateIs = async (name) => {
    for (let i = 0; i < 30; i++) {
      if (ws({ type: "get_states" }).find((s) => s.entity_id === entity_id).state === name) return true;
      await page.waitForTimeout(100);
    }
    return false;
  };
  check(await stateIs("Active"), "the state can be set while locked");
  check(attrs().locked === true, "and it stays locked");
  await rightClick("Idle");
  await menuItem("Set current state").click();
  check(await stateIs("Idle"), "and set back");
  await status.click();
  await statusPanel.locator("button", { hasText: "Unlock now" }).click();
  await page.locator("sm-status-control .status", { hasText: "Running" }).waitFor({ timeout: 3000 });
  check(attrs().locked === false, "unlocked");
  await status.click();
  await statusPanel.locator(".menu-item", { hasText: "Turn off" }).click();
  await page.locator("sm-status-control .status.off").waitFor({ timeout: 3000 });
  check(attrs().enabled === false, "turned off");
  await status.click();
  await statusPanel.locator(".menu-item", { hasText: "Turn on" }).click();
  await page.locator("sm-status-control .status", { hasText: "Running" }).waitFor({ timeout: 3000 });
  check(attrs().enabled === true, "turned on");
  if (!(await page.locator("sm-activity").isVisible())) await page.locator(".toolbar .toolbar-btn").click();
  await page.locator("sm-activity .title", { hasText: "Turned on" }).waitFor({ timeout: 3000 });
  check(await page.locator("sm-activity .title", { hasText: "Locked in Idle" }).isVisible(), "logged in the activity");

  console.log("traces");
  const saved = ws({ type: "state_machine/get", machine_id: machineId }).machine;
  saved.states.find((s) => s.name === "Active").actions = [
    { delay: { milliseconds: 10 } },
    { alias: "Broken step", action: "ui_test.missing" },
    { action: "input_boolean.toggle", target: { entity_id: "input_boolean.hall_light" } },
  ];
  ws({ type: "state_machine/update", machine_id: machineId, machine: saved });
  await page.reload();
  await node("Active").waitFor();
  ws({ type: "call_service", domain: "select", service: "select_option", service_data: { entity_id, option: "Active" } });
  await page.locator(".toolbar .toolbar-btn").click();
  await page.locator("sm-activity .title", { hasText: "Active: actions failed" }).click({ timeout: 5000 });
  const trace = page.locator("sm-trace");
  await trace.locator(".summary.error").waitFor({ timeout: 3000 });
  check((await trace.locator(".summary").textContent()).includes("ui_test.missing"), "the run's error");
  const steps = trace.locator(".step");
  check((await steps.count()) === 3, "three steps");
  check((await steps.nth(0).textContent()).includes("Wait"), "the delay ran");
  check(
    (await steps.nth(1).getAttribute("class")).includes("error") &&
      (await steps.nth(1).textContent()).includes("Broken step"),
    "the failing step is marked, by its alias",
  );
  check((await steps.nth(2).textContent()).includes("Not run"), "the step after it didn't run");
  await trace.locator('.icon-btn[title="Back"]').click();
  await page.locator("sm-activity").waitFor();
  check(true, "Back returns to the activity log");
  await page.locator(".side .close").click();
  await node("Active").locator("rect").first().click();
  await page.locator("sm-trace-runs .run.error").click({ timeout: 3000 });
  await trace.locator(".summary.error").waitFor({ timeout: 3000 });
  check(true, "the state's recent runs open it too");
  ws({ type: "call_service", domain: "select", service: "select_option", service_data: { entity_id, option: "Idle" } });

  console.log("export and duplicate");
  const more = page.locator('.toolbar sm-popup .icon-btn[title="More"]');
  const moreItem = (text) => page.locator(".toolbar sm-popup .menu-item", { hasText: text });
  await more.click();
  const [download] = await Promise.all([page.waitForEvent("download"), moreItem("Export as YAML").click()]);
  check(download.suggestedFilename() === "ui_test.yaml", `downloaded ${download.suggestedFilename()}`);
  const exported = readFileSync(await download.path(), "utf8");
  check(exported.includes("name: UI test") && !exported.includes(machineId), "the definition, without its id");
  await more.click();
  await moreItem("Duplicate").click();
  await page.waitForURL((url) => !url.pathname.endsWith(machineId));
  copies.push(page.url().split("/").pop());
  await page.locator(".title-input").waitFor();
  check((await page.locator(".title-input").inputValue()) === "UI test (copy)", "opened the copy");
  check((await page.locator("sm-graph g.edge").count()) === 5, "with the transitions");

  console.log("import from the list");
  await page.goto(`${base}/state-machines`);
  await page.locator("sm-machine-list button", { hasText: "Import" }).click();
  await page.locator("sm-machine-list .import textarea").fill(exported.replace("name: UI test", "name: UI test imported"));
  await page.locator("sm-machine-list .import button", { hasText: "Import" }).click();
  await page.waitForURL(/\/state-machines\/edit\//);
  copies.push(page.url().split("/").pop());
  await page.locator(".title-input").waitFor();
  check((await page.locator(".title-input").inputValue()) === "UI test imported", "imported, and opened");
  await page.goto(`${base}/state-machines`);
  await page.locator("sm-machine-list button", { hasText: "Import" }).click();
  await page.locator("sm-machine-list .import textarea").fill("name: [broken");
  await page.locator("sm-machine-list .import button", { hasText: "Import" }).click();
  await page.locator("sm-machine-list .import ha-alert", { hasText: "Not valid YAML" }).waitFor({ timeout: 3000 });
  check(true, "bad YAML is reported");
  await page.goto(`${base}/state-machines/edit/${machineId}`);
  await node("Idle").waitFor();

  console.log("coming back to a tab hidden for a while, with the network not up yet");
  {
    const tab = await browser.newPage();
    await tab.clock.install();
    await tab.addInitScript((t) => {
      localStorage.setItem("hassTokens", JSON.stringify(t));
      let hidden = false;
      Object.defineProperty(document, "hidden", { get: () => hidden });
      window.setHidden = (h) => {
        hidden = h;
        document.dispatchEvent(new Event("visibilitychange"));
      };
    }, tokens);
    await tab.goto(`${base}/state-machines/edit/${machineId}`);
    await tab.locator("sm-machine-editor .title-input").waitFor();
    await tab.evaluate(() => window.setHidden(true));
    await tab.clock.runFor(301_000); // HA removes the panel and disconnects after 5 minutes
    await tab.locator("sm-machine-editor").waitFor({ state: "detached" });
    await tab.context().setOffline(true);
    await tab.evaluate(() => window.setHidden(false));
    await tab.locator("sm-machine-editor").waitFor({ state: "attached" });
    await tab.waitForTimeout(1000);
    await tab.context().setOffline(false);
    await tab.locator("sm-machine-editor .title-input").waitFor({ timeout: 15000 });
    check(true, "the editor loads once reconnected");

    const name = tab.locator("sm-machine-editor .title-input");
    const restored = tab.locator("sm-machine-editor .restored");
    const hideAndReturn = async (whileHidden) => {
      await tab.evaluate(() => window.setHidden(true));
      await tab.clock.runFor(301_000);
      await tab.locator("sm-machine-editor").waitFor({ state: "detached" });
      whileHidden?.();
      await tab.evaluate(() => window.setHidden(false));
      await name.waitFor({ timeout: 15000 });
    };
    const { machine } = ws({ type: "state_machine/get", machine_id: machineId });
    await hideAndReturn();
    check((await restored.count()) === 0, "nothing to restore without unsaved changes");
    await name.fill("Unsaved name");
    await hideAndReturn();
    check((await name.inputValue()) === "Unsaved name", "unsaved changes are restored");
    check(!(await restored.innerText()).includes("elsewhere"), "with a notice");
    await tab.screenshot({ path: `${outDir}/ui_test_restored.png` });
    await hideAndReturn(() =>
      ws({ type: "state_machine/update", machine_id: machineId, machine: { ...machine, name: "Changed elsewhere" } }),
    );
    check((await name.inputValue()) === "Unsaved name", "also if the machine was changed elsewhere");
    check((await restored.innerText()).includes("elsewhere"), "which the notice says");
    await hideAndReturn();
    check((await restored.innerText()).includes("elsewhere"), "and still says the next time");
    await tab.screenshot({ path: `${outDir}/ui_test_conflict.png` });
    await restored.locator("button").click();
    check((await name.inputValue()) === "Changed elsewhere", "Discard goes back to the saved machine");
    await name.fill("Dropped name");
    tab.once("dialog", (d) => d.accept());
    await tab.locator('sm-machine-editor .toolbar .icon-btn[title="Back"]').click();
    await tab.waitForURL(/\/state-machines$/);
    await tab.goto(`${base}/state-machines/edit/${machineId}`);
    await name.waitFor();
    check((await name.inputValue()) === "Changed elsewhere", "changes discarded on leaving aren't restored");
    await name.fill("Saved name");
    await hideAndReturn();
    await tab.locator("sm-machine-editor .toolbar .btn.primary").click();
    await tab.locator("sm-machine-editor .toolbar .btn.primary", { hasText: "Saved" }).waitFor();
    check((await restored.count()) === 0, "saving restored changes clears the notice");
    check(ws({ type: "state_machine/get", machine_id: machineId }).machine.name === "Saved name", "and stores them");
    await hideAndReturn();
    check((await restored.count()) === 0, "and they aren't restored again");
    await tab.close();
  }

  console.log("on a phone");
  {
    const phone = await browser.newContext({ viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true });
    const p = await phone.newPage();
    p.on("pageerror", (e) => errors.push(e.message));
    p.on("dialog", (d) => d.accept());
    await p.addInitScript((t) => localStorage.setItem("hassTokens", JSON.stringify(t)), tokens);
    const fits = () => p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    const path = () => new URL(p.url()).pathname;
    const editing = `/state-machines/edit/${machineId}`;
    const side = p.locator("sm-machine-editor .side");
    const showing = (kind) => side.locator(".kind", { hasText: kind }).waitFor({ timeout: 3000 });
    const closed = () => side.waitFor({ state: "detached", timeout: 3000 });
    const tapState = async (name) => {
      const box = p.locator("sm-graph g.node", { has: p.locator(`text="${name}"`) }).locator("rect").first();
      const at = await center(box);
      await p.touchscreen.tap(at.x, at.y);
    };

    await p.goto(`${base}/state-machines`);
    await p.locator("sm-machine-list .machine").first().waitFor();
    check(await fits(), "the list fits the width");
    await p.locator(`sm-machine-list .machine[href$="${machineId}"]`).tap();
    await p.locator("sm-graph g.node").first().waitFor();
    check(await fits(), "the editor fits the width");
    const save = await p.locator("sm-machine-editor .toolbar .save").boundingBox();
    check(save.x + save.width <= 360, "with Save in view");

    await p.locator("sm-status-control .status").tap();
    const hours = durationField(p.locator("sm-status-control .panel"), "hours");
    await hours.tap();
    await p.setViewportSize({ width: 360, height: 420 }); // the keyboard opens
    await p.waitForTimeout(300);
    check(await hours.evaluate((e) => e.matches(":focus")), "the lock duration stays focused as the keyboard opens");
    const box = await p.locator("sm-status-control .panel").boundingBox();
    check(box.x >= 0 && box.x + box.width <= 360, "its popup fits the width");
    await hours.fill("2");
    await p.locator("sm-status-control .panel button", { hasText: "Lock" }).tap();
    await p.locator("sm-status-control .status.locked").waitFor({ timeout: 3000 });
    check(Math.abs(new Date(attrs().locked_until) - Date.now() - 7_200_000) < 10_000, "locked for 2 hours");
    ws({ type: "call_service", domain: "state_machine", service: "unlock", service_data: { entity_id } });
    await p.setViewportSize({ width: 360, height: 740 });

    await tapState("Idle");
    await showing("State");
    await p.goBack();
    await closed();
    check(path() === editing, "Back closes a state's panel, staying on the page");
    await tapState("Idle");
    await showing("State");
    await side.locator(".link").first().tap();
    await showing("Transition");
    await p.goBack();
    await showing("State");
    check(true, "Back from a transition opened from a state returns to the state");
    await p.reload();
    await showing("State");
    check(true, "reloading the page keeps the panel");
    await p.locator("sm-machine-editor .toolbar .back").tap();
    await closed();
    check(path() === editing, "the toolbar's arrow closes it too");
    await tapState("Idle");
    await side.locator(".link").first().tap();
    await showing("Transition");
    await side.locator(".close").tap();
    await closed();
    await p.goBack();
    await p.waitForURL(/\/state-machines$/);
    check(true, "after closing it with X, Back leaves the page at once");
    await phone.close();
  }

  console.log("delete from the editor");
  await page.locator('.toolbar sm-popup .icon-btn[title="More"]').click();
  await page.locator(".toolbar sm-popup .menu-item", { hasText: "Delete" }).click();
  await page.waitForURL(/\/state-machines$/);
  machineId = undefined;
  check(true, "deleted, back at the list");
  check(errors.length === 0, `no page errors ${errors.join("; ")}`);
  console.log("PASS");
} catch (err) {
  await page.screenshot({ path: `${outDir}/ui_test_failure.png` });
  console.log(`screenshot: ${outDir}/ui_test_failure.png`);
  throw err;
} finally {
  if (machineId) ws({ type: "state_machine/delete", machine_id: machineId });
  for (const id of copies) ws({ type: "state_machine/delete", machine_id: id });
  await browser.close();
}
