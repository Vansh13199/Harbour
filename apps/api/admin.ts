import { Router } from "express";
import { CloudWatch } from "@aws-sdk/client-cloudwatch";
import { CostExplorer } from "@aws-sdk/client-cost-explorer";
import { DynamoDB } from "@aws-sdk/client-dynamodb";
import { S3 } from "@aws-sdk/client-s3";
import {
  check,
  local,
  env,
  primary,
  recovery,
  region,
} from "../../packages/shared/config";
import { control, TableName, state } from "../../packages/database/fence";
import { rows } from "../../packages/database";
import { drills, probes, simulate } from "./regional";

const bucket = (id: string) => `${env.TABLE}-${env.ACCOUNT_ID}-${id}`;
async function telemetry(source: string, target: string) {
  const options = {
    region: source,
    maxAttempts: 1,
    requestHandler: { requestTimeout: 3500, throwOnRequestTimeout: true },
  };
  const destination = new CloudWatch({ ...options, region: target });
  const s3 = new S3(options),
    cw = new CloudWatch(options),
    ddb = new DynamoDB(options);
  const dimensions = {
    SourceBucket: bucket(source),
    DestinationBucket: bucket(target),
    RuleId: "mirror",
  };
  const metric = async (
    name: string,
    dims: Record<string, string>,
    service = "S3",
    stat: "Maximum" | "Sum" = "Maximum",
  ) => {
    const result = await (
      name === "OperationsPendingReplication" ? destination : cw
    )
      .getMetricStatistics({
        Namespace: "AWS/" + service,
        MetricName: name,
        Dimensions: Object.entries(dims).map(([Name, Value]) => ({
          Name,
          Value,
        })),
        Period: 300,
        Statistics: [stat],
        StartTime: new Date(Date.now() - 1800000),
        EndTime: new Date(),
      })
      .catch(() => null);
    const sample = result?.Datapoints?.sort(
      (a, b) => Number(b.Timestamp) - Number(a.Timestamp),
    )[0];
    return sample ? { value: sample[stat], at: sample.Timestamp } : null;
  };
  const [rule, table, lag, backlog, failed, latency, uploaded, downloaded] =
    await Promise.all([
      s3.getBucketReplication({ Bucket: bucket(source) }).catch(() => null),
      ddb.describeTable({ TableName: env.TABLE }).catch(() => null),
      new CloudWatch({ ...options, region: target })
        .getMetricStatistics({
          Namespace: "AWS/S3",
          MetricName: "ReplicationLatency",
          Dimensions: Object.entries(dimensions).map(([Name, Value]) => ({
            Name,
            Value,
          })),
          Period: 300,
          Statistics: ["Maximum"],
          StartTime: new Date(Date.now() - 1800000),
          EndTime: new Date(),
        })
        .then(
          (r) =>
            r.Datapoints?.sort(
              (a, b) => Number(b.Timestamp) - Number(a.Timestamp),
            )[0] ?? null,
        )
        .catch(() => null),
      metric("OperationsPendingReplication", dimensions),
      metric("OperationsFailedReplication", dimensions, "S3", "Sum"),
      metric(
        "ReplicationLatency",
        { TableName: env.TABLE!, ReceivingRegion: target },
        "DynamoDB",
      ),
      metric(
        "BytesUploaded",
        { BucketName: bucket(source), FilterId: "all" },
        "S3",
        "Sum",
      ),
      metric(
        "BytesDownloaded",
        { BucketName: bucket(source), FilterId: "all" },
        "S3",
        "Sum",
      ),
    ]);
  return {
    source,
    target,
    S3:
      rule?.ReplicationConfiguration?.Rules?.find((r) => r.ID === "mirror")
        ?.Status ?? "unknown",
    lagSeconds: lag?.Maximum ?? null,
    sampledAt: lag?.Timestamp,
    backlog,
    failed,
    DynamoDB: table?.Table?.TableStatus ?? "unknown",
    replica:
      table?.Table?.Replicas?.find((x) => x.RegionName === target)
        ?.ReplicaStatus ?? "unknown",
    lagMs: latency,
    uploaded,
    downloaded,
  };
}
let cost: { until: number; usd?: string } | undefined;
async function costs() {
  if (cost && cost.until > Date.now()) return cost.usd;
  const End = new Date().toISOString().slice(0, 10),
    Start = End.slice(0, 8) + "01";
  if (End === Start) return null;
  const result = await new CostExplorer({
    region: "us-east-1",
  }).getCostAndUsage({
    TimePeriod: { Start, End },
    Granularity: "MONTHLY",
    Metrics: ["UnblendedCost"],
    Filter: { Tags: { Key: "Project", Values: [env.TABLE!] } },
  });
  cost = {
    until: Date.now() + 3600000,
    usd: result.ResultsByTime?.[0]?.Total?.UnblendedCost?.Amount,
  };
  return cost.usd;
}
export const admin = Router();
admin.use("/admin", (_req, res, next) => {
  check(res.locals.user.admin, 403, "Admin required");
  next();
});
admin.get("/admin", async (_req, res) => {
  if (local) {
    res.json({
      Source: "Local process only. AWS metrics unavailable.",
      "Uptime seconds": Math.floor(process.uptime()),
      "Resident bytes": process.memoryUsage().rss,
      "CPU time (µs)": process.cpuUsage(),
    });
    return;
  }
  const [health, writer, outbound, inbound, events, alerts, usd] =
    await Promise.all([
      probes(),
      state(),
      telemetry(primary, recovery),
      telemetry(recovery, primary),
      control.query({
        TableName,
        KeyConditionExpression: "pk=:p",
        ExpressionAttributeValues: { ":p": "HISTORY" },
        Limit: 20,
        ScanIndexForward: false,
      }),
      rows("OPS", "INTEGRITY#"),
      costs().catch(() => null),
    ]);
  res.json({
    "Active serving region": region,
    Writer: writer.writer,
    "Automatic failover armed": Boolean(writer.armedAt),
    "Regional health": health,
    "Replication · Mumbai → Singapore": outbound,
    "Replication · Singapore → Mumbai": inbound,
    "Last verified Mumbai probe in Singapore": writer.probeAt
      ? new Date(writer.probeAt)
      : null,
    "Failover history · RTO and sampled RPO (ms)": events.Items?.map((x) => ({
      ...x,
      detected: new Date(x.detected),
      activated: new Date(x.activated),
    })),
    "Integrity failures": alerts.slice(-10),
    "Tagged cost USD through yesterday": usd,
    canSimulate: drills && Boolean(writer.armedAt) && writer.writer === primary,
  });
});
admin.post("/admin/stop", () => check(false, 403));
admin.post("/admin/simulate", async (req, res) => {
  check(drills && req.body.confirm === "SIMULATE", 403);
  check(
    (await probes()).every((p) => p.healthy),
    409,
    "Both regions must be healthy",
  );
  await simulate(res.locals.user.pk);
  res.json({ queued: true });
});
