// End-to-end tests for the store page. They run against site/ with tests/fixtures/apps.json.
import { test, expect, devices } from "@playwright/test";

const errors = [];
test.beforeEach(async ({ page }) => {
  errors.length = 0;
  page.on("pageerror", (e) => errors.push(e.message));
});
test.afterEach(() => expect(errors, "no uncaught errors").toEqual([]));

const tile = (page, scope, name) => page.locator(`${scope} .tile`, { hasText: name }).first();
const detailName = (page) => page.locator("#d-name");
const scrollOf = (page, sel) => page.$eval(sel, (e) => e.scrollTop);
const windowScroll = (page) => page.evaluate(() => document.scrollingElement.scrollTop);

async function open(page, hash = "") {
  await page.goto(`/${hash}`);
  await expect(page.locator("#new-row .tile").first()).toBeAttached();
}

test.describe("Discover", () => {
  test("shows picks, the New row, category rows and the all-apps link", async ({ page }) => {
    await open(page);
    await expect(page.locator("#hero .hero-card").first()).toBeVisible();
    await expect(page.locator("#new-row .tile")).toHaveCount(10);
    await expect(page.locator("#rows h2").first()).toBeVisible();
    await expect(page.locator("#new-row .rank")).toHaveCount(0); // no ranking numbers
    await page.click("#show-all");
    await expect(page.locator("#allapps")).toBeVisible();
    await expect(page.locator("#allapps .tile")).toHaveCount(13); // 14 apps, two are editions of one
  });
});

test.describe("Detail and back navigation", () => {
  test("a new app always opens at the top", async ({ page }) => {
    await open(page);
    await tile(page, "#new-row", "Test Game 0").click();
    await page.$eval("#detail .sheet-scroll", (e) => (e.scrollTop = 1500));
    await page.click("#detail-back");
    await expect(page.locator("#detail")).toBeHidden();
    await tile(page, "#new-row", "Test Tool 5").click();
    await expect(detailName(page)).toHaveText("Test Tool 5");
    expect(await scrollOf(page, "#detail .sheet-scroll")).toBe(0);
  });

  test("Back returns to the list at the same scroll position", async ({ page }) => {
    await open(page);
    await page.evaluate(() => window.scrollTo(0, 900));
    const y = await windowScroll(page);
    expect(y).toBeGreaterThan(0);
    await page.locator("#rows .tile:visible").first().click();
    await expect(page.locator("#detail")).toBeVisible();
    await page.goBack();
    await expect(page.locator("#detail")).toBeHidden();
    expect(await windowScroll(page)).toBe(y);
  });

  test("Back from an app opened on top of another app restores the first one and its scroll", async ({ page }) => {
    await open(page);
    await tile(page, "#new-row", "Test Game 0").click();
    await page.$eval("#detail .sheet-scroll", (e) => (e.scrollTop = 600));
    // developer page, then another of their apps (a DOM click, so the page doesn't scroll to the link first)
    await page.$eval("#detail .author-link", (e) => e.click());
    await expect(page.locator("#author")).toBeVisible();
    await tile(page, "#author", "Test Organisation 4").click();
    await expect(detailName(page)).toHaveText("Test Organisation 4");
    expect(await scrollOf(page, "#detail .sheet-scroll")).toBe(0);
    await page.click("#detail-back");
    await expect(page.locator("#author")).toBeVisible();
    await page.click("#author [data-close]");
    await expect(detailName(page)).toHaveText("Test Game 0");
    expect(await scrollOf(page, "#detail .sheet-scroll")).toBe(600);
    await page.click("#detail-back");
    await expect(page.locator("#detail")).toBeHidden();
  });

  test("category link from an app: Back walks the same way back", async ({ page }) => {
    await open(page);
    await tile(page, "#new-row", "Test Tool 5").click();
    await page.locator("#detail .d-stats .cat-link").click();
    await expect(page.locator("#view-categories")).toBeVisible();
    await expect(page.locator("#cat-title")).toContainText("Utilities");
    await tile(page, "#cat-list", "Test Tool 6").click();
    await expect(detailName(page)).toHaveText("Test Tool 6");
    await page.goBack();
    await expect(page.locator("#detail")).toBeHidden();
    await expect(page.locator("#cat-title")).toContainText("Utilities");
    await page.goBack();
    await expect(detailName(page)).toHaveText("Test Tool 5");
    await page.goBack();
    await expect(page.locator("#detail")).toBeHidden();
    await expect(page.locator("#view-discover")).toBeVisible();
  });
});

test.describe("Scrolling", () => {
  test("sheet bars stay put and only the content scrolls, without chaining to the page", async ({ page }) => {
    await open(page, "#app/md-docs");
    const bar = page.locator("#detail .sheet-bar");
    await page.waitForTimeout(400); // opening animation
    const top = (await bar.boundingBox()).y;
    await page.$eval("#detail .sheet-scroll", (e) => (e.scrollTop = 800));
    expect((await bar.boundingBox()).y).toBe(top);
    const css = await page.evaluate(() => {
      const g = (sel, p) => getComputedStyle(document.querySelector(sel))[p];
      return {
        sheet: g("#detail .sheet-scroll", "overscrollBehaviorY"),
        bar: g("#detail .sheet-bar", "touchAction"),
        tabbar: g(".tabbar", "touchAction"),
        row: g(".row-track", "overscrollBehaviorX"),
        page: g("html", "overscrollBehaviorY"),
      };
    });
    expect(css).toEqual({ sheet: "contain", bar: "none", tabbar: "none", row: "contain", page: "auto" });
  });
});

test("app page bar shows the app icon and a small Get once scrolled", async ({ page }) => {
  await open(page, "#app/md-docs");
  await expect(page.locator("#d-bar-icon")).not.toHaveClass(/show/);
  await page.locator("#detail .sheet-scroll").evaluate((e) => (e.scrollTop = 300));
  await expect(page.locator("#d-bar-icon")).toHaveClass(/show/);
  await expect(page.locator("#d-bar-icon img")).toHaveCount(1);
  await expect(page.locator("#d-get-mini")).toBeVisible();
});

test("category pages keep Back in a bar and move the title into it when scrolling", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 360 }); // the fixture category is short
  await open(page, "#category/game");
  const bar = page.locator("#cat-bar");
  await expect(bar).toBeVisible();
  await expect(bar).not.toHaveClass(/titled/);
  await page.evaluate(() => window.scrollTo(0, 200));
  await expect(bar).toHaveClass(/scrolled/);
  await expect(bar).toHaveClass(/titled/);
  await expect(page.locator("#cat-bar-title")).toHaveText("Games");
  expect((await bar.boundingBox()).y).toBe(0);
  await page.click("#cat-back");
  await expect(page.locator("#cat-grid")).toBeVisible();
  await expect(bar).toBeHidden();
});

test.describe("Escape", () => {
  test("closes an app every time, also after opening several", async ({ page }) => {
    await open(page);
    for (const name of ["Test Game 0", "Test Tool 5", "MD-Docs"]) {
      await tile(page, "#new-row", name).click();
      await expect(detailName(page)).toHaveText(name);
      await page.locator("#detail .author-link").first().focus(); // focus inside the sheet
      await page.keyboard.press("Escape");
      await expect(page.locator("#detail")).toBeHidden();
    }
  });

  test("goes from a category back to the grid, and ends a search", async ({ page }) => {
    await open(page);
    await page.click(".tabbar [data-tab=categories]");
    await page.locator(".cat-card").first().click();
    await expect(page.locator("#cat-list")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator("#cat-grid")).toBeVisible();

    await page.click("#search-open");
    await page.fill("#search", "tool");
    await expect(page.locator("#results")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator("#results")).toBeHidden();
  });

  test("works on an app opened from a link", async ({ page }) => {
    await open(page, "#app/halvsies");
    await expect(detailName(page)).toHaveText("Halvsies");
    await page.keyboard.press("Escape");
    await expect(page.locator("#detail")).toBeHidden();
    await expect(page.locator("#view-discover")).toBeVisible();
  });
});

test("an unknown app link falls back to Discover", async ({ page }) => {
  await open(page, "#app/does-not-exist");
  await expect(page.locator("#detail")).toBeHidden();
  await expect(page.locator("#view-discover")).toBeVisible();
  expect(new URL(page.url()).hash).toBe("");
});

test.describe("Tabs", () => {
  test("switching tabs is a step Back can undo", async ({ page }) => {
    await open(page, "#category/game");
    await expect(page.locator("#cat-list")).toBeVisible();
    await page.click(".tabbar [data-tab=profile]");
    await expect(page.locator("#view-profile")).toBeVisible();
    await page.goBack();
    await expect(page.locator("#cat-list")).toBeVisible();
    await expect(page.locator("#cat-title")).toContainText("Games");
  });

  test("tapping Categories again inside a category goes back to the grid", async ({ page }) => {
    await open(page, "#category/game");
    await expect(page.locator("#cat-list")).toBeVisible();
    await page.click(".tabbar [data-tab=categories]");
    await expect(page.locator("#cat-grid")).toBeVisible();
  });

  test("an app can be in several categories", async ({ page }) => {
    await open(page, "#category/organisation");
    await expect(tile(page, "#cat-list", "Halvsies")).toBeVisible(); // finance app tagged organisation
    await open(page, "#category/finance");
    await expect(tile(page, "#cat-list", "Halvsies")).toBeVisible();
  });
});

test.describe("Features", () => {
  test("search finds apps by name and topic", async ({ page }) => {
    await open(page);
    await page.click("#search-open");
    await page.fill("#search", "idle");
    await expect(page.locator("#results-list .tile", { hasText: "Data Dealer" })).toBeVisible();
  });

  test("favourites show up in Profile and survive a reload", async ({ page }) => {
    await open(page, "#app/md-docs");
    await page.locator("#detail .fav-btn").click();
    await page.click("#detail-back");
    await page.click(".tabbar [data-tab=profile]");
    await expect(page.locator("#fav-list .tile", { hasText: "MD-Docs" })).toBeVisible();
    await page.reload();
    await page.click(".tabbar [data-tab=profile]");
    await expect(page.locator("#fav-list .tile", { hasText: "MD-Docs" })).toBeVisible();
  });

  test("editions switch the download", async ({ page }) => {
    await open(page, "#app/data-dealer");
    const get = page.locator("#detail .d-head a.get");
    const before = await get.getAttribute("href");
    await page.locator("#detail .seg button", { hasText: "HQ" }).click();
    await expect(get).not.toHaveAttribute("href", before);
  });

  test("developer page lists all their apps", async ({ page }) => {
    await open(page, "#developer/carol");
    await expect(page.locator("#author .tile")).toHaveCount(3);
  });
});

test.describe("Get link", () => {
  const firstGet = (page) => page.locator("#new-row a.get").first();

  test("is a plain same-page link in the browser", async ({ page }) => {
    await open(page);
    await expect(firstGet(page)).not.toHaveAttribute("target", /.+/);
  });

  test("opens the share sheet with the file in the installed iOS app", async ({ browser }) => {
    const ctx = await browser.newContext({ ...devices["iPhone 14"], serviceWorkers: "block" });
    await ctx.addInitScript(() => {
      Object.defineProperty(navigator, "standalone", { get: () => true });
      window.__shared = [];
      navigator.canShare = () => true;
      navigator.share = async (data) => { window.__shared.push(data.files.map((f) => f.name)); };
    });
    const page = await ctx.newPage();
    await open(page, "#app/md-docs");
    await page.locator("#detail .d-actions a.get").click();
    await expect.poll(() => page.evaluate(() => window.__shared)).toEqual([["md-docs.xdc"]]);
    await expect(page.locator("#detail")).toBeVisible(); // the store stays where it was
    await ctx.close();
  });

  test("stays a plain link inside Delta Chat's picker on iOS", async ({ browser }) => {
    const ctx = await browser.newContext({ ...devices["iPhone 14"], serviceWorkers: "block",
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148" });
    const page = await ctx.newPage();
    await open(page);
    await expect(firstGet(page)).not.toHaveAttribute("target", /.+/);
    await ctx.close();
  });
});

test.describe("Privacy and submissions", () => {
  test("the privacy policy opens from Profile, the footer and the sign-in box", async ({ page }) => {
    await open(page);
    await page.click("#open-privacy");
    await expect(page.locator("#privacy")).toBeVisible();
    await expect(page).toHaveURL(/#privacy$/);
    await page.keyboard.press("Escape");
    await expect(page.locator("#privacy")).toBeHidden();
    await page.click('.tabbar [data-tab="profile"]');
    await page.click("#p-signin-privacy");
    await expect(page.locator("#privacy")).toBeVisible();
    await page.click("#privacy [data-close]");
    await page.click("#p-privacy");
    await expect(page.locator("#privacy-submissions")).toBeAttached();
  });

  test("submitting says up front that it becomes a public pull request", async ({ page }) => {
    await open(page, "#profile");
    await page.click("#p-submit");
    await expect(page.locator("#submit")).toBeVisible();
    await expect(page).toHaveURL(/#submit$/);
    await expect(page.locator("#submit .notice")).toContainText("public");
    await expect(page.locator("#submit .notice")).toContainText("pull request on GitHub");
    await page.click("#submit-privacy");
    await expect(page.locator("#privacy")).toBeVisible();
    await page.goBack();
    await expect(page.locator("#submit")).toBeVisible();
  });

  test("without operator details the policy names no one", async ({ page }) => {
    await open(page, "#privacy");
    await expect(page.locator("#operator")).toContainText("hasn't named who runs it");
    await expect(page.locator("#operator-contact")).toBeHidden();
  });

  test("operator details come from operator.json at deploy time", async ({ page }) => {
    await page.route("**/operator.json", (r) => r.fulfill({ json: {
      name: "Jane Example", address: "Example Street 1\n12345 Example City", email: "privacy@example.org", repository: "someone/store" } }));
    await open(page, "#privacy");
    await expect(page.locator("#operator b")).toHaveText("Jane Example");
    await expect(page.locator("#operator .address")).toContainText("12345 Example City");
    await expect(page.locator('#operator a[href="mailto:privacy@example.org"]')).toBeVisible();
    await expect(page.locator("#policy-history")).toHaveAttribute("href", /github\.com\/someone\/store\//);
  });

  test("deep links open the sheets", async ({ page }) => {
    await open(page, "#privacy");
    await expect(page.locator("#privacy")).toBeVisible();
    await open(page, "#submit");
    await expect(page.locator("#submit")).toBeVisible();
  });
});

test("search field stays above the on-screen keyboard", async ({ page }) => {
  // fake a keyboard covering the bottom 300 px of the screen via the visual viewport
  await page.addInitScript(() => {
    const vv = new EventTarget();
    let h = window.innerHeight;
    Object.defineProperties(vv, { height: { get: () => h }, width: { get: () => window.innerWidth }, offsetTop: { get: () => 0 } });
    Object.defineProperty(window, "visualViewport", { value: vv });
    window.__keyboard = (px) => { h = window.innerHeight - px; vv.dispatchEvent(new Event("resize")); };
  });
  await open(page);
  await page.click("#search-open");
  await page.evaluate(() => window.__keyboard(300));
  const vh = await page.evaluate(() => window.innerHeight);
  const box = await page.locator("#dock").boundingBox();
  expect(box.y + box.height).toBeLessThanOrEqual(vh - 300);
  await page.evaluate(() => window.__keyboard(0));
  const after = await page.locator("#dock").boundingBox();
  expect(after.y + after.height).toBeGreaterThan(vh - 100);
});
