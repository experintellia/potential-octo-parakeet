#!/usr/bin/env node
// Submission pipeline, step 2 of 2: the AI suspiciousness report and AI screenshots for a review bundle
// that run.mjs made. Writes ai-report.json per app, adds AI screenshots, updates index.json and writes
// ai-comment.md, the report as a pull request comment (the report is public, like the pull request).
//
//   node scripts/review/ai-run.mjs --bundle review-out [--previous prev-bundle]
//
// AI runs cost money, so they aren't repeated for every commit: with --previous (the last AI bundle of
// the same pull request), an app whose .xdc, listing text and AI model are unchanged keeps its AI report
// and AI screenshots. AI_FRESH=1 forces a new run.
//
// Reads the bundle as data: the AI reads the app's files as text, and the app itself only runs in the
// driver process (driver.mjs), which is started without the AI token. AI settings: see ai.mjs.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { aiConfig } from "./ai.mjs";
import { aiReport } from "./ai-report.mjs";
import { aiShots } from "./shots.mjs";
import { comment } from "./ai-comment.mjs";

const at = process.argv.indexOf("--bundle");
if (at < 0) throw new Error("--bundle is required");
const bundle = process.argv[at + 1];
const prevAt = process.argv.indexOf("--previous");
const previous = prevAt > 0 && process.env.AI_FRESH !== "1" ? process.argv[prevAt + 1] : null;
const cfg = aiConfig();
console.log(`AI: ${cfg.enabled ? `${cfg.provider} / ${cfg.model}` : "off (no token)"}`);

const indexPath = path.join(bundle, "index.json");
const index = JSON.parse(fs.readFileSync(indexPath, "utf8"));
const reports = [];
for (const app of index.apps) {
  if (!/^[a-z0-9-]{3,50}$/.test(app.id)) continue;
  const dir = path.join(bundle, app.id);
  const key = aiKey(cfg, dir);
  const reused = key && previous ? reuse(path.join(previous, app.id), dir, key) : null;
  const ai = reused?.ai || await aiReport(cfg, dir);
  const shots = reused?.shots || await aiShots(cfg, dir);
  if (key && !ai.skipped) fs.writeFileSync(path.join(dir, "ai-key.txt"), key);
  app.ai_reused = Boolean(reused);
  app.ai_risk = ai.risk || null;
  app.screenshots = shots.shots.length;
  reports.push({ id: app.id, ai });
  console.log(`${app.id}: AI risk ${ai.risk || "-"}${ai.skipped ? ` (${ai.skipped})` : ""}, ${shots.shots.length} screenshots${reused ? " (reused from the last run)" : ""}`);
}

/** What the AI results depend on: the exact .xdc, the listing text it is compared with, the model. */
function aiKey(cfg, dir) {
  if (!cfg.enabled) return null;
  const report = JSON.parse(fs.readFileSync(path.join(dir, "report.json"), "utf8"));
  if (!report.sha256) return null;
  const s = report.submission || {};
  const listing = { name: s.name, subtitle: s.subtitle, description: s.description, category: s.category, behaviour: s.behaviour };
  return crypto.createHash("sha256").update(JSON.stringify({ xdc: report.sha256, provider: cfg.provider, model: cfg.model, listing })).digest("hex");
}

/** The previous run's AI report and AI screenshots for this app, if they were made for the same key. */
function reuse(prevDir, dir, key) {
  try {
    if (fs.readFileSync(path.join(prevDir, "ai-key.txt"), "utf8").trim() !== key) return null;
    const ai = JSON.parse(fs.readFileSync(path.join(prevDir, "ai-report.json"), "utf8"));
    const prevShots = JSON.parse(fs.readFileSync(path.join(prevDir, "screenshots.json"), "utf8"));
    const meta = JSON.parse(fs.readFileSync(path.join(dir, "screenshots.json"), "utf8"));
    const aiShots = (prevShots.shots || []).filter((x) => x.by === "ai" && /^ai-\d+\.jpg$/.test(x.file));
    fs.mkdirSync(path.join(dir, "screenshots"), { recursive: true });
    for (const x of aiShots) fs.copyFileSync(path.join(prevDir, "screenshots", x.file), path.join(dir, "screenshots", x.file));
    meta.shots = meta.shots.filter((x) => x.by !== "ai").concat(aiShots);
    meta.ai_log = prevShots.ai_log;
    meta.notes = [...(meta.notes || []), "AI screenshots reused from the previous run (same .xdc, listing and model)."];
    fs.writeFileSync(path.join(dir, "ai-report.json"), JSON.stringify(ai, null, 2) + "\n");
    fs.writeFileSync(path.join(dir, "screenshots.json"), JSON.stringify(meta, null, 2) + "\n");
    return { ai, shots: meta };
  } catch {
    return null;
  }
}
index.ai = cfg.enabled ? { provider: cfg.provider, model: cfg.model } : null;
fs.writeFileSync(indexPath, JSON.stringify(index, null, 2) + "\n");
fs.writeFileSync(path.join(bundle, "ai-comment.md"), comment(reports));
