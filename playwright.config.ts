import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "test/browser",
  fullyParallel: false,
  workers: 1,
  timeout: 30_000,
  reporter: "list",
  use: {
    colorScheme: "dark",
    launchOptions: process.env.OVERVIEW_CHROMIUM_PATH
      ? { executablePath: process.env.OVERVIEW_CHROMIUM_PATH } : {},
  },
});
