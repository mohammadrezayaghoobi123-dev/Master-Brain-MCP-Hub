# API Contract — Master Brain Backend

> **REGEL:** Client (dieses MCP Hub) darf NUR das verwenden, was hier steht.
> Vertragsänderungen benötigen eine explizite Projektfreigabe. Diese Revision wurde durch die ausdrückliche Projektowner-Anweisung vom 2026-11-29 autorisiert; siehe `CONTRACTS/CHANGE_AUTHORIZATION.md`.

**Version:** 1.2.0  
**Letzte Änderung:** 2026-11-29  
**Änderungsfreigabe:** project owner — explicit authorization recorded in repository  
**Conformance-Hinweis:** Dieses Dokument definiert die erwartete Hub↔Backend-Schnittstelle. Es beweist nicht, dass ein bestimmter deployed Backend-Endpoint diese Spezifikation erfüllt; dafür ist ein separater, gegen eine identifizierte Backend-Version ausgeführter Contract-Test erforderlich.

---

## Konventionen

### Request Format
- Content-Type: `application/json`
- Auth: `Authorization: Bearer <token>` is required for every Brain data endpoint. Only `/api/brain/health` is unauthenticated.

### Error Format
```json
{
  "error": "Kurze Fehlermeldung",
  "message": "optional duplicate for compatibility",
  "code": "OPTIONAL_MACHINE_CODE"
}
```

### HTTP Status Codes
| Code | Bedeutung |
|------|-----------|
| 200 | OK |
| 201 | Created |
| 400 | Bad Request |
| 401 | Unauthorized |
| 403 | Forbidden |
| 404 | Not Found |
| 409 | Idempotency conflict (same key, different request) |
| 429 | Too Many Requests |
| 500 | Internal Server Error |

For `POST /api/brain/entries`, only **200** and **201** are documented success statuses. A generic 2xx status is not sufficient to confirm persistence: 202 does not confirm that the write is complete, and 204 provides no `BrainEntry` representation.

---

## Brain Endpoints (implemented by client)

### GET /api/brain/health
**Auth:** Optional  
**Response 200:**
```json
{
  "status": "ok",
  "version": "1.0.0"
}
```

### POST /api/brain/entries
**Auth:** Bearer required  
**Request:**
```json
{
  "type": "decision|fix|learning|pattern|preference|config|error|context|conversation",
  "content": "string (max 10000 characters; no minimum specified)",
  "summary": "string (optional, max 200 characters)",
  "tags": ["1–10 non-empty strings"],
  "source": {
    "tool": "claude-code|codex|cursor|api|manual|auto-memory",
    "session_id": "string (optional)",
    "project": "string (optional)",
    "file": "string (optional)",
    "user_id": "string (optional)"
  },
  "metadata": {}
}
```

**Response 200/201:** Full `BrainEntry`, including server-assigned `id` (UUID) and `timestamp` (ISO-8601 string). The complete field-level constraints for `BrainEntry` and `MemorySource` are normative in `CONTRACTS/data_contract.md` → `BrainEntry` / `MemorySource`; they are not redefined independently here.

**Hub confirmation rule:** The Hub treats a save as confirmed only when the HTTP status is 200 or 201 **and** the returned body satisfies the complete `BrainEntry` domain contract. A missing, unreadable, malformed, or out-of-contract response after a dispatched write is an ambiguous outcome and remains in local `UNKNOWN` quarantine; it is not automatically retried. This is a client safety rule, not evidence that the deployed Backend has been tested for conformance.

### Idempotency protocol (required for end-to-end effectively-once behavior)
- The Hub sends `Idempotency-Key: <SHA-256 canonical full-request hash>` for POST writes. The key is a deduplication identifier, not an authorization credential.
- A Backend claiming idempotency support MUST atomically bind a key to the validated request and the durable write result. Key reservation, entry persistence, and replay-result persistence MUST be in one transaction or equivalent atomic mechanism.
- A repeated key with the same canonical request MUST return the same logical persisted entry/result and MUST NOT create another entry.
- A repeated key with a different canonical request MUST be rejected with a deterministic conflict (recommended HTTP 409); it MUST NOT silently reuse or overwrite the first result.
- Key scope and retention MUST be documented and tested. The Backend MUST retain the key for at least the maximum retry/reconciliation horizon; expiring it while a client may retry invalidates the guarantee.
- The Backend MUST return the replayed full `BrainEntry` with status 200 or 201, and the Hub must validate it. A status alone is insufficient.
- If the Backend cannot provide the above, end-to-end exactly-once is **not guaranteed**. The Hub's current UNKNOWN quarantine avoids automatic retry after ambiguous dispatch but trades availability for duplicate-write safety.

The Hub first serializes the POST body using JSON wire semantics, then derives the request key from that exact serialized value using the versioned `brain-entry-request-v1` domain prefix, recursively sorted object keys, and preserved array order. Values transformed by `JSON.stringify` (for example, `Date` via `toJSON`) therefore hash according to the bytes' JSON meaning actually sent. Auto-Memory's local dedup identity remains a separate normalized interaction-content hash and may suppress equivalent interactions across source/type differences. Backend support remains **unverified** until contract/integration tests run against a specific deployed Backend version. See `CONTRACTS/EXACTLY_ONCE_PROTOCOL.md`.

### GET /api/brain/search
**Auth:** Bearer required  
**Runtime semantics:** `keyword` uses substring matching; `hybrid` combines substring, PostgreSQL full-text, and tag matching. This is lexical retrieval, not embedding-based semantic search. `semantic` returns HTTP 501 with `SEMANTIC_SEARCH_UNAVAILABLE` until a semantic retrieval backend is implemented.

**Query parameters:**
| Param | Type | Default | Notes |
|-------|------|---------|-------|
| q | string | required | search query |
| mode | semantic / keyword / hybrid | hybrid | |
| type | MemoryType | — | optional filter |
| tags | comma-separated | — | optional filter |
| limit | int 1–50 | 10 | |

**Response 200:**
```json
{
  "entries": ["BrainEntry"],
  "total": 0,
  "query": "…",
  "mode": "hybrid"
}
```
Each returned entry follows the `BrainEntry` domain contract referenced above.

### GET /api/brain/stats
**Auth:** Bearer required  
`lastUpdated` is `null` when the canonical BrainEntry store has no rows.  
**Response 200:**
```json
{
  "totalEntries": 0,
  "entriesByType": { "decision": 0 },
  "entriesBySource": { "claude-code": 0 },
  "lastUpdated": "2026-11-08T00:00:00.000Z",
  "storageSize": "0 B"
}
```

### GET /api/brain/recent
**Query parameters:** `limit` (default 10), `type` (optional MemoryType)

**Response 200:** array of `BrainEntry`. Each returned entry follows the `BrainEntry` domain contract referenced above.

### DELETE /api/brain/entries/:id
**Response 200:** empty or `{ "ok": true }`.

---

## Changelog

| Datum | Änderung | Genehmigt von |
|-------|----------|---------------|
| 2026-11-08 | Aligned endpoints with BrainClient; removed placeholders | engineering |
| 2026-11-28 | Referenced canonical BrainEntry constraints, specified POST success statuses, and documented the external Backend conformance boundary | project owner (explicit authorization) |
| 2026-11-29 | Added normative Backend idempotency requirements and clarified that Hub-only safety is not end-to-end exactly-once | project owner (explicit authorization; recorded in CHANGE_AUTHORIZATION.md) |
| 2026-11-29 | Changed Hub Idempotency-Key to versioned canonical full-request SHA-256; separated it from local content dedup | project owner (explicit authorization; recorded in CHANGE_AUTHORIZATION.md) |


## Runtime adapter implementation status

A candidate adapter implementing these paths and the transactional idempotency protocol is present in the Draft PR for mohammadrezayaghoobi123-dev/Master_Brain, branch fix/runtime-hardening-20261201, validated source commit a8718d4ca865a6932264dc64f7cd750bb0cd1cbe.

GitHub Actions Runtime Build and Contract CI run 46670817987 completed successfully on that exact commit. The run applied the fresh PostgreSQL 16 schema and additive migrations, ran the runtime/auth/contract tests (13 passed, 0 failed, 0 skipped), ran the production dependency audit, built the container, and passed the container health smoke test.

This is candidate-branch evidence, not deployed-backend conformance. The Backend PR remains Draft/Open and has no independent review or merge. No staging/production database was migrated and no deployment was performed. Deployed-backend conformance remains NOT VERIFIED pending independent review, merge, deployment to an identified environment, and verification against that deployed version.
