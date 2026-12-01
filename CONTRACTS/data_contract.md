# Data Contract — Memory Domain

> **RULE:** No silent changes to types or fields.
> Changes require: `CHANGE AUTHORIZED: ...`

**Version:** 1.4.3  
**Last updated:** 2026-12-01

---

## MemoryType (enum)

```
decision | fix | learning | pattern | preference | config | error | context | conversation
```

Canonical source: `src/types/index.ts` → `MEMORY_TYPES`.

---

## BrainEntry

| Field | Type | Required | Notes |
|------|-----|---------|-------|
| id | string (UUID) | yes (server) | assigned by backend |
| type | MemoryType | yes | |
| content | string ≤ 10000 | yes | |
| summary | string ≤ 200 | no | |
| tags | string[] 1–10 | yes | lowercase preferred; every tag must be non-empty after trimming |
| source | MemorySource | yes | |
| timestamp | ISO-8601 string | yes (server) | never a Date object on the wire |
| metadata | object | no | free-form; Auto-Memory stores confidence and contentHash |

## MemorySource

| Field | Type | Required |
|------|-----|---------|
| tool | claude-code \| codex \| cursor \| api \| manual \| auto-memory | yes |
| session_id | string | no |
| project | string | no |
| file | string | no |
| user_id | string | no |

---

## Local dedup store (MCP Hub only)

SQLite is the durable, cross-process deduplication backend. In production, SQLite is required; the in-process memory backend is non-durable and is intended only for tests or an explicitly configured non-production use. All Hub processes that must coordinate duplicate auto-saves must use the same SQLite database file.

The following describes the **current logical schema after additive migrations** (not a requirement that every column be present in the initial CREATE TABLE statement):

```sql
CREATE TABLE content_hashes (
  hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'committed', -- pending | unknown | committed
  owner TEXT,
  unknown_since INTEGER,
  resolve_not_before INTEGER
);

CREATE INDEX idx_hashes_expires
  ON content_hashes(expires_at);

CREATE INDEX idx_hashes_state_unknown_since
  ON content_hashes(state, unknown_since);

CREATE TABLE unknown_resolutions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  hash_prefix TEXT NOT NULL,
  outcome TEXT NOT NULL, -- not_stored | stored
  operator TEXT NOT NULL,
  note TEXT
);
```

This contract covers the Hub-local deduplication store only; it does not specify the external Brain Backend's internal storage schema or prove deployed-backend conformance.

SQLite path selection:
- `DEDUP_DB_PATH`: explicit database-file path.
- `DATA_DIR`: database path is `$DATA_DIR/.data/auto-memory-dedup.sqlite`.
- Outside production, absent configuration may use `.data/auto-memory-dedup.sqlite` under the current working directory.
- In production, an absolute persistent path is mandatory; CWD-dependent paths are rejected.
- Production and `DEDUP_REQUIRE_SQLITE=1|true` fail closed if SQLite is unavailable. In-memory fallback is non-durable and has no cross-process coordination.

### Migration and SQLite contention policy

- Additive schema and index migrations run inside one `BEGIN IMMEDIATE` / `COMMIT` transaction. If any DDL step fails, the migration attempts `ROLLBACK`, closes the native SQLite handle, and rethrows the original error; partial schema upgrades are not accepted.
- The default `better-sqlite3` busy timeout is bounded at **100 ms** to avoid a multi-second synchronous event-loop stall. `SQLITE_BUSY` is surfaced as an operation failure; the Hub fails closed and does not dispatch a Brain POST unless the pending-to-UNKNOWN transition has been confirmed.
- The operator-only `resolveUnknown` transaction temporarily raises the connection `busy_timeout` to **1000 ms** to tolerate a short competing writer while it performs the multi-statement state change and audit insert. The prior timeout is restored in a `finally` block on success or error. This exception is limited to explicit operator resolution and does not change ordinary claim or dispatch behavior.
- A lock timeout is not evidence that an external Brain write was absent. Dispatched or otherwise ambiguous writes remain in UNKNOWN; no automatic retry or exactly-once claim follows from the local SQLite state machine.



### State semantics and invariants

- **`pending`**: a time-bounded reservation created by `claim`, owned by one in-flight interaction. Its `expires_at` is the lease deadline. Only the matching owner may release it.
- **`unknown`**: a durable quarantine entered before dispatching a Brain write. `markUnknown(hash, owner, inFlightBudgetMs?)` requires the matching owner and a still-valid pending lease. The third argument remains optional for rolling-upgrade compatibility with older Hub writers; new middleware code supplies it. For new middleware writes, `inFlightBudgetMs` is `2 × BRAIN_TIMEOUT_MS + 1 second`; the store persists the resulting absolute deadline in `resolve_not_before`. The state does not expire: its timestamp is recorded in `unknown_since`, and the implementation stores a non-expiring sentinel in `expires_at`. A claim or ordinary add must never replace an UNKNOWN row.
- **`committed`**: a Brain save was positively acknowledged, or an operator explicitly resolved an UNKNOWN entry as `stored`. Its `expires_at` is the deduplication-window deadline; after that deadline it may be claimed again.
- Existing rows from earlier schemas are migrated additively; new nullable columns are added without discarding existing hash/expiry data. Legacy UNKNOWN rows have `resolve_not_before = NULL`; this can result either from an older schema or from an older Hub writer that still uses the backward-compatible two-argument `markUnknown(hash, owner)` call during a rolling upgrade. NULL means the per-entry in-flight budget is unknown, not that the request is safe to resolve.
- Expired non-UNKNOWN rows are logically absent to status checks and may be atomically replaced by a new claim. Physical cleanup is performed by the expiry purge path.

### Owner-checked transitions

- **`pending → unknown`**: only `markUnknown(hash, owner, inFlightBudgetMs?)` may perform this transition, and only while that owner's lease remains valid. The current middleware implementation supplies the per-entry in-flight budget before dispatching the external Brain write; older mixed-version writers may omit it and therefore create a legacy NULL-budget row.
- **`pending → absent`**: `release(hash, owner)` deletes only the matching owner's PENDING row.
- **`unknown → absent`**: `revertUnknown(hash, owner)` is allowed only for the matching owner when the request is positively known to have **not** been dispatched. This is not a general retry mechanism.
- **`unknown → committed`**: `commit(hash, owner, ttl)` updates only the matching owner's UNKNOWN row. A stale owner cannot commit or overwrite another owner's reservation.
- **`unknown → absent` or `unknown → committed`** may also be performed by the operator-only resolution workflow, after out-of-band verification, using a unique hash prefix. The resolution and its audit row are written in one immediate SQLite transaction.
- An UNKNOWN row blocks automatic re-claim indefinitely until one of those explicit, owner-checked or operator-mediated resolution paths succeeds. Lease expiry alone is never evidence that the external write did not happen.

### Semantics and guarantee boundary

The Hub provides **local at-most-one active dispatch attempt per normalized content hash** among processes sharing the same persistent SQLite database, assuming SQLite integrity, compatible Hub versions, and no manual database edits. After a request may have been dispatched, `UNKNOWN` quarantine blocks automatic retry until an operator reconciles it. This is duplicate-safety behavior, not a complete exactly-once guarantee.

End-to-end effectively-once persistence requires Backend-side atomic idempotency: the key reservation, durable entry write, and replay result must be committed together; same-key/same-request replay must return the same logical entry; same-key/different-request reuse must conflict; key retention must cover the retry/reconciliation horizon. The Backend implementation is outside this repository and is **not verified**. Without it, exactly-once is not guaranteed.

`Idempotency-Key` is not a security credential. The Backend idempotency key is SHA-256 of canonical full POST-body JSON (`brain-entry-request-v1`): object keys are recursively sorted and array order is preserved. Auto-Memory's separate local dedup key is a SHA-256 hash of normalized interaction content; this intentionally deduplicates equivalent normalized content and can suppress same-interaction saves across source/type differences. The two keys have distinct purposes. Canonicalization or local dedup key derivation changes require explicit compatibility review.

### Operator resolution and audit

The operator CLI supports listing quarantined rows, resolving one uniquely identified UNKNOWN row as `not_stored` or `stored`, and listing resolution history. It is a local CLI operation, **not an MCP tool**.

- Resolution is guarded by both the minimum-age rule and, for rows with a recorded budget, the per-entry `resolve_not_before` deadline. The CLI minimum age is `max(10 minutes, 2 × BRAIN_TIMEOUT_MS + 1 second)`. A row is refused while its per-entry deadline has not elapsed (`in_flight`), even if the minimum-age rule is already satisfied.
- These deadlines are delays, **not proof** that an in-flight request completed. The backend may continue processing after the client aborts or crashes. The operator must establish the external outcome out of band before selecting either outcome.
- For legacy UNKNOWN rows with no recorded per-entry budget, the dry run warns that the budget is unknown. Applying a resolution requires explicit `--acknowledge-legacy-budget`; the operator must verify that the CLI's `BRAIN_TIMEOUT_MS` matches the value used by the Hub that wrote the row.
- Resolving as `stored` requires an explicit positive `--ttl-minutes` value. The CLI checks that the value is present and positive, but does not compare it with the running Hub's configured deduplication window; the operator must verify and supply the matching value out of band. An incorrect value can shorten or extend duplicate protection.
- The CLI prints the database path it uses, requires SQLite, and refuses to create a missing, empty, or directory database path. Opening an existing database may apply additive schema migrations.
- A dry run (without `--yes`) previews the uniquely matched row and its eligibility without changing state. The actual resolution rechecks eligibility inside the store's transaction.

The `unknown_resolutions` table records timestamp, hash prefix, outcome, operator identity, and optional note. The application writes resolution and audit record atomically. This is an application-level append-only audit trail; it is **not tamper-proof** against direct database modification or host compromise.

This store is **not** the Brain database; it coordinates duplicate auto-saves only among Hub processes that share the same SQLite file. It does not provide exactly-once delivery, and it cannot independently establish whether an ambiguous external request was persisted. Backend `Idempotency-Key` semantics remain unverified unless separately established by backend evidence.

---

## Changelog

| Date | Change | Authorized by |
|-------|----------|---------------|
| 2026-11-08 | Defined real memory domain; added local dedup table | engineering |
| 2026-11-14 | Aligned dedup schema, UNKNOWN quarantine, owner-checked transitions, operator resolution, and audit semantics with PR17 | explicit user authorization |
| 2026-11-23 | Aligned schema and operator-resolution contract with PR20, including per-entry in-flight deadlines and legacy-row handling | explicit user authorization |
| 2026-11-28 | Reconciled BrainEntry tag requirements, migration atomicity, bounded SQLite contention, and the P11 operator safeguards with the integrated Hub implementation | project owner (whole-project integration instruction) |
| 2026-11-28 | Removed duplicated SQLite path/backend boundary sections and corrected the busy-timeout scope to match the implementation | project owner (whole-project integration instruction) |
| 2026-11-29 | Defined Backend full-request idempotency identity separately from local Auto-Memory dedup; documented Hub guarantee boundary and Backend proof requirements | project owner (AUTH-2026-11-29-01) |
| 2026-12-01 | Bound operator-only SQLite UNKNOWN resolution wait to 1 second and restored the previous busy timeout after the atomic audit transaction | project owner (whole-project engineering repair instruction) |
