import { test, expect } from "@playwright/test";
test.use({ viewport: { width: 390, height: 844 } });
test("mobile account, grid and trash recovery", async ({ page }) => {
  await page.goto("http://localhost:3000");
  await page.getByRole("button", { name: "Create account" }).click();
  await page
    .locator("[name=email]")
    .fill(crypto.randomUUID() + "@example.test");
  await page.locator("[name=password]").fill("Testing123!");
  await page.getByRole("button", { name: "Create account" }).click();
  await page.getByText("New folder", { exact: true }).click();
  await page.getByPlaceholder("Name", { exact: true }).fill("Camera");
  await page.getByText("Confirm").click();
  await page.getByLabel("Grid", { exact: true }).click();
  await page.getByLabel("Options Camera").click();
  await page.locator(".menu").getByText("Move to trash").click();
  await page.getByText("Confirm").click();
  await expect(page.getByText("Your space is ready")).toBeVisible();
  await page.getByLabel("Sidebar").click();
  await page.getByRole("button", { name: "Trash", exact: true }).click();
  await page.getByLabel("Options Camera").click();
  await page.locator(".menu").getByText("Restore").click();
  await expect(page.getByText("Trash is empty")).toBeVisible();
  await page.getByLabel("Sidebar").click();
  await page.getByRole("navigation").getByText("My files").click();
  await expect(page.getByText("Camera", { exact: true })).toBeVisible();
  await page.getByTitle("Change theme").click();
  await expect(page.locator(".shell")).toHaveClass(/dark/);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
});
