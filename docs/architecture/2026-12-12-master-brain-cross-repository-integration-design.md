# Master Brain Cross-Repository Integration Architecture

**Document ID:** MB-ARCH-INT-001  
**Status:** Draft for owner review — top-level architecture approved; detailed contracts and implementation plan require review  
**Date:** 2026-12-12  
**Design baseline:** MCP Hub Integration 31006e746545071f11fd010bbf1ba52e3d1d9127  
**Change scope:** Documentation only in this branch. No runtime, schema, secret, Cloudflare, staging, production, merge, or deployment changes are authorized by this document.

---

## 1. Purpose

Define a verifiable architecture and controlled delivery method for integrating the Master Brain system across its independently versioned repositories and runtime services.

The objective is not to make repositories look consistent or to obtain a green CI result in isolation. The objective is to establish explicit, testable, security-preserving contracts between the system's authorities, orchestration components, persistence domains, user-facing surfaces, and independent verification plane.

A component is not considered integrated merely because its source code exists; a class is exported or a runtime binding is declared; a draft pull request is mergeable; a unit test passes with mocks; a workflow is green for a different commit; a static document has a component name; or a deployment is listed without proving its configuration and request path.

Every integration claim must identify the exact source revision, contract version, runtime/configuration identity where applicable, test or observation, evidence owner, and remaining limitations.

## 2. Approved architecture principles

The project owner approved the following top-level architecture in this conversation:

1. A layered system separating governance, orchestration, execution, persistence, presentation, independent verification, and operations.
2. Explicit dependency and trust-boundary mapping between repositories and services.
3. Atomic implementation units with test-first development, hostile review, traceable evidence, and rollback planning.
4. Seven acceptance gates; success at one gate cannot compensate for failure or UNKNOWN at another.
5. UNKNOWN is a first-class result. Missing evidence is not PASS and is not automatically FAIL.
6. No merge to main, no change to the original Integration branch, and no deployment without separate explicit approval.

The following previously recorded decisions require reconciliation against an authoritative decision register before they are treated as binding interface requirements:
- Platform Task Admission option B is recorded in current Chat-gpt integration documentation.
- Trusted Reconciliation Authority A+B+C is recorded in the current terminal-ACK draft.
- The connected Master_Brain/docs/DECISIONS.md currently contains only DEC-001 and DEC-002 and does not record these newer decisions.

This document does not silently promote draft-PR statements into canonical governance decisions.

## 3. Scope and exclusions

### 3.1 Included system domains

- Governance, policy, identity, and trust authority.
- Scheduler, Task Admission, task orchestration, and execution coordination.
- TenantRegistry, TenantDirectory, OrchestratorLedger, and their Durable Object boundaries.
- Brain API Backend and MCP Hub.
- Artifact lifecycle and readback.
- Dashboard/read-model surface.
- Trusted Security Engine and independent evidence verification.
- CI, staging, recovery, rollback, and production-readiness evidence.

### 3.2 Explicit exclusions

- OpenClaw is not a component, dependency, acceptance criterion, or blocker in this architecture. It may be reconsidered only through a new explicit scope decision.
- No speculative replacement implementation for Ledger, Dashboard, Backend, or Security Engine.
- No cross-repository code changes as part of this design document.
- No Cloudflare binding mutation, secret read/write, key rotation, schema migration, deployment, or live-data operation.
- No automatic merge, rebase, branch deletion, or promotion of draft PRs.

## 4. Evidence baseline and repository boundaries

The following revisions were re-read while preparing this design. They are design inputs, not a declaration that all components are production-ready.

| Domain | Repository / revision | Verified source observation | Current evidence limit |
|---|---|---|---|
| MCP Hub | Master-Brain-MCP-Hub, Integration 31006e746545071f11fd010bbf1ba52e3d1d9127 | BrainClient, local SQLite dedup state machine, API/data contracts, Backend integration workflow, architecture/audit documents | Hub-to-Backend evidence is CI/source scoped; deployed conformance is not established |
| MCP Hub main | Master-Brain-MCP-Hub, main 07c0a5c392a50fbd1b4adde93be033f406e76243 | Separate baseline | Must remain untouched |
| Brain API Backend | Master_Brain, main 489d086d38f46165084c7b6c5bf918be83f9fa0a | infra/ contains a PostgreSQL-backed Brain API runtime and canonical /api/brain/* routes | Root Project Brief says the repository is non-deployable governance-only; ownership and deployment authority conflict remains unresolved |
| Cloud orchestration / Ledger | Chat-gpt, main c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b | Durable Object Ledger, TenantDirectory, TenantRegistry, Scheduler, admission signers, outbox and reconciliation source exist | Main-source presence does not establish a wired Worker path or live Durable Object bindings |
| Trusted Security Engine | master-brain-security-engine, main 1a4efaf72683c1b3309030e663d79cf22d50a1e8 | Repository contains a bootstrap README describing the intended isolated trust plane | Scanner, immutable intake, workflow dispatch, signing, and independent verifier are not implemented at this revision |
| Dashboard | Backend ops/DASHBOARD.md | Static Markdown status board | No live Dashboard application/API/E2E surface was identified in the inspected repository inventory |
| Ledger integration drafts | Chat-gpt PR chain #640–#670 | Multiple open draft branches advance Registry/Directory/Scheduler/Ledger admission and ACK contracts | Drafts are not merged or production evidence; branches are not one linear chain |

### 4.1 Active Chat-gpt integration work that must be preserved

The following current draft work is material to the architecture and must be reconciled before new implementation is proposed:

- PR #657 (a53375d66750c01f1cf4ed415ce3f2452715c274) proposes requiring a persisted Ed25519 Registry reservation before issuing a Directory policy receipt. It adds a read-only reservation lookup, recomputation of canonical linkage, and verification of persisted proof.
- PR #667 (9eea256b6e34d862e666b1cb407f61a1047c82e6) adds TenantRegistry schema v6 Task-scope seals, distinguishing UNBOUND_SEALED and REGISTRY_BOUND, and rejects late Registry-root attachment. Its PR body explicitly records that the expected failing test output was not captured before implementation; this is not a fully evidenced red-green cycle.
- PR #669 (8ebcac1fc88e7f1de4ab73305b9da2da5895554f) is documentation-only and proposes a terminal ACK contract. It records that ACK is not implemented and identifies a real-vs-mocked test seam mismatch. Its secret-history scan was still in progress in the PR body inspected for this design.
- PR #670 (4c33b8d110eb746a64a934b3e5493413a6c1d75b) adds contract tests for independently issued Registry ACK evidence. The verifier module is intentionally absent; its PR body says TDD RED is pending and must be observed before implementation.
- PRs #640–#666 include multiple dependent and parallel branches. Their base relationships differ. PR mergeability alone is not proof that the full chain is semantically compatible.

The architecture must not create a second Registry-to-Ledger bridge, bypass the Scheduler's selected task-intake path, or implement a second Task Admission authority. First reconcile the active PR graph, exact head/base SHAs, duplicated approaches, test evidence, and the canonical selected design.

### 4.2 Source-versus-deployment boundary

The 2026-12-10 read-only integration audit found that Wrangler source declared ORCHESTRATOR_LEDGER, TENANT_DIRECTORY, and KNOWLEDGE_STORE bindings, while the inspected production and staging Worker settings did not expose those bindings. This is a dated observation, not a claim about the settings at the time of any future deployment. Re-read live settings before any deployment decision. Never infer a live binding from wrangler.toml.

The same audit found Ledger source in Chat-gpt; it corrected an earlier over-broad conclusion that no Ledger implementation existed. The correct status is: Ledger source exists; complete application wiring, MCP Hub integration, and deployed binding proof remain separate questions.

### 4.3 Governance ownership boundary

The current Backend root Project Brief identifies a named owner and describes Master_Brain as a governance-only, non-deployable repository. The same repository contains infra/ and a documented runtime. This conflict must be resolved by the declared governance owner in that repository. The Hub team must not silently rewrite Backend governance records or deployment ownership.

## 5. Target logical architecture

The system is divided into five logical planes. These are responsibility boundaries, not a requirement to collapse the system into one repository or one deployment.

### L0 — Governance and Trust Authority

Responsibilities:
- authoritative project and tenant identity;
- membership and policy authority;
- policy/version/epoch lifecycle;
- capability and admission policy;
- key identity, issuer authorization, and trust-root governance;
- canonical decision register and contract ownership.

Invariants:
- deny by default;
- authorization evidence is bound to the exact subject, tenant, project, action, and Task;
- key identifiers resolve to an explicitly trusted issuer and permitted purpose;
- missing, stale, revoked, or unverifiable authority fails closed;
- governance changes require an authorized owner and auditable approval.

### L1 — Orchestration and Admission

Responsibilities:
- Task intake and queue ownership;
- Scheduler coordination;
- immutable Task-scope sealing;
- Registry claim coordination;
- admission proof collection;
- Task Admission request construction;
- retry and reconciliation coordination.

Invariants:
- exactly one canonical Task-intake path;
- no second component may silently become a competing admission authority;
- the complete Task scope is fixed before Registry-bound or unbound admission;
- a late Registry root cannot attach to a sealed unbound Task;
- orchestration retries must preserve the same logical operation identity.

### L2 — Execution, Persistence, and Product Domains

These are independent transaction domains:

1. TenantRegistry: Registry operation roots, outbox claims, claim events, scope seals, and Registry provenance.
2. TenantDirectory: membership/policy decisions, authorization freshness, durable admission reservation, and Directory receipts.
3. OrchestratorLedger: authoritative Task admission, Task lifecycle, claim/lease fencing, terminal receipts, reconciliation authority, and transactional outbox.
4. Brain API Backend: canonical BrainEntry persistence and server-side idempotency receipts in PostgreSQL.
5. MCP Hub: MCP-facing Brain tools, explicit Auto-Memory, local deduplication and safe Backend client behavior.
6. Artifact domain: immutable or content-addressed Task outputs, provenance, retention, and readback. Its authoritative store and API must be identified before implementation.
7. Dashboard domain: read model and user-facing operational view. It must consume authoritative APIs/read models rather than become a second source of truth.

Invariants:
- each store owns its own transaction boundary;
- no cross-Durable-Object or cross-database atomicity is assumed;
- idempotency keys are scoped to a documented operation and canonical request digest;
- stale leases cannot authorize state transitions;
- audit/event records are append-only through the supported application interface, with privileged-store tampering treated as a separate threat;
- no global exactly-once claim across independent stores.

### L3 — Independent Verification and Security

Responsibilities:
- immutable target-object intake;
- isolated scanning of untrusted source as data, never execution;
- policy and scanner digest pinning;
- signed, bounded evidence;
- independent signature and scope verification;
- hostile review and contradiction/refutation checks;
- trusted gate outcome publication through an independently controlled mechanism.

Invariants:
- target PR code is never executed or imported by the trusted engine;
- evidence binds repository, PR, base SHA, head SHA, policy digest, scanner digest, and run identity;
- incomplete or unverifiable evidence is UNKNOWN, never PASS;
- the component under review cannot authoritatively attest to its own security status;
- secrets and private signing keys are not copied into target repositories or logs.

### L4 — Operations and Acceptance

Responsibilities:
- staging and production identity;
- migrations and compatibility windows;
- backup/restore and disaster recovery;
- monitoring, alerting, rate limits, and capacity;
- rollback and safe-stop procedures;
- deployment approvals and operational evidence.

Invariants:
- source CI does not equal deployment verification;
- no production mutation without a separate approved change;
- rollback must be executable and tested, not merely documented;
- mixed-version behavior must be explicitly tested or deployment must drain incompatible writers.

## 6. Canonical integration contracts

The following are required logical contracts. Their final wire schemas, version numbers, and owners must be established in the relevant source repositories before implementation. Names below describe contract concepts and are not assertions that an API already exists.

### 6.1 Task Admission Grant

A grant must cryptographically bind, at minimum:
- issuer, audience, key ID, grant version, issuance and expiry;
- principal and authenticated subject;
- tenant ID, project ID, Task ID, and admission ID;
- action and policy decision identity;
- membership identity/version and policy scope epoch/rule version;
- canonical Task digest and request digest;
- Registry linkage digest when the Task is Registry-bound;
- unique JTI and permitted one-time consumption semantics.

Validation must reject:
- missing or extra claims outside the versioned allowlist;
- invalid issuer/audience/operation;
- unknown, revoked, or purpose-incompatible key ID;
- expired or future-dated proof outside bounded clock skew;
- digest, Task, tenant, project, admission, or Registry linkage mismatch;
- JTI replay except for an explicitly specified idempotent replay of the exact same consumed authorization and payload.

The Ledger remains the final Task Admission authority if the recorded Platform Task Admission option B is confirmed by the canonical decision owner.

### 6.2 Registry Claim and reservation linkage

A Registry-bound admission must preserve the original claim provenance, including the exact tenant/project/Task/operation/outbox scope, attempt, request digest, claim generation, claim request identity, claim assertion JTI/digest, acceptance receipt digest, reservation identity, reservation digest, and reservation key ID.

Rules:
- caller-supplied Registry IDs or linkage fields are not authoritative;
- linkage is reconstructed from immutable persisted records and recomputed canonically;
- Ed25519 proof verification is performed against the persisted reservation and trusted public-key/key-status data;
- lease expiry does not erase historical proof validity and does not authorize a new reservation;
- replay must return the exact existing durable reservation only after verifying the original proof and scope;
- missing, malformed, mismatched, or unverifiable evidence fails closed.

### 6.3 Task-scope seal

The Task-scope seal is a one-way scope commitment keyed by tenant/project/Task:
- UNBOUND_SEALED: the Task was sealed as unbound, with no Registry operation root;
- REGISTRY_BOUND: the Task was sealed to one exact operation ID and request digest.

A seal must not be silently downgraded, replaced, or removed by retry, lease expiry, ACK, or reconciliation. Registry-root insertion and seal creation must be serialized in the same TenantRegistry transaction domain. The exact migration and corruption behavior must remain covered by real Durable Object tests.

### 6.4 Directory policy receipt

A Directory receipt must bind the current authorization decision to:
- principal, tenant, project, Task, action, and admission;
- membership identity/version;
- policy scope epoch and rule version;
- resource and Task digests;
- Scheduler proof/request digest;
- verified durable Registry linkage digest for Registry-bound Tasks;
- issuer, audience, key ID, JTI, issue time, and expiry.

A plain JavaScript decision object is not authenticated evidence at the Ledger boundary. The Ledger must verify the signed proof and all scope bindings independently.

### 6.5 Ledger Task Admission receipt

The Ledger must atomically:
1. validate the exact admission grant and supporting proofs;
2. validate Task and Registry linkage digests;
3. consume the one-time authorization JTI under the selected replay rules;
4. persist the Task and immutable admission receipt;
5. persist the provenance digests and audit event.

The transaction guarantees are local to the Ledger Durable Object. They do not make TenantDirectory and TenantRegistry transactions globally atomic.

### 6.6 Terminal Registry ACK

The terminal ACK contract is a separate protocol from Task Admission and from the mutable Outbox lease.

The current PR #669 design proposes:
- TenantRegistry coordinates retry and UNKNOWN handling;
- Ledger is the sole authority for terminal Task state and ACK authorization;
- TenantDirectory persists the one-time ACK locally;
- ACK is restricted to a verified COMPLETED terminal receipt for this Registry finalization flow;
- FAILED and CANCELLED remain operator-hold/adjudication outcomes;
- the existing receipt v2 payload/digest remains stable; a separately versioned ACK-authorizing v3 contract carries the exact Registry linkage digest;
- the ACK evidence is bound to a unique Ledger authorization JTI and canonical authorization digest;
- duplicate exact replay is idempotent; conflicting reuse is rejected; expiry does not revive authority.

These are draft design statements, not yet an implemented or accepted runtime contract. PR #669 also records a mismatch between real Directory test behavior and mocked TenantRegistry success fixtures. The real Directory Durable Object must demonstrate the complete ACK path before the contract can be accepted.

PR #670 is a test-first contract stage. Its verifier is intentionally absent and RED is still recorded as pending in the PR body. Do not implement the verifier until the focused test has demonstrated the expected failure for the missing contract module, with setup/syntax failures excluded.

### 6.7 Brain API and MCP Hub contract

Current source contracts:
- Hub API contract version 1.1.1;
- Hub data contract version 1.2.0;
- Backend source pin 489d086d38f46165084c7b6c5bf918be83f9fa0a;
- canonical write route POST /api/brain/entries;
- optional Idempotency-Key extension, 1–255 printable ASCII characters;
- same key and same request replays the original response;
- same key and different request returns HTTP 409;
- without the header, the Backend accepts a write but does not create an idempotency receipt;
- Hub confirmation requires HTTP 200/201 plus a fully valid BrainEntry response.

Hub local dedup state:
- PENDING: pre-dispatch reservation with bounded lease;
- UNKNOWN: request may have been dispatched; non-expiring quarantine and no automatic retry;
- COMMITTED: confirmed valid Backend response.

A proven pre-dispatch connection-establishment failure may release the matching reservation. Timeouts, resets, HTTP failures, and malformed or unreadable success responses remain ambiguous unless a stronger, verified protocol resolves them.

The Hub/Backend integration workflow provisions disposable PostgreSQL and checks out an immutable Backend source revision. This supports source-level integration under that CI environment. It does not prove a deployed Backend, production database, backup/restore, or disaster recovery. No end-to-end exactly-once guarantee is made across Hub SQLite and Backend PostgreSQL.

### 6.8 Artifact contract

Before the Dashboard or any agent can claim a Task result, the system must define:
- immutable artifact ID and content digest;
- owning Task ID and admission receipt reference;
- producer identity and exact source revision;
- artifact type, schema version, size bounds, and media type;
- creation time and retention policy;
- storage authority and access policy;
- readback and integrity-verification operation;
- lifecycle for partial, superseded, quarantined, and deleted artifacts.

The authoritative Artifact store is currently not established by this design baseline. Optional artifact references or a digest field are not proof of durable Task-linked Artifact persistence.

### 6.9 Dashboard read-model contract

The Dashboard must be a projection of authoritative records, not an authority for Task, Ledger, policy, or security state.

It must:
- identify the exact Task and tenant/project scope;
- display state, version, timestamps, and source evidence references;
- distinguish current, stale, disputed, and UNKNOWN data;
- link to immutable Artifact IDs and verify their digest on readback;
- show the evidence provenance for gate status;
- never convert missing data to success or infer production readiness from CI alone.

The live Dashboard repository, API, owner, deployment, and UI test suite remain to be identified. The static Markdown operations board is not a substitute.

### 6.10 Trusted Security Evidence contract

A trusted evidence envelope must bind:
- schema and policy version/digest;
- target repository, PR, base SHA, and head SHA;
- scanner identity/version/digest and execution image identity;
- run identity and timestamps;
- bounded findings and explicit outcome;
- issuer/key ID and cryptographic signature;
- evidence digest and any parent evidence references.

The verifier must independently check signature, issuer authorization, key status, target scope, digest binding, freshness, and required evidence completeness.

The current Security Engine repository is bootstrap-only. Its intended architecture is not implementation evidence. Do not grant the engine target-repository checks:write or execute target PR code in the trusted plane unless a separately approved architecture explicitly requires and isolates such a capability.

## 7. State and consistency model

### 7.1 Local transaction domains

The following transactions are independent:
- TenantRegistry Durable Object transaction;
- TenantDirectory Durable Object transaction;
- OrchestratorLedger Durable Object transaction;
- Brain Backend PostgreSQL transaction;
- MCP Hub SQLite transaction;
- any future Artifact store transaction;
- any Dashboard projection/read-model transaction.

No distributed transaction is assumed between them.

### 7.2 Cross-Durable-Object authorization freshness

The system must explicitly select one of these models before admission is considered production-safe:

1. **Bounded-staleness grant:** a short-lived signed grant is bound to the exact Task and consumed once by the Ledger. Revocation delay is bounded by the grant lifetime and documented clock skew.
2. **Strict revocation:** the admission boundary checks an authoritative current policy/membership epoch through a serialization protocol that prevents acceptance of stale grants. This requires a concrete coordination design and race tests.
3. **Single admission authority:** the final policy check and Task insertion are moved behind one authority boundary, subject to ownership, availability, and scaling review.

A short TTL does not provide immediate revocation. Independent Durable Object transactions do not provide cross-object atomicity. The chosen model must be a canonical decision, not an implementation accident.

### 7.3 Replay and retry

Every operation must define:
- canonical request serialization and digest;
- idempotency-key scope;
- receipt retention;
- replay response semantics;
- conflict behavior for same key/different digest;
- lease generation/fencing behavior;
- behavior after expiry;
- operator reconciliation authority;
- whether a retry can repeat an external side effect.

A retry must never silently create a new logical operation when the original outcome is UNKNOWN.

### 7.4 Clock and expiry

- Use a monotonic persisted high-water clock where the local design requires it.
- Validate issue time, expiry, and bounded skew.
- Historical cryptographic proof validity must be separated from current lifecycle/lease eligibility.
- Lease expiry may permit a new claim only where the relevant state machine explicitly allows it; it must not invalidate immutable historical evidence or release a Task-scope seal.
- Tests must cover clock rollback, future timestamps, expiry boundaries, and replay after expiry.

## 8. Threat model and hostile review requirements

Every atomic work item must assess at least:

1. cross-tenant and cross-project substitution;
2. Task ID, admission ID, operation ID, and outbox ID substitution;
3. digest mismatch and non-canonical serialization;
4. JTI replay, duplicate delivery, and same-key/different-payload conflict;
5. stale membership, stale policy epoch, revoked key, and key-purpose confusion;
6. expired lease, stale worker, generation rollback, and clock rollback;
7. request/response loss at every external side-effect boundary;
8. process crash between reservation, dispatch, persistence, and acknowledgement;
9. partial schema migration, corrupted schema, and restart/reconstruction behavior;
10. mixed-version writers and readers;
11. outbox duplicate delivery, poison events, and delayed terminal evidence;
12. forged or mocked success paths that do not match real Durable Object behavior;
13. privileged local database tampering and deletion of application-level audit controls;
14. untrusted PR content attempting prompt injection, secret exfiltration, workflow abuse, or execution in the trusted scanner;
15. stale Dashboard projections, missing Artifacts, and false-positive gate status.

For each threat, record:
- precondition;
- attacker capability;
- expected invariant;
- test or evidence that would falsify the implementation;
- actual result;
- residual risk and owner.

A hostile review must try to disprove the proposed success claim, not merely confirm the intended path.

## 9. Delivery plan and dependency graph

Work proceeds in dependency order. Parallel work is permitted only after shared contracts and ownership are fixed.

### WP-00 — Baseline and authority reconciliation

Inputs:
- exact repository and branch inventories;
- all active PR heads/bases and ancestry;
- CI runs tied to exact SHAs;
- current contract versions;
- repository owners and deployment authorities;
- Cloudflare source-versus-live binding observations.

Outputs:
- immutable repository inventory;
- PR dependency graph with duplicate/divergent paths;
- contract ownership matrix;
- decision register reconciliation list;
- evidence ledger and risk register.

Acceptance:
- no stale SHA is used as current;
- every active PR is classified as canonical candidate, duplicate, superseded, blocked, or unresolved;
- no mergeability signal is treated as semantic approval;
- unknown repositories/services remain explicitly UNKNOWN.

### WP-01 — Governance and contract authority

Resolve:
- authoritative owner for Backend runtime and its Project Brief;
- authoritative owner and API boundary for Registry, Directory, Ledger, Scheduler, and ACK;
- canonical decision records for Task Admission and reconciliation authority;
- versioning and compatibility policy for each contract;
- who may issue, consume, revoke, and verify each proof.

Acceptance:
- every contract has one owner and one source of truth;
- no conflicting decision record remains unclassified;
- compatibility and deprecation rules are explicit;
- no unauthorized repository governance changes are made.

### WP-02 — Registry-to-Directory-to-Ledger Task Admission

Reconcile the existing PR chain before adding code:
- Registry claim provenance and immutable reservation;
- Directory persisted-reservation verification and Ed25519 proof;
- Scheduler consumption of the exact Registry context;
- Task-scope seal and late-root rejection;
- Ledger verification and atomic consumption of the admission authorization;
- immutable Task Admission receipt.

Acceptance:
- one canonical Task-intake path;
- real Durable Object tests, not only mocks;
- same-task/same-proof replay is deterministic;
- cross-tenant/project/task substitution is rejected;
- missing or invalid proof fails closed;
- claim/lease expiry does not permit a new reservation or change immutable provenance;
- exact-head CI and hostile review evidence are recorded.

### WP-03 — Terminal Registry reconciliation and ACK

Prerequisites:
- WP-02 accepted;
- terminal Ledger receipt contract and source-of-truth confirmed;
- PR #669 contract reconciled with real Directory and TenantRegistry behavior;
- PR #670 RED observed and recorded.

Acceptance:
- independently issued Ed25519 ACK evidence;
- exact linkage and terminal receipt digest binding;
- Ledger-only authorization of terminal ACK;
- Directory one-time local consumption;
- TenantRegistry coordination without self-authorization;
- exact replay idempotency and conflicting replay rejection;
- expiry and recovery semantics tested;
- real Durable Object tests prove LEASED -> ACKNOWLEDGED behavior and append-only evidence;
- FAILED and CANCELLED cannot be misrepresented as successful completion.

### WP-04 — Brain Backend and MCP Hub

Acceptance:
- API and data contracts match the pinned Backend source;
- canonical request digest and idempotency vectors match independently;
- same-key replay and changed-payload conflict pass against disposable PostgreSQL;
- response-loss and process-restart cases pass;
- Hub UNKNOWN quarantine is preserved for ambiguous writes;
- SQLite migration, audit, and mixed-version behavior are tested;
- CI results are tied to the exact candidate SHA;
- deployed conformance remains UNKNOWN until a separately approved staging test.

### WP-05 — Artifact lifecycle and Dashboard

Prerequisites:
- Task Admission and terminal state authority fixed;
- Artifact source-of-truth and retention owner identified.

Acceptance:
- Task-to-Artifact linkage is durable and immutable;
- artifact digest and readback are verified;
- Dashboard displays authoritative state and evidence provenance;
- stale projection is visible and never presented as current success;
- UI E2E test follows one Task through admission, execution, Artifact readback, and terminal state.

### WP-06 — Trusted Security Engine

Acceptance:
- immutable target-object intake;
- target PR code never executed;
- isolated scanner execution with pinned scanner digest;
- policy digest and target SHA binding;
- signed bounded evidence;
- independent verifier with negative tests for tampering, wrong target, wrong issuer, revoked key, expiry, and missing evidence;
- no self-issued authoritative PASS by the target repository;
- exact-head trusted-gate evidence and hostile review.

### WP-07 — End-to-end and operational acceptance

Acceptance:
- one traceable Task crosses governance, Registry/Directory admission, Ledger persistence, execution, Artifact creation, Dashboard readback, and independent security verification;
- all evidence references the same immutable Task and relevant source revisions;
- failure injection proves safe recovery and no duplicate logical Task;
- staging deployment identity/configuration is recorded;
- migration, backup/restore, rollback, and recovery are rehearsed;
- production readiness is a separate decision and is not inferred from staging or CI.

### Dependency graph

    WP-00 Baseline
       |
       v
    WP-01 Authority + Contracts
       |
       +-------------------+-------------------+
       |                   |                   |
       v                   v                   v
    WP-02 Admission    WP-04 Hub/Backend   WP-06 Security Engine
       |
       v
    WP-03 Terminal ACK
       |
       +-----------------------+
                               v
                        WP-05 Artifacts/Dashboard
                               |
                               v
                        WP-07 End-to-End/Operations

WP-05 may begin interface discovery in parallel, but implementation must not invent an Artifact authority or consume unverified Task state. WP-06 may be developed independently after its own approved threat model and trust-root ownership are fixed. WP-07 depends on all required system boundaries being accepted.

## 10. Seven acceptance gates

| Gate | Name | Mandatory evidence | Failure disposition |
|---|---|---|---|
| G0 | Baseline and authority | Exact SHAs, repository inventory, PR graph, owner map, live/source distinction | UNKNOWN; no implementation based on stale assumptions |
| G1 | Contracts and trust boundaries | Versioned contracts, canonical owners, signed-proof scopes, consistency decision | BLOCKED until ambiguity is resolved |
| G2 | Admission and execution | Real Task Admission tests, immutable receipt, replay/fencing, fail-closed negative tests | REJECTED or UNKNOWN; no downstream promotion |
| G3 | Persistence and reconciliation | Local transaction guarantees, recovery, terminal ACK, readback, no false exactly-once claim | UNKNOWN until every store boundary is evidenced |
| G4 | Independent security | Isolated scan, pinned policy/scanner, signed bounded evidence, independent verification | No trusted PASS |
| G5 | End-to-end and presentation | One Task trace, Artifact digest/readback, Dashboard E2E, provenance | UNKNOWN; no system-level integration claim |
| G6 | Operations readiness | Staging identity, migration, backup/restore, rollback, monitoring, recovery rehearsal | No production authorization |

Gate results are one of:
- SUPPORTED
- PROVISIONALLY_SUPPORTED
- DISPUTED
- REJECTED
- UNKNOWN
- NOT_IMPLEMENTED

A gate cannot be promoted by a result from a different SHA, a mocked-only test, a documentation-only change, or a downstream component's self-attestation.

## 11. Atomic change protocol

Every implementation unit must use this sequence:

1. **Baseline:** record exact base SHA, target branch, file set, contract version, and dependencies.
2. **Requirement:** state one behavior and one falsifiable acceptance criterion.
3. **Threat analysis:** identify trust boundaries, failure modes, and abuse cases before editing.
4. **Test-first:** add the smallest focused test and run it. Capture the expected RED output. A setup or syntax failure is not a valid RED.
5. **Minimal implementation:** change only the files needed for the behavior.
6. **GREEN:** rerun the focused test, then relevant regression and integration tests.
7. **Hostile review:** attempt to falsify the invariant and inspect negative paths.
8. **Cross-boundary verification:** run the exact contract test against the actual dependent implementation or explicitly mark the boundary UNKNOWN.
9. **Evidence record:** capture commit SHA, workflow run/job IDs, commands, exit codes, test counts, review findings, and residual risks.
10. **Rollback:** document the safe revert or forward-recovery path, including schema compatibility.
11. **Promotion decision:** keep the unit isolated until its acceptance criteria are met and the owner approves the next boundary.

If RED was not observed, record TDD_RED_NOT_OBSERVED; do not retrospectively claim a complete red-green cycle.

## 12. Evidence ledger schema

Every evidence record should contain at least:

| Field | Meaning |
|---|---|
| evidence_id | Stable unique identifier |
| work_package | WP and atomic task ID |
| repository | Fully qualified repository |
| base_sha / head_sha | Exact immutable source range |
| contract_id / contract_version | Contract under test |
| environment_id | Local, disposable CI, staging, or production identity |
| test_id | Exact test/command/workflow/job |
| result | Supported, disputed, rejected, unknown, not implemented |
| observed_at | Timestamp with timezone |
| reviewer | Independent reviewer or explicit self-review classification |
| artifact_digest | Digest of the bounded evidence artifact |
| limitations | What the evidence does not establish |
| supersedes | Prior evidence record, if any |

Evidence must be append-only at the application boundary and independently exportable. If the storage administrator can rewrite the evidence store, cryptographic anchoring or external immutable retention is required before claiming tamper-proof auditability.

## 13. Risk register

| ID | Risk | Severity | Required control |
|---|---|---|---|
| R-01 | Multiple divergent draft PR chains implement overlapping admission concepts | HIGH | Build exact PR ancestry/diff graph; select one canonical chain before code changes |
| R-02 | Directory authorization and Ledger Task Admission are separate transaction domains | CRITICAL | Select bounded-staleness, strict-revocation, or single-authority model; test race windows |
| R-03 | Reservation proof, mutable Outbox state, and historical claim evidence can be confused | HIGH | Reconstruct from immutable provenance; separate historical proof from current lifecycle eligibility |
| R-04 | Terminal ACK design has a real-vs-mocked test seam mismatch | HIGH | Real Directory/TenantRegistry DO E2E before implementation acceptance |
| R-05 | PR #670 RED has not yet been observed | HIGH | Capture valid focused RED before implementing verifier |
| R-06 | Source Wrangler bindings differ from dated live deployment settings | CRITICAL | Re-read exact environment settings before any deployment; no source-to-live inference |
| R-07 | Backend Project Brief conflicts with runtime source | HIGH | Obtain declared owner approval and reconcile governance in Backend repository |
| R-08 | Backend deployed conformance is not established | HIGH | Identify immutable staging revision/configuration and run contract/readback tests |
| R-09 | Artifact authority and live Dashboard are not identified | HIGH | Identify owner, storage, contract, retention, and UI repository before implementation |
| R-10 | Trusted Security Engine is bootstrap-only | CRITICAL | Implement isolated intake, scanner, signing, verifier, and independent negative tests |
| R-11 | Cross-store exactly-once semantics are overstated | HIGH | State guarantees per transaction domain; use idempotency and reconciliation without global atomicity claims |
| R-12 | Decision records are fragmented across draft documents | HIGH | Reconcile canonical decisions with the authoritative owner and register |
| R-13 | Mixed-version writers can violate persistence assumptions | HIGH | Explicit compatibility matrix and drain/upgrade/rollback tests |
| R-14 | Application-level append-only audit can be altered by privileged store access | HIGH | External anchoring or immutable retention; state the threat boundary |

## 14. Stop conditions

Stop the affected work package and classify it as UNKNOWN or BLOCKED if:
- exact base/head SHAs cannot be established;
- two branches contain incompatible schema or contract assumptions;
- the owner of a trust root, signing key, or authorization decision is unknown;
- an expected RED cannot be reproduced for the intended reason;
- a real implementation path is replaced by mocks without explicit justification;
- source configuration is used as proof of live configuration;
- a migration has no tested rollback or forward-recovery path;
- a test passes only because a security or authorization check is bypassed;
- an evidence artifact omits target SHA, contract version, or environment identity;
- a proposed change crosses repository ownership or production boundaries without authorization.

## 15. Change-control boundary for this design

This document is being authored in a new branch of Master-Brain-MCP-Hub, based on the exact Integration SHA recorded above. The only intended change in this branch is this architecture document.

It does not authorize:
- changing Hub runtime code or contracts;
- modifying Master_Brain, Chat-gpt, or the Security Engine;
- changing Cloudflare resources, bindings, variables, or secrets;
- merging any existing draft PR;
- rebasing or force-updating existing branches;
- running migrations or mutating user data;
- staging smoke tests or production deployment.

After owner review of this design, a separate detailed implementation plan must be prepared with file-level responsibilities, interfaces, test commands, expected outputs, and atomic deliverables. Implementation begins only after that plan is reviewed and the relevant work-package authorization is explicit.

## 16. Review checklist

- [ ] Repository ownership and decision authority are correct.
- [ ] The active Chat-gpt PR graph is represented without flattening divergent branches.
- [ ] Registry, Directory, Ledger, Scheduler, Backend, Hub, Artifact, Dashboard, and Security responsibilities do not overlap ambiguously.
- [ ] Cross-Durable-Object freshness and revocation semantics are explicitly selected.
- [ ] Task Admission and terminal ACK contracts are separately versioned and tested.
- [ ] No global exactly-once or cross-store atomicity claim is made.
- [ ] Source and live deployment evidence are kept separate.
- [ ] All seven acceptance gates have falsifiable evidence requirements.
- [ ] No excluded component or unauthorized deployment scope is introduced.
