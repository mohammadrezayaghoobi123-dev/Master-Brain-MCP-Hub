# API Contract — Master Brain Backend

> **REGEL:** Client (dieses MCP Hub) darf NUR das verwenden, was hier steht.
> Änderungen nur mit expliziter Genehmigung: `ÄNDERUNG ERLAUBT: ...`

**Version:** 1.2.0  
**Letzte Änderung:** 2026-11-08  
**Genehmigt:** engineering review (aligned with `src/brain/client.ts`)

---

## Konventionen

### Request Format
- Content-Type: `application/json`
- Auth: `Authorization: Bearer <BRAIN_API_KEY>` required for every protected Brain route; only `GET /api/brain/health` is public. `BRAIN_API_KEY` must equal the Backend's `API_TOKEN`.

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
| 429 | Too Many Requests |
| 500 | Internal Server Error |

---

## Brain Endpoints (implemented by client)

### GET /api/brain/health
**Auth:** None  
**Response 200:**
```json
{
  "status": "ok",
  "version": "1.0.0"
}
```

### POST /api/brain/entries
**Auth:** Required Bearer token  
**Optional idempotency extension:** `Idempotency-Key` accepts 1–255 printable ASCII characters. A repeated key with the same request replays the original response while the referenced entry remains active; reuse with a different request returns HTTP 409 (`IDEMPOTENCY_KEY_REUSED`). If the stored result references a soft-deleted entry, replay returns HTTP 409 (`IDEMPOTENCY_RESULT_TOMBSTONED`) and does not restore the entry. If the referenced entry no longer exists, replay returns HTTP 409 (`IDEMPOTENCY_RESULT_UNAVAILABLE`). The header is optional for compatibility. The MCP `brain_save` tool now accepts an optional caller-supplied `operationId` (1–255 printable ASCII characters) and forwards it unchanged as `Idempotency-Key`. The caller must generate the ID once per logical save and reuse exactly that ID for every retry, including after timeout or process restart; a distinct intentional save must use a new ID even when its content is identical. When `operationId` is omitted, the Hub retains the legacy canonical-content-derived key for backward compatibility, including its content-deduplication behavior. An operation ID is only a retry identity; it is not a user identity, authorization claim, or proof of caller ownership.  
**Request:**
```json
{
  "type": "decision|fix|learning|pattern|preference|config|error|context|conversation",
  "content": "string",
  "summary": "string (optional)",
  "tags": ["string"],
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
**Response 200/201:** full `BrainEntry` including `id` and `timestamp` (ISO-8601 string).

### GET /api/brain/search
**Auth:** Required Bearer token  
**Capability boundary:** Canonical The-Brain v1.2 implements keyword search only. The Hub defaults to `keyword`. Explicit `semantic` or `hybrid` requests are forwarded unchanged and the Backend returns HTTP 501 (`UNSUPPORTED_SEARCH_MODE`); the Hub must not silently relabel or downgrade the requested mode.  
**Query parameters:**
| Param | Type | Default | Notes |
|-------|------|---------|-------|
| q | string | required | search query |
| mode | semantic\|keyword\|hybrid | keyword | semantic/hybrid are unsupported by canonical Backend v1.2 and return HTTP 501 |
| type | MemoryType | — | optional filter |
| tags | comma-separated | — | optional filter |
| limit | int 1–50 | 10 | |

**Capability boundary:** Canonical Backend v1.2 currently implements keyword search only. The Hub defaults to `keyword`. Explicit `semantic` or `hybrid` requests are forwarded unchanged and the Backend returns HTTP 501 (`UNSUPPORTED_SEARCH_MODE`); the Hub must not silently relabel or downgrade the requested mode.

**Response 200:**
```json
{
  "entries": [/* BrainEntry */],
  "total": 0,
  "query": "…",
  "mode": "keyword"
}
```

### GET /api/brain/stats
**Auth:** Required Bearer token  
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
**Auth:** Required Bearer token  
**Query parameters:** `limit` (default 10), `type` (optional MemoryType)

**Response 200:** array of `BrainEntry`.

### DELETE /api/brain/entries/:id
**Auth:** Required Bearer token  
**Response 200:** empty or `{ "ok": true }`.

---

## Changelog

| Datum | Änderung | Genehmigt von |
|-------|----------|---------------|
| 2026-11-08 | Aligned endpoints with BrainClient; removed placeholders | engineering |
