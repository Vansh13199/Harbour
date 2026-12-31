import "@aws-sdk/signature-v4a";
import { CloudFrontKeyValueStore } from "@aws-sdk/client-cloudfront-keyvaluestore";
import { get, put, write } from "../../packages/database";
import { s3, Bucket } from "../../packages/storage";
import { createHash } from "node:crypto";
import {
  control,
  TableName,
  Key,
  state,
  drainPage,
} from "../../packages/database/fence";
import {
  check,
  env,
  primary,
  recovery,
  region,
  local,
} from "../../packages/shared/config";

export const origins = {
  [primary]: env.MUMBAI_URL,
  [recovery]: env.SINGAPORE_URL,
};
export async function probe(url: string | undefined, expected: string) {
  const start = Date.now();
  try {
    const res = await fetch(new URL("/api/health", url), {
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(2300),
    });
    const health = res.ok && (await res.json());
    if (
      health?.ok &&
      health.region === expected &&
      Math.abs(Date.now() - health.time) < 10000
    )
      return {
        region: expected,
        healthy: true,
        ms: Date.now() - start,
        at: start,
      };
  } catch {
    /* fail closed */
  }
  return {
    region: expected,
    healthy: false,
    ms: Date.now() - start,
    at: start,
  };
}
export const probes = () =>
  Promise.all(Object.entries(origins).map(([r, url]) => probe(url, r)));
export const drills =
  !local && env.STAGE === "staging" && env.ALLOW_SIMULATION === "true";
const hash = (data: Uint8Array) =>
  createHash("sha256").update(data).digest("hex");
export async function checkpoint() {
  const time = Date.now(),
    Key = `_probe/${region}/${time}`,
    Body = Buffer.from(crypto.randomUUID());
  await s3.putObject({ Bucket, Key, Body });
  const sk = "CHECK#" + region;
  const prev = await get("OPS", sk);
  await write(
    "OPS",
    "Recovery checkpoint",
    region,
    put("OPS", sk, { time, key: Key, sha: hash(Body) }, prev?.rev),
  );
}
export async function recoveryPoint(source: string) {
  const item = await get("OPS", "CHECK#" + source);
  if (!item) return null;
  const obj = await s3.getObject({ Bucket, Key: item.key }).catch(() => null);
  if (!obj?.Body || hash(await obj.Body.transformToByteArray()) !== item.sha)
    return null;
  return item.time as number;
}
export async function simulate(actor: string) {
  check(drills, 403);
  check((await state()).armedAt, 409, "Wait for initial regional readiness");
  const now = Date.now();
  await control.update({
    TableName,
    Key,
    ConditionExpression:
      "writer=:p AND frozen=:no AND (attribute_not_exists(drillAt) OR drillAt < :cut)",
    UpdateExpression: "SET drillAt=:now, drillBy=:who",
    ExpressionAttributeValues: {
      ":p": primary,
      ":no": false,
      ":cut": now - 600000,
      ":now": now,
      ":who": actor,
    },
  });
}
export async function freeze(writer: string, cause: string, start: number) {
  await control.update({
    TableName,
    Key,
    ConditionExpression: "writer=:w AND frozen=:no",
    UpdateExpression:
      "SET frozen=:yes, cause=:c, detected=:d, transitionId=:id",
    ExpressionAttributeValues: {
      ":w": writer,
      ":no": false,
      ":yes": true,
      ":d": start,
      ":c": cause,
      ":id": crypto.randomUUID(),
    },
  });
}
export async function promote(
  s: Record<string, any>,
  target: string,
  verifiedAt: number,
) {
  check(
    s.frozen && target !== s.writer && [primary, recovery].includes(target),
    409,
  );
  const now = Date.now(),
    sk = `F#${now}#${s.transitionId}`;
  await control.transactWrite({
    TransactItems: [
      {
        Update: {
          TableName,
          Key,
          ConditionExpression:
            "writer=:old AND frozen=:yes AND transitionId=:id",
          UpdateExpression:
            "SET writer=:w, frozen=:no, lastEvent=:event REMOVE failedAt, drillAt, drillBy, probeAt",
          ExpressionAttributeValues: {
            ":old": s.writer,
            ":yes": true,
            ":no": false,
            ":id": s.transitionId,
            ":w": target,
            ":event": sk,
          },
        },
      },
      {
        Put: {
          TableName,
          Item: {
            pk: "HISTORY",
            sk,
            from: s.writer,
            to: target,
            detected: s.detected,
            activated: now,
            cause: s.cause,
            actor: s.cause === "staging drill" ? s.drillBy : undefined,
            metadataVerifiedAt: verifiedAt,
            lastVerifiedProbe: s.probeAt,
            sampledRpoMs: s.probeAt
              ? Math.max(0, s.detected - s.probeAt)
              : null,
          },
        },
      },
    ],
  });
}
const kvs = new CloudFrontKeyValueStore({
  region: "us-east-1",
  maxAttempts: 2,
});
export async function syncEdge() {
  check(!local && region === recovery, 403);
  const s = await state();
  // The edge read is far less expensive than polling KVS management APIs.
  // Check the public path first and use ETag CAS only for route repair.
  if (s.frozen || s.failedAt) return;
  if (!(await probe(env.ORIGIN, s.writer)).healthy) {
    const KvsARN = env.KVS_ARN!,
      key = { KvsARN, Key: "active-region" };
    const { ETag } = await kvs.describeKeyValueStore({ KvsARN });
    const latest = await state();
    if (latest.frozen || latest.writer !== s.writer) return;
    const current = (await kvs.getKey(key)).Value;
    if (current !== s.writer)
      await kvs.putKey({ ...key, IfMatch: ETag, Value: s.writer });
    return;
  }
  if (s.lastEvent) {
    const key = { pk: "HISTORY", sk: s.lastEvent };
    const event = (
      await control.get({ TableName, Key: key, ConsistentRead: true })
    ).Item;
    if (event && !event.rtoMs) {
      await control.update({
        TableName,
        Key: key,
        UpdateExpression: "SET rtoMs=if_not_exists(rtoMs,:r)",
        ExpressionAttributeValues: { ":r": Date.now() - event.detected },
      });
    }
  }
}
export async function evaluate(
  healthy: boolean,
  standby: boolean,
  now: number,
  table = env.TABLE!,
) {
  let s = await state();
  if (s.writer !== primary) return;
  const drill = drills && s.drillAt && now - s.drillAt < 300000;
  if (!s.frozen) {
    if (!healthy || drill) {
      if (!s.failedAt)
        await control.update({
          TableName,
          Key,
          ConditionExpression: "writer=:p AND attribute_not_exists(failedAt)",
          UpdateExpression: "SET failedAt=:t",
          ExpressionAttributeValues: { ":p": primary, ":t": now },
        });
      else if (standby && now - s.failedAt >= 45000) {
        await freeze(
          primary,
          drill ? "staging drill" : "health checks",
          s.failedAt,
        );
        s = await state();
      }
    } else if (s.failedAt)
      await control.update({
        TableName,
        Key,
        ConditionExpression: "failedAt=:t",
        UpdateExpression: "REMOVE failedAt",
        ExpressionAttributeValues: { ":t": s.failedAt },
      });
  }
  // Bound work per tick but drain more than one page on busy drives.
  const deadline = Date.now() + 10000;
  for (let page = 0; page < 16 && Date.now() < deadline; page++) {
    const { clear, blocked } = await drainPage(64, table);
    if (clear) {
      if (s.frozen && standby) await promote(s, recovery, Date.now());
      break;
    }
    if (blocked) break;
  }
}
export async function tick() {
  check(!local && region === recovery, 403);
  const [a, b] = await probes();
  const current = await state();
  // The release workflow deploys Singapore first. During initial installation
  // an empty Mumbai branch must never be treated as a regional outage.
  if (!current.armedAt) {
    check(
      a.healthy && b.healthy && (await probe(env.ORIGIN, primary)).healthy,
      503,
      "Waiting for initial regional readiness",
    );
    await control.update({
      TableName,
      Key,
      ConditionExpression:
        "writer=:p AND frozen=:no AND attribute_not_exists(armedAt)",
      UpdateExpression: "SET armedAt=:now",
      ExpressionAttributeValues: {
        ":p": primary,
        ":no": false,
        ":now": Date.now(),
      },
    });
    return;
  }
  if (current.writer === primary && !current.frozen && !current.failedAt) {
    const at = await recoveryPoint(primary);
    if (at)
      await control.update({
        TableName,
        Key,
        ConditionExpression:
          "writer=:p AND frozen=:no AND attribute_not_exists(failedAt)",
        UpdateExpression: "SET probeAt=:at",
        ExpressionAttributeValues: { ":at": at, ":p": primary, ":no": false },
      });
  }
  await evaluate(a.healthy, b.healthy, Date.now());
  await syncEdge();
}
