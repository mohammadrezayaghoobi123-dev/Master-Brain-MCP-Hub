# Hub Terminalization Integration Implementation Plan

> **For agentic workers:** Execute task-by-task in this session. Steps use checkbox syntax for tracking.

**Goal:** Consume Backend atomic terminalization evidence in Hub reconciliation without ever releasing UNKNOWN on an observational negative lookup.

**Architecture:** BrainClient validates the Backend terminalization response. DedupStore accepts only verified positive receipts or a fully-validated terminalization fence. The operator CLI calls terminalize after verifying the persistent store's authenticated tenant binding.

**Tech Stack:** TypeScript, Node.js, Vitest, better-sqlite3, GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-23-operation-terminalization-integration-design.md`

## Global Constraints

- No merge, deploy, Main, Production, secrets, or environment changes.
- `found:false` from read-only `/resolve` never releases UNKNOWN.
- Manual hash-prefix `NOT_STORED` remains refused.
- Only exact operation-ID-scoped Backend terminalization evidence can release UNKNOWN.
- SQLite removal and local audit append are atomic.
- Backend PR #12 must remain a separately reviewed dependency.

## Review Focus

- Malformed or incomplete fence payload — reject before local mutation.
- Backend returns a positive receipt instead of a fence — validate content hash and commit only matching UNKNOWN.
- Fence response belongs to wrong operation/tenant — tenant binding and exact operation ID are required.
- Local audit insert fails — transaction rolls back and UNKNOWN remains.
- Concurrent or repeated reconciliation — only the still-matching UNKNOWN owner can be removed and audited.

---

### Task 1: BrainClient terminalization boundary

**Files:**
- Modify: `src/brain/client.ts`
- Test: `tests/brain-client.test.ts`

**Interface:**
- Produce `OperationTerminalization = { found: true; entry: BrainEntry; status: 200 | 201 } | { found: false; terminalized: true; fenceId: string; terminalizedAt: string }`.
- Produce `BrainClient.terminalizeOperation(operationId: string): Promise<OperationTerminalization>`.

- [x] Add tests for a valid fence response, a valid positive receipt, a bare `found:false`, malformed fence UUID/timestamp, and invalid operation IDs.
- [x] Run focused BrainClient tests and record the expected red failure.
- [x] Implement strict response validation and POST to `/api/brain/operations/terminalize`.
- [x] Re-run focused tests and verify green.

### Task 2: Store evidence contract and atomic local finalization

**Files:**
- Modify: `src/lib/dedup-store.ts`
- Test: `tests/dedup-operator-resolution.test.ts`, `tests/dedup-audit-immutability.test.ts`

**Interface:**
- Extend `ReconcileUnknownReceipt` with `{ found: false; terminalized: true; fenceId: string; terminalizedAt: string }`.
- Add optional `backendFenceId` and `backendTerminalizedAt` fields to `ResolutionRecord`.

- [x] Add Memory/SQLite tests proving a valid fence releases only the matching UNKNOWN row and records `not_stored` plus fence provenance.
- [x] Add tests proving a bare negative response remains refused and malformed evidence throws without mutation.
- [x] Add SQLite rollback test: force the audit insert to fail and prove UNKNOWN remains.
- [x] Run focused tests and record red.
- [x] Add additive audit-column migration; in SQLite, transition UNKNOWN to a temporary terminalized state, append audit, then delete within one immediate transaction.
- [x] Implement equivalent synchronous Memory behavior.
- [x] Re-run focused tests and verify green.

### Task 3: Operator reconciliation wiring

**Files:**
- Modify: `src/cli/dedup-reconcile.ts`
- Test: `tests/dedup-operator-resolution.test.ts`

**Interface:**
- Require injected Brain client `Pick<BrainClient, 'identity' | 'terminalizeOperation'>`.
- Use `terminalizeOperation` for each exact persisted operation ID; never use `resolveOperation` for negative release.

- [x] Update CLI tests for the terminalize endpoint, positive receipt path, negative fence path, and fail-closed malformed/HTTP-error paths.
- [x] Run focused CLI tests and record red.
- [x] Switch reconciliation to terminalize and emit explicit outcome/fence audit context.
- [x] Re-run focused tests and verify green.

### Task 4: Contract and operator documentation

**Files:**
- Modify: `CONTRACTS/api_contract.md`
- Modify: `README.md`
- Modify: `docs/operations/auto-memory-dedup-tenant-binding.md`

- [x] Document that only a validated terminalization fence authorizes negative reconciliation.
- [x] Document positive receipt handling, audit provenance, and permanent Backend fence semantics.
- [x] Confirm manual `NOT_STORED` remains disabled.

### Task 5: Full verification and draft PR

- [x] Run `npm run typecheck`, `npm test -- --run`, `npm run lint`, `npm run build`, and `npm audit --omit=dev --audit-level=moderate` where available in CI.
- [x] Verify exact HEAD CI and inspect every changed file.
- [x] Open/update a Draft PR stacked on Hub PR #95; link Backend PR #12 and parent PRs #93/#11.
- [x] Confirm no Main/Production change and no merge/deploy action occurred.


## Execution Record

- Hub integration branch: `feat/hub-terminalization-integration-20261223`.
- Draft PR: [#96](https://github.com/mohammadrezayaghoobi123-dev/Master-Brain-MCP-Hub/pull/96).
- Exact verified HEAD before this plan-status update: `edb4281259575376510e58a338172f74fc048672`.
- Exact-head GitHub Actions run: [51422511361](https://github.com/mohammadrezayaghoobi123-dev/Master-Brain-MCP-Hub/actions/runs/51422511361) — Node 22, 24, 26 quality jobs and dependency audit passed.
- Test result: 354 passed, 3 skipped across 18 passing test files and 2 skipped files.
- Node 24 SQLite 10,000-row scale benchmark passed. It is observational; no absolute performance threshold is asserted.
- Backend prerequisite: [The-Brain PR #12](https://github.com/mohammadrezayaghoobi123-dev/The-Brain), exact-head CI passed, but PR remains Draft/unmerged. Hub integration therefore remains Draft and must not be deployed until the Backend contract is reviewed and available in the target environment.
- No merge, deploy, Main, Production, secret, or environment changes were made.


- [x] Add exact `operationId` echo to Backend positive and negative terminalization response variants.
- [x] Require exact byte-for-byte operation ID correlation in Hub before accepting any terminalization evidence.
- [x] Add regression tests for mismatched echoed IDs and update the canonical API contract.
