// The guided submit page: it must only offer a pull request for a valid file, and the file it
// proposes must pass the same checks CI runs (site/submit/schema.js).
import { test, expect } from "@playwright/test";
import { validate } from "../site/submit/schema.js";

const errors = [];
test.beforeEach(async ({ page }) => {
  errors.length = 0;
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/submit/");
  await page.fill('input[name="dev_name"]', "Ada");
  await page.click("#dev-save");
});
test.afterEach(() => expect(errors, "no uncaught errors").toEqual([]));

async function fill(page) {
  await page.fill('input[name="app_id"]', "shared-list");
  await page.fill('input[name="repo"]', "https://github.com/someone/shared-list");
  await page.fill('input[name="subtitle"]', "A shared shopping list");
  await page.fill('textarea[name="description"]', "Add items together, everyone in the chat sees them.");
  await page.selectOption("#category", "organisation");
}

test("offers the pull request only once the file is valid", async ({ page }) => {
  const link = page.locator("#open-pr");
  await expect(link).toHaveAttribute("aria-disabled", "true");
  await expect(page.locator("#problems li").first()).toBeVisible();
  await fill(page);
  await page.locator(".behaviour", { hasText: "Shared with everyone" }).click();
  await page.locator(".behaviour", { hasText: "Live" }).first().click();
  await page.locator(".chip", { hasText: "Finance" }).click();
  await expect(page.locator("#problems li")).toHaveCount(0);
  await expect(link).toHaveAttribute("aria-disabled", "false");

  const url = new URL(await link.getAttribute("href"));
  expect(url.origin + url.pathname).toBe("https://github.com/experintellia/potential-octo-parakeet/new/main");
  expect(url.searchParams.get("filename")).toBe("catalog/shared-list.json");
  const file = JSON.parse(url.searchParams.get("value"));
  expect(file).toEqual({
    repo: "someone/shared-list", author: "Ada", subtitle: "A shared shopping list",
    description: "Add items together, everyone in the chat sees them.", category: "organisation",
    tags: ["finance"], behaviour: ["collaborative", "realtime"],
  });
  expect(validate(file, "shared-list")).toEqual([]);
});

test("asks for the developer profile once, before the first app", async ({ page }) => {
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.locator("#dev")).toBeVisible();
  await expect(page.locator("#form")).toBeHidden();
  await page.click("#dev-save"); // the name is required
  await expect(page.locator("#form")).toBeHidden();
  await page.fill('input[name="dev_name"]', "Ada Dev");
  await page.fill('input[name="dev_url"]', "https://codeberg.org/ada");
  await page.click("#dev-save");
  await expect(page.locator("#dev-summary")).toContainText("Submitting as Ada Dev");
  await page.reload();
  await expect(page.locator("#form")).toBeVisible();
  await expect(page.locator("#preview")).toContainText('"author_url": "https://codeberg.org/ada"');
});

test("Codeberg releases are a recommended source too", async ({ page }) => {
  await fill(page);
  await page.check('input[name="source"][value="codeberg"]');
  await expect(page.locator(".source-card", { hasText: "Codeberg releases" })).toContainText("Recommended");
  await page.fill('input[name="repo"]', "https://codeberg.org/someone/shared-list");
  await expect(page.locator("#preview")).toContainText('"forge": "codeberg.org"');
  await expect(page.locator("#preview")).toContainText('"repo": "someone/shared-list"');
  await expect(page.locator("#problems li")).toHaveCount(0);
});

test("games get game behaviours, apps get app behaviours", async ({ page }) => {
  await expect(page.locator(".behaviour")).toHaveCount(5);
  await expect(page.locator(".behaviour", { hasText: "Take turns" })).toHaveCount(0);
  await page.selectOption("#category", "game");
  await expect(page.locator('input[name="kind"][value="game"]')).toBeChecked();
  await expect(page.locator(".behaviour", { hasText: "Take turns" })).toHaveCount(1);
  await expect(page.locator(".behaviour", { hasText: "Shared with everyone" })).toHaveCount(0);
  await expect(page.locator(".bgroup h3")).toHaveText(["Playing together", "Extras"]);
});

test("uses the store's behaviour labels and explains what each needs", async ({ page }) => {
  await expect(page.locator(".behaviour")).toHaveCount(5);
  await expect(page.locator(".behaviour", { hasText: "Shared with everyone" })).toContainText("uses webxdc.sendUpdate");
  await expect(page.locator(".behaviour", { hasText: "Needs others online" })).toContainText("uses webxdc.joinRealtimeChannel");
});

test("explains problems in plain words", async ({ page }) => {
  await fill(page);
  // "Just for you" and sharing exclude each other, so ticking one unticks the other
  await page.locator(".behaviour", { hasText: "Just for you" }).click();
  await page.locator(".behaviour", { hasText: "Shared with everyone" }).click();
  await expect(page.locator('input[value="solo"]')).not.toBeChecked();
  await expect(page.locator('input[value="collaborative"]')).toBeChecked();
  await page.fill('input[name="app_id"]', "Bad Id");
  await expect(page.locator("#problems")).toContainText("The file name must be the app id");
  await expect(page.locator("#open-pr")).toHaveAttribute("aria-disabled", "true");
});

test("a direct .xdc link needs the source code link", async ({ page }) => {
  await fill(page);
  await page.check('input[name="source"][value="url"]');
  await expect(page.locator('input[name="repo"]')).toBeHidden();
  await page.fill('input[name="xdc_url"]', "https://codeberg.org/someone/app/releases/download/v1/app.xdc");
  await expect(page.locator("#problems")).toContainText('"source_code_url"');
  await page.fill('input[name="source_code_url"]', "https://codeberg.org/someone/app");
  await expect(page.locator("#problems li")).toHaveCount(0);
});

test("keeps a draft when the page is reloaded", async ({ page }) => {
  await fill(page);
  await page.reload();
  await expect(page.locator('input[name="app_id"]')).toHaveValue("shared-list");
  await expect(page.locator("#category")).toHaveValue("organisation");
});

test("fits a small phone: no sideways scrolling, big enough buttons", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await fill(page);
  for (const source of ["repo", "codeberg", "url"]) {
    await page.locator(`.source-card:has(input[value="${source}"])`).click();
    const wide = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
    expect(wide, `no overflow with source ${source}`).toBe(false);
  }
  await page.locator('.source-card:has(input[value="repo"])').click();
  for (const el of await page.locator(".btn:visible, .kind span, .behaviour").all()) {
    const box = await el.boundingBox();
    expect(box.height, await el.textContent()).toBeGreaterThanOrEqual(44);
  }
});
