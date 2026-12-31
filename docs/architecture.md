# Harbor architecture

```mermaid
flowchart TD
  C[Browser] -->|HTTPS| E[Cloudflare Worker]
  E --> M[Amplify Hosting · Next.js Mumbai]
  E --> S[Amplify Hosting · Next.js Singapore]
  M <-->|Relay to current writer| S
  M --> MD[(DynamoDB Mumbai)]
  S --> SD[(DynamoDB Singapore)]
  MD <-->|Global Tables| SD
  M --> MS[(S3 Standard Mumbai)]
  S --> SS[(S3 Standard Singapore)]
  MS <-->|versioned CRR| SS
  C -->|presigned active bucket only| MS & SS
  M & S --> W[(Writer state and tickets · Singapore)]
  T[Singapore Scheduler and Step Functions] -->|minute tick| S
  T -->|five-minute maintenance| S
```

## Request path

Two `WEB_COMPUTE` apps run the same Next.js App Router UI and Node `/api/[...path]` handler. The adapter passes buffered JSON requests to the shared Express routes. Local Compose uses a separate listener and Next rewrite. Cloud deployments use managed regional services with AWS-managed availability across AZs; the stack has no customer-selected subnets or per-AZ application targets. Multi-AZ behavior and capacity during impairment need staging verification.

Use [harbour.dev-vansh.in](https://harbour.dev-vansh.in). The [Worker](../infrastructure/cloudflare/worker.ts) checks `/api/health?active=1` and remembers a healthy writer for up to 15 seconds per isolate. It never replays API requests. During promotion a 503 can persist until the new writer passes admission. Static GET and HEAD requests may fall back to the other region. The regional hosts remain available for direct diagnostics. Browser sessions belong to each origin. Presigned file transfers bypass the Worker.

The [regional relay](../apps/api/relay.ts) checks the Singapore control record and rejects traffic during a freeze. A non-writer forwards API requests once to the configured writer with authorization and a signed viewer address. It refuses redirects and relay loops. An interrupted write may already have committed. Retry with the original idempotency key.

API responses use private/no-store. `/api/health` checks local DynamoDB and S3. Adding `?active=1` also checks writer admission. The Singapore tick runs before relay middleware. Maintenance goes through the relay to the writer. Both jobs require the scheduler credential. Verify header forwarding, cache isolation and timeouts in staging.

## Identity and access

Owner IDs are SHA-256 digests of normalized email addresses. Passwords and link passwords use randomly salted scrypt verifiers. AWS registration checks a 15-minute code sent through regional SES and the original password. Verified emails on `ADMIN_EMAILS` get admin rights. Both regions use the same Global Table for accounts and 24-hour random bearer sessions. The browser keeps its token in session storage; only its digest is stored server-side. Expiry is checked at read time. Logout writes a tombstone. Local development skips email confirmation and has a separate `DEV_ADMIN` setting.

Regional compute roles grant local table and object operations, scoped access to the arbiter, regional SES, and cross-region replication/health metadata. Only Singapore gets routing write access. CloudWatch metric reads and Cost Explorer reads require broad resource scope; the API checks admin membership and filters costs by project tag. Restrict account access accordingly. Logging, scanning, replication and scheduling have separate roles. User isolation is enforced in the application; the compute role can read multiple owners' data. Never send AWS credentials to the client.

## Records and consistency

The on-demand Global Table uses multi-Region eventual consistency. Both replicas and the separate control table have point-in-time recovery. Ordinary reads use local strong consistency, which does not guarantee freshness relative to the other region. Each local transaction includes the activity record. Transaction items can arrive separately across regions.

| Partition key | Sort key | Meaning |
| --- | --- | --- |
| owner | `AUTH`, `VERIFY`, `ACCOUNT` | Login, pending registration, used and reserved bytes |
| owner | `N#id`, `V#id#uploadId` | Tree node and immutable versions |
| owner | `U#id`, `A#ms#uuid` | Regional multipart session and activity |
| `SESSION`, `LINK#digest` | token digest, `ACCESS` respectively | Expiring authentication and version-pinned share grants |
| `OPS` | `CHECK#region`, `INTEGRITY#…` | Paired probes and digest failures |
| control table: `CONTROL`, `PENDING`, `HISTORY` | `STATE`, serialized item key, `F#ms#transitionId` | Writer, pending revisions, transition history |

The nonreplicated Singapore table is the writer authority. A Mumbai write acquires exclusive tickets for all affected keys in one Singapore transaction conditional on an unfrozen Mumbai writer. It commits a revision-checked transaction in Mumbai, then records the expected revisions in Singapore. A known cancellation releases its tickets. An ambiguous result leaves a blocking ticket. Singapore writes include the admission condition in the **same** regional transaction as the data. There is no fallback to a second independent writer.

Promotion freezes admission and waits for every pending latest revision to appear in Singapore. Conditional ticket deletion protects against a superseding write. AWS deletes create revisioned tombstones with a seven-day TTL. Expired items can disappear through TTL. Conditional conflicts retry selected operations with jitter; stale changes can receive 409 and require a reload. Concurrent ordinary edits are serialized at commit; the latest accepted edit can supersede an earlier one. Global Tables' last-writer-wins behavior cannot merge independently edited quotas or folder graphs. Direct table changes bypass these safeguards. See [recovery](recovery.md) for unresolved writes and failback.

## File publication

```mermaid
sequenceDiagram
  participant C as Browser
  participant A as Active app
  participant D as Fenced metadata
  participant B as Active bucket
  C->>A: Upload UUID, target, size, SHA-256
  A->>D: Reserve quota once and store multipart binding
  A-->>C: Session status and existing part numbers
  loop Missing 8 MiB parts
    C->>A: Request regional signature
    C->>B: Presigned PUT
  end
  C->>A: Complete using same UUID
  A->>B: Check part sizes and assemble if absent
  loop Bounded verification windows
    A->>B: GET bytes with ETag precondition on subsequent ranges
    A->>D: Save digest state and offset if more bytes remain
    A-->>C: 202; repeat completion while verifying
  end
  A->>D: Publish version, node, accounting and done state atomically
  A-->>C: 200 and stable file ID
```

Clients hash the source before uploading. The server checks the assembled object, using 32 MiB verification windows in AWS for large objects. Upload signatures last up to 15 minutes. Download signatures last up to five minutes, capped by link expiry. Clients verify downloaded bytes. A missing active replica prevents a new download (503). Owner downloads are separate from public sharing. AWS sharing and link redemption require `GuardDutyMalwareScanStatus=NO_THREATS_FOUND`. Local link creation uses ClamAV with a 25 MiB limit.

Private SSE-S3 buckets block public access, require TLS for clients and use distinct immutable keys per upload. Two [CRR rules](../infrastructure/terraform/replication.tf) copy completed objects and eligible delete markers, with replica modification sync for metadata such as tags. CRR is asynchronous. Unfinished multipart uploads, existing objects predating a rule, permanent version deletes and lifecycle expiration do not automatically mirror like new PUTs. Both buckets abort incomplete uploads after two days, expire noncurrent versions after seven days and expire probe objects after two days. App versions have distinct keys and remain current until purged; storage includes retained versions and trash.

Maintenance queries the `due` index across 16 shards and rechecks base records. It resumes finishing sessions, releases abandoned reservations after 24 hours and purges 30-day trash. It checks its time budget between records; deep trees or slow individual operations can exceed the proxy timeout. Failed work remains eligible for a future run. Local development uses a one-minute loop and paginated scans. Both the full-drive listing and failback snapshots are memory-bound at large scale.
