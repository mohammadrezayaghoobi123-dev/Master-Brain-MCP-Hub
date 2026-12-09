# API Contract — Master Brain Backend

> **REGEL:** Client (dieses MCP Hub) darf NUR das verwenden, was hier steht.
> Änderungen nur mit expliziter Genehmigung: `ÄNDERUNG ERLAUBT: ...`

**Version:** 1.1.1  
**Letzte Änderung:** 2026-12-09  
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
| 501 | Capability not implemented / unavailable |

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
**Optional idempotency extension:** `Idempotency-Key` accepts 1–255 printable ASCII characters. A repeated key with the same request replays the original response; reuse with a different request returns HTTP 409. The header is optional for compatibility, but the Hub sends it to make retries safe.  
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
**Query parameters:**
| Param | Type | Default | Notes |
|-------|------|---------|-------|
| q | string | required | search query |
| mode | semantic\|keyword\|hybrid | hybrid | `semantic` is declared but currently returns HTTP 501 until Backend retrieval is implemented; no fallback is performed. |
| type | MemoryType | — | optional filter |
| tags | comma-separated | — | optional filter |
| limit | int 1–50 | 10 | |

**Response 200:**
```json
{
  "entries": [/* BrainEntry */],
  "total": 0,
  "query": "…",
  "mode": "hybrid"
}
```

**Response 501 — semantic unavailable (current Backend behavior):**
```json
{
  "error": "SEMANTIC_SEARCH_UNAVAILABLE"
}
```
The Hub accepts `semantic` as a declared mode and forwards it unchanged. The Backend remains authoritative for availability. The Hub preserves this machine-readable error and MUST NOT retry or substitute `keyword` or `hybrid`.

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
| 2026-12-09 | Documented semantic mode as declared but unavailable (HTTP 501); no fallback | repository owner authorization |
