import { AsyncLocalStorage } from "node:async_hooks";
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

export const TableName = env.TABLE!,
  Key = { pk: "CONTROL", sk: "STATE" };
export const control = DynamoDBDocument.from(
  new DynamoDB({
    ...config,
    endpoint: local ? env.DYNAMO_ENDPOINT : undefined,
  }),
  { marshallOptions: { removeUndefinedValues: true } },
);
export const admission = new AsyncLocalStorage<number>();

export async function state(db = control, table = TableName) {
  const row = (await db.get({ TableName: table, Key, ConsistentRead: true }))
    .Item;
  check(
    row &&
      [primary, recovery].includes(row.writer) &&
      Number.isSafeInteger(row.epoch) &&
      row.epoch > 0 &&
      typeof row.frozen === "boolean",
    503,
    "Writer unavailable",
  );
  return row;
}
export async function admitted() {
  if (local) return;
  const current = await state();
  check(
    !current.frozen && current.writer === region,
    503,
    "Regional transition in progress",
  );
  return current;
}
export async function fenced(
  db: DynamoDBDocument,
  ops: NonNullable<TransactWriteCommandInput["TransactItems"]>,
  writer = region,
  epoch = admission.getStore(),
  table = TableName,
) {
  check(
    Number.isSafeInteger(epoch) && !!epoch && epoch > 0,
    503,
    "Missing writer admission",
  );
  check(
    ops.every(
      (op) =>
        op.Put?.TableName === table &&
        !["CONTROL", "HISTORY", "MIGRATION"].includes(op.Put?.Item?.pk),
    ),
    403,
  );
  return db.transactWrite({
    ClientRequestToken: crypto.randomUUID(),
    TransactItems: [
      {
        ConditionCheck: {
          TableName: table,
          Key,
          ConditionExpression: "writer=:w AND frozen=:no AND epoch=:epoch",
          ExpressionAttributeValues: {
            ":w": writer,
            ":no": false,
            ":epoch": epoch,
          },
        },
      },
      ...ops,
    ],
  });
}
