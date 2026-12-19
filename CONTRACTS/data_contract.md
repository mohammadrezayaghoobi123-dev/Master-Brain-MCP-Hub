# Data Contract — Memory Domain

**Contract version:** 1.2.0
**Updated:** 2026-12-18

## MemoryType

```
decision | fix | learning | pattern | preference | config | error | context | conversation
```

Canonical source: `src/types/index.ts` → `MEMORY_TYPES`.

## BrainEntry

| Field | Type | Required | Constraints |
|---|---|---|---|
| id | string | server | stable Backend identifier |
| type | MemoryType | yes | exact enum |
| content | string | yes | 1–10,000 characters |
| summary | string | no | max 200 characters |
| tags | string[] | yes | 1–10 non-empty tags, max 64 characters each |
| source | MemorySource | yes | explicit provenance supplied by caller |
| timestamp | string | server | ISO-8601 UTC timestamp |
| metadata | object | no | JSON object; preserve nested data |

## MemorySource

| Field | Type | Required |
|---|---|---|
| tool | claude-code | codex | cursor | api | manual | auto-memory | yes |
| session_id | string | no |
| project | string | no |
| file | string | no |
| user_id | string | no |

For legacy records that predate source persistence, the Backend emits `source.tool = "api"` and adds `metadata.legacyProvenanceUnknown = true`. This is an explicit marker that the original source cannot be reconstructed; it must not be interpreted as verified provenance.

## Persistence invariants

- Existing `memories` rows and identifiers are preserved by the additive migration.
- New records persist `summary`, `sourceJson`, and `metadataJson`.
- Soft-deleted records retain their data and are excluded from normal reads and statistics.
- Idempotency receipts are durable and scoped by organization, project, operation and key.
- Audit rows are append-only at the application and SQLite-trigger boundary.
- Tenant and project scope are taken from the server-owned service principal, never from request headers.

## Search contract

- `keyword` is the only implemented mode in contract v1.2.0.
- Search type filtering is exact.
- Multiple tags use AND semantics.
- `semantic` and `hybrid` are explicitly unsupported and return HTTP 501 until a real engine exists.

## Hub-local deduplication

The Hub's `content_hashes` store remains a separate optimization for Auto-Memory. It is not a substitute for Backend receiver-side idempotency.

Auto-Memory passes the UUID owner token of its durable claim as the Backend `operationId`. This keeps Backend idempotency scoped to one claimed dispatch while the Hub's configured deduplication window controls semantic duplicate suppression. A later, newly claimed interaction therefore receives a new Backend idempotency key after the Hub deduplication window expires; the Backend's durable receipt must not silently extend the Hub's semantic deduplication policy forever. UNKNOWN claims remain quarantined and are not retried automatically.

## Changelog

| Version | Date | Change |
|---|---|---|
| 1.2.0 | 2026-12-18 | Explicit persistence, legacy provenance marker, idempotency and soft-delete invariants |
| 1.1.0 | 2026-11-08 | Initial memory domain contract |
