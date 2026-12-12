#!/usr/bin/env node
// Screenshot a page of the dev Home Assistant, logged in as the dev user.
//   node scripts/screenshot.mjs [path=/state-machines] [out=/tmp/ha.png] [width=1280] [height=800]
// Env: WAIT=ms to wait after loading, CLICKS="x,y;x,y" points to click first, MOVE="x,y" where to leave
// the pointer.
// Prints browser console errors so frontend breakage shows up in the terminal.
import { createRequire } from "node:module";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";

const require = createRequire(new URL("../frontend/package.json", import.meta.url));
const { chromium } = require("playwright");

const [path = "/state-machines", out = "/tmp/ha.png", width = "1280", height = "800"] =
  process.argv.slice(2);
const base = (process.env.HA_URL ?? "http://localhost:8123").replace(/\/$/, "");
const root = new URL("..", import.meta.url).pathname;
const { refresh_token } = JSON.parse(readFileSync(process.env.HA_AUTH_FILE || `${root}dev/.auth.json`, "utf8"));
const access_token = execFileSync(`${root}scripts/hadev.py`, ["token"]).toString().trim();

// Playwright's own browser if it's installed, else the newest headless shell already in its cache
// (CHROME=path to override).
function findChrome() {
  if (process.env.CHROME) return process.env.CHROME;
  if (existsSync(chromium.executablePath())) return undefined;
  const cache = `${process.env.HOME}/.cache/ms-playwright`;
  const dirs = readdirSync(cache)
    .filter((d) => d.startsWith("chromium_headless_shell-"))
    .sort((a, b) => +b.split("-")[1] - +a.split("-")[1]);
  for (const d of dirs) {
    const exe = `${cache}/${d}/chrome-headless-shell-linux64/chrome-headless-shell`;
    if (existsSync(exe)) return exe;
  }
  throw new Error("No browser found: run `npx playwright install chromium` in frontend/");
}
const browser = await chromium.launch({ executablePath: findChrome() });
const page = await browser.newPage({ viewport: { width: +width, height: +height } });
page.on("console", (m) => m.type() === "error" && console.log("console error:", m.text()));
page.on("pageerror", (e) => console.log("page error:", e.message));
await page.addInitScript(
  (tokens) => localStorage.setItem("hassTokens", JSON.stringify(tokens)),
  {
    hassUrl: base,
    clientId: `${base}/`,
    access_token,
    refresh_token,
    token_type: "Bearer",
    expires_in: 1800,
    expires: Date.now() + 1800 * 1000,
  },
);
await page.goto(base + path);
await page.waitForTimeout(+(process.env.WAIT ?? 3000));
// CLICKS="x,y;x,y" clicks those points (1 s apart) before the screenshot.
for (const point of (process.env.CLICKS ?? "").split(";").filter(Boolean)) {
  const [x, y] = point.split(",").map(Number);
  await page.mouse.click(x, y);
  await page.waitForTimeout(1000);
}
if (process.env.MOVE) {
  const [x, y] = process.env.MOVE.split(",").map(Number);
  await page.mouse.move(x, y, { steps: 10 });
  await page.waitForTimeout(300);
}
await page.screenshot({ path: out });
await browser.close();
console.log(out);
