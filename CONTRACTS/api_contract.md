# API Contract — Master Brain Backend

**Contract version:** 1.2.0
**Status:** Additive compatibility contract for the canonical `Activi-AI/The-Brain` Backend
**Updated:** 2026-12-18

## Conventions

- Content-Type: `application/json`.
- Every protected route requires `Authorization: Bearer <BRAIN_API_KEY>`.
- `GET /api/brain/health` is public and must not expose tenant, user, project or credential data.
- The Hub sends a durable `Idempotency-Key` for entry creation.
- The Backend owns service identity and tenant/project scope. Caller-supplied identity headers are never authoritative.

### Error envelope

```json
{
  "error": "Short human-readable message",
  "message": "Compatibility duplicate of error",
  "code": "STABLE_MACHINE_CODE"
}
```

Validation errors use HTTP 400; authentication failures use 401; missing service-principal provisioning uses 503; idempotency payload conflicts use 409; unsupported search modes use 501.

## Brain endpoints

### GET /api/brain/health

Public. Returns only:

```json
{ "status": "ok", "version": "<backend build version>" }
```

The health `version` field identifies the deployed Backend build; it is not the API contract version. The API contract version is maintained in this document.

### POST /api/brain/entries

Protected. Request:

```json
{
  "type": "decision|fix|learning|pattern|preference|config|error|context|conversation",
  "content": "string, 1..10000 characters",
  "summary": "optional string, max 200 characters",
  "tags": ["1..10 non-empty tags, each max 64 characters"],
  "source": {
    "tool": "claude-code|codex|cursor|api|manual|auto-memory",
    "session_id": "optional string",
    "project": "optional string",
    "file": "optional string",
    "user_id": "optional string"
  },
  "metadata": {}
}
```

The Backend returns the complete `BrainEntry` with HTTP 201. The `Idempotency-Key` header is optional for legacy callers and accepts 1–255 printable ASCII characters.

Idempotency scope is `(orgId, projectId, operation, idempotencyKey)`, where operation is `brain.entries.create`. The request hash uses the Hub's canonical JSON algorithm and `brain-entry-request-v1\n` prefix. A repeated key with the same normalized request returns the stored original status and response; the same key with a different request returns HTTP 409 and `IDEMPOTENCY_KEY_REUSED`. Memory creation and idempotency receipt are committed in one SQLite `BEGIN IMMEDIATE` transaction. No automatic expiry is applied.

### GET /api/brain/search

Protected. Query parameters:

| Parameter | Type | Default | Contract |
|---|---|---:|---|
| `q` | string | required | 1–500 characters |
| `mode` | `keyword`, `semantic`, `hybrid` | `keyword` | Only keyword is implemented |
| `type` | MemoryType | — | Exact type filter |
| `tags` | comma-separated strings | — | Every requested tag must match (AND) |
| `limit` | integer 1–50 | 10 | Maximum returned entries |

Keyword search matches content and summary, applies exact type and tag filters, and excludes soft-deleted entries. SQL LIKE wildcard characters in user input are escaped.

`semantic` and `hybrid` return HTTP 501 with Backend code `UNSUPPORTED_SEARCH_MODE`. The Hub surfaces that stable value as `details.backendCode` on its `BRAIN_HTTP_ERROR`; callers must not treat it as a supported search mode until a real search engine is implemented and independently tested.

Response:

```json
{ "entries": [], "total": 0, "query": "…", "mode": "keyword" }
```

### GET /api/brain/recent

Protected. Query parameters: `limit` (1–50, default 10), optional exact `type`. Response is a direct array of `BrainEntry` objects. Soft-deleted records are excluded.

### GET /api/brain/stats

Protected. Response:

```json
{
  "totalEntries": 0,
  "entriesByType": {},
  "entriesBySource": {},
  "lastUpdated": null,
  "storageSize": "0 B"
}
```

`lastUpdated` is null when no active entries exist. `storageSize` is a human-readable snapshot of the main SQLite database file plus its WAL file; the transient SHM file is excluded. It is a storage-footprint estimate, not the logical size of live rows.

### DELETE /api/brain/entries/:id

Protected. Performs a soft delete only. The memory update and `memory.deleted` audit insertion occur in one transaction. Repeating deletion of an already deleted entry returns `{ "ok": true }`; an unknown or out-of-scope identifier returns 404. The audit table rejects UPDATE and DELETE operations.

## Compatibility and operational constraints

- Existing `/api/memory/*`, `/api/projects`, and `/api/audit/*` routes remain available.
- SQLite schema migration is additive and versioned. Existing rows are preserved; unknown unversioned schemas fail closed.
- The HTTP service principal must already exist in the database with role `service`, a matching organization, and a project belonging to that organization.
- Provisioning is explicit through `npm run provision:service`; server startup never silently creates or upgrades identities.
- Local STDIO defaults are provisioned separately through `npm run provision:local`.
- The current service-principal model is one fixed org/user/project per Backend process. This is not per-user multi-tenant authentication.
- The Hub's canonical integration workflow pins the exact reviewed Backend feature commit; it does not track a mutable branch head.
- No production migration, deployment or secret change is authorized by this contract.

## Changelog

| Version | Date | Change |
|---|---|---|
| 1.2.0 | 2026-12-18 | Durable receiver idempotency, additive schema, full entry fields, keyword-only semantics, audited soft delete, service-principal provisioning and nullable stats timestamp |
| 1.1.0 | 2026-11-08 | Initial Hub-aligned endpoint contract |
