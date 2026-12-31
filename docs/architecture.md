# Harbor architecture

```mermaid
flowchart TD
  C[Browser] -->|HTTPS| CF[CloudFront viewer request function]
  CF -->|active-region| KV[CloudFront KeyValueStore]
  CF -->|normally| MA[Mumbai HTTP API]
  CF -->|after promotion| SA[Singapore HTTP API]
  MA --> M[Amplify Hosting · Next.js Mumbai]
  SA --> S[Amplify Hosting · Next.js Singapore]
  M --> MD[(DynamoDB Mumbai)]
  S --> SD[(DynamoDB Singapore)]
  MD <-->|Global Tables| SD
  M --> MS[(S3 Standard Mumbai)]
  S --> SS[(S3 Standard Singapore)]
  MS <-->|versioned CRR| SS
  C -->|presigned active bucket only| MS & SS
  M & S --> W[(Writer state and tickets · Singapore)]
  T[Singapore Scheduler and Step Functions] -->|minute tick| SA
  T -->|five-minute maintenance| CF
  S -->|conditional route update| KV
```

## Request path

Two `WEB_COMPUTE` apps run the same Next.js App Router UI and Node `/api/[...path]` handler. The adapter passes buffered JSON requests to the shared Express routes. Local Compose uses a separate listener and Next rewrite. Cloud deployments use managed regional services with AWS-managed availability across AZs; the stack has no customer-selected subnets or per-AZ application targets. Multi-AZ behavior and capacity during impairment need staging verification.

The AWS-assigned hostname or optional Route 53 A/AAAA aliases point to a single CloudFront distribution. Each HTTPS origin is a regional API Gateway HTTP proxy that opens a separate request to Amplify Hosting. This avoids chaining the distribution directly to Amplify's own edge. The proxy adds cost and a 30-second integration timeout. API bodies are limited to 32 KiB. File bytes go directly between the browser and the regional bucket.

[CloudFront origin-group failover](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/high_availability_origin_failover.html) only retries GET, HEAD and OPTIONS. Harbor's [viewer-request function](../infrastructure/terraform/edge.js) reads `active-region` and selects an origin **before** each GET, HEAD, OPTIONS, POST, PUT, PATCH and DELETE. Unknown routing state yields 503. No automatic replay of an in-flight write occurs. An old edge location can still send traffic to the former writer until propagation completes; protected APIs reject it.

The distribution uses `CachingDisabled`, `AllViewerExceptHostHeader`, HTTPS and zero error TTLs. Express, the dynamic Next handler and Amplify API headers specify private/no-store. The function overwrites the viewer and region headers and removes client-supplied origin tokens. CloudFront adds its own secret at the origin. The app checks its digest, the selected region and a consistent read of writer state. Direct regional `/api/health` checks local DynamoDB and S3; edge health also checks writer admission. `/api/internal/tick` uses its own scheduler credential and runs only in Singapore. Maintenance requires both credentials. The public UI shell contains no user data. Validate header forwarding, browser isolation and cache behavior over the complete chain in staging.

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
