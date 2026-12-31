// Offline, 30-day, pay-as-you-go estimate for ONE Mumbai-active environment.
// Pass a JSON file with any changed workload assumptions. See docs/costs.md.
import { readFileSync } from "node:fs";

const load = {
  retainedGB: 50,
  newGB: 5,
  uploads: 1000,
  downloadsGB: 20,
  userRequests: 100000,
  userSSR: 40000,
  appGB: 2,
  buildMinutes: 40,
  hostedGB: 2,
  meanGBSeconds: 0.25,
  kvsOperations: 10,
  writeUnits: 2000000,
  readUnits: 2000000,
  databaseGB: 2,
  s3PutRequests: 50000,
  s3GetRequests: 100000,
  paidMetrics: 40,
  overheadUSD: 2,
};
if (process.argv[2]) {
  const input = JSON.parse(readFileSync(process.argv[2], "utf8"));
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(load, key) || !Number.isFinite(value) || value < 0)
      throw Error("Invalid workload: " + key);
    load[key] = value;
  }
}
if (load.userSSR > load.userRequests)
  throw Error("SSR exceeds total user requests");
const tick = 30 * 24 * 60,
  maintenance = tick / 5;
const edge = load.userRequests + tick + maintenance;
const compute = load.userSSR + 4 * tick + maintenance;
const costs = {
  "S3 Standard": 2 * load.retainedGB * 0.025,
  "S3 requests (allowance)":
    (load.s3PutRequests * 0.005) / 1000 + (load.s3GetRequests * 0.0004) / 1000,
  "S3 CRR transfer": load.newGB * 0.086,
  "S3 download egress": load.downloadsGB * 0.1093,
  "Malware scans":
    load.newGB * (0.1125 + 0.135) +
    ((load.uploads + maintenance) * (0.271 + 0.323)) / 1000,
  "DynamoDB requests": (load.writeUnits * 0.71 + load.readUnits * 0.1425) / 1e6,
  "DynamoDB storage and PITR": load.databaseGB * (0.285 + 0.228),
  "Amplify compute": compute * (0.3 / 1e6 + load.meanGBSeconds * 0.0000555556),
  "Amplify build, hosting and delivery":
    load.buildMinutes * 0.01 + load.hostedGB * 0.023 + load.appGB * 0.15,
  "HTTP APIs": ((edge + tick) * 1.05 + 2 * tick * 1.25) / 1e6,
  "CloudFront, function and KVS":
    (edge * (1.2 + 0.1 + 0.03)) / 1e6 +
    load.appGB * 0.109 +
    load.kvsOperations * 0.001,
  "Scheduler and Step Functions": (tick + maintenance) * (1 / 1e6 + 0.000025),
  "CloudWatch metrics and alarms": load.paidMetrics * 0.3 + 2 * 0.1,
  "Other services (allowance)": load.overheadUSD,
};
for (const [name, usd] of Object.entries(costs))
  console.log(name.padEnd(38), usd.toFixed(2));
console.log(
  "Monthly total USD".padEnd(38),
  Object.values(costs)
    .reduce((a, b) => a + b, 0)
    .toFixed(2),
);
