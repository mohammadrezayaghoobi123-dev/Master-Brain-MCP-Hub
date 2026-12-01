# WP-01 Closeout — Architecture and Runtime Snapshot

Work package: WP-01
Repository: mohammadrezayaghoobi123-dev/Master-Brain-MCP-Hub
Base SHA: e6f7d0828ab1fd8c23f2bcb01f7d585a36453d66
Branch: docs/wp01-runtime-snapshot-20261201
Runtime snapshot: Activi-AI/Master_Brain@e3a238ce0dc56a0556cbbad84f9c25a196c3d8b8
Scope: documentation only

## Evidence captured

- Exact upstream HEAD SHA and five primary file SHA-256 values.
- Git blob IDs for each primary source file.
- Runtime package and PostgreSQL versions.
- API route/type/body/response behavior extracted from executable infra/src/index.js and infra/init.sql.
- Hub-main vs Runtime discrepancy register.
- Explicit separation of official upstream snapshot and the evolving user-fork Runtime candidate.

## Acceptance

| Criterion | Result |
|---|---|
| Architecture and logical flow documented | PASS |
| ADR-001 Runtime authority and immutable snapshot documented | PASS |
| ADR-002 search limitations documented | PASS |
| ADR-003 explicit Auto-Memory policy documented | PASS |
| SLO values honestly left NOT MEASURED / NOT SET | PASS |
| Snapshot SHA and hashes recorded | PASS |
| Runtime discrepancies recorded | PASS |
| Implementation code changed | NO |
| Upstream Runtime changed | NO |
| Database / staging / production changed | NO |

## Open decisions and blockers

1. The forked Backend candidate and original upstream Runtime have different contracts. Adoption of the fork as successor authority remains DISPUTED.
2. Hub main currently implements the legacy /api/brain/* contract and is not conformant to the official Runtime snapshot.
3. PR #35 E2E is pinned to Backend candidate SHA 68d59c..., while PR #1 currently points at 45b120...; the E2E proof must be refreshed against an explicitly adopted exact candidate.
4. PR29, PR30, PR35, and Backend PR1 are Draft and have no submitted review records as observed on 2026-12-01.
5. SLOs, live deployment identity, production DB state, and production conformance remain UNKNOWN/NOT MEASURED.
6. The current fork candidate separates legacy memory and canonical BrainEntry data into the memory and brain_entries tables; cross-surface visibility is not implemented in the inspected source.
7. Candidate hybrid search is lexical/full-text retrieval; semantic mode returns 501. No vector/embedding search is established.
8. The PR #35 E2E evidence pins 68d59c..., while current PR #1 head is 45b120...; the current head remains untested by that exact E2E run.

## Progression

WP-01 documentation acceptance is independent of Runtime adoption. WP-02 may begin only with the pinned upstream snapshot above and must keep the fork-candidate decision explicit. No Hub transport/tool code change is included in WP-01.

Review status: SELF-AUDIT ONLY — no independent reviewer evidence
Merge / Deployment: NOT PERFORMED
