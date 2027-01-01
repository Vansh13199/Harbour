// Read terraform show -json on stdin. Never echo plan values (they include secrets).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const plan = JSON.parse(readFileSync(0, "utf8"));
const resources = plan.resource_changes.filter((x) => {
  if (x.change.actions.includes("forget")) {
    assert.ok(
      [
        "aws_dynamodb_table.control",
        "aws_dynamodb_table_item.initial",
      ].includes(x.address),
    );
    assert.deepEqual(x.change.actions, ["forget"]);
    return false;
  }
  return x.mode === "managed";
});
const all = (type, n) => {
  const matches = resources.filter((x) => x.type === "aws_" + type);
  assert.equal(matches.length, n, type);
  return matches.map((x) => x.change.after);
};
for (const r of resources) {
  assert.doesNotMatch(
    r.type,
    /^aws_(instance|ecs_|lambda_|sqs_|nat_gateway|lb($|_)|cognito_|autoscaling_|launch_template)/,
  );
  assert.ok(
    !r.change.actions.includes("delete"),
    "Review unexpected replacements",
  );
}
for (const app of all("amplify_app", 2)) {
  assert.equal(app.platform, "WEB_COMPUTE");
  assert.equal(app.enable_auto_branch_creation, false);
  const { applications } = JSON.parse(app.custom_headers);
  const web = applications.find((entry) => entry.appRoot === "apps/web");
  const api = web.customHeaders.find((entry) => entry.pattern === "/api/**");
  const cache = api.headers.find((header) => header.key === "Cache-Control");
  assert.match(cache.value, /no-store/);
}
const branches = all("amplify_branch", 2);
assert.deepEqual(branches.map((r) => r.region).sort(), [
  "ap-south-1",
  "ap-southeast-1",
]);
for (const branch of branches) {
  assert.equal(branch.enable_auto_build, false);
  assert.equal(branch.enable_pull_request_preview, false);
  // The provider defers the entire environment map until origin IDs exist.
  assert.equal(
    branch.stage,
    plan.variables.stage.value === "production" ? "PRODUCTION" : "DEVELOPMENT",
  );
}
for (const role of resources.filter(
  (r) => r.type === "aws_iam_role_policy" && r.name === "ssr",
)) {
  const grants = JSON.parse(role.change.after.policy).Statement;
  const permits = (action) =>
    grants.filter((g) => [g.Action].flat().includes(action));
  const mail = permits("ses:SendEmail");
  assert.equal(mail.length, 1);
  const sender = plan.variables.email_from.value;
  const prefix = `arn:aws:ses:ap-south-1:${plan.variables.account_id.value}:`;
  const config = plan.variables.ses_configuration_set.value;
  assert.equal(mail[0].Condition.StringEquals["ses:FromAddress"], sender);
  assert.deepEqual(
    [mail[0].Resource].flat().sort(),
    [
      prefix + "identity/" + sender,
      ...(config ? [prefix + "configuration-set/" + config] : []),
    ].sort(),
  );
  for (const action of [
    "dynamodb:DeleteItem",
    "dynamodb:Scan",
    "dynamodb:UpdateItem",
    "s3:DeleteObjectVersion",
  ])
    assert.equal(permits(action).length, 0, action);
  const [put] = permits("dynamodb:PutItem");
  const [fence] = permits("dynamodb:ConditionCheckItem");
  assert.deepEqual(
    put.Condition["ForAllValues:StringNotEquals"]["dynamodb:LeadingKeys"],
    ["CONTROL", "HISTORY", "MIGRATION"],
  );
  assert.deepEqual(
    fence.Condition["ForAllValues:StringEquals"]["dynamodb:LeadingKeys"],
    ["CONTROL"],
  );
  assert.equal(put.Resource, fence.Resource);
  assert.ok(
    put.Resource.endsWith(":table/harbor-" + plan.variables.stage.value),
  );
  assert.doesNotMatch(role.change.after.policy, /-control"/);
}
for (const block of all("s3_bucket_public_access_block", 2))
  for (const name of [
    "block_public_acls",
    "ignore_public_acls",
    "block_public_policy",
    "restrict_public_buckets",
  ])
    assert.equal(block[name], true);
for (const v of all("s3_bucket_versioning", 2))
  assert.equal(v.versioning_configuration[0].status, "Enabled");
for (const b of all("s3_bucket_server_side_encryption_configuration", 2))
  assert.equal(
    b.rule[0].apply_server_side_encryption_by_default[0].sse_algorithm,
    "AES256",
  );
for (const r of all("s3_bucket_replication_configuration", 2)) {
  const rule = r.rule[0];
  assert.equal(rule.status, "Enabled");
  assert.equal(rule.delete_marker_replication[0].status, "Enabled");
  assert.equal(rule.destination[0].metrics[0].status, "Enabled");
  assert.equal(
    rule.source_selection_criteria[0].replica_modifications[0].status,
    "Enabled",
  );
  assert.equal(rule.destination[0].storage_class, "STANDARD");
}
const tables = all("dynamodb_table", 1);
assert.equal(
  tables.find((t) => t.stream_enabled)?.replica[0].region_name,
  "ap-southeast-1",
);
assert.ok(tables.every((t) => t.point_in_time_recovery[0].enabled));
assert.ok(tables.every((t) => t.billing_mode === "PAY_PER_REQUEST"));
if (branches.every((b) => b.stage === "PRODUCTION"))
  assert.ok(tables.every((t) => t.deletion_protection_enabled));
assert.ok(!resources.some((r) => r.type.startsWith("aws_cloudfront")));
for (const cors of all("s3_bucket_cors_configuration", 2)) {
  const origins = cors.cors_rule?.[0]?.allowed_origins;
  if (origins?.every(Boolean)) {
    const custom = "https://harbour.dev-vansh.in";
    const production = plan.variables.stage.value === "production";
    assert.equal(origins.includes(custom), production);
    const regional = origins.filter((origin) => origin !== custom);
    assert.equal(new Set(regional).size, 2);
    for (const origin of regional)
      assert.match(origin, /^https:\/\/main\.[a-z0-9]+\.amplifyapp\.com$/);
  }
}
const enabled = process.argv.includes("--schedules-enabled");
assert.equal(String(plan.variables.enable_schedules.value), String(enabled));
for (const job of all("scheduler_schedule", 2))
  assert.equal(job.state, enabled ? "ENABLED" : "DISABLED", job.name);
all("sfn_state_machine", 2);
all("cloudwatch_metric_alarm", 2);
all("guardduty_malware_protection_plan", 2);
all("apigatewayv2_api", 0);
console.log(
  `${resources.length} resources checked. Regional plan assertions passed.`,
);
