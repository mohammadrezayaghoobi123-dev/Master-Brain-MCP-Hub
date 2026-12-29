# API Contract — Master Brain Backend

> **REGEL:** Client (dieses MCP Hub) darf NUR das verwenden, was hier steht.
> Vertragsänderungen benötigen eine explizite Projektfreigabe. Version 1.3.0 ist ein Vorschlag und darf erst nach gesonderter ausdrücklicher Freigabe übernommen werden; die Freigabe von Version 1.2.0 erstreckt sich nicht auf diese Erweiterung.

**Version:** 1.3.0
**Change status:** proposed in Draft PR #105; not approved for merge or deployment.  
**Letzte Änderung:** 2026-12-29
**Änderungsfreigabe:** pending explicit project-owner approval  
**Conformance-Hinweis:** Dieses Dokument definiert die erwartete Hub↔Backend-Schnittstelle. Es beweist nicht, dass ein bestimmter deployed Backend-Endpoint diese Spezifikation erfüllt; dafür ist ein separater, gegen eine identifizierte Backend-Version ausgeführter Contract-Test erforderlich.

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
| 503 | Service identity unavailable |
| 501 | Capability not implemented / unavailable |

For `POST /api/brain/entries`, only **200** and **201** are documented success statuses. A generic 2xx status is not sufficient to confirm persistence: 202 does not confirm that the write is complete, and 204 provides no `BrainEntry` representation.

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

### GET /api/brain/identity
**Auth:** Required Bearer token. Returns the fixed service identity configured for this single-tenant Backend deployment.
- Required Backend environment: `BRAIN_API_ORG_ID` and `BRAIN_API_PROJECT_ID`.
- **Response 200:** `{ "identityVersion": 1, "orgId": "...", "projectId": "...", "role": "service" }`.
- **Response 503:** `{ "error": "SERVICE_IDENTITY_UNAVAILABLE" }` if either configured scope identifier is missing or invalid.
- One Backend deployment represents one organization/project scope. This API does not claim shared-process multi-tenant isolation.

### POST /api/brain/operations/resolve
**Auth:** Required Bearer token. Read-only lookup for the exact `operationId` used as the BrainEntry `Idempotency-Key`.
- Request: `{ "operationId": "..." }`; 1–255 printable non-space ASCII characters.
- **Response 200, absent:** `{ "found": false }`. This is observational only and MUST NOT be treated as proof that an in-flight write cannot still commit.
- **Response 200, present:** `{ "found": true, "status": 201, "entry": BrainEntry }`.
- **Response 400:** invalid request. **Response 500:** database or malformed receipt failure.
- This route never creates a fence or changes operation state.

### POST /api/brain/operations/terminalize
**Auth:** Required Bearer token. Atomically fences an operation without a committed receipt, or returns its positive receipt.
- Request: `{ "operationId": "..." }`; validation matches the resolve endpoint.
- This route and `POST /api/brain/entries` serialize on the same PostgreSQL operation-registry row inside their transactions.
- **Positive receipt:** `200 { "operationId": "...", "found": true, "status": 201, "entry": BrainEntry }`.
- **No receipt:** `200 { "operationId": "...", "found": false, "terminalized": true, "fenceId": "UUID", "terminalizedAt": "ISO-8601" }`.
- Repeated terminalization returns the same fence ID and timestamp. A later keyed BrainEntry write is rejected with `409`.
- An observational `found:false` from the resolve endpoint never releases local UNKNOWN state. Only a valid terminalization fence can authorize a negative release.

### POST /api/brain/entries
**Auth:** Required Bearer token  
**Optional idempotency extension:** `Idempotency-Key` accepts 1–255 printable ASCII characters. A repeated key with the same request replays the original response; reuse with a different request returns HTTP 409. The header is optional for compatibility, but the Hub sends it to make retries safe.  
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

The Hub derives `Idempotency-Key` as SHA-256 over the domain-separated canonical JSON representation of the exact serialized BrainEntry request body. This receiver-side request identity is distinct from the Auto-Memory interaction content hash. The Backend header remains optional for API compatibility; the pinned Backend revision and disposable PostgreSQL integration environment are verified by `.github/workflows/backend-contract-integration.yml`. Deployed Backend conformance remains UNKNOWN until the deployed revision and configuration are independently identified and tested. No end-to-end exactly-once guarantee is made.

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
  "entries": ["BrainEntry"],
  "total": 0,
  "query": "…",
  "mode": "hybrid"
}
```
Each returned entry follows the `BrainEntry` domain contract referenced above.

**Response 501 — semantic unavailable (current pinned Backend behavior):**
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
  "lastUpdated": null,
  "storageSize": "0 B"
}
```

The response example above represents an empty BrainEntry store: `totalEntries` is zero, so `lastUpdated` is `null`. For a non-empty store, `lastUpdated` is an ISO-8601 string. This matches Backend API contract v1.2.0.

### GET /api/brain/recent
**Auth:** Required Bearer token  
**Query parameters:** `limit` (default 10), `type` (optional MemoryType)

**Response 200:** array of `BrainEntry`. Each returned entry follows the `BrainEntry` domain contract referenced above.

### DELETE /api/brain/entries/:id
**Auth:** Required Bearer token  
**Response 200:** empty or `{ "ok": true }`.

---

## Changelog

| Datum | Änderung | Genehmigt von |
|-------|----------|---------------|
| 2026-11-08 | Aligned endpoints with BrainClient; removed placeholders | engineering |
| 2026-11-28 | Referenced canonical BrainEntry constraints, specified POST success statuses, and documented the external Backend conformance boundary | project owner (explicit authorization) |
| 2026-12-09 | Documented semantic mode as declared but unavailable (HTTP 501); no fallback | project owner (explicit authorization) |
| 2026-12-11 | Aligned `BrainStats.lastUpdated` nullability with Backend API contract v1.2.0 | engineering |
