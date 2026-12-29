# ADR-002: SQLite Integrity Witness Protocol Contract

- Status: Proposed
- Date: 2026-12-29
- Scope: Auto-Memory persistent deduplication store
- Related: ADR-001 SQLite Integrity and Tenant Trust Boundary

## Purpose

Define the minimum vendor-neutral contract and crash-consistent protocol required before selecting or implementing a remote integrity signer and monotonic witness. This document does not select a provider, create an API, or assert that any currently connected service satisfies the contract.

## Security properties and explicit limits

The design must distinguish these properties:

1. **Database-only tamper detection:** a writer who can alter or replace SQLite but cannot invoke the trusted signer or witness cannot create an accepted state transition.
2. **Rollback detection:** a previously accepted database snapshot cannot be restored without detection because the witness retains a durable monotonic checkpoint outside the database host's rollback domain.
3. **Application-process compromise:** if a compromised application can freely authorize arbitrary signer operations or advance the witness, the first two properties are insufficient. The signer must enforce transition authorization independently; a key hidden in an environment variable or available to the same process is not an independent trust boundary.

No design may claim protection against a stronger adversary than the independently enforced authorization boundary supports.

## Abstract trust roles

- **SQLite store:** holds committed state, immutable transition records, and at most one recoverable pending transition.
- **Canonicalizer:** deterministically encodes tenant scope, schema manifest, protected deduplication state, UNKNOWN ownership/timing, and audit history.
- **Policy signer:** holds or accesses a non-exportable signing key and independently validates that a proposed transition is authorized. The application process must not possess unrestricted signing authority.
- **Monotonic witness:** atomically compares and advances the accepted checkpoint. It must be independently administered and outside the SQLite host's backup/rollback domain.
- **Application:** requests transitions and performs local staging/promotion; it is not itself the trust root.

The signer and witness may be implemented by one service only if key isolation, authorization, monotonic persistence, administrative separation, and audit guarantees are all demonstrated. Merely deploying another Worker or Durable Object in the same account is not sufficient evidence of independence.

## Required abstract operations

The following are interface requirements, not existing APIs or selected vendor endpoints.

### Signer

- `authorize_transition(tenant_scope, previous_checkpoint, candidate_digest, transition_type, authorization_evidence)`
  - Rejects wrong tenant, stale predecessor, unsupported transition, missing Backend terminalization evidence, invalid UNKNOWN ownership, and replayed operation identifiers.
  - Produces a domain-separated signature binding protocol version, tenant scope, previous sequence/digest, next sequence/digest, transition type, and unique transition ID.
  - Does not expose private key material.
  - Does not offer an unrestricted generic-sign operation to the application.

### Witness

- `read_checkpoint(tenant_scope)`
  - Returns an authenticated latest committed sequence and digest, or an explicit never-initialized state.
- `advance_checkpoint(expected_sequence, expected_digest, next_sequence, next_digest, transition_id, signer_proof)`
  - Performs one durable compare-and-swap operation.
  - Accepts only the exact successor sequence and matching predecessor.
  - Is idempotent for the same transition ID and identical payload.
  - Rejects stale predecessors, sequence gaps, conflicting payloads, duplicate IDs with different payloads, and unauthenticated proofs.
- `get_transition(transition_id)`
  - Returns the durable outcome needed for crash recovery without allowing a caller to rewrite history.

The witness must guarantee durable monotonicity across service restart, backup restore, failover, and ordinary operator recovery. If that guarantee is not documented and tested, rollback protection remains NOT PROVEN.

## Crash-consistent transition protocol

A remote witness and a local SQLite transaction cannot be treated as one ACID transaction. Do not claim cross-system atomic commit. Use a recoverable staged protocol:

1. Read and authenticate the witness checkpoint `(n, h_n)`. Verify the local committed SQLite state against the same checkpoint.
2. Build the candidate state and canonical digest `h_(n+1)`. Obtain an independently authorized signer proof binding `(tenant, n, h_n, n+1, h_(n+1), transition_id, transition_type)`.
3. In one local SQLite transaction, persist the complete candidate state (or a fully reconstructible immutable delta), authenticated event, signer proof, predecessor checkpoint, and unique transition ID as **PENDING**. Do not expose the candidate as committed business state. Commit the local transaction.
4. Outside any open SQLite transaction, request the witness compare-and-swap from `(n, h_n)` to `(n+1, h_(n+1))`. The witness must durably commit or return a definitive/idempotently queryable outcome.
5. Only after confirming the witness checkpoint, promote the pending candidate to committed state in one local SQLite transaction. Record the witness receipt and mark the transition **COMMITTED**.
6. Before every protected read that can influence a Brain write, and before every mutation/release/reconciliation, compare the local committed checkpoint with the authenticated witness checkpoint. Any mismatch or unresolved pending transition blocks the operation.

### Recovery rules

- Crash before the PENDING transaction commits: the prior local state and witness checkpoint remain authoritative.
- Crash after PENDING commits but before witness advance: query the witness by transition ID. If it has not advanced and the predecessor still matches, retry the same idempotent advance; otherwise fail closed.
- Crash after witness advance but before local promotion: verify the exact pending candidate and signer proof against the witness receipt, then complete local promotion. Never synthesize a replacement candidate.
- Witness advanced but the matching local pending record is absent or invalid: fail closed and require an explicit audited recovery procedure. Never roll the witness backward.
- Local database is restored to an older checkpoint: witness/local mismatch blocks all protected operations.
- Witness is unavailable or outcome is ambiguous: block protected operations and retain pending evidence. No memory-store fallback or automatic tenant adoption.

## Required invariants

1. At most one transition per tenant checkpoint can win the witness compare-and-swap.
2. Sequence numbers are contiguous and never reused; a transition ID is globally unique within its tenant scope.
3. The witness never accepts a transition without a valid signer proof and exact predecessor match.
4. The signer never authorizes a transition without independently validated policy evidence.
5. The local candidate is not visible as committed before the witness has durably advanced.
6. A witness advance without a recoverable local pending candidate causes fail-closed recovery, not rollback.
7. No protected Brain operation proceeds while the witness is unavailable, the local state is stale, or a transition outcome is unresolved.
8. Tenant scope and protocol version are included in every signed and witnessed digest domain.
9. Key rotation preserves verification of historical proofs and has explicit revocation and migration rules.
10. Audit evidence records signer decisions, witness CAS outcomes, transition IDs, and recovery actions without logging key material or credentials.

## Minimum adversarial and fault-injection tests

- Two concurrent writers submit different candidates from the same predecessor; exactly one CAS succeeds.
- Replay an identical transition ID/payload; result is idempotent. Replay the ID with a different payload; reject.
- Submit wrong tenant, wrong predecessor digest, sequence gap, stale sequence, malformed proof, and unsupported protocol version; reject.
- Alter PENDING candidate rows, event payload, tenant scope, schema manifest, signer proof, or witness receipt; fail closed.
- Crash at every boundary before and after each local commit and witness CAS; recovery converges only to the witness-accepted candidate.
- Restore a database snapshot from before the latest witness advance; reject before any protected operation.
- Simulate witness timeout where the remote outcome is unknown; query by transition ID and never issue a conflicting transition.
- Simulate signer compromise boundaries: application cannot export key material or invoke unrestricted signing; unauthorized transition types are rejected.
- Simulate witness failover and backup restoration; monotonic checkpoint must not regress.
- Verify key rotation, revocation, tenant isolation, multi-process concurrency, and audit completeness.

## Provider qualification checklist

A provider is a candidate only after evidence proves all of the following:

- Separate account/administrative principal and credentials from the SQLite host and application deployment.
- Non-exportable signing key or equivalent isolated signer, with policy-enforced operation authorization.
- Durable linearizable compare-and-swap for the per-tenant checkpoint, with documented failover and backup/restore behavior.
- Authenticated responses, replay protection, idempotency, audit log, key rotation, and revocation.
- Recovery path that does not permit rollback or silent reset.
- Acceptable availability, latency, data residency, pricing, and account/payment requirements.
- A hostile integration test can demonstrate the required properties using the actual provider configuration.

Cloudflare resources currently observed in the connected account do not meet this qualification merely by existing. A second account under the same provider may improve administrative separation but still requires explicit provider-control-plane and recovery analysis; it is not automatically independent.

## Decision status

- Vendor/provider selection: **DEFERRED**.
- Signer contract: **PROPOSED; NOT IMPLEMENTED**.
- Witness contract: **PROPOSED; NOT IMPLEMENTED**.
- Cross-system crash protocol: **SPECIFIED; NOT TESTED**.
- Runtime implementation: **BLOCKED** pending provider qualification, user-approved cost/account constraints, and hostile integration evidence.

This ADR is documentation-only. It creates no resources, secrets, credentials, runtime code, database schema, CI workflow, or production changes. It does not authorize merge or deployment.
