# Runtime Discrepancy Register

Baseline: Hub main e6f7d0828ab1fd8c23f2bcb01f7d585a36453d66 vs official Runtime snapshot e3a238ce0dc56a0556cbbad84f9c25a196c3d8b8
Status vocabulary: CONFIRMED, DISPUTED, UNKNOWN, NOT_RUN, BLOCKED

| ID | Area | Hub main assumption/behavior | Pinned Runtime behavior | State | Required work |
|---|---|---|---|---|---|
| RD-001 | Health route | GET /api/brain/health | GET /health | CONFIRMED | WP-02/03 extraction and explicit compatibility decision |
| RD-002 | Append route | POST /api/brain/entries | POST /memory/append | CONFIRMED | WP-02/03 |
| RD-003 | Recent route | GET /api/brain/recent | GET /memory/recent | CONFIRMED | WP-02/03 |
| RD-004 | Search route | GET /api/brain/search | GET /memory/search | CONFIRMED | WP-02/03 |
| RD-005 | Stats route | GET /api/brain/stats | GET /memory/stats | CONFIRMED | WP-02/03 |
| RD-006 | Delete | Hub calls DELETE /api/brain/entries/:id | No delete route exists in pinned source | CONFIRMED | Do not expose Runtime delete as supported |
| RD-007 | Memory types | decision, fix, learning, pattern, preference, config, error, context, conversation | policy, decision, learning, code, error, fix, note, task | CONFIRMED | Build exact type lattice; reject or hold unsupported mappings |
| RD-008 | Append DTO | Includes summary, source, metadata | Handler persists only type, content, tags, refs | CONFIRMED | Explicit ACL mapping and loss policy; do not silently claim persistence |
| RD-009 | Entry identity | Hub type declares string UUID id | SQL uses SERIAL numeric ID | CONFIRMED | Change domain wire type only after contract approval |
| RD-010 | Timestamp | Hub expects timestamp | Runtime returns created_at | CONFIRMED | Explicit response mapping |
| RD-011 | Search mode | Hub sends mode=semantic/keyword/hybrid, optional type/tags | Runtime accepts tag, q, limit; substring ILIKE and exact tag membership | CONFIRMED | Remove unsupported modes from Runtime-facing contract; no fake semantics |
| RD-012 | Stats DTO | totalEntries, entriesByType, entriesBySource, lastUpdated, storageSize | total, by_type[{type,count,last_entry}] | CONFIRMED | Explicit response mapping; omit unprovided fields |
| RD-013 | Idempotency | Hub branches #29/#30 use canonical full-request key | Official Runtime snapshot has no idempotency receipt or Idempotency-Key behavior | CONFIRMED | Keep retry blocked against this snapshot |
| RD-014 | Auth | Hub contract labels Bearer as optional on trusted network | Runtime only enforces when API_TOKEN exists; missing API_TOKEN allows unauthenticated access; comparison is not constant-time | CONFIRMED | Do not infer safety from optional Bearer; security finding requires successor Runtime or network control decision |
| RD-015 | Health errors | Hub expects stable error object | Runtime returns raw err.message under db.error on health failure | CONFIRMED | Security discrepancy; no upstream edit under this mandate |
| RD-016 | Content limit | Hub save tool caps content at 10,000 chars | Runtime append allows 50,000 chars | CONFIRMED | Align boundary without increasing risk; preserve clear limits |
| RD-017 | Tags/refs | Hub requires 1–10 tags and has no refs field in save tool | Runtime tags/refs optional, max 20 each; each max 255 chars | CONFIRMED | Domain and tool input mapping |
| RD-018 | CORS | Hub contract does not establish exact source behavior | Runtime defaults CORS_ORIGIN=* and methods GET/POST/PUT/DELETE | CONFIRMED | Document deployment risk; don't assume restrictive browser policy |
| RD-019 | JSON request size | Hub does not assert Runtime size boundary | Runtime Express JSON parser limit is 1 MB | CONFIRMED | Record boundary and test error behavior in pinned runtime harness |
| RD-020 | Fork Runtime candidate | Hub PR #35 tests Backend candidate SHA 68d59c...; Backend PR #1 currently at 45b120... | Candidate differs from official upstream snapshot | DISPUTED | Explicitly decide whether/when fork is adopted as successor; rerun E2E on exact latest pin |
| RD-021 | Live target | PR body references production server URL in Swagger | No deployment identity/ownership was verified in this WP | UNKNOWN | Do not run live probes or writes until target is pinned and authorized |

| RD-022 | Data-store boundary | Hub canonical client uses /api/brain/* | Candidate stores canonical BrainEntry in brain_entries while legacy /memory/* reads/writes memory; no synchronization or cross-read path was observed | CONFIRMED implementation split; unified-visibility requirement UNKNOWN | Define canonical store, migration/dual-write/read bridge, and reconciliation before adoption |
| RD-023 | Candidate E2E pin | PR #35 integration workflow pins Backend SHA 68d59c046c8fb5e6084fdc415ebc52de413d7581 | Current Backend PR #1 head is 45b120ab5040656cddafb445c34086d8164b4111 | CONFIRMED stale evidence relative to current head | Rerun PR #35 against the exact adopted candidate SHA |
| RD-024 | Search semantics | Hub advertises semantic and hybrid modes; default mode is hybrid | Candidate hybrid uses ILIKE, PostgreSQL full-text and tag matching; semantic explicitly returns HTTP 501; no vector/embedding retrieval was found in the inspected handler | CONFIRMED | Describe hybrid as lexical/full-text unless a separately evaluated semantic engine is approved |

## Global rule

A green CI run proves only the tested code and environment at the exact commit. It does not waive contract discrepancies, prove a deployed service, or authorize a migration/merge/release.
