#!/usr/bin/env node
// Browser side of the AI screenshot agent, as its own process. It runs the untrusted app in headless
// Chromium and never sees the AI token: shots.mjs starts it with a clean environment and talks to it
// over stdin/stdout, one JSON message per line.
//
//   → {"cmd": "open", "dir": "<unpacked files>"}   ← {"ok": true}
//   → {"cmd": "observe"}                           ← {"ok": true, "img": "<jpeg base64>", "elements": "..."}
//   → {"cmd": "act", "step": {...}}                ← {"ok": true} | {"ok": false, "error": "..."}
//   → {"cmd": "close"}                             (exits)
import readline from "node:readline";
import { createRequire } from "node:module";
import { openApp, capture, launchOptions } from "./harness.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");

const LIST_ELEMENTS = () => {
  const out = [];
  const els = document.querySelectorAll("button, a[href], input, textarea, select, [role=button], [onclick], [contenteditable=true], canvas, summary, label");
  let i = 0;
  for (const el of els) {
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4 || r.bottom < 0 || r.top > innerHeight) continue;
    el.setAttribute("data-shot-idx", String(i));
    const text = (el.innerText || el.value || el.getAttribute("aria-label") || el.placeholder || el.title || "").trim().slice(0, 50);
    out.push(`${i}: <${el.tagName.toLowerCase()}${el.type ? ` type=${el.type}` : ""}> "${text}" at ${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.width)}x${Math.round(r.height)}`);
    if (++i >= 80) break;
  }
  return out.join("\n");
};

async function act(page, step) {
  const el = () => page.locator(`[data-shot-idx="${Number(step.target)}"]`).first();
  const text = String(step.text || "").slice(0, 300);
  if (step.action === "click") await el().click({ timeout: 3000 });
  else if (step.action === "type") { await el().click({ timeout: 3000 }); await el().fill(text, { timeout: 3000 }).catch(() => page.keyboard.type(text)); }
  else if (step.action === "press") await page.keyboard.press(String(step.key || "Enter").slice(0, 20));
  else if (step.action === "tap") await page.mouse.click(Number(step.x) || 0, Number(step.y) || 0);
  await page.waitForTimeout(800);
}

const browser = await chromium.launch(launchOptions());
let app = null;
const reply = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const close = async () => { if (app) { await app.ctx.close(); app.srv.close(); } await browser.close(); process.exit(0); };
for await (const line of readline.createInterface({ input: process.stdin })) {
  let msg;
  try { msg = JSON.parse(line); } catch { continue; }
  try {
    if (msg.cmd === "open") { app = await openApp(browser, msg.dir); reply({ ok: true }); }
    else if (msg.cmd === "observe") {
      const img = await capture(app.ctx, app.page);
      const elements = await app.page.evaluate(LIST_ELEMENTS).catch(() => "");
      reply({ ok: true, img: img.toString("base64"), elements });
    } else if (msg.cmd === "act") { await act(app.page, msg.step); reply({ ok: true }); }
    else if (msg.cmd === "close") await close();
  } catch (e) {
    reply({ ok: false, error: String(e.message || e).split("\n")[0] });
  }
}
await close();
