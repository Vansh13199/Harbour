import "dotenv/config";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DynamoDB } from "@aws-sdk/client-dynamodb";

// Run the AWS request path in this test's isolated process. Only the loopback
// DynamoDB Local endpoint is real. No account credentials or AWS calls.
test("regional request forwarding, manual writer, GSI cleanup and observed recovery", async (t) => {
  const env = process.env;
  assert.equal(env.MODE, "local");
  const endpoint = new URL(env.DYNAMO_ENDPOINT!);
  assert.equal(endpoint.hostname, "127.0.0.1");
  const table = "drill-" + crypto.randomUUID().slice(0, 12);
  const primary = "ap-south-1",
    dr = "ap-southeast-1";
  const hash = (x: string) => createHash("sha256").update(x).digest("hex");
  Object.assign(env, {
    MODE: "aws",
    STAGE: "staging",
    HARBOR_REGION: dr,
    AWS_ENDPOINT_URL: endpoint.href,
    AWS_ENDPOINT_URL_DYNAMODB: endpoint.href,
    AWS_ACCESS_KEY_ID: "offline",
    AWS_SECRET_ACCESS_KEY: "offline",
    AWS_EC2_METADATA_DISABLED: "true",
    TABLE: table,
    ACCOUNT_ID: "000000000000",
    BUCKET: `${table}-000000000000-${dr}`,
    EMAIL_FROM: "offline@example.test",
    TICK_HASH: hash("timer"),
    ORIGIN_HASH: hash("edge"),
    MUMBAI_URL: "https://main.primary.amplifyapp.com",
    SINGAPORE_URL: "https://main.standby.amplifyapp.com",
    ORIGIN: "https://main.primary.amplifyapp.com",
  });
  const raw = new DynamoDB({ region: dr, endpoint: endpoint.href });
  for (const name of [table]) {
    await raw.createTable({
      TableName: name,
      BillingMode: "PAY_PER_REQUEST",
      KeySchema: [
        { AttributeName: "pk", KeyType: "HASH" },
        { AttributeName: "sk", KeyType: "RANGE" },
      ],
      AttributeDefinitions: ["pk", "sk", "shard", "dueAt"].map(
        (AttributeName) => ({
          AttributeName,
          AttributeType: AttributeName === "dueAt" ? "N" : "S",
        }),
      ),
      GlobalSecondaryIndexes: [
        {
          IndexName: "due",
          KeySchema: [
            { AttributeName: "shard", KeyType: "HASH" },
            { AttributeName: "dueAt", KeyType: "RANGE" },
          ],
          Projection: { ProjectionType: "ALL" },
        },
      ],
    });
    t.after(async () => {
      await raw.deleteTable({ TableName: name });
    });
  }
  const { control, TableName, Key, state } =
    await import("../packages/database/fence");
  const { s3 } = await import("../packages/storage");
  const route = await import("../apps/web/app/api/[...path]/route");
  const now = Date.now();
  await control.put({
    TableName,
    Item: { ...Key, writer: primary, frozen: false, epoch: 1 },
  });
  await control.put({
    TableName: table,
    Item: {
      pk: "OPS",
      sk: "CHECK#" + primary,
      time: now - 120000,
      key: "sample",
      sha: hash("sample"),
    },
  });
  t.mock.method(s3, "getObject", async () => ({
    Body: { transformToByteArray: async () => Buffer.from("sample") },
  }));
  t.mock.method(s3, "putObject", async () => ({}));
  let deployed = false;
  const forwarded: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    if (url.pathname === "/api/drive") {
      assert.equal(url.origin, env.MUMBAI_URL);
      assert.equal(
        new Headers(init.headers).get("authorization"),
        "Bearer test",
      );
      assert.equal(init.redirect, "error");
      forwarded.push(init.method!);
      return Response.json({ ok: true });
    }
    if (url.pathname === "/api/internal/maintenance")
      return new Response(null, { status: 503 });
    assert.equal(url.pathname, "/api/health");
    if (!deployed && url.origin === env.MUMBAI_URL)
      return new Response(null, { status: 503 });
    const region = new Map([
      [env.MUMBAI_URL, primary],
      [env.SINGAPORE_URL, dr],
    ]).get(url.origin);
    return Response.json({ ok: true, region, time: Date.now() });
  });
  const methods = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];
  for (const method of methods) {
    const r = await route.GET(
      new Request(env.SINGAPORE_URL + "/api/drive", {
        method,
        headers: { authorization: "Bearer test" },
      }),
    );
    assert.equal(r.status, 200);
    assert.match(r.headers.get("cache-control")!, /no-store/);
  }
  assert.deepEqual(forwarded, methods);
  assert.equal(
    (
      await route.OPTIONS(
        new Request(env.SINGAPORE_URL + "/api/drive", {
          method: "OPTIONS",
          headers: { origin: env.SINGAPORE_URL! },
        }),
      )
    ).status,
    204,
  );
  assert.equal(
    (
      await route.GET(
        new Request(env.SINGAPORE_URL + "/api/drive", {
          headers: { "x-harbor-relay": "already-forwarded" },
        }),
      )
    ).status,
    503,
  );
  const invoke = (path = "tick", token = "timer") =>
    route.POST(
      new Request(`${env.ORIGIN}/api/internal/${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-harbor-tick": token,
        },
        body: "{}",
      }),
    );
  assert.equal((await invoke("tick", "wrong")).status, 403);
  assert.equal((await invoke("maintenance")).status, 503);
  assert.equal((await invoke()).status, 503);
  assert.equal((await state()).writer, primary);
  deployed = true;
  assert.equal((await invoke()).status, 200);
  assert.equal((await state()).writer, primary);
  await control.put({
    TableName,
    Item: { ...Key, writer: dr, frozen: false, epoch: 2 },
  });
  // Promotion must not move registration email to Singapore's sandbox.
  const { SESv2Client } = await import("@aws-sdk/client-sesv2");
  let mailRegion = "";
  t.mock.method(
    SESv2Client.prototype,
    "send",
    async function (this: InstanceType<typeof SESv2Client>) {
      mailRegion = await this.config.region();
      return {};
    },
  );
  const registration = await route.POST(
    new Request(env.SINGAPORE_URL + "/api/auth", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        mode: "register",
        email: "standby@example.test",
        password: "Testing123!",
      }),
    }),
  );
  assert.equal(registration.status, 200);
  assert.equal(mailRegion, primary);
  assert.equal(await control.config.region(), dr);
  assert.equal((await invoke("maintenance", "wrong")).status, 403);
  const upload = {
    pk: "abc",
    sk: "U#old",
    id: "old",
    rev: "old",
    state: "done",
    expires: now - 1,
    shard: "10",
    dueAt: now - 1,
    name: "example",
  };
  await control.put({ TableName: table, Item: upload });
  const result = await invoke("maintenance");
  assert.deepEqual(await result.json(), { processed: 1, failed: 0 });
  assert.equal(
    (
      await control.get({
        TableName: table,
        Key: { pk: upload.pk, sk: upload.sk },
      })
    ).Item?.tombstone,
    true,
  );
});
