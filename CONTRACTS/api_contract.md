# API Contract — Master Brain Backend

> **REGEL:** Client (dieses MCP Hub) darf NUR das verwenden, was hier steht.
> Vertragsänderungen benötigen eine explizite Projektfreigabe. Version 1.2.0 wurde durch die ausdrückliche Projektowner-Anweisung vom 2026-12-21 autorisiert.

**Version:** 1.2.0  
**Letzte Änderung:** 2026-12-21
**Änderungsfreigabe:** project owner (explicit authorization; 2026-12-21)  
**Conformance-Hinweis:** Dieses Dokument definiert die erwartete Hub↔Backend-Schnittstelle. Es beweist nicht, dass ein bestimmter deployed Backend-Endpoint diese Spezifikation erfüllt; dafür ist ein separater, gegen eine identifizierte Backend-Version ausgeführter Contract-Test erforderlich.

---

## Konventionen

### Request Format
- Content-Type: `application/json` for JSON request bodies.
- Auth: `Authorization: Bearer <BRAIN_API_KEY>` required for every protected Brain route; only `GET /api/brain/health` is public.
- `BRAIN_API_KEY` must equal the configured Backend service principal's `API_TOKEN`.
- Protected routes derive organization and project scope exclusively from the authenticated, server-configured service principal. Caller-supplied identity headers or request metadata MUST NOT override this scope.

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
| 409 | Conflict; includes idempotency conflict, tombstone, unavailable or corrupt receipt |
| 429 | Too Many Requests |
| 500 | Internal Server Error |
| 501 | Capability not implemented / unavailable |

For `POST /api/brain/entries`, only **200** and **201** are documented success statuses. A generic 2xx status is not sufficient to confirm persistence: 202 does not confirm that the write is complete, and 204 provides no `BrainEntry` representation.

---

## Brain Endpoints (Backend API consumed by the Hub)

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
**Auth:** Required Bearer token  
**Purpose:** Return the fixed service scope bound to the authenticated Backend credential. This is workload identity for the configured deployment, not end-user authentication and not a tenant-switching API.

**Response 200:**
```json
{
  "identityVersion": 1,
  "orgId": "<configured-org-id>",
  "projectId": "<configured-project-id>",
  "role": "service"
}
```

- `identityVersion` MUST equal `1`; `orgId` and `projectId` MUST be non-empty strings; `role` MUST equal `service`.
- Values MUST be derived from the server-side authenticated service principal.
- Caller-supplied `x-org-id`, `x-project-id`, `x-user-id`, `x-user-role`, request body fields, and client metadata MUST NOT alter the returned scope.
- Missing or invalid credentials return HTTP 401. A missing or invalid server-side service-principal configuration MUST fail closed; it MUST NOT fall back to caller-provided identity.
- The Hub MUST bind any persistent tenant-scoped local state to the returned `orgId` + `projectId` pair and refuse a mismatch. This endpoint does not itself prove that local storage is correctly bound.

### POST /api/brain/entries
**Auth:** Required Bearer token  
**Idempotency:** The `Idempotency-Key` header is optional for backward compatibility. When supplied, it MUST contain 1–255 printable non-space ASCII characters (`[!-~]`). The v1.2.0-conforming Hub MUST expose an optional caller-supplied `operationId` on its `brain_save` tool, validate it under the same constraints, and forward it unchanged as `Idempotency-Key`. This is a normative client requirement; its presence in this contract does not claim that every Integration-branch client revision has already implemented it.

**Caller-stable operation semantics:**
- The caller MUST generate one `operationId` for one logical save and reuse that exact value for every retry of that logical save, including retries after timeout, connection reset, or process restart.
- A distinct intentional save MUST use a new `operationId`, even if its payload is byte-for-byte identical.
- The operation ID is a retry identity only. It is not a user identity, authorization claim, tenant selector, or proof of ownership. Bearer authentication and server-derived scope remain mandatory.
- Reusing a key with the same canonical request payload replays the original successful result only while the referenced entry remains active.
- Reusing a key with a different request payload returns HTTP 409 (`IDEMPOTENCY_KEY_REUSED`).
- If the original result was soft-deleted, replay returns HTTP 409 (`IDEMPOTENCY_RESULT_TOMBSTONED`) and MUST NOT restore or report the entry as an active successful save.
- If the receipt exists but the referenced persisted entry is unavailable, replay returns HTTP 409 (`IDEMPOTENCY_RESULT_UNAVAILABLE`).
- If the stored receipt is malformed, inconsistent with the persisted entry, or fails request-hash verification, replay returns HTTP 409 (`IDEMPOTENCY_RECEIPT_CORRUPT`). It MUST NOT trust the receipt as proof of persistence.
- When `operationId` is omitted, the Hub MUST retain its exact legacy fallback: parse the serialized request body as JSON, canonicalize it recursively (arrays preserve order; object keys whose values are not `undefined` are sorted using JavaScript's default UTF-16 code-unit ordering; keys and scalar values use JavaScript `JSON.stringify` semantics; `null` is `null`; no Unicode normalization is performed), then compute the lowercase hexadecimal SHA-256 digest of the UTF-8 bytes of `brain-entry-request-v1\n` followed by that canonical JSON. This receiver-side request identity is distinct from the Auto-Memory interaction content hash. Identical canonical request bodies therefore share the same legacy key; callers that intend two distinct saves with identical payloads MUST supply distinct operation IDs. This fallback preserves old callers but does not provide caller-stable identity across semantically distinct saves with identical content.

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

**Hub confirmation and ambiguity rule:** The Hub treats a save as confirmed only when the HTTP status is 200 or 201 **and** the returned body satisfies the complete `BrainEntry` domain contract. A missing, unreadable, malformed, or out-of-contract response after a dispatched write is an ambiguous outcome and remains in local `UNKNOWN` quarantine; it is not automatically retried with a new operation ID. The Hub MUST retain and reuse the exact operation ID when retrying or reconciling the same logical write. This is a client safety rule, not evidence that a deployed Backend conforms.

The receiver-side idempotency key is distinct from the Auto-Memory interaction content hash. The Backend's idempotency header remains optional for API compatibility; the Hub client MUST send a key for writes. The existing pinned Backend integration workflow is not evidence for the newly specified identity and operation-resolution endpoints unless its immutable Backend ref is the implementation being evaluated. Deployed Backend conformance remains UNKNOWN until the deployed revision and configuration are independently identified and tested. No end-to-end exactly-once guarantee is made: the contract defines retry identity and receipt replay/reconciliation, not global exactly-once execution.

### POST /api/brain/operations/resolve
**Auth:** Required Bearer token  
**Purpose:** Read-only reconciliation of a previously dispatched `POST /api/brain/entries` create operation after an ambiguous client outcome.

**Request:** Strict JSON object; unknown properties MUST be rejected.
```json
{
  "operationId": "1–255 printable non-space ASCII characters"
}
```

**Scope and lookup:**
- The lookup MUST be constrained to the authenticated server-derived `orgId`, `projectId`, operation name `brain.entries.create`, and exact `operationId`.
- The endpoint MUST NOT accept caller-supplied tenant/project scope as authority.
- A receipt in another project or organization MUST NOT be visible through this endpoint.
- The endpoint MUST verify the stored receipt against the persisted `BrainEntry` and the original request hash before returning a positive result.

**Responses:**
- **200 — no receipt:** `{ "found": false }`. This means no matching receipt exists at lookup time; it is NOT proof that an in-flight create can no longer commit. The Hub MUST preserve the ambiguous `UNKNOWN` state and MUST NOT infer a safe new operation ID solely from this response.
- **200 — verified receipt:** `{ "found": true, "entry": <BrainEntry>, "status": 200 | 201 }`. The entry is the original persisted active entry; `status` is the original create response status. No new entry is created.
- **409 — tombstone:** `IDEMPOTENCY_RESULT_TOMBSTONED`. The original entry was soft-deleted; it MUST NOT be reported as a successful active save or restored by reconciliation.
- **409 — unavailable result:** `IDEMPOTENCY_RESULT_UNAVAILABLE`. The receipt exists but its referenced persisted entry cannot be found in the authenticated scope.
- **409 — corrupt/inconsistent receipt:** `IDEMPOTENCY_RECEIPT_CORRUPT`. Receipt JSON, persisted entry, or request-hash verification failed. The Hub MUST retain an unresolved/UNKNOWN outcome and MUST NOT promote it to confirmed.
- Invalid request bodies return HTTP 400; missing or invalid credentials return HTTP 401.

**Read-only invariant:** This endpoint MUST NOT create, update, delete, extend, release, or otherwise mutate memories, idempotency receipts, or audit rows. A resolver response is observational evidence only. A `found:false` response does not cancel an in-flight write or prove non-commit.

### POST /api/brain/operations/terminalize
**Auth:** Required Bearer token  
**Purpose:** Atomically establish that a specific create operation cannot commit in the future, or return its already-committed verified receipt. This endpoint is state-changing and is distinct from the read-only `/resolve` endpoint.

**Request:** Strict JSON object; unknown properties MUST be rejected.
```json
{
  "operationId": "1–255 printable non-space ASCII characters"
}
```

**Scope and serialization:**
- The operation MUST be scoped to the authenticated server-derived `orgId`, `projectId`, operation name `brain.entries.create`, and exact `operationId`.
- The endpoint MUST NOT accept caller-supplied tenant/project scope as authority.
- Terminalization and create MUST serialize under an immediate write transaction (SQLite `BEGIN IMMEDIATE` or an equivalent linearizable primitive).
- The transaction MUST check for a verified positive receipt before inserting a fence.
- A fence MUST be immutable, tenant-scoped, unique for the operation tuple, and persisted atomically with its audit event.
- A create using an operation tuple with an existing fence MUST be rejected, including a delayed request that began before the terminalization response was observed.

**Responses:**
- **200 — verified positive receipt:** `{ "operationId": "<exact requested ID>", "found": true, "entry": <BrainEntry>, "status": 200 | 201 }`. The existing active receipt wins; no fence is created.
- **200 — terminalized negative:** `{ "operationId": "<exact requested ID>", "found": false, "terminalized": true, "fenceId": "<UUID>", "terminalizedAt": "<ISO-8601 timestamp>" }`. This is the only negative response that authorizes the Hub to release the matching local UNKNOWN claim.
- **409 — conflicting terminal state:** `IDEMPOTENCY_FENCE_CONFLICT` if a receipt and fence are both present for the same operation tuple.
- **409 — delayed create:** `IDEMPOTENCY_OPERATION_TERMINALIZED` when a create attempts to commit after the exact operation tuple has been fenced.
- Invalid request bodies return HTTP 400; missing or invalid credentials return HTTP 401.

**Response-correlation invariant:** Both terminalization response variants MUST echo the exact request `operationId`. The Hub MUST compare it byte-for-byte with the requested value before accepting either a positive receipt or a negative fence. A missing, malformed, or mismatched ID is a protocol error and MUST preserve local UNKNOWN state.

**Atomicity invariant:** The Backend MUST NOT return `terminalized: true` unless the fence and audit event have committed. If either persistence step fails, the transaction MUST roll back and no terminalization may be claimed. Repeated terminalization MUST return the same fence ID and timestamp. Fences are permanent and MUST NOT expire or be automatically deleted.

**Hub consumption invariant:** A bare `{ "found": false }` from `/resolve` remains observational and never authorizes release. The Hub may release UNKNOWN only after validating `terminalized: true`, a UUID `fenceId`, and a valid `terminalizedAt`, then atomically removing the exact local owner row and appending local audit provenance containing the exact operation ID, fence ID, and timestamp. A verified positive receipt is accepted only when its `entry.metadata.contentHash` exactly matches the local quarantined content hash.

### GET /api/brain/search
**Auth:** Required Bearer token  
**Capability boundary:** Keyword search is the only supported/default search mode for the currently specified Backend capability. The Hub MUST default to `keyword`. Explicit `semantic` or `hybrid` requests MUST be forwarded unchanged and return HTTP 501 (`UNSUPPORTED_SEARCH_MODE`) while those capabilities are unavailable. The Hub MUST NOT silently relabel, downgrade, or substitute another mode.

**Query parameters:**
| Param | Type | Default | Notes |
|-------|------|---------|-------|
| q | string | required | search query |
| mode | semantic\|keyword\|hybrid | keyword | semantic/hybrid are currently unsupported and return HTTP 501 |
| type | MemoryType | — | optional filter |
| tags | comma-separated | — | optional filter; all requested tags are conjunctive (AND) when supported |
| limit | int 1–50 | 10 | |

**Response 200:**
```json
{
  "entries": ["BrainEntry"],
  "total": 0,
  "query": "…",
  "mode": "keyword"
}
```
Each returned entry follows the `BrainEntry` domain contract referenced above.

**Response 501 — unsupported mode:**
```json
{
  "error": "UNSUPPORTED_SEARCH_MODE"
}
```
The Hub preserves this machine-readable error and MUST NOT retry or substitute `keyword` or `hybrid`.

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

For `GET /api/brain/stats`, `lastUpdated` MUST be an ISO-8601 timestamp string when at least one entry exists and MUST be `null` when the scoped store contains no entries.

### GET /api/brain/recent
**Auth:** Required Bearer token  
**Query parameters:** `limit` (default 10), `type` (optional MemoryType)

**Response 200:** array of `BrainEntry`. Each returned entry follows the `BrainEntry` domain contract referenced above.

### DELETE /api/brain/entries/:id
**Auth:** Required Bearer token  
**Semantics:** Soft-delete the entry in the authenticated organization/project scope. A deleted entry is a tombstone for idempotency purposes; retries and receipt resolution MUST NOT resurrect it or report it as an active successful save.  
**Response 200:** empty or `{ "ok": true }`.

---

## Changelog

| Datum | Änderung | Genehmigt von |
|-------|----------|---------------|
| 2026-11-08 | Aligned endpoints with BrainClient; removed placeholders | engineering |
| 2026-11-28 | Referenced canonical BrainEntry constraints, specified POST success statuses, and documented the external Backend conformance boundary | project owner (explicit authorization) |
| 2026-12-09 | Documented semantic mode as declared but unavailable (HTTP 501); no fallback | project owner (explicit authorization) |
| 2026-12-21 | Version 1.2.0: caller-stable operationId/Idempotency-Key semantics; keyword-only default search; authenticated fixed service identity; read-only tenant/project-scoped operation receipt resolution; tombstone and receipt-integrity outcomes | project owner (explicit authorization) |
