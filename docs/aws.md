# AWS deployment review

**Stop before provisioning.** No AWS deployment, live account plan, GitHub dispatch or paid test has run. [Costs](costs.md) cover one sample workload. Obtain explicit approval for billable resources and for each environment after reviewing the real account plan. The offline plans are disposable fixtures.

## Reproduce local checks

Run from the project root in Bash with Node 24, pnpm 11.1.2, and Terraform 1.13.5. Use a local `.env`, DynamoDB Local and MinIO as in the [README](../README.md). Leave the host shell in local mode; scope the build overrides to just the build command.

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm audit
pnpm test
pnpm build
MODE=aws AWS_COMMIT_ID=offline-test pnpm exec next build apps/web
node scripts/ssr-smoke.mjs
node scripts/estimate-cost.mjs
```

The second build replaces the host Next output with the production API adapter. The smoke script starts it on loopback with **local** storage. Run `pnpm build` again for the standalone proxy build. Compose has a separate image. For the full browser suite see the [Windows launcher](../scripts/local.ps1) or [validation workflow](../.github/workflows/ci.yml).

Use a clean checkout without existing state, backend configuration or `TF_VAR_*` overrides. `init` downloads the locked AWS provider (6.75.0). The fixture selects dummy credentials, skips provider account discovery and disables refresh. `-refresh=false` alone does not make an arbitrary Terraform configuration offline.

```bash
set -euo pipefail
mkdir -p .local
cd infrastructure/terraform
terraform fmt -check -recursive
terraform init -backend=false
terraform validate
for stage in staging production; do
  plan="../../.local/$stage.plan"
  terraform plan -refresh=false -input=false -var-file=example.tfvars.fixture \
    -var="stage=$stage" -var=drills=true -out="$plan"
  terraform show -json "$plan" | node ../../scripts/check-plan.mjs
  terraform show -no-color "$plan" > "../../.local/$stage-plan.txt"
done
```

| Empty-state plan | Add | Change | Destroy | Differences |
| --- | ---: | ---: | ---: | --- |
| `.local/staging.plan` | 68 | 0 | 0 | Optional staging simulation enabled for this test |
| `.local/production.plan` | 68 | 0 | 0 | Simulation disabled by stage; DynamoDB deletion protection enabled |

Each also has a readable `*-plan.txt` in `.local/`. The checks inspect managed resource types, replication, public access blocks, compute, routing, alarms, schedules and Mumbai write permissions. The Singapore policy depends on a generated KVS ARN and the branch settings depend on origin IDs. Validate the resolved values and effective permissions in staging. **Never apply a fixture plan.** Binary plans, JSON exports and state can contain plaintext secrets even when text output is redacted. Keep them out of source control and CI logs.

## Prerequisites for a live plan

1. Use distinct staging and production accounts or isolated state and names. Review data residency for India and Singapore, account IDs, quotas, service availability, budgets and alert delivery. This configuration assumes an empty deployment. It does not migrate an older stack, accounts or local data. If resources already exist, inventory, back up and plan imports or a separate migration before proceeding.
2. Configure an organization-approved encrypted, versioned and locked remote backend with separate state keys **before** initializing a live working directory. The checked-in root defaults to local state for offline validation. Protect both read and write access. Use short-lived credentials and verify the account and role. Never use `offline=true` with real state.
3. Provide `stage` and `account_id`. By default Harbor uses its AWS-assigned CloudFront HTTPS address, with CloudFront's default certificate and security policy. For a custom hostname, supply `domain`, `zone_id` (existing public Route 53 zone) and `certificate_arn` (issued **us-east-1** ACM certificate covering that domain) together. `domain` has no scheme or path. The regional bucket names include stage, account and region.
4. Install the [AWS Amplify GitHub App](https://docs.aws.amazon.com/amplify/hosting/userguide/setting-up-GitHub-access.html) for the selected repository in **each** region. Supply `github_repo`. Prefer connecting the two apps via the AWS SDK with a temporary GitHub token and importing their IDs into the corresponding `module.region["<region>"].aws_amplify_app.web` resources. Then omit `github_token` and revoke the temporary token. For new apps created directly in Terraform, provide `github_token` through restricted inputs and protect all state versions. Both branches are `main`, with automatic builds and previews off.
5. Verify the exact `email_from` address as an SES identity in **both** regions. Confirm sending quotas and sandbox restrictions. Set `admins` to approved, normalized email addresses. Keep `drills=false` except for an approved staging exercise.
6. Inject independent high-entropy `origin_token` and `tick_token` values (at least 40 characters) via protected Terraform inputs. The distribution and EventBridge connection use the originals; only digests enter the app configuration. Restrict access to distribution configuration, connection credentials, state and plans. Rotate with a coordinated build and origin change window. Never expose credentials in `NEXT_PUBLIC_*`.
7. Review a new plan with real variables, refresh and the chosen state. Inspect every replacement, scoped runtime and replication role, bucket lifecycle, global replicas, schedules, certificate, alias and deletion protection. Preserve `CONTROL/STATE` and `active-region`; Terraform ignores their changing runtime values. Stop for explicit approval of the plan and [budget](costs.md). There is no automatic infrastructure apply.

## Application release after separate infrastructure approval

`amplify.yml` runs the monorepo build from the root using Node 22, the locked pnpm version, hoisted modules and `apps/web/.next`. `scripts/amplify-env.mjs` writes an allowlist of branch settings to the server build. The compute role supplies SDK credentials. Validate the Amplify build image, runtime support, monorepo tracing and service role trust in staging.

- Protect GitHub environments `staging` and `production` with reviewers and `main` restrictions. Set `AMPLIFY_RELEASE_ROLE_ARN`, `MUMBAI_APP`, `SINGAPORE_APP`, `MUMBAI_URL` and `SINGAPORE_URL`. Use Terraform `apps` IDs and prepend `https://` to each `origins` hostname. Scope OIDC trust to this repository/environment and permit only the required Amplify `StartJob`/`GetJob` operations for these apps and branches.
- [Release](../.github/workflows/release.yml) requires a manual dispatch on `main`, the designated environment, `AUTHORIZE_AMPLIFY_RELEASE` and successful push CI on that SHA. It builds Singapore then Mumbai, verifies each job's commit and probes its regional health endpoint. Each release incurs build charges. Freeze merges during release. If the second job fails, the apps may run different revisions. Use a compatible revert on `main`, repeat CI and re-release both under approval. Do not destroy storage or reset the writer to roll back code.
- Schedules and DNS are created with infrastructure, before app builds. Initial failures are expected. Do not onboard users until both origins and public health are green, the controller has armed, the active writer is Mumbai, the probe has replicated and both jobs have succeeded. A first deployment can otherwise appear healthy at just one origin.

## Staging acceptance and monitoring

- Check TLS and all seven method routes through CloudFront → regional HTTP API → Amplify. Test headers, authorization, query strings, redirects, `OPTIONS`, stale edges and rejected direct-origin protected calls. Alternate two accounts, expired sessions and public links through the same edge; verify private/no-store and absence of cached successes and errors. Validate rate limits across multiple SSR instances; current limits are per process.
- Confirm SSR role boundaries and SigV4A KVS access, SES confirmation in each region, GuardDuty scanning and replica tags. Test clean, blocked, missing and pending results. Verify origin-specific S3 CORS, 8 MiB multipart transfer, range verification and recovery after a lost completion response. Compare SHA-256, quota and retained versions in both directions. Review [S3 replication behavior](https://docs.aws.amazon.com/AmazonS3/latest/userguide/replication-what-is-isnot-replicated.html).
- The admin view polls every 15 seconds while open. It displays regional probes, serving region, writer, readiness, CloudWatch S3 pending/failed operations, lag in seconds, transfer bytes, DynamoDB replica states and lag in ms, integrity failures and the last 20 transitions. Metrics are the latest available five-minute samples over 30 minutes. Missing data is unknown. Transfer totals include internal reads and previews. Local admins see process metrics only.
- Activate the `Project` cost allocation tag and Cost Explorer if appropriate. The tagged estimate runs through yesterday, can lag or omit untagged items, and caches successful results for one hour per warm process. Requests can cost money. Set budgets independently.
- Route the two missing-success CloudWatch alarms to an approved notification destination; the template has no paging target. Monitor Step Functions failures, API errors and timeouts, replication failures/backlog, control-table pending tickets and stale probes externally. If writer admission is frozen, the dashboard can be unavailable too. Set log retention, access auditing, abuse controls and independent monitoring before production.
- Run the [staging drill and failback](recovery.md), then separately validate a realistic service/AZ impairment, replica delays and restoration from backups. Record end-to-end measurements against agreed objectives and obtain separate production approval.
