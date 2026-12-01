# Master Brain MCP Hub

> MCP server that connects AI coding tools to the Master Brain backend.  
> Auto-Memory is **explicit**: call `brain_observe` from hooks or the agent — stdio MCP cannot passively observe the full conversation.

**Version:** 1.1.0  
**Status:** In Development

## Features

- **Brain tools** — keyword / hybrid search, save, stats, recent, and health against the authenticated Brain API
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
npm ci
cp .env.example .env
# set BRAIN_API_URL and BRAIN_API_KEY; set ANTHROPIC_API_KEY when Auto-Memory is enabled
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
      "BRAIN_API_URL": "http://localhost:8080",
      "BRAIN_API_KEY": "replace-with-the-Master_Brain-BRAIN_API_TOKEN",
      "ANTHROPIC_API_KEY": "sk-ant-xxxxx"
    }
  }
}
```

Do **not** embed production hostnames or secrets in tracked files.

## MCP Tools

| Tool | Description |
|------|-------------|
| `brain_search` | Keyword / lexical-hybrid search (semantic mode is unavailable in the current runtime) |
| `brain_save` | Manual persistence |
| `brain_stats` | Aggregate statistics |
| `brain_recent` | Latest entries |
| `brain_health` | Backend reachability |
| `brain_observe` | **Auto-Memory ingestion** (request + response) |
| `auto_memory_status` | Config + session counters + dedup size |
| `auto_memory_config` | Runtime config update (non-persistent) |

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
- Every Brain save (Auto-Memory, manual `brain_save`, and `saveDirectly`) sends `Idempotency-Key: <SHA-256 canonical full-request hash>` derived from the exact JSON wire body. Auto-Memory's local `metadata.contentHash` remains a separate interaction-dedup identity and is not reused as the Backend request key. The header only protects retries if the deployed Backend atomically implements and persists the idempotency protocol; that behavior remains unverified. `duplicate_in_flight` (`retryable: true`) means a live PENDING claim exists: a retry can proceed after that claim is released or its lease expires (about two minutes by default).
- Confirmed `committed` deduplication is windowed, not permanent: after `deduplicationWindowMinutes` expires, the same content hash can be saved again. The deployed Backend's implementation of server-side idempotency and its treatment of HTTP errors remain unverified. Therefore this client does **not** claim end-to-end exactly-once persistence; a retry after the local deduplication window can still duplicate a write if the Backend committed the first request but does not durably honor the idempotency key.

## Resolving quarantined (UNKNOWN) writes

Quarantine is lifted only by an operator, through a CLI that needs file access to the dedup database. It is deliberately **not** an MCP tool, so an AI client cannot lift it. Build first (`npm run build`), with the same `DEDUP_DB_PATH`/`DATA_DIR` the Hub uses:

```
npm run dedup:admin -- list                                  # quarantined hash prefixes, oldest first
npm run dedup:admin -- resolve <prefix> --outcome not_stored # dry run; add --yes to apply
npm run dedup:admin -- resolve <prefix> --outcome stored --ttl-minutes 30 --yes --note "found in backend"  # --ttl-minutes must equal the Hub's dedup window
npm run dedup:admin -- audit                                 # application-level audit records
```

- Check the backend first. Entries carry `metadata.contentHash`; look for one starting with the prefix. `not_stored` makes the content claimable again (a retry will write it); `stored` records it as committed for the dedup window. Resolving the wrong way causes a lost memory or a duplicate, and the Hub cannot verify your claim. `not_stored` must not be selected merely because the age guard elapsed.
- Resolution is one atomic transaction with an application-level audit record on exactly one row identified by a unique 8-64 hex prefix. It never touches pending or committed rows. The CLI enforces a minimum age of `max(10 minutes, 2 x BRAIN_TIMEOUT_MS + 1s)`, and each new UNKNOWN entry also stores its own in-flight budget (`resolve_not_before`) that must elapse first (`in_flight` refusal). These are only delays, **not proof** that an in-flight request has completed: they bound the client side only, and the backend may keep processing after the client aborts or crashes. `BRAIN_TIMEOUT_MS` in the operator's shell must equal the Hub's value; entries written by older Hubs have no stored budget and need `--acknowledge-legacy-budget` after you verify that. The dry run (no `--yes`) shows the matched entry and whether it would be refused. The CLI prints the database path it uses and refuses to create a missing or empty one (it does, however, apply the additive schema migration when it opens an existing database). The operator must independently verify the backend and account for delayed/in-flight processing before choosing an outcome. The age guard cannot be lowered through the CLI.
- The audit table is append-only through the application interface, but it is not tamper-proof against a process or operator with direct write access to the SQLite file. Do not treat it as an independently anchored or immutable audit log.
- Whether the backend can actually answer "was this stored?" (and honors `Idempotency-Key`) is UNVERIFIED; this tool only makes the operator's decision possible and auditable.

## Environment

See `.env.example`. Critical variables:

| Variable | Purpose |
|----------|---------|
| `BRAIN_API_URL` | Backend base URL |
| `BRAIN_API_KEY` | Required Bearer token; must match the backend `BRAIN_API_TOKEN` |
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

1. This repo is the **MCP edge**, not the Brain storage/embedding engine. The current backend candidate exposes keyword and lexical-hybrid retrieval; it does not provide embedding-based semantic search.
2. Auto-Memory is **not** ambient; without `brain_observe` (or equivalent) nothing is analysed.
3. Importance classification quality is model-dependent; no published precision/recall yet — treat thresholds as policy, not science, until evaluated on labeled data.
4. `auto_memory_config` changes are process-local only.
5. SQLite deduplication protects this client from many concurrent/retry duplicates, but it cannot guarantee exactly-once persistence without a backend idempotency contract and implementation. A candidate `/api/brain/*` adapter is under Draft PR in `Master_Brain` and its PostgreSQL contract CI passed on commit `a8718d4ca865a6932264dc64f7cd750bb0cd1cbe` (13 tests, 0 failures). The candidate is not yet independently reviewed, merged, or deployed; deployed conformance remains unverified.

## License

MIT