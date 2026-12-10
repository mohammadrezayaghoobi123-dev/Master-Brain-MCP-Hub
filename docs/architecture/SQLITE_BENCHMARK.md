# SQLite Dedup Benchmark

**Status:** Benchmark harness implemented; production-scale performance remains UNKNOWN.  
**Method:** Synthetic hashes in a temporary SQLite database; native `better-sqlite3`; no external services or user data.  
**Command:** `npm run benchmark:dedup -- --rows=10000`

## What is measured

The harness reports elapsed time, operations per second, and p50/p95/p99 per-operation latency for:

- `claim`
- `markUnknown`
- `commit`
- `listUnknown(limit=1000)`
- `resolveUnknown`
- `status`

It checks final state invariants (`committed` rows remain committed, `not_stored` rows are removed, and no UNKNOWN rows remain). It requires the native SQLite backend and removes its temporary database on both success and failure. It does not impose an absolute latency threshold; timing varies with filesystem, antivirus, journal/synchronous settings, and runner hardware.

## Initial local smoke sample

One 100-row sample on Windows x64, Node v24.22.0, SQLite 3.54.1:

| Operation | Throughput | p50 | p95 | p99 |
|---|---:|---:|---:|---:|
| `claim` | 3 ops/s | 248.94 ms | 510.61 ms | 796.98 ms |
| `markUnknown` | 4 ops/s | 234.71 ms | 595.45 ms | 773.68 ms |
| `commit` | 5 ops/s | 135.93 ms | 394.16 ms | 548.69 ms |
| `listUnknown(limit=1000)` | 1,326 ops/s | 0.66 ms | 1.08 ms | 1.88 ms |
| `resolveUnknown` | 5 ops/s | 179.34 ms | 393.29 ms | 478.12 ms |
| `status` | 2,637 ops/s | 0.25 ms | 0.94 ms | 1.33 ms |

This is a small, single-process diagnostic sample, not a production benchmark. The unusually high write latency is a signal to investigate on representative storage and CI/Linux runners; it is not sufficient evidence to change SQLite durability settings. No WAL or `synchronous` setting is changed by this benchmark.

## CI policy and remaining evidence

CI runs a 10,000-row single-process benchmark on Node 24 to verify that the harness and state transitions execute. This is not a production-scale performance claim. A release-grade benchmark still needs 10k/100k-row workloads, concurrent reader/writer contention, representative Windows and Linux storage, restart/crash recovery, and explicit durability trade-off testing. Any change to journal mode or synchronous durability requires separate design review and falsification tests.