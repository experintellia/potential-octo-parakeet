// Written reviews and moderation, end to end: write in the store, moderate on the service's page,
// published through the static export, reported by a reader, taken down. Needs XDCSTORE_BIN.
import { test, expect } from "@playwright/test";
import { BIN, startService, startStore } from "./service.mjs";

const PORT = 8221, STORE = 4183, MASTODON = 8222;
const MOD = { username: "mo", display_name: "Mo Derator" };
// the moderation page is a desktop tool; the store pages use the default phone
const DESK = { viewport: { width: 1280, height: 900 }, isMobile: false, hasTouch: false };
let svc, store;

async function storeSignIn(page, who) {
  await svc.mocks.asMastodon(who);
  await page.fill("#si-instance", svc.mocks.mastodon);
  await page.click("#si-fedi button");
  await page.waitForFunction(() => typeof me !== "undefined" && me);
}
async function modSignIn(page, who = MOD) {
  await svc.mocks.asMastodon(who);
  await page.goto(`${svc.base}/login?next=/moderate`);
  await page.fill('input[name="instance"]', svc.mocks.mastodon);
  await page.click("text=Continue");
  await expect(page).toHaveURL(new RegExp(`${svc.base}/moderate`));
}
async function waitFor(fn) {
  for (let i = 0; i < 40; i++) { if (await fn()) return; await new Promise((r) => setTimeout(r, 150)); }
  throw new Error("timed out");
}
const published = async (app) => {
  const r = await fetch(`${svc.base}/public/reviews/${app}.json`);
  return r.ok ? (await r.json()).reviews : [];
};

test.describe("reviews and moderation", () => {
  test.skip(!BIN, "set XDCSTORE_BIN to the xdcstore binary");
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async () => {
    svc = await startService({ port: PORT, mockPorts: { mastodon: MASTODON, misskey: 8223, loginbot: 8224 }, env: {
      XDCSTORE_STORE_ORIGINS: `http://127.0.0.1:${STORE}`, XDCSTORE_EXPORT_SECS: "1", XDCSTORE_REVIEWERS: `fedi:@mo@127.0.0.1:${MASTODON}`,
      XDCSTORE_MODERATORS: `fedi:@cat@127.0.0.1:${MASTODON}` } });
    store = await startStore({ port: STORE, service: svc.base });
  });
  test.afterAll(async () => { store?.stop(); await svc?.stop(); });

  test("write a review: it waits for a moderator", async ({ page }) => {
    await page.goto(`${store.base}/#app/md-docs`);
    await page.click("#ratings .r-write");
    await expect(page.locator("#signin-why")).toContainText("Sign in to review MD-Docs");
    await storeSignIn(page, { username: "ann", display_name: "Ann Example", statuses_count: 812, created_at: "2019-04-02T00:00:00.000Z" });
    // after signing in the write sheet opens by itself
    await expect(page.locator("#write")).toBeVisible();
    await page.click('#w-stars button[aria-label="5 stars"]');
    await page.fill("#w-body", "We plan the weekly shopping with it.\nSyncing between two phones just works.");
    await page.click("#w-send");
    await expect(page.locator("#detail")).toBeVisible();
    await expect(page.locator("#ratings .my-review .st")).toHaveText("Waiting for a moderator");
    await expect(page.locator("#ratings .r-stars button.on")).toHaveCount(5);
    expect(await published("md-docs")).toEqual([]);
    await page.click("#detail-back");
    await page.click(".tabbar [data-tab=profile]");
    await expect(page.locator("#p-reviews-sum")).toHaveText("1 review · 1 waiting");
    await page.click("#p-reviews-row");
    await expect(page).toHaveURL(/#my-reviews$/);
    await expect(page.locator("#p-reviews-list .st")).toHaveText("Waiting for a moderator");
    await page.click("#p-reviews-list button");
    await expect(page.locator("#detail")).toBeVisible();
    await page.click("#detail-back");
    await expect(page.locator("#myreviews")).toBeVisible();
  });

  test("a moderator publishes it and the store shows it", async ({ browser }) => {
    const page = await (await browser.newContext(DESK)).newPage();
    const context = await browser.newContext();
    await modSignIn(page);
    await expect(page.locator('.tabs [data-key="waiting"]')).toHaveText("Waiting (1)");
    const card = page.locator(".mcard").first();
    await expect(card.locator(".body")).toContainText("Syncing between two phones");
    await expect(card.locator(".author")).toContainText("@ann@127.0.0.1:8222");
    await expect(card.locator(".author")).toContainText("812 posts");
    await expect(card.locator(".author")).toContainText("first review");
    await card.getByRole("button", { name: "Publish", exact: true }).click();
    await expect(card).toContainText("Published.");
    await expect(page.locator('.tabs [data-key="waiting"]')).toHaveText("Waiting (0)");
    // Undo puts it back in the queue, unpublished, ready to decide again
    await card.getByRole("button", { name: "Undo" }).click();
    await expect(page.locator(".toast")).toHaveText("Back in Waiting.");
    await expect(page.locator('.tabs [data-key="waiting"]')).toHaveText("Waiting (1)");
    await page.reload();
    await expect(page.locator(".mcard")).toHaveCount(1);
    await expect(page.locator(".mcard .badge")).toHaveText("waiting");
    await page.locator(".mcard").getByRole("button", { name: "Publish", exact: true }).click();
    await expect(page.locator(".mcard")).toContainText("Published.");
    await waitFor(async () => (await published("md-docs")).length === 1);
    // the handle stays private until Ann turns it on
    expect((await published("md-docs"))[0]).toMatchObject({ name: "Ann Example", handle: "", stars: 5, helpful: 0 });
    const shop = await context.newPage();
    await shop.goto(`${store.base}/#app/md-docs`);
    await expect(shop.locator(".rv-list .rv")).toHaveCount(1);
    await expect(shop.locator(".rv-list .rv .rv-who")).toHaveText("Ann Example");
  });

  test("Ann shows her handle; a reader marks the review helpful", async ({ page }) => {
    await page.goto(`${store.base}/`);
    await page.evaluate(() => openSignIn());
    await storeSignIn(page, { username: "ann", display_name: "Ann Example" });
    await page.click(".tabbar [data-tab=profile]");
    await expect(page.locator("#p-show-handle input")).not.toBeChecked();
    await page.locator("#p-show-handle").click();
    await expect(page.locator("#p-show-handle input")).toBeChecked();
    await waitFor(async () => (await published("md-docs"))[0]?.handle === "@ann@127.0.0.1:8222");
    // her own review has no Helpful button
    await page.goto(`${store.base}/#app/md-docs`);
    await expect(page.locator(".rv-list .rv")).toHaveCount(1);
    await expect(page.locator(".rv-helpful")).toHaveCount(0);
    await expect(page.locator(".rv-report")).toHaveCount(0); // nor Report

    await page.evaluate(() => signOut());
    await page.evaluate(() => openSignIn());
    await storeSignIn(page, { username: "zoe", display_name: "Zoe" });
    await page.goto(`${store.base}/#app/md-docs`);
    await page.click(".rv-helpful");
    await expect(page.locator(".rv-helpful")).toHaveText("👍Helpful · 1");
    await expect(page.locator(".rv-helpful")).toHaveAttribute("aria-pressed", "true");
    await waitFor(async () => (await published("md-docs"))[0]?.helpful === 1);
    await page.reload();
    await expect(page.locator(".rv-helpful")).toHaveText("👍Helpful · 1"); // counted once, not twice
  });

  test("a reader reports it, a moderator takes it down, the author sees why", async ({ page, browser }) => {
    test.setTimeout(45_000); // three people in three browsers
    await page.goto(`${store.base}/`);
    await page.evaluate(() => openSignIn());
    await page.click("#si-dc");
    await page.waitForFunction(() => typeof me !== "undefined" && me);
    await page.goto(`${store.base}/#app/md-docs`);
    await page.click(".rv-report");
    await page.click(".rv-reasons >> text=Spam or advertising");
    await expect(page.locator(".rv-reported")).toHaveText("Thanks, a moderator will look at it.");

    const mod = await (await browser.newContext(DESK)).newPage();
    await modSignIn(mod);
    await mod.click('.tabs [data-key="reported"]');
    const card = mod.locator(".mcard").first();
    await expect(card.locator(".reports")).toHaveText("Reported: 1× Spam or advertising");
    await card.getByRole("button", { name: "Take down…" }).click();
    await expect(card.locator("fieldset.reject legend")).toHaveText("Why take it down?");
    await card.getByRole("button", { name: "Take down", exact: true }).click();
    await expect(mod.locator(".toast")).toHaveText("Pick a reason first.");
    await card.getByLabel("Not about the app").check();
    await card.getByLabel("Note to the author").fill("Please write about the app itself.");
    await card.getByRole("button", { name: "Take down", exact: true }).click();
    await expect(card).toContainText("Not published.");
    await waitFor(async () => (await published("md-docs")).length === 0);

    const ann = await (await browser.newContext()).newPage();
    await ann.goto(`${store.base}/`);
    await ann.evaluate(() => openSignIn());
    await svc.mocks.asMastodon({ username: "ann", display_name: "Ann Example" });
    await ann.fill("#si-instance", svc.mocks.mastodon);
    await ann.click("#si-fedi button");
    await ann.waitForFunction(() => typeof me !== "undefined" && me);
    await ann.goto(`${store.base}/#app/md-docs`);
    await expect(ann.locator("#ratings .my-review .st")).toHaveText("Not published");
    await expect(ann.locator("#ratings .mr-why")).toContainText("it wasn't about the app");
    await expect(ann.locator("#ratings .mr-why")).toContainText("Please write about the app itself.");
  });

  test("reviewers give roles, not to themselves; others can't moderate", async ({ browser }) => {
    const page = await (await browser.newContext(DESK)).newPage();
    await modSignIn(page);
    await page.click('.tabs [data-key="people"]');
    await page.fill('input[type="search"]', "Simon");
    const sel = page.locator('select[aria-label="Role of Simon"]');
    await sel.selectOption("moderator");
    await expect(page.locator(".toast")).toHaveText("Simon is now moderator.");
    await page.fill('input[type="search"]', "");
    await expect(page.locator('select[aria-label="Role of Mo Derator"]')).toBeDisabled();

    // a role from the configuration comes back at the next sign-in, and the page says so
    const cat = await (await browser.newContext(DESK)).newPage();
    await modSignIn(cat, { username: "cat", display_name: "Cat" });
    await page.fill('input[type="search"]', "Cat");
    await page.locator('select[aria-label="Role of Cat"]').selectOption("user");
    await expect(page.locator(".toast").last()).toHaveText("Cat is now user until their next sign-in: the server's configuration makes them moderator again.");

    // decisions carry what the moderator saw; just the counts with limit=0
    const res = await page.evaluate(async () => {
      const q = await (await fetch("/api/moderation/queue?status=decided&limit=0")).json();
      const id = (await (await fetch("/api/moderation/queue?status=decided")).json()).reviews[0].id;
      const r = await fetch(`/api/moderation/reviews/${id}`, { method: "POST",
        headers: { "content-type": "application/json", "x-xdcstore": "1" },
        body: JSON.stringify({ action: "approve", updated_at: 1 }) });
      return { n: q.reviews.length, counts: q.counts, status: r.status, error: (await r.json()).error };
    });
    expect(res).toEqual({ n: 0, counts: { waiting: 0, reported: 0 }, status: 409,
      error: "This review changed since you opened it. Reload to see it as it is now." });

    const pat = await (await browser.newContext(DESK)).newPage();
    await modSignIn(pat, { username: "pat", display_name: "Pat" }).catch(() => {});
    await pat.goto(`${svc.base}/moderate`);
    await expect(pat.locator("#tabbody")).toHaveText("Your account isn't a moderator.");
  });
});
