# Master Brain MCP Hub

> MCP server that connects AI coding tools to the Master Brain backend.  
> Auto-Memory is **explicit**: call `brain_observe` from hooks or the agent — stdio MCP cannot passively observe the full conversation.

**Version:** 1.1.0  
**Status:** In Development

## Features

- **Brain tools** — search / save / stats / recent / health against the Brain API
- **Explicit Auto-Memory** — `brain_observe` runs Haiku importance analysis and persists high-confidence items
- **Structured errors** — stable `{ code, message, details? }` on every failure path
- **Zod validation** at the MCP tool boundary
- **SHA-256 deduplication** with SQLite-backed persistence (in-memory fallback only where explicitly permitted)
- **Contracts-first** — `CONTRACTS/api_contract.md` matches `src/brain/client.ts`

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                   MCP MASTER BRAIN HUB                      │
│  tools: search | save | recent | stats | health | observe   │
│                         │                                   │
│              brain_observe ──▶ Auto-Memory Middleware       │
│                         │         │                         │
│                         │    Haiku analysis + SHA-256 dedup │
│                         ▼         ▼                         │
│                   BrainClient (HTTP)                        │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
                    Master Brain Backend
                 (BRAIN_API_URL — not this repo)
```

## Quick Start

```bash
git clone <your-fork-or-upstream>
cd Master-Brain-MCP-Hub
npm install
cp .env.example .env
# set BRAIN_API_URL, ANTHROPIC_API_KEY
npm run build
npm start
```

### Claude Code MCP config (example)

```json
{
  "master-brain": {
    "type": "stdio",
    "command": "node",
    "args": ["/absolute/path/to/Master-Brain-MCP-Hub/dist/index.js"],
    "env": {
      "BRAIN_API_URL": "http://localhost:3001",
      "ANTHROPIC_API_KEY": "sk-ant-xxxxx"
    }
  }
}
```

Do **not** embed production hostnames or secrets in tracked files.

## Backend authentication

`GET /api/brain/health` is unauthenticated. Every other Brain API route used by this Hub requires `Authorization: Bearer <BRAIN_API_KEY>`. The value must match the Backend's `API_TOKEN`; network trust does not bypass the Backend middleware. Configure it before using search, save, stats, recent, or delete.

## MCP Tools

| Tool | Description |
|------|-------------|
| `brain_search` | Keyword / hybrid search; semantic is declared but unavailable (HTTP 501), with no silent fallback |
| `brain_save` | Manual persistence |
| `brain_stats` | Aggregate statistics |
| `brain_recent` | Latest entries |
| `brain_health` | Backend reachability |
| `brain_observe` | **Auto-Memory ingestion** (request + response) |
| `auto_memory_status` | Config + session counters + dedup size |
| `auto_memory_config` | Runtime config update (non-persistent) |

## Search mode availability

The Hub declares `keyword`, `semantic`, and `hybrid` search modes. The pinned Backend currently returns HTTP 501 `SEMANTIC_SEARCH_UNAVAILABLE` for `semantic` until real semantic retrieval is implemented. The Hub forwards the requested mode unchanged, preserves this machine-readable error, and never silently substitutes keyword or hybrid results. Hybrid availability and ranking quality must be verified against the Backend implementation; the mode name alone is not proof of vector retrieval.

### Wiring Auto-Memory (required)

MCP stdio has no access to the chat transcript. Persist durable knowledge by calling:

```json
{
  "name": "brain_observe",
  "arguments": {
    "request": "…user or agent text…",
    "response": "…model or tool outcome…",
    "session_id": "optional-session",
    "project": "optional-project",
    "tool": "claude-code"
  }
}
```

Typical places: SessionEnd hook, after a verified fix, or when the agent records a decision.

## Auto-Memory behaviour

| Type | Saved when analysis detects |
|------|-----------------------------|
| `decision` | Explicit choice locked in |
| `fix` | Root cause + resolution |
| `learning` | Generalizable lesson |
| `pattern` | Reusable project pattern |
| `preference` | Stable user preference |
| `config` | Material configuration |
| `error` | Actionable failure mode |

Threshold: `AUTO_MEMORY_MIN_CONFIDENCE` (default `0.7`).  
Dedup: SHA-256 of normalized request+response, TTL `deduplicationWindowMinutes`.

## Persistence and failure semantics

- SQLite is the durable deduplication backend. In production, set `DEDUP_DB_PATH` to an absolute database-file path or `DATA_DIR` to an absolute persistent directory. A cwd-dependent default is rejected in production so separate MCP processes cannot silently select different databases.
- SQLite's synchronous busy-lock wait is capped at 100 ms (instead of better-sqlite3's 5 s default). Under contention, the operation fails closed with `SQLITE_BUSY`; it does not dispatch a Brain write when the required dedup state transition cannot be confirmed.
- Do not run mixed-version Hub writers against the same dedup database during upgrades. Drain/stop all old Hub processes before starting the new version: migrations are atomic, but old binaries do not implement the `pending → unknown → committed` safety protocol.
- In `NODE_ENV=production`, SQLite and an explicit absolute persistent path are mandatory. If SQLite cannot be loaded, initialized, migrated, or opened, startup fails rather than silently falling back to process-local memory. `requireSqlite: false` cannot disable this production rule.
- Outside production, an in-memory fallback may be used when SQLite is unavailable unless `DEDUP_REQUIRE_SQLITE=1` (or `true`) is set. Memory fallback does not survive process restarts and does not coordinate across processes; it is not suitable for production.
- Deduplication uses the durable state sequence `pending → unknown → committed`. `pending` is a pre-dispatch reservation and expires after its effective lease. Immediately before the Brain POST, the matching owner must persist `unknown`; if that transition fails, no POST is sent. A confirmed Brain save is promoted to `committed` for the configured deduplication window.
- Every five minutes, the Hub checks aggregate UNKNOWN quarantine state and writes an `ALERT` to stderr when there are at least 10 quarantined writes or the oldest is at least 60 minutes old. The alert contains count and oldest age only (no hash/token); connect stderr to the deployment's log monitor for external notification. Repeated identical alerts are suppressed until the count/oldest record changes or quarantine clears.
- UNKNOWN is non-expiring and blocks automatic retries. It is reverted only when the HTTP client can positively identify a connection-establishment failure that proves no HTTP request was dispatched (`ECONNREFUSED`, `ENOTFOUND`, or `EAI_AGAIN`) and the same owner still holds the row. Timeouts, connection resets, all HTTP error statuses (including 4xx/429), and malformed/unreadable 2xx bodies remain UNKNOWN because the backend may already have processed the request. An unresolved UNKNOWN blocks that content indefinitely until an operator resolves it with the CLI below. Each time a write is left in UNKNOWN the Hub logs `write left in UNKNOWN quarantine (hash <12-char prefix>)`.
- Every Brain save sends `Idempotency-Key: <content hash>` so an idempotency-aware backend can collapse retries of an ambiguous save; backends that ignore the header get no such protection. `duplicate_in_flight` (`retryable: true`) means a live PENDING claim exists: a retry can proceed after that claim is released or its lease expires (about two minutes by default).
- Confirmed `committed` deduplication is windowed, not permanent: after `deduplicationWindowMinutes` expires, the same content hash can be saved again. The backend contract currently does not guarantee server-side idempotency keys or that any HTTP error proves no write occurred. Therefore this client does **not** claim end-to-end exactly-once persistence; a retry after the deduplication window can still duplicate a write if the backend committed the first request.

## Resolving quarantined (UNKNOWN) writes

Quarantine is reconciled only by an operator through a CLI that needs file access to the dedup database. It is deliberately **not** an MCP tool, so an AI client cannot lift it. Build first (`npm run build`), using the same `DEDUP_DB_PATH`/`DATA_DIR` as the Hub:

```sh
npm run dedup:admin -- list
npm run dedup:admin -- reconcile --yes
npm run dedup:admin -- reconcile --yes --operation-id auto-memory-<64-hex-digest>
npm run dedup:admin -- resolve <prefix> --outcome stored --yes --note "verified in backend"
npm run dedup:admin -- audit
```

- `reconcile` authenticates the Backend tenant identity before mutation and calls `POST /api/brain/operations/terminalize` for the exact persisted operation ID. A verified positive receipt is accepted only when `entry.metadata.contentHash` matches the complete local hash. A negative result is accepted only when the Backend returns `terminalized: true` with a valid UUID fence ID and ISO timestamp.
- A bare negative receipt from the read-only `/resolve` endpoint, elapsed time, missing network response, or human assertion never releases UNKNOWN. If the Backend is unreachable, returns malformed evidence, reports a receipt/hash mismatch, or local persistence fails, the row remains quarantined.
- For a verified terminalization fence, SQLite transitions only the matching UNKNOWN owner, appends the local audit record with operation ID, Backend fence ID, and timestamp, and removes that row in one `BEGIN IMMEDIATE` transaction. If audit persistence fails, the transaction rolls back and UNKNOWN remains. Repeating reconciliation after a lost acknowledgement is safe: the Backend returns the same permanent fence and the local store reports no matching UNKNOWN row after a completed local commit.
- Manual hash-prefix `resolve --outcome not_stored` remains refused. Only operation-ID-bound Backend reconciliation can authorize a negative release. Manual `stored` resolution is a separate positive operator attestation and remains subject to tenant binding and the age guard.
- The local audit table is append-only through the application interface, but is not tamper-proof against a privileged process with direct write access to the SQLite file. The Backend fence/audit is the authoritative negative proof; the local audit stores its provenance for traceability.

## Environment

See `.env.example`. Critical variables:

| Variable | Purpose |
|----------|---------|
| `BRAIN_API_URL` | Backend base URL |
| `BRAIN_API_KEY` | Required Bearer token for protected Backend routes; must match `API_TOKEN` on Master_Brain Backend |
| `ANTHROPIC_API_KEY` | Required if Auto-Memory enabled |
| `AUTO_MEMORY_ENABLED` | `true` / `false` |
| `AUTO_MEMORY_MIN_CONFIDENCE` | `0.0`–`1.0` |
| `AUTO_MEMORY_MODEL` | Anthropic model id |
| `DATA_DIR` / `DEDUP_DB_PATH` | Persistent dedup store location |
| `DEDUP_REQUIRE_SQLITE` | Require SQLite outside production (`1` / `true`) |

## Development

```bash
npm run typecheck
npm run test:run
npm run build
```

## Contracts

- `CONTRACTS/api_contract.md` — HTTP surface the client is allowed to call
- `CONTRACTS/data_contract.md` — memory domain types + local dedup schema

## Honest limitations

1. This repo is the **MCP edge**, not the Brain storage/embedding engine.
2. Auto-Memory is **not** ambient; without `brain_observe` (or equivalent) nothing is analysed.
3. Importance classification quality is model-dependent; no published precision/recall yet — treat thresholds as policy, not science, until evaluated on labeled data.
4. `auto_memory_config` changes are process-local only.
5. SQLite deduplication protects this client from many concurrent/retry duplicates, but it cannot guarantee exactly-once persistence without a backend idempotency contract and implementation.

## License

MIT