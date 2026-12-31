# Harbor

A private drive with folders, direct multipart transfers, checksums, version rollback, trash, activity and password-protected links. Local development requires no AWS account.

The AWS configuration runs the same Next.js app in **Mumbai** (`ap-south-1`, primary) and **Singapore** (`ap-southeast-1`, standby). Each Amplify app relays API calls to the current writer. If one hostname is unreachable, users must open the other URL. Regional S3 Standard buckets and DynamoDB Global Tables replicate asynchronously. One writer is allowed at a time. Singapore also holds the writer arbitration table; losing access to it pauses protected operations in both regions. Recovery can wait indefinitely for an unresolved write. Read the [architecture](docs/architecture.md) and [recovery limits](docs/recovery.md) before choosing this trade-off.

Both Amplify regions were deployed on 2026-12-31. The writer controller and maintenance schedules are enabled. Use `enable_schedules=true` when planning this production environment to preserve them. See the [deployment checks](docs/aws.md) and [verification record](TASKS.md).

## Windows with Docker Engine in WSL 2

This checkout is configured for Docker Engine inside the Ubuntu distribution. From PowerShell in this folder, start or stop the local stack with the following commands.

```powershell
# Start the stack. Supply -Build to refresh the shared image after app changes.
./scripts/local.ps1

# Stop the stack and keep the named data volumes.
./scripts/local.ps1 -Down
```

Open [Harbor](http://localhost:3000). The script invokes Compose in Ubuntu and keeps a hidden WSL session open so idle shutdown cannot interrupt transfers. It requires Docker Engine, Buildx and Compose in Ubuntu. To inspect services run `wsl -d Ubuntu -u root -- docker compose ps`. The image builds once for all three Node services.

The current untracked .env selects 8100 for DynamoDB Local and 9100 for MinIO to avoid collisions with earlier native tests. For a new checkout the defaults are 8000 and 9000. If overriding either, match DYNAMO_PORT with DYNAMO_ENDPOINT and MINIO_PORT with S3_ENDPOINT and PUBLIC_S3. Keep 3000 and 4000 free. The new Docker volumes are separate from native storage.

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

## Layout and checks

| Path | Responsibility |
| --- | --- |
| apps/web | Next.js App Router, Node API adapter, drive UI, admin and transfer coordinator |
| apps/api | Express routes, regional controller, authorization, lifecycle, scan gate and telemetry |
| apps/worker | Local loop and scheduled reconciliation |
| packages/shared | Configuration, entry type, visibility, chunk size |
| packages/database | DynamoDB operations, writer admission, tickets and replication checks |
| packages/storage | S3 multipart, presigning, streaming SHA-256 |
| packages/ui | Local shadcn-style Radix button with variants |
| infrastructure/terraform | Regional modules, IAM, global edge, replication and schedules |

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

## Reference

- [Implementation and verification status](TASKS.md)
- [Architecture, schema, consistency and sequence diagrams](docs/architecture.md)
- [OpenAPI 3.1](docs/openapi.json)
- [Deployment, metrics and staging drills](docs/aws.md)
- [Failover and operator failback](docs/recovery.md)
- [Cost assumptions and calculator](docs/costs.md)

Review the open verification and scale limits before production use. No deployment is required for local development.
