// Runs an unpacked webxdc app in headless Chromium: a local server for its files, a stand-in for the
// webxdc API (one user, updates echo back) and no network beyond the app itself, like in a messenger.
//
// How the network is shut: the page's context uses the app's own server as its HTTP proxy, for every
// address including localhost, and that server answers only for its own origin. So fetch, workers,
// WebSocket and WebTransport (which go through the proxy with CONNECT, refused) reach nothing else, not
// even other ports on this machine. WebRTC may only use proxied TCP, which the proxy refuses too, and QUIC
// is off (launchOptions). ctx.route is a second fence for plain HTTP from pages.
//
// What this can't do: Chromium runs without its own sandbox here (as usual on CI runners), so an exploit
// of a browser bug would run as the same user as the scripts. That is why the AI token never goes into
// the browser's process (driver.mjs) and why the ai job only runs for trusted pull requests.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

export const STUB = `(() => {
  if (window.webxdc) return;
  let listener = null, serial = 0;
  const updates = [];
  window.webxdc = {
    selfAddr: "preview@example.org", selfName: "Preview",
    sendUpdateInterval: 1000, sendUpdateMaxSize: 128000,
    setUpdateListener(cb, start = 0) { listener = cb; for (const u of updates) if (u.serial > start) cb(u); return Promise.resolve(); },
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

const TYPES = { ".html": "text/html", ".htm": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css",
  ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".svg": "image/svg+xml", ".wasm": "application/wasm", ".webp": "image/webp", ".woff": "font/woff", ".woff2": "font/woff2",
  ".mp3": "audio/mpeg", ".ogg": "audio/ogg", ".wav": "audio/wav" };

/** Chromium launch options for running untrusted apps (see the top of this file). */
export function launchOptions() {
  return { args: ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--disable-quic"],
    ...(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {}) };
}

/** A server for the app's files that is also the page's proxy and refuses everything but itself. */
export function serve(dir) {
  const root = path.resolve(dir);
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const own = `127.0.0.1:${srv.address().port}`;
      let url;
      try { url = new URL(req.url, `http://${own}`); } catch { res.writeHead(400); return res.end(); }
      // as a proxy it gets absolute URLs: only its own origin is served
      if (url.host !== own || req.headers.host !== own) { res.writeHead(403); return res.end(); }
      let p = decodeURIComponent(url.pathname);
      if (p === "/webxdc.js") { res.writeHead(200, { "content-type": "text/javascript" }); return res.end(STUB); }
      if (p.endsWith("/")) p += "index.html";
      const f = path.join(root, p);
      if (!f.startsWith(root + path.sep) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { "content-type": TYPES[path.extname(f).toLowerCase()] || "application/octet-stream" });
      fs.createReadStream(f).pipe(res);
    });
    // tunnels (https, wss, WebTransport, TURN over TCP) and WebSocket upgrades: never
    srv.on("connect", (_req, sock) => sock.end("HTTP/1.1 403 Forbidden\r\n\r\n"));
    srv.on("upgrade", (_req, sock) => sock.destroy());
    srv.listen(0, "127.0.0.1", () => resolve(srv));
  });
}

/** A phone-sized page with the app loaded. Close the returned ctx and srv when done. */
export async function openApp(browser, dir) {
  const srv = await serve(dir);
  const origin = `http://127.0.0.1:${srv.address().port}`;
  const ctx = await browser.newContext({ viewport: { width: 390, height: 780 }, deviceScaleFactor: 2,
    isMobile: true, hasTouch: true, serviceWorkers: "block",
    // Playwright adds <-loopback>, so localhost goes through the proxy too
    proxy: { server: origin } });
  await ctx.route("**/*", (r) => (new URL(r.request().url()).origin === origin ? r.continue() : r.abort()));
  await ctx.addInitScript(STUB);
  const page = await ctx.newPage();
  await page.goto(`${origin}/index.html`, { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(2500);
  return { ctx, page, srv };
}

/** JPEG of the page; apps with busy main threads (game loops) get a raw CDP capture instead. */
export async function capture(ctx, page) {
  return page.screenshot({ type: "jpeg", quality: 80, timeout: 8000, animations: "disabled", caret: "hide" })
    .catch(async () => {
      const cdp = await ctx.newCDPSession(page);
      const { data } = await cdp.send("Page.captureScreenshot", { format: "jpeg", quality: 80 });
      return Buffer.from(data, "base64");
    });
}
