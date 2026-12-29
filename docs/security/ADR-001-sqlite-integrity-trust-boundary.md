# ADR-001: SQLite Integrity and Tenant Trust Boundary

- Status: Proposed
- Date: 2026-12-29
- Scope: Auto-Memory persistent deduplication store
- Related: Draft PR #109 (tenant binding and ordinary-SQL guards), Draft PR #110 (integration workflow pinning and Backend SHA alignment)

## Context

The current SQLite store binds one database to one authenticated `orgId` / `projectId` scope and installs triggers that reject ordinary SQL updates and deletes to selected records. It also keeps UNKNOWN reservations non-expiring and records operator resolutions.

These controls are useful against accidental writes and ordinary DML. They are not an independent integrity boundary against an actor who can modify the SQLite schema or replace the database file. A privileged local writer can drop triggers, rewrite rows, alter the schema, or restore an older database image. A trigger-only design must not be described as tamper-proof.

The current implementation does not authenticate a canonical database state against a key or authority outside the SQLite file. Therefore it cannot independently prove that the schema, tenant binding, UNKNOWN quarantine, or operator audit history has not been modified by a privileged file/schema writer.

## Decision

Do not claim protection against privileged SQLite tampering until an integrity authority outside the database file is implemented and verified.

The target design has two distinct integrity properties:

1. **Local tamper detection:** a database-only writer who cannot access the integrity key must not be able to forge valid state after changing protected records or schema.
2. **Rollback detection:** restoring an older, internally valid database image must be detected using a monotonic checkpoint held by an independent witness outside the database and outside the database host's rollback domain.

These properties are separate. A local HMAC without an independent checkpoint can detect edits but cannot reliably detect restoration of an older valid snapshot. A key available to the same compromised process is not protection against compromise of that process.

### Target integrity protocol

The implementation proposal is:

- Keep the integrity key outside SQLite, supplied by a dedicated secret provider. Never store the key, a reversible representation, or a key-encryption secret in the database.
- Authenticate a versioned canonical representation of the protected state. The authenticated domain must include tenant scope, schema/trigger manifest, all live dedup rows (including UNKNOWN owner and timing fields), and the complete operator-resolution history or an authenticated append-only event chain.
- Use domain separation and an explicit format/version identifier in every MAC or signature input. Canonicalization must be deterministic and documented.
- Commit state transitions and their authenticated integrity event in the same SQLite write transaction. A partially committed state/event pair must be impossible.
- Verify integrity before tenant binding, before any analysis or Brain write, and before any operation that can release, overwrite, purge, or reconcile protected state. Verification failure must fail closed; no automatic repair, adoption, or fallback to an unverified store.
- Use an independently authenticated monotonic witness to retain the latest accepted sequence/checkpoint. A checkpoint held only in the same SQLite file or on the same rollback-capable host does not meet this requirement.
- Define key rotation, backup/restore, crash recovery, concurrency, and explicit legacy migration before enabling enforcement in production.
- Keep the existing SQLite triggers as defense in depth, not as the trust root.

### Threat boundary

| Adversary capability | Required result |
|---|---|
| Ordinary SQL DML access, no key | Existing guards reject protected mutations. |
| SQLite schema / file write access, no key | Authenticated verification detects forged state/schema; process fails closed. |
| Restore of an older valid DB image | Independent monotonic witness detects stale sequence/checkpoint. |
| Access to DB and local process environment, but not independent signer/witness authority | Must not be represented as fully protected until the key/witness isolation is proven. |
| Compromise of the application process with authority to invoke the signer/witness | Out of scope for a local HMAC alone; requires separate signer authorization, audit, and revocation controls. |

## Required invariants

1. A database without a valid authenticated tenant binding is never automatically assigned to a tenant.
2. Any missing, malformed, unknown-version, mismatched, or unverifiable integrity metadata causes a fail-closed startup/bind result.
3. No mutation of protected state can commit without its corresponding authenticated event/checkpoint update.
4. UNKNOWN cannot be released, expired, overwritten, or deleted except through the existing owner- and Backend-terminalization-bound protocol, with the transition authenticated atomically.
5. Operator audit history is tamper-evident and rollback-detectable; append-only triggers alone do not satisfy this invariant.
6. A backup restore cannot silently move the accepted integrity sequence backwards.
7. Key rotation and witness unavailability never cause silent fallback to unauthenticated operation.
8. Production never falls back to the in-memory dedup store when persistent integrity verification is required.

## Acceptance tests required before runtime implementation is accepted

### Schema and file tampering
- Drop each protection trigger using a raw SQLite connection, alter protected rows, reopen through the store, and assert fail-closed verification.
- Rewrite tenant scope, UNKNOWN owner/state/timestamps, and operator-resolution rows directly.
- Replace the database file with a different database carrying a plausible schema and valid-looking rows.
- Remove or alter required tables, indexes, triggers, columns, and schema metadata.
- Tamper with the authenticated manifest and with each version/domain-separation field.

### Authentication and key handling
- Missing key, empty key, malformed key, wrong key, unavailable secret provider, and unsupported key version all fail closed.
- The key is absent from SQLite tables, schema, logs, diagnostics, and exported backup files.
- A database-only attacker cannot create a valid MAC for changed protected state.
- Key rotation supports an explicit old/new verification window and cannot silently accept an unauthenticated state.

### Rollback, recovery, and atomicity
- Restore an older valid database image after a newer checkpoint has been acknowledged; the independent witness must reject it.
- Simulate process termination before, during, and after the state/event/checkpoint transaction.
- Simulate witness timeout, replayed witness responses, sequence gaps, stale checkpoints, and conflicting writers.
- Verify backup/restore and crash recovery without losing UNKNOWN quarantine or audit evidence.
- Verify concurrent writers serialize safely and never fork or reuse an integrity sequence.

### Compatibility and migration
- Legacy unscoped databases, legacy UNKNOWN rows, and legacy audit records remain blocked from automatic tenant adoption.
- Migration requires an explicit, reviewed, auditable operator procedure and must not infer ownership.
- Memory fallback is rejected whenever production or integrity enforcement is required.
- Existing Node-version CI matrix and exact Backend integration contract remain green on the candidate SHA.

## Implementation gates

Runtime implementation is **BLOCKED** until all of the following are known and approved in a separate implementation proposal:

1. The actual secret-provider interface, key identity, access policy, rotation, and revocation semantics.
2. The independent witness/signer interface, durable monotonicity guarantee, authentication model, availability behavior, and recovery procedure.
3. The canonical state format and its versioning/upgrade policy.
4. The exact transaction and concurrency model, including witness interaction and failure compensation.
5. A test harness capable of exercising raw schema/file tampering, rollback, crash points, and multi-process concurrency.

No remote witness or KMS capability is assumed to exist. No secret name, API, key source, or external service is invented by this ADR.

## Deployment inventory evidence (2026-12-29)

A read-only inventory was performed before selecting a runtime trust provider or witness. Only resource metadata and secret binding names were inspected; no secret values were read.

- The connected Cloudflare identity exposes one account for this project.
- Cloudflare Secrets Store has zero stores. The account has no D1 databases. R2 is not enabled for this account (the list request returned Cloudflare error 10042 requesting R2 enablement).
- The account has existing Durable Object namespaces for `ReplayRegistry`, `AgentBudget`, `AgentSession`, and `WriteControl`. They are all in the same Cloudflare account as the application Workers and therefore do not, by themselves, establish an independent administrative or rollback boundary.
- The deployed `master-brain-cloud-agent-replay-staging` Worker has a `REPLAY_REGISTRY` Durable Object binding and no Worker secret bindings. It is a staging replay registry, not evidence of an independently administered monotonic integrity witness.
- The `master-brain-cloud-agent` Worker exposes an `AGENT_AUTH_TOKEN` secret binding. Its name and binding metadata do not establish that it is an integrity-signing key, nor that it is isolated from the application process. It must not be repurposed by assumption.
- SentinelX reports one active Free-plan host, `DESKTOP-28HGRFT`, with no spare host slot and zero saved integrations. RemoteArc reports the same physical desktop as its only linked computer. These are execution paths to the same host, not an independent witness.
- No second host, external KMS/signing service, or separately administered monotonic witness was verified in the connected inventory.

### Inventory disposition

- Secret-provider contract: **NOT FOUND / BLOCKED**.
- Independent signer or monotonic witness: **NOT FOUND / BLOCKED**.
- Existing ReplayRegistry: **CANDIDATE FOR FUTURE REVIEW ONLY**; not accepted as a trust root because it shares the Cloudflare account/control plane and its current staging binding does not prove independent monotonicity or signer authorization.
- Runtime implementation: **REMAINS BLOCKED**. Do not bind the SQLite integrity design to `AGENT_AUTH_TOKEN`, the existing ReplayRegistry, or the local desktop without a separately verified isolation and authorization contract.

This inventory changed no Cloudflare resources, secrets, Worker settings, host configuration, or Production state.

## Consequences

- The current implementation remains protected against the ordinary SQL cases covered by its tests, but privileged SQLite tamper resistance remains **NOT PROVEN**.
- This ADR does not change runtime behavior, database schema, secrets, CI workflows, Main, or Production.
- A future implementation must be a separate isolated Draft PR with TDD evidence and exact-SHA verification.
- Passing CI alone will not establish the trust boundary; the adversarial acceptance tests and independent witness evidence are mandatory.
