# AWS deployment review

The 2027-01-01 production release deployed application commit `2ee4719` to both regions with manual writer promotion. The initial HTTP 301 failures cleared once the API routes were deployed. Both jobs succeeded on schedule and their alarms returned to OK. Verify current state before operating. Keep `enable_schedules=true` in the production inputs while both jobs are required. The default is disabled for new installations. Never forward the scheduler credential to a redirect.

## Reproduce local checks

Run from the project root in Bash with Node 24, pnpm 11.1.2, and Terraform 1.13.5. Use a local `.env`, DynamoDB Local and MinIO as in the [README](../README.md). Leave the host shell in local mode; scope the build overrides to just the build command.

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm audit
pnpm test
# Requires Python with boto3 for the migration checks
python tests/test_migrate_control.py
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
    -var="stage=$stage" -out="$plan"
  terraform show -json "$plan" | node ../../scripts/check-plan.mjs
  terraform show -no-color "$plan" > "../../.local/$stage-plan.txt"
  terraform plan -refresh=false -input=false -var-file=example.tfvars.fixture \
    -var="stage=$stage" -var=enable_schedules=true -out="$plan.enabled"
  terraform show -json "$plan.enabled" | node ../../scripts/check-plan.mjs --schedules-enabled
done
```

| Empty-state plan | Add | Change | Destroy | Differences |
| --- | ---: | ---: | ---: | --- |
| Staging | 52 | 0 | 0 | Manual writer fence |
| Production | 52 | 0 | 0 | DynamoDB deletion protection enabled |

Each also has a readable `*-plan.txt` in `.local/`. The checks inspect managed resource types, replication, public access blocks, compute, routing, alarms, schedules and Mumbai write permissions. Branch settings depend on generated origin IDs. Validate the resolved values and effective permissions in staging. **Never apply a fixture plan.** Binary plans, JSON exports and state can contain plaintext secrets even when text output is redacted. Keep them out of source control and CI logs.

## Prerequisites for a live plan

1. Use distinct staging and production accounts or isolated state and names. Review data residency for India and Singapore, account IDs, quotas, service availability, budgets and alert delivery. This configuration assumes an empty deployment. It does not migrate an older stack, accounts or local data. If resources already exist, inventory, back up and plan imports or a separate migration before proceeding. Keep the repository URL in the same lowercase form that Amplify returns to avoid a spurious configuration change.
2. Configure an organization-approved encrypted, versioned and locked remote backend with separate state keys **before** initializing a live working directory. The checked-in root defaults to local state for offline validation. Protect both read and write access. Use short-lived credentials and verify the account and role. Never use `offline=true` with real state.
3. Provide `stage` and `account_id`. Keep both direct Amplify origins for controller checks. Terraform outputs Mumbai as `url`. The public production entry point is [harbour.dev-vansh.in](https://harbour.dev-vansh.in). Both production buckets allow this exact browser origin.
4. Verify repository access for both Amplify apps. Keep `github_token` unset for connected apps. Check linked deploy keys before revoking a temporary token. If GitHub lists keys for deletion, arrange independent repository access and verify both builds before revoking, or explicitly approve the interruption. Both main branches have automatic builds disabled.
5. Verify the exact `email_from` address in Mumbai SES. Both compute roles send through ap-south-1, including after a writer promotion. Singapore SES is unused. Set `admins` to approved, normalized email addresses. Set `ses_configuration_set` to the default configuration set on the Mumbai sender when present. Otherwise SES may reject the verification send even though the identity is verified.
6. Supply independent high-entropy `origin_token` and `tick_token` values of at least 40 characters. Protect the derived relay signing key, scheduler connection, branch configuration, plans and state. Rotate both regions together. Never expose these values through `NEXT_PUBLIC_*`.
7. Review the refreshed plan against the correct remote state. Preserve `CONTROL/STATE`. Review replacements, IAM, replication, lifecycle rules, schedules, deletion protection and budget. Obtain explicit approval before applying. Use the [migration and promotion guide](recovery.md) before changing the legacy roles. The removed blocks detach the old table and item without destruction.

## Application release after separate infrastructure approval

`amplify.yml` runs the monorepo build from the root using Node 22, the locked pnpm version, hoisted modules and `apps/web/.next`. `scripts/amplify-env.mjs` writes an allowlist of branch settings to the server build. The compute role supplies SDK credentials. Validate the Amplify build image, runtime support, monorepo tracing and service role trust in staging.

- Protect GitHub environments `staging` and `production` with reviewers and `main` restrictions. Set `AMPLIFY_RELEASE_ROLE_ARN`, `MUMBAI_APP`, `SINGAPORE_APP`, `MUMBAI_URL` and `SINGAPORE_URL`. Use Terraform `apps` IDs and prepend `https://` to each `origins` hostname. Scope OIDC trust to this repository/environment and permit only the required Amplify `StartJob`/`GetJob` operations for these apps and branches.
- [Release](../.github/workflows/release.yml) requires a manual dispatch on `main`, the designated environment, `AUTHORIZE_AMPLIFY_RELEASE` and successful push CI on that SHA. It builds Singapore then Mumbai, verifies each job's commit and probes its regional health endpoint. Each release incurs build charges. Freeze merges during release. If the second job fails, the apps may run different revisions. Use a compatible revert on `main`, repeat CI and re-release both under approval. Do not destroy storage or reset the writer to roll back code.

### Cloudflare entry point

The Worker is deployed separately from Amplify. Confirm the target account with `pnpm dlx wrangler@4.177.0 whoami`. Run `pnpm exec tsx --test tests/router.test.ts` and `pnpm dlx wrangler@4.177.0 deploy --dry-run --config infrastructure/cloudflare/wrangler.jsonc`. With release approval, repeat without `--dry-run`. The custom domain is managed by the Worker. Keep regional health probes and Step Functions pointed directly at Amplify. Check HTTPS, static assets, API no-store headers, the returned region, and S3 PUT and GET preflights. If needed, roll back to the last working Worker version or use the direct regional URLs.

### Schedule activation

The default `enable_schedules=false` creates disabled schedules. **Applying the default to an existing enabled environment would stop both jobs.** Check the intended value on every live plan. Pausing stops writer monitoring and maintenance, including reconciliation and trash cleanup. Missing-success alarms remain active.

1. After an approved release, check both `/api/health` endpoints for HTTP 200, the expected region and fresh timestamps. Check Mumbai `/api/health?active=1` while it is the writer.
2. In approved staging, confirm unauthenticated POST requests to Singapore `/api/internal/tick` and `/api/internal/maintenance` return application HTTP 403 without redirects. Confirm both builds have the correct secrets and the scheduler connection matches.
3. Review a separate plan with `enable_schedules=true` and obtain approval. The tick endpoint checks health only. It cannot promote a writer. Verify both workflows succeed, the alarms clear, the expected writer remains active and the probe replicates before onboarding.

## Staging acceptance and monitoring

- Test both regional HTTPS origins and the non-writer relay. Verify authorization, query strings, header forwarding, loop prevention, timeouts, cache isolation and private/no-store responses using two accounts and expired sessions. Rate limits are per process.
- Confirm SSR role boundaries, Mumbai SES confirmation from each app, GuardDuty scanning and replica tags. Test clean, blocked, missing and pending results. Verify origin-specific S3 CORS, 8 MiB multipart transfer, range verification and recovery after a lost completion response. Compare SHA-256, quota and retained versions in both directions. Review [S3 replication behavior](https://docs.aws.amazon.com/AmazonS3/latest/userguide/replication-what-is-isnot-replicated.html).
- The admin view polls every 15 seconds while open. It displays regional probes, serving region, writer, readiness, CloudWatch S3 pending/failed operations, lag in seconds, transfer bytes, DynamoDB replica states and lag in ms, integrity failures and the last 20 transitions. Metrics are the latest available five-minute samples over 30 minutes. Missing data is unknown. Transfer totals include internal reads and previews. Local admins see process metrics only.
- Activate the `Project` cost allocation tag and Cost Explorer if appropriate. The tagged estimate runs through yesterday, can lag or omit untagged items, and caches successful results for one hour per warm process. Requests can cost money. Set budgets independently.
- Route the two missing-success CloudWatch alarms to an approved notification destination; the template has no paging target. Monitor Step Functions failures, API errors and timeouts, replication failures/backlog, writer freeze duration and stale probes externally. If writer admission is frozen, the dashboard can be unavailable too. Set log retention, access auditing, abuse controls and independent monitoring before production.
- Run the [manual promotion and failback in staging](recovery.md), then separately validate a realistic service/AZ impairment, replica delays and restoration from backups. Record end-to-end measurements against agreed objectives and obtain separate production approval.
