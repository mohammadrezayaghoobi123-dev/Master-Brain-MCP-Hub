# API Contract — Master Brain Backend

> **REGEL:** Client (dieses MCP Hub) darf NUR das verwenden, was hier steht.
> Änderungen nur mit expliziter Genehmigung: `ÄNDERUNG ERLAUBT: ...`

**Version:** 1.2.0  
**Letzte Änderung:** 2026-12-19  
**Status:** Candidate contract for the open Hub PR; branch-level integration verified, independent approval and production deployment not established.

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
| 410 | Idempotency result is no longer active |
| 429 | Too Many Requests |
| 500 | Internal Server Error |
| 501 | Requested search mode is not implemented |
| 409 | Idempotency key reused with a different request |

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
**Idempotency:** `Idempotency-Key` accepts 1–255 printable ASCII characters. A repeated key with the same request replays the original response; reuse with a different request returns HTTP 409. Replaying a receipt whose memory is missing or soft-deleted returns HTTP 410 (`IDEMPOTENCY_RESULT_INACTIVE`), never a successful tombstoned record. The header is optional for compatibility. At the MCP `brain_save` layer, optional `operationId` is hashed into a request-scoped key: reuse the same value for retries of one logical operation and supply a new value for a distinct intentional save, including a save after deletion. When omitted, the legacy payload-derived content-deduplication key remains in effect. This optional `operationId` is not part of `brain_observe` / Auto-Memory's independent content-hash deduplication contract.  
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

**Response 200:**
```json
{
  "entries": [],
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
**Response 200:** empty or `{ "ok": true }`. A successful delete is a soft-delete; subsequent replay of the original idempotency receipt returns HTTP 410.

---

## Changelog

| Datum | Änderung | Status |
|-------|----------|--------|
| 2026-11-08 | Initial endpoint alignment with BrainClient | Historical |
| 2026-12-19 | Documented canonical Backend v1.2 keyword-only search, HTTP 409/410/501 semantics, operation-scoped `brain_save` idempotency, and candidate approval boundary | Candidate; pending independent review and controlled release |
