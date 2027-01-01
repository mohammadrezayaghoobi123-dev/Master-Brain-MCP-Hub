# ADR-005: Async Integrity Coordinator v1 — Implementation Contract

- Status: Proposed implementation contract; not approved for runtime rollout
- Date: 2026-12-31
- Scope: Auto-Memory persistent deduplication, SQLite integrity, and external signer/witness orchestration
- Related: ADR-001, ADR-002, ADR-003, ADR-004

## 1. Purpose

Turn ADR-004's required asynchronous application boundary into a versioned, testable implementation contract before any Production caller is refactored.

The current `DedupStore` remains a synchronous local SQLite abstraction. It is not an external integrity authority. The proposed `AsyncIntegrityCoordinatorV1` is an application-level orchestrator that combines:

- authenticated Backend tenant identity;
- a short-transaction local SQLite adapter;
- a separately qualified policy signer;
- a separately qualified monotonic witness; and
- explicit recovery and observability.

This ADR defines interfaces and state semantics only. It does not select or provision a provider, change runtime code, alter a database schema, create secrets, or authorize deployment.

## 2. Non-negotiable invariants

1. No signer or witness network call occurs while a SQLite transaction is open.
2. No protected Brain write is dispatched until the required pre-dispatch local transition and external witness transition are both confirmed.
3. Local business state is never promoted to COMMITTED before the exact authenticated witness receipt is verified.
4. A timeout, reset, malformed response, process interruption, or lost acknowledgement after a request may have been dispatched is UNKNOWN, not REJECTED.
5. Every retry uses the same tenant, transition ID, transition type, predecessor checkpoint, canonical payload bytes, and payload digest.
6. Reusing a transition ID with a different payload is a terminal conflict; it is never treated as a new attempt.
7. At most one unresolved transition is allowed per tenant checkpoint. No later protected transition may pass an unresolved predecessor.
8. A witness/local checkpoint mismatch, missing pending evidence, invalid proof, unsupported protocol version, or unavailable authority fails closed.
9. Backend operation receipts and terminalization fences remain the authority for whether a Brain write was stored. The integrity witness does not replace Backend persistence authority.
10. Production never silently falls back to MemoryDedupStore when integrity enforcement is required.

## 3. Trust boundaries and components

### 3.1 Application boundary

`AsyncIntegrityCoordinatorV1` is the only application-facing entry point for integrity-protected operations. Callers must not compose raw local store methods and remote authority calls independently.

### 3.2 Local SQLite adapter

`IntegrityLocalStoreV1` performs only short, synchronous local transactions. It owns durable tenant scope, the committed checkpoint, the pending transition envelope, protected rows, and local audit evidence.

It must expose transactional primitives rather than call remote services. No adapter callback may perform network I/O.

### 3.3 Policy signer

The signer authorizes a specific transition envelope under independently enforced policy. The application must not possess unrestricted private signing material or a generic-sign capability.

### 3.4 Monotonic witness

The witness authenticates and durably compare-and-swaps a tenant checkpoint. It must be outside the SQLite host's rollback domain and separately administered from the application. A second Worker or Durable Object in the same unqualified account is not accepted as proof of independence.

### 3.5 Backend

The Backend remains authoritative for Brain operation outcomes. Positive receipts and negative terminalization fences must be validated and bound into the appropriate transition evidence. A read-only `found:false` response is never a terminalization proof.

## 4. Versioned contracts

### 4.1 Canonical transition envelope

Every state-changing operation is represented by one immutable envelope. The following types are conceptual v1 shapes to freeze in the shared fixture before implementation:

```ts
interface TenantScopeV1 {
  orgId: string;
  projectId: string;
}

interface CheckpointV1 {
  sequence: number;
  digest: string;
}

type IntegrityTransitionTypeV1 =
  | 'TENANT_ADMITTED'
  | 'CLAIM_RESERVED'
  | 'UNKNOWN_QUARANTINED'
  | 'CLAIM_RELEASED'
  | 'UNKNOWN_REVERTED'
  | 'ENTRY_COMMITTED'
  | 'UNKNOWN_RECONCILED_NOT_STORED'
  | 'UNKNOWN_RECONCILED_STORED'
  | 'EXPIRED_BATCH_PURGED'
  | 'OPERATOR_STORED_RESOLUTION'
  | 'SCHEMA_UPGRADED';

interface AuthorizationEvidenceV1 {
  evidenceType:
    | 'OWNER_PROOF'
    | 'BACKEND_POSITIVE_RECEIPT'
    | 'BACKEND_TERMINALIZATION_FENCE'
    | 'OPERATOR_APPROVAL'
    | 'MAINTENANCE_BATCH'
    | 'SCHEMA_MIGRATION';
  /** Digest of the canonical evidenceType, optional backendOperationId, and claims object. */
  evidenceDigest: string;
  backendOperationId?: string;
  /** Exact canonical evidence claims; type-specific schemas are validated by the authority adapter. */
  claims: Record<string, unknown>;
}

interface IntegrityTransitionEnvelopeV1 {
  protocol: 'master-brain-integrity-v1';
  tenant: TenantScopeV1;
  transitionId: string;
  transitionType: IntegrityTransitionTypeV1;
  previous: CheckpointV1;
  next: CheckpointV1;
  payloadDigest: string;
  evidenceDigest: string;
}

interface SignerProofV1 {
  protocol: 'master-brain-integrity-v1';
  transitionId: string;
  envelopeDigest: string;
  payloadDigest: string;
  signerKeyId: string;
  algorithm: string;
  signature: string;
  issuedAt: string;
}

interface WitnessReceiptV1 {
  protocol: 'master-brain-integrity-v1';
  tenant: TenantScopeV1;
  transitionId: string;
  envelopeDigest: string;
  payloadDigest: string;
  previous: CheckpointV1;
  next: CheckpointV1;
  outcome: 'COMMITTED';
  witnessId: string;
  committedAt: string;
  authentication: string;
}

type TransitionLookupV1 =
  | { state: 'ABSENT' }
  | { state: 'COMMITTED'; receipt: WitnessReceiptV1 }
  | { state: 'REJECTED'; code: string };
```

The proposed v1 canonicalization candidate is specified by Draft PR #132 (`security/integrity-canonical-v1-20261231`, exact-head CI run `53022492369` SUCCESS on `58be3cbe149bbb7508553dddc3c248441382c708`). The shared fixture is `tests/fixtures/integrity-canonical-v1.json`; the implementation is `src/lib/integrity-canonical-v1.ts`. The profile uses UTF-8 bytes without insignificant whitespace, UTF-16 code-unit key ordering, preserved array order, JSON string escaping with unpaired surrogates rejected, safe integers only (negative zero becomes zero), and SHA-256 lowercase hexadecimal. This is a constrained profile, not full RFC 8785/JCS. It remains a proposed candidate until PR #132 is reviewed and merged; provider-specific code must not rely on it before that decision. Hashing ordinary `JSON.stringify` output without an explicitly selected canonicalization profile is not acceptable.

The signer proof and witness receipt must bind the complete envelope through an `envelopeDigest`, including protocol version, tenant scope, transition ID/type, predecessor, successor, payload digest, and evidence digest. The proof and receipt must also expose the payload digest and transition ID for explicit equality checks.

Authorization evidence uses the constrained canonical JSON profile from PR #132. Its `evidenceDigest` is SHA-256 over the canonical object `{ evidenceType, backendOperationId?, claims }`; the digest field itself is excluded. The exact evidence object, including its claims, is persisted atomically with PREPARED and is immutable for the lifetime of the transition. The envelope's `evidenceDigest` must equal the recomputed digest. Unsupported evidence types, non-canonical claims, missing or mismatched evidence, and same-ID/different-evidence replay fail closed. A digest proves byte binding, not source authenticity; a qualified provider adapter must authenticate the source claims.

### 4.2 Transition taxonomy

The v1 transition type set is closed and versioned:

- `TENANT_ADMITTED`: first admission of one authenticated org/project scope, including the schema manifest and legacy-state eligibility.
- `CLAIM_RESERVED`: create a PENDING Auto-Memory reservation.
- `UNKNOWN_QUARANTINED`: move the matching owner reservation to durable UNKNOWN before a Brain write may be dispatched.
- `CLAIM_RELEASED`: release a matching PENDING reservation when no external write could have been dispatched.
- `UNKNOWN_REVERTED`: revert a matching UNKNOWN reservation only with explicit proof that the request was not dispatched.
- `ENTRY_COMMITTED`: promote a matching UNKNOWN reservation after a validated positive Backend receipt, or record an explicitly authorized manual committed entry.
- `UNKNOWN_RECONCILED_NOT_STORED`: release UNKNOWN only with a validated Backend terminalization fence bound to the same operation ID.
- `UNKNOWN_RECONCILED_STORED`: commit UNKNOWN only with a validated positive Backend operation receipt and matching content hash.
- `EXPIRED_BATCH_PURGED`: purge a deterministic, explicitly enumerated batch of eligible expired rows; UNKNOWN rows are never eligible.
- `OPERATOR_STORED_RESOLUTION`: record a manual positive resolution with authenticated tenant, operator identity, and evidence.
- `SCHEMA_UPGRADED`: change the authenticated schema/trigger manifest through a separately reviewed migration.

Protected reads (`has`, `status`, metrics, lists, reconciliation eligibility, and status reporting) are not state transitions, but they must be backed by a current verified checkpoint before they influence a protected write or operator decision.

### 4.3 Typed authority outcomes

All authority operations return a discriminated outcome. Callers must not reduce these cases to a boolean or generic exception.

```ts
type AuthorityOutcome<T> =
  | {
      kind: 'CONFIRMED';
      transitionId?: string;
      payloadDigest?: string;
      value: T;
    }
  | {
      kind: 'REJECTED';
      transitionId?: string;
      code: string;
      definitive: true;
    }
  | {
      kind: 'UNKNOWN';
      transitionId: string;
      payloadDigest: string;
      phase: 'SIGNER_AUTHORIZE' | 'WITNESS_ADVANCE';
      recovery: 'QUERY_OR_RETRY_SAME_TRANSITION';
    }
  | {
      kind: 'UNAVAILABLE';
      authority: 'SIGNER' | 'WITNESS';
      requestDisposition: 'NOT_DISPATCHED' | 'READ_ONLY';
    };

interface LocalPromotionUnknownV1 {
  kind: 'UNKNOWN';
  transitionId: string;
  payloadDigest: string;
  phase: 'LOCAL_PROMOTION';
  recovery: 'REPLAY_EXACT_WITNESS_RECEIPT';
}
```

Rules:

- `REJECTED` is allowed only when the authority provides a definitive authenticated response proving that the witness did not advance.
- A write request that may have reached the signer or witness but has no definitive response is `UNKNOWN`, never `UNAVAILABLE` or `REJECTED`.
- `UNAVAILABLE` is reserved for a request known not to have been dispatched, or for a failed read-only operation. If a write may have been dispatched, the result is `UNKNOWN`.
- A local promotion failure after a confirmed witness advance is represented by `LocalPromotionUnknownV1`; the exact witness receipt must be replayed locally. It is not an authority rejection.
- A failed read-only witness lookup does not resolve a prior UNKNOWN transition. The coordinator continues to report UNKNOWN, preserves the same pending evidence, and retries the lookup later.
- A reused transition ID with a different payload digest is a definitive conflict and must not advance the checkpoint.
- `CONFIRMED` is accepted only after exact tenant, transition ID, payload digest, predecessor, successor, signer proof, and witness receipt validation.

### 4.4 Authority port

The provider adapter must implement only these vendor-neutral operations:

```ts
interface IntegrityAuthorityV1 {
  readCheckpoint(tenant: TenantScopeV1): Promise<AuthorityOutcome<CheckpointV1>>;
  authorizeTransition(
    envelope: IntegrityTransitionEnvelopeV1,
    evidence: AuthorizationEvidenceV1,
  ): Promise<AuthorityOutcome<SignerProofV1>>;
  advanceCheckpoint(
    envelope: IntegrityTransitionEnvelopeV1,
    proof: SignerProofV1,
  ): Promise<AuthorityOutcome<WitnessReceiptV1>>;
  getTransition(
    tenant: TenantScopeV1,
    transitionId: string,
  ): Promise<AuthorityOutcome<TransitionLookupV1>>;
}
```

These names are interface requirements, not existing provider APIs. The adapter must validate response authentication and schema before returning `CONFIRMED`. `authorizeTransition` and `advanceCheckpoint` must be idempotent for the same transition ID and byte-identical envelope; the same ID with a different payload digest is a conflict. `getTransition` is read-only and returns only ABSENT, COMMITTED with the exact receipt, or a definitive REJECTED outcome.

## 5. Local persistence contract

The local adapter must provide short transactional operations equivalent to:

- `readCommittedSnapshot()`: returns tenant scope, schema manifest, committed sequence/digest, and protected state.
- `prepareTransition(intent)`: durably records the exact transition ID and immutable canonical payload as non-business-visible intent.
- `stageAuthorizedTransition(envelope, signerProof)`: atomically records the complete candidate, predecessor, signer proof, and PENDING status.
- `promotePendingTransition(transitionId, witnessReceipt)`: atomically applies the candidate, appends the authenticated event/receipt, advances the local committed checkpoint, and marks the transition COMMITTED.
- `recordDefinitiveRejection(transitionId, rejection)`: records an authenticated no-advance rejection without changing committed business state.
- `readPendingTransition()`: returns the exact pending envelope and proof for recovery.
- `close()`: closes local resources without discarding pending evidence.

The PREPARED intent is not committed business state and must never be exposed as such. It exists so a process restart can recover the same transition ID and byte-identical payload if it stops before signer authorization or local PENDING staging. The intent must be immutable once created; a conflicting payload under the same ID fails closed.

The initial journal/checkpoint foundation is implemented in Draft PR #133 (`security/integrity-local-store-v1-20261231`, exact-head CI run `53024092565` SUCCESS on `8ca6156e7bece1243b980919995103f22f24c76f`). It verifies the pre-existing authenticated `dedup_scope`, persists immutable PREPARED/PENDING evidence, enforces one unresolved transition, and atomically promotes a matching receipt. This foundation does not yet provide the complete protected business-state snapshot, schema manifest, legacy migration, or caller integration required by this contract; it remains unmerged and must not be treated as Production-ready.

No local adapter operation may silently create a replacement transition when a pending or prepared transition already exists.

## 6. Coordinator protocol

### 6.1 Admission and verified reads

1. Obtain authenticated Backend `identity()`.
2. Validate org/project identity and schema version.
3. Open/admit the tenant-bound local store using the existing fail-closed lifecycle.
4. Read the authenticated witness checkpoint.
5. Compare local committed checkpoint and schema manifest to the witness.
6. If a PREPARED or PENDING transition exists, recover it before exposing protected state.
7. Only then return a verified snapshot with checkpoint sequence, digest, and verification time.

A cached status may be exposed only with an explicit non-authoritative marker, checkpoint, and freshness timestamp. Cached data must never authorize a protected mutation or Brain write.

### 6.2 New transition

1. Serialize the operation within the coordinator instance; enforce one unresolved transition per tenant in the local store.
2. Read and authenticate the witness checkpoint; compare it with the local committed checkpoint.
3. Build the candidate and immutable canonical envelope using the exact predecessor.
4. Persist PREPARED intent locally in a short SQLite transaction.
5. Request signer authorization outside SQLite.
6. On definitive signer rejection, record the rejection and leave committed state unchanged. On ambiguous signer outcome, retain PREPARED and query/retry the same ID and payload.
7. Persist the complete authorized candidate as PENDING in one local SQLite transaction.
8. Request witness compare-and-swap outside SQLite.
9. On exact authenticated witness confirmation, promote locally in one SQLite transaction and return CONFIRMED.
10. On definitive no-advance rejection, record REJECTED and preserve the prior committed state.
11. On ambiguous outcome or possible dispatch, retain PENDING and return UNKNOWN. Do not create a new transition ID.

### 6.3 Recovery

For the exact stored transition ID:

- If the witness reports the exact transition committed and the receipt matches the envelope, promote the same local candidate.
- If the witness reports no transition and the predecessor remains current, retry the same compare-and-swap with byte-identical payload and proof.
- If the witness reports a conflicting transition, stale predecessor, sequence gap, or different payload digest, fail closed.
- If the witness advanced but local pending evidence is missing or invalid, fail closed and require an explicit audited recovery procedure. Never roll the witness backward.
- If the witness is unavailable, retain pending evidence and block protected operations.

### 6.4 Retry and cancellation

An `AbortSignal` may stop the caller from waiting, but it cannot convert a dispatched remote operation into a rejection. Cancellation after possible dispatch returns UNKNOWN and leaves durable recovery evidence.

Retries must use the original transition ID and canonical payload bytes. A new ID is permitted only after the previous transition has a definitive no-advance result and a new candidate has been built from the latest verified predecessor.

## 7. Required caller migration

The refactor is complete only when every protected caller uses the coordinator:

| Caller | Required change |
|---|---|
| `AutoMemoryMiddleware.processInteraction()` | Await claim, UNKNOWN quarantine, commit, release/revert, and protected status. Never dispatch `brain.save()` before confirmed pre-dispatch quarantine. |
| Middleware maintenance timer | Replace synchronous purge/metrics with async coordinator maintenance. Start only after tenant admission. Serialize overlapping runs and use a deterministic batch transition. |
| `getStatus()` and observability | Return verified checkpoint/freshness or explicitly non-authoritative cached values; never imply current integrity without a witness read. |
| Operator CLI | Await authenticated identity, verified checkpoint, and witnessed operator resolution before reads or writes. |
| Startup | Do not expose protected operations until tenant admission and checkpoint verification succeed. |
| Shutdown/cancellation | Preserve PREPARED/PENDING evidence; never infer rejection from interrupted I/O. |
| Reconciliation | Preserve Backend positive receipt and negative terminalization fence semantics; bind evidence to the same operation ID and content hash. |

A partial migration that leaves a synchronous protected caller able to bypass the coordinator is not acceptable.

## 8. Maintenance and concurrency

- A maintenance invocation is single-flight within one process.
- Cross-process serialization is enforced by SQLite's short local write transaction plus the witness compare-and-swap; an in-process mutex alone is insufficient.
- Expiry purge is a deterministic batch with an explicit sorted member set and digest. UNKNOWN rows are excluded by invariant, not by caller convention alone.
- Maintenance never runs before authenticated tenant admission or while a transition is unresolved.
- A timer failure is observable and fail-closed; it must not fall back to the old synchronous purge path.
- Shutdown stops new maintenance work and leaves unresolved evidence intact.

## 9. Observability contract

The status surface may report:

- `integrityMode`: `LOCAL_ONLY`, `WITNESSED`, `DEGRADED`, or `UNVERIFIED`;
- tenant scope verification state (never expose credentials);
- committed checkpoint sequence and digest prefix;
- pending transition ID and phase (never expose owner tokens or secrets);
- last successful witness verification timestamp;
- authority availability and last error category;
- whether metrics are authoritative or cached.

`WITNESSED` is allowed only after a current authenticated checkpoint comparison. A local SQLite success or green unit suite is not sufficient.

## 10. Adversarial acceptance matrix

Before enabling the witnessed path, tests must exercise the real local adapter and a hostile authority test service:

1. No signer/witness call while a SQLite transaction is open.
2. Brain save is never dispatched when tenant admission, checkpoint verification, or UNKNOWN quarantine is not confirmed.
3. Same transition ID and byte-identical payload replay is idempotent.
4. Same transition ID with a different payload digest is rejected.
5. Signer rejection leaves committed state unchanged.
6. Signer timeout after possible dispatch recovers with the same ID.
7. Witness timeout before CAS is safely retried with the same ID.
8. Witness timeout after CAS recovers the exact receipt and promotes locally.
9. Local promotion failure after witness advance retains PENDING and recovers only from the exact receipt.
10. Witness checkpoint mismatch blocks every protected read and write.
11. Witness unavailable blocks claim, quarantine, commit, release, revert, purge, reconciliation, and operator resolution.
12. Two processes racing from one predecessor produce at most one accepted witness transition.
13. A losing process cannot overwrite or erase the winning transition evidence.
14. Process termination before/after PREPARED, signer authorization, PENDING commit, witness CAS, and local promotion is recoverable or fail-closed.
15. Cancellation after possible dispatch remains UNKNOWN.
16. Maintenance does not overlap, bypass tenant admission, or purge UNKNOWN.
17. CLI cannot read or mutate before authenticated tenant binding and checkpoint verification.
18. Cached status is clearly marked non-authoritative and cannot authorize a write.
19. Legacy/unscoped databases and unsupported schema versions fail closed without inferred tenant adoption.
20. Production refuses MemoryDedupStore when witnessed integrity is required.
21. Backend `found:false` without a terminalization fence cannot release UNKNOWN.
22. Positive Backend receipt with a mismatched operation ID or content hash cannot commit UNKNOWN.
23. Key rotation and revocation preserve historical proof verification and fail closed on unknown key versions.
24. Witness backup/restore, failover, and administrator recovery cannot move the accepted checkpoint backward.

The suite must include exact provider integration tests once a provider is qualified. Test doubles alone do not establish provider independence or monotonic durability.

## 11. Migration and rollout gates

1. Keep the existing synchronous local-only path explicitly labeled `LOCAL_ONLY`; never describe it as externally witnessed.
2. Introduce the v1 types and deterministic contract fixtures without changing Production behavior.
3. Implement and test the local PREPARED/PENDING/recovery adapter behind a separate isolated Draft PR.
4. Implement a deterministic hostile authority test service and complete the adversarial matrix.
5. Complete provider qualification under ADR-003, including independent administration, signer authorization, monotonicity, backup/restore, revocation, and cost/account constraints.
6. Only then implement provider adapters and refactor all callers behind an explicit feature gate.
7. Run exact-pair Backend tests, cross-repository conformance, all Node quality jobs, native SQLite tests, crash/replay tests, and hostile provider integration on one immutable exact SHA.
8. Do not enable Production enforcement until a separate review confirms all acceptance gates and the user explicitly authorizes the deployment plan.

## 12. Open decisions and current disposition

- Canonicalization profile and shared cross-language test vectors: **SPECIFIED AND EXACT-HEAD CI VERIFIED IN DRAFT PR #132; NOT MERGED / NOT APPROVED FOR PROVIDER USE**.
- Stable transition-ID derivation for maintenance and schema migration: **PROPOSED / TO FREEZE**.
- Initial SQLite PREPARED/PENDING transition-journal and checkpoint foundation: **IMPLEMENTED IN DRAFT PR #133; EXACT-HEAD CI SUCCESS; NOT MERGED**. Complete protected-state snapshot, schema manifest, legacy migration, and caller integration: **NOT COMPLETE**.
- `AsyncIntegrityCoordinatorV1`: **PARTIALLY IMPLEMENTED IN DRAFT PR #134**. The previously verified exact HEAD `2c23c935a96554a1a2d4ae367b4a01e2073046e4` covers durable PREPARED/PENDING orchestration, typed authority outcomes, exact-envelope recovery, local promotion handling, and multi-connection SQLite tests. A follow-up hardening patch is now on PR #134 at exact HEAD `f48769f2d2ad81c465a174a716b7454ed990b1fb`: `UNAVAILABLE` must carry `requestDisposition: NOT_DISPATCHED`; an unavailability result after possible dispatch is mapped to `UNKNOWN` for both signer and witness. Exact-head CI for this follow-up **PASSED** on `f48769f2d2ad81c465a174a716b7454ed990b1fb` (run `53041404913`): Node 22.14, 24, and 26 typecheck/lint/SQLite smoke/unit tests/build passed; 440 tests passed and 15 skipped; Node 24 10,000-row SQLite benchmark and npm audit passed. Integration-contract, backend-contract, DNS classification, and P1 release-gate jobs were skipped and are not counted as passes. The implementation now includes mandatory injected `readCheckpoint(tenant)` and read-only `getTransition(tenant, transitionId)` witness ports, with fail-closed orchestration: new PREPARED work is blocked unless the authenticated witness checkpoint matches the local/envelope predecessor; PENDING recovery first queries the exact transition, promotes only a receipt bound to that exact envelope, and retries the CAS only when lookup is ABSENT and the witness checkpoint still matches the predecessor. Hostile tests cover committed lookup recovery, unavailable lookup, wrong-transition receipts, checkpoint mismatch, and unavailable checkpoint reads. This work is on PR #134 exact HEAD `885353d14932f43a7adf97bf9c993767f1f7c077`; exact-head CI **PASSED** on run `53042272966`: Node 22.14/24/26 typecheck, lint, native SQLite smoke, unit tests, and build passed; 445 tests passed and 15 skipped; Node 24 10,000-row SQLite benchmark and npm audit passed. Backend-contract, runtime-consistency, and DNS classification gates were skipped for this PR and are not counted as passes. These are injected interfaces, not a qualified provider adapter. `AuthorizationEvidenceV1` canonical-claims binding and immutable local persistence are implemented in Draft PR #137 (exact-head CI verified; not merged). The runtime coordinator factory is still not referenced by production source callers, and provider response authentication/cryptographic verification plus full admission/reconciliation/maintenance integration remain **NOT IMPLEMENTED**. This is a partial implementation, not contract completion.
- PR ancestry: PR #131 is a parallel contract branch and is **not an ancestor** of PR #132. The implementation stack is PR #132 → PR #133 → PR #134. The contract-to-runtime relationship is therefore semantic, not yet a Git ancestry dependency; a future integration change must reconcile the contract and implementation explicitly without rewriting history.
- Full caller refactor: **NOT IMPLEMENTED**.
- Independent signer and monotonic witness provider: **BLOCKED** under ADR-003.
- Production integrity enforcement: **NOT IMPLEMENTED / NOT PROVEN**.

This ADR is a versioned implementation proposal only. It changes no runtime code, public API, database schema, secret, CI workflow, cloud resource, Main branch, or Production system. It does not authorize billing, merge, or deployment.
