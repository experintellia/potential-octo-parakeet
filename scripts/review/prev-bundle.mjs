#!/usr/bin/env node
// The ai job's lookup of the last AI bundle of a pull request (review-pr-<n>-<sha>-ai), whose AI results
// ai-run.mjs may reuse. Prints the artifact id, or nothing.
//
//   node scripts/review/prev-bundle.mjs --repo owner/name --pr 12 [--branch main]
//
// The name alone proves nothing: workflows that run on `pull_request` (test.yml) use the pull request's
// own workflow files, so a fork can make them upload an artifact with any name. Only artifacts from a
// submission.yml run of this repository count, run with `pull_request_target` (whose workflow file comes
// from the base branch) or by hand on the default branch. The server applies the same rule
// (server/src/forge/github.rs). Needs GITHUB_TOKEN with actions: read.

export const WORKFLOW = ".github/workflows/submission.yml";

/** May the ai job (and the review UI) trust artifacts of this workflow run? */
export function trustedRun(run, repo, defaultBranch) {
  const file = String(run?.path || "").split("@")[0];
  if (file !== WORKFLOW || run.repository?.full_name !== repo) return false;
  if (run.event === "pull_request_target") return true;
  return run.event === "workflow_dispatch" && run.head_branch === defaultBranch && run.head_repository?.full_name === repo;
}

/**
 * The newest unexpired, trusted AI bundle of pull request `pr`, or null. `gh(path)` GETs
 * https://api.github.com/repos/<repo>/<path> and returns the parsed JSON.
 */
export async function lastAiBundle({ gh, repo, pr, defaultBranch, maxPages = 30 }) {
  const prefix = `review-pr-${pr}-`;
  const found = [];
  for (let page = 1; page <= maxPages; page++) {
    const { artifacts = [] } = await gh(`actions/artifacts?per_page=100&page=${page}`);
    found.push(...artifacts.filter((a) => !a.expired && a.name.startsWith(prefix) && a.name.endsWith("-ai")));
    if (artifacts.length < 100) break;
  }
  found.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  const runs = new Map();
  for (const a of found) {
    const id = a.workflow_run?.id;
    if (!id) continue;
    if (!runs.has(id)) runs.set(id, await gh(`actions/runs/${id}`));
    if (trustedRun(runs.get(id), repo, defaultBranch)) return a;
    console.warn(`ignoring ${a.name}: not from a ${WORKFLOW} run`);
  }
  return null;
}

async function main() {
  const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
  const repo = arg("--repo") || process.env.GITHUB_REPOSITORY;
  const pr = Number(arg("--pr"));
  if (!repo || !pr) throw new Error("--repo and --pr are required");
  const gh = async (p) => {
    const res = await fetch(`https://api.github.com/repos/${repo}${p ? `/${p}` : ""}`, { headers: { accept: "application/vnd.github+json",
      "user-agent": "xdc-store-review", ...(process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) } });
    if (!res.ok) throw new Error(`GitHub ${p}: HTTP ${res.status}`);
    return res.json();
  };
  const defaultBranch = arg("--branch") || (await gh("")).default_branch;
  const a = await lastAiBundle({ gh, repo, pr, defaultBranch });
  if (a) process.stdout.write(`${a.id}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
