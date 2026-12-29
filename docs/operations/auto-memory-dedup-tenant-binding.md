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

The standalone operator CLI is a separate process from Auto-Memory middleware and MUST independently authenticate the configured Backend identity before any persistent UNKNOWN mutation. Both `dedup-admin resolve` and `dedup-admin reconcile` call `GET /api/brain/identity` and invoke the SQLite tenant-binding check before reading targeted quarantine state or calling a mutating reconciliation endpoint. An unavailable, malformed, or mismatched identity aborts the command before mutation; UNKNOWN and audit history remain unchanged. Read-only `list` and `audit` remain available for offline diagnosis.

## Backend operation receipt correlation

Each Auto-Memory reservation now derives a distinct Backend `operationId` from its already-persisted random owner token using a domain-separated SHA-256. The derived key is stable for the lifetime of that claim and remains reproducible after process restart while the row is quarantined as `UNKNOWN`. It is deliberately **not** derived from `contentHash`: a later intentional save of identical content must receive a new operation ID.

The operator-only `dedup-admin list` output may expose this derived `operationId`, but never the raw owner token or full content hash. The operator CLI uses that ID with the authenticated Backend `/api/brain/operations/terminalize` endpoint. A positive receipt may promote the exact UNKNOWN claim to COMMITTED only when its content hash matches. A bare negative receipt from the read-only `/resolve` endpoint remains observational and never releases quarantine. A validated `terminalized: true` response, with UUID fence ID and ISO timestamp, is the only negative proof accepted by the Hub.

The operator CLI now supports:

```sh
npm run dedup:admin -- reconcile --yes
npm run dedup:admin -- reconcile --yes --operation-id auto-memory-<64-hex-digest>
```

For each selected UNKNOWN row, the CLI calls the Backend atomic terminalization endpoint for the exact operation ID. A `found: true` receipt is accepted only when `entry.metadata.contentHash` exactly matches the local full hash; a match promotes the row to COMMITTED and appends the audit record. A `found: false` response is accepted only when it also contains `terminalized: true`, a valid UUID `fenceId`, and a valid `terminalizedAt`. SQLite then transitions only the matching UNKNOWN owner and appends a local `not_stored` audit record with the exact operation ID, Backend fence ID, and timestamp before deleting the row, all inside one immediate transaction. Audit failure rolls back the deletion. Network failure, malformed evidence, receipt mismatch, unknown owner, ambiguous operation ID, or tenant mismatch leaves UNKNOWN unchanged. A retry after a lost response is idempotent because Backend returns the same permanent fence.

The command requires explicit `--yes`, refuses non-persistent in-memory stores, and is intentionally not exposed as an MCP tool. `resolve --outcome not_stored` remains refused: a manual hash-prefix selection cannot prove the Backend operation ID was fenced. Use `reconcile --yes`, which is bound to the exact persisted operation ID and requires the Backend's atomic fence. It processes at most 1,000 rows per invocation; use `--operation-id` for a targeted reconciliation.
