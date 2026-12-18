// End-to-end test of the reviewer UI in the Rust service (server/), against the local forge and a
// review bundle made by the real pipeline. Runs when XDCSTORE_BIN points at a built binary
// (CI's server job does that); skipped otherwise.
import { test, expect } from "@playwright/test";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const BIN = process.env.XDCSTORE_BIN;
const PORT = 8187;
const BASE = `http://127.0.0.1:${PORT}`;
let server, dir;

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
    fs.cpSync(bundle, path.join(dir, "forge", "11"), { recursive: true });
    fs.writeFileSync(path.join(dir, "forge", "11", "index.json"), JSON.stringify({ ...ix, title: "Add Shared List and more", author: "eve-dev", head_sha: "1010101010101010", outside_catalog: ["site/app.js"] }));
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
    // an app from the xdcget import: one-line store page, the AI drafted a better one
    const imp = path.join(dir, "forge", "10");
    const impSub = path.join(dir, "import", "shared-list.json");
    fs.mkdirSync(path.dirname(impSub));
    fs.writeFileSync(impSub, JSON.stringify({ xdc_url: "https://example.org/shared-list.xdc", source_code_url: "https://codeberg.org/dev/shared-list",
      name: "Shared List", author: "dev", subtitle: "Shared list", description: "Shared list", category: "tool", imported: "xdcget" }));
    execFileSync("node", ["scripts/review/run.mjs", "--out", imp, "--xdc", "tests/fixtures/shared-list.xdc", impSub], { stdio: "inherit", env: { ...process.env, AI_API_KEY: "" } });
    const iix = JSON.parse(fs.readFileSync(path.join(imp, "index.json"), "utf8"));
    fs.writeFileSync(path.join(imp, "index.json"), JSON.stringify({ ...iix, title: "Import Shared List from the webxdc collection", author: "github-actions", head_sha: "1010abab1010abab" }));
    fs.writeFileSync(path.join(imp, "shared-list", "ai-report.json"), JSON.stringify({ risk: "low", summary: "A small shared list.", findings: [], matches_description: true,
      suggested: { category: "organisation", behaviour: ["collaborative", "realtime"], tags: [], subtitle: "A shopping list the whole chat fills in",
        description: "Everyone in the chat adds items to one list.\n\nNew items show up for the others right away while the list is open." },
      provider: "test", model: "test" }));
    server = spawn(BIN, [], { stdio: "inherit", env: { ...process.env, XDCSTORE_FORGE: "local", XDCSTORE_LOCAL_DIR: path.join(dir, "forge"),
      XDCSTORE_DATA: path.join(dir, "data"), XDCSTORE_REVIEWER_TOKEN: "t0ken", XDCSTORE_LISTEN: `127.0.0.1:${PORT}`, XDCSTORE_SUBMIT: "1", XDCSTORE_SUBMIT_ORIGINS: "https://apps.example.org" } });
    for (let i = 0; i < 50; i++) {
      if (await fetch(`${BASE}/healthz`).then((r) => r.ok, () => false)) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("server did not start");
  });
  test.afterAll(() => server?.kill());

  test("API needs a reviewer session", async ({ request }) => {
    expect((await request.get("/api/submissions")).status()).toBe(401);
  });

  test("sign in, test with two members, approve and merge", async ({ page }) => {
    await page.goto("/review");
    await page.fill('input[name="token"]', "t0ken");
    await page.click("button.primary");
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
    const res = await request.post("/api/submissions/11/approve", { headers: { "x-xdcstore": "1" },
      data: { head_sha: "1010101010101010", screenshots: {} } });
    expect(res.status()).toBe(409);
    expect((await res.json()).error).toContain("site/app.js");
    expect(actions().length).toBe(before);
  });

  test("an update shows what changed and keeps the store's screenshots", async ({ page, request }) => {
    await page.goto("/review");
    await page.fill('input[name="token"]', "t0ken");
    await page.click("button.primary");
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

  test("the approve API takes only store page fields", async ({ request }) => {
    await signIn(request);
    const approve = (listing) => request.post("/api/submissions/10/approve", { headers: { "x-xdcstore": "1" },
      data: { head_sha: "1010abab1010abab", screenshots: {}, listing } });
    expect((await approve({ "shared-list": { xdc_url: "https://evil.example/x.xdc" } })).status()).toBe(422);
    expect((await approve({ "shared-list": { behaviour: ["solo", "realtime"] } })).status()).toBe(422);
    expect((await approve({ "other-app": { subtitle: "Hi" } })).status()).toBe(400);
  });

  test("an imported app opens on its store page, and the reviewer's edits land with the approval", async ({ page }) => {
    await page.goto("/review");
    await page.fill('input[name="token"]', "t0ken");
    await page.click("button.primary");
    await page.click('.list a.card:has-text("Import Shared List")');
    await expect(page.locator(".badge.import")).toBeVisible();
    await expect(page.locator('button[data-key="store"]')).toHaveAttribute("aria-selected", "true");
    await expect(page.locator(".todo li.done")).toHaveCount(1); // the default screenshot
    await expect(page.locator(".todo li")).toHaveCount(6);

    // take the AI's subtitle, description and behaviours, choose the category by hand
    for (const k of ["subtitle", "description", "behaviours"])
      await page.locator(`.suggest:has-text("AI ${k}") button`).click();
    await page.selectOption("#f-shared-list-category", "organisation");
    await expect(page.locator(".preview .app-name")).toHaveText("Shared List");
    await expect(page.locator(".preview")).toContainText("A shopping list the whole chat fills in");
    await expect(page.locator(".preview .bchip")).toHaveText(["Shared with everyone", "Live"]);
    await expect(page.locator(".preview .pdesc p")).toHaveCount(2);

    // a subtitle that is too long blocks the approval
    await page.fill("#f-shared-list-subtitle", "x".repeat(61));
    await expect(page.locator(".errs")).toContainText('"subtitle" is 61 characters');
    await page.fill("#f-shared-list-subtitle", "A shopping list the whole chat fills in");

    // not tested yet: approving asks first
    await page.click("text=Approve and merge");
    await expect(page.locator("#dlg-title")).toHaveText("Approve with an unfinished store page?");
    await expect(page.locator("#dlg-text")).toContainText("tried in the Test tab");
    await page.click('#dlg button[value="cancel"]');
    await page.click('button[data-key="test"]');
    await page.click('button[data-key="store"]');
    await expect(page.locator(".todo li.done")).toHaveCount(6);

    const before = actions().length;
    await page.click("text=Approve and merge");
    await expect(page.locator("#dlg-title")).toHaveText("Approve and merge?");
    await page.click("#dlg-ok");
    await expect(page.locator(".toast")).toHaveText("Approved and merged.");
    const done = actions().slice(before);
    expect(done[0].message).toContain("edit the store page");
    const merged = JSON.parse(fs.readFileSync(path.join(dir, "forge", "main", "catalog", "shared-list.json"), "utf8"));
    expect(merged).toMatchObject({ subtitle: "A shopping list the whole chat fills in", category: "organisation",
      behaviour: ["collaborative", "realtime"], imported: "xdcget", source_code_url: "https://codeberg.org/dev/shared-list" });
    expect(merged.description).toContain("\n\nNew items show up");
    expect(done.find((a) => a.action === "comment").body).toContain("Store page edited in the review: shared-list (subtitle, description, category, behaviour)");
  });

  // last, because it locks this client out of signing in for 15 minutes
  test("failed sign-ins are rate limited", async ({ request }) => {
    const codes = [];
    for (let i = 0; i < 11; i++)
      codes.push((await request.post("/login", { form: { token: "wrong" }, maxRedirects: 0 })).status());
    expect(codes.slice(0, 10).every((c) => c === 303)).toBe(true);
    expect(codes[10]).toBe(429);
  });
});

function actions() {
  return fs.readFileSync(path.join(dir, "forge", "actions.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
}
function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}
async function signIn(request) {
  expect((await request.post("/login", { form: { token: "t0ken" }, maxRedirects: 0 })).status()).toBe(303);
}
