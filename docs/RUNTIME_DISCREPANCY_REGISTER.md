# Runtime Discrepancy Register

Baseline: Hub main e6f7d0828ab1fd8c23f2bcb01f7d585a36453d66 vs official Runtime snapshot e3a238ce0dc56a0556cbbad84f9c25a196c3d8b8  
Candidate comparison: Backend fork PR #1 head 45b120ab5040656cddafb445c34086d8164b4111  
Status vocabulary: CONFIRMED, DISPUTED, UNKNOWN, NOT_RUN, BLOCKED, PASS

| ID | Area | Hub main assumption/behavior | Pinned upstream Runtime behavior | State | Required work |
|---|---|---|---|---|---|
| RD-001 | Health route | GET /api/brain/health | GET /health | CONFIRMED | Keep endpoint mapping explicit |
| RD-002 | Append route | POST /api/brain/entries | POST /memory/append | CONFIRMED | ACL/Transport must target one selected Runtime |
| RD-003 | Recent route | GET /api/brain/recent | GET /memory/recent | CONFIRMED | Explicit response mapping |
| RD-004 | Search route | GET /api/brain/search | GET /memory/search | CONFIRMED | Explicit query mapping; no semantic claim |
| RD-005 | Stats route | GET /api/brain/stats | GET /memory/stats | CONFIRMED | Explicit response mapping |
| RD-006 | Delete | Hub calls DELETE /api/brain/entries/:id | No delete route exists in pinned source | CONFIRMED | Do not expose delete against upstream snapshot |
| RD-007 | Memory types | decision, fix, learning, pattern, preference, config, error, context, conversation | policy, decision, learning, code, error, fix, note, task | CONFIRMED | No implicit type coercion |
| RD-008 | Append DTO | Includes summary, source, metadata | Handler persists only type, content, tags, refs | CONFIRMED | Explicit field-loss policy or block unsupported fields |
| RD-009 | Entry identity | Hub type declares string UUID id | SQL uses SERIAL numeric ID | CONFIRMED | Separate domain ID from wire ID |
| RD-010 | Timestamp | Hub expects timestamp | Runtime returns created_at | CONFIRMED | Explicit response mapping |
| RD-011 | Search mode | Hub sends mode=semantic/keyword/hybrid, optional type/tags | Runtime accepts tag, q, limit; exact tag membership and content ILIKE substring | CONFIRMED | Remove unsupported modes from upstream-facing contract |
| RD-012 | Stats DTO | totalEntries, entriesByType, entriesBySource, lastUpdated, storageSize | total, by_type[{type,count,last_entry}] | CONFIRMED | Omit fields not supplied by Runtime |
| RD-013 | Idempotency | Hub branches #29/#30 use canonical full-request key | Official Runtime snapshot has no Idempotency-Key support or receipt table | CONFIRMED | Do not auto-retry ambiguous append against upstream |
| RD-014 | Auth | Hub contract labels Bearer as optional on trusted network | Runtime only enforces when API_TOKEN exists; absent API_TOKEN permits unauthenticated access; comparison is ordinary string comparison | CONFIRMED | Do not treat this snapshot as fail-closed |
| RD-015 | Health errors | Hub expects stable error object | Health failure exposes err.message under db.error | CONFIRMED | Record security limitation; no upstream edit under this mandate |
| RD-016 | Content limit | Hub save tool caps content at 10,000 chars | Runtime append allows 50,000 chars | CONFIRMED | Keep Hub-side conservative cap explicit |
| RD-017 | Tags/refs | Hub requires 1–10 tags and save tool does not expose refs | Runtime tags/refs default empty, max 20 each, each item max 255 chars | CONFIRMED | No silent truncation or field synthesis |
| RD-018 | CORS | Hub contract does not establish exact source behavior | Runtime defaults CORS_ORIGIN=* and methods GET/POST/PUT/DELETE | CONFIRMED | Deployment needs explicit origin decision |
| RD-019 | JSON request size | Hub does not assert Runtime size boundary | Runtime Express JSON parser limit is 1 MB | CONFIRMED | Include in request-size contract |
| RD-020 | Fork Runtime authority | Backend fork contains newer canonical BrainEntry API | Fork differs from official upstream snapshot and has separate repository role | DISPUTED | Explicit successor-authority decision required |
| RD-021 | Live target | Swagger lists a production server URL | No live deployment identity or ownership verified in this work package | UNKNOWN | No live probes or writes until target is pinned and authorized |
| RD-022 | Candidate data-store boundary | Hub canonical client uses /api/brain/* | Candidate stores canonical BrainEntry in brain_entries while legacy /memory/* reads/writes memory; no synchronization or cross-read path was observed in the inspected source | CONFIRMED implementation split; unified-visibility requirement UNKNOWN | Decide one canonical store and define non-lossy compatibility/migration |
| RD-023 | Candidate E2E pin | Hub PR #35 integration test | Current PR35 head 2cdd0c883b157214b985ddcb256264f0dc4f615d uses Backend PR1 head 45b120ab5040656cddafb445c34086d8164b4111; E2E run 46735554180 (job 142958327978) checked out that exact Backend SHA and passed 1 real-client test against disposable PostgreSQL 16. Hub CI run 46735554257 also passed | PASS for exact candidate commits only | Keep evidence bound to Hub 2cdd0... and Backend 45b120...; refresh after either changes. Prior PR35 head 224a80... / run 46731803407 is HISTORICAL |
| RD-024 | Candidate search semantics | Hub advertises semantic and hybrid modes | Candidate hybrid uses ILIKE, PostgreSQL full-text and tag matching; semantic explicitly returns HTTP 501; no vector/embedding retrieval was found in the inspected handler | CONFIRMED | Describe hybrid as lexical/full-text; do not claim semantic retrieval |
| RD-025 | Authorization boundary | PR29 records AUTH-2026-11-29-01 for Hub PR5/idempotency work | Authorization record explicitly excludes external Backend mutation and does not adopt the Runtime fork as canonical | CONFIRMED scope limitation; fork adoption DISPUTED | Require a separate explicit decision/authorization before Backend fork mutation or promotion |

## Global rule

A green CI run proves only the tested code and environment at the exact commit. It does not waive contract discrepancies, prove a deployed service, or authorize a migration/merge/release.
