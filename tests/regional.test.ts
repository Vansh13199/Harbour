import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { DynamoDB } from "@aws-sdk/client-dynamodb";
import { createHash } from "node:crypto";
import "dotenv/config";

const primary = "ap-south-1",
  dr = "ap-southeast-1";
assert.equal(process.env.MODE, "local");
Object.assign(process.env, { NODE_ENV: "test" });
const prefix = "regional-" + crypto.randomUUID();
process.env.CONTROL = prefix + "-ctrl";
test("CloudFront function selects both origins for all seven methods and fails closed", async () => {
  const src = readFileSync("infrastructure/terraform/edge.js", "utf8").replace(
    "import cf from 'cloudfront';",
    "",
  );
  for (const value of [primary, dr, "unknown"]) {
    let selected = "";
    const handler = runInNewContext(src + "\nhandler", {
      cf: {
        kvs: () => ({ get: async () => value }),
        selectRequestOriginById: (id: string) => {
          selected = id;
        },
      },
    });
    for (const method of [
      "GET",
      "HEAD",
      "OPTIONS",
      "POST",
      "PUT",
      "PATCH",
      "DELETE",
    ]) {
      const result = await handler({
        viewer: { ip: "127.0.0.1" },
        request: {
          method,
          headers: { "x-harbor-origin-token": { value: "client" } },
        },
      });
      if (value === "unknown") {
        assert.equal(result.statusCode, 503);
        continue;
      }
      assert.equal(result.method, method);
      assert.equal(selected, value);
      assert.equal(result.headers["x-harbor-active-region"].value, value);
      assert.equal(result.headers["x-harbor-origin-token"], undefined);
    }
  }
});
test("regional transactions: isolated standby, delayed replication, freeze, promotion and gated failback", async (t) => {
  const { config, env } = await import("../packages/shared/config");
  assert.equal(new URL(env.DYNAMO_ENDPOINT!).hostname, "127.0.0.1");
  const raw = new DynamoDB({ ...config, endpoint: env.DYNAMO_ENDPOINT });
  const { control, TableName, Key, state, fenced, drain } =
    await import("../packages/database/fence");
  const { evaluate, freeze, promote } = await import("../apps/api/regional");
  const { verifyCopies } = await import("../scripts/failback");
  const source = prefix + "-a",
    target = prefix + "-b";
  for (const name of [TableName, source, target]) {
    await raw.createTable({
      TableName: name,
      BillingMode: "PAY_PER_REQUEST",
      KeySchema: [
        { AttributeName: "pk", KeyType: "HASH" },
        { AttributeName: "sk", KeyType: "RANGE" },
      ],
      AttributeDefinitions: ["pk", "sk"].map((AttributeName) => ({
        AttributeName,
        AttributeType: "S",
      })),
    });
    t.after(async () => {
      await raw.deleteTable({ TableName: name });
    });
  }
  await assert.rejects(state, /Writer unavailable/);
  await control.put({
    TableName,
    Item: { ...Key, writer: primary, frozen: false },
  });
  const row = { pk: "OWNER", sk: "V#test", rev: "v1" };
  const op = (table: string, rev: string) => [
    { Put: { TableName: table, Item: { ...row, rev } } },
  ];
  await assert.rejects(fenced(control, op(target, "v0"), dr));
  await fenced(control, op(source, "v1"), primary);
  assert.equal(await drain(64, target), false);
  await fenced(control, op(source, "v2"), primary);
  await control.put({ TableName: target, Item: row });
  await evaluate(false, true, 1000, target);
  await evaluate(true, true, 61000, target);
  assert.equal((await state()).failedAt, undefined);
  await evaluate(false, false, 121000, target);
  await evaluate(false, false, 181000, target);
  assert.equal((await state()).frozen, false);
  await evaluate(false, true, 241000, target);
  assert.equal((await state()).frozen, true);
  await assert.rejects(fenced(control, op(source, "unsafe"), primary));
  await assert.rejects(fenced(control, op(target, "unsafe"), dr));
  await control.put({ TableName: target, Item: { ...row, rev: "v2" } });
  await evaluate(false, true, 301000, target);
  assert.equal((await state()).writer, dr);
  await assert.rejects(fenced(control, op(source, "late"), primary));
  await fenced(control, op(target, "v3"), dr);
  await evaluate(true, true, 361000, target);
  assert.equal((await state()).writer, dr);
  await freeze(dr, "planned failback", Date.now());
  const frozen = await state();
  const ver = new Map([["version", row]]);
  await assert.rejects(
    verifyCopies(ver, new Map(), async () => {}),
    /metadata differs/,
  );
  await assert.rejects(
    verifyCopies(ver, ver, async () => {
      throw Error("bad hash");
    }),
    /bad hash/,
  );
  await assert.rejects(fenced(control, op(target, "late"), dr));
  await control.put({ TableName: source, Item: { ...row, rev: "v3" } });
  await promote(frozen, primary, Date.now());
  await assert.rejects(promote(frozen, primary, Date.now()));
  await fenced(control, op(source, "v4"), primary);
  await control.put({
    TableName,
    Item: { pk: "PENDING", sk: "ambiguous", ticket: "unknown" },
  });
  await control.put({ TableName: target, Item: { ...row, rev: "v4" } });
  assert.equal(await drain(64, target), false);
});
test("SSR bridge keeps sessions private and denies scheduler and simulation access locally", async () => {
  const route = await import("../apps/web/app/api/[...path]/route");
  const invoke = async (path: string, body?: unknown, token = "") => {
    const req = new Request("http://localhost/api/" + path, {
      method: body ? "POST" : "GET",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + token,
      },
      body: JSON.stringify(body),
    });
    const r = await route.GET(req);
    assert.match(r.headers.get("cache-control")!, /private, no-store/);
    return r;
  };
  assert.equal((await invoke("health")).status, 200);
  assert.equal((await invoke("internal/tick", {})).status, 403);
  const session = await invoke("auth", {
    mode: "register",
    email: crypto.randomUUID() + "@example.test",
    password: "Testing123!",
  });
  assert.equal(session.status, 200);
  const { token } = await session.json();
  assert.equal((await invoke("drive", undefined, token)).status, 200);
  assert.equal(
    (await invoke("admin/simulate", { confirm: "SIMULATE" }, token)).status,
    403,
  );
  assert.equal((await invoke("logout", {}, token)).status, 200);
  assert.equal((await invoke("drive", undefined, token)).status, 401);
});
test("multipart rebind preserves logical ID, integrity and quota across region change", async () => {
  const files = await import("../apps/api/files"),
    store = await import("../packages/storage"),
    db = await import("../packages/database");
  await db.initDB();
  await store.initStore();
  const pk = crypto.randomUUID(),
    bytes = Buffer.from("regional test");
  const input = {
    id: crypto.randomUUID(),
    name: "file",
    parent: "",
    size: bytes.length,
    sha: createHash("sha256").update(bytes).digest("hex"),
    mime: "text/plain",
  };
  const before = await files.reserve(pk, input),
    s = await files.session(pk, input.id);
  await db.write(pk, "Test", "", db.put(pk, s.sk, { ...s, region: dr }, s.rev));
  await assert.rejects(files.complete(pk, input.id), /active region/);
  const after = await files.reserve(pk, input);
  assert.equal(before.file, after.file);
  assert.notEqual(before.key, after.key);
  assert.equal((await files.account(pk)).reserved, input.size);
  assert.equal(
    (
      await fetch(await store.sign(after as any, 1), {
        method: "PUT",
        body: bytes,
      })
    ).ok,
    true,
  );
  const partial = await store.finish(after as any, 8);
  assert.equal(partial?.offset, 8);
  assert.equal(
    await store.finish({ ...after, ...partial } as any, 8),
    undefined,
  );
  assert.equal(await files.complete(pk, input.id), before.file);
  assert.equal(await files.complete(pk, input.id), before.file);
  assert.equal((await files.account(pk)).used, input.size);
  await store.discard(before as any);
});
