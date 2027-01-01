# Security Design Specification: Authenticated Integrity Authority Responses

- **Status:** Engineering design revision for review; implementation not authorized by this document alone
- **Date:** 2027-01-02
- **Protocol family:** Master Brain Async Integrity Coordinator
- **Affected contract:** Async Integrity Coordinator v1 authority boundary
- **Parent integration baseline:** Hub PR #139, base commit `4dc302b6e00c52cfc24379e3557658f91d6f5757`
- **Design PR:** #142
- **Related contract:** ADR-005; coordinator implementation in PR #137

## 0. Executive decision

The current authority ports expose verifier methods, but several authoritative result payloads do not carry a portable cryptographic authentication statement. A boolean verifier port is not itself evidence: unless the exact response bytes, request binding, authority identity, and trusted key are available to the verifier, callers cannot independently establish what was authenticated.

This specification proposes a **signed response envelope** using Ed25519 and the repository's explicitly identified canonicalization profile. It separates:

1. a stable **idempotency key** for one logical state-changing operation;
2. a fresh, unpredictable **request nonce** for each authority request attempt; and
3. the authority's monotonically ordered checkpoint / operation record.

This separation is essential. Reusing one nonce forever across retries makes replay and recovery semantics ambiguous. A fresh nonce per attempt prevents an old response from satisfying a new request, while a stable idempotency key prevents duplicate state changes at the authority.

The design does not claim that a signature proves a response is truthful if the signing authority itself is compromised. Signatures establish origin and integrity relative to a trust root; independent Witness administration, monotonic compare-and-swap, and Backend evidence remain separate trust requirements.

## 1. Observed defect and scope

### 1.1 Observed contract gap

At the reviewed PR #137 contract:

- `CheckpointV1` contains only `sequence` and `digest`.
- `IntegrityTransitionLookupV1` has an unauthenticated `{ state: 'ABSENT' }` variant.
- `DefinitiveRejectionV1` has no explicit signature or authentication envelope.
- `WitnessReceiptV1.authentication` is an opaque string.
- `SignerProofV1` carries a signature, key ID, algorithm, and issue time, but not an explicit request-attempt nonce, key epoch, or common response envelope.
- `verifyCheckpoint`, `verifyTransitionLookup`, and `verifyRejection` are interfaces whose correctness depends entirely on provider implementations. The interface shape alone cannot establish cryptographic verification.

The coordinator's current mock tests include verifier functions that return `true`; these are useful for state-machine tests but are not cryptographic conformance evidence.

### 1.2 In scope

- Signer and Witness response authentication.
- Typed, closed authority operations and strict response schemas.
- Ed25519 verification and public-key trust resolution.
- Request/response binding, freshness, replay, idempotency, and recovery semantics.
- Signed positive and negative evidence, including Witness `ABSENT`.
- Adversarial tests, canonicalization vectors, and acceptance criteria.

### 1.3 Out of scope

- Selecting, provisioning, or deploying a real Signer, Witness, KMS, HSM, or trust-distribution service.
- Claiming that a Worker or Durable Object in the same unqualified account is an independent Witness.
- Moving production callers to the coordinator.
- Authorizing Main/default/Production changes, merge, deployment, or production database migration.
- Treating a valid signature as proof that Backend business data is true or that the signer policy is correct.

## 2. Security model

### 2.1 Assets

1. Tenant-scoped integrity checkpoint: `(orgId, projectId, sequence, digest)`.
2. Immutable transition identity and canonical transition envelope.
3. Signer authorization decision and its exact scope.
4. Witness commit, checkpoint, lookup, and rejection evidence.
5. Local PREPARED/PENDING/COMMITTED/REJECTED state and recovery metadata.
6. Public trust material, key epochs, revocation state, and trust-bundle version.
7. Backend positive receipts and terminalization fences that establish Brain write outcomes.

### 2.2 Trust boundaries

| Boundary | Trusted responsibility | Explicit non-responsibility |
|---|---|---|
| Coordinator / Hub | Validate schemas, bind request context, verify signatures, enforce local state machine | Must not mint authority signatures or infer authority outcomes |
| Local SQLite | Durable local intent, pending state, and recovery metadata | Not a trust root; not rollback-resistant |
| Signer | Authorize exact transition under policy and return authenticated decision | Does not establish that a Brain write was stored |
| Witness | Independently maintain monotonic tenant checkpoint and authenticated transition history | Does not replace Backend operation receipts |
| Backend | Establish whether the exact Brain operation was stored or terminalized | Does not replace independent integrity Witness |
| Trust root / keyset control plane | Authenticate authority public keys, epochs, and revocations | Must not be mutable solely by the Hub process |

### 2.3 Adversary capabilities

The design must remain safe if an attacker can:

- replay, delay, reorder, duplicate, truncate, or modify network responses;
- substitute responses across tenants, projects, transitions, operations, authorities, or key epochs;
- submit malformed JSON, duplicate keys, unknown fields, invalid Unicode, oversized fields, or invalid encodings;
- cause timeouts, connection resets, process crashes, and lost acknowledgements at any protocol boundary;
- read, modify, delete, or restore an old local SQLite snapshot;
- cause local retries and recovery to overlap;
- present stale, unknown, revoked, or cross-authority public keys;
- exploit a verifier mock or adapter that returns `true` without performing cryptographic verification.

The design does **not** assume resistance to compromise of both the authority signing key and its independent trust root, nor to simultaneous compromise of the Signer, Witness, and their separate administrative control planes. Those are residual risks requiring operational controls and incident response.

### 2.4 Security properties

- **Authenticity:** response was signed by the authority key accepted under the configured trust policy.
- **Integrity:** every security-relevant response field and the canonical payload digest are covered by the signature.
- **Request binding:** a response is valid only for the exact authority, operation, tenant, transition, envelope digest, idempotency key, and request nonce that were sent.
- **Domain separation:** a signature for one authority or operation cannot be reinterpreted as another.
- **Freshness:** stale or not-yet-valid responses are rejected according to explicit policy.
- **Replay resistance:** a response for a previous request attempt cannot satisfy a new attempt.
- **Idempotency:** repeating a logical write does not create a second authority transition.
- **Monotonicity:** Witness checkpoint state cannot move backwards or accept two conflicting successors from the same predecessor.
- **Fail-closed behavior:** unverified or ambiguous evidence never advances local state and never becomes a definitive rejection.
- **Auditability:** verification failures have stable machine-readable codes without leaking secrets.

## 3. Protocol primitives and encoding

### 3.1 Fixed v1 cryptographic profile

| Purpose | v1 requirement |
|---|---|
| Signature algorithm | Ed25519 only |
| Payload / envelope digest | SHA-256 |
| Digest text encoding | 64 lowercase hexadecimal characters |
| Request nonce | 32 bytes from a cryptographically secure random generator |
| Nonce text encoding | unpadded base64url; decode and length-check before comparison |
| Signature | exactly 64 raw Ed25519 signature bytes |
| Signature text encoding | unpadded base64url; reject non-canonical encodings |
| Public key | Ed25519 public key resolved from authority-scoped trust material |
| Time representation | integer Unix epoch milliseconds |
| Canonical profile identifier | `master-brain-integrity-canonical-v1` |
| Protocol domain | fixed ASCII constant: `MASTER-BRAIN-INTEGRITY-AUTHORITY-RESPONSE-V1\0` |

No algorithm negotiation is permitted in v1. An absent or different algorithm is a verification failure, not a fallback opportunity.

The canonicalization profile is the repository's constrained JSON profile, **not RFC 8785/JCS**. It accepts plain JSON values, safe integers only, deterministic UTF-16 code-unit key ordering, preserved array order, and rejects unsupported object shapes and malformed Unicode. Cross-language implementations must pass the same shared conformance vectors. If that profile is not approved as a cross-language protocol contract, implementation must stop and version a separately approved canonicalization profile rather than silently substitute one.

### 3.2 Strict parsing rules

Before cryptographic verification:

- Reject duplicate JSON object member names at the transport parser boundary; do not allow parser-dependent last-key-wins behavior.
- Reject unknown envelope fields and unknown fields in each closed payload schema.
- Reject missing required fields, wrong primitive types, unsafe integers, invalid Unicode, non-canonical base64url, and over-limit values.
- Validate payload discriminants before selecting payload-specific validation.
- Never silently coerce strings to numbers, null to missing, or one operation variant to another.
- Set explicit transport/body and field-size limits in the adapter; limits must be covered by tests and documented in deployment configuration.
- Do not include private keys, secret material, raw authorization credentials, or unredacted sensitive payloads in diagnostics.

## 4. Request protocol: nonce versus idempotency

### 4.1 Stable logical idempotency key

Each state-changing authority operation has one stable idempotency key, computed from the canonical tuple:

```text
(protocol, authority, operation, tenant, transitionId, envelopeDigest)
```

The canonical tuple is SHA-256 hashed and encoded as lowercase hexadecimal. The authority persists this key with the first accepted operation. A later request with the same key and identical immutable binding returns the same logical outcome without applying the state transition twice. The same key with a different binding is a terminal conflict.

For read-only operations, an idempotency key is not a substitute for a request nonce and need not imply durable authority-side mutation.

### 4.2 Fresh request-attempt nonce

Every distinct authority request attempt carries a new 256-bit CSPRNG nonce. The nonce is generated before dispatch and included in the request context. It is echoed in the signed response.

- A transport-level retry that is demonstrably the same in-flight attempt may reuse the same nonce and exact request bytes.
- A new recovery attempt after an uncertain result uses a new nonce.
- A new operation phase always uses a new nonce.
- The stable idempotency key remains unchanged across retries of the same logical state-changing operation.
- A nonce must never be reused with a different authority, operation, tenant, transition ID, envelope digest, or idempotency key.

This distinction prevents a response captured for an earlier attempt from being accepted as the response to a later attempt.

### 4.3 Persistence and rollback boundary

The local store may persist the attempt nonce and request binding to support crash recovery. However, **local SQLite persistence is not a replay-protection trust anchor**: an attacker who restores an old database snapshot can restore old nonce records too.

Therefore:
- A process restart with a known unresolved logical write may retry using the same stable idempotency key but a fresh request nonce.
- The authority must deduplicate the logical write by idempotency key and return a response signed for the new nonce.
- The Witness must enforce a monotonic compare-and-swap on the predecessor checkpoint.
- After local restore or suspected rollback, the coordinator must reconcile the local checkpoint with the independently administered Witness before any protected write.
- No claim may be made that a local nonce table alone prevents full-database rollback or replay.

## 5. Signed response envelope

### 5.1 Typed envelope

The proposed envelope is a closed protocol object:

```ts
interface AuthorityResponseEnvelopeV1<TPayload> {
  protocol: 'master-brain-integrity-authority-response-v1';
  canonicalProfile: 'master-brain-integrity-canonical-v1';
  authority: 'SIGNER' | 'WITNESS';
  authorityId: string;
  operation: IntegrityAuthorityOperationV1;
  tenant: TenantScopeV1;
  transitionId: string | null;
  envelopeDigest: string | null;
  idempotencyKey: string | null;
  requestNonce: string;
  keyId: string;
  keyEpoch: number;
  algorithm: 'Ed25519';
  issuedAtMs: number;
  expiresAtMs: number;
  payloadDigest: string;
  payload: TPayload;
  signature: string;
}
```

The response's `authorityId` must match the configured authority identity for the operation. `tenant`, `transitionId`, `envelopeDigest`, `idempotencyKey`, `operation`, and `requestNonce` must exactly match the outstanding request context, including explicit null values where the operation schema permits null.

### 5.2 Signature preimage

The signature is calculated over:

```text
UTF8(DOMAIN_SEPARATOR)
||
UTF8(canonicalize({
  protocol,
  canonicalProfile,
  authority,
  authorityId,
  operation,
  tenant,
  transitionId,
  envelopeDigest,
  idempotencyKey,
  requestNonce,
  keyId,
  keyEpoch,
  algorithm,
  issuedAtMs,
  expiresAtMs,
  payloadDigest
}))
```

The `signature` field is excluded from the signed object. The payload itself is separately canonicalized and hashed; `payloadDigest` is included in the signed preimage. The verifier recomputes the payload digest from the strictly parsed payload and compares it before accepting the signature.

The signature does not cover a transport serialization. It covers the protocol-defined canonical representation. No implementation may sign one representation and verify another.

### 5.3 Payload coverage matrix

| Authority | Operation | Required authenticated payload |
|---|---|---|
| Signer | `AUTHORIZE_TRANSITION` | Bound signer proof or definitive no-advance rejection |
| Signer | `GET_AUTHORIZATION` (if supported) | Existing authorization status bound to the queried transition |
| Witness | `READ_CHECKPOINT` | Checkpoint plus witness state version / observation metadata |
| Witness | `GET_TRANSITION` | `ABSENT`, `COMMITTED`, or `REJECTED` result, always signed |
| Witness | `COMMIT_TRANSITION` | Commit receipt or definitive no-advance rejection |
| Witness | `GET_RECEIPT` (if supported) | Receipt bound to the exact transition and current witness record |

An operation not listed above must not be accepted by the v1 verifier until it has a separately specified request schema, payload schema, and conformance tests.

## 6. Payload semantics

### 6.1 Signer proof

A signer proof must bind at least:

- protocol and transition ID;
- tenant scope;
- transition-envelope digest and payload digest;
- signer policy / decision identifier;
- signer authority identity;
- authorization outcome;
- issue time and, where applicable, policy validity window.

A signature over a proof that omits tenant or operation binding is insufficient. The common envelope supplies request and key binding; payload fields supply policy-decision semantics.

### 6.2 Witness checkpoint

A checkpoint response must include:

- exact tenant;
- monotonic sequence;
- checkpoint digest;
- witness authority identity;
- a state-version / linearization marker sufficient to compare observations;
- response freshness metadata in the common envelope.

A bare `sequence + digest` is not sufficient to prove which tenant or authority produced the observation.

### 6.3 Witness transition lookup and authenticated ABSENT

The lookup payload is a closed discriminated union:

```ts
type WitnessTransitionLookupPayloadV1 =
  | {
      state: 'ABSENT';
      observedCheckpoint: CheckpointV1;
      linearizationId: string;
    }
  | {
      state: 'COMMITTED';
      receipt: WitnessReceiptPayloadV1;
      observedCheckpoint: CheckpointV1;
      linearizationId: string;
    }
  | {
      state: 'REJECTED';
      rejection: DefinitiveRejectionPayloadV1;
      observedCheckpoint: CheckpointV1;
      linearizationId: string;
    };
```

The `ABSENT` response is authenticated evidence that the Witness's linearizable lookup found no record for the exact tenant and transition at the response's linearization point. It is **not**, by itself, permission to retry a write.

Retry safety additionally requires:
1. the lookup request was bound to the exact tenant, transition ID, envelope digest, and operation;
2. the response nonce matches the current request attempt;
3. the signed observed checkpoint equals the expected predecessor checkpoint;
4. the Witness guarantees that lookup and commit operations are serialized against the same monotonic checkpoint;
5. the subsequent commit uses the same logical idempotency key and compare-and-swap predecessor.

If the observed checkpoint is ahead of, behind, or otherwise inconsistent with the expected predecessor, the coordinator returns UNKNOWN and reconciles; it must not infer absence means safe retry.

### 6.4 Definitive rejection

A definitive rejection payload must include:

- authority and authority-specific reason code;
- exact tenant, transition ID, envelope digest, and idempotency key binding;
- explicit `noAdvance: true` semantics;
- observed checkpoint / authority state marker where relevant;
- a closed rejection classification.

A signed error message, HTTP status, timeout, or generic `definitive: true` flag is not sufficient. The authority contract must guarantee that a definitive rejection means the logical operation did not advance and cannot later advance under that same idempotency key. If the adapter cannot establish that guarantee, the coordinator returns UNKNOWN.

## 7. Verification algorithm and failure mapping

The verifier returns a discriminated result, not a boolean:

```ts
type AuthorityVerificationResultV1<T> =
  | { valid: true; payload: T; responseDigest: string; trustEpoch: number }
  | {
      valid: false;
      code:
        | 'MALFORMED_RESPONSE'
        | 'UNSUPPORTED_PROTOCOL'
        | 'BINDING_MISMATCH'
        | 'NONCE_MISMATCH'
        | 'PAYLOAD_DIGEST_MISMATCH'
        | 'UNKNOWN_KEY'
        | 'KEY_EPOCH_MISMATCH'
        | 'REVOKED_KEY'
        | 'INVALID_SIGNATURE'
        | 'NOT_YET_VALID'
        | 'EXPIRED'
        | 'REPLAY_DETECTED'
        | 'SEMANTIC_BINDING_FAILURE';
    };
```

Verification order:

1. Enforce transport/body limits and strict parsing, including duplicate-key rejection.
2. Validate the closed schema and canonical profile identifier.
3. Validate authority identity, authority role, operation, tenant, transition ID, envelope digest, and idempotency key against the locally constructed request context.
4. Decode and length-check the 32-byte nonce; compare it exactly with the request-attempt nonce.
5. Recompute canonical payload digest and compare with `payloadDigest`.
6. Resolve the exact `(authorityId, keyId, keyEpoch)` tuple from the authority-specific trust store.
7. Reject unknown, inactive, expired, retired, or revoked keys and reject trust-bundle rollback.
8. Validate `issuedAtMs` and `expiresAtMs` against an injected clock and mandatory policy: `issuedAtMs <= now + allowedClockSkewMs`, `expiresAtMs > now - allowedClockSkewMs`, `expiresAtMs > issuedAtMs`, and `expiresAtMs - issuedAtMs <= maxResponseLifetimeMs`.
9. Verify Ed25519 over the exact domain-separated canonical preimage.
10. Validate payload-specific semantics, including checkpoint predecessor, receipt binding, lookup linearization, and rejection no-advance guarantees.
11. Persist the verified response digest and operation binding atomically with the local state transition. An exact duplicate for the same request attempt may be recognized as idempotent; any different digest or binding under the same attempt nonce is replay/conflict.
12. Only then return authenticated evidence to the coordinator state machine.

Any verification failure maps to UNKNOWN for a potentially dispatched write. It must never be converted to REJECTED. A read-only request failure may be reported as unavailable, but it cannot resolve an existing UNKNOWN write.

### 7.1 Time policy

Freshness is not a replacement for nonce binding or idempotency. It is an additional bound on how long a signed response may be accepted.

The verifier configuration must require:
- `maxResponseLifetimeMs`;
- `allowedClockSkewMs`;
- a clock interface injectable in tests and backed operationally by a monitored system clock.

No silent defaults are allowed. Configuration absence or invalid values fail closed. Numeric operational values must be selected against actual network latency, retry behavior, and clock synchronization objectives before a provider is qualified; they must not be guessed in code.

## 8. Key lifecycle and trust distribution

### 8.1 Authority separation

Signer and Witness must have different:
- authority IDs;
- public-key namespaces;
- trust roots;
- key rotation and revocation procedures;
- administrative ownership.

A Signer key must never verify a Witness response, even if the same public-key bytes are accidentally configured in both stores.

### 8.2 Trust bundle

A trust bundle must contain, at minimum:

- protocol and authority ID;
- trust-root identifier;
- monotonically increasing trust-bundle version;
- key ID, key epoch, public key, activation time, retirement time, and revocation status;
- signature by an independently pinned trust root.

The verifier must authenticate the trust bundle and reject rollback to a lower version. The monotonic trust-bundle high-water mark cannot be protected solely by the same SQLite file whose rollback is in scope. It requires an independently protected anchor or a startup reconciliation with the trust control plane.

The exact trust-bundle distribution service and administrative owner remain deployment prerequisites. No production public key is invented or embedded by this design.

### 8.3 Private-key handling

- The Hub verifier handles public keys only.
- Private signing keys remain within the separately administered authority service or its approved HSM/KMS boundary.
- Test private keys are generated ephemerally and used only in test processes.
- No private key, seed, signing credential, or production secret is committed to the repository, logs, fixtures, or CI artifacts.
- A key rotation must preserve explicit overlap / retirement rules and must not silently accept a revoked key.

## 9. State machine, idempotency, and recovery

### 9.1 Logical write lifecycle

1. Construct and validate the immutable transition envelope.
2. Persist PREPARED intent and stable idempotency key locally in a short transaction.
3. Generate a fresh request nonce and persist the attempt context.
4. Call Signer outside any SQLite transaction.
5. Verify the signed Signer response. On success, persist the exact proof and move to PENDING; on uncertain dispatch or failed verification, retain PREPARED and return UNKNOWN.
6. Generate a fresh request nonce for the Witness commit attempt; keep the same logical idempotency key for that logical Witness transition.
7. Call Witness outside any SQLite transaction. Witness performs monotonic compare-and-swap against the exact predecessor checkpoint.
8. Verify the signed receipt or definitive no-advance rejection.
9. Persist the exact verified receipt and promote local state in one short SQLite transaction.
10. If local promotion fails after Witness commit, preserve LOCAL_PROMOTION_UNKNOWN and recover by querying/replaying the exact Witness record; never mint a second logical transition.

### 9.2 Crash and recovery rules

| Failure point | Required recovery behavior |
|---|---|
| Before local PREPARED commit | No authority call has occurred; operation may restart normally |
| After PREPARED, before Signer dispatch | Reuse logical idempotency key; create a fresh attempt nonce |
| Signer may have received request, response lost | Query/retry same logical idempotency key with a fresh nonce; authority returns the same logical decision signed for the new nonce |
| Signer response malformed or invalid | Keep PREPARED; UNKNOWN if dispatch may have occurred |
| After PENDING, before Witness dispatch | Reuse exact persisted Signer proof; create fresh Witness attempt nonce |
| Witness may have committed, response lost | Query exact transition with a fresh nonce; accept only signed COMMITTED/ABSENT/REJECTED semantics with checkpoint consistency |
| Witness commit confirmed, local promotion failed | Replay exact verified receipt or fetch it under a fresh nonce; do not re-commit as a new logical operation |
| Local DB restored from an old snapshot | Reconcile with independently administered Witness checkpoint before any protected write; local snapshot is not authoritative |
| Trust bundle appears older than previously observed version | Fail closed and reconcile with trust control plane |

### 9.3 SQLite transaction boundary

No network call, keyset fetch, remote clock query, or external verifier callback may execute while a SQLite transaction is open. Local nonce/attempt metadata and verified response evidence are persisted atomically in short transactions. Database triggers may enforce local transition invariants but are not cryptographic proof and are not rollback-resistant.

## 10. Implementation boundaries

Candidate code boundaries, to be confirmed against the exact parent tree before implementation:

- `src/lib/integrity-authority-response-v1.ts`: operation enums, request context, closed response envelope types, canonical signed-preimage.
- `src/lib/integrity-authority-response-verifier-v1.ts`: pure verification algorithm and Ed25519 verification using Node's built-in `node:crypto`.
- `src/lib/integrity-authority-trust-store-v1.ts`: read-only trust-bundle resolver and key lifecycle validation.
- `src/lib/async-integrity-coordinator-v1.ts`: request-attempt creation, response verification gates, fail-closed outcome mapping.
- `src/lib/integrity-local-store-v1.ts`: durable operation idempotency key, request-attempt metadata, verified response digest, and recovery records.
- Tests: dedicated unit, cryptographic, SQLite recovery, and adversarial suites.
- Fixtures: canonicalization and public test vectors only.

Before freezing interfaces, implementation must inspect the exact target branch's current types, canonicalization module, lockfile, TypeScript target, Node runtime, and test conventions. The Ed25519 implementation must use the supported Node runtime API without adding a dependency unless a concrete compatibility gap is demonstrated.

## 11. Verification and adversarial test plan

### 11.1 Cryptographic positive tests

- Valid Ed25519 envelope verifies for every operation in the coverage matrix.
- Independent implementation test vectors reproduce the same canonical preimage, payload digest, and signature verification result.
- Exact response is accepted only for the matching authority and request context.

### 11.2 Negative / mutation tests

- Missing, malformed, truncated, oversized, non-canonical, or wrong-length signature fails.
- One-bit mutation of any signed field or payload fails.
- Payload digest mismatch fails before trust is granted.
- Unknown fields, duplicate JSON keys, malformed Unicode, unsafe integer, and unsupported algorithm fail.
- Wrong authority, authority ID, operation, tenant, transition, envelope digest, idempotency key, or request nonce fails.
- Signer key used for Witness and Witness key used for Signer fail.
- Unknown key ID, wrong key epoch, inactive key, retired key, revoked key, invalid trust-bundle signature, or trust-bundle rollback fails.
- Future-issued, expired, zero/negative lifetime, and over-policy lifetime responses fail.
- A response for an earlier request attempt cannot satisfy a new nonce.

### 11.3 Semantic and state-machine tests

- Signed `ABSENT` is accepted only for the exact lookup request and only reports absence at its signed linearization point.
- `ABSENT` with an observed checkpoint different from the expected predecessor does not authorize retry.
- A signed rejection without explicit authority-specific no-advance semantics remains UNKNOWN.
- A Witness commit cannot advance from a stale predecessor or create two different successors from one predecessor.
- Same idempotency key + same binding does not duplicate an authority transition.
- Same idempotency key + changed tenant / transition / digest / operation is a conflict.
- Same nonce + changed request binding or response digest is replay/conflict.
- Recovery after every crash point preserves the same logical idempotency key and uses fresh attempt nonces where a new request is issued.
- Local DB snapshot rollback is detected by external checkpoint reconciliation; tests must not falsely claim a local-only nonce table defeats rollback.
- Network and trust-store operations are proven not to execute inside SQLite transactions.
- Invalid evidence never calls `stageAuthorizedTransition`, `promotePendingTransition`, or `recordDefinitiveRejection`.

### 11.4 Test quality controls

- Cryptographic tests use real Ed25519 key pairs and real signatures, not `verify: () => true` mocks.
- State-machine tests may use typed fakes, but must be complemented by integration tests using the concrete verifier.
- Each security test must assert both the returned outcome and the absence of forbidden side effects.
- Mutation tests should be table-driven and cover each signed field.
- Clock and random-number sources are injected; tests are deterministic and do not sleep.
- No private test key material is reused outside the test process.

## 12. Acceptance criteria

Implementation is not accepted unless all conditions hold:

1. Every authoritative response in the coverage matrix has a strict, typed signed envelope.
2. The verifier checks all bindings and the exact canonical preimage using real Ed25519 verification.
3. No code path accepts an unsigned legacy response as authoritative.
4. The same stable idempotency key cannot advance the authority twice or with a changed binding.
5. Every new request attempt uses a fresh 256-bit nonce and rejects stale response nonces.
6. Authenticated `ABSENT` cannot independently authorize retry without checkpoint and linearizability checks.
7. Definitive rejection is impossible without signed, authority-specific no-advance semantics.
8. Invalid or ambiguous responses preserve PREPARED/PENDING state and map to UNKNOWN for possibly dispatched writes.
9. Recovery and local-promotion failure paths are tested across process restart.
10. Witness monotonicity and independent administration are documented and externally verifiable; code-level mocks do not satisfy this criterion.
11. Trust-bundle authenticity, key rotation, revocation, and rollback protection have a defined trust root and operational owner.
12. Exact-head CI passes all required tests, typecheck, lint, lockfile checks, and security gates.
13. No merge, deployment, Main/default/Production modification, or production database migration occurs as part of this work.

A passing CI run proves only the tested code and fixtures. It does not qualify a real external Signer/Witness or establish Production readiness.

## 13. Open engineering decisions / release blockers

These decisions must be resolved before provider qualification; no implicit defaults are allowed:

1. **Freshness policy:** select `maxResponseLifetimeMs` and `allowedClockSkewMs` from measured network latency and clock discipline objectives. The verifier must require both values.
2. **Trust control plane:** name the separately administered trust-bundle source, pinned root, owners, key rotation process, and rollback-resistant trust-version anchor.
3. **Witness linearizability contract:** specify the linearization semantics of lookup versus commit and the externally observable monotonic checkpoint mechanism.
4. **Nonce and attempt retention:** define local retention/cleanup after terminal transitions. Authority-side idempotency records must outlive the maximum retry/recovery horizon; their retention must be explicit.
5. **Protocol compatibility:** adding mandatory signed envelopes is a breaking wire-contract change unless every consumer is proven internal and unshipped. Do not accept unsigned legacy and signed response forms in the same authoritative path. Decide whether to bump the authority-response protocol identifier and the parent contract version before implementation.
6. **Canonicalization approval:** approve the constrained canonicalization profile for cross-language interoperability with shared vectors, or select and separately version another canonical profile.

Until these decisions and external trust prerequisites are resolved, implementation may be tested with ephemeral test keys, but the system must remain classified as not production-qualified.

## 14. References

- ADR-005: Async Integrity Coordinator v1 — Implementation Contract.
- PR #137: coordinator and local-store interface implementation.
- PR #139: exact integration CI baseline.
- `src/lib/integrity-canonical-v1.ts`: constrained canonical JSON implementation currently present in the reviewed coordinator branch.
- Node.js `node:crypto` Ed25519 signing and verification API; implementation must target the repository's declared Node engine (>=22.14.0).

## 11. Frozen authenticated-response decisions — 2027-01-02

The following choices resolve the open protocol decisions for implementation. They are protocol policy, not evidence that any external keyset or authority is provisioned.

### 11.1 Freshness and clock policy

- Maximum signed-response lifetime: **300 seconds**.
- Permitted future clock skew: **30 seconds**.
- `issuedAt` and `expiresAt` must use canonical UTC RFC 3339 timestamps with millisecond precision.
- `expiresAt` must be strictly later than `issuedAt`; the signed lifetime must not exceed 300 seconds.
- Verification rejects `issuedAt` later than verifier time plus 30 seconds, and rejects a response once verifier time is later than `expiresAt` plus 30 seconds.
- The verifier receives an injectable clock for deterministic tests. Missing or invalid clock policy fails closed; it is never inferred from host defaults.

### 11.2 Trust-store source and key epochs

- The verifier consumes an immutable, read-only trust snapshot injected by trusted deployment configuration at startup. The authority response cannot supply or rotate its own trust key.
- Signer and Witness trust snapshots are separate namespaces and must have separate administrative ownership. Witness trust administration and monotonic state remain outside the Hub host and its SQLite rollback domain.
- Each trusted key is identified by authority, tenant, `keyId`, and a positive monotonically increasing `keyEpoch`. The response must carry and sign the exact epoch.
- Trust entries carry explicit validity and revocation state. Revoked, expired, unknown, duplicate, or epoch-mismatched keys are rejected.
- No production trust source or production public key is currently established by this design. Until independently provisioned and verified, authority outcomes remain UNKNOWN; a configured test key is not operational trust evidence.

### 11.3 Request nonce and retention

- Each logical authority operation receives a cryptographically random 256-bit request nonce. The nonce is generated once and persisted with its full authority/operation/tenant/transition/envelope binding before dispatch.
- Retries and recovery of the same logical operation reuse the exact persisted nonce. A different operation phase receives a new nonce, including read-only checkpoint and lookup operations.
- The signed response envelope includes the nonce. Verification compares it to the persisted outstanding request before accepting the payload.
- Nonce consumption and the accepted response digest are committed atomically with the corresponding local state transition. An exact duplicate response for the same operation may be treated idempotently; any changed binding or payload under the same nonce is replay and remains UNKNOWN.
- PREPARED, PENDING, UNKNOWN, and otherwise unresolved operation bindings are never garbage-collected. Terminal nonce bindings and response digests are retained indefinitely in v2 until a separately reviewed bounded-retention protocol proves that deletion cannot reopen replay or recovery. No TTL pruning is part of this implementation.

### 11.4 Wire compatibility

- Authenticated response envelopes are introduced as **`master-brain-integrity-v2`**, a breaking wire-contract revision.
- V2 authoritative responses never accept unsigned v1 payloads as a compatibility fallback. A missing envelope, v1 response, or mixed signed/unsigned response set maps to UNKNOWN.
- V1 types remain available only for explicitly isolated legacy tests and migration tooling; they cannot authorize coordinator state advancement.
- The coordinator must not enable v2 authority dispatch until request nonce persistence, verifier enforcement, and all covered response adapters are wired and tested together.

### 11.5 Implementation gate

The implementation is complete only when the coordinator persists and reuses request nonces across restart, all Signer and Witness response variants are enveloped and verified, replay/freshness/key-epoch negative tests pass, and invalid evidence leaves PREPARED/PENDING unchanged as UNKNOWN. Provider provisioning, live Witness independence, and Staging qualification remain separate gates.
