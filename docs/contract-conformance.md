# Cross-Repository Brain Contract Conformance

## Purpose

The Hub, The-Brain, and Master_Brain expose related Brain HTTP behavior but do not share the same persistence model. This suite verifies the common HTTP invariants without pretending that the storage schemas or tenancy guarantees are identical.

The canonical machine-readable fixture is tests/fixtures/brain-contract-conformance.v1.json.

## Pinned implementations

The CI workflow checks out immutable revisions:

- Hub parent: PR #125 exact HEAD `8818bb3e3be183d2c3ea91da609c684ffe793acb`; this branch is stacked on PR #130 and preserves that exact Hub candidate.
- The-Brain: c849dfd68b5c3d2c7a6399d330a79e6324bfcbea (PR #16 candidate).
- Master_Brain: 7a513895f1127012ff80b530ac5180e64a086690 (PR #87 candidate; Stage 1 tenant database isolation).

Changing a pin requires a separate reviewable change and successful exact-SHA CI for the replacement revision.

## Shared HTTP invariants

The same Hub BrainClient exercises both backend implementations for:

- authenticated server-derived service identity;
- caller-supplied tenant headers cannot override the configured identity;
- idempotent create replay and conflicting-payload rejection;
- read-only operation resolution;
- atomic negative terminalization and stable fence replay;
- verified positive receipts;
- tombstone behavior after deletion;
- create-versus-terminalize serialization.

## Explicit scope distinction

The-Brain uses organization/project-scoped persistence and a server-provisioned service principal. CI starts two service principals against one isolated SQLite database and verifies that the same operation ID remains isolated across their distinct organization/project scopes.

Master_Brain Stage 1 now stores organization/project scope on all five persistent tables and enforces it with PostgreSQL FORCE ROW LEVEL SECURITY and transaction-local scope context. The service still resolves exactly one configured organization/project identity per deployment. It is not a shared-process multi-tenant service, and the conformance suite must not claim otherwise. The dedicated Master_Brain runtime CI independently exercises fresh-schema and legacy-migration RLS behavior.

The Hub's local SQLite dedup store is a client-side coordination boundary. Its tenant-binding tests verify that a persistent dedup database cannot silently switch to a different Backend organization/project identity.

## Safety

All services are disposable CI instances with synthetic identities and data. The workflow does not access user credentials, production databases, production services, or deployment secrets. No database migrations or production configuration changes are performed.

## Latest-stack integration

This branch extends the PR #130 cross-repository conformance candidate, which is based on the latest Auto-Memory lost-ack recovery Hub stack (PR #125). It validates that Hub candidate against The-Brain PR #16 and Master_Brain PR #87 transaction-safety candidate, which is stacked on PR #84 Stage 1.
