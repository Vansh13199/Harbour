# Harbor delivery record

## Implemented

- [x] pnpm workspaces, Next.js UI, Express API, common packages, recovery worker
- [x] Shared scrypt accounts, expiring hashed sessions, logout, AWS SES verification and approved admin emails
- [x] Owner-scoped nested folders, direct multipart uploads, progress and resume, SHA-256 verification
- [x] Conditional quota reservations, retryable publication, rollback and 30-day trash
- [x] Search, filters, bulk actions, previews, responsive navigation, theme and shortcuts
- [x] Version-pinned expiring links, password verification and fail-closed malware checks
- [x] Audit trail, regional health and replication telemetry, manual writer transition history and verified recovery checkpoints
- [x] Dual Amplify Next.js apps, regional API relay, signed viewer identity and private/no-store responses
- [x] Versioned private S3 Standard buckets, two-way replication and replica metadata sync; on-demand Global Table with regional writer admission
- [x] Local epoch and revision checks, scheduled reconciliation and verified manual promotion in either direction
- [x] Docker and Compose, modular Terraform, Amplify build spec, GitHub validation and manual existing-app release workflow
- [x] OpenAPI, architecture diagrams, access patterns, deployment and recovery runbooks

## Verified locally

- [x] Frozen install, TypeScript, ESLint, full and production dependency audits (no known vulnerabilities), standalone bundles, local and AWS-mode Next production builds. Next reports a nonfatal ESLint plugin warning.
- [x] Production Next SSR smoke test against local storage: registration, folder creation, PATCH, listing, no-store headers, logout and revoked-session denial
- [x] Three Node test cases with Dockerized DynamoDB Local and MinIO including real HTTP transfers, account isolation, duplicate completion, SHA mismatch cleanup, logout, denied admin, missing scanner, rollback, concurrent reservation, worker retry and nested cleanup
- [x] Docker Engine 29.1.3 in Ubuntu on WSL 2, Compose 2.40.3, Buildx and the Harbor image. The original Docker Hub MinIO reference failed. Compose now uses a verified running Chainguard MinIO image pinned by digest.
- [x] Eight local tests passed, including viewer identity, regional transactions, SSR privacy, multipart recovery and simulated controller transitions.
- [x] Compose readiness checks for DynamoDB Local, API and web. Windows launcher keeps WSL active between commands. Normal stack restored after acceptance.
- [x] Nine Chrome tests against containerized services. Covered sign-up and sign-in, sign-out, command palette, search, filters, sort selection, rename, starring, bulk move, history, rollback, empty files, folder import, breadcrumbs, drag-and-drop, text, image, PDF and WebM previews, downloads, reload and resume, mobile layout, grid, theme, recycle bin, restore, local admin data and refusal of task stops.
- [x] ClamAV clean scan, blocked test marker, wrong password, successful public download with byte comparison and expired-link rejection. The negative test adds one harmless custom signature in its own isolated volume so Docker mount placeholders cannot break normal scanner startup. The expiry test moves its own DynamoDB deadline into the past.
- [x] Terraform 1.13.5 format, validation and four offline plans passed. Staging and production each contain 52 resources with schedules disabled by default and explicitly enabled. See [plan reproduction](docs/aws.md).

## Earlier local performance baseline

These measurements predate the regional upgrade. They do not establish AWS throughput, latency or recovery objectives.

- [x] In Chrome, held the first PUT of a 256 MiB upload until the actual five-minute XHR timeout. The browser retried it after 300.309 s. All 32 parts completed, the downloaded SHA-256 matched, and the final reservation was zero. Peak sampled JS heap was 7 MiB and backing storage was 49 MiB. Both API instances accepted requests again after their rate-limit windows reset.

- [x] Bounded local restart and load drill. Two tenants each uploaded two 8 MiB parts, then the app was stopped and the database, API and MinIO containers recreated against their volumes. Both sessions resumed with exactly those parts. Two 64 MiB files committed and downloaded with correct hashes in 1.245 s after resumption. Creating 202 folders across those tenants took 6.153 s and reading both drives took 99 ms. This is one local run, with the restart interval excluded.
- [x] Wrote 4,096 folders in 59.294 s via the folder service, with 26 ms p95 writes. A 1,675,344-byte HTTP listing returned every ID once in 308 ms. Chrome took 1.821 s from sign-in to rendering the 2,048 root entries, with a JS heap sample of 52 MiB versus 5 MiB at sign-in. Searching for one nested item took 70 ms.
- [x] Eight concurrent test tenants each persisted an initial 8 MiB part. Terminated their first API process and interrupted the test relay to MinIO for 120 s. All 24 upload probes failed during this period and metadata remained available. Resumed across surviving and replacement processes. All eight 32 MiB files matched SHA-256, with no duplicated quota charges or reservations after replay.
- [x] At concurrency 20, two independent local API processes handled 1,300 requests in 1.747 s. The 1,160 successes measured 28/39/50 ms at p50/p95/p99. Another 140 returned HTTP 429. The combined throughput confirmed independent per-process limits. Shared request throttling remains a production concern.

## Production migration, 2027-01-01

- [x] Backed up both DynamoDB replicas and the legacy control table. Verified three AVAILABLE backups, both bucket configurations and all live version hashes.
- [x] Copied two history rows, archived the legacy state, and established Mumbai at epoch 1. Verified the entire dataset on both replicas. Terraform detached the protected legacy table and its initial item without destruction. Do not delete these resources without explicit approval.
- [x] [CI](https://github.com/Vansh13199/Harbour/actions/runs/53120155693) passed, including Docker browser tests and four Terraform fixture plans. Local validation included 13 Node tests and three migration tests.
- [x] Deployed the manual mode API to both origins and the Cloudflare Worker. Confirmed Mumbai primary, Singapore standby denial and IAM isolation. Both scheduled jobs succeeded. The Mumbai SES identity now has access to its default configuration set. Registration reached the SES simulator. Full code confirmation was tested locally with a captured test mail.
- [x] A live isolated user logged in, uploaded an 8,389,632 byte file, verified download and quota, then logged out. The account was retired and the file put in trash.
- [ ] Confirm inbox delivery for the intended user. Validate a manual handover under load in a separately authorized staging environment. Monitor Singapore scheduler availability during regional impairment.

## Earlier acceptance record and remaining work


- [x] On 2026-12-31 at 17:18–17:21 UTC, exercised a planned production writer switch from Mumbai to Singapore and back through harbour.dev-vansh.in. The controller froze admission for 820 ms outbound and 4,562 ms on return. Two authenticated drive samples returned 503 during failback. The first 503 and next 200 were 4.99 seconds apart. Already-issued download links continued to pass sampled reads. Both regional services stayed online, so automatic outage detection and physical AZ loss remain untested.
- [x] A temporary non-admin account uploaded 128 KiB in Mumbai, confirmed one 8 MiB part of an interrupted 8 MiB + 64 KiB upload, then reused its logical upload ID and resent both parts in Singapore. A fresh Singapore upload (256 KiB) and a post-return Mumbai upload (64 KiB) passed. All four files downloaded with matching SHA-256 and the final usage was 8,912,896 bytes with no reservations. The test account was retired and the files moved to trash.

- [x] Deployed the Cloudflare Worker at https://harbour.dev-vansh.in and verified HTTPS, nine static assets, API health, invalid input rejection and browser CORS for both regional buckets. All 11 local tests passed. Writer unavailability and static fallback were simulated in tests.

- [x] [GitHub validation](https://github.com/Vansh13199/Harbour/actions/runs/53002826110) passed for `2311b84`. Both regional Amplify jobs deployed and verified this application commit.
- [ ] Evaluate a shared throttling policy and paginated folder listing before high-volume production use. Local stress results are single runs, not a production capacity estimate.
- [ ] Review budgets, data residency, backup restoration, alert routes and operational ownership. Verify a live user registration and authenticated browser upload. Singapore SES remains in sandbox.
- [x] Checked Singapore schedules on 2026-12-31. Both jobs failed with 301, both trailing-slash targets returned 404 to HEAD, both alarms were active and neither branch had builds. Added an offline-tested schedule switch.
- [x] Paused both Singapore production schedules on 2026-12-31 at 16:24 UTC. Verified both were DISABLED and all other schedule settings were unchanged.
- [x] Reconnected both apps and verified two read-only deploy keys. Both regional health checks, Mumbai writer admission, authentication rejection, private API cache headers and CloudWatch runtime logging passed.
- [x] On 2026-12-31 both scheduled workflows succeeded unattended after reactivation. Both alarms returned to OK. Mumbai remained writer, automatic writer promotion armed and the controller verified the replicated checkpoint. No production impairment was injected.
- [x] Checked the Mumbai checkpoint digest in Singapore. A separate 64 KiB presigned PUT in Singapore and GETs from both buckets passed CORS, SHA-256 and clean GuardDuty tag checks. Terraform found no changes with schedules enabled.
- [ ] Review billing and credential ownership. Check linked deploy keys before any future credential revocation.
- [ ] Verify TLS, header forwarding, cache isolation, SSR permissions and timeouts, SES, GuardDuty tags, CloudWatch metrics, replication in both directions and actual charges in approved staging.
- [ ] Run [controlled staging failover and operator failback](docs/recovery.md) under load. Separately test real dependency and AZ impairment. Record measured downtime, lost or unavailable data and recovery costs. Obtain separate production approval.
