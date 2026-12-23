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


## Operator CLI tenant boundary

The standalone operator CLI is a separate process from Auto-Memory middleware and MUST independently authenticate the configured Backend identity before any persistent UNKNOWN mutation. Both `dedup-admin resolve` and `dedup-admin reconcile` call `GET /api/brain/identity` and invoke the SQLite tenant-binding check before reading the targeted quarantine state or calling the operation resolver. An unavailable, malformed, or mismatched identity aborts the command before mutation; the UNKNOWN row and audit history remain unchanged. Read-only `list` and `audit` remain available for offline diagnosis and do not alter the database.

## Backend operation receipt correlation

Each Auto-Memory reservation now derives a distinct Backend `operationId` from its already-persisted random owner token using a domain-separated SHA-256. The derived key is stable for the lifetime of that claim and remains reproducible after process restart while the row is quarantined as `UNKNOWN`. It is deliberately **not** derived from `contentHash`: a later intentional save of identical content must receive a new operation ID.

The operator-only `dedup-admin list` output may expose this derived `operationId`, but never the raw owner token or full content hash. The read-only `brain_operation_resolve` MCP tool can use that ID to inspect the Backend receipt. A receipt lookup is evidence only; it does not release local quarantine. A positive receipt may promote the exact UNKNOWN claim to COMMITTED. A negative receipt is observational only and never releases quarantine; the store returns terminalization_required even after the persisted in-flight deadline and minimum-age guard. Manual NOT_STORED resolution is disabled until the Backend provides an atomic terminalization fence.

The operator CLI now supports:

```sh
npm run dedup:admin -- reconcile --yes
npm run dedup:admin -- reconcile --yes --operation-id auto-memory-<64-hex-digest>
```

For each selected UNKNOWN row, the CLI calls the Backend's read-only operation resolver and then asks the local store to reconcile the exact claim inside one SQLite write transaction. A `found: true` receipt is accepted only when its `entry.metadata.contentHash` exactly matches the quarantined row's full local hash; a match promotes the row to COMMITTED and appends the audit record. A missing receipt never releases the row. The Hub returns `terminalization_required` and preserves UNKNOWN regardless of elapsed time because the read-only resolver cannot fence a delayed create. Receipt mismatch, malformed response, network error, unknown owner, ambiguous operation ID, missing timestamp, or an active deadline also leaves the row UNKNOWN. Only a positive verified receipt may promote the row to COMMITTED. A future negative release requires the Backend atomic terminalization endpoint and a terminal fence for the exact operation ID.

The command requires explicit `--yes`, refuses non-persistent in-memory stores, and is intentionally not exposed as an MCP tool. `resolve --outcome not_stored` is refused until the Backend atomic terminalization contract is integrated; a human assertion, missing read-only receipt, or elapsed-time threshold is not sufficient. It processes at most 1,000 rows per invocation; use `--operation-id` for a targeted reconciliation.
