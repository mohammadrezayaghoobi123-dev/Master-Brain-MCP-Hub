# SQLite Dedup Benchmark

**Status:** Benchmark harness implemented; production-scale performance remains UNKNOWN.  
**Method:** Synthetic hashes in a temporary SQLite database; native `better-sqlite3`; no external services or user data.  
**Command:** `npm run benchmark:dedup -- --rows=10000`

## What is measured

The harness reports elapsed time, operations per second, and p50/p95/p99 per-operation latency for:

- `claim`
- `markUnknown`
- `commit`
- `unknownStats+listUnknown(limit=1000)`
- `resolveUnknown`
- `status`

It checks final state invariants (`committed` rows remain committed, `not_stored` rows are removed, and no UNKNOWN rows remain). It requires the native SQLite backend and removes its temporary database on both success and failure. It does not impose an absolute latency threshold; timing varies with filesystem, antivirus, journal/synchronous settings, and runner hardware.

## Initial local smoke sample

One 100-row sample on Windows x64, Node v24.22.0, SQLite 3.54.1:

| Operation | Throughput | p50 | p95 | p99 |
|---|---:|---:|---:|---:|
| `claim` | 7 ops/s | 128.33 ms | 212.25 ms | 308.93 ms |
| `markUnknown` | 6 ops/s | 147.24 ms | 284.52 ms | 440.46 ms |
| `commit` | 7 ops/s | 132.73 ms | 215.98 ms | 277.80 ms |
| `unknownStats+listUnknown(limit=1000)` | 725 ops/s | 1.35 ms | 2.94 ms | 3.83 ms |
| `resolveUnknown` | 8 ops/s | 128.31 ms | 204.73 ms | 277.72 ms |
| `status` | 2,700 ops/s | 0.23 ms | 0.61 ms | 0.86 ms |

This is a small, single-process diagnostic sample, not a production benchmark. The unusually high write latency is a signal to investigate on representative storage and CI/Linux runners; it is not sufficient evidence to change SQLite durability settings. No WAL or `synchronous` setting is changed by this benchmark.

## CI scale sample (10,000 rows)

The 10,000-row run completed successfully on GitHub Actions for Hub candidate `cba97b56082bd496110167a29c06d59f7a94e207`, run `48508179178`, job `149019321757`. Environment: Node v24.22.3, Ubuntu Linux x64, SQLite 3.54.1. The dataset ended with 5,000 committed rows and 5,000 `not_stored` resolutions; all state invariants passed.

| Operation | Throughput | p50 | p95 | p99 |
|---|---:|---:|---:|---:|
| `claim` | 2,425 ops/s | 0.40 ms | 0.53 ms | 0.68 ms |
| `markUnknown` | 2,230 ops/s | 0.46 ms | 0.59 ms | 0.68 ms |
| `commit` | 2,500 ops/s | 0.40 ms | 0.46 ms | 0.63 ms |
| `unknownStats+listUnknown(limit=1000)` | 1,386 ops/s | 0.47 ms | 1.30 ms | 3.91 ms |
| `resolveUnknown` | 1,187 ops/s | 0.82 ms | 1.17 ms | 1.51 ms |
| `status` | 83,274 ops/s | 0.011 ms | 0.014 ms | 0.025 ms |

This is a successful 10k-row single-process CI sample, not a production-scale or concurrent workload result. The Windows sample above is substantially slower and demonstrates why runner results cannot be generalized to the user's deployment host. No durability setting was changed.

## CI policy and remaining evidence

The final 10,000-row single-process benchmark passed on Node 24 for Hub candidate `cba97b56082bd496110167a29c06d59f7a94e207` (run `48508179178`, job `149019321757`). This verifies the harness and state transitions at that dataset size; it does not establish concurrent or production-scale performance. This is not a production-scale performance claim. A release-grade benchmark still needs 10k/100k-row workloads, concurrent reader/writer contention, representative Windows and Linux storage, restart/crash recovery, and explicit durability trade-off testing. Any change to journal mode or synchronous durability requires separate design review and falsification tests.