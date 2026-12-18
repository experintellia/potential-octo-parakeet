// Star ratings from the store, end to end: the real service, the static export it writes and the
// store reading it. Needs XDCSTORE_BIN.
import { test, expect } from "@playwright/test";
import { BIN, startService, startStore } from "./service.mjs";

const PORT = 8211, STORE = 4182, MASTODON = 8212;
let svc, store;

async function signInFedi(page, who) {
  await svc.mocks.asMastodon(who);
  await page.fill("#si-instance", svc.mocks.mastodon);
  await page.click("#si-fedi button");
  await page.waitForFunction(() => typeof me !== "undefined" && me);
}
const exported = async () => (await (await fetch(`${svc.base}/public/ratings.json`)).json()).apps;
async function waitForExport(check) {
  for (let i = 0; i < 40; i++) {
    const apps = await exported();
    if (check(apps)) return apps;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("export didn't update");
}

test.describe("ratings", () => {
  test.skip(!BIN, "set XDCSTORE_BIN to the xdcstore binary");
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async () => {
    svc = await startService({ port: PORT, mockPorts: { mastodon: MASTODON, misskey: 8213, loginbot: 8214 },
      env: { XDCSTORE_STORE_ORIGINS: `http://127.0.0.1:${STORE}`, XDCSTORE_EXPORT_SECS: "1", XDCSTORE_MODERATORS: `fedi:@mo@127.0.0.1:${MASTODON}` } });
    store = await startStore({ port: STORE, service: svc.base });
  });
  test.afterAll(async () => { store?.stop(); await svc?.stop(); });

  test("a star tapped before signing in is saved after signing in", async ({ page }) => {
    await page.goto(`${store.base}/#app/md-docs`);
    await expect(page.locator("#ratings")).toContainText("No ratings yet.");
    await page.click('#ratings .r-stars button[aria-label="4 stars"]');
    await expect(page.locator("#signin")).toBeVisible();
    await expect(page.locator("#signin-why")).toContainText("Sign in to rate MD-Docs");
    await page.click("#si-dc");
    await expect(page.locator("#detail")).toBeVisible();
    await expect(page.locator("#ratings .r-label")).toHaveText("Your rating");
    await expect(page.locator("#ratings .r-stars button.on")).toHaveCount(4);
    await expect(page.locator("#ratings .r-thanks")).toBeVisible();
    // Delta Chat has no server page to share on
    await expect(page.locator("#ratings .r-share")).toHaveCount(0);
    const apps = await waitForExport((a) => a["md-docs"]);
    expect(apps["md-docs"]).toEqual({ count: 1, average: 4, histogram: [0, 0, 0, 1, 0] });
  });

  test("the store shows the exported averages, and a rating can be changed", async ({ page }) => {
    await page.goto(`${store.base}/`);
    await page.evaluate(() => openSignIn());
    await signInFedi(page, { username: "ann", display_name: "Ann", statuses_count: 3, created_at: "2026-12-01T00:00:00.000Z" });
    await page.goto(`${store.base}/#app/md-docs`);
    await page.click('#ratings .r-stars button[aria-label="1 star"]');
    await expect(page.locator("#ratings .r-share")).toHaveText(`Share on 127.0.0.1:${MASTODON}`);
    await page.click('#ratings .r-stars button[aria-label="2 stars"]'); // changes, doesn't add
    await waitForExport((a) => a["md-docs"]?.count === 2 && a["md-docs"].histogram[1] === 1);
    await page.reload();
    await expect(page.locator("#ratings .r-avg b")).toHaveText("3.0");
    await expect(page.locator("#ratings .r-count")).toHaveText("2 ratings");
    await expect(page.locator(".d-stats .stat-link b")).toHaveText("3.0");
    await page.click("#detail-back");
    await page.click(".tabbar [data-tab=profile]");
    await expect(page.locator("#p-ratings-sum")).toHaveText("1 app rated");
    await page.click("#p-ratings-row");
    await expect(page.locator("#p-ratings-list .my-stars")).toHaveAttribute("aria-label", "You gave 2 stars");
    await expect(page.locator("#p-soon-ratings")).toBeHidden();
  });

  test("the account and your ratings load even when apps.json doesn't", async ({ page }) => {
    await page.goto(`${store.base}/`);
    await page.evaluate(() => openSignIn());
    await signInFedi(page, { username: "ann", display_name: "Ann" });
    await page.route("**/apps.json", (r) => r.abort());
    await page.reload();
    await page.waitForFunction(() => typeof me !== "undefined" && me);
    await page.waitForFunction(() => myRatings["md-docs"] === 2);
  });

  test("the API checks its input", async ({ request }) => {
    expect((await request.put(`${svc.base}/api/ratings/md-docs`, { data: { stars: 3 } })).status()).toBe(401);
    await svc.mocks.asMastodon({ username: "pat" });
    await request.get(`${svc.base}/auth/fediverse?instance=${svc.mocks.mastodon}&next=/account`);
    const h = { "x-xdcstore": "1" };
    expect((await request.put(`${svc.base}/api/ratings/md-docs`, { headers: h, data: { stars: 6 } })).status()).toBe(422);
    expect((await request.put(`${svc.base}/api/ratings/..%2Fx`, { headers: h, data: { stars: 3 } })).status()).toBe(400);
    // only apps of the store's apps.json can be rated
    expect((await request.put(`${svc.base}/api/ratings/made-up-app`, { headers: h, data: { stars: 3 } })).status()).toBe(404);
    expect((await request.delete(`${svc.base}/api/ratings/..%2Fx`, { headers: h })).status()).toBe(400);
    expect((await request.delete(`${svc.base}/api/ratings/halvsies`, { headers: h })).status()).toBe(204);
    expect(await exported()).not.toHaveProperty("made-up-app");
    // the cookie alone isn't enough to change anything (a cross-site form can't add the header)
    expect((await request.put(`${svc.base}/api/ratings/md-docs`, { data: { stars: 3 } })).status()).toBe(403);
    expect((await request.get(`${svc.base}/api/moderation/votes`)).status()).toBe(403);
  });

  test("moderators see every vote with what was known about the account", async ({ request }) => {
    await svc.mocks.asMastodon({ username: "mo" });
    await request.get(`${svc.base}/auth/fediverse?instance=${svc.mocks.mastodon}&next=/account`);
    const { votes } = await (await request.get(`${svc.base}/api/moderation/votes`)).json();
    const ann = votes.find((v) => v.identity === `fedi:@ann@127.0.0.1:${MASTODON}`);
    expect(ann).toMatchObject({ app_id: "md-docs", stars: 2, instance: `127.0.0.1:${MASTODON}`, post_count: 3, account_created_at: 1796083200 });
    expect(JSON.stringify(votes)).not.toMatch(/127\.0\.0\.1"(?!:)/); // no client addresses anywhere
  });

  test("CORS: only the store's origin may call the API", async () => {
    const ok = await fetch(`${svc.base}/api/ratings/md-docs`, { method: "OPTIONS", headers: { origin: `http://127.0.0.1:${STORE}`, "access-control-request-method": "PUT" } });
    expect(ok.headers.get("access-control-allow-origin")).toBe(`http://127.0.0.1:${STORE}`);
    const bad = await fetch(`${svc.base}/api/ratings/md-docs`, { method: "OPTIONS", headers: { origin: "https://evil.example", "access-control-request-method": "PUT" } });
    expect(bad.headers.get("access-control-allow-origin")).toBeNull();
    expect((await fetch(`${svc.base}/public/ratings.json`)).headers.get("access-control-allow-origin")).toBe("*");
  });
});
