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
  MD & SD --> W[Replicated writer and epoch]
  T[Singapore Scheduler and Step Functions] -->|minute tick| S
  T -->|five-minute maintenance| M
```

## Request path

Two `WEB_COMPUTE` apps run the same Next.js App Router UI and Node `/api/[...path]` handler. The adapter passes buffered JSON requests to the shared Express routes. Local Compose uses a separate listener and Next rewrite. Cloud deployments use managed regional services with AWS-managed availability across AZs; the stack has no customer-selected subnets or per-AZ application targets. Multi-AZ behavior and capacity during impairment need staging verification.

Use [harbour.dev-vansh.in](https://harbour.dev-vansh.in). The [Worker](../infrastructure/cloudflare/worker.ts) checks `/api/health?active=1` and remembers a healthy manual writer with a valid epoch for up to 5 seconds per isolate. It never replays API requests. During promotion a 503 can persist until the new writer passes admission. Static GET and HEAD requests may fall back to the other region. The regional hosts remain available for direct diagnostics. Browser sessions belong to each origin. Presigned file transfers bypass the Worker.

The [regional relay](../apps/api/relay.ts) checks the local writer record and rejects traffic during a freeze. A non-writer forwards API requests once to the configured writer with authorization and a signed viewer address. It refuses redirects and relay loops. An interrupted write may already have committed. Retry with the original idempotency key.

API responses use private/no-store. `/api/health` checks local DynamoDB and S3. Adding `?active=1` also checks writer admission. The Singapore tick runs before relay middleware. Maintenance goes through the relay to the writer. Both jobs require the scheduler credential. Verify header forwarding, cache isolation and timeouts in staging.

## Identity and access

Owner IDs are SHA-256 digests of normalized email addresses. Passwords and link passwords use randomly salted scrypt verifiers. AWS registration checks a 15-minute code sent through Mumbai SES and the original password. Verified emails on `ADMIN_EMAILS` get admin rights. Both regions use the same Global Table for accounts and 24-hour random bearer sessions. The browser keeps its token in session storage; only its digest is stored server-side. Expiry is checked at read time. Logout writes a tombstone. Local development skips email confirmation and has a separate `DEV_ADMIN` setting.

The compute roles can read the local table, use a condition check on CONTROL, and write application data. They cannot update the writer or overwrite history and migration records. Only an operator role may change the fence. Both roles can send only from the configured Mumbai identity and use its optional configuration set. If Mumbai SES is unavailable, registration cannot send codes. Existing user sign-in and file operations do not call SES. Logging, scanning, replication and scheduling use separate roles.

## Records and consistency

The on-demand Global Table uses multi-Region eventual consistency. Both replicas have point-in-time recovery. Ordinary reads use local strong consistency, which does not guarantee freshness relative to the other region. Each local transaction includes the activity record. Transaction items can arrive separately across regions.

| Partition key | Sort key | Meaning |
| --- | --- | --- |
| owner | `AUTH`, `VERIFY`, `ACCOUNT` | Login, pending registration, used and reserved bytes |
| owner | `N#id`, `V#id#uploadId` | Tree node and immutable versions |
| owner | `U#id`, `A#ms#uuid` | Regional multipart session and activity |
| `SESSION`, `LINK#digest` | token digest, `ACCESS` respectively | Expiring authentication and version-pinned share grants |
| `OPS` | `CHECK#region`, `INTEGRITY#…` | Paired probes and digest failures |
| `CONTROL`, `HISTORY`, `MIGRATION` | `STATE`, `F#ms#transitionId`, `LEGACY_STATE` | Local admission, transition history and original control snapshot |

Each request reads CONTROL/STATE with local strong consistency. The active writer binds the epoch to the request. Every metadata transaction checks the writer region, frozen flag and epoch in the same transaction. This rejects stale requests even after a round trip back to the same region. S3 writes are separate. Uncommitted bytes do not create visible versions.

The operator freezes the current writer and verifies propagation, metadata equality and object integrity before changing authority at the source. Cross-region transactions are asynchronous. A replica cannot independently claim authority during a partition. See [recovery](recovery.md).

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
