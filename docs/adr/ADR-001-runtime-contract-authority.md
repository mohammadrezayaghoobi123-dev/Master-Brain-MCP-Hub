# ADR-001 — Runtime Contract Authority and Snapshot Lock

Status: ACCEPTED FOR WP-01 BASELINE; Runtime-fork adoption remains DISPUTED
Date: 2026-12-01

## Context

The Hub currently describes and calls /api/brain/* endpoints. The official Runtime reference at the pinned source commit implements /health and /memory/*. The recorded execution directive names Activi-AI/Master_Brain as the read-only Runtime authority and Master-Brain-MCP-Hub as the implementation target.

A separate user fork contains an evolving Backend PR #1 candidate with additional canonical BrainEntry and idempotency behavior. PR #35 tests the Hub against Backend candidate SHA 68d59c046c8fb5e6084fdc415ebc52de413d7581, while Backend PR #1 has since advanced to 45b120ab5040656cddafb445c34086d8164b4111. Those commits are not the same source snapshot. A successful child integration run therefore does not prove compatibility with the current PR #1 head or the original upstream Runtime.

## Decision

1. For WP-01 and contract extraction, the immutable Runtime reference is Activi-AI/Master_Brain at e3a238ce0dc56a0556cbbad84f9c25a196c3d8b8.
2. The Runtime snapshot manifest and hashes are immutable for this execution.
3. Runtime executable source prevails over Swagger. Every discrepancy must be recorded.
4. No Hub-facing path, field, type, status, auth behavior, or capability may be assumed from naming convention or the candidate fork.
5. The fork at mohammadrezayaghoobi123-dev/Master_Brain remains a separate candidate until an explicit, recorded decision adopts it as a successor Runtime reference. Neither PR #1 nor PR #35 implicitly changes that authority.
6. All changes in this WP are documentation-only in the Hub repository. No upstream Runtime, fork Runtime, staging, or production mutation is permitted.

## Consequences

- WP-02 must extract actual behavior from the pinned source.
- WP-03 must encode the extracted contract and explicit unknowns.
- Transport/tool implementation is blocked until WP-03 acceptance.
- A future adoption of the fork requires a new snapshot, exact hashes, contract diff, migration/compatibility assessment, and an explicit decision record.

## Rejected alternatives

- Treat Swagger or the existing Hub contract as authoritative without checking executable code.
- Treat a green CI run against a fork candidate as proof of conformance to the upstream Runtime.
- Float the reference to a branch name or silently advance the snapshot when upstream changes.
- Modify upstream Runtime to make the Hub pass.

## Review conditions

Revisit only when the project owner explicitly records whether the original upstream Runtime remains canonical or the fork candidate is adopted as its successor.
