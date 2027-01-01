import "dotenv/config";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DynamoDB } from "@aws-sdk/client-dynamodb";

// Run the AWS request path in this test's isolated process. Only the loopback
// DynamoDB Local endpoint is real. No account credentials or AWS calls.
test("Mumbai email confirmation, login, fenced writes and logout without Singapore", async (t) => {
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
    HARBOR_REGION: primary,
    AWS_ENDPOINT_URL: endpoint.href,
    AWS_ENDPOINT_URL_DYNAMODB: endpoint.href,
    AWS_ACCESS_KEY_ID: "offline",
    AWS_SECRET_ACCESS_KEY: "offline",
    AWS_EC2_METADATA_DISABLED: "true",
    TABLE: table,
    ACCOUNT_ID: "000000000000",
    BUCKET: `${table}-000000000000-${primary}`,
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
  const { control, TableName, Key } =
    await import("../packages/database/fence");
  const { SESv2Client } = await import("@aws-sdk/client-sesv2");
  const route = await import("../apps/web/app/api/[...path]/route");
  let code = "";
  t.mock.method(SESv2Client.prototype, "send", async (command: any) => {
    if (command.input.Destination.ToAddresses[0] === "fail@example.test")
      throw Error("delivery failed");
    code = command.input.Content.Simple.Body.Text.Data.match(/[0-9]{8}/)[0];
    return {};
  });
  t.mock.method(globalThis, "fetch", async () => {
    throw Error("peer offline");
  });
  assert.equal(await control.config.region(), primary);
  await control.put({
    TableName,
    Item: { ...Key, writer: primary, frozen: false, epoch: 1 },
  });
  const req = async (path: string, body?: unknown, token = "") =>
    route.POST(
      new Request(env.ORIGIN + "/api/" + path, {
        method: body ? "POST" : "GET",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer " + token,
        },
        body: JSON.stringify(body),
      }),
    );
  const user = { email: "new@example.test", password: "TestPassword123!" };
  const auth = (mode: string, extra = {}) =>
    req("auth", { ...user, mode, ...extra });
  assert.equal(
    (await auth("register", { email: "fail@example.test" })).status,
    503,
  );
  assert.deepEqual(
    await (await auth("register", { email: " New@Example.test " })).json(),
    { confirm: true },
  );
  assert.match(code, /^[0-9]{8}$/);
  assert.equal((await auth("register")).status, 429);
  assert.equal((await auth("login")).status, 401);
  assert.equal((await auth("confirm", { code: "00000000" })).status, 401);
  assert.equal((await auth("confirm", { code })).status, 200);
  assert.equal((await auth("confirm", { code })).status, 401);
  const token = (await (await auth("login")).json()).token;
  assert.ok(token);
  assert.equal(
    (
      await req(
        "folders",
        { name: "offline", id: crypto.randomUUID(), parent: "" },
        token,
      )
    ).status,
    200,
  );
  assert.equal((await req("drive", undefined, token)).status, 200);
  assert.equal((await req("logout", {}, token)).status, 200);
  assert.equal((await req("drive", undefined, token)).status, 401);
});
