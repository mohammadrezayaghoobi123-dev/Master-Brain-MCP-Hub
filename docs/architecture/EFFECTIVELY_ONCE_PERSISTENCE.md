# Effectively-Once Persistence: Hub–Backend Evidence and Limits

**Evidence status:** PROVISIONALLY SUPPORTED for the exact Hub/Backend revisions and disposable integration environment recorded below. Deployed-production conformance is UNKNOWN.  
**As of:** 2026-12-10  
**Scope:** Canonical Hub writes through POST /api/brain/entries. This is an evidence ledger and verification specification; it does not revise the frozen API contract, data contract, database schema, authentication model, or migration policy.

## Executive statement

The Hub and the current Master_Brain Backend implement complementary duplicate-write protections:

1. The Hub derives a deterministic Idempotency-Key from the exact JSON request body it sends.
2. The Backend atomically stores the idempotency receipt, BrainEntry, and replay representation in one PostgreSQL transaction.
3. The Hub validates both the HTTP success status and the complete returned BrainEntry before marking a local interaction committed.
4. The Hub's durable SQLite UNKNOWN state prevents automatic retry when the result of a dispatched request is ambiguous. Operator resolution requires evidence outside the local dedup store.

A real Hub client was tested against the exact Backend main commit identified below using disposable PostgreSQL 16.16. The integration test passed concurrent replay, key conflict, post-commit response loss, process restart/replay, authenticated reads, deletion, CORS behavior, and legacy/canonical store isolation.

This is not a claim of mathematically unconditional exactly-once delivery. It is evidence for effectively-once persistence under the tested request identity, transaction, database, and deployment assumptions. No production deployment or production database was tested.

## Identity and protocol

### Receiver-side idempotency key

The Hub serializes the request exactly once with JSON.stringify and sends those exact bytes as the POST body. It parses that serialized body back into its JSON wire value, recursively sorts object member names, preserves array order, and hashes:

- Domain prefix: brain-entry-request-v1 followed by one newline.
- Canonical JSON: compact JSON with ECMAScript JSON.stringify semantics for primitive values.
- Digest: SHA-256, encoded as 64 lowercase hexadecimal characters.

This means the receiver-side key identifies the JSON request actually sent, including JSON.stringify conversions such as Date.toJSON. It is not the Auto-Memory interaction hash.

**Conformance vector**

- JSON request: { type: "decision", content: "A", tags: ["x", "y"], source: { tool: "manual" } }
- Canonical JSON: {"content":"A","source":{"tool":"manual"},"tags":["x","y"],"type":"decision"}
- SHA-256 input: UTF-8 bytes of brain-entry-request-v1, a newline, then the canonical JSON above.
- Expected Idempotency-Key: 15209cbab1cbf5e29197f79d9d6ac073af3873fdbdde5d369e7c3828d1997728

The vector was independently recomputed against SHA-256 during this change. Backend canonicalization uses the same JavaScript object-key sorting, primitive JSON serialization, and array-order semantics.

### Backend transaction

For a request that includes Idempotency-Key, the Backend:

1. Validates the BrainEntry request and the printable-ASCII key.
2. Begins a PostgreSQL transaction.
3. Inserts a receipt into brain_entry_idempotency using the key and canonical request hash.
4. On an existing key, compares request hashes: same request returns the stored response; different request returns HTTP 409 without writing a second entry.
5. On a new key, inserts the canonical brain_entries row and stores its complete response representation in the receipt.
6. Commits the receipt, entry, and replay result together before returning HTTP 201.

The Backend treats Idempotency-Key as an optional extension for compatibility with the published POST contract. The Hub client always sends it; the integration test also proves that a conforming POST without the header still returns HTTP 201 and does not create an idempotency receipt.

Receipt retention is currently indefinite in the application path. No automated receipt-expiry workflow was observed in the tested implementation.

### Hub local state machine

The Hub-local SQLite dedup store is separate from the receiver-side PostgreSQL idempotency table.

- PENDING is an owner-checked, time-bounded reservation before asynchronous analysis.
- UNKNOWN is durably established before dispatch. It does not expire or auto-release.
- COMMITTED is written only after a valid full BrainEntry response is received.
- A provably pre-dispatch failure may release/revert the matching owner claim. A timeout, reset, redirect uncertainty, HTTP failure, or malformed response remains ambiguous and is not automatically retried.
- An operator may resolve UNKNOWN only after independently checking the Backend outcome. Resolution is audited transactionally.

The two identities have different purposes: local Auto-Memory dedup hashes normalized interaction content, while receiver-side idempotency hashes the complete serialized BrainEntry request. A local duplicate decision can suppress equivalent interactions even when their source or type differs.

## Exact verification evidence

| Item | Exact evidence | What it establishes |
|---|---|---|
| Hub integration candidate | PR #44 head f737d013fa969bca7f465670bbaa766ca52e2486 | Exact Hub revision used by the real-client integration job |
| Hub integration merge | Merge commit bad5b45e19239afc65785a42d9875ddcdc83ec86 | The tested integration change is present on Hub main |
| Current Hub main snapshot | 454b0418272cddd05a7dc88123317be165b3e5ad | Current Hub main when this ledger was authored |
| Backend pin | Master_Brain main a2ac64f2b6d602059f7a3b2c9f31c7a4e6bc8104 | Immutable Backend source checked out by CI |
| Real integration workflow | Run 46874421627, job 143436743314 | Completed successfully; PostgreSQL 16.16; 1 integration test file and 1 test passed |
| Hub CI on PR #44 | Run 46874421549 | Completed successfully on the same Hub candidate |
| Current Hub main CI | Run 46880315485 | Completed successfully on the current Hub main snapshot |

The real integration test runs the Backend process against disposable PostgreSQL, uses the production BrainClient, and verifies:

- Concurrent same-key/same-body requests create one logical entry and return the same entry.
- Sequential replay returns the same saved entry.
- Reusing the key with a different body returns HTTP 409 and does not write a second entry.
- A POST without Idempotency-Key remains compatible with the documented API request contract.
- A response dropped after the Backend has committed leaves exactly one row.
- Restarting the Backend process and replaying the same request returns the committed entry rather than creating a duplicate.
- Authenticated recent/search/stats, DELETE, health, CORS allow/deny/preflight, and invalid-credential behavior.
- Legacy /memory/* storage and canonical /api/brain/* storage remain isolated, including separate idempotency namespaces.

These results apply only to the exact commits and disposable CI environment above. They do not prove any deployed service, production PostgreSQL instance, production key configuration, backup/restore procedure, or migration of existing data.

## Subsequent verification (2026-12-10)

The following revalidation was completed after the original 2026-12-02 evidence baseline. It does not replace the historical run records above; it adds a newer, independently pinned Hub/Backend execution.

| Item | Exact evidence | What it establishes |
|---|---|---|
| Hub candidate | PR #60 head `fb0513973c221707913301317eaf5631d7a49731` | Exact Hub revision validated by the following runs |
| Hub Integration merge | Merge commit `ec3fadbc58ea1dfbebcae2e97504084ecc46fcfe` | PR #60 merged into `integration/pr1-pr2-pr3-pr4-aligned-2026-11-13`; Main was not modified |
| Backend pin | `Master_Brain` main `489d086d38f46165084c7b6c5bf918be83f9fa0a` | Immutable Backend revision checked out and verified inside the integration workflow |
| Real Hub–Backend integration | Run `48505216964`, job `149009263187` | Successful run against disposable PostgreSQL 16.16; 1 integration test passed |
| Hub quality matrix | Run `48505217066`; jobs `149009264121`, `149009264129`, and `149009264162` | Node 22.14.0, 24, and 26 all completed successfully |
| Dependency audit | Run `48505217066`, job `149009263724` | `npm audit --audit-level=moderate` reported 0 vulnerabilities |
| Unit test suite | Run `48505217066`, Node 22.14.0 quality job | 287 passed; 1 skipped because the separately required integration environment is not present in the ordinary unit-test job |
| Native SQLite | Run `48505217066`, quality jobs | `better-sqlite3` loaded and completed a real in-memory create/insert/read smoke test |
| Static quality | Run `48505217066`, quality jobs | Lockfile metadata check, typecheck, ESLint, and TypeScript build completed successfully |

The real integration run re-exercised concurrent and sequential replay, same-key/different-payload conflict, compatibility without the optional header, response loss after Backend commit, Backend process restart and replay, authenticated reads, deletion, CORS allow/deny/preflight, and legacy/canonical store isolation. The Backend commit was verified inside the workflow before startup.

The ordinary CI job intentionally skips the environment-dependent integration test; the separate integration workflow is mandatory evidence for the pinned Backend boundary. Both workflows passed for the exact Hub candidate above. The evidence remains limited to disposable CI infrastructure and does not establish deployed-production conformance.
## Integration continuation (2026-12-10)

This continuation records the post-PR-60 Integration state. The earlier historical records remain unchanged.

| Item | Exact evidence | What it establishes |
|---|---|---|
| SQLite scale benchmark | PR #61 candidate `cba97b56082bd496110167a29c06d59f7a94e207`; run `48508179178`, job `149019321757` | Successful 10,000-row sequential CI sample on Node 24 / Ubuntu x64 / SQLite 3.54.1; 5,000 committed rows and 5,000 audited `not_stored` resolutions. This is not a concurrent or production-scale benchmark. |
| Benchmark integration merge | PR #61 merge commit `87366aa540a7fee092b834d05716189730df2164` | Benchmark harness and CI step are present in Integration. |
| Semantic capability correction | PR #64 candidate `601a05df98880dc5450b4d07dace34ef92d93a01`; merge commit `e45ebdd71ac8ed910883cf945efe12ad97b8e494` | Hub preserves the pinned Backend's `SEMANTIC_SEARCH_UNAVAILABLE` HTTP 501 as a typed error and does not retry or fall back to keyword/hybrid. |
| Semantic Backend integration | Run `48510139854`, job `149025999411` | Successful real Hub client run against pinned Backend `489d086d38f46165084c7b6c5bf918be83f9fa0a`; the semantic 501 integration assertion passed. |
| Semantic PR quality matrix | Run `48510140109` | Node 22.14.0, 24, and 26 quality jobs plus moderate-or-higher dependency audit completed successfully. |
| Windows SQLite test harness correction | PR #65 candidate `68f31bc2fc66672f48f9e619319189196f112d46`; merge commit `1d6b9068f951a467ed92eba6d90c47ae7b9de5f4` | Test-only fix closes both simulated SQLite middleware handles before temp cleanup and relaxes a host-sensitive 250 ms assertion to a 1 s bound, still below the 5 s default busy wait. No runtime SQLite behavior changed. |
| Final unit test suite | Run `48511188098`, Node 22.14.0 job `149029578698` | 292 passed; 1 skipped because the real Backend environment is exercised by the separate integration workflow. |
| Final Hub CI and dependency audit | Run `48511188098` | Node 22.14.0, 24, and 26 quality jobs passed; npm audit completed successfully. |
| Final real Hub–Backend integration | Run `48511187959`, job `149029578061` | Pinned Backend verification, isolated PostgreSQL initialization, Hub/Backend integration, and process-restart workflow completed successfully. |
| Integration head at the PR #66 evidence snapshot | `1d6b9068f951a467ed92eba6d90c47ae7b9de5f4` | Exact Integration snapshot after PR #65 and before the evidence-ledger update. |
| Main comparison at that snapshot | Main `07c0a5c392a50fbd1b4adde93be033f406e76243`; Integration `1d6b9068f951a467ed92eba6d90c47ae7b9de5f4` | At that snapshot, Integration was 171 commits ahead and 0 behind; Main was an ancestor and was not modified. |
| Subsequent documentation-only Integration updates | PR #66 merge `277058c55096220df77040a467db395233a572f3`; PR #67 merge `ad142fefc67437819d94e4e73f114d96f7edcb9a` | PR #66 recorded verification evidence; PR #67 recorded cross-repository integration gaps. Neither changed runtime code. |
| Current Integration snapshot before this documentation update | `ad142fefc67437819d94e4e73f114d96f7edcb9a` | Exact Hub Integration head before PR #68. |
| Current Main comparison | Main `07c0a5c392a50fbd1b4adde93be033f406e76243`; Integration `ad142fefc67437819d94e4e73f114d96f7edcb9a` | Integration is 175 commits ahead and 0 behind; Main remains an ancestor and was not modified. |
| Windows local verification | PR #65 candidate `68f31bc2fc66672f48f9e619319189196f112d46`; Windows worktree on `DESKTOP-28HGRFT` | `tests/dedup-two-phase.test.ts`: 107/107 passed in 40.49 s; full local unit suite: 287 passed, 1 skipped in 77.19 s. The real Backend integration test is intentionally skipped in ordinary local/unit jobs and is verified separately in CI. |
| Windows semantic focused verification | PR #64 candidate `601a05df98880dc5450b4d07dace34ef92d93a01`; Windows worktree | BrainClient and search-mode contract tests: 49/49 passed; lockfile check, ESLint, TypeScript typecheck, and build passed. |

The semantic result is deliberately narrow: it proves that the Hub reports the pinned Backend's current unavailability honestly. It does not implement vector retrieval or establish semantic ranking quality. The 10k SQLite benchmark is sequential and single-process; multi-process contention, crash/restart under load, representative Windows storage, and production-scale durability remain separate proof obligations.

## Known limitations and unresolved risks

1. **No deployed conformance:** the tested Backend commit is on the repository's main branch, but no production or staging deployment identity was supplied or verified. Deployment conformance remains UNKNOWN.
2. **Separate memory surfaces:** legacy /memory/* writes use memory and memory_idempotency. Canonical /api/brain/* writes use brain_entries and brain_entry_idempotency. No cross-surface synchronization, migration, unified search, or reconciliation is implemented or claimed.
3. **Single service identity:** the Backend currently uses one configured API_TOKEN rather than per-user or per-tenant principals. The idempotency-key namespace is global to that service. It must not be interpreted as tenant isolation. A future multi-tenant identity model requires a separately approved key-scope and data-contract design.
4. **No atomic transaction across Hub and Backend stores:** Hub SQLite and Backend PostgreSQL are separate systems. UNKNOWN quarantine plus receiver-side idempotency and operator reconciliation reduce duplicate risk; they do not form a distributed transaction.
5. **Payload stability matters:** replay protection requires the same key and same canonical request. If an operator resolves an interaction and a later model analysis produces a different summary, tags, source, or metadata, the serialized request and idempotency key may differ. The local UNKNOWN state is therefore still important.
6. **Host and database resilience:** production persistence path, PostgreSQL backup/restore, disaster recovery, monitoring, alerting, rate limits, secret rotation, and rollback have not been verified by this integration run.
7. **No global memory unification claim:** the canonical Brain API is a separate store from legacy memory. Convergence requires an explicit migration plan, evidence of data ownership, idempotent backfill, reconciliation, and rollback criteria.

8. **Local audit integrity:** SQLite triggers reject ordinary `UPDATE` and `DELETE` operations on `unknown_resolutions`. This does not protect against a privileged process that can drop triggers, rewrite the schema, or replace the database file. The local audit is not tamper-proof or externally anchored; external trusted verification remains unresolved.

## Falsification criteria

The effectively-once claim must be rejected or downgraded if any of the following occurs against a claimed revision:

- Concurrent identical requests with one key create more than one BrainEntry.
- Same-key/same-body replay returns a different logical entry or changes stored state.
- Same-key/different-body reuse does not produce a deterministic conflict.
- A committed write followed by response loss and Backend restart creates a second entry on replay.
- The documented no-header POST compatibility path stops returning HTTP 201.
- An UNKNOWN row is automatically expired, overwritten, or retried without owner-checked proof or audited operator resolution.
- A malformed or incomplete success response is treated by the Hub as a confirmed persistence result.
- Legacy /memory/* and canonical /api/brain/* data are silently mixed without an explicit migration and reconciliation protocol.

## Release decision

**PROVISIONALLY SUPPORTED in disposable CI; NOT VERIFIED for deployment or production.**

Do not claim production exactly-once behavior, merge a data-store unification, or deploy solely on the basis of these tests. The next proof boundary is an identified staging deployment, a production-equivalent PostgreSQL configuration, backup/restore and migration/rollback rehearsal, secret/identity controls, and an observed end-to-end replay test against that deployed revision.

## Snapshot refresh after PR #68 (2026-12-10)

| Item | Exact evidence | What it establishes |
|---|---|---|
| Current Integration head | `56df3970cf30c2ecbdde4eb1ce705d6202db6e85` | Exact Integration snapshot after PR #68's documentation-only evidence refresh. |
| Current Main head | `07c0a5c392a50fbd1b4adde93be033f406e76243` | Main remains unchanged. |
| Main-to-Integration comparison | GitHub compare: 177 ahead, 0 behind; merge base `07c0a5c392a50fbd1b4adde93be033f406e76243` | Integration contains Main as an ancestor; no Main merge or rewrite was performed. |
| Backend integration pin | `Master_Brain` main `489d086d38f46165084c7b6c5bf918be83f9fa0a` | Current Integration workflow still checks out and verifies this exact Backend source revision. |

This snapshot refresh does not change the earlier run-specific test evidence or its PROVISIONALLY SUPPORTED classification. The 177-commit delta is not a measure of project completion, and it does not prove Ledger, live Dashboard, trusted Security Engine, staging, or production integration.
