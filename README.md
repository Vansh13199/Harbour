# Harbour

[Open the drive](https://harbour.dev-vansh.in) · [Run locally](#local-quick-start) · [API](#rest-api) · [Operate the service](#operations) · [Troubleshooting](#troubleshooting)

Harbour is a private file drive. You can upload a folder, resume an interrupted transfer, recover an earlier version and share one version through a password-protected link. The deployed site and repository use **Harbour**. The UI, email subject, package names and AWS resource prefixes use **Harbor**.

**The key design decision is one writer at a time.** Mumbai normally accepts changes. Singapore keeps a second copy of the metadata and files. A Cloudflare Worker routes requests, while an operator controls which region may write. The browser transfers file bytes directly to private object storage.

| Start here | What you will learn |
| --- | --- |
| [Architecture](#architecture) and [service map](#service-map) | Where requests go, why each service exists and what happens during an outage |
| [Local setup](#local-quick-start) and [using the drive](#using-the-drive) | Start an empty drive without AWS credentials and try the main workflows |
| [Registration](#registration-and-email) and [security](#security-boundaries) | How identity, email authentication, sessions and sharing work |
| [Transfers](#how-a-file-becomes-visible) and [data model](#data-model) | How retries, hashes, quota and version history fit together |
| [Repository map](#layout-and-checks) and [configuration](#configuration) | Which files to edit and how to run checks |
| [Deployment](#deployment-and-releases), [recovery](#regional-recovery) and [testing](#stress-and-recovery-checks) | Release a revision safely, investigate failures and reproduce local drills |

## Deployment snapshot

Read-only checks on **1 January 2027 UTC** found both Amplify branches running [fa81bca](https://github.com/Vansh13199/Harbour/commit/fa81bca), automatic builds disabled, both DynamoDB replicas active, and versioning and replication rules enabled on both buckets. Both replicas reported Mumbai as writer at epoch 1 with writes unfrozen. The [public active health check](https://harbour.dev-vansh.in/api/health?active=1) returned HTTP 200 in manual mode. Both Singapore schedules were enabled. This snapshot describes configuration at the time of inspection. Check current health, last successful jobs and replication lag before any change.

## Architecture

```mermaid
flowchart TD
  U["Browser"] -->|HTTPS| W["Cloudflare Worker · harbour.dev-vansh.in"]
  W -->|Normal API route| M
  W -->|UI fallback or promoted writer| S
  subgraph IN["Mumbai · ap-south-1"]
    M["Amplify · Next.js and Express"]
    D1[("DynamoDB replica")]
    B1[("Private S3 Standard")]
    E["SES · registration email"]
    M --> D1
    M --> B1
    M --> E
  end
  subgraph SG["Singapore · ap-southeast-1"]
    S["Amplify · Next.js and Express"]
    D2[("DynamoDB replica")]
    B2[("Private S3 Standard")]
    J["EventBridge Scheduler → Step Functions"]
    S --> D2
    S --> B2
  end
  S -->|Registration after promotion| E
  D1 <-->|Global Table| D2
  B1 <-->|Asynchronous replication| B2
  U -.->|Signed PUT or GET when Mumbai writes| B1
  U -.->|Signed PUT or GET when Singapore writes| B2
  J -->|Tick every minute| S
  J -->|Maintenance every five minutes| M
```

### Follow one request

1. The browser opens the custom domain. [The Worker](infrastructure/cloudflare/worker.ts) enforces HTTPS, blocks public access to internal jobs and checks the active health endpoint. It accepts a fresh response for the expected region with manual mode and a positive epoch. Each Worker isolate can reuse that choice for five seconds.
2. A static GET or HEAD can fall back to the other origin. API calls are sent once. A timeout can occur after a successful write, so the client must check the result or reuse the same operation ID. The Worker adds `x-harbour-region` for diagnostics and disables API caching.
3. [Next.js](apps/web) runs the [Express API](apps/api/index.ts) inside Amplify compute. A request arriving directly at the standby can be [relayed once](apps/api/relay.ts) to the writer with authorization and signed viewer information. A freeze blocks normal admission. The regional hostname can therefore differ from the region handling the transaction.
4. The writer authorizes the user and works against local DynamoDB and S3. A transaction checks the current writer and epoch again at commit. The server issues narrowly scoped transfer URLs. A file upload or download does not pass through Cloudflare or the Next.js JSON handler.
5. DynamoDB and S3 replicate independently. A replicated metadata row can arrive before its object. If the active object is missing, download issuance can return 503. A successful write alone cannot prove the standby is ready for promotion.

## Service map

| Component | Job in Harbour | Local equivalent or source |
| --- | --- | --- |
| Cloudflare DNS and Workers | Public hostname, HTTPS routing, static fallback and SES DNS records | [Worker configuration](infrastructure/cloudflare/wrangler.jsonc) and local Next.js rewrites |
| AWS Amplify Hosting, two WEB_COMPUTE apps | Serve the same Next.js App Router build and Node API in both regions | [Build specification](amplify.yml), separate web and API processes in Compose |
| Next.js, React, TypeScript | Drive, previews, registration and admin pages | [Web app](apps/web/app) |
| Tailwind CSS, Framer Motion, Lucide, Radix | Styling, transitions, icons and a shadcn-style button | [Shared UI](packages/ui/button.tsx) |
| Express 5, Zod, Helmet, rate limiting | JSON routes, request validation, headers and throttling | [API](apps/api/index.ts) |
| Amazon DynamoDB Global Tables | On-demand metadata, accounts, sessions, permissions, usage, writer state and history | [DynamoDB Local adapter](packages/database/index.ts) |
| Amazon S3 Standard | One private versioned bucket per region with two-way cross-region replication | [MinIO and S3 adapter](packages/storage/index.ts) |
| GuardDuty Malware Protection for S3 | Supplies scan tags used to gate public downloads | [ClamAV integration](apps/api/share.ts) |
| Amazon SES in Mumbai | Sends registration codes for either writer | [Authentication service](apps/api/auth.ts), local mode skips email |
| EventBridge Scheduler, Step Functions and EventBridge connection | Authenticated HTTPS calls for monitoring and maintenance | [Scheduler resources](infrastructure/terraform/scheduler.tf), [local worker](apps/worker/index.ts) |
| IAM, Secrets Manager and SSM Parameter Store | Separate service roles, connection credentials and operator-managed deployment parameters | [Regional permissions](infrastructure/terraform/modules/region/amplify.tf), local development variables |
| CloudWatch and Cost Explorer | Runtime logs, replication metrics, missed-job alarms and tagged cost estimates | [Admin API](apps/api/admin.ts), local process statistics |
| Terraform, GitHub Actions, Docker Compose | Infrastructure review, validation, approved application releases and reproducible local services | [Terraform](infrastructure/terraform), [workflows](.github/workflows), [Compose](compose.yaml) |

**Availability boundaries.** AWS manages availability zones within the regional services. This repository does not provision an ALB, ECS tasks, customer-managed subnets or per-AZ failover controls. It uses application accounts instead of Cognito. Production jobs run through scheduled HTTP calls without SQS, a dead-letter queue or a separately managed Lambda worker. Local development needs neither LocalStack nor an AWS account. [Regional recovery](#regional-recovery) explains why a reachable standby alone cannot accept writes.

## Local quick start

From a fresh checkout, use the repository root for every command. Install Node.js 24, pnpm 11.1.2 and Docker with Compose v2. The standard Linux/macOS shell path is below. Windows users can use the WSL launcher in the next section.

```bash
git clone https://github.com/Vansh13199/Harbour.git
cd Harbour
test -f .env || cp .env.example .env
pnpm install --frozen-lockfile
docker compose build api
docker compose up --no-build --wait
docker compose ps
curl -fsS http://localhost:3000/api/health
```

Open [localhost:3000](http://localhost:3000). Create a development account, add a folder, upload a small text file, preview it and download it. Compare the bytes, then move the file to trash and restore it. This exercises the web proxy, account, database and object store. Wait for the scanner to finish loading before testing a public link.

| Service | Host address by default | Persistence |
| --- | --- | --- |
| Web and API | `localhost:3000` and `127.0.0.1:4000` | Restartable processes |
| DynamoDB Local | `127.0.0.1:8000` | `ddb` volume |
| MinIO | `127.0.0.1:9000` | `objects` volume |
| ClamAV | Internal port 3310 | `signatures` volume |
| Worker | No public port | Reconciliation state lives in the database |

Use `docker compose logs --tail=100 api worker web scanner` for diagnostics. Run `docker compose down` to stop services while retaining volumes. Avoid `down -v` if the data matters. Keep database and object volumes together when backing up a local drive.

## Windows with Docker Engine in WSL 2

This checkout is configured for Docker Engine inside the Ubuntu distribution. From PowerShell in this folder, start or stop the local stack with the following commands.

```powershell
# Start the stack. Supply -Build to refresh the shared image after app changes.
./scripts/local.ps1

# Stop the stack and keep the named data volumes.
./scripts/local.ps1 -Down
```

Open [Harbor](http://localhost:3000). The script invokes Compose in Ubuntu and keeps a hidden WSL session open so idle shutdown cannot interrupt transfers. It requires Docker Engine, Buildx and Compose in Ubuntu. To inspect services run `wsl -d Ubuntu -u root -- docker compose ps`. The image builds once for all three Node services.

The defaults are 8000 for DynamoDB Local and 9000 for MinIO. Use 8100 and 9100 if the defaults are occupied. If overriding either, match DYNAMO_PORT with DYNAMO_ENDPOINT and MINIO_PORT with S3_ENDPOINT and PUBLIC_S3. Keep 3000 and 4000 free. The new Docker volumes are separate from native storage.

## Other local environments

Use Node 24, pnpm 11.1.2 and Docker Compose v2 with Linux containers. Reserve memory for ClamAV and allow the first signature download to finish. From the root, copy the example only if you have no .env yet.

```powershell
if (!(Test-Path .env)) { Copy-Item .env.example .env }
pnpm install --frozen-lockfile
docker compose build api
docker compose up --no-build --wait
```

Open [Harbor](http://localhost:3000) and choose **Create account**. Use localhost for the web origin so storage CORS matches. No accounts or documents are seeded. Set DEV_ADMIN to your own lower-case development email and restart the API to see local process readings. Use development passwords only. Anyone who registers that email locally gets admin access. Do not expose the development services.

- The default stack runs DynamoDB Local, MinIO, API, Next.js, ClamAV and a periodic worker. Objects and database files persist in Docker volumes. Stop with `docker compose down` to keep data.
- The local worker reconciles storage directly every minute. In AWS a signed internal request runs the same cleanup through the active app every five minutes.
- For hot reload, run `docker compose up -d db minio` then `pnpm dev`. Point CLAM_HOST at a local clamd on port 3310 to enable sharing in this mode. The scanner in Compose is internal. Without a clean result, link creation is blocked.
- By default the API listens on 4000, DynamoDB on 8000 and object storage on 9000. Do not run native processes and Compose on the same ports. Check `http://127.0.0.1:4000/health`. A 200 indicates a live API process. Storage failures surface through the relevant operation.
- For a native smoke test without Docker, start DynamoDB Local with `java -jar DynamoDBLocal.jar -sharedDb` and a compatible S3 server on 9000. One temporary test option is `python -m pip install "moto[server]"` inside an isolated virtual environment and `moto_server -p 9000`. Moto data is ephemeral. Pair it with a disposable database. It does not establish MinIO compatibility or AWS authorization behavior.

## Using the drive

Drag a folder into My files or use either upload picker. Folder imports reuse matching folders. After interruption, select the same file in the same destination and browser within 24 hours. The browser retains the upload ID and hashes the bytes again. Within one region it resumes missing parts. After a regional switch, parts must be uploaded again; the logical file and quota reservation are reused. Keep local storage and the source file until publication succeeds.

Use the ellipsis or right-click to rename, move, star, share, upload a version or roll back. Sharing requires a password and lasts 1–720 hours. A link is pinned to its version. Trash blocks new downloads and link redemption, including files beneath a trashed folder. Already signed downloads can remain valid for up to five minutes. Trash and retained versions consume quota until cleanup. Restore a parent before restoring its children.

Search from My files covers accessible items across folders. Select multiple items for move, trash, restore or individual file downloads. Browsers may prompt for multiple downloads. Folder archives are unsupported. Bulk mutations commit per item and may partially succeed. Press Ctrl/Cmd K for commands, / to search, Ctrl/Cmd A to select visible results and Delete to confirm trash.

Images (JPEG, PNG, WebP, GIF, AVIF), MP4/WebM, PDF and plain text can preview up to 150 MB subject to browser support. Owner downloads above 100 MiB use a file picker where supported. Other downloads, including public links, buffer before saving. Check browser memory for large transfers.

## Registration and email

1. Choose **Create account** on the intended site. Local and production accounts are separate. The API trims and lowercases the email and accepts a password of 8–128 characters.
2. In AWS mode, the API stores a pending registration with salted scrypt verifiers for the password and code. It asks Mumbai SES to deliver an eight-digit code with the subject **Harbor confirmation code**. A new request for the same address must wait at least 60 seconds.
3. Keep the registration tab open. Enter the code within 15 minutes. The API checks the original password, code and expiry before creating the account and retiring the pending record. A successful request for a code alone does not create an account.
4. The browser receives a random 24-hour bearer token. Sign out and sign back in to verify the account. Use the same site for subsequent visits because browser session storage is scoped to an origin and tab. Local registration skips steps 2 and 3.

### How to verify mail delivery

Both regional apps send through **Mumbai SES** using `mail-delivery@dev-vansh.in`. The Gmail address of a recipient or administrator is unrelated to the sending identity. Singapore SES is outside the delivery path. A Mumbai SES outage can delay new registrations after a regional switch. Existing account login and file transfers do not need SES.

| Check | Configuration and acceptance criteria |
| --- | --- |
| Sender | Confirm the visible From address and that the newest code reached the intended inbox. The SMTP envelope sender can differ. |
| DKIM | In SES **ap-south-1**, select the domain identity. Copy its three Easy DKIM selectors into Cloudflare as **DNS only** CNAMEs. Each `<selector>._domainkey.dev-vansh.in` must resolve to the exact target returned by SES. Check the signing domain and DKIM result in the received message. |
| SPF | Check the actual envelope domain in `smtp.mailfrom`. The domain identity has a custom MAIL FROM of `mail-delivery.dev-vansh.in` with fallback to the SES default. Verify the MX and SPF TXT values for the effective domain. Never add a second SPF policy at the same name. |
| DMARC | Query TXT at `_dmarc.dev-vansh.in`. A valid policy starts with `v=DMARC1`. DMARC depends on a passing, aligned DKIM signature or SPF result for the visible From domain. Review every legitimate sender before changing a shared domain policy. |

**Evidence on 1 January 2027.** Cloudflare and Google DNS resolved all three DKIM aliases. Mumbai SES reported successful verification and enabled 2048-bit DKIM signing for the domain and sender. The public DMARC lookup returned SPF text without a DMARC policy. A received Gmail message with all three checks passing is still unverified. An SES simulator result only demonstrates the send path.

To reproduce the check, search Gmail for `in:anywhere from:mail-delivery@dev-vansh.in subject:"Harbor confirmation code"`. Open the new message, select **More → Show original** and inspect SPF, DKIM and DMARC individually. Record the time and verdicts only. Never commit codes, message bodies or complete headers. See [Gmail header inspection](https://support.google.com/mail/answer/29436?hl=en) and [SES domain alignment](https://docs.aws.amazon.com/ses/latest/dg/send-email-authentication-dmarc.html).

```bash
# Public DNS only. Substitute a real selector from the Mumbai identity.
dig +short CNAME "${SELECTOR:?Set SELECTOR first}._domainkey.dev-vansh.in"
dig +short MX mail-delivery.dev-vansh.in
dig +short TXT mail-delivery.dev-vansh.in
dig +short TXT _dmarc.dev-vansh.in
```

## How a file becomes visible

```mermaid
sequenceDiagram
    participant C as Browser
    participant A as Writer API
    participant D as DynamoDB
    participant B as Active S3 bucket
    C->>C: Hash source and reuse or generate upload UUID
    C->>A: POST /api/uploads
    A->>D: Reserve bytes and bind session
    A-->>C: State and stored part numbers
    loop Missing parts only
        C->>A: Request signed part URL
        A-->>C: Short-lived URL
        C->>B: PUT part directly
    end
    C->>A: POST completion with same UUID
    A->>B: Check sizes and assemble object
    loop Until digest is complete
        A->>B: Read verification window
        A->>D: Save progress when needed
        A-->>C: 202 while more work remains
        C->>A: Repeat completion when requested
    end
    A->>D: Commit version, node, quota, session and activity
    A-->>C: 200 with stable file ID
```

- **Reservation.** The browser computes SHA-256 in slices before transfer. The resume key includes account, parent, filename, digest and optional version target. The server checks `used + reserved + incoming <= quota` before accepting a new reservation. The default is 10 GiB per owner.
- **Transfer.** Four browser loops share 8 MiB parts. For example, a 19 MiB file has parts of 8, 8 and 3 MiB. The protocol permits up to 10,000 parts per file, still subject to quota. Each signed PUT lasts up to 15 minutes. Each browser PUT has a five-minute timeout. Upload operations retry eligible failures up to three times with randomized exponential delays. The AWS SDK configuration permits five total attempts.
- **Verification.** Completion checks the actual object length and SHA-256. Large AWS verifications run in 32 MiB windows with saved digest state and an object ETag precondition on subsequent reads. An upload showing 100% can still be verifying. The file becomes visible only after the metadata transaction succeeds.
- **Recovery.** A lost completion response can be retried with the original UUID. The worker revisits unfinished completion, cancellation, expired sessions and old trash. Storage and metadata cannot be committed in one atomic operation. Reconcile before concluding that an object without published metadata is safe to remove.
- **Download.** The API checks ownership or the link grant and returns a signed GET, expected size, name and SHA-256. The browser checks the downloaded bytes. Issuing a URL is an audit event and does not prove the client completed the transfer.
- **Version costs.** Uploading a 3 MiB replacement for a 5 MiB file consumes 8 MiB while both versions are retained. Rollback changes the selected version. Moving the file to trash does not immediately release its 8 MiB. Purging after 30 days releases usage as versions are removed.

## Data model

The [database package](packages/database/index.ts) uses a single table with partition key `pk` and sort key `sk`. An owner key is the SHA-256 digest of the normalized email. Prefix queries keep each owner's records together. Files live in object storage. Database rows describe them.

| Partition | Sort key | Access pattern |
| --- | --- | --- |
| Owner | `AUTH`, `VERIFY`, `ACCOUNT` | Look up login, pending code and used/reserved bytes directly |
| Owner | `N#id` | Read a file or folder, follow its parent or load the drive by prefix |
| Owner | `V#id#uploadId` | List a file's retained versions or select one immutable object |
| Owner | `U#id` | Recover the regional multipart binding, expiry, completion state and digest progress |
| Owner | `A#ms#uuid` | Return the latest 100 activity entries |
| `SESSION` | Token digest | Authenticate, enforce expiry and revoke on logout |
| `LINK#digest` | `ACCESS` | Resolve an expiring permission for one owner, file and version |
| `OPS` | `CHECK#region`, `INTEGRITY#…` | Track recovery checkpoints and integrity failures |
| `CONTROL` | `STATE` | Check the current writer, epoch and freeze state |
| `HISTORY`, `MIGRATION` | `F#ms#transitionId`, `LEGACY_STATE` | Review transitions and the archived legacy control record |

**Concurrency.** Each conditional update checks a revision. Metadata writes include activity and a local writer check in the same transaction. A stale request cannot commit after a promotion and return to the original region because its epoch is obsolete. Strong local reads do not establish cross-region agreement. Transaction items can reach a remote replica separately.

**Cleanup.** The AWS `due` secondary index distributes work across 16 shards using `shard` and `dueAt`. Local sweeps scan the development table. AWS deletion writes a revision-checked tombstone with a seven-day TTL. Sessions, pending registrations and grants check expiry on use even if DynamoDB has yet to remove the row. The worker handles object cleanup separately.

**Retention.** Application versions use different object keys. S3 versioning protects changes to a single key independently. Bucket rules abort incomplete multipart uploads after two days, expire noncurrent S3 versions after seven days and age out probes after two days. Replication includes eligible delete markers and metadata synchronization. Old objects, incomplete parts, lifecycle actions and permanent version deletions require separate review. Maintain backups independently of replication.

## REST API

Use the same origin as the UI. Routes below include the `/api` prefix. JSON bodies are limited to 32 KiB. Send `Authorization: Bearer <session>` on private routes. Never forward the bearer token to a presigned storage URL. See the [OpenAPI document](docs/openapi.json) and [route implementation](apps/api/index.ts).

| Method and path | Purpose and important fields |
| --- | --- |
| `GET /api/health` | Check local database and bucket access. In AWS, append `?active=1` to require writer admission. |
| `POST /api/auth` | Send `mode` of `register`, `confirm` or `login` with email and password. Confirmation also needs `code`. |
| `POST /api/logout` | Invalidate the current session. |
| `GET /api/drive` | Fetch nodes, usage, reservations, quota, local mode and admin flag. |
| `GET /api/activity` | List recent owner activity, newest first. |
| `POST /api/folders` | Supply a stable UUID, name and parent. Use an empty string for root. |
| `PATCH /api/nodes/:id` | Change exactly one of `name`, `parent`, `star`, `version`, `trash` or `restore`. |
| `GET /api/nodes/:id/versions` | List version ID, timestamp, size and SHA-256. |
| `GET /api/nodes/:id/download` | Issue a short-lived GET for the selected version. |
| `POST /api/uploads` | Reserve or resume with `id`, `parent`, `name`, `size`, `sha`, `mime` and optional existing file `target`. |
| `POST /api/uploads/:id/parts` | Send a JSON array of 1–32 one-based part numbers to sign. |
| `POST /api/uploads/:id/complete` | Repeat on 202. A 200 returns the published file ID. |
| `DELETE /api/uploads/:id` | Cancel an open session. |
| `POST /api/nodes/:id/share` | Create a grant using `password` and integer `hours`. |
| `POST /api/public` | Redeem a token and password without an owner session. |
| `GET /api/admin` | Retrieve authorized operational data. |

Example folder creation body for an authenticated development user. Generate a fresh ID for each distinct operation and keep it for retries.

```json
{
  "id": "1e4fff07-4cf1-4b9d-a1d4-e764b11e636a",
  "name": "Design notes",
  "parent": ""
}
```

## Security boundaries

- Account and link passwords use randomly salted scrypt verifiers. Session and link tokens are random and stored server-side as digests. Treat tokens, private links and signed URLs as credentials. Keep them out of logs, screenshots and issues.
- Authorization derives the owner from the session. An object ID alone grants no access. The API checks ancestor visibility and validates names, UUIDs and destinations. Shared downloads stay pinned to the version granted at creation.
- Local sharing requires a clean ClamAV result at creation, with a 25 MiB local scan limit. In AWS the selected object must carry `GuardDutyMalwareScanStatus=NO_THREATS_FOUND` at both creation and redemption. Missing or pending tags block sharing. An owner download has a separate authorization path.
- Both buckets block public access, require TLS for client requests and use SSE-S3 encryption. Browsers get scoped URLs. AWS credentials stay with compute roles. Restrict bucket CORS to the intended browser origins.
- The regular API limit is 600 requests per minute, with additional per-minute limits of 20 for authentication and 10 for link redemption. Limits are per process. Evaluate shared enforcement before relying on them across many instances.

## Layout and checks

| Path | Responsibility |
| --- | --- |
| apps/web | Next.js App Router, Node API adapter, drive UI, admin and transfer coordinator |
| apps/api | Express routes, regional health checks, authorization, lifecycle, scan gate and telemetry |
| apps/worker | Local loop and scheduled reconciliation |
| packages/shared | Configuration, entry type, visibility, chunk size |
| packages/database | DynamoDB operations, writer admission, revision checks and replication checks |
| packages/storage | S3 multipart, presigning, streaming SHA-256 |
| packages/ui | Local shadcn-style Radix button with variants |
| infrastructure/terraform | Regional modules, IAM, regional hosting, replication and schedules |

The workspace pins dependencies centrally in the root manifest with a single lockfile. Use the root for all commands.

```sh
pnpm typecheck
pnpm lint
pnpm test
pnpm build
pnpm exec playwright install chromium
pnpm e2e
terraform -chdir=infrastructure/terraform init -backend=false
terraform -chdir=infrastructure/terraform validate
```

Tests need a disposable local database and bucket. They create isolated accounts and data. E2E needs a running web and API pair. On Windows tests use installed Chrome. Stop native dev servers before building. `pnpm build` writes `dist/api.mjs`, `dist/worker.cjs` and the local Next production build. `pnpm bundle` rebuilds only the standalone Node services. The [AWS runbook](docs/aws.md) includes the SSR smoke test and both offline plans.

## Configuration

MODE must be local or aws. Local mode uses development keys from .env and refuses AWS_EXECUTION_ENV. S3_ENDPOINT is the API-side endpoint. PUBLIC_S3 must be reachable by the browser with its original host and port. QUOTA is bytes per owner, default 10 GiB. ORIGIN must match the web origin exactly. API_INTERNAL is a Next build argument for local proxying. Keep .env, Terraform state, plans, tokens and signed URLs out of source control. AWS mode uses regional compute roles and shared account/session records. AWS registration requires an SES email code. The browser receives short-lived signed URLs and a bearer token.

| Settings | Where they matter |
| --- | --- |
| `MODE`, `AWS_REGION`, `HARBOR_REGION`, `STAGE` | Local uses the development region. AWS selects the regional client explicitly. Use separate staging and production settings. |
| `TABLE`, `BUCKET`, `ACCOUNT_ID` | AWS validates the bucket name against `<table>-<account>-<region>`. A different bucket is used for Terraform state. |
| `DYNAMO_ENDPOINT`, `S3_ENDPOINT`, `PUBLIC_S3` | The first two are server addresses. The browser must resolve the last one. Compose supplies internal service names where appropriate. |
| `DYNAMO_PORT`, `MINIO_PORT`, `LOCAL_KEY`, `LOCAL_SECRET` | Host port bindings and disposable local credentials from [.env.example](.env.example). Keep real AWS keys out of this file. |
| `ORIGIN`, `API_INTERNAL`, `MUMBAI_URL`, `SINGAPORE_URL` | Local web origin and API rewrite, plus regional HTTPS origins for AWS routing. Review [CORS and branch variables](infrastructure/terraform/main.tf) when changing hostnames. |
| `QUOTA`, `CLAM_HOST`, `DEV_ADMIN` | Byte limit, local scanner host and development-only administrator. `QUOTA` defaults to 10737418240. Changing a local variable does not change an Amplify build. |
| `EMAIL_FROM`, `ADMIN_EMAILS` | Verified SES sender and comma-separated normalized AWS administrators. Restrict changes to the allowlist. |
| `ORIGIN_HASH`, `TICK_HASH` | Derived settings for relay and scheduler authentication. Keep both server-side and rotate both regional builds together. |

The [Amplify environment script](scripts/amplify-env.mjs) copies an explicit set of branch variables to the server build. Check that list as well as Terraform when adding a variable. Only use `NEXT_PUBLIC_` for values intended for every site visitor.

## Deployment and releases

There are three independent changes an operator can make. A GitHub push starts validation. A separate release builds the regional applications. Infrastructure and Worker changes have their own review and rollout steps.

### Infrastructure review

1. **Prepare isolated state.** Use a separate checkout and approved AWS role for each environment. Verify account, regions, data residency and budget. The checked-in Terraform root uses local state by default. Configure encrypted, versioned, access-controlled remote state and locking before initializing a live directory. The existing deployment uses a separate S3 state bucket in Singapore. Never point a fixture at live state.
2. **Review inputs.** Set `stage`, `account_id`, `github_repo`, `email_from`, `admins` and the sender's `ses_configuration_set` if applicable. The repository connection may require a GitHub credential for initial setup. Already connected apps can be imported. Check both read-only deploy keys before rotating connection credentials.
3. **Protect secrets.** Supply independent random `origin_token` and `tick_token` values of at least 40 characters through a protected channel. Keep plan files, state, secret values and generated production environments out of Git. Check short-lived caller identity, IAM grants and the exact resources that would change.
4. **Plan offline first.** The [AWS runbook](docs/aws.md) covers Terraform 1.13.5, the locked provider, test inputs and the four stage/schedule combinations. Use a clean directory, `init -backend=false`, the offline fixture and `scripts/check-plan.mjs`. Never apply fixture plans. An offline plan cannot validate live permissions, costs or drift.
5. **Review a live plan separately.** Check deletion protection, both regional buckets, CORS, replica sync, scan permissions, application roles and schedules. Existing resources require an inventory and import or migration plan. For a new empty installation, initialize the writer once as described in [recovery](docs/recovery.md). Never reset an existing epoch.
6. **Verify dependencies.** Confirm Mumbai SES production access, DNS, actual sender permissions, both regional endpoints and the public hostname. Terraform outputs `apps` and `origins` identify regional deployments. The `url` output is the primary Amplify origin. The public Worker hostname is configured separately.

### Code and edge releases

| Stage | Trigger and checks |
| --- | --- |
| [Validate](.github/workflows/ci.yml) | Push or pull request. Frozen install, dependency audit, TypeScript, lint, Node tests, local and AWS-mode builds, SSR smoke test, Terraform validation and four fixture plans, then Compose and Playwright. Run Python migration tests separately with `python tests/test_migrate_control.py` and boto3 installed. |
| [Approved Amplify release](.github/workflows/release.yml) | Dispatch on `main` for the selected environment with `AUTHORIZE_AMPLIFY_RELEASE` after successful push CI on that commit. The workflow uses GitHub OIDC, builds Singapore first, then Mumbai, and verifies the commit and health of each origin. |
| [Cloudflare Worker](infrastructure/cloudflare/worker.ts) | Review hostname and origin constants for the target deployment. Test routing and dry-run the Worker separately. Confirm account, custom domain and public health before any approved live release. |

Configure protected GitHub environments with `AMPLIFY_RELEASE_ROLE_ARN`, `MUMBAI_APP`, `SINGAPORE_APP`, `MUMBAI_URL` and `SINGAPORE_URL`. Restrict the release role to the intended repository, environment, apps and branches. Freeze merges during a release. Keep adjacent revisions compatible in case only one build succeeds. Roll back application code with a reviewed revert and a new release. Preserve the current fence, data and replication rules.

```bash
# Read-only public probes and local Worker validation
curl -fsSi 'https://harbour.dev-vansh.in/api/health?active=1'
pnpm exec tsx --test tests/router.test.ts
pnpm dlx wrangler@4.177.0 deploy --dry-run --config infrastructure/cloudflare/wrangler.jsonc
```

After release, check the response region, epoch, `private, no-store` header, login, a multipart upload, downloaded SHA-256 and quota. Check both buckets' CORS preflight responses, scan tags and replication in both directions. Confirm internal routes are blocked publicly. Use isolated test accounts and approved data.

## Operations

### Health and scheduled work

| Signal | Expected behavior | What to investigate |
| --- | --- | --- |
| Local `/health` on port 4000 | API process responds | A healthy process can still have a broken database or bucket connection. |
| Regional `/api/health` | HTTP 200 and the matching region with fresh time | Check the deployment, local DynamoDB read and S3 HeadBucket permissions. |
| Regional `/api/health?active=1` | Only the admitted writer succeeds | A healthy standby should refuse writer admission. Both regions refusing can indicate a freeze. |
| Singapore tick, every minute | Step Functions calls Singapore `/api/internal/tick` and probes the writer | Check scheduler state, connection credential, HTTP status, region and freeze state. The tick is read-only. |
| Maintenance, every five minutes | Calls Mumbai `/api/internal/maintenance`, relays to the writer if needed, writes a checkpoint and runs reconciliation | Check the latest workflow execution, worker errors, aged uploads, pending purges and replication. |
| Missing-success alarms | A successful execution arrives on schedule | Inspect CloudWatch and Step Functions directly. Configure a notification target separately. |

The public Worker blocks `/api/internal/*`. Scheduled calls use an EventBridge connection and go directly to regional origins. Never send the credential to a redirect. New stacks default to disabled schedules. **Keep `enable_schedules=true` in plans for this existing deployment** unless an intentional pause is approved. Pausing jobs delays cleanup and checkpoints. An enabled schedule alone does not guarantee successful execution.

### Admin dashboard and costs

An authorized AWS administrator can inspect serving region, writer and epoch, regional probes, S3 replication backlog, failed operations, lag, transfer bytes, DynamoDB replica state and latency, the last 20 transitions and recent integrity failures. The UI polls every 15 seconds. CloudWatch uses the latest available five-minute sample from a 30-minute window. Missing data means unknown. Transfers include internal reads and previews. The local dashboard reports only process uptime, memory and CPU time. The stop and simulation routes reject requests.

Cost Explorer reads month-to-date tagged unblended costs through yesterday and caches successful queries for an hour per warm process. Activate the `Project` allocation tag to use that view. Check the actual AWS bill for untagged items. Budget for both stored copies, retained versions, replication traffic, scans, metadata reads and writes, Amplify runtime and builds, metrics, logs, scheduling, email and recovery downloads. [The historical cost model](docs/costs.md) includes older CloudFront and API Gateway assumptions. Its total is unsuitable as a current Cloudflare deployment quote.

## Regional recovery

| Failure | User-visible effect | Safe response |
| --- | --- | --- |
| Singapore alone is unavailable while Mumbai writes | Normal Mumbai file operations continue. Monitoring, replication visibility and maintenance can lag. | Keep Mumbai active. Check backlog, missed jobs and replica convergence when Singapore returns. |
| Mumbai writer cannot be reached | Static UI may load from Singapore. API requests can receive 503. Previously issued URLs depend on the issuing bucket and expiry. | Restore access to the source. A network partition cannot prove the old writer stopped. |
| S3 succeeds before DynamoDB publication | Bytes may exist without a visible version. | Resume with the same upload ID and inspect reconciliation. Avoid duplicate reservations. |
| Promotion is interrupted | A frozen drive can reject writes or the commit result may be uncertain. | Compare both control records and history. Resume the same verified transition only after resolving discrepancies. |

### Planned switch and return

Use the [operator runbook](docs/recovery.md) and [promotion CLI](scripts/failback.ts) with a separate authorized operator role. Allow time for full table scans, reading both copies of retained files and cross-region transfer charges. No fixed recovery time or zero-loss guarantee has been established for an unplanned regional outage.

1. Back up and verify both replicas, check the latest recovery checkpoint, confirm source and destination health, and prevent competing operator changes.
2. Freeze the current writer conditionally. Wait for both replicas to show the same freeze identity. Application roles cannot elect a writer.
3. Compare the metadata snapshots. Verify each live version's size, replication status and SHA-256 on both sides, then verify the checkpoint bytes and probe both origins. Stop on any mismatch.
4. Commit the new writer and a higher epoch at the source with transition history. Wait for target admission. The edge discovers the newly admitted writer through health checks.
5. Verify fresh uploads, old downloads, expected SHA-256 values, usage and no duplicate reservations. Repeat the full process in reverse to return to Mumbai. Do not edit the standby directly to force a takeover.

The January 2027 migration backed up both replicas and the old Singapore control table, copied transition history and preserved the original state. The old table was detached from Terraform without destruction. Runtime admission now reads the local replica of the Global Table. Keep the legacy backups and table intact unless separately approved for removal. The [migration utility](scripts/migrate-control.py) is for legacy installations only.

## Troubleshooting

| Symptom | First checks |
| --- | --- |
| Registration stays on the form | Check the hostname, required fields and password length. Inspect the status of `/api/auth` without logging its body. A 409 can mean the account already exists. |
| Code missing or rejected | Check the latest message, spam, 60-second resend interval, 15-minute expiry and original password. Verify Mumbai SES identity, production access, configuration set and both compute roles. |
| HTTP 401, 403 or 429 | Sign in again for expired sessions, confirm the grant or admin role for forbidden requests, and back off after throttling. |
| Upload reports 413 | Check remaining quota including pending reservations, JSON size and, for local sharing, scanner limits. |
| PUT fails in the browser | Inspect CORS, browser-reachable storage hostname, port, time and signature expiry. Re-select the same file in the original destination. |
| Transfer reaches 100% but is still processing | A 202 indicates verification is ongoing. Inspect completion responses and maintenance errors before retrying with the same UUID. |
| Share is blocked | Check the scan result of the exact version in the active region. For local tests check scanner logs and signature readiness. |
| API returns 503 or a scheduled call redirects | Compare regional health, writer admission and latest build IDs. Verify the exact direct job URL and HTTP method. Investigate replication and storage access before changing routing. |
| Local data seems absent after restart | Verify the Compose project, volume names, endpoints, bucket and table. Native and Compose storage can be separate. Avoid destructive cleanup. |

## Docker acceptance checks

Use a disposable local database and bucket. On Windows with Chrome and the project dependencies installed, run `./scripts/local.ps1 -Acceptance`. The script uses the existing image unless `-Build` is set. The acceptance overlay temporarily sets a unique local administrator and uses an isolated ClamAV signature volume with a hash for one harmless test string. It tests both scanner outcomes and revises a test link deadline in DynamoDB. It restores the normal stack after the tests. Avoid unrelated traffic during this run. The test leaves unique test accounts and files in the local volumes.

On Linux use the commands in .github/workflows/ci.yml to exercise the same stack. Plain pnpm e2e omits the scanner and temporary admin cases unless the corresponding environment variables are present.

For a bounded transfer test run `node scripts/load-check.mjs --pause`. In a second shell, stop the local app, MinIO and database, then start them again with the same volumes. Press Enter in the first shell only after health checks pass. The test retains 128 MiB of objects and 202 folders, so plan disk space accordingly. See [local results and remaining checks](TASKS.md).

### Stress and recovery checks

Use the local Compose stack with MODE=local, loopback endpoints in .env and the same DynamoDB table and bucket on the host and in the API container. Run these checks from the root. They generate unique test accounts, 4,096 folders and about 512 MiB of retained objects in total. Allow extra space for multipart assembly, temporary input and browser state. Use disposable test storage when possible. The scripts do not remove volumes.

| Command | Coverage |
| --- | --- |
| `pnpm stress:tree` | Creates 2,048 root folders and 2,048 children through the application write path, checks the full drive response for missing and duplicate IDs, then measures Chrome rendering and a nested search. |
| `pnpm stress:recovery` | Starts two local API processes, stops one, interrupts the test processes' MinIO connections for two minutes, then resumes eight uploads through surviving and replacement processes. Checks hashes, quota and replay safety. Sends a 1,300-request burst and verifies that throttling resets after a minute. |
| `pnpm stress:browser` | Uses Chrome to upload 256 MiB, deliberately holds the first part until the five-minute XHR timeout and checks the retry, quota and downloaded SHA-256. Samples JavaScript heap and backing storage every 250 ms. |

The recovery drill uses a loopback TCP relay. It does not stop the shared MinIO service. The API rate limiter is independent per process. A combined request count above one process's limit is expected. Memory samples cover the selected page's JavaScript runtime and exclude other browser processes. Local timings depend on machine load and are not capacity guarantees.

### What has actually been tested

| Environment | Recorded result | Scope |
| --- | --- | --- |
| Local large drive | A 4,096-folder listing returned every ID once in 308 ms. Chrome rendered the 2,048 root entries in 1.821 seconds from sign-in. | The drive still loads the full tree. Test pagination and memory before scaling to much larger accounts. |
| Local recovery | Eight interrupted 32 MiB uploads resumed after an API process stopped and a two-minute storage connection outage. All eight hashes matched and quota replay checks passed. | The relay interrupted test connections only. |
| Local throttling | Two API processes received 1,300 requests. 1,160 succeeded and 140 returned 429. | Per-process counters can admit more traffic as instances scale. |
| Live storage | An isolated account uploaded and downloaded 8,389,632 bytes and checked quota and logout. | This exercise used a test account. Inbox confirmation is a separate test. |
| Regional switching | A December 2026 planned round trip exercised both regions and verified four file hashes. | Both regions remained online. The controller changed in January 2027. Repeat the drill under load with the current manual fence in approved staging. |

These are individual observations from the [test and migration record](TASKS.md). They do not establish a production throughput target or an outage recovery guarantee. Remaining drills include restoring backups, measuring recovery during real dependency impairment and testing availability-zone disruption. Record the first failed request, first verified recovery, missing versions, checksum mismatches and quota differences for each drill.

## Reference

- [Implementation and verification status](TASKS.md)
- [Architecture, schema, consistency and sequence diagrams](docs/architecture.md)
- [OpenAPI 3.1](docs/openapi.json)
- [Deployment and metrics](docs/aws.md)
- [Failover and operator failback](docs/recovery.md)
- [Historical cost assumptions and calculator](docs/costs.md)

Review the open verification and scale limits before production use. No deployment is required for local development.
