import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
test("worker repairs S3 completion gap, repeated jobs and expired nested trash", async () => {
  Object.assign(process.env, { NODE_ENV: "test" });
  const db = await import("../packages/database"),
    storage = await import("../packages/storage"),
    files = await import("../apps/api/files"),
    worker = await import("../apps/worker");
  assert.equal(process.env.MODE, "local");
  await db.initDB();
  await storage.initStore();
  const pk = crypto.randomUUID(),
    id = crypto.randomUUID(),
    parent = crypto.randomUUID();
  await files.folder(pk, parent, "expired", "");
  const data = Buffer.from("repair");
  const u = await files.reserve(pk, {
    parent,
    id,
    name: "recovered",
    mime: "text/plain",
    size: data.length,
    sha: createHash("sha256").update(data).digest("hex"),
  });
  const url = await storage.sign(u as any, 1);
  assert.ok((await fetch(url, { method: "PUT", body: data })).ok);
  const r = await files.session(pk, id);
  await db.write(
    pk,
    "Verifying",
    r.name,
    db.put(pk, r.sk, { ...r, state: "finishing" }, r.rev),
  );
  await storage.finish(u as any);
  assert.equal((await files.tree(pk)).length, 1);
  await worker.processRow(r);
  await worker.processRow(r);
  assert.equal((await files.tree(pk)).length, 2);
  assert.equal((await files.account(pk)).used, data.length);
  const dir = await files.node(pk, parent);
  await db.write(
    pk,
    "Expire",
    dir.name,
    db.put(
      pk,
      dir.sk,
      { ...dir, deleted: Date.now() - 31 * 86400000 },
      dir.rev,
    ),
  );
  await worker.processRow(dir);
  assert.deepEqual(await files.tree(pk), []);
  assert.equal((await files.account(pk)).used, 0);
  const { quota } = await import("../packages/shared/config");
  const ids = [crypto.randomUUID(), crypto.randomUUID()];
  const results = await Promise.allSettled(
    ids.map((id) =>
      files.reserve(pk, {
        id,
        parent: "",
        size: Math.ceil(quota * 0.7),
        name: "parallel",
        mime: "text/plain",
        sha: r.sha,
      }),
    ),
  );
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal((await files.account(pk)).reserved, Math.ceil(quota * 0.7));
  await files.cancel(
    pk,
    ids[results.findIndex((r) => r.status === "fulfilled")],
  );
  assert.equal((await files.account(pk)).reserved, 0);
  await assert.rejects(() =>
    storage.s3.headObject({ Bucket: storage.Bucket, Key: r.key }),
  );
});
