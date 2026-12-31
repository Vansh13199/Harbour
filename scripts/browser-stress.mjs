import "dotenv/config";
import { chromium } from "@playwright/test";
import { randomUUID, createHash } from "node:crypto";
import { open, unlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";

const storage = new URL(process.env.PUBLIC_S3);
assert(process.env.MODE === "local" && storage.hostname === "127.0.0.1");
const name = randomUUID() + ".bin";
const path = join(tmpdir(), name);
const mib = 1024 * 1024,
  size = 256 * mib;
const browser = await chromium.launch({
  channel: process.platform === "win32" ? "chrome" : undefined,
});
const page = await browser.newPage();
const devtools = await page.context().newCDPSession(page);
const sample = async () => {
  const { usedSize, backingStorageSize } = await devtools.send(
    "Runtime.getHeapUsage",
  );
  return {
    heapMiB: Math.round(usedSize / mib),
    backingMiB: Math.round((backingStorageSize || 0) / mib),
  };
};
const own = await open(path, "wx");
let interval, blocked;
try {
  await own.truncate(size);
  await own.close();
  const expected = createHash("sha256"),
    zero = Buffer.alloc(mib);
  for (let i = 0; i < size / mib; i++) expected.update(zero);
  await page.goto("http://localhost:3000");
  await page.getByRole("button", { name: "Create account" }).click();
  await page.locator("[name=email]").fill(randomUUID() + "@example.test");
  await page.locator("[name=password]").fill(randomUUID());
  await page.getByRole("button", { name: "Create account" }).click();
  await page.getByText("Your space is ready").waitFor();
  const baseline = await sample(),
    peak = { ...baseline };
  let first = 0,
    retry = 0,
    finished = 0;
  const attempts = new Map();
  await page.route(storage.origin + "/**", async (route) => {
    const r = route.request();
    if (r.method() !== "PUT") return route.continue();
    const part = Number(new URL(r.url()).searchParams.get("partNumber"));
    attempts.set(part, (attempts.get(part) || 0) + 1);
    if (part === 1 && !first) {
      first = Date.now();
      blocked = route;
      console.log("Holding first PUT to exercise the 300-second XHR timeout");
      return;
    }
    if (part === 1) retry = Date.now() - first;
    return route.continue();
  });
  page.on("response", (r) => {
    if (r.request().method() === "PUT" && r.ok()) finished++;
  });
  async function record() {
    const current = await sample();
    for (const k of Object.keys(peak)) peak[k] = Math.max(peak[k], current[k]);
  }
  interval = setInterval(() => record().catch(() => {}), 250);
  const started = Date.now();
  await page.locator("input[type=file]").first().setInputFiles(path);
  const check = setInterval(
    () =>
      console.log({
        seconds: Math.round((Date.now() - started) / 1000),
        finished,
        peak,
      }),
    30000,
  );
  try {
    await page.getByLabel("Options " + name).waitFor({ timeout: 365000 });
  } finally {
    clearInterval(check);
  }
  const info = await page.evaluate(async (name) => {
    const headers = { authorization: "Bearer " + sessionStorage.token };
    const drive = await (await fetch("/api/drive", { headers })).json();
    const item = drive.nodes.find((n) => n.name === name);
    const result = await (
      await fetch("/api/nodes/" + item.id + "/download", { headers })
    ).json();
    return {
      url: result.url,
      sha: item.sha,
      used: drive.used,
      reserved: drive.reserved,
    };
  }, name);
  assert.equal(new URL(info.url).origin, storage.origin);
  const digest = expected.digest("hex");
  assert.equal(info.sha, digest);
  const hash = createHash("sha256");
  const stream = await fetch(info.url, { redirect: "error" });
  assert.ok(stream.ok);
  for await (const chunk of stream.body) hash.update(chunk);
  assert.equal(hash.digest("hex"), digest);
  assert.equal(info.used, size);
  assert.equal(info.reserved, 0);
  assert.equal(attempts.size, 32);
  assert.equal(attempts.get(1), 2);
  assert(retry >= 299000);
  console.log({
    bytes: size,
    retryMs: retry,
    finished,
    baseline,
    peak,
    final: await sample(),
    verified: true,
  });
} finally {
  clearInterval(interval);
  await blocked?.abort().catch(() => {});
  await browser.close();
  await own.close();
  await unlink(path);
}
