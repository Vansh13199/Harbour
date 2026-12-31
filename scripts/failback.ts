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
import { state, drain } from "../packages/database/fence";
import { freeze, promote, probes, observeWriter } from "../apps/api/regional";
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
async function run() {
  check(
    !local && region === recovery && env.CONFIRM === `FAILBACK:${env.TABLE}`,
    403,
    "Explicit failback confirmation required",
  );
  check(
    (await probes()).every((x) => x.healthy),
    503,
    "Check both regional origins",
  );
  const current = await state();
  check(current.writer === recovery, 409, "Singapore must be active");
  if (!current.frozen) await freeze(recovery, "planned failback", Date.now());
  const frozen = await state();
  check(
    frozen.writer === recovery &&
      frozen.frozen &&
      frozen.cause === "planned failback" &&
      (await drain()),
    409,
    "Check fence and pending operations",
  );
  const [a, b] = await Promise.all([snapshot(primary), snapshot(recovery)]);
  await verifyCopies(a, b, async (row) => {
    await Promise.all([bytes(primary, row), bytes(recovery, row)]);
  });
  check(
    (await probes()).every((x) => x.healthy),
    503,
    "Regional health changed",
  );
  const marker = a.get(JSON.stringify(["OPS", "CHECK#" + recovery]));
  if (marker) {
    const obj = await new S3({ region: primary }).getObject({
      Bucket: `${env.TABLE}-${env.ACCOUNT_ID}-${primary}`,
      Key: marker.key,
    });
    check(
      obj.Body &&
        createHash("sha256")
          .update(await obj.Body.transformToByteArray())
          .digest("hex") === marker.sha,
      409,
      "Recovery marker differs",
    );
  }
  await promote({ ...frozen, probeAt: marker?.time }, primary, Date.now());
  await observeWriter();
  console.log("Verified both copies and promoted Mumbai");
}
if (process.argv[1]?.endsWith("failback.ts")) await run();
