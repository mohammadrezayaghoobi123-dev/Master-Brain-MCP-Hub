# Async Integrity Coordinator v1 Authenticated Authority Responses

- Status: Design proposal for review
- Date: 2027-01-02
- Scope: Signer and Witness response authentication for the existing Async Integrity Coordinator v1 contract
- Parent: Hub PR #139, exact base commit `4dc302b6e00c52cfc24379e3557658f91d6f5757`
- Related: ADR-005; Hub PR #137

## 1. Problem statement

The coordinator calls cryptographic verifier ports for signer and witness results, but several response contracts do not carry a portable, typed authentication statement. In particular, `CheckpointV1`, the `ABSENT` transition-lookup variant, and `DefinitiveRejectionV1` do not expose a signature envelope. `WitnessReceiptV1` has an opaque `authentication` string, while `SignerProofV1` has signature fields but no request-nonce binding or key epoch. A verifier interface alone does not make a response independently verifiable.

This proposal closes that protocol gap without selecting or pretending to provision a production signer or witness.

## 2. Security objectives

1. Authenticate every authoritative CONFIRMED or definitive REJECTED response with Ed25519.
2. Bind the signature to the authority role, protocol version, operation, tenant, transition identity where applicable, request nonce, response payload digest, key identity, and issuance metadata.
3. Authenticate negative evidence, especially Witness `ABSENT`, as strongly as positive evidence.
4. Prevent cross-tenant, cross-transition, cross-operation, and cross-authority response substitution.
5. Make retries idempotent while detecting replay of a response against a different request.
6. Fail closed: missing, malformed, stale, unknown-key, revoked-key, nonce-mismatched, or invalidly signed evidence must never become CONFIRMED or definitive REJECTED.
7. Keep signing private keys outside the Hub and outside the local SQLite rollback domain.
8. Preserve the existing no-network-inside-SQLite-transaction invariant and the independent-administration requirement for the Witness.

## 3. Proposed wire contract

### 3.1 Request context

Each authority call receives an explicit request context:

- `protocol`: `master-brain-integrity-v1`
- `authority`: `SIGNER` or `WITNESS`
- `operation`: a closed operation enum (for example `AUTHORIZE_TRANSITION`, `READ_CHECKPOINT`, `GET_TRANSITION`, `COMMIT_TRANSITION`)
- `tenant`: exact org/project scope
- `transitionId`: required for transition-scoped operations; absent only for tenant checkpoint reads
- `envelopeDigest`: required when the operation is bound to a transition envelope
- `requestNonce`: cryptographically random 256-bit value, generated once per logical authority operation and reused unchanged for idempotent retries of that operation

The coordinator persists request nonces and their operation bindings before dispatch when dispatch can change authority state. Read-only request nonce lifecycle must also be retained for the duration of the retry/recovery window. A nonce must never be reused for a different authority, operation, tenant, transition, or envelope digest.

### 3.2 Signed response envelope

Every authoritative result that can advance local state or establish a definitive no-advance result is wrapped in:

```ts
interface AuthorityResponseEnvelopeV1<TPayload> {
  protocol: 'master-brain-integrity-v1';
  authority: 'SIGNER' | 'WITNESS';
  operation: IntegrityAuthorityOperationV1;
  tenant: TenantScopeV1;
  transitionId: string | null;
  envelopeDigest: string | null;
  requestNonce: string;
  keyId: string;
  keyEpoch: number;
  algorithm: 'Ed25519';
  issuedAt: string;
  expiresAt: string;
  payloadDigest: string;
  payload: TPayload;
  signature: string;
}
```

The signature is Ed25519 over a domain-separated, canonical UTF-8 representation of every envelope field except `signature`. The domain separator is a fixed protocol constant and is included in the signed preimage. `payloadDigest` is recomputed from the canonical payload; the verifier must reject a mismatch before trusting the signature result. The exact canonicalization profile must reuse the already-reviewed integrity canonicalization fixture; it must not use ad hoc `JSON.stringify` behavior.

### 3.3 Covered payloads

The envelope is mandatory for:

- Signer: `SignerProofV1` and `DefinitiveRejectionV1`.
- Witness: `CheckpointV1`, all `IntegrityTransitionLookupV1` variants including `ABSENT`, `WitnessReceiptV1`, and `DefinitiveRejectionV1`.

Transport errors, timeouts, malformed HTTP responses, and unavailable services are not authoritative signed outcomes. They remain UNKNOWN or UNAVAILABLE according to the existing dispatch-disposition rules; they must never be converted to REJECTED.

## 4. Verification algorithm

The adapter verifies in this order, returning a typed failure reason internally and mapping all trust failures to coordinator outcome UNKNOWN:

1. Parse with strict schema validation; reject unknown protocol versions, algorithms, and operation/authority combinations.
2. Check authority role, operation, tenant, transition ID, and envelope digest against the outstanding request context.
3. Compare request nonce byte-for-byte with the nonce persisted for that logical operation.
4. Recompute canonical payload digest and canonical signed preimage.
5. Resolve `keyId + keyEpoch` only from the configured authority-specific trust store; reject unknown, revoked, or out-of-policy keys.
6. Enforce configured `issuedAt` / `expiresAt` and clock-skew policy.
7. Verify Ed25519 signature using the public key from the trust store.
8. Atomically mark the response/request nonce as consumed for that operation. An exact duplicate response for the same idempotent operation may be accepted only as the same persisted response digest; the same nonce with any different binding or payload is rejected as replay.
9. Apply payload-specific semantic binding checks already required by the coordinator (checkpoint predecessor, receipt transition, rejection no-advance semantics, etc.).

No response is trusted merely because the adapter method returned `true`; the concrete verifier must implement these checks and expose a deterministic, testable result.

## 5. Key management and trust separation

- Ed25519 is the only v1 response-signature algorithm. Algorithm agility is deferred to a separately versioned protocol.
- Signer and Witness have separate trust stores and separate key namespaces.
- The Hub contains public trust material only; no private signing keys, seed material, or secret-bearing fixtures.
- Key rotation uses monotonically increasing `keyEpoch`; key activation, retirement, and revocation are explicit trust-store state.
- The Witness key and its monotonic state must be administered outside the Hub host and SQLite rollback domain. A second Worker in the same unqualified account is not sufficient evidence of independence.
- Key compromise/revocation handling must cause outstanding responses signed by revoked keys to fail closed.

## 6. Recovery, idempotency, and replay semantics

- A transition's operation nonce is durable and stable across retry/recovery for that same logical operation.
- Repeating the same operation with the same tenant, transition, envelope digest, and nonce is idempotent.
- A new operation phase gets a new nonce, even when it concerns the same transition.
- An exact previously verified response may be replayed locally only when its persisted response digest and full request binding match the outstanding operation.
- Reusing a nonce across different operations or bindings, or receiving a changed response under the same nonce, returns UNKNOWN and preserves PREPARED/PENDING state.
- An authenticated Witness `ABSENT` response proves only that the Witness reports no committed record for the exact tenant/transition at the time represented by that signed response. It does not itself prove a prior write was never dispatched; coordinator state rules still govern whether retry is safe.
- A definitive rejection is accepted only when its signed payload explicitly binds the exact request and proves the authority-specific no-advance condition. Otherwise it is UNKNOWN.

## 7. Proposed implementation boundaries

Observed existing files:
- `src/lib/integrity-local-store-v1.ts`: current v1 payload types and SQLite local store.
- `src/lib/async-integrity-coordinator-v1.ts`: authority ports and coordinator state machine.
- `tests/async-integrity-coordinator-v1.test.ts`: coordinator tests.
- `tests/integrity-local-store-v1.test.ts`: local persistence tests.
- `tests/integrity-authorization-evidence-v1.test.ts`: immutable authorization evidence tests.
- `src/lib/integrity-canonical-v1.ts` and `tests/fixtures/integrity-canonical-v1.json`: canonicalization implementation and fixture, subject to its existing review/approval status.

Proposed new modules:
- `src/lib/integrity-authority-response-v1.ts`: request context, response envelope, operation enums, canonical signed-preimage and payload-digest functions.
- `src/lib/integrity-authority-response-verifier-v1.ts`: pure verifier contract and Ed25519 implementation using Node's built-in `node:crypto` primitives; no network access and no private-key handling.
- `src/lib/integrity-authority-trust-store-v1.ts`: read-only public-key resolver interface with key epoch and revocation metadata; no embedded production keys.
- `tests/integrity-authority-response-v1.test.ts`: canonicalization and envelope contract tests.
- `tests/integrity-authority-response-verifier-v1.test.ts`: cryptographic and adversarial verification tests.
- `tests/fixtures/integrity-authority-response-v1.json`: deterministic public test vectors only; private test seeds remain test-local and must never be reused operationally.

The implementation must first verify repository crypto/runtime conventions and exact canonicalization API signatures before freezing these proposed interfaces.

## 8. Required adversarial tests

- Valid Ed25519 response verifies for each covered authority operation.
- Missing signature, malformed signature encoding, tampered payload, and tampered metadata fail.
- Wrong authority, operation, tenant, transition ID, envelope digest, or request nonce fail.
- Signer key presented for Witness, and vice versa, fails.
- Unknown key ID, wrong key epoch, retired/revoked key, and unsupported algorithm fail.
- Expired response, future-issued response outside allowed clock skew, and malformed timestamps fail.
- Signed `ABSENT` verifies only for the exact tenant, transition, lookup operation, and request nonce.
- Unsigned or replayed `ABSENT` never authorizes a retry or a state transition.
- Definitive rejection without valid signed no-advance semantics remains UNKNOWN.
- Exact duplicate response for the same persisted idempotent request is accepted without duplicate state advancement.
- Reuse of the same nonce with a different operation, tenant, transition, envelope digest, or payload fails.
- Crash/reopen recovery retains the exact operation nonce and response digest needed for safe replay.
- SQLite rollback or local state tampering cannot mint a valid authority signature or restore a consumed nonce to a different request binding.

## 9. Non-goals

- Implementing or deploying an external Signer, Witness, KMS, HSM, or keyset service.
- Claiming that the current Replay Registry Worker is a qualified Witness.
- Migrating production callers, Auto-Memory middleware, startup, maintenance, CLI, or reconciliation flows.
- Changing the Backend's authority over Brain operation outcomes.
- Production schema migration, deployment, merge, or changes to Main/default/Production.

## 10. Decisions required before implementation is frozen

1. Maximum response age and permitted clock skew values; configuration must be explicit and fail closed when absent.
2. Exact public trust-store source and operational ownership for Signer and Witness keysets.
3. Retention/garbage-collection policy for consumed nonce and response-digest records after a transition is terminal.
4. Whether signed response envelopes are introduced compatibly inside v1 or require a v1 wire-contract revision/version bump. Recommendation: treat this as a breaking v1 contract revision unless all consumers are proven internal and unshipped; do not silently accept both signed and unsigned response shapes.
