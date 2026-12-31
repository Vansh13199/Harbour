import "dotenv/config";
import { chromium } from "@playwright/test";
import { createHash, randomUUID } from "node:crypto";
import assert from "node:assert/strict";

const { env } = process;
assert.equal(env.MODE, "local");
for (const key of ["DYNAMO_ENDPOINT", "PUBLIC_S3", "S3_ENDPOINT"])
  assert.equal(new URL(env[key]).hostname, "127.0.0.1");
const { folder } = await import("../apps/api/files.ts");
const email = randomUUID() + "@example.test",
  password = randomUUID();
const base = "http://127.0.0.1:4000/api/";
const request = await fetch(base + "auth", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ mode: "register", email, password }),
  redirect: "error",
});
assert.equal(request.status, 200);
const { token } = await request.json();
const owner = createHash("sha256").update(email).digest("hex");
const head = Date.now();
const roots = [];
const times = [];

// Exercise the application write path directly for fixture generation.
// Use the normal HTTP and browser paths for reads.
for (let i = 0; i < 4096; i++) {
  const name =
    "Record-" + String(i).padStart(4, "0") + "-" + "directory-".repeat(10);
  const id = randomUUID(),
    parent = i < 2048 ? "" : roots[i % 128];
  if (!parent) roots.push(id);
  const begin = Date.now();
  await folder(owner, id, name, parent);
  times.push(Date.now() - begin);
  if ((i + 1) % 512 === 0)
    console.log({ folders: i + 1, elapsedMs: Date.now() - head });
}
const timesSorted = times.sort((a, b) => a - b);
console.log({ writeP95ms: timesSorted[Math.floor(0.95 * times.length)] });
const headers = { Authorization: "Bearer " + token };
const before = Date.now();
const drive = await fetch(base + "drive", { headers, redirect: "error" });
assert.equal(drive.status, 200);
const raw = await drive.text();
const nodes = JSON.parse(raw).nodes;
assert.equal(nodes.length, 4096);
assert.equal(new Set(nodes.map((n) => n.id)).size, 4096);
assert(Buffer.byteLength(raw) > 1048576);
console.log({
  driveBytes: Buffer.byteLength(raw),
  driveReadMs: Date.now() - before,
});
const browser = await chromium.launch({
  channel: process.platform === "win32" ? "chrome" : undefined,
});
try {
  const page = await browser.newPage();
  const cdp = await page.context().newCDPSession(page);
  await page.goto("http://localhost:3000");
  await page.locator("[name=email]").fill(email);
  await page.locator("[name=password]").fill(password);
  const baseline = await cdp.send("Runtime.getHeapUsage");
  const t = Date.now();
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByText(/^Record-2047-/).waitFor({ timeout: 60000 });
  const elapsedMs = Date.now() - t;
  assert.equal(await page.locator(".row:not(.head)").count(), 2048);
  const render = await cdp.send("Runtime.getHeapUsage");
  const s = Date.now();
  await page.getByPlaceholder("Search files and folders").fill("Record-4095-");
  await page.getByText(/^Record-4095-/).waitFor({ timeout: 60000 });
  assert.equal(await page.locator(".row:not(.head)").count(), 1);
  console.log({
    elapsedMs,
    baselineHeapMiB: Math.round(baseline.usedSize / 1048576),
    renderHeapMiB: Math.round(render.usedSize / 1048576),
    searchMs: Date.now() - s,
  });
} finally {
  await browser.close();
}
