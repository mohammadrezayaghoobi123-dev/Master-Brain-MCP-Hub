# OpenClaw Local Runtime Audit — 2026-12-01

**Scope:** Read-only operational audit of the local Windows Gateway, HTTP health, Gateway RPC health, local model endpoint, 9Router endpoint, and Tailscale listener.  
**Host identity:** intentionally omitted from the repository record.  
**No configuration, credential, service, task, process, queue, or data mutation was performed.**

## 1. Runtime identity and process supervision

| Signal | Observation | State |
|---|---|---|
| OpenClaw runtime | 2026.11.13, commit 4325eea | OBSERVED |
| Node runtime | 24.23.0 | OBSERVED |
| Windows Scheduled Task | OpenClaw Gateway — Running | PASS |
| Gateway bind | Loopback, port 18789 | OBSERVED |
| Gateway authentication | Token mode configured; secret value not read into output | OBSERVED |
| Tailscale Serve | Configured; listener on port 8443 | OBSERVED |
| Control UI | `controlUi.enabled=false` | CONFIGURED OFF |

The Gateway is supervised by the Windows Scheduled Task. The task wrapper starts the OpenClaw CLI from the user's global npm installation and uses the Node 24.23.0 runtime. The CLI must run with the actual user's profile/state/config context; invoking it under the SentinelX service account without that context produced a false RPC timeout.

## 2. HTTP health endpoints

The correct Gateway health paths are `/healthz`, `/startupz`, and `/readyz`. A generic `/health` probe was not sufficient.

| Endpoint | Observed response | Interpretation |
|---|---|---|
| GET /healthz | HTTP 200; `ok=true`, `status=live` | PASS — HTTP process liveness |
| GET /startupz | HTTP 200; `ok=true`, `status=started` | PASS — startup settled |
| GET /readyz | HTTP 200; `ready=true`, `coreReady=true`, `failing=[]` | PASS — current readiness |

The detailed readiness snapshot showed:
- Event loop `degraded=false`.
- p99 delay observed between 0 and 41.1 ms across two adjacent probes; max delay between 11.77 and 41.1 ms.
- Event-loop utilization observed between 0.001 and 0.029.
- No active readiness failure was reported.

A 200 from these HTTP probes does not alone prove a completed WebSocket handshake; RPC health is verified separately below.

## 3. Gateway RPC health

The documented Gateway RPC health command was executed with the actual user state/config context:

`openclaw gateway health --port 18789 --timeout 10000 --json`

Observed result: process exit 0 and `ok=true`.

Additional health fields:
- 16 plugins loaded.
- 0 plugin errors; 0 unavailable plugins.
- 1 configured agent; 65 sessions.
- Model runtime `degraded=false`.
- Child runtime `available=true`.
- The current process returned a healthy RPC snapshot.

This supersedes the earlier RPC timeout obtained when the CLI was invoked without the correct user profile context.

## 4. Model and network endpoints

| Component | Read-only probe | Result |
|---|---|---|
| Local model service | GET 127.0.0.1:18790/v1/models | HTTP 200 |
| 9Router | GET 127.0.0.1:20128/v1/models | HTTP 200 |
| Tailscale | CLI status | BackendState Running; Self Online |
| Tailscale Serve listener | TCP 8443 | Listening |

These results prove model-catalog and listener availability only. They do not prove successful completion of a chat request, model inference, iPhone connectivity, or an end-to-end remote agent turn.

## 5. Historical crash and startup evidence

The Gateway health snapshot retained 7 recent crash/heartbeat records. One record identifies a worker task timeout; another record marks an earlier process as heartbeat-stale. A separate Node listener is currently accepting HTTP traffic on 18789.

A stability bundle generated at 2026-12-01T17:32:19.376Z records:
- OpenClaw 2026.11.13, Node 24.23.0.
- `AggregateError: Gateway loop and final resource cleanup failed`.
- 8 main-thread stall events.
- `sessions.projection` duration of approximately 129,023 ms.
- `http.listen` duration of approximately 3,235 ms.

This is strong evidence of a historical startup/session-projection stall and supervised child failure. It does not expose the underlying nested cleanup error and therefore does not conclusively identify the root cause. The current HTTP and RPC health checks pass; the stability history remains a reliability risk until the underlying stall/cleanup path is isolated.

## 6. Failed delivery queue

Gateway RPC reports one failed delivery in the `session` queue. Its oldest failure timestamp is:

`2026-11-16T07:57:32.294Z`

The queue item was not read, retried, deleted, or replayed. An automatic retry could duplicate or deliver stale content without proving the receiver's idempotency and intended recipient state.

Required operator disposition:
1. Inspect queue metadata and the associated delivery outcome through the supported OpenClaw operator interface.
2. Establish whether the recipient already received the payload.
3. Reconcile or discard only after the outcome is known and duplicate-delivery risk is addressed.

## 7. Root-cause assessment

| Area | State | Evidence |
|---|---|---|
| HTTP liveness | PASS | /healthz 200 |
| Startup | PASS | /startupz 200 |
| Current Gateway readiness | PASS | /readyz ready=true, coreReady=true |
| Current Gateway RPC | PASS | gateway health --port 18789; ok=true |
| Plugin load | PASS | 16 loaded, 0 errors/unavailable |
| Local model catalog | PASS | /v1/models 200 |
| 9Router catalog | PASS | /v1/models 200 |
| Tailscale local state | PASS | Running / Online |
| Historical crash stability | DISPUTED | 7 retained events; worker timeout and stale heartbeat observed |
| Startup/session projection root cause | UNKNOWN | 129-second projection plus main-thread stalls; nested AggregateError cause not recovered |
| Failed session delivery | BLOCKED | One stale failure since 2026-11-16; outcome unknown; no retry performed |
| Remote iPhone / end-to-end agent turn | NOT_RUN | No remote device test or chat-completion request in this audit |
| Control UI availability | CONFIGURED OFF | controlUi.enabled=false |

## 8. Safety boundary and next action

No gateway restart, task change, configuration edit, secret access/change, message retry, queue deletion, model write, or remote session operation was performed.

The next safe engineering action is to inspect the failed session delivery through the supported operator path and identify the inner cause of the historical `Gateway loop and final resource cleanup failed` AggregateError. Do not mask the crash evidence by repeatedly restarting the Gateway, and do not replay the failed session until delivery outcome is established.
