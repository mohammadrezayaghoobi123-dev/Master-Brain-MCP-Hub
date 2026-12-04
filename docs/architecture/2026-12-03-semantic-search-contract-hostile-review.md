# Semantic Search Contract Reconciliation — Hostile Evidence Review

**Date:** 2026-12-03  
**Scope:** Hub `mohammadrezayaghoobi123-dev/Master-Brain-MCP-Hub` against Backend `mohammadrezayaghoobi123-dev/Master_Brain`  
**Hub baseline:** `07c0a5c392a50fbd1b4adde93be033f406e76243`  
**Backend candidate:** `ca945d3333c623af300843ba78a71160d1c25388` (PR #19 stacked on PR #2)  
**Review class:** Internal hostile source/contract review; not independent external assurance  
**Disposition:** `DISPUTED — semantic capability is not implemented end-to-end`

## Executive finding

The MCP Hub publicly advertises `semantic` search in its Zod input schema, MCP tool schema, TypeScript client/result types, README and API contract. The exact integrated Backend candidate (PR #19 head, stacked on current PR #2) explicitly rejects `mode=semantic` with HTTP 501 and `SEMANTIC_SEARCH_UNAVAILABLE`. The current integration test asserts this rejection; it does not establish semantic search.

This is a real contract/capability mismatch, not a transient CI issue. The Hub's default `hybrid` mode is supported by the Backend candidate, but the existence of a `semantic` enum member must not be interpreted as a working vector/embedding search implementation.

## Exact source evidence

### MCP Hub — baseline `07c0a5c392a50fbd1b4adde93be033f406e76243`

| File | Blob SHA | Observed declaration |
|---|---|---|
| `src/tools/search.ts` | `eb7ca15ba2868535c2212f510f3f5cbd3235ad2f` | Zod enum accepts `semantic`, `keyword`, `hybrid`; MCP tool JSON schema advertises all three. Tool description says semantic search is available. |
| `src/brain/client.ts` | `847199aa1f0c623749227e5ecb1c4b2132e5d6f2` | `BrainClient.search` accepts all three mode strings and forwards the selected mode to `/api/brain/search`. |
| `src/types/index.ts` | `dcd83a4526a37f081abe235dacd2ec8076f92338` | `SearchResult.mode` includes `semantic`. |
| `CONTRACTS/api_contract.md` | `dc6013c1bd578cfd9a93aaac0c9664792c590377` | HTTP API contract documents `semantic|keyword|hybrid`. |
| `README.md` | `ff87cd81242b0fb04db7fbee13b24c60721118ec` | `brain_search` is described as supporting hybrid / semantic / keyword search. |

### Master Brain Backend — candidate `ca945d3333c623af300843ba78a71160d1c25388`

| File | Blob SHA | Observed behavior |
|---|---|---|
| `infra/src/index.js` | `2af03c436e04f9a522abd81d06e7ad79eeb976b5` | Search route returns HTTP 501 `SEMANTIC_SEARCH_UNAVAILABLE` when `mode=semantic`; accepted modes are only `keyword` and `hybrid`. |
| `infra/test/runtime.integration.test.js` | `73b8d66e9b011e754af327c1a1a967d2804fa3b7` | Runtime integration test sends `mode=semantic` and explicitly asserts status 501. This is negative evidence against current semantic availability. |

## Hostile interpretation

1. **Schema presence is not runtime capability.** A Zod enum, JSON schema, TypeScript union or README statement does not implement embeddings, vector retrieval, ranking, or semantic relevance.
2. **The adapter forwards the unsupported request.** `BrainClient.search` passes the mode to the Backend; it does not translate or provide a semantic fallback.
3. **The Backend rejection is intentional and tested.** The 501 is explicit, and the integration suite protects that behavior. Removing or weakening this test would conceal the mismatch rather than repair it.
4. **Hybrid is not proof of semantic search.** The Hub↔Backend integration test exercising `hybrid` does not prove a vector/embedding path. Do not label hybrid as semantic unless its actual retrieval algorithm and evaluation support that claim.
5. **No silent fallback is safe.** Silently converting `semantic` to `hybrid` or `keyword` would misrepresent requested behavior and corrupt evaluation/telemetry.

## Resolution options — decision required

### Option A — Honest capability narrowing (recommended for the current release)

Remove `semantic` from the Hub's accepted mode enum, tool schema, client type, result type and user-facing docs until the Backend implements it. Keep `keyword` and `hybrid`. Add contract tests that fail if the Hub re-advertises unsupported modes.

- Advantages: smallest truthful integration surface; no invented capability; no backend migration or vector service dependency.
- Risks: a breaking change for callers that currently submit `semantic`; versioning/deprecation and error behavior must be decided.
- Required approval: explicit owner approval to narrow the published Hub/API contract and determine versioning.

### Option B — Implement semantic search in the Backend

Design and implement an actual embedding/vector retrieval path, including model/provider selection, embedding lifecycle, schema/index migration, backfill, failure behavior, tenant boundaries, latency/cost limits, ranking evaluation, observability and rollback. Then add end-to-end Hub↔Backend tests using a deterministic embedding fixture and relevance acceptance dataset.

- Advantages: preserves the advertised capability if the product genuinely requires it.
- Risks: materially larger architectural and operational scope; new data lifecycle and infrastructure dependencies; tenant isolation is not yet established.
- Required approval: explicit product/architecture approval for embedding provider, storage/index, data retention, cost budget, migration and quality acceptance thresholds.

### Option C — Keep the public enum but fail fast in the Hub

The Hub could reject `semantic` locally with a stable `UNSUPPORTED_CAPABILITY` error before making an HTTP request. This prevents a misleading remote 501 but leaves the public schema advertising an unavailable mode, so it is only a temporary compatibility bridge, not full contract reconciliation.

- Required approval: explicit owner approval for the Hub runtime behavior and public error contract.

## Acceptance tests required for any resolution

- Contract parity test: Hub-advertised modes are a subset of Backend-supported modes for the pinned Backend revision.
- Negative test: unsupported modes are rejected deterministically and do not silently fall back.
- Positive test: every advertised mode has at least one real end-to-end Hub client test against the exact Backend commit.
- If Option B: deterministic semantic relevance fixtures, top-k quality metrics, embedding outage behavior, backfill/retry/idempotency tests, latency/cost budgets, and migration rollback proof.
- Record exact source SHAs, backend commit pin, test run IDs and outcomes in both repositories.

## Safety and authorization

- This document changes evidence only. No Hub runtime source, Backend runtime source, API contract, schema, migration, credentials, or deployment was changed.
- No semantic capability is approved or claimed by this review.
- No silent fallback is authorized.
- No merge, staging deployment, production deployment, or production mutation is authorized.
- Identity/tenant isolation remains NOT ESTABLISHED; any semantic implementation must be designed not to create cross-tenant retrieval leakage.

## Final disposition

`semantic` search: **DISPUTED / NOT ESTABLISHED**.  
`keyword` and `hybrid`: supported by the inspected Backend candidate contract; end-to-end Hub integration for `hybrid` was previously exercised successfully.  
Contract reconciliation: **BLOCKED_PENDING_OWNER_DECISION**.

Until the owner selects and approves Option A, B or C, preserve the current frozen runtime/API contracts and keep this discrepancy visible.