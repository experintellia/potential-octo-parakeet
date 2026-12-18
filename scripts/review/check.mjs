// Automatic checks for one submitted app: fetch the .xdc, unpack it safely, validate it and look at
// what the code does. The result is a report for the reviewer, not a verdict: "error" findings block
// the submission, "warn" and "info" are things a human should look at.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readZip } from "./zip.mjs";
import { validate, BEHAVIOURS, NEEDS_UPDATES, NEEDS_REALTIME, SHARES_NOTHING } from "../../site/submit/schema.js";

/** Branch prefix of the xdcget import's pull requests (scripts/review/import-xdcget.mjs BRANCH). */
export const IMPORT_BRANCH = "import/xdcget/";

export const MAX_XDC = 50 * 1024 * 1024;
const BIG_XDC = 10 * 1024 * 1024;

async function get(url, accept) {
  const headers = { accept, "user-agent": "xdc-store-review" };
  if (process.env.GITHUB_TOKEN && url.startsWith("https://api.github.com/")) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const res = await fetch(url, { headers, redirect: "follow" });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const len = Number(res.headers.get("content-length") || 0);
  if (len > MAX_XDC) throw new Error(`${url}: ${len} bytes, at most ${MAX_XDC}`);
  return res;
}

/** The forge a `repo` lives on: github.com (default) or a Forgejo/Gitea host such as codeberg.org. */
export const forgeOf = (sub) => (sub.forge || "github.com").toLowerCase();

/**
 * Releases of a submission's `repo`, newest first, the same shape for every forge:
 * [{tag, published_at, draft, assets: [{name, size, url}]}]. With `tag`, only that release.
 */
export async function releasesOf(sub, tag = null) {
  const forge = forgeOf(sub);
  const t = tag && encodeURIComponent(tag);
  if (forge === "github.com") {
    const list = tag
      ? [await (await get(`https://api.github.com/repos/${sub.repo}/releases/tags/${t}`, "application/json")).json()]
      : await (await get(`https://api.github.com/repos/${sub.repo}/releases?per_page=20`, "application/json")).json();
    return list.map((r) => ({ tag: r.tag_name, published_at: r.published_at, draft: r.draft,
      assets: r.assets.map((a) => ({ name: a.name, size: a.size, url: a.url, browser_url: a.browser_download_url, github: true })) }));
  }
  // Forgejo and Gitea (Codeberg and self-hosted): /api/v1, assets download from browser_download_url
  const api = `https://${forge}/api/v1/repos/${sub.repo}`;
  const list = tag
    ? [await (await get(`${api}/releases/tags/${t}`, "application/json")).json()]
    : await (await get(`${api}/releases?limit=20`, "application/json")).json();
  return list.map((r) => ({ tag: r.tag_name, published_at: r.published_at, draft: r.draft,
    assets: (r.assets || []).map((a) => ({ name: a.name, size: a.size, url: a.browser_download_url, browser_url: a.browser_download_url })) }));
}

/** The release and .xdc asset a submission means: the pinned `version`, or the newest release with one .xdc. */
export function pickRelease(sub, releases) {
  for (const rel of releases) { // newest first; pre-releases count, drafts don't
    if (rel.draft) continue;
    let xdcs = rel.assets.filter((a) => a.name.endsWith(".xdc"));
    if (sub.asset) xdcs = xdcs.filter((a) => a.name === sub.asset);
    if (xdcs.length === 1) return { rel, asset: xdcs[0] };
  }
  return null;
}

/** Download the .xdc a submission points at. Returns {data, version, released_at, url}. */
export async function fetchXdc(sub) {
  if (sub.upload) throw new Error("the uploaded .xdc (catalog/<id>.xdc) is missing from the pull request");
  if (sub.xdc_url) {
    const res = await get(sub.xdc_url, "application/octet-stream");
    return { data: await readCapped(res), version: null, released_at: null, url: sub.xdc_url };
  }
  // a pinned version means exactly that release; otherwise the newest one
  const found = pickRelease(sub, await releasesOf(sub, sub.version || null));
  if (!found) throw new Error(sub.asset ? `no release of ${sub.repo} has ${sub.asset}` : `no release of ${sub.repo} has exactly one .xdc file`);
  const { rel, asset } = found;
  if (asset.size > MAX_XDC) throw new Error(`${asset.name}: ${asset.size} bytes, at most ${MAX_XDC}`);
  const res = await get(asset.url, "application/octet-stream");
  return { data: await readCapped(res), version: rel.tag, released_at: rel.published_at, url: asset.browser_url };
}

/** The response body, at most MAX_XDC bytes even when the server sends no (or a wrong) content-length. */
export async function readCapped(res, max = MAX_XDC) {
  const parts = [];
  let total = 0;
  for await (const chunk of res.body ?? []) {
    total += chunk.length;
    if (total > max) {
      await res.body.cancel?.().catch(() => {});
      throw new Error(`${res.url || "download"}: more than ${max} bytes`);
    }
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}

/** The top-level keys of manifest.toml. webxdc manifests are flat key = "value" files. */
export function parseManifest(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) break; // tables are not part of the spec
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([0-9]+))\s*(#.*)?$/);
    if (m) out[m[1]] = m[2] !== undefined ? m[2].replace(/\\(.)/g, "$1") : m[3] ?? Number(m[4]);
  }
  return out;
}

// webxdc API usage. Matched in the bundled code, so libraries that wrap the API are covered too.
const APIS = {
  sendUpdate: /\bsendUpdate\s*\(/, setUpdateListener: /\bsetUpdateListener\s*\(/, joinRealtimeChannel: /\bjoinRealtimeChannel\s*\(/,
  sendToChat: /\bsendToChat\s*\(/, importFiles: /\bimportFiles\s*\(/, getAllUpdates: /\bgetAllUpdates\s*\(/,
  notify: /\bnotify\s*:/, // field of the update object, needs a newer messenger
};
// Things a reviewer should look at. Network access is blocked by messengers anyway, but an app that
// tries it is either broken offline or up to something.
const FLAGS = [
  ["network", "warn", "Tries to reach the network (blocked inside messengers)", /\b(fetch\s*\(|XMLHttpRequest|new\s+WebSocket|EventSource\s*\(|sendBeacon\s*\(|RTCPeerConnection)/],
  ["eval", "warn", "Runs code from strings (eval / new Function)", /\beval\s*\(|new\s+Function\s*\(|setTimeout\s*\(\s*["'`]/],
  ["obfuscated", "warn", "Looks obfuscated (hex identifiers or long escape runs)", /_0x[0-9a-f]{4,}|(\\x[0-9a-f]{2}){12,}/i],
  ["external-url", "info", "Loads or links external URLs", /(src|href)\s*=\s*["']https?:\/\/(?!localhost)/i],
  ["service-worker", "info", "Registers a service worker", /serviceWorker\s*\.\s*register/],
  ["popup", "info", "Opens windows or links", /\bwindow\.open\s*\(/],
  ["cookies", "info", "Uses document.cookie", /document\.cookie/],
  ["inner-html", "info", "Writes HTML with innerHTML (check that peer data is escaped)", /\.innerHTML\s*[+]?=/],
];
// dev shims and test doubles bundled by mistake shouldn't count as the app's own API usage
const SHIM = /(^|\/)(webxdc(\.d)?\.js|[^/]*(shim|stub|mock)[^/]*\.js)$/i;
const CODE = /\.(html?|m?js)$/i;

/** Inspect unpacked files against the submission. Returns {findings, apis, detected, manifest, files}. */
export function inspect(files, sub, { size = 0, isUpdate = false } = {}) {
  const findings = [];
  const add = (level, code, text, where) => findings.push({ level, code, text, ...(where ? { where } : {}) });
  const byName = new Map(files.map((f) => [f.name, f]));

  if (size > BIG_XDC) add("warn", "size", `The .xdc is ${(size / 1024 / 1024).toFixed(1)} MB. Apps are sent in chats, so smaller is better.`);
  if (!byName.has("index.html")) add("error", "no-index", "There is no index.html at the top of the .xdc.");
  let manifest = {};
  if (byName.has("manifest.toml")) {
    manifest = parseManifest(byName.get("manifest.toml").data.toString("utf8"));
    if (!manifest.name) add("warn", "manifest-name", "manifest.toml has no name; messengers will show the file name.");
  } else add("warn", "no-manifest", "There is no manifest.toml, so messengers show the file name as the app name.");
  const icon = ["icon.png", "icon.jpg"].find((n) => byName.has(n));
  if (!icon) add("warn", "no-icon", "There is no icon.png or icon.jpg.");
  if (manifest.source_code_url && sub.source_code_url && norm(manifest.source_code_url) !== norm(sub.source_code_url))
    add("info", "source-mismatch", `manifest.toml says the source is ${manifest.source_code_url}, the submission says ${sub.source_code_url}.`);
  if (sub.repo && manifest.source_code_url && !norm(manifest.source_code_url).includes(sub.repo.toLowerCase()))
    add("info", "source-mismatch", `manifest.toml says the source is ${manifest.source_code_url}, not github.com/${sub.repo}.`);

  const apis = Object.fromEntries(Object.keys(APIS).map((k) => [k, []]));
  const flagged = new Map();
  for (const f of files) {
    if (!CODE.test(f.name) || SHIM.test(f.name)) continue;
    const text = f.data.toString("utf8");
    for (const [api, re] of Object.entries(APIS)) if (re.test(text)) apis[api].push(f.name);
    for (const [code, level, label, re] of FLAGS) {
      const m = re.exec(text);
      if (!m) continue;
      const line = text.slice(0, m.index).split("\n").length;
      if (!flagged.has(code)) flagged.set(code, { level, label, where: [] });
      flagged.get(code).where.push(`${f.name}:${line}`);
    }
  }
  for (const [code, { level, label, where }] of flagged) add(level, code, label, where.slice(0, 10));
  if (apis.notify.length && !apis.sendUpdate.length) apis.notify = []; // "notify:" without updates is something else

  // what the code does, as behaviour tags, compared to what the developer claims
  const shares = apis.sendUpdate.length > 0, live = apis.joinRealtimeChannel.length > 0;
  const detected = [...(shares ? ["shared-state"] : []), ...(live ? ["realtime"] : [])];
  const claims = new Set(sub.behaviour || []);
  const needShare = NEEDS_UPDATES.filter((b) => claims.has(b));
  const needLive = NEEDS_REALTIME.filter((b) => claims.has(b));
  if (needShare.length && !shares) add("warn", "claim-share", `Claims ${needShare.join(", ")}, but the code never calls webxdc.sendUpdate.`);
  if (needLive.length && !live) add("warn", "claim-live", `Claims ${needLive.join(", ")}, but the code never calls webxdc.joinRealtimeChannel.`);
  if (SHARES_NOTHING.some((b) => claims.has(b)) && shares) add("warn", "claim-solo", "Claims to share nothing, but the code calls webxdc.sendUpdate.");
  if (shares && !needShare.length && !claims.has("multiplayer")) add("info", "unclaimed-share", "The code sends updates, but no shared behaviour is claimed.");
  if (live && !needLive.length) add("info", "unclaimed-live", "The code joins a realtime channel, but no live behaviour is claimed.");
  if (!claims.size) add("info", "no-claims", "No integration level is claimed.");
  if (apis.sendToChat.length) add("info", "sends-to-chat", "Can send files or text to the chat (review-only signal).", apis.sendToChat.slice(0, 5));
  if (apis.importFiles.length) add("info", "imports-files", "Asks the user to pick files (review-only signal).", apis.importFiles.slice(0, 5));
  if (apis.notify.length) add("info", "notifies", "Sends notifications with updates (review-only signal).", apis.notify.slice(0, 5));
  if (isUpdate) add("info", "update", "This changes an app that is already in the store.");

  return {
    findings, apis, detected, manifest, icon: icon || null,
    files: files.map((f) => ({ name: f.name, size: f.size })).sort((a, b) => a.name.localeCompare(b.name)),
    claimed: [...claims].filter((b) => b in BEHAVIOURS),
  };
}

const norm = (u) => String(u).toLowerCase().replace(/\.git$/, "").replace(/\/+$/, "");

const sha = (data) => crypto.createHash("sha256").update(data).digest("hex");

/** Minified or generated code: a diff of it says little, but that the file changed still does. */
function looksMinified(data) {
  if (data.includes(0)) return false;
  const lines = data.toString("utf8").split("\n");
  return data.length > 2000 && data.length / lines.length > 300;
}

/** Compare the files of the approved version with the new one. */
export function diffFiles(before, after) {
  const old = new Map(before.map((f) => [f.name, f]));
  const out = { added: [], removed: [], changed: [], unchanged: 0 };
  for (const f of after) {
    const o = old.get(f.name);
    old.delete(f.name);
    const info = { name: f.name, size: f.size, binary: f.data.includes(0), minified: looksMinified(f.data) };
    if (!o) out.added.push(info);
    else if (sha(o.data) !== sha(f.data)) out.changed.push({ ...info, before_size: o.size });
    else out.unchanged++;
  }
  for (const o of old.values()) out.removed.push({ name: o.name, size: o.size });
  return out;
}

/** For an update: unpack the approved version into <dir>/previous/ and write changes.json. */
async function compareWithApproved(dir, previous, files, report) {
  const add = (level, code, text) => report.findings.push({ level, code, text });
  let got;
  try {
    got = previous.xdc || await fetchXdc(previous.sub);
  } catch (e) {
    add("warn", "update-base", `The approved version could not be fetched to compare (${e.message}). Review it like a new app.`);
    return null;
  }
  const oldSha = sha(got.data);
  if (previous.sub.sha256 && previous.sub.sha256 !== oldSha) {
    add("warn", "update-base", "The approved version's file has changed since it was approved, so there is nothing trustworthy to compare with. Review it like a new app.");
    return null;
  }
  const before = readZip(got.data);
  for (const f of before) {
    const p = path.join(dir, "previous", f.name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, f.data);
  }
  const changes = { from: { version: got.version || previous.sub.version || null, sha256: oldSha, pinned: Boolean(previous.sub.sha256) },
    to: { version: report.version, sha256: report.sha256 }, ...diffFiles(before, files) };
  if (oldSha === report.sha256) add("info", "update", "The .xdc is the same as the approved version; only the store listing changed.");
  else add("info", "update", `Update from ${changes.from.version || oldSha.slice(0, 12)}: ${changes.changed.length} changed, ${changes.added.length} added, ${changes.removed.length} removed, ${changes.unchanged} unchanged file(s).`);
  fs.writeFileSync(path.join(dir, "changes.json"), JSON.stringify(changes, null, 2) + "\n");
  return changes;
}

/**
 * Where a submission comes from. The "imported": "xdcget" marker (store page not written by the developer,
 * replaces the hand-picked official listing on approval) is only trusted on the import's own pull requests:
 * an import/xdcget/<id> branch of this repository, or an update of a file that was imported before.
 * `pr` is {head_ref, same_repo} (null when checking local files), `curated` the ids of the hand-picked
 * official apps in catalog.json.
 */
export function provenance(id, sub, { pr = null, curated = new Set(), previous = null } = {}) {
  const findings = [];
  const fromImport = Boolean(pr && pr.same_repo && pr.head_ref === IMPORT_BRANCH + id);
  const wasImported = previous?.sub?.imported === "xdcget";
  const imported = sub.imported === "xdcget";
  if (imported && !fromImport && !wasImported)
    findings.push(pr
      ? { level: "error", code: "imported", text: `"imported": "xdcget" is set only by the xdcget import, on an ${IMPORT_BRANCH}${id} branch of this repository. Remove it.` }
      : { level: "warn", code: "imported", text: `"imported": "xdcget" can't be verified outside a pull request from the xdcget import.` });
  if (curated.has(id) && !(imported && (fromImport || wasImported)))
    findings.push({ level: "error", code: "curated-id", text: `"${id}" is a hand-picked app from the official webxdc collection in catalog.json. Only its xdcget import can replace that listing; pick another id.` });
  return findings;
}

/** Ids of the hand-picked official apps in catalog.json (lowercase, like file names). */
export function curatedIds(catalog) {
  return new Set((catalog.apps || []).filter((a) => a.xdcget).map((a) => String(a.xdcget).toLowerCase()));
}

/**
 * Full check of one submission file into outDir/<id>/: submission.json, app.xdc, files/, report.json.
 * For an update, `previous` is the approved version ({sub, xdc?}) and the bundle also gets previous/ and
 * changes.json, so the reviewer sees what changed.
 */
export async function checkSubmission(id, sub, outDir, { isUpdate = false, otherChanges = [], xdc = null, previous = null, pr = null, curated = new Set() } = {}) {
  const dir = path.join(outDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "submission.json"), JSON.stringify(sub, null, 2) + "\n");
  const report = { id, checked_at: new Date().toISOString(), ok: false, findings: [], submission: sub };
  const fail = (code, text) => { report.findings.push({ level: "error", code, text }); };
  for (const e of validate(sub, id)) fail("format", e);
  report.findings.push(...provenance(id, sub, { pr, curated, previous }));
  for (const f of otherChanges) report.findings.push({ level: "warn", code: "other-files", text: `The pull request also changes ${f}. Submissions should only add or change catalog/<id>.json.` });

  if (!report.findings.some((f) => f.level === "error")) {
    try {
      const got = xdc || await fetchXdc(sub);
      fs.writeFileSync(path.join(dir, "app.xdc"), got.data);
      const sha256 = sha(got.data);
      // what the reviewer sees is pinned by this hash when the app is approved
      Object.assign(report, { xdc_url: got.url, version: got.version || sub.version || null, released_at: got.released_at, size: got.data.length, sha256 });
      // an update may keep the old pin; approving it pins the new file
      const keptOldPin = previous?.sub?.sha256 && sub.sha256 === previous.sub.sha256;
      if (sub.sha256 && sub.sha256 !== sha256 && !keptOldPin)
        report.findings.push({ level: "error", code: "sha256", text: `The .xdc doesn't match the pinned sha256 (${sub.sha256.slice(0, 12)}…, got ${sha256.slice(0, 12)}…). A new version needs a new sha256 and a new review.` });
      const files = readZip(got.data);
      for (const f of files) {
        const p = path.join(dir, "files", f.name);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, f.data);
      }
      const r = inspect(files, sub, { size: got.data.length, isUpdate });
      report.findings.push(...r.findings);
      Object.assign(report, { apis: r.apis, detected: r.detected, claimed: r.claimed, manifest: r.manifest, icon: r.icon, files: r.files });
      if (previous) {
        const c = await compareWithApproved(dir, previous, files, report);
        if (c) report.update = { from: c.from, changed: c.changed.length, added: c.added.length, removed: c.removed.length, unchanged: c.unchanged };
      }
    } catch (e) {
      fail("xdc", `Could not read the app: ${e.message}`);
    }
  }
  report.ok = !report.findings.some((f) => f.level === "error");
  fs.writeFileSync(path.join(dir, "report.json"), JSON.stringify(report, null, 2) + "\n");
  return report;
}
