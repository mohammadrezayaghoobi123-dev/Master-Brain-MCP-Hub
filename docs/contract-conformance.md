# Cross-Repository Brain Contract Conformance

## Purpose

The Hub, The-Brain, and Master_Brain expose related Brain HTTP behavior but do not share the same persistence model. This suite verifies the common HTTP invariants without pretending that the storage schemas or tenancy guarantees are identical.

The canonical machine-readable fixture is tests/fixtures/brain-contract-conformance.v1.json.

## Pinned implementations

The CI workflow checks out immutable revisions:

- Hub base candidate: PR #125 HEAD `8818bb3e3be183d2c3ea91da609c684ffe793acb` (stacked on PR #124). This conformance branch adds the same shared contract suite on top of that latest Auto-Memory lost-ack recovery candidate.
- The-Brain: c849dfd68b5c3d2c7a6399d330a79e6324bfcbea (PR #16 candidate).
- Master_Brain: 9f161ef1344c2b8ac32922844881cef60f98d664 (PR #78 candidate).

Changing a pin requires a separate reviewable change and successful exact-SHA CI for the replacement revision.

## Shared HTTP invariants

The same Hub BrainClient exercises both backend implementations for:

- authenticated server-derived service identity;
- caller-supplied tenant headers cannot override the configured identity;
- idempotent create replay and conflicting payload rejection;
- read-only operation resolution;
- atomic negative terminalization and stable fence replay;
- verified positive receipts;
- tombstone behavior after deletion;
- create-versus-terminalize serialization.

## Explicit scope distinction

The-Brain uses organization/project-scoped persistence and a server-provisioned service principal. CI starts two service principals against one isolated SQLite database and verifies that the same operation ID remains isolated across their distinct organization/project scopes.

Master_Brain's current infra API uses one configured service identity per deployment and its current BrainEntry tables are not record-level organization/project scoped. CI therefore verifies its deployment identity and shared HTTP operation semantics only. This is not evidence of multi-tenant isolation for Master_Brain.

The Hub's local SQLite dedup store is a client-side coordination boundary. Its tenant-binding tests verify that a persistent dedup database cannot silently switch to a different Backend organization/project identity.

## Safety

All services are disposable CI instances with synthetic identities and data. The workflow does not access user credentials, production databases, production services, or deployment secrets. No database migrations or production configuration changes are performed.


## Latest-stack integration

This branch is intentionally based on PR #125 rather than the older PR #97 line used by the initial conformance-only PR. It validates the shared HTTP contract and Hub tenant-binding suite against the current lost-ack recovery stack without rewriting either branch's history.
