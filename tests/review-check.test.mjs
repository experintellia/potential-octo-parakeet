// Unit tests for the submission checks (node --test tests/review-check.test.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { readZip, safeName } from "../scripts/review/zip.mjs";
import { inspect, parseManifest, checkSubmission, diffFiles, provenance, curatedIds } from "../scripts/review/check.mjs";
import { validate } from "../site/submit/schema.js";
import { parseJson, aiConfig } from "../scripts/review/ai.mjs";
import { comment, plain } from "../scripts/review/ai-comment.mjs";
import { driverEnv } from "../scripts/review/shots.mjs";

const FIXTURE = new URL("fixtures/shared-list.xdc", import.meta.url).pathname;
const file = (name, text) => ({ name, size: Buffer.byteLength(text), data: Buffer.from(text) });

// a minimal stored (uncompressed) zip with arbitrary names, to test what a hostile archive can do
function zipOf(entries) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const [name, text] of entries) {
    const n = Buffer.from(name), d = Buffer.from(text);
    const crc = zlib.crc32(d);
    const l = Buffer.alloc(30); l.writeUInt32LE(0x04034b50, 0); l.writeUInt32LE(crc, 14); l.writeUInt32LE(d.length, 18); l.writeUInt32LE(d.length, 22); l.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt32LE(crc, 16); c.writeUInt32LE(d.length, 20); c.writeUInt32LE(d.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(offset, 42);
    locals.push(l, n, d); centrals.push(c, n);
    offset += 30 + n.length + d.length;
  }
  const cd = Buffer.concat(centrals);
  const e = Buffer.alloc(22); e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(entries.length, 8); e.writeUInt16LE(entries.length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, e]);
}

test("reads a real .xdc", () => {
  const files = readZip(fs.readFileSync(FIXTURE));
  assert.deepEqual(files.map((f) => f.name).sort(), ["icon.png", "index.html", "manifest.toml"]);
});

test("refuses paths that leave the folder", () => {
  assert.throws(() => readZip(zipOf([["../evil.js", "x"]])), /unsafe path/);
  assert.throws(() => readZip(zipOf([["/etc/x", "x"]])), /unsafe path/);
  assert.throws(() => readZip(zipOf([["a.js", "1"], ["a.js", "2"]])), /twice/);
  assert.equal(safeName("a/b/c.js"), true);
  assert.equal(safeName("a/./b"), false);
});

test("parses flat manifests", () => {
  assert.deepEqual(parseManifest('name = "My \\"App\\""\nsource_code_url = \'https://x\' # c\nmin_api = 3\n[x]\nname = "no"'),
    { name: 'My "App"', source_code_url: "https://x", min_api: 3 });
});

test("compares claimed behaviour with the code", () => {
  const html = file("index.html", "<script>webxdc.setUpdateListener(()=>{})</script>");
  const r = inspect([html, file("manifest.toml", 'name="x"'), file("icon.png", "x")], { behaviour: ["collaborative", "realtime"] });
  const codes = r.findings.map((f) => f.code);
  assert.ok(codes.includes("claim-share"));
  assert.ok(codes.includes("claim-live"));
  const solo = inspect([file("index.html", "webxdc.sendUpdate({payload:1})"), file("icon.png", "")], { behaviour: ["solo"] });
  assert.ok(solo.findings.some((f) => f.code === "claim-solo"));
});

test("flags network, eval and obfuscation, but not in dev shims", () => {
  const r = inspect([file("index.html", "<p>"), file("app.js", "fetch('https://x');\neval(s); var _0xab12=1"), file("webxdc.js", "fetch('/x')")], {});
  const flags = Object.fromEntries(r.findings.map((f) => [f.code, f]));
  assert.deepEqual(flags.network.where, ["app.js:1"]);
  assert.ok(flags.eval && flags.obfuscated);
});

test("a whole submission: valid, unpacked, reported", async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "rv-"));
  const sub = { xdc_url: "https://example.org/a.xdc", source_code_url: "https://github.com/experintellia/potential-octo-parakeet",
    subtitle: "Shared list", description: "Add items.", category: "organisation", behaviour: ["collaborative", "realtime"] };
  const r = await checkSubmission("shared-list", sub, out, { xdc: { data: fs.readFileSync(FIXTURE), url: "x" } });
  assert.equal(r.ok, true, JSON.stringify(r.findings));
  assert.deepEqual(r.detected, ["shared-state", "realtime"]);
  assert.ok(fs.existsSync(path.join(out, "shared-list", "files", "index.html")));
  const bad = await checkSubmission("x", { repo: "nope" }, out, {});
  assert.equal(bad.ok, false);
});

test("schema rules", () => {
  const ok = { repo: "a/b", subtitle: "s", description: "d", category: "game" };
  assert.deepEqual(validate(ok, "abc"), []);
  assert.match(validate({ ...ok, xdc_url: "https://x" }, "abc").join(), /exactly one/);
  assert.match(validate({ ...ok, tags: ["game"] }, "abc").join(), /not allowed/);
  assert.match(validate({ ...ok, extra: 1 }, "abc").join(), /Unknown field/);
});

test("AI config and replies", () => {
  assert.equal(aiConfig({}).enabled, false);
  assert.equal(aiConfig({ AI_API_KEY: "k" }).model, "claude-opus-5-5");
  assert.throws(() => aiConfig({ AI_PROVIDER: "openai", AI_API_KEY: "k" }), /AI_MODEL/);
  assert.equal(aiConfig({ AI_PROVIDER: "openai", AI_API_KEY: "k", AI_MODEL: "m", AI_BASE_URL: "https://h/v1" }).baseURL, "https://h/v1");
  assert.deepEqual(parseJson('Sure:\n```json\n{"a": "}", "b": {"c": 1}}\n```'), { a: "}", b: { c: 1 } });
});

test("a pinned sha256 that doesn't match is an error; uploads need the file", async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "rc-"));
  const sub = { upload: true, subtitle: "A list", description: "Lists.", category: "organisation" };
  const data = fs.readFileSync(FIXTURE);
  const ok = await checkSubmission("shared-list", sub, out, { xdc: { data, url: "upload" } });
  assert.equal(ok.sha256.length, 64);
  assert.ok(!ok.findings.some((f) => f.code === "sha256"));
  const pinned = await checkSubmission("shared-list", { ...sub, sha256: "0".repeat(64) }, out, { xdc: { data, url: "upload" } });
  assert.ok(pinned.findings.some((f) => f.level === "error" && f.code === "sha256"));
  assert.equal(pinned.ok, false);
  const missing = await checkSubmission("shared-list", sub, out, {});
  assert.equal(missing.ok, false);
});

test("schema: exactly one source; upload, sha256 and author", () => {
  const base = { subtitle: "A list", description: "Lists.", category: "organisation" };
  assert.deepEqual(validate({ ...base, upload: true, author: "Ada", sha256: "a".repeat(64) }, "my-list"), []);
  assert.ok(validate({ ...base, upload: true, repo: "a/b" }, "my-list").length);
  assert.ok(validate(base, "my-list").length);
  assert.ok(validate({ ...base, repo: "a/b", sha256: "XYZ" }, "my-list").length);
});

test("AI comment is plain text: no mentions, links, images or HTML", () => {
  const evil = "@admin see [here](https://evil.example) ![x](https://evil.example/p.png) <img src=x> | `code`";
  const md = comment([{ id: "shared-list", ai: { risk: "low", summary: evil, findings: [{ severity: "high", file: "a.js", what: evil }], provider: "p", model: "m" } }]);
  assert.ok(md.startsWith("<!-- xdcstore-ai-report -->"));
  const body = md.split("\n").slice(1).join("\n");
  assert.ok(!/@admin/.test(body));
  assert.ok(!/\]\(/.test(body));
  assert.ok(!/<img/.test(body));
  assert.ok(!/https:\/\//.test(body));
  assert.equal(plain("a\nb"), "a b");
});

test("the app's driver process gets no secrets", () => {
  const env = driverEnv({ PATH: "/bin", HOME: "/h", AI_API_KEY: "sk", GITHUB_TOKEN: "t", ACTIONS_RUNTIME_TOKEN: "r" });
  assert.deepEqual(env, { PATH: "/bin", HOME: "/h" });
});

test("updates: diff against the approved version; keeping the old pin is fine", async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "ru-"));
  const v1 = fs.readFileSync(FIXTURE), v2 = fs.readFileSync(new URL("fixtures/shared-list-v2.xdc", import.meta.url).pathname);
  const base = { upload: true, subtitle: "A list", description: "Lists.", category: "organisation" };
  const oldPin = crypto.createHash("sha256").update(v1).digest("hex");
  const r = await checkSubmission("shared-list", { ...base, sha256: oldPin }, out, { isUpdate: true, xdc: { data: v2, url: "upload" },
    previous: { sub: { ...base, sha256: oldPin }, xdc: { data: v1, url: "approved" } } });
  assert.equal(r.ok, true, JSON.stringify(r.findings));
  assert.deepEqual([r.update.changed, r.update.added, r.update.removed, r.update.unchanged], [1, 1, 0, 2]);
  const changes = JSON.parse(fs.readFileSync(path.join(out, "shared-list", "changes.json"), "utf8"));
  assert.equal(changes.changed[0].name, "index.html");
  assert.ok(fs.existsSync(path.join(out, "shared-list", "previous", "index.html")));
  // an approved file that changed behind its pin can't be compared with
  const moved = await checkSubmission("shared-list", base, out, { isUpdate: true, xdc: { data: v2, url: "upload" },
    previous: { sub: { ...base, sha256: "0".repeat(64) }, xdc: { data: v1, url: "approved" } } });
  assert.ok(moved.findings.some((f) => f.code === "update-base"));
  assert.equal(moved.update, undefined);
});

test("diffFiles", () => {
  const f = (name, text) => ({ name, size: text.length, data: Buffer.from(text) });
  const d = diffFiles([f("a", "1"), f("b", "2"), f("c", "3")], [f("a", "1"), f("b", "22"), f("d", "4")]);
  assert.deepEqual([d.unchanged, d.changed.map((x) => x.name), d.added.map((x) => x.name), d.removed.map((x) => x.name)], [1, ["b"], ["d"], ["c"]]);
});

test("release watcher: a newer release with an .xdc becomes an update", async () => {
  const { findUpdates, bumped } = await import("../scripts/review/watch-releases.mjs");
  const rel = (tag, names, draft = false) => ({ tag, draft, assets: names.map((name) => ({ name, size: 1, url: "u" })) });
  const releases = async (sub) => ({
    "a/new": [rel("v2", ["a.xdc"]), rel("v1", ["a.xdc"])],
    "a/same": [rel("v1", ["a.xdc"])],
    "a/draft": [rel("v2", ["a.xdc"], true), rel("v1", ["a.xdc"])],
    "a/noxdc": [rel("v2", ["a.zip"]), rel("v1", ["a.xdc"])],
  })[sub.repo];
  const apps = ["new", "same", "draft", "noxdc"].map((n) => ({ id: n, sub: { repo: `a/${n}`, version: "v1", sha256: "f".repeat(64) } }));
  const found = await findUpdates(apps, releases);
  assert.deepEqual(found.map((f) => [f.id, f.tag]), [["new", "v2"]]);
  assert.deepEqual(JSON.parse(bumped(found[0].sub, "v2")), { repo: "a/new", version: "v2", sha256: "f".repeat(64) });
});

test("Codeberg releases are read through the Forgejo API", async () => {
  const { releasesOf } = await import("../scripts/review/check.mjs");
  const seen = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    seen.push(String(url));
    return new Response(JSON.stringify([{ tag_name: "v3", draft: false, published_at: "2026-12-01T00:00:00Z",
      assets: [{ name: "app.xdc", size: 10, browser_download_url: "https://codeberg.org/ada/app/releases/download/v3/app.xdc" }] }]), { status: 200 });
  };
  try {
    const r = await releasesOf({ repo: "ada/app", forge: "codeberg.org" });
    assert.equal(seen[0], "https://codeberg.org/api/v1/repos/ada/app/releases?limit=20");
    assert.deepEqual([r[0].tag, r[0].assets[0].url], ["v3", "https://codeberg.org/ada/app/releases/download/v3/app.xdc"]);
  } finally { globalThis.fetch = real; }
});

test("schema: forge and author_url", () => {
  const base = { subtitle: "A list", description: "Lists.", category: "organisation" };
  assert.deepEqual(validate({ ...base, repo: "ada/app", forge: "codeberg.org", author: "Ada", author_url: "https://codeberg.org/ada" }, "my-app"), []);
  assert.ok(validate({ ...base, xdc_url: "https://x.org/a.xdc", source_code_url: "https://x.org", forge: "codeberg.org" }, "my-app").length);
  assert.ok(validate({ ...base, repo: "ada/app", forge: "not a host" }, "my-app").length);
  assert.ok(validate({ ...base, repo: "ada/app", author_url: "http://x" }, "my-app").length);
});

test("provenance: the xdcget marker and curated ids only from the import's own branch", async () => {
  const sub = { repo: "dev/shared-list", forge: "codeberg.org", subtitle: "Shared list", description: "A list.", category: "tool", imported: "xdcget" };
  const curated = curatedIds({ apps: [{ xdcget: "Shared-List" }, { repo: "me/other" }] });
  assert.deepEqual([...curated], ["shared-list"]);
  const codes = (f) => f.map((x) => `${x.level}:${x.code}`);
  const own = { head_ref: "import/xdcget/shared-list", same_repo: true };
  assert.deepEqual(provenance("shared-list", sub, { pr: own, curated }), []);
  // a fork's branch of the same name, another branch, another id
  assert.deepEqual(codes(provenance("shared-list", sub, { pr: { ...own, same_repo: false }, curated })), ["error:imported", "error:curated-id"]);
  assert.deepEqual(codes(provenance("shared-list", sub, { pr: { head_ref: "submit/shared-list", same_repo: true }, curated })), ["error:imported", "error:curated-id"]);
  assert.deepEqual(codes(provenance("other-app", sub, { pr: own, curated })), ["error:imported"]);
  // a plain submission that collides with a curated id
  const { imported, ...plainSub } = sub;
  assert.deepEqual(codes(provenance("shared-list", plainSub, { pr: { head_ref: "submit/x", same_repo: false }, curated })), ["error:curated-id"]);
  assert.deepEqual(provenance("my-app", plainSub, { pr: { head_ref: "submit/x", same_repo: false }, curated }), []);
  // an update of an app that was imported before keeps the marker
  assert.deepEqual(provenance("shared-list", sub, { pr: { head_ref: "update/shared-list", same_repo: true }, curated, previous: { sub } }), []);
  // local files can't be verified
  assert.deepEqual(codes(provenance("other-app", sub, {})), ["warn:imported"]);
  // and the check reports it, so the review can't approve it
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "prov-"));
  const r = await checkSubmission("shared-list", sub, out, { xdc: { data: fs.readFileSync(FIXTURE), url: "x" }, pr: { head_ref: "x", same_repo: false }, curated });
  assert.equal(r.ok, false);
  assert.ok(r.findings.some((f) => f.code === "imported"));
});

test("the ai job only reuses AI bundles that submission.yml made", async () => {
  const { lastAiBundle, trustedRun } = await import("../scripts/review/prev-bundle.mjs");
  const repo = "store/catalog";
  const run = (path, event, head_branch = "x") => ({ path, event, head_branch, repository: { full_name: repo }, head_repository: { full_name: repo } });
  const runs = {
    1: run(".github/workflows/submission.yml", "pull_request_target"),
    2: run(".github/workflows/test.yml", "pull_request"), // what a fork can make upload anything
    3: run(".github/workflows/submission.yml", "workflow_dispatch", "main"),
  };
  assert.ok(trustedRun(runs[1], repo, "main") && trustedRun(runs[3], repo, "main"));
  assert.ok(!trustedRun(runs[2], repo, "main"));
  assert.ok(!trustedRun(run(".github/workflows/submission.yml", "workflow_dispatch", "other"), repo, "main"));
  assert.ok(!trustedRun(runs[1], "someone/else", "main"));
  const art = (id, name, created_at, runId, expired = false) => ({ id, name, created_at, expired, workflow_run: { id: runId } });
  // the newest matching artifact is on the second page and forged; the trusted one is older
  const page1 = [...Array(99)].map((_, i) => art(100 + i, `review-pr-${i + 100}-aaaa-ai`, "2026-12-01T00:00:00Z", 1));
  page1.push(art(7, "review-pr-12-bbbb-ai", "2026-12-02T00:00:00Z", 1));
  const page2 = [art(8, "review-pr-12-cccc-ai", "2026-12-03T00:00:00Z", 2), art(9, "review-pr-12-dddd-ai", "2026-12-04T00:00:00Z", 1, true),
    art(10, "review-pr-12-eeee", "2026-12-05T00:00:00Z", 1)];
  const gh = async (p) => {
    const page = p.match(/^actions\/artifacts\?per_page=100&page=(\d+)$/);
    if (page) return { artifacts: { 1: page1, 2: page2 }[page[1]] || [] };
    const r = p.match(/^actions\/runs\/(\d+)$/);
    if (r) return runs[r[1]];
    throw new Error(p);
  };
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.equal((await lastAiBundle({ gh, repo, pr: 12, defaultBranch: "main" }))?.id, 7);
    assert.equal(await lastAiBundle({ gh, repo, pr: 13, defaultBranch: "main" }), null);
  } finally { console.warn = warn; }
});

test("the app under test reaches nothing but its own files", async () => {
  const { createRequire } = await import("node:module");
  const http = await import("node:http");
  const dgram = await import("node:dgram");
  const { openApp, launchOptions } = await import("../scripts/review/harness.mjs");
  const { chromium } = createRequire(import.meta.url)("playwright");
  const seen = [];
  // another service on this machine, over HTTP, WebSocket and UDP (STUN)
  const other = http.createServer((q, s) => { seen.push(`http ${q.url}`); s.end("x"); });
  other.on("upgrade", (_q, sock) => { seen.push("ws"); sock.destroy(); });
  await new Promise((r) => other.listen(0, "127.0.0.1", r));
  const udp = dgram.createSocket("udp4").on("message", () => seen.push("udp"));
  await new Promise((r) => udp.bind(0, "127.0.0.1", r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "net-"));
  fs.writeFileSync(path.join(dir, "index.html"), "<p>app</p>");
  const browser = await chromium.launch(launchOptions());
  try {
    const { ctx, page, srv } = await openApp(browser, dir);
    const res = await page.evaluate(async ({ port, udpPort }) => {
      const tryFetch = (u) => fetch(u).then((r) => r.status, () => "blocked");
      const ws = await new Promise((r) => { const w = new WebSocket(`ws://127.0.0.1:${port}/`); w.onopen = () => r("open"); w.onerror = () => r("blocked"); });
      const pc = new RTCPeerConnection({ iceServers: [{ urls: `stun:127.0.0.1:${udpPort}` }] });
      pc.createDataChannel("x");
      await pc.setLocalDescription(await pc.createOffer());
      await new Promise((r) => setTimeout(r, 1500));
      pc.close();
      const worker = await new Promise((r) => {
        const w = new Worker(URL.createObjectURL(new Blob([`fetch("http://localhost:${port}/worker").then(() => postMessage("ok"), () => postMessage("blocked"))`])));
        w.onmessage = (e) => r(e.data);
      });
      return { own: await tryFetch("/index.html"), local: await tryFetch(`http://127.0.0.1:${port}/fetch`), localhost: await tryFetch(`http://localhost:${port}/x`),
        remote: await tryFetch("https://social.example/"), ws, worker };
    }, { port: other.address().port, udpPort: udp.address().port });
    await ctx.close(); srv.close();
    assert.deepEqual(res, { own: 200, local: "blocked", localhost: "blocked", remote: "blocked", ws: "blocked", worker: "blocked" });
    assert.deepEqual(seen, []);
  } finally {
    await browser.close(); other.close(); udp.close();
  }
});

test("downloads stop at the size cap without a content-length", async () => {
  const { readCapped } = await import("../scripts/review/check.mjs");
  const body = () => new ReadableStream({ start(c) { for (let i = 0; i < 4; i++) c.enqueue(new Uint8Array(10)); c.close(); } });
  assert.equal((await readCapped(new Response(body()), 40)).length, 40);
  await assert.rejects(readCapped(new Response(body()), 39), /more than 39 bytes/);
});
