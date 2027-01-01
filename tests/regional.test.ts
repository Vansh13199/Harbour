import { test } from "node:test";
import assert from "node:assert/strict";
import { DynamoDB } from "@aws-sdk/client-dynamodb";
import { createHash } from "node:crypto";
import "dotenv/config";

const primary = "ap-south-1",
  dr = "ap-southeast-1";
assert.equal(process.env.MODE, "local");
Object.assign(process.env, { NODE_ENV: "test" });
const prefix = "regional-" + crypto.randomUUID();

test("regional viewer identity ignores untrusted forwarding headers", async () => {
  const { viewer } = await import("../apps/api/relay");
  const headers = new Headers({
    "x-forwarded-for": "192.0.2.1, 192.0.2.2",
    "x-harbor-viewer": "192.0.2.3",
    "x-harbor-relay": "invalid",
  });
  assert.equal(viewer(headers), "192.0.2.2");
  assert.equal(viewer(new Headers()), "127.0.0.1");
});
test("transactional fence rejects standby, stale admission, frozen writes and concurrent promotion", async (t) => {
  const { config, env } = await import("../packages/shared/config");
  assert.equal(new URL(env.DYNAMO_ENDPOINT!).hostname, "127.0.0.1");
  const raw = new DynamoDB({ ...config, endpoint: env.DYNAMO_ENDPOINT });
  const { control, Key, state, fenced } =
    await import("../packages/database/fence");
  const { freeze, commit, verifyCopies } = await import("../scripts/failback");
  const table = prefix;
  await raw.createTable({
    TableName: table,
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
    await raw.deleteTable({ TableName: table });
  });
  await assert.rejects(state(control, table));
  await control.put({
    TableName: table,
    Item: { ...Key, writer: primary, frozen: false, epoch: 1 },
  });
  const write = (writer: string, e: number) =>
    fenced(
      control,
      [{ Put: { TableName: table, Item: { pk: "owner", sk: "item", e } } }],
      writer,
      e,
      table,
    );
  await write(primary, 1);
  await assert.rejects(write(dr, 1));
  await freeze(control, table, primary, 1, "switch");
  await assert.rejects(freeze(control, table, primary, 1, "race"));
  await assert.rejects(write(primary, 1));
  const frozen = await state(control, table);
  const rows = new Map([["file", { sk: "V#1" }]]);
  await assert.rejects(verifyCopies(rows, new Map(), async () => {}));
  await assert.rejects(
    verifyCopies(rows, rows, async () => {
      throw Error("missing object");
    }),
  );
  await commit(control, table, frozen, dr);
  await assert.rejects(commit(control, table, frozen, dr));
  await assert.rejects(write(primary, 1));
  await write(dr, 2);
  await freeze(control, table, dr, 2, "return");
  await commit(control, table, await state(control, table), primary);
  await assert.rejects(write(primary, 1));
  await write(primary, 3);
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
