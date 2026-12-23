# Backend Terminalization Consumption — Design

**Date:** 2026-12-23  
**Status:** Approved for implementation; draft-only integration.

## Intent

Connect the Hub's persistent Auto-Memory quarantine to the Backend's atomic operation-terminalization endpoint. A read-only `found:false` result is observational and must never release an ambiguous local write. A Backend terminalization fence, scoped to the authenticated tenant/project and exact operation ID, is the only negative proof accepted by the Hub.

## Goals

- Consume `POST /api/brain/operations/terminalize` through the authenticated BrainClient.
- Accept either a verified positive receipt or a verified terminalization fence.
- On a verified fence, remove only the matching local UNKNOWN owner and append an immutable local audit record containing the exact operation ID, Backend fence ID, and timestamp in the same SQLite transaction.
- Preserve UNKNOWN on transport errors, malformed responses, missing evidence, tenant mismatch, receipt/content-hash mismatch, and local audit persistence failure.
- Keep Memory and SQLite store semantics aligned.
- Keep manual hash-prefix `NOT_STORED` resolution disabled; only operation-ID-bound Backend reconciliation can authorize it.

## Non-goals and anti-goals

- No changes to Master Brain Main or Production.
- No merge, deploy, secret, credential, or environment changes.
- No change to Backend's already-drafted endpoint implementation in this Hub PR.
- No release based on elapsed time or the read-only `/resolve` endpoint.
- No automatic retry with a new operation ID after an ambiguous write.

## Approved approach

1. Keep the Backend terminalization endpoint in its separate Backend PR (#12).
2. Add a strict Hub client method that validates the positive receipt or negative fence response.
3. Extend the local store reconciliation contract so a negative result is accepted only with `terminalized: true`, a UUID fence ID, and a valid ISO timestamp.
4. Persist fence provenance in additive SQLite audit columns and append it atomically with removing the matching UNKNOWN row.
5. Switch the operator reconciliation command from read-only resolve to terminalize; retain fail-closed behavior for every incomplete or invalid response.

A manual-only escape hatch was rejected because it cannot independently prove the Backend operation ID was fenced. A Hub-only timeout rule was rejected because time does not prevent a delayed create from committing.

## Constraints

- Operation ID must remain the exact persisted Auto-Memory operation ID.
- Backend authentication and tenant identity verification remain mandatory before local reconciliation.
- Positive receipts must match the quarantined content hash.
- Terminalization evidence must be validated before any local mutation.
- SQLite mutation, audit append, and UNKNOWN removal must be one `BEGIN IMMEDIATE` transaction.
- Draft PR only; stack on Hub PR #95, which itself is based on PR #93. Backend dependency remains Draft PR #12 stacked on PR #11.


## Defense-in-depth: response-to-operation correlation (2026-12-23)
Both terminalization response variants echo the exact request `operationId`. Hub validates exact equality before parsing/consuming either positive receipt or negative fence. This guards against stale, misrouted, replayed, or incorrectly associated responses at the client protocol boundary. It does not replace Backend authenticated tenant/project scoping or the local exact-owner check.

## Local-store correlation boundary (2026-12-23)
The `DedupStore.reconcileUnknown(operationId, receipt, options)` boundary independently requires the receipt's `operationId` to equal the exact UNKNOWN owner's operation ID for both positive receipts and terminalization fences. Observational `found:false` values remain non-authorizing and need not carry an operation ID. This prevents future internal callers from bypassing the BrainClient's response-correlation check.
