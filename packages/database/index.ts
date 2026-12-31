import { DynamoDB, waitUntilTableExists } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocument,
  TransactWriteCommandInput,
} from "@aws-sdk/lib-dynamodb";
import { config, env, local, region } from "../shared/config";
import { fenced } from "./fence";
const raw = new DynamoDB({
  ...config,
  endpoint: local ? env.DYNAMO_ENDPOINT : undefined,
});
const db = DynamoDBDocument.from(raw, {
  marshallOptions: { removeUndefinedValues: true },
});
const TableName = env.TABLE!;
export async function initDB() {
  if (!local) return;
  try {
    await raw.createTable({
      TableName,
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
  } catch (e: any) {
    if (e.name !== "ResourceInUseException") throw e;
  }
  await waitUntilTableExists(
    { client: raw, maxWaitTime: 30, minDelay: 1, maxDelay: 3 },
    { TableName },
  );
}
export type Row = Record<string, any>;
type Op = NonNullable<TransactWriteCommandInput["TransactItems"]>[number];
export const get = async (pk: string, sk: string) => {
  const item = (
    await db.get({ TableName, Key: { pk, sk }, ConsistentRead: true })
  ).Item;
  return item?.tombstone ? undefined : item;
};
export async function rows(pk: string, prefix: string) {
  const all: Row[] = [];
  let cursor: Row | undefined;
  do {
    const r = await db.query({
      TableName,
      ConsistentRead: true,
      KeyConditionExpression: "pk = :p and begins_with(sk,:s)",
      ExpressionAttributeValues: { ":p": pk, ":s": prefix },
      ExclusiveStartKey: cursor,
    });
    all.push(...(r.Items || []).filter((x) => !x.tombstone));
    cursor = r.LastEvaluatedKey;
  } while (cursor);
  return all;
}
export async function* sweep() {
  let cursor: Row | undefined;
  if (!local) {
    for (let i = 0; i < 16; i++) {
      do {
        const r = await db.query({
          TableName,
          IndexName: "due",
          KeyConditionExpression: "#shard = :s AND dueAt <= :now",
          ExpressionAttributeNames: { "#shard": "shard" },
          ExpressionAttributeValues: { ":s": String(i), ":now": Date.now() },
          ExclusiveStartKey: cursor,
        });
        yield* r.Items || [];
        cursor = r.LastEvaluatedKey;
      } while (cursor);
    }
    return;
  }
  do {
    const r = await db.scan({
      TableName,
      ExclusiveStartKey: cursor,
      FilterExpression: "begins_with(sk,:u) OR deleted > :zero",
      ExpressionAttributeValues: { ":u": "U#", ":zero": 0 },
    });
    yield* r.Items || [];
    cursor = r.LastEvaluatedKey;
  } while (cursor);
}
export function put(pk: string, sk: string, data: Row = {}, rev?: string): Op {
  const dueAt = sk.startsWith("U#")
    ? data.state === "finishing"
      ? Date.now() + 120000
      : data.state === "cancelled"
        ? Date.now()
        : data.expires
    : data.deleted
      ? data.deleted + 30 * 86400000
      : undefined;
  const shard = dueAt ? String(parseInt(pk[0], 16) % 16) : undefined;
  return {
    Put: {
      TableName,
      Item: {
        ...data,
        writerRegion: region,
        pk,
        sk,
        shard,
        dueAt,
        ttl:
          sk === "ACCESS" || sk === "VERIFY" || pk === "SESSION"
            ? (data.ttl ?? Math.ceil(data.expires / 1000))
            : undefined,
        rev: crypto.randomUUID(),
      },
      ConditionExpression: rev
        ? "rev = :r"
        : "attribute_not_exists(pk) OR attribute_exists(tombstone)",
      ExpressionAttributeValues: rev ? { ":r": rev } : undefined,
    },
  };
}
export function del(r: Row): Op {
  if (!local)
    return {
      Put: {
        TableName,
        Item: {
          pk: r.pk,
          sk: r.sk,
          rev: crypto.randomUUID(),
          tombstone: true,
          ttl: Math.ceil(Date.now() / 1000) + 604800,
        },
        ConditionExpression: "rev=:r",
        ExpressionAttributeValues: { ":r": r.rev },
      },
    };
  return {
    Delete: {
      TableName,
      Key: { pk: r.pk, sk: r.sk },
      ConditionExpression: "rev = :r",
      ExpressionAttributeValues: { ":r": r.rev },
    },
  };
}
export async function write(
  pk: string,
  action: string,
  name: string,
  ...ops: Op[]
) {
  const time = Date.now();
  const TransactItems = [
    ...ops,
    put(pk, "A#" + time + "#" + crypto.randomUUID(), { time, action, name }),
  ];
  if (local) await db.transactWrite({ TransactItems });
  else await fenced(db, TransactItems);
}
export async function retry<T>(fn: () => Promise<T>) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e: any) {
      if (i >= 6 || e.name !== "TransactionCanceledException") throw e;
      await new Promise((r) => setTimeout(r, Math.random() * 30 * 2 ** i));
    }
  }
}
