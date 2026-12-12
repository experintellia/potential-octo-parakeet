// Make a screenshot for every app in site/apps.json that has none.
//
// Each .xdc is unpacked and opened in headless Chromium at phone size, with a small
// stand-in for the webxdc API (one user, updates echo back to the app). The result is
// a first impression, not a curated screenshot: apps that need a second player, a file
// or WebGL may show a start screen or nothing useful. Nearly blank results are dropped.
//
// Usage: node scripts/screenshots.mjs [--all]   (--all also redoes apps that have screenshots)
// Needs playwright (npm i playwright; npx playwright install chromium) and `unzip`.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

// require() so a globally installed playwright (NODE_PATH) works too
const { chromium } = createRequire(import.meta.url)("playwright");

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const SITE = path.join(ROOT, "site");
const all = process.argv.includes("--all");

const STUB = `(() => {
  let listener = null, serial = 0;
  const updates = [];
  window.webxdc = {
    selfAddr: "preview@example.org",
    selfName: "Preview",
    sendUpdateInterval: 1000,
    sendUpdateMaxSize: 128000,
    setUpdateListener(cb, start = 0) {
      listener = cb;
      for (const u of updates) if (u.serial > start) cb(u);
      return Promise.resolve();
    },
    sendUpdate(update) {
      const u = { ...update, serial: ++serial, max_serial: serial };
      updates.push(u);
      setTimeout(() => listener && listener(u), 0);
    },
    getAllUpdates: () => Promise.resolve(updates),
    joinRealtimeChannel: () => ({ setListener() {}, send() {}, leave() {} }),
    sendToChat: () => Promise.resolve(),
    importFiles: () => Promise.resolve([]),
  };
})();`;

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css",
  ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml",
  ".wasm": "application/wasm", ".webp": "image/webp", ".woff2": "font/woff2" };

function serve(dir) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let p = decodeURIComponent(req.url.split("?")[0]);
      if (p === "/webxdc.js") { res.writeHead(200, { "content-type": "text/javascript" }); return res.end(STUB); }
      if (p.endsWith("/")) p += "index.html";
      const f = path.join(dir, p);
      if (!f.startsWith(dir) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { "content-type": TYPES[path.extname(f)] || "application/octet-stream" });
      fs.createReadStream(f).pipe(res);
    }).listen(0, "127.0.0.1", () => resolve(srv));
  });
}

const appsPath = path.join(SITE, "apps.json");
const data = JSON.parse(fs.readFileSync(appsPath, "utf8"));
const todo = data.apps.filter((a) => all || !a.screenshots.length);
console.log(`screenshots for ${todo.length} apps`);

const browser = await chromium.launch();
let made = 0;
for (const app of todo) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "xdc-"));
  let srv;
  try {
    execFileSync("unzip", ["-q", "-o", path.join(SITE, app.xdc), "-d", tmp]);
    srv = await serve(tmp);
    // no network beyond the app itself, like in a messenger
    const ctx = await browser.newContext({ viewport: { width: 390, height: 780 }, deviceScaleFactor: 2,
      isMobile: true, hasTouch: true, serviceWorkers: "block" });
    await ctx.route("**/*", (r) => (new URL(r.request().url()).hostname === "127.0.0.1" ? r.continue() : r.abort()));
    // apps load webxdc.js themselves; inject it too in case they don't
    await ctx.addInitScript(STUB);
    const page = await ctx.newPage();
    await page.goto(`http://127.0.0.1:${srv.address().port}/index.html`, { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(3000);
    const out = path.join(SITE, "screenshots", "auto", app.id);
    fs.mkdirSync(out, { recursive: true });
    const file = path.join(out, "1.jpg");
    // some apps keep the main thread busy (game loops, canvas); fall back to a raw CDP capture
    const buf = await page.screenshot({ type: "jpeg", quality: 80, timeout: 8000, animations: "disabled", caret: "hide" })
      .catch(async () => {
        const cdp = await ctx.newCDPSession(page);
        const { data } = await cdp.send("Page.captureScreenshot", { format: "jpeg", quality: 80 });
        return Buffer.from(data, "base64");
      });
    await ctx.close();
    // a nearly blank screen compresses to almost nothing
    if (buf.length < 12000) { console.log(`  ${app.id}: blank, skipped`); fs.rmSync(out, { recursive: true }); continue; }
    fs.writeFileSync(file, buf);
    app.screenshots = [`screenshots/auto/${app.id}/1.jpg`];
    app.auto_screenshots = true;
    made++;
    console.log(`  ${app.id}: ok (${Math.round(buf.length / 1024)} KB)`);
  } catch (e) {
    console.log(`  ${app.id}: failed, ${String(e.message || e).split("\n")[0]}`);
  } finally {
    srv?.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
await browser.close();
fs.writeFileSync(appsPath, JSON.stringify(data, null, 2) + "\n");
console.log(`made ${made} of ${todo.length}`);
