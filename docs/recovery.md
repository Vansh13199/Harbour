# Regional operation and recovery

Harbour has one writer. Mumbai starts at epoch 1. Singapore holds a replica of the same metadata table and a separate S3 bucket. The two buckets retain bidirectional replication, versioning and malware checks. Ordinary Mumbai requests do not call a remote control service. Singapore hosts scheduled monitoring and maintenance orchestration. A Singapore outage can delay that background work and cross-region metrics. Monitor the backlog and verify cleanup after recovery.

## Migration

1. Confirm the AWS account, PITR and deletion protection. Create on-demand DynamoDB backups of the existing table in each region and the old control table in Singapore. Wait for AVAILABLE. Store the region and backup ARN pairs as a JSON array in a restricted file outside source control. Verify the two S3 version inventories, replication status and SHA-256 of every live file version. Keep the original buckets.
2. Keep Mumbai primary throughout. Block concurrent operator switches. Grant the compute roles local ConditionCheckItem on CONTROL before upgrading. Pause both legacy schedules, wait for in-flight runs to finish and ensure there are no pending tickets. Resolve uncertain tickets through the old controller before continuing. Stop if metadata differs. Do not run the old controller again after migration.
3. Run the following commands from the repository root using a trusted operator profile with boto3. The first invocation is read-only.

```bash
python scripts/migrate-control.py --account "$ACCOUNT_ID" --table "$TABLE" --backups "$BACKUPS"
python scripts/migrate-control.py --account "$ACCOUNT_ID" --table "$TABLE" --backups "$BACKUPS" --commit
```

The script refuses pending tickets, unknown keys, divergent snapshots and conflicting existing records. It copies history, archives the original state under MIGRATION/LEGACY_STATE and creates CONTROL/STATE last. It verifies every original row and migrated value in both replicas. An interrupted run is repeatable if the snapshots still match. For a new empty deployment without a legacy store, conditionally create CONTROL/STATE once from Mumbai with writer ap-south-1, epoch 1 and frozen false. Never reset an existing fence.
4. Deploy both apps with promotion locked to Mumbai. Verify both direct health endpoints, active writer admission and replicated metadata again. Deploy the Worker only after the new API advertises manual mode. Remove the legacy runtime grants through Terraform. Verify the plan contains only intended updates and the two forget actions. Leave the old table and backups intact. Enable schedules only after checking both workflows. Never roll back to code that uses the legacy authority while the new writer is accepting transactions.

## Planned promotion and return

Use a separate operator identity with local source transaction/update rights on CONTROL and HISTORY, consistent reads and scans of both replicas, and GetObject on both buckets. App roles cannot perform promotion. Load the current writer's approved server environment including TABLE, HARBOR_REGION, ACCOUNT_ID, BUCKET, EMAIL_FROM, ORIGIN, MUMBAI_URL, SINGAPORE_URL, ORIGIN_HASH and TICK_HASH. Set MODE=aws and remove local endpoint overrides. Check each account, region and table independently. Confirm signed GET access, replication metrics, both health endpoints and a recent paired checkpoint before starting. Schedule a short write interruption. Disable other direct writers and prevent parallel operator changes.

```bash
# Mumbai environment
CONFIRM="PROMOTE:${TABLE:?}:ap-southeast-1" pnpm exec tsx scripts/failback.ts ap-southeast-1
# Later, after switching to the Singapore environment and confirming replication
CONFIRM="PROMOTE:${TABLE:?}:ap-south-1" pnpm exec tsx scripts/failback.ts ap-south-1
```

The CLI conditionally freezes the current writer, waits for the same freeze ID in both regions, compares all metadata, and streams both copies of each live version to check length, replication status and SHA-256. It also verifies the source checkpoint in both buckets. Full scans consume memory and read capacity proportional to the dataset. Any mismatch blocks promotion. After convergence, rerun the same command to resume a frozen handover. For an ambiguous commit read both records before retrying. Never edit a replica to force promotion. Successful commit advances the epoch and records history at the source. Wait for target admission and verify the public API, a fresh upload, a cross-region download and quota.

If the current writer cannot be fenced or the source is unreachable, restore connectivity first. This eventual-consistency design cannot safely prove a remote writer has stopped during a partition. An outage of the standby alone does not freeze the writer. During a freeze clients can receive 503. Reuse idempotency keys and verify completion before retrying interrupted writes. Presigned links remain scoped to the issuing bucket. Resume multipart transfers with the same file and upload ID. Moving between regions requires sending every part again because multipart IDs do not replicate.
