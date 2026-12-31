import { test, expect, Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

const password = "StrongPassword1!";
const url = "http://localhost:3000";
async function signup(page: Page) {
  const email = crypto.randomUUID() + "@example.test";
  await page.goto(url);
  await page.getByRole("button", { name: "Create account" }).click();
  await page.locator("[name=email]").fill(email);
  await page.locator("[name=password]").fill(password);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByText("Your space is ready")).toBeVisible({
    timeout: 15000,
  });
  return email;
}
async function action(page: Page, name: string, command: string) {
  await page.getByLabel("Options " + name, { exact: true }).click();
  await page.locator(".menu").getByText(command, { exact: true }).click();
}
async function add(
  page: Page,
  name: string,
  buffer: Buffer,
  mimeType = "text/plain",
) {
  await page
    .locator("input[type=file]")
    .first()
    .setInputFiles({ name, mimeType, buffer });
  await expect(page.getByLabel("Options " + name, { exact: true })).toBeVisible(
    { timeout: 20000 },
  );
}
test("login, commands, search, star, version rollback, bulk move, activity", async ({
  page,
}) => {
  const email = await signup(page);
  await page.getByTitle("Sign out").click();
  await page.locator("[name=email]").fill(email);
  await page.locator("[name=password]").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText("Your space is ready")).toBeVisible();
  await page.keyboard.press("Control+k");
  await page.getByRole("dialog").getByText("New folder").click();
  await page.getByPlaceholder("Name", { exact: true }).fill("Projects");
  await page.getByText("Confirm").click();
  await add(page, "first.txt", Buffer.from("version one"));
  await action(page, "first.txt", "Rename");
  await page.getByPlaceholder("Name", { exact: true }).fill("draft.txt");
  await page.getByText("Confirm").click();
  await action(page, "draft.txt", "Star");
  await page.getByRole("navigation").getByText("Starred").click();
  await expect(page.getByText("draft.txt")).toBeVisible();
  await page.getByRole("navigation").getByText("My files").click();
  const filePicker = page.waitForEvent("filechooser");
  await action(page, "draft.txt", "Upload version");
  const finished = page.waitForResponse(
    (r) => r.url().endsWith("/complete") && r.ok(),
  );
  await (
    await filePicker
  ).setFiles({
    name: "next.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("v2"),
  });
  await finished;
  await expect(page.getByText("2 B", { exact: true })).toBeVisible();
  await action(page, "draft.txt", "Versions");
  await page
    .getByRole("dialog")
    .getByText(/Restore/)
    .click();
  await expect(page.getByText("11 B", { exact: true })).toBeVisible();
  await page.getByText("draft.txt").click();
  await expect(page.getByText("version one")).toBeVisible();
  await page.keyboard.press("Escape");
  await add(page, "beta.txt", Buffer.from("second"));
  await page.getByPlaceholder("Search files and folders").fill("DRAFT");
  await expect(page.getByText("beta.txt")).toBeHidden();
  await page.getByPlaceholder("Search files and folders").clear();
  await page.getByLabel("Sort", { exact: true }).selectOption("Size");
  await page.getByLabel("Filter", { exact: true }).selectOption("Files");
  await expect(page.getByText("Projects")).toBeHidden();
  await page.getByLabel("Select all").check();
  await page.getByRole("button", { name: "Move", exact: true }).click();
  await page
    .getByRole("dialog")
    .locator("select")
    .selectOption({ label: "Projects" });
  await page.getByText("Confirm").click();
  await expect(page.getByText("No matches")).toBeVisible();
  await page.getByLabel("Filter", { exact: true }).selectOption("All types");
  await page.getByText("Projects").click();
  await expect(page.getByText("draft.txt")).toBeVisible();
  await expect(page.getByText("beta.txt")).toBeVisible();
  await page.getByRole("navigation").getByText("Activity").click();
  await expect(page.getByText(/Uploaded.*first.txt/)).toBeVisible();
});
test("ClamAV clean verdict, password enforcement, exact shared bytes and expired link", async ({
  page,
  browser,
}) => {
  test.skip(
    process.env.HARBOR_SCANNER !== "1",
    "Run against local Compose with the scanner healthy",
  );
  await signup(page);
  const bytes = Buffer.from("shared content");
  await add(page, "share.txt", bytes);
  await action(page, "share.txt", "Share");
  await page.getByPlaceholder("Password (8+ characters)").fill(password);
  await page.getByText("Confirm").click();
  const field = page.getByRole("dialog").locator("input[readonly]");
  await expect(field).toBeVisible({ timeout: 15000 });
  const link = await field.inputValue();
  const visitor = await browser.newPage();
  await visitor.goto(link);
  await visitor.locator("[name=password]").fill("wrongpass");
  await visitor.getByRole("button", { name: "Download" }).click();
  await expect(visitor.getByRole("alert")).toBeVisible();
  await visitor.locator("[name=password]").fill(password);
  const saved = visitor.waitForEvent("download");
  await visitor.getByRole("button", { name: "Download" }).click();
  expect(await readFile(await (await saved).path())).toEqual(bytes);
  await import("dotenv/config");
  const { DynamoDB } = await import("@aws-sdk/client-dynamodb");
  expect(process.env.MODE).toBe("local");
  const pk =
    "LINK#" + createHash("sha256").update(link.split("#")[1]).digest("hex");
  const endpoint = process.env.DYNAMO_ENDPOINT!;
  expect(new URL(endpoint).hostname).toBe("127.0.0.1");
  const db = new DynamoDB({
    endpoint,
    region: "us-east-1",
    credentials: {
      accessKeyId: process.env.LOCAL_KEY!,
      secretAccessKey: process.env.LOCAL_SECRET!,
    },
  });
  await db.updateItem({
    TableName: process.env.TABLE,
    Key: { pk: { S: pk }, sk: { S: "ACCESS" } },
    UpdateExpression: "SET expires = :past",
    ExpressionAttributeValues: { ":past": { N: String(Date.now() - 1000) } },
    ConditionExpression: "attribute_exists(pk)",
  });
  db.destroy();
  await visitor.reload();
  await visitor.locator("[name=password]").fill(password);
  await visitor.getByRole("button", { name: "Download" }).click();
  await expect(visitor.getByText("Link or password invalid")).toBeVisible();
  await visitor.close();
});
test("multipart upload interrupted and resumed across browser reload", async ({
  page,
}) => {
  await signup(page);
  const bytes = Buffer.alloc(9 * 1024 * 1024, 61);
  const input = page.locator("input[type=file]").first();
  const file = {
    name: "resume.bin",
    mimeType: "application/octet-stream",
    buffer: bytes,
  };
  const partOne = page.waitForResponse(
    (r) =>
      r.request().method() === "PUT" &&
      r.url().includes("partNumber=1") &&
      r.ok(),
  );
  await page.route(/partNumber=2&/, (r) => r.abort());
  await input.setInputFiles(file);
  await partOne;
  await page.reload();
  await page.unrouteAll();
  await expect(page.getByText("Your space is ready")).toBeVisible();
  const parts: number[] = [];
  page.on("request", (r) => {
    if (r.method() === "PUT")
      parts.push(Number(new URL(r.url()).searchParams.get("partNumber")));
  });
  await input.setInputFiles(file);
  await expect(page.getByText("resume.bin", { exact: true })).toBeVisible({
    timeout: 20000,
  });
  expect(parts).toEqual([2]);
});
test("ClamAV rejects harmless marker matched by test-only signature", async ({
  page,
}) => {
  test.skip(process.env.HARBOR_SCANNER !== "1", "Use compose.test.yaml");
  await signup(page);
  await add(
    page,
    "blocked.txt",
    Buffer.from("Harbor integration test harmless blocked marker 2026"),
  );
  await action(page, "blocked.txt", "Share");
  await page.getByPlaceholder("Password (8+ characters)").fill(password);
  await page.getByText("Confirm").click();
  await expect(page.getByRole("dialog").getByRole("alert")).toContainText(
    "Clean scan required",
  );
  await expect(page.locator("input[readonly]")).toHaveCount(0);
});
test("empty file, directory picker, nested breadcrumbs and direct file drop", async ({
  page,
}, info) => {
  const { mkdir, writeFile } = await import("node:fs/promises");
  const root = info.outputPath("Client");
  await mkdir(root + "/Design", { recursive: true });
  await writeFile(root + "/Design/empty.txt", "");
  await signup(page);
  await page.locator("input[webkitdirectory]").setInputFiles(root);
  await page.getByText("Client", { exact: true }).click({ timeout: 15000 });
  await page.getByText("Design", { exact: true }).click();
  await expect(page.getByText("empty.txt")).toBeVisible();
  await page.locator(".crumbs").getByText("Client").click();
  const path = info.outputPath("dropped.txt");
  await writeFile(path, "dropped content");
  const cdp = await page.context().newCDPSession(page);
  for (const type of ["dragEnter", "dragOver", "dragOver", "drop"] as const) {
    await page.waitForTimeout(150);
    await cdp.send("Input.dispatchDragEvent", {
      type,
      x: 500,
      y: 330,
      data: { items: [], files: [path], dragOperationsMask: 7 },
    });
  }
  await expect(page.getByText("dropped.txt")).toBeVisible();
  await action(page, "dropped.txt", "Open");
  await expect(page.getByText("dropped content")).toBeVisible();
});
test("image, PDF and WebM previews", async ({ page }) => {
  await signup(page);
  const png = await page.screenshot({
    clip: { x: 0, y: 0, width: 48, height: 48 },
  });
  await add(page, "sample.png", png, "image/png");
  await page.getByText("sample.png").click();
  await expect(page.locator("dialog img,[role=dialog] img")).toHaveJSProperty(
    "naturalWidth",
    48,
  );
  await page.keyboard.press("Escape");
  const pdf = await page.pdf({ width: "4in", height: "3in" });
  await add(page, "sample.pdf", pdf, "application/pdf");
  await page.getByText("sample.pdf").click();
  await expect(page.locator('iframe[title="sample.pdf"]')).toHaveAttribute(
    "src",
    /^blob:/,
  );
  await page.keyboard.press("Escape");
  const video = await readFile("tests/solid.webm");
  await add(page, "sample.webm", Buffer.from(video), "video/webm");
  await page.getByText("sample.webm").click();
  await expect(page.locator("video")).toHaveJSProperty("videoWidth", 300);
});

test("local administrator sees measured process data and cannot stop tasks", async ({
  page,
}) => {
  const email = process.env.HARBOR_TEST_ADMIN;
  test.skip(!email, "Configure a unique temporary DEV_ADMIN email");
  const pass = crypto.randomUUID();
  await page.goto(url);
  await page.getByRole("button", { name: "Create account" }).click();
  await page.locator("[name=email]").fill(email!);
  await page.locator("[name=password]").fill(pass);
  await page.getByRole("button", { name: "Create account" }).click();
  await page.getByRole("navigation").getByText("Infrastructure").click();
  await expect(
    page.getByText("Local process only. AWS metrics unavailable."),
  ).toBeVisible();
  await expect(page.getByText("Stop one staging task")).toHaveCount(0);
  const result = await page.evaluate(async () => {
    const r = await fetch("/api/admin/stop", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + sessionStorage.token,
      },
      body: JSON.stringify({ confirm: "STOP" }),
    });
    return r.status;
  });
  expect(result).toBe(403);
});
