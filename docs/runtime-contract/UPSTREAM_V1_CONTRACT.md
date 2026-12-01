# Upstream Runtime v1 — Executable Contract Extraction

Snapshot: MB-RUNTIME-ACTIVI-AI-20261201-01  
Repository: Activi-AI/Master_Brain  
Commit: e3a238ce0dc56a0556cbbad84f9c25a196c3d8b8  
Primary executable file: infra/src/index.js (SHA-256 5042f3d9b7c382345fc00954b05b05952d720bdf0a950c893b14c6d22622af9f; Git blob a71179201b7f37dc997f26fd5522e0dcdf378f95)

This document records behavior extracted from the pinned source. It is not a claim that the deployed service matches this commit. Source locations are 1-based line numbers in the pinned file.

## 1. Route matrix

| Method / route | Authentication | Request / query | Success response | Source |
|---|---|---|---|---|
| GET /health | Public; no auth or rate limit | No parameters | 200 health object after SELECT 1; 500 health object when DB probe fails | index.js:114-135 |
| POST /memory/append | Conditional auth middleware | JSON: type, content, tags?, refs? | 201 inserted legacy memory row | index.js:137-183 |
| GET /memory/recent | Conditional auth middleware | limit? (default 10, clamp 1-100), type? | Array of rows ordered newest first | index.js:186-216 |
| GET /memory/search | Conditional auth middleware | tag?, q?, limit? (default 20, clamp 1-100) | Array of rows ordered newest first | index.js:218-256 |
| GET /memory/stats | Conditional auth middleware | No parameters | { total, by_type[] } | index.js:258-294 |

No DELETE route, canonical /api/brain/* route, semantic-search route, or idempotency protocol exists in this snapshot. Unknown routes return JSON 404.

## 2. Append contract

### Request

- type: required string, length 1-50, must be one of policy, decision, learning, code, error, fix, note, task.
- content: required string, length 1-50000.
- tags: optional; defaults to empty array; maximum 20 items; each item must be a string of at most 255 characters. Empty strings are not rejected by validateArray.
- refs: optional; defaults to empty array; maximum 20 items; each item must be a string of at most 255 characters. Empty strings are not rejected.
- Unknown fields are not explicitly rejected by the handler; only type/content/tags/refs are destructured and persisted.
- There is no Idempotency-Key handling on this route.

### Response and side effect

The SQL inserts one row into memory and returns id, type, content, tags, refs, created_at. The ID is SERIAL-backed numeric. The SQL statement is one INSERT; no receiver-side deduplication receipt or replay transaction is present in this snapshot.

### Error outcomes

- 400 for invalid type, content, tags, or refs.
- 401 only when API_TOKEN is configured and the request is missing/invalid under the implemented middleware.
- 429 when the /memory rate limiter rejects the request.
- 500 for caught database/handler failures.
- Ambiguous network outcome after dispatch cannot be resolved by this Runtime contract. Automatic retry is not safe.

Source: index.js:61-89, 137-183; init.sql:2-10.

## 3. Read contracts

### GET /memory/recent

- limit is parsed with parseInt, defaults to 10 on a falsy/NaN result, then clamps to [1,100].
- Optional type is validated against the eight Runtime types.
- Query selects all columns from memory, ordered by created_at DESC.
- Returns raw rows; therefore the response includes legacy columns such as numeric id, refs, created_at, and updated_at.

Source: index.js:186-216.

### GET /memory/search

- tag, when present, must be a string no longer than 255 characters.
- q, when present, must be a string no longer than 500 characters.
- limit defaults to 20 and clamps to [1,100].
- tag uses exact array membership: parameter = ANY(tags).
- q uses case-insensitive substring matching on content through ILIKE.
- When tag and q are both supplied, both conditions apply (AND).
- With neither filter, the route returns the newest rows up to limit.
- There is no mode parameter, ranking score, embedding lookup, or semantic behavior.

Source: index.js:218-256.

### GET /memory/stats

Returns:
- total: integer count of all memory rows.
- by_type: rows with type, integer count, and last_entry timestamp, ordered by count descending.

It does not expose entriesBySource or storageSize.

Source: index.js:258-294.

## 4. Shared HTTP and security behavior

- JSON parser limit: 1 MB; parser is mounted before the rate limiter (index.js:31-44).
- Rate limiter: applies to /memory; default window 60000 ms and default max 100 requests; configurable through RATE_LIMIT_WINDOW_MS and RATE_LIMIT_MAX (index.js:36-44).
- CORS: default origin '*' when CORS_ORIGIN is unset; methods GET, POST, PUT, DELETE; allowed headers Content-Type and Authorization (index.js:18-28).
- Request logging: pino-http is mounted without a custom redaction serializer in this snapshot (index.js:8-32).
- Database pool: DATABASE_URL; max defaults to 10; idle timeout 30000 ms; connection timeout 2000 ms (index.js:47-56).
- Authentication: if API_TOKEN is absent, a missing Authorization header is allowed. When API_TOKEN exists, missing Authorization is rejected. Token parsing uses string replacement of 'Bearer ' and equality comparison; it is not constant-time (index.js:58-110).
- Health is unauthenticated and returns raw err.message in db.error on failure (index.js:114-135).
- Unhandled errors are logged and returned as generic Internal server error (index.js:277-294).

These are source facts, not an assertion that the deployment exposes them safely.

## 5. Database contract

Schema source: infra/init.sql (SHA-256 2697fbf4818533218e4a31ff0b93a2a5d7a0c4e22b322dd45466006416d449d0; Git blob 5986259ca4c9078406868814a381504b4fc96fa2).

Table: memory

| Column | SQL type / default | Notes |
|---|---|---|
| id | SERIAL PRIMARY KEY | Numeric identity |
| type | VARCHAR(50) NOT NULL | No CHECK constraint on type |
| content | TEXT NOT NULL | No DB-level length check |
| tags | TEXT[] DEFAULT '{}' | GIN indexed |
| refs | TEXT[] DEFAULT '{}' | No foreign key |
| created_at | TIMESTAMP WITH TIME ZONE DEFAULT NOW() | Creation time |
| updated_at | TIMESTAMP WITH TIME ZONE DEFAULT NOW() | No update trigger observed |

Indexes: GIN(tags), type, created_at DESC.

init.sql also contains an unconditional policy seed INSERT. Re-running that SQL manually against a populated database may duplicate the seed; do not treat it as an idempotent application migration.

Source: init.sql:2-19.

## 6. Deployment composition

- PostgreSQL image: postgres:16-alpine.
- API container maps 127.0.0.1:8080 to container 8080.
- PostgreSQL 5432 is exposed to the Compose network, not published as a host port.
- API environment: DATABASE_URL, API_TOKEN from BRAIN_API_TOKEN, NODE_ENV=production.
- DB password supplied by BRAIN_DB_PASSWORD.
- Compose healthcheck uses GET /health.

Source: docker-compose.yml:1-45.

## 7. Explicit non-capabilities and unknowns

| Capability / claim | State | Reason |
|---|---|---|
| Receiver-side idempotency | NOT IMPLEMENTED | No Idempotency-Key handler or receipt table in pinned source/schema |
| Delete memory | NOT IMPLEMENTED | No delete route in executable source |
| Semantic/vector search | NOT IMPLEMENTED | Only tag and ILIKE text filters |
| Tenant/principal-scoped records | NOT IMPLEMENTED IN CONTRACT | No tenant/principal field or scope in shown schema/query |
| Production deployment matches this commit | UNKNOWN | No live deployment identity or health probe performed |
| Production schema/migrations match init.sql | UNKNOWN | No production DB inspection |
| Retry after append timeout is safe | NOT SAFE / UNPROVEN | No receiver idempotency semantics |
| Durability/backup/restore objectives | UNKNOWN | Compose volume alone is not backup evidence |

## 8. Source precedence

If Swagger differs from executable behavior, executable source prevails for this snapshot. A discrepancy must be recorded; no client adapter may infer a missing capability from a Swagger description alone.
