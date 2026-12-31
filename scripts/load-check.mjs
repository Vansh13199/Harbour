import { createHash, randomUUID } from "node:crypto";
import { strict as assert } from "node:assert";
import { createInterface } from "node:readline/promises";
const url = "http://127.0.0.1:4000/api/";
const part = Buffer.alloc(8 * 1024 * 1024, 99),
  count = 8;
const hash = createHash("sha256");
for (let i = 0; i < count; i++) hash.update(part);
const sha = hash.digest("hex");
function timer() {
  const t = performance.now();
  return () => Math.round(performance.now() - t);
}
async function tenant() {
  let token = "";
  async function request(path, body) {
    const r = await fetch(url + path, {
      method: body ? "POST" : "GET",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + token,
      },
      body: JSON.stringify(body),
      redirect: "error",
    });
    assert(r.ok, path + " " + r.status);
    return r.json();
  }
  token = (
    await request("auth", {
      email: randomUUID() + "@example.test",
      mode: "register",
      password: randomUUID(),
    })
  ).token;
  const upload = {
    id: randomUUID(),
    name: "batch.bin",
    mime: "application/octet-stream",
    sha,
    parent: "",
    size: count * part.length,
  };
  const root = "uploads/" + upload.id;
  const session = () => request("uploads", upload);
  await session();
  async function transfer(numbers) {
    const urls = await request(root + "/parts", numbers);
    await Promise.all(
      urls.map(async (signed) => {
        assert(["localhost", "127.0.0.1"].includes(new URL(signed).hostname));
        const r = await fetch(signed, {
          method: "PUT",
          body: part,
          redirect: "error",
        });
        assert(r.ok, "Part rejected " + r.status);
      }),
    );
  }
  await transfer([1, 2]);
  return async () => {
    const resumed = await session();
    assert.deepEqual(resumed.parts, [1, 2]);
    await transfer([3, 4, 5, 6]);
    await transfer([7, 8]);
    const n = await request(root + "/complete", {});
    const info = await request("nodes/" + n.id + "/download");
    assert(["localhost", "127.0.0.1"].includes(new URL(info.url).hostname));
    const data = await fetch(info.url, { redirect: "error" });
    assert(data.ok);
    const digest = createHash("sha256");
    for await (const b of data.body) digest.update(b);
    assert.equal(digest.digest("hex"), sha);
    return request;
  };
}
const tenants = await Promise.all([tenant(), tenant()]);
if (process.argv.includes("--pause")) {
  const cli = createInterface({ input: process.stdin, output: process.stdout });
  await cli.question(
    "Two parts per tenant saved. Restart the stack, then press Enter.",
  );
  cli.close();
}
const elapsed = timer();
const requests = await Promise.all(tenants.map((f) => f()));
console.log(
  "Two independent 64 MiB files verified. Resume, commit and download ms:",
  elapsed(),
);
const folders = timer();
await Promise.all(
  requests.map(async (request) => {
    const parent = randomUUID();
    await request("folders", { id: parent, parent: "", name: "Load check" });
    for (let i = 0; i < 100; i++)
      await request("folders", {
        id: randomUUID(),
        name: "folder-" + i,
        parent,
      });
  }),
);
const ms = folders(),
  listing = timer();
for (const request of requests) {
  const drive = await request("drive");
  assert.equal(drive.nodes.length, 102);
  assert.equal(drive.used, count * part.length);
  assert.equal(drive.reserved, 0);
}
console.log("Created 202 folders ms:", ms, "Two drive reads ms:", listing());
