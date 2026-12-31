import "dotenv/config";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DynamoDB } from "@aws-sdk/client-dynamodb";
import { CloudFrontKeyValueStore } from "@aws-sdk/client-cloudfront-keyvaluestore";

// Run the AWS request path in this test's isolated process. Only the loopback
// DynamoDB Local endpoint is real. No account credentials or AWS calls.
test("scheduled staging drill, GSI cleanup, route repair and observed recovery", async (t) => {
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
    ALLOW_SIMULATION: "true",
    HARBOR_REGION: dr,
    AWS_ENDPOINT_URL: endpoint.href,
    AWS_ENDPOINT_URL_DYNAMODB: endpoint.href,
    AWS_ACCESS_KEY_ID: "offline",
    AWS_SECRET_ACCESS_KEY: "offline",
    AWS_EC2_METADATA_DISABLED: "true",
    TABLE: table,
    CONTROL: table + "-ctrl",
    ACCOUNT_ID: "000000000000",
    BUCKET: `${table}-000000000000-${dr}`,
    EMAIL_FROM: "offline@example.test",
    TICK_HASH: hash("timer"),
    ORIGIN_HASH: hash("edge"),
    KVS_ARN: "offline",
    MUMBAI_URL: "https://primary.invalid",
    SINGAPORE_URL: "https://dr.invalid",
    ORIGIN: "https://edge.invalid",
  });
  const raw = new DynamoDB({ region: dr, endpoint: endpoint.href });
  for (const name of [table, env.CONTROL!]) {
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
  const { simulate } = await import("../apps/api/regional");
  const route = await import("../apps/web/app/api/[...path]/route");
  const now = Date.now();
  await control.put({
    TableName,
    Item: { ...Key, writer: primary, frozen: false },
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
  let deployed = false,
    active = primary,
    managementReads = 0;
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    assert.equal(url.pathname, "/api/health");
    if (!deployed && url.origin === env.MUMBAI_URL)
      return new Response(null, { status: 503 });
    const region = new Map([
      [env.ORIGIN, active],
      [env.MUMBAI_URL, primary],
      [env.SINGAPORE_URL, dr],
    ]).get(url.origin);
    return Response.json({ ok: true, region, time: Date.now() });
  });
  t.mock.method(
    CloudFrontKeyValueStore.prototype,
    "describeKeyValueStore",
    async () => {
      managementReads++;
      return { ETag: "rev" };
    },
  );
  t.mock.method(CloudFrontKeyValueStore.prototype, "getKey", async () => ({
    Value: active,
  }));
  t.mock.method(
    CloudFrontKeyValueStore.prototype,
    "putKey",
    async (input: { IfMatch: string; Value: string }) => {
      assert.equal(input.IfMatch, "rev");
      active = input.Value;
      return {};
    },
  );
  const invoke = (path = "tick", token = "timer", origin = "edge") =>
    route.POST(
      new Request(`${env.ORIGIN}/api/internal/${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-harbor-active-region": dr,
          "x-harbor-origin-token": origin,
          "x-harbor-tick": token,
        },
        body: "{}",
      }),
    );
  assert.equal((await invoke("tick", "wrong")).status, 403);
  assert.equal((await invoke("maintenance")).status, 503);
  await assert.rejects(simulate("admin-id"), /initial regional readiness/);
  assert.equal((await invoke()).status, 503);
  assert.equal((await state()).failedAt, undefined);
  deployed = true;
  assert.equal((await invoke()).status, 200);
  assert.ok((await state()).armedAt);
  await simulate("admin-id");
  assert.equal((await invoke()).status, 200);
  assert.ok((await state()).failedAt);
  assert.equal(managementReads, 0);
  await control.update({
    TableName,
    Key,
    UpdateExpression: "SET failedAt=:t",
    ExpressionAttributeValues: { ":t": now - 60000 },
  });
  assert.equal((await invoke()).status, 200);
  assert.equal((await state()).writer, dr);
  assert.equal(active, dr);
  assert.equal((await invoke()).status, 200);
  assert.equal(managementReads, 1);
  const event = (
    await control.get({
      TableName,
      Key: { pk: "HISTORY", sk: (await state()).lastEvent },
    })
  ).Item!;
  assert.equal(event.actor, "admin-id");
  assert.equal(event.sampledRpoMs, 60000);
  assert.ok(event.rtoMs >= 60000);
  assert.equal((await invoke("maintenance", "timer", "wrong")).status, 403);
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
