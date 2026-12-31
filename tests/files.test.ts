import test from "node:test";
import assert from "node:assert/strict";
import { visible, partSize } from "../packages/shared";
import { createHash } from "node:crypto";
test("hidden ancestors and cycles", () => {
  assert.equal(visible([{ id: "x", parent: "x" } as any], "x"), false);
  assert.equal(visible([], ""), true);
  assert.equal(visible([], "missing"), false);
});
test("real direct upload, retry, download and isolation", async (t) => {
  Object.assign(process.env, { NODE_ENV: "test" });
  const { app, initialize } = await import("../apps/api/index");
  assert.equal(process.env.MODE, "local");
  await initialize();
  const server = app.listen(0, "127.0.0.1");
  t.after(() => {
    server.close();
  });
  await new Promise((r) => server.once("listening", r));
  let token = "";
  async function call(
    path: string,
    body?: unknown,
    method = body ? "POST" : "GET",
    status = 200,
  ) {
    const r = await fetch(
      "http://127.0.0.1:" + (server.address() as any).port + "/api/" + path,
      {
        method,
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      },
    );
    const data = await r.json();
    assert.equal(r.status, status, path + JSON.stringify(data).slice(0, 120));
    return data;
  }
  const register = async () =>
    (
      await call("auth", {
        mode: "register",
        email: crypto.randomUUID() + "@test.com",
        password: "Sample123!",
      })
    ).token;
  token = await register();
  const parent = crypto.randomUUID();
  await call("folders", { parent: "", name: "testing", id: parent });
  await call("nodes/" + parent, { parent }, "PATCH", 409);
  const data = Buffer.alloc(partSize + 100, 65);
  const id = crypto.randomUUID(),
    b = {
      parent,
      id,
      name: "example.txt",
      size: data.length,
      mime: "text/plain",
      sha: createHash("sha256").update(data).digest("hex"),
    };
  await call("uploads", b);
  const url = await call("uploads/" + id + "/parts", [1, 2]);
  for (let i = 0; i < 2; i++) {
    assert.ok(
      (
        await fetch(url[i], {
          method: "PUT",
          body: data.subarray(i * partSize, (i + 1) * partSize),
        })
      ).ok,
    );
    assert.equal((await call("uploads", b)).parts.length, i + 1);
  }
  const finish = () => call("uploads/" + id + "/complete", {});
  const n = await finish();
  assert.deepEqual(await finish(), n);
  assert.equal((await call("drive")).used, data.length);
  const path = "nodes/" + n.id + "/download";
  assert.deepEqual(
    Buffer.from(await (await fetch((await call(path)).url)).arrayBuffer()),
    data,
  );
  await call("nodes/" + parent, { trash: true }, "PATCH");
  await call(path, undefined, "GET", 404);
  await call("nodes/" + parent, { restore: true }, "PATCH");
  await call("admin", undefined, "GET", 403);
  if (!process.env.CLAM_HOST)
    await call(
      "nodes/" + n.id + "/share",
      { password: "testpass", hours: 1 },
      "POST",
      503,
    );
  const rollback = crypto.randomUUID();
  await call("uploads", { ...b, id: rollback, target: n.id });
  const urls = await call("uploads/" + rollback + "/parts", [1, 2]);
  for (let i = 0; i < 2; i++)
    await fetch(urls[i], {
      method: "PUT",
      body: data.subarray(i * partSize, (i + 1) * partSize),
    });
  await call("uploads/" + rollback + "/complete", {});
  assert.equal((await call("nodes/" + n.id + "/versions")).length, 2);
  await call("nodes/" + n.id, { version: id }, "PATCH");
  assert.equal((await call("drive")).used, data.length * 2);
  const bad = crypto.randomUUID();
  await call("uploads", { ...b, id: bad, size: 3 });
  await fetch((await call("uploads/" + bad + "/parts", [1]))[0], {
    method: "PUT",
    body: "bad",
  });
  await call("uploads/" + bad + "/complete", {}, "POST", 422);
  assert.equal((await call("drive")).reserved, 0);
  await call("logout", {});
  await call("drive", undefined, "GET", 401);
  token = await register();
  await call(path, undefined, "GET", 404);
});
