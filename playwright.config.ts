import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "tests",
  testMatch: "**/*.spec.ts",
  use: { channel: process.platform === "win32" ? "chrome" : undefined },
  timeout: 45000,
});
