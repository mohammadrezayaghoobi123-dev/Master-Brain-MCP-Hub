# Master Brain Runtime Snapshot and Conformance Baseline

**Record ID:** MB-RUNTIME-SNAPSHOT-20261201-01  
**Recorded:** 2026-12-01  
**Disposition:** `SNAPSHOT_LOCKED / CONFORMANCE_BLOCKED`  
**Scope:** WP-01 read-only source pin, architectural boundary and static contract baseline  
**Mutation boundary:** No Runtime source, database, deployment, secret, or Production resource was changed.

## 1. Immutable Runtime identity

| Field | Value |
|---|---|
| Repository | `https://github.com/Activi-AI/Master_Brain` |
| Reference | `refs/heads/main` at retrieval |
| Exact commit | `e3a238ce0dc56a0556cbbad84f9c25a196c3d8b8` |
| Ref check | GitHub compare `main...e3a238c` returned `identical` |
| Runtime package version | `1.0.0` |
| Node image | `node:20-alpine` |
| PostgreSQL image | `postgres:16-alpine` |
| API container port | `8080` |
| Compose host binding | `127.0.0.1:8080:8080` |

This commit is the locked source reference for this WP. It is not evidence that the currently deployed service runs this commit.

### 1.1 Primary file integrity manifest

The SHA-256 values were computed over the UTF-8 bytes returned by GitHub at the pinned commit. The SHA-256 implementation was checked against the standard `abc` test vector (`ba7816bf...`).

| Path | Git blob SHA-1 | SHA-256 | UTF-8 bytes |
|---|---|---|---:|
| `infra/src/index.js` | `a71179201b7f37dc997f26fd5522e0dcdf378f95` | `5042f3d9b7c382345fc00954b05b05952d720bdf0a950c893b14c6d22622af9f` | 8648 |
| `infra/package.json` | `3a8a11f2f2eae2dba18561c40b1458bfc0909df7` | `4e437c3a11107027ca3d69d74b7831fe7ec742efacef3a4ead589a7b664bd974` | 308 |
| `infra/Dockerfile` | `7a6924815acd6b3c4c2d0e168576eb69b3bebcff` | `9cce42fb4022c8ce55e9675d7e9c89d42ad65cd0454b4b64e978ebe92c72ca6f` | 298 |
| `infra/docker-compose.yml` | `5a6cb44658e36b783c6d01e919e59de8948233d1` | `5663f1f5b1fe0464c946dd94a067a871f4d9d00e675a75ead902e6391d5ee3c1` | 1083 |
| `infra/init.sql` | `5986259ca4c9078406868814a381504b4fc96fa2` | `2697fbf4818533218e4a31ff0b93a2a5d7a0c4e22b322dd45466006416d449d0` | 760 |
| `infra/src/swagger.json` | `2fa9a2f51b7b9c3f835e17a49038098a83af9005` | `e7c825e2798e52a848438eccc9b10fa040ab086794f99e175c6a2a65e0a2e3c0` | 11590 |

`infra/package-lock.json` and `infra/.env.example` were not present at this pinned path (GitHub contents lookup returned 404). Do not infer a lockfile or sample environment contract.

## 2. Runtime behavior extracted from source

The executable source `infra/src/index.js` prevails over Swagger on any conflict.

### 2.1 Routes and data

| Method / path | Behavior and actual fields |
|---|---|
| `GET /health` | Unauthenticated DB readiness query (`SELECT 1`); returns status, timestamp, version and DB status/latency |
| `POST /memory/append` | Auth middleware; accepts `type`, `content`, optional `tags[]`, `refs[]`; inserts row and returns HTTP 201 |
| `GET /memory/recent` | Auth middleware; supports `limit` (clamped 1–100) and optional `type`; returns DB rows |
| `GET /memory/search` | Auth middleware; supports `q`, `tag`, `limit`; text query is `ILIKE`, tag query uses array membership |
| `GET /memory/stats` | Auth middleware; returns `total`, `by_type`, `last_entry` |

The Runtime memory type allowlist is exactly:

`policy, decision, learning, code, error, fix, note, task`

The persistent row shape from `infra/init.sql` and append response is:

`id` (SERIAL integer), `type`, `content`, `tags[]`, `refs[]`, `created_at`.

The database table is `memory`. No `source`, `summary`, or `metadata` columns are declared.

### 2.2 Authentication behavior in source

The middleware reads `API_TOKEN`. When the request has no Authorization header and `API_TOKEN` is truthy, it returns 401. When `API_TOKEN` is falsy, the request proceeds unauthenticated. If a header exists, the code strips the literal `Bearer ` prefix and compares only when `API_TOKEN` is truthy.

**Security finding:** missing/empty `API_TOKEN` is fail-open. The Compose file maps `BRAIN_API_TOKEN` into `API_TOKEN`, but does not itself enforce that the interpolated value is non-empty. Deployed environment state is unknown.

### 2.3 Runtime build and dependency finding

`infra/src/index.js` requires:

- `express`
- `pg`
- `cors`
- `express-rate-limit`
- `pino`
- `pino-http`
- `swagger-ui-express`

`infra/package.json` declares only `express` and `pg`. The Dockerfile runs `npm install --omit=dev` and copies the source into the image.

**Static finding:** five modules required by the entry point are absent from the declared dependencies. A fresh container is therefore expected to fail during module loading (first missing module: `cors`). This is a source-derived startup blocker; a real Docker build/start was not run.

### 2.4 Persistence and idempotency

The append handler issues an ordinary SQL `INSERT` into `memory` and returns the inserted row. No receiver-side idempotency-key lookup, receipt table, deduplication transaction, or unique idempotency constraint appears in the pinned source/schema. The append operation must therefore be treated as non-idempotent for this Runtime snapshot.

There is no `DELETE /memory/...` route in the pinned source. A client header named `Idempotency-Key` cannot be treated as supported by this Runtime.

## 3. Hub baseline used for comparison

| Field | Value |
|---|---|
| Hub repository | `mohammadrezayaghoobi123-dev/Master-Brain-MCP-Hub` |
| Integration reference branch | `integration/pr5-current-pr17-pr24-2026-11-28` |
| Exact branch head | `20bb7c6b76e8fbf3ea67626019cdd823bf83dfe8` |
| Branch relation to `main` at inspection | 164 commits ahead, 0 behind |
| Hub client | `src/brain/client.ts`, blob `9f7fed6460bb45ad352fd321d3f23b860902fc3c` |
| Hub types | `src/types/index.ts`, blob `dcd83a4526a37f081abe235dacd2ec8076f92338` |
| Hub API contract | `CONTRACTS/api_contract.md`, blob `5e94924b82a6a042d299b95c429db81823cf1a03` |
| Hub data contract | `CONTRACTS/data_contract.md`, blob `be679dcaf9479140bad145334e72257ecb0cec87` |

The Hub branch calls `/api/brain/health`, `/api/brain/entries`, `/api/brain/search`, `/api/brain/stats`, and `/api/brain/recent`. Its default base URL is `http://localhost:3001`. Its declared `BrainEntry` expects a UUID string, `source`, ISO `timestamp`, and optional `summary/metadata`. Its type set is `decision, fix, learning, pattern, preference, config, error, context, conversation`.

## 4. Discrepancy register

| ID | Severity | Static status | Finding |
|---|---|---|---|
| D-01 | Critical | CONFIRMED | Hub uses `/api/brain/*`; Runtime exposes `/health` and `/memory/*`. These are different APIs. |
| D-02 | Critical | CONFIRMED | Hub expects UUID/string/source/timestamp/summary/metadata; Runtime stores integer id/created_at/type/content/tags/refs. Response validation rejects the Runtime row. |
| D-03 | High | CONFIRMED | Only four memory types overlap: `decision`, `fix`, `learning`, `error`. Four Runtime types and five Hub types are absent from the other side. |
| D-04 | High | CONFIRMED | Hub exposes semantic/hybrid search, tag arrays and richer filters; Runtime search is keyword `ILIKE` plus one optional tag. |
| D-05 | High | CONFIRMED | Hub stats expects `totalEntries/entriesByType/entriesBySource/lastUpdated/storageSize`; Runtime emits `total/by_type/last_entry`. |
| D-06 | High | CONFIRMED | Hub client contains a DELETE path; Runtime has no corresponding delete route. |
| D-07 | Critical | CONFIRMED | Hub emits `Idempotency-Key` in the newer client; pinned Runtime does not implement receiver-side idempotency. |
| D-08 | Critical | CONFIRMED | Runtime Docker dependency declaration omits five required runtime packages. |
| D-09 | Critical | CONFIRMED | Runtime auth middleware permits unauthenticated requests when `API_TOKEN` is empty/unset. Whether production is so configured is UNKNOWN. |
| D-10 | High | CONFIRMED | Runtime Compose exposes host port 8080 on loopback; Hub local default is port 3001. This proves a local-default mismatch, not deployed port identity. |
| D-11 | High | CONFIRMED | Health failure response includes `err.message` in an unauthenticated response; disclosure impact depends on the actual DB error contents. |
| D-12 | Critical | UNKNOWN | No deployed image/commit/config identity is available. The pinned source may differ from the live service. |
| D-13 | High | BLOCKED | An unauthenticated GET to the Swagger-listed production health URL failed TLS verification in the available fetch path. No TLS bypass, HTTP downgrade, credentials, or write calls were used. |

### 4.1 Test-methodology audit

The Hub's `tests/brain-client.test.ts` supplies mocked `fetch` responses that already have the Hub's expected UUID/field shape and asserts Hub-specific paths. `tests/brain-client-real-socket.test.ts` starts a local synthetic HTTP server and verifies transport behavior against that server. These are useful client/transport tests, but neither executes the pinned Brain Runtime or validates the Hub↔Runtime contract.

The checked-in CI workflow runs typecheck, unit tests, build, and npm audit across its Node matrix. That workflow does not provision this Runtime, its PostgreSQL database, or a pinned Runtime-backed integration test.

## 5. Verification matrix

| Gate | Status | Notes |
|---|---|---|
| Runtime exact commit | PASS | GitHub `main` compared identical to the exact SHA |
| Runtime primary file hashes | PASS | Six SHA-256 values and Git blob SHAs recorded above |
| Runtime route/schema extraction | PASS | Static extraction from pinned `index.js`, `init.sql`, Compose, package and Swagger |
| Hub↔Runtime contract conformance | FAIL | D-01 through D-07 |
| Runtime dependency completeness | FAIL | D-08 |
| Auth fail-closed implementation | FAIL | D-09 in pinned source; deployed configuration remains UNKNOWN |
| Runtime Docker build/start | NOT_RUN | No isolated container build performed |
| Hub tests against actual Runtime | NOT_RUN | Existing tests are mock/synthetic-server tests |
| Deployed Runtime identity | UNKNOWN | No deployment attestation or image/commit evidence |
| Live production health | BLOCKED | TLS fetch failed; no insecure fallback used |
| End-to-end idempotency | NOT_SUPPORTED_BY_PINNED_SOURCE | No receiver-side deduplication mechanism found |
| Production readiness | NOT_ESTABLISHED | Static blockers and deployment identity gap remain |

## 6. WP-01 stop decision and next gate

**WP-01 source pin and static baseline:** complete.  
**WP-01 progression:** WP-02 may begin on the isolated Hub branch, but no transport or tool changes are authorized by this snapshot alone.

WP-02 must define the Hub domain directly from the actual Runtime schema before transport changes. It must not silently serialize `source`, `summary`, or `metadata` into `content`, `tags`, or `refs`; unsupported types and capabilities must be rejected or explicitly deferred. Search mode must not be labelled semantic/hybrid when only keyword search is available.

The Runtime remains READ ONLY. Do not patch its upstream repository, call unverified endpoints, write to a shared/live database, send secrets over plain HTTP, or make production changes. No automatic append retry or exactly-once claim is permitted.

## 7. Rollback and change boundary

This record is documentation-only. Reverting its single Hub documentation commit restores the pre-WP-01 file tree. No Runtime or Production rollback is required.
