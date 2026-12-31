import { test, expect } from "@playwright/test";
test("sign up, folder, upload, preview and download", async ({ page }) => {
  await page.goto("http://localhost:3000");
  await page.getByRole("button", { name: "Create account" }).click();
  await page
    .getByPlaceholder("you@example.com")
    .fill(crypto.randomUUID() + "@example.test");
  await page.locator("[name=password]").fill("Testing123!");
  await page.getByRole("button", { name: "Create account" }).click();
  await page.getByText("New folder", { exact: true }).click();
  await page.getByPlaceholder("Name", { exact: true }).fill("Research");
  await page.getByText("Confirm").click();
  await page.getByText("Research").click();
  await page
    .locator("input[type=file]")
    .first()
    .setInputFiles({
      name: "notes.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("Private notes"),
    });
  await page.getByText("notes.txt", { exact: true }).click();
  await expect(page.getByText("Private notes")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByText("notes.txt", { exact: true }).click({ button: "right" });
  const download = page.waitForEvent("download");
  await page.locator(".menu").getByText("Download", { exact: true }).click();
  expect((await download).suggestedFilename()).toBe("notes.txt");
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByText("Welcome back")).toBeVisible();
});
