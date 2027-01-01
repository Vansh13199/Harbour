import { DynamoDB } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocument } from "@aws-sdk/lib-dynamodb";
import { S3 } from "@aws-sdk/client-s3";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  env,
  local,
  primary,
  recovery,
  region,
  check,
} from "../packages/shared/config";
import { state, Key } from "../packages/database/fence";
import { probes, probe, origins } from "../apps/api/regional";
import type { Row } from "../packages/database";

async function snapshot(id: string) {
  const client = DynamoDBDocument.from(new DynamoDB({ region: id }));
  const all = new Map<string, Row>();
  let cursor: Row | undefined;
  do {
    const r = await client.scan({
      TableName: env.TABLE!,
      ConsistentRead: true,
      ExclusiveStartKey: cursor,
    });
    for (const row of r.Items || [])
      all.set(JSON.stringify([row.pk, row.sk]), row);
    cursor = r.LastEvaluatedKey;
  } while (cursor);
  return all;
}
export async function verifyCopies(
  a: Map<string, Row>,
  b: Map<string, Row>,
  verify: (row: Row) => Promise<void>,
) {
  check(
    isDeepStrictEqual(a, b),
    409,
    "Regional metadata differs; remain frozen",
  );
  for (const row of a.values())
    if (row.sk.startsWith("V#") && !row.tombstone) await verify(row);
}
async function bytes(id: string, row: Row) {
  const obj = await new S3({ region: id }).getObject({
    Bucket: `${env.TABLE}-${env.ACCOUNT_ID}-${id}`,
    Key: row.key,
  });
  const hash = createHash("sha256");
  for await (const chunk of obj.Body as any) hash.update(chunk);
  check(
    ["COMPLETED", "COMPLETE", "REPLICA"].includes(
      obj.ReplicationStatus || "",
    ) &&
      obj.ContentLength === row.size &&
      hash.digest("hex") === row.sha,
    409,
    "Object missing, divergent, or awaiting replication",
  );
}
export async function freeze(
  db: DynamoDBDocument,
  table: string,
  from: string,
  epoch: number,
  id: string,
) {
  await db.update({
    TableName: table,
    Key,
    ConditionExpression: "writer=:w AND frozen=:no AND epoch=:e",
    UpdateExpression: "SET frozen=:yes, transitionId=:id, detected=:now",
    ExpressionAttributeValues: {
      ":w": from,
      ":e": epoch,
      ":yes": true,
      ":no": false,
      ":id": id,
      ":now": Date.now(),
    },
  });
}
export async function commit(
  db: DynamoDBDocument,
  table: string,
  frozen: Row,
  target: string,
) {
  check(
    frozen.frozen &&
      frozen.transitionId &&
      [primary, recovery].includes(target) &&
      frozen.writer !== target,
    409,
  );
  const activated = Date.now();
  const sk = "F#" + activated + "#" + frozen.transitionId;
  await db.transactWrite({
    TransactItems: [
      {
        Update: {
          TableName: table,
          Key,
          ConditionExpression:
            "writer=:old AND epoch=:e AND frozen=:yes AND transitionId=:id",
          UpdateExpression:
            "SET writer=:new, epoch=:next, frozen=:no, lastEvent=:event REMOVE transitionId, detected",
          ExpressionAttributeValues: {
            ":old": frozen.writer,
            ":new": target,
            ":e": frozen.epoch,
            ":next": frozen.epoch + 1,
            ":yes": true,
            ":no": false,
            ":id": frozen.transitionId,
            ":event": sk,
          },
        },
      },
      {
        Put: {
          TableName: table,
          ConditionExpression: "attribute_not_exists(pk)",
          Item: {
            pk: "HISTORY",
            sk,
            from: frozen.writer,
            to: target,
            cause: "verified manual promotion",
            epoch: frozen.epoch + 1,
            detected: frozen.detected,
            activated,
            metadataVerifiedAt: activated,
            durationMs: activated - frozen.detected,
          },
        },
      },
    ],
  });
}
export async function run(target: string) {
  const table = env.TABLE!;
  check(
    !local &&
      [primary, recovery].includes(target) &&
      region !== target &&
      env.CONFIRM === "PROMOTE:" + table + ":" + target,
    403,
    "Explicit promotion confirmation required",
  );
  const source = DynamoDBDocument.from(new DynamoDB({ region }));
  const peer = DynamoDBDocument.from(new DynamoDB({ region: target }));
  const current = await state(source);
  check(current.writer === region, 409, "Run from the current writer");
  check(
    (await probes()).every((x) => x.healthy),
    503,
    "Both origins must be reachable",
  );
  const other = await state(peer);
  check(
    other.writer === region && other.epoch === current.epoch,
    409,
    "Fence has not replicated",
  );
  if (!current.frozen) {
    check(isDeepStrictEqual(current, other), 409, "Fence mismatch");
    await freeze(source, table, region, current.epoch, crypto.randomUUID());
  }
  const frozen = await state(source);
  check(
    frozen.writer === region &&
      frozen.frozen &&
      frozen.epoch === current.epoch &&
      frozen.transitionId,
    409,
  );
  console.log("Frozen. Waiting for replication", frozen.transitionId);
  for (let i = 0; i < 60; i++) {
    if (isDeepStrictEqual(await state(peer), frozen)) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  check(
    isDeepStrictEqual(await state(peer), frozen),
    409,
    "Freeze has not replicated",
  );
  const [a, b] = await Promise.all([snapshot(region), snapshot(target)]);
  await verifyCopies(a, b, async (row) => {
    await Promise.all([bytes(region, row), bytes(target, row)]);
  });
  const marker = a.get(JSON.stringify(["OPS", "CHECK#" + region]));
  check(marker, 409, "Recovery checkpoint missing");
  for (const id of [region, target]) {
    const obj = await new S3({ region: id }).getObject({
      Bucket: table + "-" + env.ACCOUNT_ID + "-" + id,
      Key: marker.key,
    });
    check(
      obj.Body &&
        createHash("sha256")
          .update(await obj.Body.transformToByteArray())
          .digest("hex") === marker.sha,
      409,
      "Checkpoint mismatch",
    );
  }
  check(
    (await probes()).every((x) => x.healthy),
    503,
    "Regional health changed",
  );
  check(isDeepStrictEqual(await state(peer), frozen), 409);
  await commit(source, table, frozen, target);
  for (let i = 0; i < 60; i++) {
    const replica = await state(peer);
    if (
      replica.writer === target &&
      !replica.frozen &&
      replica.epoch === current.epoch + 1 &&
      (await probe(origins[target as keyof typeof origins], target, true))
        .healthy
    ) {
      console.log("Verified writer", target, "epoch", replica.epoch);
      return;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw Error(
    "Promotion committed. Inspect replication before taking another action.",
  );
}
if (process.argv[1]?.endsWith("failback.ts"))
  await run(process.argv[2] || primary);
