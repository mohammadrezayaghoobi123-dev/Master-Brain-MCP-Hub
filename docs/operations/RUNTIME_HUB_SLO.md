# Master Brain Runtime / Hub Service-Level Objectives

**Status:** Proposed operational targets; not measured and not production commitments.  
**Scope:** Hub↔Runtime integration only.

## Reliability and correctness

| Measure | Proposed target | Measurement required |
|---|---:|---|
| Runtime health availability | 99.5% monthly | Authenticated/unauthenticated health probe policy and external uptime monitor |
| Read request success | 99.5% monthly | HTTP outcomes grouped by endpoint |
| Confirmed append success | 99.0% monthly | Only 200/201 plus validated persisted representation |
| Duplicate writes | 0 known duplicates from automatic retry | Receiver-side dedup evidence or no-retry UNKNOWN policy |
| Unknown write outcomes | 100% quarantined | Hub dedup state and reconciliation audit |
| Auth misconfiguration | 0 fail-open starts | Startup test with missing/empty API token |
| Data integrity | 0 unverified schema coercions | Runtime-backed contract tests |

## Latency targets (initial hypotheses)

- Health DB probe: p95 ≤ 500 ms.
- Read operations: p95 ≤ 1,000 ms.
- Append: p95 ≤ 2,000 ms.
- Hub request timeout: configurable; must exceed the expected Runtime request budget and be included in UNKNOWN reconciliation guard calculations.

These are planning targets only. Establish a baseline with representative traffic before adopting them as operational SLOs.

## Error budget and response

- Any authentication fail-open, unbounded retry, or confirmed duplicate caused by client retry is a release blocker.
- A contract mismatch that prevents reads/writes is a release blocker.
- An ambiguous write must not be reclassified as failed solely because the client timed out.
- DB outage must be reflected in health readiness and must not return a healthy response.
- Error responses must not disclose secrets, connection strings, SQL details or stack traces.

## Observability

Required low-cardinality metrics:
- request count/duration/status by route and method;
- DB connectivity and query latency;
- append confirmed/rejected/ambiguous counts;
- Hub UNKNOWN count and oldest age;
- auth failures and rate-limit rejections;
- build/runtime identity and schema version.

Do not use user content, API tokens, session IDs, full hashes or other high-cardinality/sensitive values as metric labels.

## Review cadence

Review measured performance after an isolated Runtime-backed test environment exists, then again before any Staging deployment. Production targets require explicit operational approval.
