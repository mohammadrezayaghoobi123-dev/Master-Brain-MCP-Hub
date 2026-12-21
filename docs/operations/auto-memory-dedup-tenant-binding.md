# Auto-Memory persistent dedup tenant binding

## Invariant

One persistent Auto-Memory SQLite dedup database belongs to exactly one authenticated Backend service scope:

- orgId
- projectId

On the first Auto-Memory interaction, the Hub obtains these values from the authenticated GET /api/brain/identity response and atomically records them in dedup_scope. The binding is immutable. Restarting with the same scope is allowed; starting with a different scope fails closed before analysis, reservation, or Brain write dispatch.

The in-memory fallback is process-local and non-persistent. Production requires SQLite and therefore requires this binding.

## Existing database upgrade behavior

Older databases do not contain a dedup_scope row. The Hub does **not** guess which tenant owns their contents.

- Empty legacy databases can be bound automatically.
- Expired non-quarantined content-hash rows do not block binding because they no longer participate in deduplication.
- Any live PENDING/COMMITTED row, any UNKNOWN quarantine, or any operator-resolution audit row without a tenant binding blocks automatic adoption.
- A mismatched existing binding is never overwritten.
- The Hub never deletes legacy hashes, UNKNOWN rows, or audit history to make binding succeed.

A failed binding prevents Auto-Memory processing. It is a deliberate safety stop, not a transient retry condition.

## Safe operator procedure for a blocked legacy database

1. Stop Auto-Memory writes for the affected instance. Do not delete or rename the existing database.
2. Make a byte-for-byte backup of the SQLite file and retain it read-only.
3. Authenticate to the configured Backend and verify the exact orgId and projectId returned by GET /api/brain/identity.
4. Inspect quarantined rows with npm run dedup:admin -- list and audit history with npm run dedup:admin -- audit.
5. Reconcile every UNKNOWN write against the Backend using the corresponding operation receipt where available. Do not infer not_stored from elapsed time or from a missing receipt alone.
6. Do not adopt a database containing live rows or audit records unless their historical tenant ownership is independently established. The current implementation intentionally provides no automatic reassignment path.
7. Only after the old state is safely reconciled and preserved may an operator provision a new empty database path for the verified org/project scope. The first Auto-Memory interaction will bind that empty database.

For deployments serving different org/project scopes, use separate absolute DEDUP_DB_PATH values. Never share one persistent dedup file across service principals.

## Failure meanings

- tenant identity mismatch: the database is already bound to another org/project. Do not override it.
- legacy persistent state has no tenant binding: the database contains live or audit state whose owner cannot be proven from stored metadata. Preserve it and follow the procedure above.
- identity authentication/validation failure: no local claim is created and no Brain write is dispatched.

This boundary protects local dedup and UNKNOWN quarantine state from silently crossing Backend tenant scopes. It does not replace Backend-side tenant authorization or prove live Production configuration.


## Backend operation receipt correlation

Each Auto-Memory reservation now derives a distinct Backend `operationId` from its already-persisted random owner token using a domain-separated SHA-256. The derived key is stable for the lifetime of that claim and remains reproducible after process restart while the row is quarantined as `UNKNOWN`. It is deliberately **not** derived from `contentHash`: a later intentional save of identical content must receive a new operation ID.

The operator-only `dedup-admin list` output may expose this derived `operationId`, but never the raw owner token or full content hash. The read-only `brain_operation_resolve` MCP tool can use that ID to inspect the Backend receipt. A receipt lookup is evidence only; it does not release local quarantine. The state transition remains operator-only and must still satisfy the persisted in-flight deadline and minimum-age guard.

The `dedup-admin reconcile` command now invokes the read-only Backend resolver and performs the local state change only after an explicit `--yes`. A positive receipt must match the local content hash and current claim operation ID. A negative receipt remains subject to both persisted `resolve_not_before` and the minimum-age guard. If the resolver is unavailable, malformed, ambiguous, or returns a tombstone/conflict, keep the row quarantined; see **Proof-backed CLI reconciliation** below.


## Proof-backed CLI reconciliation

The operator CLI now provides a Backend-assisted path:

```powershell
npm run dedup:admin -- reconcile <8-to-12-hex-prefix>
npm run dedup:admin -- reconcile <8-to-12-hex-prefix> --yes
```

The first invocation is read-only dry-run. The second applies a local SQLite transition only after the Backend resolver responds and the local store atomically rechecks the claim identity.

- A positive receipt is accepted only when the returned entry contains a valid SHA-256 `metadata.contentHash` that exactly matches the local full hash. The store also verifies that the current UNKNOWN row still has the same derived operation ID that was queried.
- `found:false` is eligible for `not_stored` only after both the persisted `resolve_not_before` deadline and the conservative minimum age have elapsed. A negative lookup before those deadlines leaves UNKNOWN untouched.
- Network failures, HTTP 409 tombstone/missing-result conflicts, malformed receipts, hash mismatches, stale claim IDs, ambiguous prefixes, missing timestamps, and corrupted state all fail closed.
- The Backend resolver remains read-only. Only the local operator CLI changes the local dedup row, and every applied result is recorded in the existing SQLite audit table.
- The command intentionally accepts at most 12 prefix characters because the operator index exposes 12-character prefixes. The store performs the final uniqueness check inside its resolution transaction.

A negative receipt is still time-bounded evidence, not proof that an arbitrary remote worker has stopped. The persisted in-flight budget is therefore mandatory and cannot be bypassed with a CLI flag. Keep the row quarantined whenever the Backend response is unavailable or not an unambiguous active/missing receipt result.
