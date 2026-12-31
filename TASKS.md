# Harbor delivery record

## Implemented

- [x] pnpm workspaces, Next.js UI, Express API, common packages, recovery worker
- [x] Shared scrypt accounts, expiring hashed sessions, logout, AWS SES verification and approved admin emails
- [x] Owner-scoped nested folders, direct multipart uploads, progress and resume, SHA-256 verification
- [x] Conditional quota reservations, retryable publication, rollback and 30-day trash
- [x] Search, filters, bulk actions, previews, responsive navigation, theme and shortcuts
- [x] Version-pinned expiring links, password verification and fail-closed malware checks
- [x] Audit trail, regional health and replication telemetry, staging drill, writer history, observed edge RTO and sampled RPO
- [x] Dual Amplify Next.js apps, regional HTTP proxies, all-method CloudFront routing, origin checks and private/no-store API responses
- [x] Versioned private S3 Standard buckets, two-way replication and replica metadata sync; on-demand Global Table and Singapore control table
- [x] Writer tickets and revision checks, blocking ambiguous outcomes, scheduled reconciliation, conditional promotion and verified operator failback
- [x] Docker and Compose, modular Terraform, Amplify build spec, GitHub validation and manual existing-app release workflow
- [x] OpenAPI, architecture diagrams, access patterns, deployment and recovery runbooks

## Verified locally

- [x] Frozen install, TypeScript, ESLint, full and production dependency audits (no known vulnerabilities), standalone bundles, local and AWS-mode Next production builds. Next reports a nonfatal ESLint plugin warning.
- [x] Production Next SSR smoke test against local storage: registration, folder creation, PATCH, listing, no-store headers, logout and revoked-session denial
- [x] Three Node test cases with Dockerized DynamoDB Local and MinIO including real HTTP transfers, account isolation, duplicate completion, SHA mismatch cleanup, logout, denied admin, missing scanner, rollback, concurrent reservation, worker retry and nested cleanup
- [x] Docker Engine 29.1.3 in Ubuntu on WSL 2, Compose 2.40.3, Buildx and the Harbor image. The original Docker Hub MinIO reference failed. Compose now uses a verified running Chainguard MinIO image pinned by digest.
- [x] Five more Node cases (eight total): seven-method edge routing and closed failure, isolated regional transactions and gated failback, SSR privacy, multipart rebinding and incremental hashing, scheduled staging simulation and cleanup. The last uses real DynamoDB Local and simulated health, object probes and KVS; its timestamps are synthetic.
- [x] Compose readiness checks for DynamoDB Local, API and web. Windows launcher keeps WSL active between commands. Normal stack restored after acceptance.
- [x] Nine Chrome tests against containerized services. Covered sign-up and sign-in, sign-out, command palette, search, filters, sort selection, rename, starring, bulk move, history, rollback, empty files, folder import, breadcrumbs, drag-and-drop, text, image, PDF and WebM previews, downloads, reload and resume, mobile layout, grid, theme, recycle bin, restore, local admin data and refusal of task stops.
- [x] ClamAV clean scan, blocked test marker, wrong password, successful public download with byte comparison and expired-link rejection. The negative test adds one harmless custom signature in its own isolated volume so Docker mount placeholders cannot break normal scanner startup. The expiry test moves its own DynamoDB deadline into the past.
- [x] Terraform 1.13.5 format, validate and plan assertions using AWS provider 6.75.0. Offline fresh staging and production: each 68 additions, zero changes or deletions. See [plan reproduction](docs/aws.md) and [cost assumptions](docs/costs.md). Run init to reinstall the provider before future checks.

## Earlier local performance baseline

These measurements predate the regional upgrade. They do not establish AWS throughput, latency or recovery objectives.

- [x] Bounded local restart and load drill. Two tenants each uploaded two 8 MiB parts, then the app was stopped and the database, API and MinIO containers recreated against their volumes. Both sessions resumed with exactly those parts. Two 64 MiB files committed and downloaded with correct hashes in 1.245 s after resumption. Creating 202 folders across those tenants took 6.153 s and reading both drives took 99 ms. This is one local run, with the restart interval excluded.
- [x] Wrote 4,096 folders in 59.294 s via the folder service, with 26 ms p95 writes. A 1,675,344-byte HTTP listing returned every ID once in 308 ms. Chrome took 1.821 s from sign-in to rendering the 2,048 root entries, with a JS heap sample of 52 MiB versus 5 MiB at sign-in. Searching for one nested item took 70 ms.
- [x] Eight concurrent test tenants each persisted an initial 8 MiB part. Terminated their first API process and interrupted the test relay to MinIO for 120 s. All 24 upload probes failed during this period and metadata remained available. Resumed across surviving and replacement processes. All eight 32 MiB files matched SHA-256, with no duplicated quota charges or reservations after replay.
- [x] At concurrency 20, two independent local API processes handled 1,300 requests in 1.747 s. The 1,160 successes measured 28/39/50 ms at p50/p95/p99. Another 140 returned HTTP 429. The combined throughput confirmed independent per-process limits. Shared request throttling remains a production concern.

## Remaining acceptance work

- [ ] Run the updated validation workflow on GitHub. No workflow has been dispatched.
- [ ] Evaluate a shared throttling policy and paginated folder listing before high-volume production use. Local stress results are single runs, not a production capacity estimate.
- [ ] Review account-specific plans, budgets, data residency, backup restoration, IAM, alert routes and operational ownership. Require explicit authorization before provisioning. No AWS resources were deployed.
- [ ] Verify TLS, header forwarding, cache isolation, SSR permissions and timeouts, SES, GuardDuty tags, CloudWatch metrics, replication in both directions and actual charges in approved staging.
- [ ] Run [controlled staging failover and operator failback](docs/recovery.md) under load. Separately test real dependency and AZ impairment. Record measured downtime, lost or unavailable data and recovery costs. Obtain separate production approval.
