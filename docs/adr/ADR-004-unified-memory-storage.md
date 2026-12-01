# ADR-004 — One Canonical Memory Store Across Legacy and BrainEntry APIs

Status: PROPOSED — NOT ACCEPTED; IMPLEMENTATION NOT AUTHORIZED  
Date: 2026-12-01

## Context

The official Runtime snapshot has one legacy memory table. The separate Backend fork candidate adds brain_entries and brain_entry_idempotency while retaining memory and the legacy /memory/* routes.

At candidate commit 45b120ab5040656cddafb445c34086d8164b4111:
- /api/brain/* reads/writes brain_entries.
- /memory/* reads/writes memory.
- The inspected source and migration show two physical tables and no shared view, trigger, transactional dual-write, or reconciliation path.
- PR35 E2E exercises the canonical BrainEntry API; it does not test cross-surface visibility or legacy-row migration.

The user-approved PR29 record authorizes Hub-side PR5/idempotency work but explicitly excludes external Backend mutation. This proposal is therefore architecture guidance only.

## Problem statement

Two APIs that represent the same conceptual Master Brain memory but write separate stores can produce contradictory state:
- an entry saved through a legacy client may not appear in canonical Hub recent/search/stats;
- a canonical BrainEntry may not appear through legacy recent/search/stats;
- deletion and statistics can disagree by surface;
- idempotency guarantees are scoped to one store and route family;
- a later migration can duplicate or omit records unless identity and reconciliation are specified.

## Proposed invariant

For a unified Master Brain product, there must be exactly one canonical durable record per logical memory entry. HTTP/MCP APIs are projections/adapters over that canonical store, not independent sources of truth. Cross-surface read-after-write visibility is a mandatory invariant.

## Proposed direction

1. Select one canonical record store with a versioned superset domain that preserves both Hub and legacy semantics without silent type coercion.
2. Preserve legacy numeric identity through an explicit legacy_id mapping; preserve canonical UUID identity through a separate immutable record UUID. Do not stringify one ID and pretend it is the other.
3. Preserve legacy type namespace, content, tags, refs, created_at, and updated_at, alongside canonical summary, source, metadata, and canonical type.
4. Route both legacy and canonical API projections to the same canonical record store. Avoid application-level dual writes to two independent tables.
5. Keep receiver-side idempotency receipts in the same transactional consistency boundary as the canonical record and replay response.
6. Provide explicit compatibility semantics for types that exist in only one domain; do not guess mappings.
7. Keep the old API response shape as a projection if legacy clients must continue to work.

This proposal does not prescribe a specific SQL view/trigger/partitioning implementation. That decision requires examination of existing data volume, constraints, identifiers, migrations, and operational ownership.

## Required migration gates

- Pin the adopted Backend commit and the actual existing DB schema.
- Back up and restore a disposable copy before data movement.
- Inventory legacy rows, duplicate seed records, type distributions, null/empty tags/refs, timestamps, and existing sequence state.
- Define deterministic mapping and collision rules for numeric and UUID identities.
- Migrate in a transactionally safe, restartable manner with row counts and canonical content hashes.
- Prove read-after-write in both API directions on one shared dataset.
- Prove deletion, recent, search, stats, and idempotent replay agree across both API projections.
- Run failure injection before/after commit, restart, duplicate replay, and migration interruption.
- Preserve rollback to the old runtime without losing writes made after cutover.
- Obtain explicit project-owner authorization before changing a Backend or database.

## Rejected alternatives

- Independent memory and brain_entries tables presented as one unified memory system without a documented separation.
- Uncoordinated dual writes to both tables.
- Best-effort asynchronous mirroring without a durable reconciliation protocol.
- Silent type coercion or dropping fields that do not fit the target schema.
- Production migration based only on disposable CI results.

## Consequences

Until this ADR is accepted and its gates are implemented, unified cross-surface visibility is UNKNOWN. Candidate PR35 success is limited to the canonical API path. No migration, Backend change, merge, or deployment is authorized by this proposal.
