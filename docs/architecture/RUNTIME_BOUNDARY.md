# Runtime Boundary and Integration Architecture

**Status:** Proposed target boundary; current implementation remains non-conformant.  
**Source baseline:** `Activi-AI/Master_Brain@e3a238ce0dc56a0556cbbad84f9c25a196c3d8b8`  
**Hub baseline:** `20bb7c6b76e8fbf3ea67626019cdd823bf83dfe8`

## System boundary

The Master Brain Runtime is the source of truth for persisted memory and its HTTP contract. The MCP Hub is a client/adapter and must not redefine Runtime persistence semantics.

```text
AI client / agent
       |
       | MCP tools (save, recent, search, stats, health, observe)
       v
Master Brain MCP Hub
  - input validation
  - explicit Auto-Memory orchestration
  - local dedup/UNKNOWN quarantine (Hub-local only)
  - HTTP client and response validation
       |
       | HTTPS / authenticated HTTP API
       v
Master Brain Runtime
  - API auth
  - request validation
  - PostgreSQL persistence
  - Runtime-defined routes and response contract
       |
       v
PostgreSQL memory table
```

## Boundary invariants

1. Runtime identity must be pinned to an immutable commit and deployment image digest before conformance is claimed.
2. Runtime code and DB schema are authoritative for actual route, field, enum, persistence and error semantics. Swagger is secondary.
3. Hub-local deduplication is not receiver-side idempotency. The Hub must not claim end-to-end exactly-once behavior without a proven atomic receiver protocol.
4. Unknown write outcomes remain quarantined. No automatic retry follows timeout, reset, malformed response or any ambiguous dispatch.
5. The Hub must reject unsupported Runtime types/features instead of silently coercing them.
6. No schema/API change is made to upstream Runtime without explicit separate authorization and a compatibility/migration plan.
7. Production remains unchanged until source-bound tests, independent review, deployment identity, rollback and operational gates pass.

## Current static contract

The pinned Runtime currently exposes `GET /health`, `POST /memory/append`, `GET /memory/recent`, `GET /memory/search`, and `GET /memory/stats`. Its persistent row is `id/type/content/tags/refs/created_at`; the Runtime memory enum is `policy/decision/learning/code/error/fix/note/task`.

The current Hub client and Hub contracts describe a different API and richer domain. See `docs/runtime-snapshot/MB-RUNTIME-SNAPSHOT-20261201-01.md` for the immutable evidence manifest and discrepancy register.

## Target implementation sequence

### WP-02 — Domain and contract reconciliation
- Introduce an explicit Runtime DTO matching the pinned source.
- Define a deliberate mapping from Hub concepts to Runtime fields, with loss analysis.
- Do not map source/summary/metadata into content/tags/refs without an explicit, reversible and documented policy.
- Mark unsupported types, semantic search, source statistics and delete as unsupported until a real Runtime implementation is proven.
- Update Zod schemas and MCP tool descriptions to advertise only actual supported behavior.

### WP-03 — Transport and security hardening
- Enforce HTTPS for non-loopback deployments.
- Require non-empty API token at Runtime startup; fail closed if missing.
- Parse Authorization strictly as a Bearer scheme.
- Redact Authorization and sensitive headers from request logs.
- Avoid exposing raw database error messages from unauthenticated health responses.
- Configure CORS by explicit allowlist; do not default to wildcard for authenticated API.
- Pin Node base image and dependency lockfile; use `npm ci`.
- Ensure all imported runtime dependencies are declared and locked.

### WP-04 — Runtime-backed verification
- Build and run the pinned Runtime plus PostgreSQL in an isolated ephemeral environment.
- Verify health against a real DB connection.
- Verify append, response shape, read-after-write, recent, search, stats and invalid inputs.
- Verify auth absent/wrong/correct, empty token startup failure, rate limiting, error redaction and DB-unavailable behavior.
- Verify repeated append semantics; expect duplicate rows unless receiver idempotency is implemented and transactionally proven.
- Bind every test result to exact Runtime commit, image digest, Node/npm/Postgres versions and schema hash.

### WP-05 — Hub integration and safety
- Run Hub contract tests against that real Runtime fixture, not only mocked Fetch.
- Validate every mapping and unsupported operation.
- Keep ambiguous write outcomes UNKNOWN and do not auto-retry.
- Keep fixture evidence separate from production evidence.
- Require independent hostile review before any deployment.

## Explicit non-goals for current work
- No upstream Runtime modification.
- No Production deployment.
- No live/shared database write.
- No inferred endpoint aliases.
- No implicit type/field coercion.
