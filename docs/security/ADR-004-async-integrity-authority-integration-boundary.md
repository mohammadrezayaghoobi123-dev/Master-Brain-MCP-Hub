# ADR-004: Async Integrity Authority Integration Boundary

- Status: Proposed
- Date: 2026-12-29
- Scope: Auto-Memory persistent deduplication and SQLite integrity
- Related: ADR-001 SQLite Integrity and Tenant Trust Boundary; ADR-002 SQLite Integrity Witness Protocol Contract; ADR-003 SQLite Integrity Provider Qualification

## Context and inspected implementation

This ADR records an integration-boundary finding from a read-only inspection of the Hub candidate at commit `f8bf6617fb4ec68948a69c97734454f493089f4e`.

Relevant implementation surfaces:

- `src/lib/dedup-store.ts`
- `src/middleware/auto-memory.ts`
- `src/cli/dedup-admin.ts`

The current `DedupStore` interface is synchronous. Its state-changing and protected-read operations, including `bindTenant`, `claim`, `markUnknown`, `commit`, `release`, `reconcileUnknown`, `status`, and `purgeExpired`, return immediate values rather than promises. `SqliteDedupStore` implements these operations with synchronous `better-sqlite3` calls and short local transactions.

The Auto-Memory middleware currently follows this sequence:

1. Await authenticated Backend `identity()`.
2. Call synchronous `bindTenant()`.
3. Call synchronous `claim()`.
4. Await importance analysis.
5. Call synchronous `markUnknown()` before dispatch.
6. Await the Brain save request.
7. Call synchronous `commit()` after confirmed persistence.
8. Use synchronous `release()` only when the request was not dispatched and the matching owner still controls the reservation.

The periodic maintenance timer also invokes synchronous `purgeExpired()`, `unknownStats()`, and status/alerting reads. The manual resolution CLI awaits Backend identity, then invokes synchronous tenant binding and synchronous local resolution.

This is a sound local transaction boundary for the existing SQLite-only implementation. It is not an adequate integration surface for the remote signer and monotonic witness protocol specified by ADR-002.

## Decision

Do not call a remote signer or witness from inside the current synchronous `DedupStore` methods. Do not introduce synchronous network I/O, event-loop blocking, `Atomics.wait`, or a worker-thread workaround to preserve the synchronous interface.

A real remote integrity authority requires an explicit asynchronous application boundary. Production integration must introduce a versioned async coordinator/facade (or equivalent) and refactor all protected callers to await its results.

The local SQLite adapter may retain synchronous, short-lived database transactions internally. Remote authority calls must occur outside open SQLite transactions.

## Required async operation semantics

The production-facing async boundary must provide explicit, typed outcomes rather than collapsing ambiguous remote outcomes into ordinary failure.

At minimum, the coordinator must represent:

- **Confirmed:** the signer authorization and witness receipt establish the exact transition.
- **Rejected:** the authority definitively rejected the candidate; local state remains unchanged or retains its recoverable PENDING evidence as appropriate.
- **Unknown/Ambiguous:** the request may have been accepted but the response is unavailable; preserve PENDING evidence and resolve by the same stable transition ID.
- **Unavailable:** the signer or witness cannot be reached; protected reads, writes, releases, and reconciliation fail closed.

Every retry must reuse the same transition ID and byte-identical canonical payload. Reusing an ID with a different payload is a conflict, not a new operation.

## Required transition orchestration

For each protected state transition:

1. Read the local committed checkpoint and request the authenticated external witness checkpoint.
2. Require exact tenant and checkpoint agreement before proceeding.
3. Build the candidate and obtain policy-signer authorization outside any SQLite transaction.
4. Persist the complete candidate, predecessor, transition ID, proof, and PENDING status in one local SQLite transaction.
5. Request the external witness compare-and-swap outside any SQLite transaction.
6. If the result is ambiguous, retain PENDING and resolve by transition ID; do not generate a replacement transition.
7. Only after the exact witness receipt and terminal checkpoint are verified, promote the local record to COMMITTED in one SQLite transaction.
8. Before protected reads and subsequent writes, verify the local committed checkpoint against the authenticated witness. Any mismatch or unresolved transition blocks the operation.

This ordering must be applied consistently to tenant binding, claim/reservation, UNKNOWN quarantine, owner release/revert, commit, reconciliation, expiry/purge, operator resolution, and other mutations that affect protected state. The exact transition taxonomy and authorization policy must be defined before implementation; this ADR does not assume that every current method maps one-to-one to a remote witness call.

## Required caller refactor

The async boundary must be propagated through all callers; a partial refactor is not acceptable.

- `AutoMemoryMiddleware.processInteraction()` must await reservation, UNKNOWN quarantine, commit, release/revert, and protected status decisions. It must not dispatch `brain.save()` unless the required pre-dispatch transition has a confirmed durable outcome.
- The middleware's periodic maintenance and alerting path must become async-aware. A timer must not silently perform an unauthenticated purge or protected read. Overlapping maintenance runs must be serialized or safely deduplicated.
- `getStatus()` and other observability paths must either await verified protected reads or expose explicitly non-authoritative cached data with its checkpoint/freshness state. They must not imply current integrity when the witness was not checked.
- The operator CLI must await authenticated identity, tenant binding, authority verification, and the complete resolution protocol before changing UNKNOWN state.
- Startup, shutdown, cancellation, and process termination must preserve pending evidence and never treat an interrupted authority call as a confirmed rejection.
- Production must continue to reject the in-memory fallback whenever persistent integrity enforcement is required.

## Prohibited integration shortcuts

- Synchronous HTTP or event-loop blocking to retain the old interface.
- Calling the witness while a SQLite transaction is open.
- Treating a timeout, connection reset, or missing response as proof that the witness did not commit.
- Promoting local COMMITTED state before the exact external receipt is verified.
- Allowing a local purge, owner revert, or operator resolution to bypass the witness.
- Replacing the independent witness with a local HMAC key available to the same application process.
- Silently falling back to MemoryDedupStore when the authority is unavailable.
- Treating a successful unit suite or test-double model as proof of provider qualification.

## Required adversarial acceptance tests

1. Assert that no signer/witness network call occurs while a SQLite transaction is open.
2. Assert that middleware never dispatches a Brain write when PENDING staging or required witness authorization is not confirmed.
3. Inject a timeout after witness commit but before the response; restart and recover using the same transition ID without creating a conflicting transition.
4. Inject a timeout before witness commit; prove that retry is idempotent and no duplicate transition is accepted.
5. Fail local COMMITTED promotion after a valid witness receipt; retain PENDING and recover only from the exact receipt.
6. Make the witness unavailable during protected reads, claim, UNKNOWN release, purge, and operator resolution; every path must fail closed.
7. Race multiple middleware instances and processes from the same predecessor; at most one transition may win, and losers must retain their own evidence.
8. Verify cancellation and process termination at every local-commit and remote-CAS boundary.
9. Verify maintenance does not overlap or bypass checkpoint verification.
10. Verify the CLI cannot mutate state before authenticated tenant binding and successful authority verification.
11. Verify that cached observability results are explicitly marked non-authoritative when they are not backed by a current witness read.
12. Run the existing Node matrix, native SQLite smoke, backend exact-pair tests, and hostile provider integration suite on an immutable exact SHA.

## Migration and compatibility gates

- Introduce the async contract in a separate implementation proposal before changing production callers.
- Inventory every `DedupStore` caller, including middleware timers, status surfaces, CLI, startup, and shutdown paths.
- Define transition IDs, canonical payloads, typed outcomes, cancellation semantics, retry rules, and idempotency before implementation.
- Keep the existing synchronous SQLite-only path clearly separated from any future integrity-enforced path; do not report the former as externally witnessed.
- Define explicit migration behavior for existing databases and PENDING/UNKNOWN records. Never infer tenant ownership or silently adopt legacy state.
- Preserve existing Backend operation receipt and terminalization semantics; a local witness must not replace Backend authority for Brain persistence outcomes.

## Decision status

- Current `DedupStore` synchronous integration boundary: **CONFIRMED BY SOURCE INSPECTION**.
- Remote signer/witness integration through that interface without refactor: **NOT SAFE / REJECTED**.
- Async coordinator contract: **REQUIRED / PROPOSED**.
- Production caller refactor: **NOT IMPLEMENTED**.
- Provider selection and independent signer/witness: **BLOCKED** under ADR-003.
- Runtime integrity enforcement: **NOT IMPLEMENTED / NOT PROVEN**.

This ADR is documentation-only. It changes no runtime source, public API, database schema, secret, CI workflow, cloud resource, Main branch, or Production system. It does not authorize merge or deployment.


## Follow-up evidence: pre-binding maintenance gate (2026-12-29)

A separate review of the timer path found that the five-minute constructor-started maintenance callback invoked `purgeExpired()` and `unknownStats()` before `bindPersistentDedupToIdentity()` had necessarily completed. The SQLite implementation of `purgeExpired()` performs a persistent DELETE and does not itself enforce tenant binding.

A regression test in PR #109 reproduced the deletion before tenant binding (TDD RED run `52608945311`, test HEAD `a128a97ec47e937166903043b3367c49666706cf`). The isolated fix in PR #109 commit `5ac26ce898be3559895364bd3c2464dca3083220` gates SQLite maintenance on successful completion of authenticated `bindTenant()`; failed or mismatched identity binding leaves maintenance disabled. Exact-head CI run `52609084353` completed successfully across Node 22.14, 24, and 26, with 373 passed and 12 skipped per version.

This is a narrow interim guard, not the async witness integration described by this ADR. The PR remains Draft and unmerged. The broader async maintenance coordinator, protected-read semantics, and independently witnessed state transitions remain proposed/not implemented.


## Follow-up evidence: authenticated status and operator read surfaces (2026-12-29)

Two additional persistent-read paths were found and hardened on the isolated PR #109 branch:

1. **MCP status surface:** `AutoMemoryMiddleware.getStatus()` previously called SQLite `size()` and `unknownStats()` even before the middleware had authenticated and bound the configured Backend tenant. The implementation now exposes `dedupScopeVerified: false` and returns `null` for persistent metrics until binding succeeds. A regression test asserts that neither SQLite read method is called before verification. TDD RED run `52610182758`; exact fixed-head CI run `52610267574` succeeded.
2. **Operator list/audit CLI:** production `dedup-admin list` and `audit` previously reached `listUnknown()` / `listResolutions()` without first verifying Backend identity. A new async `runReadCli()` authenticates and binds the exact SQLite tenant before either command can expose rows. Mismatched identity is refused; matching identity permits the read. TDD RED run `52610698025`; exact fixed-head CI run `52610900168` succeeded.

Latest PR #109 implementation HEAD: `1516b64f14ba13de599db4948bfbaf19f130f557`. Node 22.14, 24, and 26 each completed with 376 passed and 12 skipped; type check, lint, native SQLite smoke, build, Node 24 10,000-row scale benchmark, and npm audit succeeded.

These are caller-level tenant gates, not independent cryptographic witness verification. Direct privileged access to the SQLite file/schema remains outside the protection of these changes. External signer/witness qualification and the async transition coordinator remain blocked/proposed under ADR-002/ADR-003/ADR-004.


## Follow-up evidence: enforce the tenant boundary inside SQLiteDedupStore (2026-12-29)

The prior Middleware and CLI checks protected known call paths but did not make tenant binding an invariant of the storage abstraction itself. A caller could still invoke public SQLite store methods directly before binding.

The isolated PR #109 implementation now adds a `requireTenantBinding` policy to `SQLiteDedupStore`, enabled by default in production. Every persistent data operation (including status/metrics, claims, state transitions, operator reads, reconciliation, and purge) fails closed until `bindTenant(orgId, projectId)` succeeds. The in-process bound flag is set only after the immutable scope is validated and the binding transaction commits. Failed or mismatched first binding leaves the store closed.

- TDD RED: run `52612341814`, test commit `7455082e0cf8a61015397357095522e8a58d3493`; unbound `size()` was observed to succeed, proving the missing storage-level guard.
- Fixed implementation: `1fa45f0dff087f391e70fd7de18ef0556e2f5476`.
- Production-default regression and exact implementation HEAD: `9bb401c2556dfebd2837e72e93b0c3d2e5393c7a`.
- Exact-head CI run `52612591248`: completed successfully; Node 22.14, 24, and 26 each 377 passed / 12 skipped. Type check, lint, native SQLite smoke, build, Node 24 10,000-row scale benchmark, and npm audit succeeded.
- Integration/backend contract, DNS classification, and P1 release-gate jobs remained skipped.

This closes an application-level caller-bypass gap. It does not prevent a privileged local actor from replacing or editing the SQLite file/schema, nor does it provide independent cryptographic tamper/rollback evidence. Independent signer/witness qualification and the async transition coordinator remain proposed/blocked.


### Production policy hardening: non-overridable tenant binding (2026-12-29)

A follow-up hostile test showed that an explicit `requireTenantBinding: false` option could override the production default. The factory policy has been tightened to:

`NODE_ENV === 'production' || requireTenantBinding === true`

Thus production always enforces the storage-level binding requirement; the option can opt non-production environments into the guard but cannot opt production out.

- TDD RED run `52613233068`, exact test commit `170c4b97256511a1e2200e6183a92d600acf8c6a`: Node 22.14, 24, and 26 all reproduced the override.
- Exact fixed implementation HEAD `9c45154f06d6d0c251bbe2ec8abf5c63f6329db5`; exact-head CI run `52613356035` completed successfully with 377 passed / 12 skipped on all three Node versions. Type check, lint, native SQLite smoke, build, Node 24 10,000-row benchmark, and npm audit succeeded.


## Follow-up evidence: defer Production SQLite lifecycle until tenant admission (2026-12-29)

The previous storage-level guard still allowed a constructor-time side effect: `SqliteDedupStore` created the parent directory, opened/created the SQLite file, and applied additive DDL before the authenticated Backend identity was bound. Caller-level middleware gating did not cover this lifecycle boundary.

The isolated implementation in [PR #114](https://github.com/mohammadrezayaghoobi123-dev/Master-Brain-MCP-Hub/pull/114) changes the lifecycle:

- For tenant-bound Production stores, construction loads the native driver but does not create directories, open/create the database, or apply schema DDL.
- `bindTenant(orgId, projectId)` opens the database and performs schema migration, legacy-state checks, immutable tenant-scope verification/creation, and admission in one `BEGIN IMMEDIATE` transaction.
- The schema-initialized and tenant-bound flags are set only after successful COMMIT. Failed first admission/migration rolls back DDL and closes the native handle.
- Non-tenant-bound/non-Production stores preserve their previous eager initialization semantics for compatibility. Production's tenant-binding requirement remains non-overridable.

Evidence:
- TDD RED run `52615104557`, exact test commit `07d2826daba2ddfa55b33df097c13329c375f4ce`: the filesystem test observed the parent directory had been created before `bindTenant()` on Node 22.14, 24, and 26.
- Added real-filesystem test for no pre-bind directory/file and successful post-bind initialization.
- Added migration rollback test: an active legacy unscoped row rejects tenant admission; all attempted DDL is rolled back and the original legacy schema/data remain intact.
- Exact implementation HEAD `744067920fe6717eae679d0a3584c8406aa2ae5d`; exact-head CI run `52616322649` completed successfully: 379 passed / 12 skipped on Node 22.14, 24, and 26; Type Check, Lint, Native SQLite smoke, Build, Node 24 10k-row benchmark, and npm audit succeeded.
- Backend/integration contract checks, DNS classification, and P1 integration release gate remained skipped.

This closes the pre-authentication local filesystem/DDL side-effect gap for the tenant-bound Production store path. It does not provide protection against a privileged local actor who can replace/edit the SQLite file, and it does not implement the independent cryptographic signer/witness or rollback authority. Those remain separate, unproven boundaries.
