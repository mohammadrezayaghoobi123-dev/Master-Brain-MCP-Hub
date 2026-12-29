# ADR-003: SQLite Integrity Provider Qualification

- Status: Proposed
- Date: 2026-12-29
- Scope: Auto-Memory persistent deduplication store
- Related: ADR-001 SQLite Integrity and Tenant Trust Boundary; ADR-002 SQLite Integrity Witness Protocol Contract
- Decision type: Provider screening only; no provider selected

## Executive decision

No currently evidenced provider configuration qualifies as the independent signer plus monotonic witness required by ADR-002 while also satisfying the currently known zero-cost / no-card preference.

This is a screening result, not a claim that the vendors cannot support the design. Cloudflare has the best evidenced free-tier fit for a witness prototype, but the connected deployment is in the same Cloudflare account/control plane as the application and therefore fails the independence gate. AWS KMS and Google Cloud KMS offer plausible managed signing primitives, but their published pricing/billing terms prevent treating the required asymmetric signing path as free. The corresponding durable compare-and-swap witness and account-isolation configurations have not yet been qualified.

**Disposition: PROVIDER SELECTION BLOCKED. RUNTIME IMPLEMENTATION BLOCKED.** Do not bind SQLite integrity to any existing Worker, Durable Object, secret binding, local environment variable, or unverified account.

## Qualification criteria

A candidate must pass every mandatory criterion; a weighted score cannot compensate for a failed security gate.

| Gate | Mandatory evidence |
|---|---|
| Administrative independence | Separate account/principal and credentials; application operators and the SQLite host cannot reset or rewrite witness history. |
| Signer isolation | Non-exportable key or isolated signer; application cannot invoke unrestricted signing or authorize arbitrary state transitions. |
| Witness monotonicity | Durable linearizable compare-and-swap on the exact predecessor checkpoint; sequence cannot regress after failover, restore, or operator recovery. |
| Authenticated protocol | Authenticated responses, tenant/domain binding, replay protection, idempotency, and immutable/auditable outcomes. |
| Recovery | Documented handling for uncertain outcomes, service outage, key rotation/revocation, backup restore, and account recovery without resetting history. |
| Operational constraints | Verified region/data residency, availability, latency, pricing, payment/billing onboarding, and usage ceilings. |
| Adversarial proof | Hostile integration tests against the actual configured account and permissions, not a local mock alone. |

## Candidate screening

### Cloudflare Workers + Durable Objects

**Observed fit**
- Durable Objects are available on Workers Free; the Free plan supports SQLite-backed Durable Objects.
- Published Free-plan limits include 100,000 requests/day, 13,000 GB-s/day, 5 million SQLite rows read/day, 100,000 rows written/day, and 5 GB stored data. Exceeding a daily Free limit can cause further Durable Object operations or object starts to fail until reset.
- Workers Paid has a minimum account charge of USD 5/month.
- The connected project inventory found existing Durable Object namespaces and Workers in one Cloudflare account. No separate Cloudflare account or independent signer was evidenced.

**Assessment**
- Cost-compatible for a constrained prototype: **POTENTIAL** (subject to current account eligibility and quota behavior).
- Durable checkpoint storage primitive: **POTENTIAL; CAS semantics and failover/restore guarantees not yet verified for the proposed protocol**.
- Independent administrative/rollback boundary: **FAIL on current connected inventory**.
- Isolated policy signer: **NOT FOUND / NOT PROVEN**.
- Overall: **NOT QUALIFIED**.

A second Cloudflare account may improve administrative separation, but it does not automatically prove independence from provider-level recovery, organization control, or shared credentials. Do not treat a second account as accepted without an explicit threat review and hostile tests.

### AWS KMS + a separately administered conditional-write witness

**Observed fit**
- AWS KMS customer-managed keys are published at USD 1 per key per month.
- AWS KMS publishes a 20,000-request monthly free tier, but requests using asymmetric KMS keys for operations including Sign, Verify, and GetPublicKey are explicitly excluded from that free tier.
- AWS documentation states that billing is required for usage and describes end-of-month charges; exact account onboarding/payment-method requirements for this project were not verified.
- A separate AWS account could potentially provide administrative separation, but no AWS account, KMS key, IAM boundary, or durable witness table has been provisioned or inspected for this project.

**Assessment**
- Isolated asymmetric signer: **TECHNICALLY PLAUSIBLE; NOT CONFIGURED OR TESTED**.
- Zero-cost signing: **FAIL under published KMS pricing** (key storage and asymmetric signing requests are billable).
- Independent monotonic witness: **NOT QUALIFIED**; conditional-write, failover, restore, and operator-reset behavior must be proven for the selected datastore and account controls.
- No-card onboarding: **UNKNOWN**.
- Overall: **NOT QUALIFIED; possible paid candidate only after explicit cost approval**.

### Google Cloud KMS + Firestore

**Observed fit**
- Google Cloud KMS requires billing to be enabled before use.
- Published Cloud KMS pricing charges for active key versions and cryptographic operations. The documented Autokey free allowance is limited to eligible Autokey-created key versions and operations; it must not be generalized to an arbitrary signing configuration.
- Firestore Standard has a free quota of one database per project, including 1 GiB stored data, 50,000 reads/day, 20,000 writes/day, 20,000 deletes/day, and 10 GiB/month outbound transfer. Certain features such as backups, restore, PITR, and TTL require billing.
- No Google Cloud project, KMS key, IAM separation, or Firestore witness configuration was verified for this project.

**Assessment**
- Isolated signer: **TECHNICALLY PLAUSIBLE; NOT CONFIGURED OR TESTED**.
- Billing-free onboarding: **FAIL** because Cloud KMS requires billing to be enabled.
- Witness store free quota: **POTENTIAL**, but transaction/CAS protocol, administrative reset resistance, and recovery guarantees remain to be verified.
- Overall: **NOT QUALIFIED; not compatible with a strict no-billing-enablement constraint**.

## Comparative disposition

| Candidate | Free/no-billing fit | Independent signer evidenced | Monotonic witness evidenced | Result |
|---|---|---|---|---|
| Current Cloudflare account | Potentially free within limits | No | No; same account/control plane | Reject current configuration |
| AWS KMS + separate witness account | No for required asymmetric KMS path | No project configuration inspected | No | Paid candidate only |
| Google Cloud KMS + Firestore | KMS requires billing | No project configuration inspected | No | Billing-enabled candidate only |

No numeric security score is assigned. Any candidate that fails administrative independence, signer authorization, or durable monotonicity is rejected regardless of cost or convenience.

## Decision and next gates

1. Preserve the current provider selection as **DEFERRED / BLOCKED**.
2. Do not create cloud resources, enable billing, attach a payment method, create secrets, or change account/Worker settings as part of this screening.
3. Before any paid-provider experiment, obtain explicit user approval for a concrete monthly ceiling, one-time costs, region, account ownership, and payment onboarding.
4. If strict zero-cost/no-card remains mandatory, investigate only configurations that can prove independent administration without relying on the existing Cloudflare account. If none pass, retain **BLOCKED**; do not weaken the threat model to fit a free tier.
5. For any surviving candidate, obtain primary documentation for: signer authorization policy; exact CAS/transaction semantics; consistency and failover; backup/restore and administrator-reset behavior; audit retention; key rotation/revocation; regional data handling; service limits; and account recovery.
6. Build a disposable hostile integration test plan before provisioning. Test stale predecessor, concurrent writers, replay, ambiguous timeout, restore of old witness state, privileged account operator, credential compromise, and recovery.
7. Only after those gates pass may a separate implementation proposal define provider-specific adapters. Runtime changes remain a separate isolated Draft PR with TDD and exact-SHA verification.

## Source register

Vendor terms and published quotas reviewed on 2026-12-29:

- AWS KMS pricing: https://aws.amazon.com/kms/pricing/
- AWS KMS billing FAQ: https://aws.amazon.com/kms/faqs/
- Google Cloud KMS pricing: https://cloud.google.com/kms/pricing
- Firestore pricing and free quota: https://cloud.google.com/firestore/pricing
- Cloudflare Workers pricing: https://developers.cloudflare.com/workers/platform/pricing/
- Cloudflare Durable Objects pricing: https://developers.cloudflare.com/durable-objects/platform/pricing/

Prices and quotas can change. Re-check the vendor's current terms immediately before any account creation or provisioning.

## Consequences

- Provider selection remains **BLOCKED**; no vendor is endorsed.
- Existing Cloudflare resources remain unapproved as an integrity trust root.
- No secret, key, account, datastore, Worker, Durable Object, CI workflow, runtime code, database schema, Main, or Production resource is created or modified by this ADR.
- This document does not authorize billing, payment-method entry, merge, or deployment.
