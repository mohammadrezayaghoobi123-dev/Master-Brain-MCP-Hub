# OpenClaw Session Projection Forensic Addendum — 2026-12-02

**Scope:** Read-only forensic follow-up on the enrolled Windows host  
**Access path:** SentinelX PowerShell; no Desktop Commander or Gateway access  
**Runtime:** OpenClaw 2026.11.13, Node.js 24.23.0, commit 4325eea  
**Release posture:** HOLD / NO-GO FOR RUNTIME REPAIR, UPDATE, OR RESTART  
**Source audit:** [Project-wide live audit](PROJECT_WIDE_LIVE_AUDIT_2026-12-02.md)

## 1. Executive conclusion

The strongest current evidence places the failure in the **Gateway Session Projection / main-thread execution path**, with historical corroboration of long SQLite session-reclamation and admission waits on the same host.

This is a high-confidence failure-domain assessment, not a fully isolated causal chain. The exact blocking operation in the current failing process is **UNKNOWN**: the saved stability report records phase duration and main-thread stall events, but not the inner blocker, native stack, database lease owner, or the full AggregateError causes.

The current databases are small and pass SQLite integrity checks. Database corruption and gross database-size growth are therefore not supported as primary causes. Memory pressure is an observable risk factor, but a Windows resource-exhaustion event was not found and OOM is not established.

No code, configuration, service, task, process, queue, database, or production resource was changed.

## 2. Current host state

| Check | Observation | State |
|---|---|---|
| Windows host | `DESKTOP-28HGRFT` | OBSERVED |
| SentinelX | Connected and operational | PASS |
| OpenClaw scheduled task | `OpenClaw Gateway`, Running | PASS |
| Task principal | `Mohammad`, S4U, Limited | OBSERVED |
| Runtime | OpenClaw 2026.11.13, Node 24.23.0 | OBSERVED |
| Gateway HTTP | `/healthz`, `/startupz`, `/readyz` returned HTTP 200 | PASS |
| Current readiness | `ready=true`, `coreReady=true`, `failing=[]` | PASS |
| Current event loop sample | Not degraded; p99 approximately 54 ms at probe time | PASS (point-in-time only) |
| Internal recent crash history | Seven crash records from December 1 | FAIL (historical reliability) |
| Current Gateway RPC health under the real interactive user profile | Not verified in this follow-up | UNKNOWN |
| Full local inference correctness | `qwen-local` returned `2` for the prompt “What is 2 + 2? Answer with only the number.” | FAIL |
| Free physical memory | Approximately 1.14 GB of 7.89 GB at the captured sample | RISK |
| C: free space | Approximately 215 GB | PASS |

The task action launches the global npm installation using Node 24.23.0 with `--max-old-space-size=4037` and `--task-supervisor`. The heap ceiling is a configuration fact, not evidence that the process reached that limit.

## 3. Exact current-version failure evidence

Structured report:

`C:\Users\Mohammad\.openclaw\logs\stability\openclaw-stability-2026-12-01T17-32-19-376Z-8052-gateway.startup_failed.json`

| Field | Captured value |
|---|---|
| Process PID | 8052 |
| OpenClaw version / commit | 2026.11.13 / 4325eea |
| Node | 24.23.0 |
| Build | 2026.11.13-release-4325eea797d9-2026-11-30T19-32-57.397Z |
| Report generated | 2026-12-01T17:32:19.376Z (UTC) |
| Failure reason | `gateway.startup_failed` |
| Error | `AggregateError: Gateway loop and final resource cleanup failed` |
| Measured `sessions.projection` phase | 129,023.2 ms |
| `sessions.projection` CPU core ratio | 0.033 |
| `gateway.main_thread.stall` events in report | 8 |

The same PID appears in the Gateway's internal crash history with reason `worker task timed out`. The report stack reaches `runGatewayLoopWithSupervisedLockRecovery`, `runGatewayCommandOnce`, and `withAgentDatabaseStartupAdmission`; it does not serialize the inner AggregateError causes.

The phase timeline is material:

- `http.listen` completed in approximately 3.24 seconds.
- The `sessions.projection` phase then ran for approximately 129 seconds.
- Five of the eight recorded main-thread stall events fall within the observed projection window, including events around 20:58:40 and 21:00:31–21:00:42 local time (UTC+03:30).
- The stall event records contain only sequence, timestamp, and event type; they do not contain a stack trace or the blocking resource identity.

This demonstrates that the failure was not simply a slow TCP bind. The Gateway reached its HTTP listen phase, then experienced a prolonged Session Projection phase with repeated main-thread stalls.

## 4. SQLite state — read-only validation

The audit used the installed Node 24.23.0 `node:sqlite` API with a read-only database handle and `PRAGMA query_only=ON`. The temporary audit script was removed after the checks.

| Database | File size | `quick_check(1)` | Journal mode | Page count | Free-list pages |
|---|---:|---|---|---:|---:|
| Agent: `agents/main/agent/openclaw-agent.sqlite` | 8,785,920 bytes | `ok` | WAL | 2,145 | 0 |
| State: `state/openclaw.sqlite` | 5,652,480 bytes | `ok` | WAL | 1,380 | 0 |

Agent-store counts relevant to this diagnosis:

| Table | Rows |
|---|---:|
| `session_nodes` | 65 |
| `session_entry_snapshots` | 95 |
| `session_transcript_active_events` | 632 |
| `session_transcript_active_event_facts` | 443 |
| `transcript_events` | 696 |
| `transcript_event_identities` | 696 |
| `trajectory_runtime_events` | 666 |
| `session_windows` | 75 |
| `session_participants` | 62 |
| `session_pending_inputs` | 18 |
| `session_transcript_cold_archives` | 33 |

The legacy `agents/main/sessions/sessions.json` file is absent. The old log messages about loading that file are therefore historical migration-era errors, not proof that the current Gateway is still loading that file.

**Interpretation:** both current databases pass their quick integrity check and are small. No evidence supports a corrupted or grossly oversized SQLite database as the primary current cause. A short integrity check does not prove every higher-level application invariant or every transaction path is correct.

## 5. Historical corroboration — explicitly not the same runtime

The earlier December 1 log at:

`C:\Users\Mohammad\AppData\Local\Temp\openclaw\openclaw-2026-12-01.log`

was produced by the earlier Node 24.22 process, before the current 24.23 process. It contains:

- Eight `WorkerTaskError: worker task timed out` occurrences.
- Eight `SqliteWorkerAdmissionTimeoutError` / `admission-timeout` occurrences.
- A `database is locked` error during plugin-state cleanup.
- Two state-database WAL checkpoint attempts reported busy.
- Session SQLite operation records with long durations, including a `worker` operation of approximately 129.6 seconds with `isMainThread=true`, a reclamation prepare of approximately 95.2 seconds, a reclamation worker-commit of approximately 76.7 seconds, and another reclamation worker-commit of approximately 157.5 seconds.

These are valuable corroborating signals of a recurring Session/SQLite wait problem on this host. They are **not** direct proof that the current PID 8052 spent its 129 seconds waiting on the same exact SQLite operation: the older log came from a different process/runtime period.

Three November 29 stability reports from OpenClaw 2026.10.5 contain a separate Tailscale `unexpected state: NoState` startup error. That earlier Tailscale failure is not conflated with the December 1 2026.11.13 Session Projection incident. Tailscale is currently reported Running/online.

## 6. Root-cause classification

| Hypothesis / statement | Classification | Reason |
|---|---|---|
| The observed current-version failure domain includes Session Projection and main-thread stalls | **PROVISIONALLY SUPPORTED — HIGH CONFIDENCE** | Exact 129 s phase, low CPU ratio, eight main-thread stall events, same-PID worker timeout and AggregateError |
| SQLite session/reclamation/admission waits have occurred on this host | **SUPPORTED — HISTORICAL** | Prior Node 24.22 logs show long main-thread session writes, worker admission timeouts and lock errors |
| The exact current PID 8052 blocker was a particular SQLite writer lock or reader lease | **UNKNOWN** | Current structured report contains no inner cause, lock owner, native stack, or per-operation trace |
| Current SQLite database corruption caused the incident | **NOT SUPPORTED** | Both databases pass `quick_check(1)`; they are small |
| A huge transcript database caused the incident | **NOT SUPPORTED** | Current Agent DB is approximately 8.8 MB with 696 transcript events and 65 session nodes |
| RAM pressure contributed | **POSSIBLE CO-FACTOR** | Approximately 1.14 GB free at one sample; no matching Resource Exhaustion Detector event found |
| OOM was the initiating cause | **UNKNOWN / NOT ESTABLISHED** | No matching Windows Event ID 2004 in the bounded 48-hour query |
| Tailscale caused the December 1 2026.11.13 Session Projection incident | **NOT SUPPORTED** | Tailscale `NoState` errors belong to separate November 29 / 2026.10.5 reports |

**Root-cause category:** Session Projection / SQLite session lifecycle and admission path, with main-thread starvation.  
**Exact root cause:** UNKNOWN pending a captured stack or inner worker/SQLite blocker for the current 2026.11.13 process.

## 7. Upstream correlation and limits

Upstream issue [openclaw/openclaw#176067](https://github.com/openclaw/openclaw/issues/176067) describes a Windows event-loop stall / `worker task timed out` signature on OpenClaw 2026.10.3. Its reported database was hundreds of megabytes, unlike the small databases on this host, so it is an analogue rather than a matching reproduction.

Upstream PR [#206687](https://github.com/openclaw/openclaw/pull/206687) repairs installed-plugin reload after a preparation worker exits; its own description states that the original Windows event-loop stall remains under investigation. It is not a demonstrated fix for this host.

Other upstream session-writer work, including [#169838](https://github.com/openclaw/openclaw/pull/169838), [#171148](https://github.com/openclaw/openclaw/pull/171148), and [#187093](https://github.com/openclaw/openclaw/pull/187093), has scoped benefits but does not prove the current 129-second projection stall is fixed by those changes. No change was cherry-picked or applied locally.

## 8. Safe next engineering gate

Do not perform an indiscriminate database compact, `VACUUM`, migration, plugin disablement, heap reduction, beta update, restart, or task-policy change on the strength of the present evidence.

The next admissible repair gate is a minimal, reversible, isolated diagnostic/test change that can identify the exact work inside `sessions.projection` and preserve:
1. the real stack or async boundary of the blocking operation;
2. SQLite database identity and writer/reader admission ownership;
3. operation name, thread identity, queue wait, writer execution, and completion delay;
4. cancellation and shutdown behavior, including the original inner error causes;
5. a regression test that fails on the observed blocking signature and proves the repaired path without weakening durability, admission, or lifecycle invariants.

Any code investigation or repair must use an isolated source branch and exact pinned source revision. Do not edit the installed `node_modules` bundle as a repair. Keep the existing process and its state untouched until the candidate fix has reproducible evidence and a rollback plan.

## 9. Mutation ledger

- SentinelX PowerShell probes: read-only.
- SQLite probes: read-only handle; `query_only=ON`.
- OpenClaw config, services, scheduled task, processes, model settings and queues: unchanged.
- SQLite files, WAL/SHM files and migrations: unchanged.
- Temporary forensic script in the SentinelX workspace: removed and absence verified.
- Git source code, runtime branches, production and deployed resources: unchanged by this forensic follow-up.
