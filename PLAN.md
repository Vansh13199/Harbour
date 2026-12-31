# Harbor rollout plan

| Phase | Exit condition | Status |
| --- | --- | --- |
| Local baseline | Restore the existing drive, check file integrity, isolation, browser workflows and restart recovery | Complete |
| Regional application | One Next.js build per region from a shared commit; regional storage, shared identity, fenced writes, recovery worker and admin telemetry | Implemented |
| Infrastructure | Reusable regional module, edge selection for all methods, asynchronous replication, alarms, CI and approval-gated releases | Offline plans reviewed; 68 adds per fresh environment |
| Verification | Local integration, browser, simulated failover, release build, dependency audits, Terraform checks and [cost estimate](docs/costs.md) | Complete locally; see [evidence](TASKS.md) |
| Staging | Approve account access, review a fresh plan against isolated state and approve billable resources. Test TLS, IAM, replication, health routing, lost responses, partial uploads and operator failback | Awaiting authorization |
| Production | Accept measured recovery times and observed missing writes/bytes, control dependency, data residency, budgets, alert delivery and restore procedure. Review a separate production plan and authorize it explicitly | Blocked on staging and separate approval |

The implementation stops before provisioning. The offline fixture cannot establish resource availability, existing-state changes or AWS runtime behavior. Never apply a fixture plan. The release workflow only builds existing apps.

## Decisions to revisit after staging

- Measure end-to-end latency of Mumbai transactions using the Singapore arbiter. Loss of that dependency pauses protected traffic. A requirement to tolerate either region disappearing while still accepting writes would require another independent coordination mechanism.
- Compare replication backlog with drain capacity during bursts. Measure large-file SHA-256 throughput within the HTTP integration timeout and the time/cost of scanning and hashing both replicas while frozen.
- Review shared rate limits, paginated listings, retention, malware scan coverage, tagged costs and administrative access with expected tenant count and file sizes. Keep releases schema-compatible across both regions.

See [architecture](docs/architecture.md), [AWS review](docs/aws.md) and [recovery procedures](docs/recovery.md).
