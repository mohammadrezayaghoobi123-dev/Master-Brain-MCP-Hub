# UNKNOWN Reconciliation Age Guard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prevent premature permanent Backend fences while preserving immediate reconciliation of confirmed positive receipts.

**Architecture:** Add a read-only eligibility check to the DedupStore contract, enforce the same age guard again when consuming a negative terminalization fence, and change the CLI to check read-only receipts before deciding whether a negative fence may be created.

**Tech Stack:** TypeScript, Vitest, better-sqlite3, GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-24-unknown-reconcile-age-guard-design.md`

## Global Constraints
- Preserve Main and Production.
- No merge, deploy, secret, credential, or environment changes.
- No Backend API/schema changes and no API contract version bump.
- Never expire or delete Backend fences.
- Preserve exact operationId and tenant/project binding.

## Review Focus
- Per-write deadline not elapsed: expect `in_flight` and no Backend terminalization.
- Minimum age not elapsed: expect `too_recent` and no Backend terminalization.
- Positive receipt available early: commit immediately without waiting for age guards.
- Negative observation only: preserve UNKNOWN and do not terminalize before eligibility.
- Concurrent local reconciliation: only one local state transition and audit append.

---

### Task 1: Enforce time guards in DedupStore

**Files:**
- Modify: `src/lib/dedup-store.ts`
- Test: `tests/dedup-operator-resolution.test.ts`

**Interfaces:**
- Add `checkReconcileEligibility(operationId: string, options: ReconcileUnknownOptions): { ok: true; hashPrefix: string } | { ok: false; reason: 'not_found' | 'ambiguous' | 'missing_timestamp' | 'in_flight' | 'too_recent' }`.
- Apply `resolveBlock(unknownSince, resolveNotBefore, now, minAgeMs)` only to negative terminalization-fence consumption; positive receipts remain immediate.

- [ ] Keep the red tests proving both `in_flight` and `too_recent` failure modes.
- [ ] Add matching read-only eligibility tests for Memory and SQLite.
- [ ] Implement the minimal Memory and SQLite checks.
- [ ] Run focused tests and verify green.

### Task 2: Gate irreversible terminalization in the CLI

**Files:**
- Modify: `src/cli/dedup-reconcile.ts`
- Test: `tests/dedup-operator-resolution.test.ts`

**Interfaces:**
- Extend injected BrainClient dependency with existing `resolveOperation`.
- Read-only positive receipt is reconciled immediately.
- For observational `found:false`, call `checkReconcileEligibility`; invoke `terminalizeOperation` only when eligible.

- [ ] Add CLI tests proving an in-flight or too-recent row never calls `terminalizeOperation`.
- [ ] Add a CLI test proving a positive read-only receipt is consumed immediately.
- [ ] Implement the CLI branch ordering.
- [ ] Run focused tests and verify green.

### Task 3: Full verification and review

- [ ] Run `npm run test:run -- --pool=threads --maxWorkers=1`.
- [ ] Run `npm run typecheck`, `npm run lint`, `npm run build`.
- [ ] Verify CI on Node 22.14, 24, 26 and dependency audit.
- [ ] Inspect final diff and confirm no API contract, Backend, Main, Production, or deployment changes.
