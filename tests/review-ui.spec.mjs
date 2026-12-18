// End-to-end test of the reviewer UI in the Rust service (server/), against the local forge and a
// review bundle made by the real pipeline. Runs when XDCSTORE_BIN points at a built binary
// (CI's server job does that); skipped otherwise.
import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { BIN, startService } from "./service.mjs";

const PORT = 8187;
const BASE = `http://127.0.0.1:${PORT}`;
const REVIEWER = { username: "rita", display_name: "Rita Reviewer" };
let svc, dir;

test.describe("reviewer UI", () => {
  test.skip(!BIN, "set XDCSTORE_BIN to the xdcstore binary");
  test.describe.configure({ mode: "serial" });
  test.use({ ...{ viewport: { width: 1280, height: 900 }, isMobile: false, hasTouch: false }, baseURL: BASE });

  test.beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "xs-"));
    const sub = path.join(dir, "shared-list.json");
    fs.writeFileSync(sub, JSON.stringify({ xdc_url: "https://example.org/shared-list.xdc", source_code_url: "https://github.com/experintellia/potential-octo-parakeet",
      subtitle: "A shared shopping list", description: "Add items together.", category: "organisation", behaviour: ["collaborative", "realtime"] }));
    const bundle = path.join(dir, "forge", "7");
    execFileSync("node", ["scripts/review/run.mjs", "--out", bundle, "--xdc", "tests/fixtures/shared-list.xdc", sub], { stdio: "inherit", env: { ...process.env, AI_API_KEY: "" } });
    const ix = JSON.parse(fs.readFileSync(path.join(bundle, "index.json"), "utf8"));
    fs.writeFileSync(path.join(bundle, "index.json"), JSON.stringify({ ...ix, title: "Add Shared List", author: "alice-dev", head_sha: "abc123def4567890" }));
    // the same submission again, as a pull request from a fork
    fs.cpSync(bundle, path.join(dir, "forge", "8"), { recursive: true });
    fs.writeFileSync(path.join(dir, "forge", "8", "index.json"), JSON.stringify({ ...ix, title: "Add Shared List", author: "bob-dev", head_sha: "f0f0f0f0f0f0f0f0", head_ref: "main", same_repo: false }));
    // the same submission once more, in a pull request that also changes the site's code
    fs.cpSync(bundle, path.join(dir, "forge", "10"), { recursive: true });
    fs.writeFileSync(path.join(dir, "forge", "10", "index.json"), JSON.stringify({ ...ix, title: "Add Shared List and more", author: "eve-dev", head_sha: "1010101010101010", outside_catalog: ["site/app.js"] }));
    // an update of an approved app: v1 is approved and pinned, the pull request brings v2
    const prev = path.join(dir, "approved");
    fs.mkdirSync(prev);
    fs.writeFileSync(path.join(prev, "shared-list.json"), JSON.stringify({ upload: true, sha256: sha256("tests/fixtures/shared-list.xdc"),
      subtitle: "A shared shopping list", description: "Add items together.", category: "organisation", behaviour: ["collaborative", "realtime"] }));
    fs.copyFileSync("tests/fixtures/shared-list.xdc", path.join(prev, "shared-list.xdc"));
    const upd = path.join(dir, "forge", "9");
    const updSub = path.join(dir, "update", "shared-list.json");
    fs.mkdirSync(path.dirname(updSub));
    fs.writeFileSync(updSub, JSON.stringify({ upload: true, subtitle: "A shared shopping list", description: "Add items together.", category: "organisation", behaviour: ["collaborative", "realtime"] }));
    execFileSync("node", ["scripts/review/run.mjs", "--out", upd, "--xdc", "tests/fixtures/shared-list-v2.xdc", "--previous", path.join(prev, "shared-list.json"), updSub], { stdio: "inherit", env: { ...process.env, AI_API_KEY: "" } });
    const uix = JSON.parse(fs.readFileSync(path.join(upd, "index.json"), "utf8"));
    fs.writeFileSync(path.join(upd, "index.json"), JSON.stringify({ ...uix, title: "Update Shared List", author: "alice-dev", head_sha: "9999aaaa9999aaaa" }));
    svc = await startService({ port: PORT, dir, mockPorts: { mastodon: 8194, misskey: 8195, loginbot: 8196 }, env: {
      XDCSTORE_REVIEWERS: "fedi:@rita@127.0.0.1:8194", XDCSTORE_SUBMIT: "1", XDCSTORE_STORE_ORIGINS: "https://apps.example.org" } });
  });
  test.afterAll(() => svc?.stop());

  test("API needs a reviewer session", async ({ request }) => {
    expect((await request.get("/api/submissions")).status()).toBe(401);
  });

  test("sign in, test with two members, approve and merge", async ({ page }) => {
    await page.goto("/review");
    // not signed in: the page sends you to sign in, and back here afterwards
    await expect(page).toHaveURL(/\/login\?next=%2Freview/);
    await svc.mocks.asMastodon(REVIEWER);
    await page.fill('input[name="instance"]', svc.mocks.mastodon);
    await page.click("text=Continue");
    await expect(page).toHaveURL(`${BASE}/review`);
    await expect(page.locator("#me")).toContainText("Rita Reviewer");
    await page.click(".list a.card");
    await expect(page.locator("section.card .badge.ok")).toHaveText("checks passed");

    await page.click('button[data-key="test"]');
    const alice = page.frameLocator('iframe[title="Member 1"]'), bob = page.frameLocator('iframe[title="Member 2"]');
    await alice.locator("#item").fill("Milk");
    await alice.locator("#f button").click();
    await expect(bob.locator("li")).toHaveText("Milk (Alice)");
    await bob.locator("#ping").click();
    await expect(alice.locator("#live")).toHaveText("live: ping from Bob");
    // the app runs in an opaque origin: no cookies, no review API, but its own files and storage work
    const probe = await alice.locator("body").evaluate(async () => ({
      api: await fetch("/api/submissions").then((r) => r.status, () => "blocked"),
      own: await fetch("manifest.toml").then((r) => r.status, () => "blocked"),
      storage: (localStorage.setItem("k", "v"), localStorage.getItem("k")),
    }));
    expect(probe).toEqual({ api: "blocked", own: 200, storage: "v" });

    await page.click('button[data-key="code"]');
    await expect(page.locator(".editor")).toContainText("setUpdateListener");

    await page.click('button[data-key="shots"]');
    await expect(page.locator(".shot.on")).toHaveCount(1);
    await page.click("text=Approve and merge");
    await page.click("#dlg-ok");
    await expect(page.locator(".toast")).toHaveText("Approved and merged.");
    const actions = fs.readFileSync(path.join(dir, "forge", "actions.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    // pinned catalog file and screenshots are committed to the pull request's branch, then merged
    expect(actions.map((a) => a.action)).toEqual(["commit", "merge", "comment"]);
    expect(actions[0]).toMatchObject({ branch: "submission/pr-7", parent: "abc123def4567890",
      files: ["catalog/shared-list.json", "site/screenshots/shared-list/1.jpg"] });
    expect(actions[1]).toMatchObject({ pr: 7, sha: actions[0].sha });
    const pinned = JSON.parse(fs.readFileSync(path.join(dir, "forge", "main", "catalog", "shared-list.json"), "utf8"));
    expect(pinned.sha256).toBe(sha256("tests/fixtures/shared-list.xdc"));
    expect(Object.keys(pinned).slice(0, 3)).toEqual(["xdc_url", "source_code_url", "sha256"]);
  });

  test("a fork's pull request is merged through a review branch", async ({ request }) => {
    await signIn(request);
    const before = actions().length;
    const res = await request.post("/api/submissions/8/approve", { headers: { "x-xdcstore": "1" },
      data: { head_sha: "f0f0f0f0f0f0f0f0", screenshots: {} } });
    expect(res.status()).toBe(200);
    const done = actions().slice(before);
    expect(done.map((a) => a.action)).toEqual(["branch", "commit", "merge", "delete-branch", "comment"]);
    expect(done[0]).toMatchObject({ branch: "review/pr-8", sha: "f0f0f0f0f0f0f0f0" });
    expect(done[2]).toMatchObject({ branch: "review/pr-8", pr: 8 });
    expect((await (await request.get("/api/submissions/8")).json()).pr.state).toBe("merged");
  });

  test("a pull request that changes files outside catalog/ can't be approved", async ({ request }) => {
    await signIn(request);
    const before = actions().length;
    const res = await request.post("/api/submissions/10/approve", { headers: { "x-xdcstore": "1" },
      data: { head_sha: "1010101010101010", screenshots: {} } });
    expect(res.status()).toBe(409);
    expect((await res.json()).error).toContain("site/app.js");
    expect(actions().length).toBe(before);
  });

  test("an update shows what changed and keeps the store's screenshots", async ({ page, request }) => {
    await signIn(page.request);
    await page.goto("/review");
    await page.click('.list a.card:has-text("Update Shared List")');
    await expect(page.locator(".badge.update")).toBeVisible();
    await expect(page.locator('button[data-key="changes"]')).toHaveAttribute("aria-selected", "true");
    await expect(page.locator(".change.changed")).toContainText("index.html");
    await expect(page.locator(".change.added")).toContainText("style.css");
    await expect(page.locator(".change:not(.same)")).toHaveCount(2);
    await expect(page.locator(".change.same")).toHaveCount(2);
    await signIn(request);
    const before = actions().length;
    expect((await request.post("/api/submissions/9/approve", { headers: { "x-xdcstore": "1" }, data: { head_sha: "9999aaaa9999aaaa", screenshots: {} } })).status()).toBe(200);
    const commit = actions().slice(before).find((a) => a.action === "commit");
    expect(commit.files).toEqual(["catalog/shared-list.json"]);
  });

  test("upload an .xdc and the service opens the pull request", async ({ request }) => {
    const meta = { name: "Fresh List", author: "Ada", subtitle: "Another list", description: "Lists.", category: "organisation" };
    const form = (over = {}) => ({ app_id: "fresh-list", meta: JSON.stringify(meta), accept_public: "1",
      xdc: { name: "fresh.xdc", mimeType: "application/octet-stream", buffer: fs.readFileSync("tests/fixtures/shared-list.xdc") }, ...over });
    const bad = await request.post("/api/submit", { multipart: form({ accept_public: "0", app_id: "-x" }) });
    expect(bad.status()).toBe(422);
    expect((await bad.json()).problems).toHaveLength(2);
    const res = await request.post("/api/submit", { multipart: form(), headers: { origin: "https://apps.example.org" } });
    expect(res.status()).toBe(201);
    expect(res.headers()["access-control-allow-origin"]).toBe("https://apps.example.org");
    const { number } = await res.json();
    const files = path.join(dir, "forge", String(number), "pr-files", "catalog");
    const sub = JSON.parse(fs.readFileSync(path.join(files, "fresh-list.json"), "utf8"));
    expect(sub).toMatchObject({ upload: true, sha256: sha256("tests/fixtures/shared-list.xdc"), name: "Fresh List" });
    expect(fs.readFileSync(path.join(files, "fresh-list.xdc")).equals(fs.readFileSync("tests/fixtures/shared-list.xdc"))).toBe(true);
  });

  test("only reviewers, and only with the cookie, reach the review API", async ({ request, playwright }) => {
    // a plain user
    await svc.mocks.asMastodon({ username: "pat", display_name: "Pat" });
    await request.get(`/auth/fediverse?instance=${svc.mocks.mastodon}&next=/account`);
    expect((await request.get("/api/submissions")).status()).toBe(403);
    // the reviewer's store token (what the static store holds) can't review either
    await svc.mocks.asMastodon(REVIEWER);
    const token = (await storeLogin(request, `/auth/fediverse?instance=${svc.mocks.mastodon}&return_to=https://apps.example.org/`)).match(/^https:\/\/apps\.example\.org\/#xs_token=(\w+)$/)?.[1];
    expect(token).toBeTruthy();
    const anon = await playwright.request.newContext({ baseURL: BASE });
    expect((await anon.get("/api/me", { headers: { authorization: `Bearer ${token}` } })).status()).toBe(200);
    expect((await anon.get("/api/submissions", { headers: { authorization: `Bearer ${token}` } })).status()).toBe(401);
    await anon.dispose();
  });
});

// follow a login's redirects up to the last hop, which goes back to the store with the token in the fragment
async function storeLogin(request, url) {
  for (let i = 0; i < 5; i++) {
    const loc = (await request.get(url, { maxRedirects: 0 })).headers().location || "";
    if (!loc.startsWith("http://127.0.0.1")) return loc;
    url = loc;
  }
  return "";
}
function actions() {
  return fs.readFileSync(path.join(dir, "forge", "actions.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
}
function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}
async function signIn(request) {
  await svc.mocks.asMastodon(REVIEWER);
  const res = await request.get(`/auth/fediverse?instance=${svc.mocks.mastodon}&next=/review`);
  expect(res.ok()).toBe(true);
}
