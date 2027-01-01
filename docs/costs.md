# Historical estimate for the original architecture

This example predates the switch to Cloudflare Workers and local writer fencing. Exclude the former CloudFront, KVS and API Gateway components when estimating the current design. Include retained backups and the archived DynamoDB table. Use actual billed usage for operational decisions.

**US$35.28 per 30 days for one example environment** with Mumbai active and Singapore warm. Two continuously running environments with identical traffic would be about **$70.56**. This is a workload estimate before credits, free tiers, taxes, support and negotiated pricing. No resources were created and no account billing data was queried.

Run `node scripts/estimate-cost.mjs` for the offline calculation. To model another workload, pass the path to a JSON object overriding numeric fields in [the calculator](../scripts/estimate-cost.mjs), for example `{"retainedGB":200,"newGB":25,"downloadsGB":100}`. Also adjust request counts, scan counts, compute time and overhead for the new workload. The script does not fetch prices or submit anything to AWS.

## Assumptions and arithmetic

50 GB average retained **per bucket** including trash and versions, 5 GB of new files in 1,000 objects, 20 GB of direct Mumbai downloads, 100,000 user app requests (40,000 dynamic), 2 GB of UI/API delivery and four releases to both apps at five build minutes per app. Assume India edge pricing. A healthy month has 43,200 controller ticks, each invoking the controller, two regional checks and a public check, plus 8,640 maintenance requests. This gives 221,440 compute calls and 151,840 public edge requests. Presigned file transfers bypass the edge.

| Service | USD basis | Monthly USD |
| --- | --- | ---: |
| S3 Standard | 100 GB × $0.025 | 2.50 |
| S3 requests | 50k PUT-class including replica writes × $0.005/1k; 100k GET-class × $0.0004/1k | 0.29 |
| CRR transfer | 5 GB Mumbai → Singapore × $0.086 | 0.43 |
| Direct downloads | 20 GB × $0.1093 | 2.19 |
| GuardDuty Malware Protection for S3 | Budget both copies: 5 GB × ($0.1125 + $0.135) and 9,640 objects including probes × ($0.271 + $0.323)/1k | 6.96 |
| DynamoDB on demand | 2M billable write/replicated write units × $0.71/M and 2M read units × $0.1425/M across both regions | 1.71 |
| DynamoDB storage and PITR | 2 GB combined including replica, index and arbiter × ($0.285 + $0.228) | 1.03 |
| Amplify SSR | $0.30/M calls plus mean 0.25 GB-second/call × $0.0000555556/GB-second | 3.14 |
| Amplify builds, hosting, delivery | 40 min × $0.01, 2 GB × $0.023, 2 GB × $0.15 | 0.75 |
| HTTP APIs | 195,040 Mumbai × $1.05/M; 86,400 Singapore × $1.25/M | 0.31 |
| CloudFront, function, KVS | HTTPS $1.20/M, function $0.10/M, edge reads $0.03/M, $0.109/GB, ten management operations × $0.001 | 0.43 |
| Scheduler and Standard Step Functions | 51,840 invocations at $1/M and one $0.000025 transition each | 1.35 |
| CloudWatch | Allow 40 billed request/replication metrics × $0.30 and two $0.10 alarms | 12.20 |
| Other services | Small-use allowance for logs, metric and cost queries, SES, DNS, object tags and incidental transfer | 2.00 |
| **Total from unrounded inputs** | | **35.28** |

## What could move the bill

- The 40 paid metrics and compute duration are planning assumptions. Each extra 0.25 GB-second per compute request adds about $3.08/month at this load. Each additional continuous S3 metric adds about $0.30. Inspect actual metrics, logs and durations before committing to a budget. Avoid keeping idle staging online without a budget.
- Scanning all 8,640 monthly probe objects in both buckets alone would cost about $5.13 in request charges. Destination scan behavior and service eligibility must be checked in staging. The worksheet budgets both copies conservatively. Failed scans, retries, higher file counts and retained versions can change the result.
- The controller probes the edge before reading KVS management state. Two management calls every minute during a persistent route fault would add **$86.40** per month. Investigate sustained route errors promptly. A KVS read at the edge uses a different rate.
- Database inputs count **billable units**, including transaction multipliers, arbiter tickets, strongly consistent reads, replicated writes, TTL and index updates. The table, probes and activity history can grow. Adjust for item size, retries and cross-region coordination traffic. Per-process Cost Explorer caching can be ineffective during cold starts.
- A full failback reads every retained application version from each bucket and scans both tables. For 50 GB of versions per side, an operator downloading both over the public internet could add roughly $11.47 of transfer at $0.1093/GB and $0.12/GB, plus requests. Singapore → Mumbai replication is about $0.09/GB. Repeated repairs, initial backfill, long outages, additional backups, external alerting, domains, state storage and CI minutes are outside the steady-state model. The $2 allowance is not a cap.

Rates use public [AWS Price List](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/index.json) regional offers for `ap-south-1` and `ap-southeast-1` and the global CloudFront offer. Check current [Amplify](https://aws.amazon.com/amplify/pricing/), [CloudFront](https://aws.amazon.com/cloudfront/pricing/pay-as-you-go/), [S3](https://aws.amazon.com/s3/pricing/), [DynamoDB](https://aws.amazon.com/dynamodb/pricing/on-demand/), [GuardDuty](https://aws.amazon.com/guardduty/pricing/), [CloudWatch](https://aws.amazon.com/cloudwatch/pricing/), [API Gateway](https://aws.amazon.com/api-gateway/pricing/), [Scheduler](https://aws.amazon.com/eventbridge/pricing/) and [Step Functions](https://aws.amazon.com/step-functions/pricing/) prices before authorizing a live deployment.
