# Project Pull Request Dependency Ledger

Repository: mohammadrezayaghoobi123-dev/Master-Brain-MCP-Hub  
Snapshot date: 2026-12-01  
Ledger branch: docs/wp01-runtime-snapshot-20261201  
Baseline main SHA: e6f7d0828ab1fd8c23f2bcb01f7d585a36453d66  
Previous ledger branch SHA: eb809080fb31480447571deb93039320f1c4d1bb

## 1. Executive state

- GitHub PR listing returned 21 open pull requests on 2026-12-01; all 21 were Draft.
- No open PR is authorized for merge into main by this ledger.
- The active idempotency integration chain is PR28 → PR30 → PR35. Its current CI evidence is green on the exact candidate commits, but all remain Draft pending independent review and release gates.
- PR29 is a sibling authorization/specification branch, not an ancestor merged into PR30. PR30 contains the same authorization record and independently implements the approved canonical request-key protocol on the PR28 stack. Do not describe PR29 as a merged parent.
- PR4, PR6 and PR17 represent historical Auto-Memory/SQLite integration layers. PR6 is the aligned integration line; PR4 is a divergent older branch and must not be merged as a second copy.
- PR25 contains late changes after its original integration commit. Its final SQLite lock-wait fix was absent from the pre-fix PR30 branch; that behavior and its real multi-process test have now been ported and verified on PR30.
- Official Runtime authority remains Activi-AI/Master_Brain at e3a238ce0dc56a0556cbbad84f9c25a196c3d8b8, READ-ONLY. The user fork Backend candidate is not automatically canonical.

## 2. Open PR inventory

All entries below were observed Open/Draft in the GitHub PR listing on 2026-12-01.

| PR | Branch | Base branch | Head SHA (observed) | State | Dependency / disposition |
|---:|---|---|---|---|---|
| 1 | ci/add-mcp-hub-validation-2026-11-09 | main | 4bfc8cdc0536629602f2ad20866d642a68501fab | Draft | Initial CI/dependency baseline |
| 2 | fix/atomic-auto-memory-dedup-2026-11-09 | PR1 branch | 83c1e25805749cef371cae72804b804a83dcbefd | Draft | Two-phase dedup stacked on PR1 |
| 3 | fix/better-sqlite3-node26-2026-11-12 | PR1 branch | ba86969b2e27770c833b3356aded156df9b4dede | Draft | Older SQLite/Node compatibility sibling; non-mergeable at last observation |
| 4 | integration/atomic-sqlite-pr1-pr2-pr3-2026-11-12 | PR1 branch at older base | f0da50814659fcea3c2d58119345082bea4a9745 | Draft | Older combined branch; diverged from PR6 |
| 6 | integration/pr1-pr2-pr3-pr4-aligned-2026-11-13 | PR2 branch | 31edc658cd9a62f90124ff0d86f870fb7dba619f | Draft | PR17 integrated; critical cross-spawn audit issue patched; current CI green |
| 9 | fix/unknown-state-hard-lease-2026-11-13 | PR4 regression branch | 9ef5c49a959b96c7d389be84bc21feb01a7dcb02 | Draft | Old alternate UNKNOWN/lease line; non-mergeable at last observation |
| 10 | fix/pr5-redirect-predispatch-2026-11-14 | PR4 regression branch | d2e89274deacfb5586b5845f74e66776e65fcf5a | Draft | Redirect guard; same old PR4 base |
| 11 | feat/pr5-operator-unknown-resolution-2026-11-14 | PR4 regression branch | 6a791508515473558cb06cb25c417b9dcdcd8ddc | Draft | Operator UNKNOWN resolution; later PR19/alternate path |
| 18 | docs/pr17-dedup-contract-alignment-2026-11-14 | PR17 response-contract line | fcbdbf429d5ad9cc13e407993af4b6ff0ca6ef39 | Draft | Old contract branch; non-mergeable against its recorded base at last observation |
| 19 | fix/pr11-review-findings-2026-11-14 | PR11 branch | ef4d954b18a5603f5f0fdee8763f727944493686 | Draft | Alternate PR11 review-fix line; no recorded review on PR19 |
| 20 | fix/pr11-findings-on-stack-2026-11-15 | PR18 branch | fb14a7526971151ee52159ead4c8fd1c0f37dd55 | Draft | P11 fixes on PR17 stack |
| 21 | docs/pr20-data-contract-alignment | PR20 branch | 2eb9f067fdd678ee826224ff6ff2ec49b280580f | Draft | Contract follow-up on PR20 |
| 23 | fix/pr5-tags-pre-dispatch-on-pr21-2026-11-25 | PR21 branch | 415c576425943177487a2fce5b6761517d930ea3 | Draft | Auto-Memory tag validation |
| 24 | fix/pr5-direct-save-tag-validation-2026-11-25 | PR23 branch | 75fcc526afbdc7b91387f667583b3cfea3201a5a | Draft | Direct brain_save boundary validation |
| 25 | integration/pr5-current-pr17-pr24-2026-11-28 | PR17 | 12b3499953e89033a325ee9e9979539adc6ea41a | Draft | Two-parent reconciliation of PR17 and PR24 plus later commits |
| 26 | integration/pr25-contract-cli-audit-2026-11-28 | PR25 original integration commit | 46a6830c7ed3fbcd4668253141f8e3dd962d43c4 | Draft | Schema parity and CLI integer validation; base omits later PR25 commits |
| 27 | docs/idempotency-header-scope-2026-11-28 | PR26 | 75492800b16d863254ee30dafe9d1e0f43a99448 | Draft | Contract clarification |
| 28 | test/pr23-auto-memory-tag-boundary-sqlite-2026-11-28 | PR27 | 05eebafb36e8b583f6f9f95e4352fc6141207ada | Draft | Persistent-SQLite producer-boundary regression |
| 29 | fix/pr5-exactly-once-contract-authorization-2026-11-29 | PR17 | 52941ef295105db0e71a9758236fa39a3a502bf4 | Draft | Authorization and normative idempotency protocol sibling |
| 30 | integration/pr28-full-request-idempotency-2026-11-29 | PR28 | 37b49a144e2308e00aa92dc3d205bed90ea19ab0 | Draft | Active parent: protocol + SQLite operator lock regression fix |
| 35 | integration/hub-backend-e2e-20261201 | PR30 | 2cdd0c883b157214b985ddcb256264f0dc4f615d | Draft | Active child: pinned candidate Backend integration |

PR5 and PR12–PR17 are not in the open inventory; PR17 is a closed integration PR and its integration branch is the base of later work. The state of a closed PR must not be conflated with a merge to main; its body limits the historical merge to the integration branch.

## 3. Dependency graph

### A. Initial runtime/SQLite safety stack

main → PR1 (CI/dependency baseline) → PR2 (two-phase dedup) → PR6 (aligned integration branch).
PR1 also has PR3 as an older SQLite/Node 26 compatibility sibling.
PR4 is a separate older combined branch; PR6 ports the relevant PR3/PR4 work onto PR2's newer dependency/CI baseline.
PR17 is a two-parent integration PR into PR6; it integrates the PR5 + PR12–PR16 safety stack into the PR6 branch.

- PR1 HEAD → PR2 HEAD compare: 22 ahead / 0 behind.
- PR2 HEAD → current PR6 HEAD compare: 109 ahead / 0 behind.
- The prior PR6 head 32b97679bed9ff4fe883d42b4b5e522c318fe208 is a two-parent merge commit with parents 5b20166fff75102c547cb17fba3c85a64f112683 and PR17 head 11cc197bf68099133a330ef380e529139373de93.
- That merge commit tree 08d41c07320a3326436733c22c34d10e768bd0bb is identical to PR17 head tree 08d41c07320a3326436733c22c34d10e768bd0bb. PR17 was merged into the PR6 integration branch only; it was not merged into main.
- Current PR6 head is 31edc658cd9a62f90124ff0d86f870fb7dba619f, a one-file forward commit that updates only package-lock.json.
- PR4 HEAD vs PR6 HEAD compare is divergent (PR4 side 24 unique commits, PR6 side 131 commits in the comparison). PR4 remains an older alternate integration branch. Do not merge PR4 separately or treat it as a clean parent of PR6.
- PR9, PR10 and PR11 are based on the old PR4 regression branch. PR19 is based on PR11. They are an alternate/historical branch family, not automatically part of PR17's integrated safety stack.
- Previous PR6 head 32b97679... failed dependency audit in run 46617693580 because cross-spawn 7.0.6 triggered critical advisory GHSA-ghv9-86vm-4v8m.
- The current PR6 commit 31edc658... updates only the package-lock entry for cross-spawn from 7.0.6 to 7.1.2. package.json is unchanged; structural comparison found no other package-lock package entry difference from the already-tested PR30 lockfile.
- Current PR6 run 46737364760: all four jobs passed (Node 22/24/26 Typecheck, tests, Build; moderate+ dependency audit).

### B. PR17 → PR24 safety/contract line

PR17 → PR18 (contract documentation; old base) → PR20 (P11 fixes on PR17 stack) → PR21 (contract alignment) → PR23 (Auto-Memory tags before dispatch) → PR24 (direct brain_save tag validation)

PR17 + PR24 → PR25 (two-parent reconciliation) → PR26 (published MCP schema + CLI validation) → PR27 (Idempotency-Key header scope) → PR28 (persistent SQLite tag-boundary coverage)

- PR18's head is 34 commits behind PR17's current head and the compare is divergent. PR20's base is PR18's branch; PR20 is the continuation used by PR21–PR24.
- PR25's integration commit 20bb7c6b76e8fbf3ea67626019cdd823bf83dfe8 has two parents: exact PR17 HEAD 11cc197... and exact PR24 HEAD 75fcc5.... It intentionally reconciles both lines.
- PR25's branch later advanced beyond that integration commit:
  - 02cc4ab...: dependency security patch (cross-spawn).
  - 884db55...: Runtime contract/security docs.
  - 12b349...: bounded SQLite writer wait for atomic operator resolution.
- PR26 was based on PR25's original integration commit 20bb..., not the later PR25 HEAD. Compare current PR25 HEAD → PR26 HEAD: divergent (PR25 has 3 later commits; PR26 has 5 commits from its own line).
- PR30 previously lacked the final PR25 SQLite contention behavior and its regression test. That was a confirmed behavior regression and has now been ported as a red/green fix on PR30; see Section 4.
- The PR25 docs are represented separately in the WP-01/WP-02 documentation branch. The current PR30 dependency lock already includes the later cross-spawn 7.1.2 security update, which supersedes PR25's 7.1.0 upgrade.

### C. Authorization/idempotency and E2E child

PR17 → PR29 (authorization/specification sibling; AUTH-2026-11-29-01)

PR28 → PR30 (implements canonical full-request key/protocol on PR28 stack) → PR35 (real Hub client ↔ pinned candidate Backend E2E)

- PR29 and pre-fix PR30 histories diverged (PR29 branch is a sibling, not an ancestor merged into PR30). PR30 carries the same authorization record and independently implements the same approved Hub-side canonical request-key protocol on the PR28 stack. Do not claim a Git ancestry merge from PR29.
- PR30 base is exact PR28 HEAD 05eebafb....
- PR35 is a child of PR30. Current child synchronization commit 2cdd0c... has two parents: current PR30 head 37b49a... and prior PR35 head 224a80.... This retains previous child history and brings the parent fix forward without force-push/rebase.
- GitHub compare from PR30 head 37b49a... to PR35 head 2cdd0... is ahead 17 / behind 0, with merge base equal to exact PR30 head.
- PR35 CI merge-ref log confirms GitHub tested the child commit merged into current parent head 37b49a....
- The normalized PR metadata endpoint still reported its original base_sha 3897cc... at the last query, despite the base branch ref being 37b49a.... The actual branch compare is ahead 17 / behind 0 with merge base 37b49a..., and the run's merge-ref log confirms 37b49a... as the tested parent. Treat the branch refs/merge-ref evidence as current and re-check the PR base metadata immediately before any merge.

## 4. Root-cause fix delivered on PR30

### Finding

PR25's final commit 12b3499953e89033a325ee9e9979539adc6ea41a addressed a real SQLite contention edge in operator-only resolveUnknown:
- ordinary better-sqlite3 busy timeout remains 100 ms;
- the multi-statement operator resolution transaction temporarily raises the connection busy_timeout to 1000 ms;
- the previous setting is restored in finally;
- the resolution state transition and audit insert remain in one BEGIN IMMEDIATE transaction.

That implementation and its real cross-process regression test were absent from the pre-fix PR30 branch. With the normal 100 ms timeout, a competing writer holding the SQLite write lock for 150 ms caused SQLITE_BUSY at BEGIN IMMEDIATE, preventing safe operator resolution.

### Red/green proof

| Stage | Commit / CI | Evidence |
|---|---|---|
| RED | 24270cb1e0c855eb7de4d9d5f96a00ac217d5512; run 46735021382 | New real cross-process test failed as expected with SQLITE_BUSY at BEGIN IMMEDIATE; TypeScript typecheck passed; 301 existing tests passed |
| GREEN | 37b49a144e2308e00aa92dc3d205bed90ea19ab0; run 46735287905 | Node 22, 24 and 26 all passed Typecheck, 302/302 tests including tests/sqlite-resolution-lock.test.ts, and Build; dependency audit passed |
| Child sync | 2cdd0c883b157214b985ddcb256264f0dc4f615d | PR35 child contains the same source/test/contract blobs and preserves its prior history as a second parent |

The fix is limited to explicit operator resolution; it does not change ordinary claim/dispatch behavior. Data contract is updated to version 1.4.3 to document the scoped exception.

## 5. Exact current CI evidence

| PR / branch head | Workflow run | Result | Scope |
|---|---:|---|---|
| PR6 31edc6... | 46737364760 | PASS | Node 22/24/26 Typecheck, tests, Build and moderate+ dependency audit |
| PR30 37b49a... | 46735287905 | PASS | Node 22/24/26 Typecheck, 302 tests each, Build; dependency audit |
| PR35 2cdd0... | 46735554257 | PASS | Hub CI on synchronized child |
| PR35 2cdd0... | 46735554180 | PASS | Real Hub BrainClient against Backend SHA 45b120..., disposable PostgreSQL 16; 1 integration test passed |
| Backend PR1 45b120... | 46698106402 | PASS | Runtime Build/Contract CI |
| Backend PR1 45b120... | 46698106391 | PASS | Quality Gate |
| Backend PR1 45b120... | 46698106647 | PASS | PR Quality Checks |
| Backend PR1 45b120... | 46698106693 | PASS | Organization policy |

### Evidence limits

- PR35 tests only the canonical /api/brain/* surface.
- The candidate Backend stores legacy /memory/* data in memory and canonical /api/brain/* data in brain_entries; inspected source has no cross-surface synchronization. PR35 does not prove unified visibility or legacy-row migration.
- Backend candidate is a fork and is not the official read-only Runtime authority.
- All these CI runs use disposable test infrastructure. They do not prove a deployed service, a live database migration, production origins, backup/restore, or production readiness.

## 6. Review and governance gate

- GitHub PR listing returned 21 open PRs on 2026-12-01; all were Draft.
- All 21 open PRs were queried through the Reviews API in this pass.
- Only PR1 and PR2 had APPROVED review submissions. Both approvals were authored by connected alternate account mohammad2006yahooa; because this is the owner's linked second account, neither is counted as independent third-party review.
- PR6 has one COMMENTED review from the primary owner account; it is not an approval.
- The other 18 open PRs (PR3, PR4, PR9–PR11, PR18–PR21, PR23–PR30 and PR35) had no review submissions.
- No independent reviewer evidence exists for the active PR30/PR35 chain.
- No merge, default-branch protection change, release, migration or deployment is authorized by this ledger.
- Commit signing is not established by the GitHub API for the docs/candidate commits in this execution.

 
### PR6 security disposition

PR6 remains Open/Draft as a historical integration branch. Its previous head 32b97679... failed moderate+ dependency audit run 46617693580 because cross-spawn 7.0.6 triggered critical advisory GHSA-ghv9-86vm-4v8m. The current head 31edc658... changes only package-lock.json, replacing the vulnerable cross-spawn entry with 7.1.2; package.json and all other package-lock package entries are unchanged. Exact-head run 46737364760 passed all four jobs: Node 22/24/26 Typecheck, tests and Build, plus moderate+ dependency audit.

The previous PR6 merge commit 32b97679... has a tree identical to PR17 head. The current PR6 head is one forward dependency-fix commit beyond that tree. PR25 separately carries cross-spawn 7.1.0; active PR30 carries 7.1.2. Do not merge PR6 independently of the later stack until the project owner chooses the integration path; its critical dependency finding is now remediated on the current PR6 head.

## 7. Runtime authority and data convergence remain blockers

- Official Runtime authority remains Activi-AI/Master_Brain@e3a238ce..., read-only.
- Backend fork PR1 at 45b120... is a candidate with additional canonical BrainEntry APIs; no approval in this ledger adopts it as canonical.
- The candidate's legacy memory and canonical brain_entries stores are separate. A single canonical store, cross-surface read-after-write invariant, legacy row migration, ID mapping, type semantics, deletion and reconciliation remain unresolved.
- Explicit PR29 authorization AUTH-2026-11-29-01 authorizes Hub-side protocol/spec/client work and excludes external Backend mutation. It does not authorize Backend migration or adoption.
- Independent review, signed-commit policy, branch protection, production deployment identity, live schema and SLO evidence remain unresolved.

## 8. Required next decisions and admissible sequence

1. Preserve all current Draft branches; do not merge PR4/PR6 or legacy PR9–PR11/PR19 branch independently.
2. Keep PR30 as the active PR28-based full-request idempotency integration; keep PR35 as its E2E child.
3. Decide whether official Runtime or the forked Backend candidate is the future canonical authority. A green PR35 run is candidate-to-candidate proof only.
4. Resolve the one-store architecture and define a lossless legacy compatibility/migration plan before any Backend or DB change.
5. Obtain independent review and verify required branch protections/release gates.
6. Only then consider a bounded merge sequence; no main merge or deployment is implied by this ledger.


## 9. Local OpenClaw operational state (2026-12-01)

A read-only local host audit was completed after the PR/Runtime checks:
- OpenClaw 2026.11.13, Node 24.23.0; Windows Scheduled Task observed Running.
- HTTP /healthz, /startupz, /readyz all returned HTTP 200; response bodies included ok=true, status=started, ready=true, coreReady=true, and failing=[].
- Authenticated/local CLI RPC openclaw gateway health --port 18789 --timeout 10000 --json returned exit 0 and ok=true when run with the actual user profile/state/config context.
- 16 plugins loaded; 0 plugin errors; 0 unavailable plugins; model runtime not degraded; child runtime available.
- Event loop not degraded; the latest detail probe showed p99 delay 0 ms and max 11.77 ms.
- Local model and 9Router /v1/models endpoints returned HTTP 200. Tailscale reported Running/Online and the Serve listener was present.
- The Gateway still reports 7 retained recent crash/heartbeat records. A historical 2026-12-01 stability bundle records one worker timeout, 8 main-thread stalls, and a 129-second sessions.projection phase before Gateway loop and final resource cleanup failed. The inner cleanup cause remains UNKNOWN; current RPC and HTTP readiness are PASS.
- One failed session delivery remains in the queue, oldest failure timestamp 2026-11-16T07:57:32.294Z. It was not retried, read, deleted, or replayed; delivery outcome is UNKNOWN and needs operator reconciliation.
- Control UI remains configured disabled. This audit did not test a remote iPhone connection or a complete chat/model turn.
- No OpenClaw configuration, task, process, queue, credential, or data mutation was performed. Full evidence is in docs/operations/OPENCLAW_LOCAL_RUNTIME_AUDIT_2026-12-01.md.

Disposition: PROJECT INTEGRATION = HOLD / NO-GO FOR MERGE OR RELEASE.  
Completed in this pass: PR graph reconciliation, PR30 SQLite lock regression repair with red/green CI, PR35 forward-only child synchronization and E2E verification, PR descriptions refreshed.  
Still open: independent review, canonical Runtime decision, unified data store strategy, production readiness, protected release process.
