#!/usr/bin/env node
// Submission pipeline, step 1 of 2: check every app a pull request adds or changes and write a review
// bundle that the reviewer UI (server/) shows: per app the unpacked files, report.json and screenshot
// candidates. No AI and no secrets here; step 2 (ai-run.mjs) adds the AI report and AI screenshots.
//
//   node scripts/review/run.mjs --out review-out catalog/my-app.json ...      # local files
//   node scripts/review/run.mjs --out review-out --pr 12 --repo owner/name     # a pull request (CI)
//   ... --pr 12 --repo owner/name --sha <commit>   # only if the pull request is still at that commit
//
// In PR mode only the submission files are read from the pull request, as data. No code from the pull
// request runs here, except the submitted app itself inside headless Chromium without network (harness.mjs).
// GITHUB_TOKEN avoids API rate limits.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { checkSubmission, curatedIds } from "./check.mjs";
import { baseShots } from "./shots.mjs";
import { launchOptions } from "./harness.mjs";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const CATALOG_FILE = /^catalog\/([^/]+)\.json$/;
const CATALOG_XDC = /^catalog\/([^/]+)\.xdc$/;

function args(argv) {
  const a = { files: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--out") a.out = argv[++i];
    else if (argv[i] === "--pr") a.pr = Number(argv[++i]);
    else if (argv[i] === "--repo") a.repo = argv[++i];
    else if (argv[i] === "--sha") a.sha = argv[++i]; // the commit the event was about (CI)
    else if (argv[i] === "--no-shots") a.noShots = true;
    else if (argv[i] === "--xdc") a.xdc = argv[++i]; // local testing: use this file instead of downloading
    else if (argv[i] === "--previous") a.previous = argv[++i]; // local testing: the approved version's json (an .xdc beside it is used)
    else a.files.push(argv[i]);
  }
  if (!a.out) throw new Error("--out is required");
  return a;
}

async function gh(url, accept = "application/vnd.github+json") {
  const res = await fetch(`https://api.github.com/${url}`, { headers: {
    accept, "user-agent": "xdc-store-review",
    ...(process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) } });
  if (!res.ok) throw new Error(`GitHub ${url}: HTTP ${res.status}`);
  return accept.endsWith("raw") ? Buffer.from(await res.arrayBuffer()) : res.json();
}

/** [{id, sub, status, raw}] plus the other changed files, from a pull request. */
async function fromPr(repo, pr, sha) {
  const info = await gh(`repos/${repo}/pulls/${pr}`);
  // a run for one commit (an ai-review label covers the commit it was added at) must not check a later push
  if (sha && info.head.sha !== sha) throw new Error(`pull request #${pr} moved from ${sha} to ${info.head.sha} since this run was started; not checking it`);
  const files = [];
  for (let page = 1; ; page++) {
    const batch = await gh(`repos/${repo}/pulls/${pr}/files?per_page=100&page=${page}`);
    files.push(...batch);
    if (batch.length < 100) break;
  }
  const subs = [], other = [], removed = [];
  const uploads = new Set(files.filter((f) => CATALOG_XDC.test(f.filename) && f.status !== "removed").map((f) => f.filename.match(CATALOG_XDC)[1]));
  for (const f of files) {
    if (CATALOG_XDC.test(f.filename) || f.filename === "catalog/README.md") continue;
    const m = f.filename.match(CATALOG_FILE);
    if (!m) { other.push(f.filename); continue; }
    if (f.status === "removed") { removed.push(m[1]); continue; }
    const raw = (await gh(`repos/${repo}/contents/${f.filename}?ref=${info.head.sha}`, "application/vnd.github.raw")).toString("utf8");
    // an uploaded app: the .xdc sits next to the file (changed in this PR, or already on the base branch)
    let xdc = null;
    if (/"upload"\s*:\s*true/.test(raw)) {
      try {
        const data = await gh(`repos/${repo}/contents/catalog/${m[1]}.xdc?ref=${info.head.sha}`, "application/vnd.github.raw");
        xdc = { data, url: `catalog/${m[1]}.xdc${uploads.has(m[1]) ? "" : " (unchanged)"}` };
      } catch { /* reported as missing by the check */ }
    }
    // an update: the approved version on the base branch, to compare with
    let previous = null;
    if (f.status !== "added") {
      try {
        const old = JSON.parse((await gh(`repos/${repo}/contents/${f.filename}?ref=${info.base.sha}`, "application/vnd.github.raw")).toString("utf8"));
        previous = { sub: old, xdc: null };
        if (old.upload) {
          const data = await gh(`repos/${repo}/contents/catalog/${m[1]}.xdc?ref=${info.base.sha}`, "application/vnd.github.raw");
          previous.xdc = { data, url: `catalog/${m[1]}.xdc (approved)` };
        }
      } catch { /* not readable: reviewed like a new app */ }
    }
    subs.push({ id: m[1], raw, xdc, isUpdate: f.status !== "added", previous });
  }
  // an .xdc changed without its .json is still a change to review
  for (const id of uploads) if (!subs.some((x) => x.id === id) && !removed.includes(id)) other.push(`catalog/${id}.xdc (without catalog/${id}.json)`);
  return { head_sha: info.head.sha, title: info.title, author: info.user.login, author_association: info.author_association,
    same_repo: info.head.repo?.full_name?.toLowerCase() === String(repo).toLowerCase(), head_ref: info.head.ref, subs, other, removed };
}

function fromFiles(files, prev) {
  const existing = new Set(JSON.parse(fs.readFileSync(path.join(ROOT, "catalog.json"), "utf8")).apps.map((a) => a.xdcget || a.repo?.split("/")[1].toLowerCase()));
  return { subs: files.map((f) => {
    const id = path.basename(f, ".json");
    const beside = f.replace(/\.json$/, ".xdc");
    const xdc = fs.existsSync(beside) ? { data: fs.readFileSync(beside), url: path.basename(beside) } : null;
    return { id, raw: fs.readFileSync(f, "utf8"), xdc, isUpdate: existing.has(id) || Boolean(prev), previous: prev };
  }), other: [], removed: [] };
}

function previousFromFile(file) {
  if (!file) return null;
  const beside = file.replace(/\.json$/, ".xdc");
  return { sub: JSON.parse(fs.readFileSync(file, "utf8")),
    xdc: fs.existsSync(beside) ? { data: fs.readFileSync(beside), url: path.basename(beside) } : null };
}

const a = args(process.argv.slice(2));
const src = a.pr ? await fromPr(a.repo || process.env.GITHUB_REPOSITORY, a.pr, a.sha) : fromFiles(a.files, previousFromFile(a.previous));
fs.mkdirSync(a.out, { recursive: true });

let browser = null;
if (!a.noShots && src.subs.length) {
  const { chromium } = createRequire(import.meta.url)("playwright");
  browser = await chromium.launch(launchOptions());
}
// the hand-picked official apps, from the base branch this runs on
const curated = curatedIds(JSON.parse(fs.readFileSync(path.join(ROOT, "catalog.json"), "utf8")));
const pr = a.pr ? { head_ref: src.head_ref, same_repo: src.same_repo } : null;
const apps = [];
for (const s of src.subs) {
  let sub;
  try { sub = JSON.parse(s.raw); } catch (e) { sub = { _unparsable: s.raw.slice(0, 2000) }; }
  const report = sub._unparsable !== undefined
    ? writeBroken(a.out, s.id)
    : await checkSubmission(s.id, sub, a.out, { isUpdate: s.isUpdate, otherChanges: src.other,
        xdc: a.xdc ? { data: fs.readFileSync(a.xdc), url: `file:${path.basename(a.xdc)}` } : s.xdc, previous: s.previous, pr, curated });
  const dir = path.join(a.out, s.id);
  const shots = browser && report.files ? await baseShots(browser, dir) : { shots: [], notes: ["no screenshots"] };
  apps.push({ id: s.id, ok: report.ok, update: s.isUpdate, errors: report.findings.filter((f) => f.level === "error").length,
    warnings: report.findings.filter((f) => f.level === "warn").length, ai_risk: null, screenshots: shots.shots.length,
    sha256: report.sha256 || null, version: report.version || null, update_from: report.update?.from || null });
  console.log(`${s.id}: ${report.ok ? "ok" : "problems"}, ${apps.at(-1).warnings} warnings, ${shots.shots.length} screenshots`);
}
await browser?.close();

const index = { pr: a.pr || null, head_sha: src.head_sha || null, title: src.title || null, author: src.author || null,
  author_association: src.author_association || null, same_repo: src.same_repo ?? null,
  created_at: new Date().toISOString(), apps, removed: src.removed, other_changes: src.other, ai: null };
fs.writeFileSync(path.join(a.out, "index.json"), JSON.stringify(index, null, 2) + "\n");
fs.writeFileSync(path.join(a.out, "summary.md"), summary(index));
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary(index));
if (!src.subs.length && !src.removed.length) console.log("no submission files in this change");
// a failed check is a result for the reviewer, not a crash: exit non-zero so the PR shows it
process.exitCode = apps.every((x) => x.ok) ? 0 : 1;

function writeBroken(out, id) {
  const dir = path.join(out, id);
  fs.mkdirSync(dir, { recursive: true });
  const report = { id, ok: false, findings: [{ level: "error", code: "json", text: `catalog/${id}.json is not valid JSON.` }], submission: {} };
  fs.writeFileSync(path.join(dir, "report.json"), JSON.stringify(report, null, 2) + "\n");
  return report;
}

function summary(ix) {
  const lines = ["## Submission checks", ""];
  if (!ix.apps.length) lines.push("No app submissions (catalog/*.json) in this change.");
  for (const x of ix.apps) {
    lines.push(`- **${x.id}**${x.update ? ` (update${x.update_from?.version ? ` from ${x.update_from.version}` : ""})` : ""}: ${x.ok ? "✅ checks passed" : `❌ ${x.errors} problem(s)`}, ${x.warnings} warning(s), ${x.screenshots} screenshot candidate(s)`);
  }
  for (const id of ix.removed) lines.push(`- **${id}**: removed from the catalog`);
  if (ix.other_changes.length) lines.push("", `⚠️ Also changes: ${ix.other_changes.join(", ")}`);
  lines.push("", "A reviewer opens this pull request in the store's review UI to test the app and approve it.", "");
  return lines.join("\n");
}
