# Cross-Repository Brain Contract Conformance

## Purpose

The Hub, The-Brain, and Master_Brain expose related Brain HTTP behavior but do not share the same persistence model. This suite verifies the common HTTP invariants without pretending that the storage schemas or tenancy guarantees are identical.

The canonical machine-readable fixture is tests/fixtures/brain-contract-conformance.v1.json.

## Pinned implementations

The CI workflow checks out immutable revisions:

- Hub: the revision under test.
- The-Brain: c849dfd68b5c3d2c7a6399d330a79e6324bfcbea (PR #16 candidate).
- Master_Brain: f8796098e672fd9e4e83249d2e79e5880244f973 (PR #94 candidate; Stage 1 tenant database isolation, guarded legacy upgrade, and protected credential handling).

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

The cross-repository workflow creates a disposable legacy PostgreSQL schema, copies a mode-0600 PGPASSFILE into the isolated database container, runs the pinned candidate's guarded upgrade entrypoint with credentials passed through environment variables rather than process arguments, verifies the tenant schema/RLS and then exercises the real HTTP contract as the least-privilege brain_app role. The Hub's local SQLite dedup store is a client-side coordination boundary. Its tenant-binding tests verify that a persistent dedup database cannot silently switch to a different Backend organization/project identity.

## Safety

All services are disposable CI instances with synthetic identities and data. The workflow does not access user credentials, production databases, production services, or deployment secrets. No database migrations or production configuration changes are performed.
