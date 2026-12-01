# ADR-001 — Runtime Contract Authority and Snapshot Lock

Status: ACCEPTED FOR WP-01 BASELINE; Runtime-fork adoption remains DISPUTED  
Date: 2026-12-01; evidence refreshed 2026-12-01

## Context

The Hub implementation target is Master-Brain-MCP-Hub. The formal Runtime reference is Activi-AI/Master_Brain, read-only, pinned at commit e3a238ce0dc56a0556cbbad84f9c25a196c3d8b8. Its executable API implements /health and /memory/*.

A separate user fork, mohammadrezayaghoobi123-dev/Master_Brain, contains Backend PR #1 with an additional canonical BrainEntry API and idempotency implementation. It preserves the legacy /memory/* routes but adds /api/brain/* endpoints and a separate brain_entries table.

The Hub PR29 authorization record AUTH-2026-11-29-01 authorizes the specified Hub PR5 dependent-chain work, including full-request idempotency specification/client changes. That same record explicitly excludes external Backend mutation. It does not by itself adopt the Runtime fork as the canonical Runtime authority or authorize mutations to that separate Backend repository.

## Updated integration evidence

The earlier PR35 body and PR30 body cited Backend candidate SHA 68d59c... and Hub test head 14dbb6.... That evidence was superseded.

The latest observed state is:
- Backend PR #1 head: 45b120ab5040656cddafb445c34086d8164b4111.
- Hub PR #35 head: 224a80d8a65e1e4142451dc1fcd37bba060d6b06.
- PR35 workflow file at that head pins Backend SHA 45b120... and verifies the checkout.
- Integration run 46731803407 succeeded; its job log records the exact Backend SHA and one real Hub-client integration test passed against disposable PostgreSQL 16.
- Hub CI run 46731803434 succeeded on Node 22/24/26 with typecheck, unit tests, build, and dependency audit.
- PR35 and PR30 descriptions have been corrected to these evidence references.

This establishes candidate-to-candidate integration for those exact commits and the disposable CI environment. It does not change the official read-only Runtime authority, prove a deployed Backend, or authorize Backend mutation.

## Decision

1. For upstream contract extraction, the immutable Runtime reference remains Activi-AI/Master_Brain at e3a238ce0dc56a0556cbbad84f9c25a196c3d8b8.
2. Runtime snapshot manifest and hashes are immutable for this execution.
3. Executable Runtime source prevails over Swagger. Every discrepancy must be recorded.
4. No Hub-facing path, field, type, status, auth behavior, or capability may be inferred from naming convention or a candidate fork.
5. The user fork remains a separate candidate until an explicit, recorded decision adopts it as a successor Runtime reference and resolves the separate-store architecture.
6. The current candidate E2E proof is valid only for Backend SHA 45b120... and Hub PR35 SHA 224a80... in disposable CI.
7. All work in this documentation package is confined to the Hub repository. No upstream Runtime, fork Runtime, staging, production, or database mutation is permitted.

## Consequences

- WP-02 extracts the pinned upstream contract and the exact Hub domain differences.
- WP-03 must encode the extracted contract and explicit unknowns.
- Transport/tool implementation against the upstream Runtime is blocked until the project selects the intended Runtime target and accepts the compatibility/loss policy.
- Adoption of the fork requires a new snapshot, exact hashes, contract diff, data-store convergence decision, migration/compatibility assessment, independent review, and explicit authorization.

## Rejected alternatives

- Treat Swagger or the existing Hub contract as authoritative without checking executable code.
- Treat a green CI run against a fork candidate as proof of upstream conformance.
- Treat AUTH-2026-11-29-01 as permission to mutate the separate Backend repository; its text excludes that scope.
- Float the reference to a branch name or silently advance the snapshot.
- Modify upstream Runtime to make the Hub pass.

## Review conditions

Revisit only when the project owner explicitly records whether the original upstream Runtime remains canonical or the fork candidate is adopted as its successor, and approves a single-source-of-truth data model.
