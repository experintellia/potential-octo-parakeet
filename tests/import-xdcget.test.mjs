// Unit tests of the xdcget import (scripts/review/import-xdcget.mjs): node --test tests/import-xdcget.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { sourceOf, splitDescription, draft, candidates, readmeImages, prBody, importPulls, existing } from "../scripts/review/import-xdcget.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { validate } from "../site/submit/schema.js";

const entry = (over = {}) => ({ app_id: "dev-shared-list", name: "Shared List", description: "Shopping list\nAdd items together.",
  category: "tool", source_code_url: "https://codeberg.org/dev/shared-list", tag_name: "v1.2", date: "2026-11-02T10:00:00Z",
  url: "https://apps.example/dev-shared-list.xdc", ...over });

test("sources: GitHub and Codeberg become repo (+forge), other hosts a direct link", () => {
  assert.deepEqual(sourceOf("https://github.com/dev/app/"), { repo: "dev/app", owner: "dev", host: "github.com" });
  assert.deepEqual(sourceOf("https://codeberg.org/dev/app.git"), { repo: "dev/app", forge: "codeberg.org", owner: "dev", host: "codeberg.org" });
  assert.equal(sourceOf("https://git.example/dev/app"), null);
  const d = draft(entry({ source_code_url: "https://git.example/dev/app" }));
  assert.equal(d.sub.xdc_url, "https://apps.example/dev-shared-list.xdc");
  assert.equal(d.sub.repo, undefined);
  assert.deepEqual(d.errs, []);
});

test("xdcget's first line is the subtitle, the rest the description", () => {
  assert.deepEqual(splitDescription("Short\nLong one\nmore"), { short: "Short", long: "Long one\nmore" });
  const d = draft(entry());
  assert.equal(d.id, "dev-shared-list");
  assert.deepEqual(d.sub, { repo: "dev/shared-list", forge: "codeberg.org", source_code_url: "https://codeberg.org/dev/shared-list",
    version: "v1.2", name: "Shared List", author: "dev", author_url: "https://codeberg.org/dev", subtitle: "Shopping list",
    description: "Add items together.", category: "tool", imported: "xdcget" });
  assert.deepEqual(validate(d.sub, d.id), []);
  assert.ok(d.notes.some((n) => n.includes("behaviours")));
});

test("an earlier pick in catalog.json prefills the page; topic categories become tags", () => {
  const d = draft(entry({ description: "Split bills" }), { xdcget: "dev-shared-list", subtitle: "Split bills with your group",
    category: "finance", tags: ["organisation"], behaviour: ["collaborative", "nope"] });
  assert.equal(d.sub.subtitle, "Split bills with your group");
  assert.equal(d.sub.category, "tool");
  assert.deepEqual(d.sub.tags, ["finance", "organisation"]);
  assert.deepEqual(d.sub.behaviour, ["collaborative"]);
  assert.equal(d.sub.description, "Split bills");
  assert.ok(d.notes.some((n) => n.includes("no long description")));
  assert.deepEqual(d.errs, []);
});

test("too long texts are cut so the prefilled file passes the checks", () => {
  const d = draft(entry({ name: "A very long name for a tiny app that goes on and on", description: "word ".repeat(30) }));
  assert.ok(d.sub.name.length <= 40 && d.sub.name.endsWith("…"));
  assert.ok(d.sub.subtitle.length <= 60);
  assert.deepEqual(d.errs, []);
});

test("candidates: newest first, minus what the store has or imported before", () => {
  const lock = [entry({ app_id: "old", date: "2024-01-01" }), entry({ app_id: "new-one", date: "2026-12-01" }),
    entry({ app_id: "in-store", date: "2026-10-01" }), entry({ app_id: "same-repo", date: "2026-10-01", source_code_url: "https://github.com/me/mine" }),
    entry({ app_id: "skipped", date: "2026-09-01" }), entry({ app_id: "Bad Id!" })];
  const have = { ids: new Set(["in-store"]), repos: new Set(["github.com/me/mine"]) };
  const ids = (l) => l.map((e) => e.app_id);
  assert.deepEqual(ids(candidates(lock, have, new Set(["import/xdcget/skipped"]))), ["new-one", "old"]);
  assert.deepEqual(ids(candidates(lock, have, new Set(["import/xdcget/skipped"]), ["skipped"])), ["skipped"]);
});

test("README screenshots: relative paths, GitHub blob links, no badges or logos", () => {
  const md = "![logo](logo.png) ![s1](./docs/s1.png) ![b](https://img.shields.io/x.svg)\n<img src=\"shots/two.webp\" width=200>\n"
    + "![gh](https://github.com/dev/app/blob/main/s3.jpg) ![page](https://example.org/page)";
  assert.deepEqual(readmeImages(md, "https://raw.githubusercontent.com/dev/app/HEAD/"), [
    "https://raw.githubusercontent.com/dev/app/HEAD/docs/s1.png", "https://raw.githubusercontent.com/dev/app/HEAD/shots/two.webp",
    "https://raw.githubusercontent.com/dev/app/main/s3.jpg"]);
});

test("the pull request lists what still needs a human", () => {
  const e = entry(), d = draft(e);
  const body = prBody(e, d);
  assert.match(body, /Store page/);
  for (const n of d.notes) assert.ok(body.includes(`- [ ] ${n}`));
});

test("only this repository's import branches count as import pull requests", () => {
  const pr = (ref, repo) => ({ head: { ref, repo: repo && { full_name: repo } } });
  const pulls = [pr("import/xdcget/a", "Owner/Store"), pr("import/xdcget/b", "fork/store"), pr("submit/c", "owner/store"), pr("import/xdcget/d", null)];
  assert.deepEqual(importPulls(pulls, "owner/store").map((p) => p.head.ref), ["import/xdcget/a"]);
});

test("earlier picks are found whatever the case of their xdcget id", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "xdcget-"));
  fs.writeFileSync(path.join(root, "catalog.json"), JSON.stringify({ apps: [{ xdcget: "Dev-Shared-List", subtitle: "Picked" }, { repo: "me/mine" }] }));
  const have = existing(root);
  assert.equal(have.picks.get("dev-shared-list").subtitle, "Picked");
  assert.ok(have.repos.has("github.com/me/mine"));
});

test("build: only the matching xdcget import replaces a hand-picked official listing", () => {
  const script = `
import json, sys
sys.path.insert(0, "scripts")
import build_apps as b
entry = {"app_id": "dev-shared-list", "source_code_url": "https://codeberg.org/Dev/shared-list.git", "url": "https://apps.example/x.xdc"}
imp = {"repo": "dev/shared-list", "forge": "codeberg.org", "imported": "xdcget"}
print(json.dumps([
  b.replaces_pick(imp, entry),
  b.replaces_pick({**imp, "imported": None}, entry),
  b.replaces_pick({**imp, "repo": "evil/shared-list"}, entry),
  b.replaces_pick({**imp, "forge": None}, entry),
  b.replaces_pick(imp, None),
  b.replaces_pick({"xdc_url": "https://apps.example/x.xdc", "imported": "xdcget"}, {**entry, "source_code_url": "https://git.example/dev/x"}),
  b.replaces_pick({"xdc_url": "https://evil.example/x.xdc", "imported": "xdcget"}, entry),
]))`;
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const out = JSON.parse(execFileSync("python3", ["-c", script], { cwd: root, encoding: "utf8" }));
  assert.deepEqual(out, [true, false, false, false, false, true, false]);
});
