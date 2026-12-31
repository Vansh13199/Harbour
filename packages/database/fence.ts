import { DynamoDB } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocument,
  TransactWriteCommandInput,
} from "@aws-sdk/lib-dynamodb";
import {
  check,
  config,
  env,
  local,
  primary,
  recovery,
  region,
} from "../shared/config";

type Operation = NonNullable<
  TransactWriteCommandInput["TransactItems"]
>[number];
export const control = DynamoDBDocument.from(
  new DynamoDB({
    ...config,
    region: recovery,
    maxAttempts: 2,
    endpoint: local ? env.DYNAMO_ENDPOINT : undefined,
  }),
  { marshallOptions: { removeUndefinedValues: true } },
);
export const TableName = env.CONTROL!,
  Key = { pk: "CONTROL", sk: "STATE" };
export async function state() {
  const row = (await control.get({ TableName, Key, ConsistentRead: true }))
    .Item;
  check(
    row && [primary, recovery].includes(row.writer),
    503,
    "Writer unavailable",
  );
  return row;
}
export async function admitted() {
  if (local) return;
  const s = await state();
  check(
    !s.frozen && s.writer === region,
    503,
    "Regional transition in progress",
  );
}

// The arbiter is deliberately NOT replicated. A Mumbai transaction holds an
// exclusive ticket per touched item until its outcome is known. Never expire
// an ambiguous ticket: the original transaction might still commit.
export async function fenced(
  db: DynamoDBDocument,
  ops: Operation[],
  writer = region,
) {
  const condition = {
    ConditionCheck: {
      TableName,
      Key,
      ConditionExpression: "writer = :w AND frozen = :f",
      ExpressionAttributeValues: { ":w": writer, ":f": false },
    },
  };
  const ClientRequestToken = crypto.randomUUID();
  if (writer === recovery)
    return control.transactWrite({
      ClientRequestToken,
      TransactItems: [condition, ...ops],
    });
  check(writer === primary, 503);
  const items = ops.map((op) => {
    const item = op.Put!.Item!;
    return {
      key: { pk: "PENDING", sk: JSON.stringify([item.pk, item.sk]) },
      rev: item.rev,
      ttl: item.ttl,
    };
  });
  const time = Date.now();
  await control.transactWrite({
    ClientRequestToken: crypto.randomUUID(),
    TransactItems: [
      condition,
      ...items.map(({ key, rev }) => ({
        Update: {
          TableName,
          Key: key,
          ConditionExpression: "attribute_not_exists(ticket)",
          UpdateExpression: "SET ticket=:t, proposed=:r, started=:s",
          ExpressionAttributeValues: {
            ":t": ClientRequestToken,
            ":r": rev,
            ":s": time,
          },
        },
      })),
    ],
  });
  const release = (success: boolean) =>
    control.transactWrite({
      ClientRequestToken: crypto.randomUUID(),
      TransactItems: items.map(({ key, rev, ttl }) => ({
        Update: {
          TableName,
          Key: key,
          ConditionExpression: "ticket=:t",
          UpdateExpression:
            (success ? "SET expected=:r, expiresAt=:x, committed=:c " : "") +
            "REMOVE ticket, proposed, started",
          ExpressionAttributeValues: {
            ":t": ClientRequestToken,
            ...(success ? { ":r": rev, ":x": ttl ?? 0, ":c": time } : {}),
          },
        },
      })),
    });
  try {
    await db.transactWrite({ ClientRequestToken, TransactItems: ops });
  } catch (e: any) {
    if (e.name === "TransactionCanceledException") await release(false);
    throw e;
  }
  await release(true);
}

// Read back the exact latest revision in Singapore. Superseding writes take
// the same ticket and invalidate the conditional delete below.
export async function drainPage(limit = 64, table = env.TABLE!) {
  const page = await control.query({
    TableName,
    ConsistentRead: true,
    KeyConditionExpression: "pk=:p",
    ExpressionAttributeValues: { ":p": "PENDING" },
    Limit: limit,
  });
  const remaining = await Promise.all(
    (page.Items || []).map(async (row) => {
      if (row.ticket) return true;
      if (row.expected) {
        const [pk, sk] = JSON.parse(row.sk);
        const actual = (
          await control.get({
            TableName: table,
            Key: { pk, sk },
            ConsistentRead: true,
          })
        ).Item;
        if (
          actual?.rev !== row.expected &&
          !(!actual && row.expiresAt && row.expiresAt * 1000 < Date.now())
        )
          return true;
      }
      try {
        await control.delete({
          TableName,
          Key: { pk: row.pk, sk: row.sk },
          ConditionExpression:
            "attribute_not_exists(ticket) AND " +
            (row.expected ? "expected=:r" : "attribute_not_exists(expected)"),
          ExpressionAttributeValues: row.expected
            ? { ":r": row.expected }
            : undefined,
        });
      } catch (e: any) {
        if (e.name !== "ConditionalCheckFailedException") throw e;
        return true;
      }
      return false;
    }),
  );
  const blocked = remaining.some(Boolean);
  return { clear: !page.LastEvaluatedKey && !blocked, blocked };
}
export async function drain(limit = 64, table = env.TABLE!) {
  return (await drainPage(limit, table)).clear;
}
