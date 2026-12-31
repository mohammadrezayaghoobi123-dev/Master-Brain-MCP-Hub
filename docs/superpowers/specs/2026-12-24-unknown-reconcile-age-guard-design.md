# UNKNOWN Reconciliation Age Guard — Design

**Date:** 2026-12-24  
**Status:** Approved by the user's standing instruction to continue atomic root repairs; draft-only.

## Intent
Prevent the Hub from creating a permanent Backend terminalization fence while the original ambiguous write may still legitimately complete or while the configured minimum safety age has not elapsed.

## Goals
- Apply the persisted per-write `resolve_not_before` and caller `minAgeMs` guards to negative terminalization-fence reconciliation in both Memory and SQLite stores.
- Check eligibility before the irreversible Backend terminalization call.
- Preserve immediate acceptance of a positive read-only Backend receipt; a confirmed stored write must not wait for a negative-reconciliation age guard.
- Retain a second defensive age check inside `reconcileUnknown` so future internal callers cannot bypass the rule.
- Preserve UNKNOWN and audit state on every refusal or error.

## Non-goals
- No Backend API or schema changes.
- No change to the API contract version in this PR.
- No fence expiry, deletion, or garbage collection.
- No merge, deploy, secret, credential, Main, or Production changes.

## Approach
The CLI first calls the existing read-only `resolveOperation(operationId)`. If it returns a positive receipt, the CLI immediately reconciles that receipt against the exact local operation owner and content hash. If it returns observational `found:false`, the CLI asks the local store whether that exact UNKNOWN owner has passed both `resolve_not_before` and `minAgeMs`. Only an eligible row may proceed to `terminalizeOperation`. Backend terminalization remains the authoritative linearization point: if the original create wins between the read-only lookup and terminalization, Backend returns its positive receipt; otherwise it writes the permanent fence. The local store repeats the negative age guard when consuming a fence.

## Constraints
- Operation ID correlation and tenant identity checks remain mandatory.
- Positive receipt must match exact local content hash.
- Negative release requires validated terminalization fence and both time guards.
- Memory and SQLite behavior must be identical.
- Draft PR #97 remains stacked on PR #96.
