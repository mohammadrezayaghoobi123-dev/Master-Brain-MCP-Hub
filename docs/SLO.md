# Service Level Objectives — Measurement Baseline

Status: NOT MEASURED / TARGETS NOT SET
Date: 2026-12-01

No SLO target is asserted by WP-01. A number becomes a target only after a reproducible baseline and an explicit decision.

## Required service indicators

| SLI | Measurement definition | Current value | Target |
|---|---|---:|---|
| Append latency | Client-observed p50/p95/p99 for successful append, with N and warm-up documented | NOT MEASURED | NOT SET |
| Recent latency | Client-observed p50/p95/p99 by limit and optional type | NOT MEASURED | NOT SET |
| Search latency | Client-observed p50/p95/p99 by query and tag scenario | NOT MEASURED | NOT SET |
| Availability | Successful verified health probes / all valid probes over a stated window | NOT MEASURED | NOT SET |
| Error rate | HTTP/network failures by normalized class | NOT MEASURED | NOT SET |
| Timeout rate | Requests terminated by the configured client timeout / total attempts | NOT MEASURED | NOT SET |
| Memory-write outcome ambiguity | Writes whose result cannot be established after a transport failure | NOT MEASURED | NOT SET |

## Measurement record requirements

Each measurement must include Runtime SHA, Hub SHA, OS/hardware, Node version, PostgreSQL version, database dataset size, N, concurrency, warm-up, exact command/script version, observation window, and raw result artifact.

## Safety constraints

- Do not use production writes to generate a benchmark dataset.
- Do not claim a green unit test as an availability SLI.
- Do not retry an append after an ambiguous result unless a separately proven idempotency contract authorizes it.
- SLO targets remain NOT SET until the baseline and decision record exist.
