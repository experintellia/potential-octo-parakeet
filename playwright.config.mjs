import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "tests",
  testMatch: "*.spec.mjs", // *.test.mjs are node --test unit tests
  timeout: 20_000,
  fullyParallel: true,
  reporter: process.env.CI ? [["list"], ["github"]] : "list",
  use: {
    baseURL: "http://127.0.0.1:4173/",
    ...devices["iPhone 14"],
    browserName: "chromium",
    serviceWorkers: "block",
    trace: "off",
    // this sandbox has its own Chromium; CI installs the matching one
    launchOptions: process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {},
  },
  webServer: { command: "node tests/serve.mjs", url: "http://127.0.0.1:4173/", reuseExistingServer: !process.env.CI },
});
