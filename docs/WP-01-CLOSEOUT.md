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
- Current GitHub evidence: PR35 head 2cdd0c883b157214b985ddcb256264f0dc4f615d tests Backend PR1 head 45b120ab5040656cddafb445c34086d8164b4111; E2E run 46735554180 (job 142958327978) passed 1 real-client test on disposable PostgreSQL 16. Hub CI run 46735554257 passed. Previous head 224a80... / run 46731803407 is historical.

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
| PR35 evidence corrected to exact current candidate SHA | PASS |
| Project-wide live PR census and current OpenClaw read-only probes recorded | PASS | docs/operations/PROJECT_WIDE_LIVE_AUDIT_2026-12-02.md |
| Implementation code changed | NO |
| Upstream Runtime changed | NO |
| Database / staging / production changed | NO |

## Open decisions and blockers

1. The forked Backend candidate and original upstream Runtime have different contracts. Adoption of the fork as successor authority remains DISPUTED.
2. Hub main implements the /api/brain/* contract and is not conformant to the official upstream /memory/* snapshot.
3. PR35's current integration workflow pins Backend PR1 head 45b120... and Hub PR35 head 2cdd0c883b157214b985ddcb256264f0dc4f615d; run 46735554180 passed 1 real-client test on disposable PostgreSQL 16. The earlier 224a80... / 46731803407 run is historical.
4. PR29 authorization AUTH-2026-11-29-01 covers the specified Hub PR5/idempotency work and explicitly excludes external Backend mutation; it does not, by itself, adopt the fork as canonical.
5. The candidate maintains separate memory and brain_entries tables without observed cross-surface synchronization. Unified visibility remains unresolved.
6. PR29, PR30, PR35, and Backend PR1 remain Draft and have no submitted review records at the last observed review query.
7. SLOs, live deployment identity, production DB state, and production conformance remain UNKNOWN/NOT MEASURED.

## Progression

WP-01 documentation acceptance is independent of Runtime adoption. WP-02 source contract extraction and domain lattice are recorded separately. WP-03 must not start Runtime-facing implementation until the target authority and non-lossy compatibility policy are accepted.

Review status: SELF-AUDIT ONLY — no independent reviewer evidence  
Merge / Deployment: NOT PERFORMED
