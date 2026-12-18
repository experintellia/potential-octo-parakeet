#!/usr/bin/env node
// Release watcher: apps that come from GitHub or Codeberg releases update by themselves. For every
// approved app in catalog/ that is pinned to a release (`repo` + `version`), look for a newer release
// with an .xdc. For each one, open a pull request that moves `version` to the new tag and start the
// submission checks on it, so it reaches the store through the usual (quick) update review.
//
//   node scripts/review/watch-releases.mjs --repo owner/name [--dry-run]
//
// Apps from a direct link or an upload can't be watched; their developers send updates themselves.
// One update pull request per app at a time: while one is open, newer releases wait for the next run
// after it is merged or closed. Needs GITHUB_TOKEN with contents, pull-requests and actions write.
import fs from "node:fs";
import path from "node:path";
import { releasesOf, pickRelease } from "./check.mjs";
import { plain } from "./ai-comment.mjs";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");

/** The apps to check: pinned release-based submissions in catalog/. */
export function watched(dir = path.join(ROOT, "catalog")) {
  const out = [];
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".json")).sort()) {
    let sub;
    try { sub = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")); } catch { continue; }
    if (typeof sub.repo === "string" && typeof sub.version === "string") out.push({ id: f.slice(0, -5), sub });
  }
  return out;
}

/** Which apps have a newer release than the one they are pinned to: [{id, sub, tag}]. */
export async function findUpdates(apps, releases = releasesOf) {
  const found = [];
  for (const { id, sub } of apps) {
    try {
      const { version, ...unpinned } = sub;
      const newest = pickRelease(unpinned, await releases(unpinned));
      if (newest && newest.rel.tag !== version) found.push({ id, sub, tag: newest.rel.tag });
    } catch (e) {
      console.warn(`${id}: ${e.message}`);
    }
  }
  return found;
}

/** The catalog file with the new tag. The old sha256 stays until the review approves the new file. */
export function bumped(sub, tag) {
  return JSON.stringify({ ...sub, version: tag }, null, 2) + "\n";
}

const slug = (tag) => tag.toLowerCase().replace(/[^a-z0-9.-]+/g, "-").slice(0, 40);

async function main() {
  const repo = process.argv[process.argv.indexOf("--repo") + 1] || process.env.GITHUB_REPOSITORY;
  const dry = process.argv.includes("--dry-run");
  const token = process.env.GITHUB_TOKEN;
  const gh = async (method, url, body) => {
    const res = await fetch(`https://api.github.com/repos/${repo}/${url}`, { method, headers: { accept: "application/vnd.github+json",
      "user-agent": "xdc-store-release-watch", authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    if (!res.ok) throw new Error(`${method} ${url}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    return res.status === 204 ? null : res.json();
  };

  const updates = await findUpdates(watched());
  if (!updates.length) { console.log("all watched apps are up to date"); return; }
  const open = dry ? [] : await gh("GET", "pulls?state=open&per_page=100");
  const base = dry ? null : (await gh("GET", "")).default_branch;
  for (const u of updates) {
    const prefix = `update/${u.id}-`;
    if (open.some((p) => p.head.ref.startsWith(prefix))) { console.log(`${u.id}: ${u.tag} waits, an update is already open`); continue; }
    const name = u.sub.name || u.id;
    if (dry) { console.log(`${u.id}: would open "Update ${name} to ${u.tag}"`); continue; }
    const branch = `${prefix}${slug(u.tag)}`;
    const head = await gh("GET", `git/ref/heads/${base}`);
    const commit = await gh("GET", `git/commits/${head.object.sha}`);
    const tree = await gh("POST", "git/trees", { base_tree: commit.tree.sha,
      tree: [{ path: `catalog/${u.id}.json`, mode: "100644", type: "blob", content: bumped(u.sub, u.tag) }] });
    const next = await gh("POST", "git/commits", { message: `Update ${name} to ${u.tag}`, tree: tree.sha, parents: [head.object.sha] });
    await gh("POST", "git/refs", { ref: `refs/heads/${branch}`, sha: next.sha });
    const pr = await gh("POST", "pulls", { title: `Update ${name} to ${u.tag}`, head: branch, base,
      // the tag and the rest come from the app's repository and catalog file: plain text only (no mentions, links, HTML)
      body: `A new release of ${plain(u.sub.repo, 100)}${u.sub.forge ? ` on ${plain(u.sub.forge, 100)}` : ""}: **${plain(u.tag, 100)}** (the store has ${plain(u.sub.version, 100)}).\n\n` +
        "Opened by the release watcher. The checks compare it with the approved version; approving it in the review UI pins the new file." });
    // pull requests opened with the workflow token don't start workflows by themselves
    await gh("POST", "actions/workflows/submission.yml/dispatches", { ref: base, inputs: { pr: String(pr.number) } });
    console.log(`${u.id}: opened #${pr.number} for ${u.tag}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
