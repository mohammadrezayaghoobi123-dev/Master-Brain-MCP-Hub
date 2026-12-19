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
- **SHA-256 deduplication** with SQLite-backed (or in-memory fallback) hash store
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
# set BRAIN_API_URL, BRAIN_API_KEY, ANTHROPIC_API_KEY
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
      "BRAIN_API_KEY": "your-backend-api-token",
      "ANTHROPIC_API_KEY": "sk-ant-xxxxx"
    }
  }
}
```

Do **not** embed production hostnames or secrets in tracked files.

## Backend authentication

`GET /api/brain/health` is unauthenticated. Every other Brain API route used by this Hub requires `Authorization: Bearer <BRAIN_API_KEY>`. The value must match the Backend's `API_TOKEN`; network trust does not bypass the Backend middleware. Configure it before using search, save, stats, recent, or delete.

Auto-Memory calls the authenticated `GET /api/brain/identity` endpoint before touching Dedup state whenever identity binding is required. The Backend returns the server-configured `orgId` and `projectId`; caller-supplied identity headers and project metadata are not trusted. Each SQLite Dedup file is atomically bound to exactly one Backend scope. A scope mismatch, a non-empty legacy database without a proven identity, or an in-memory Dedup backend stops Auto-Memory rather than sharing, adopting, or silently weakening the scope boundary. Requiring identity binding also forces SQLite availability; the in-memory fallback is forbidden in that mode. The identity-binding check is automatic in `NODE_ENV=production`; set `DEDUP_IDENTITY_BINDING_REQUIRED=1` in staging and any other persistent deployment. Production also requires an absolute `DEDUP_DB_PATH` or `DATA_DIR`, with SQLite available; the process must have appropriate filesystem permissions.

## MCP Tools

| Tool | Description |
|------|-------------|
| `brain_search` | Keyword search by default; semantic/hybrid explicitly return Backend HTTP 501 until implemented |
| `brain_save` | Manual persistence |
| `brain_stats` | Aggregate statistics |
| `brain_recent` | Latest entries |
| `brain_health` | Backend reachability |
| `brain_observe` | **Auto-Memory ingestion** (request + response); optional caller-stable `operationId` is forwarded to Backend writes |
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
    "operationId": "stable-id-for-this-logical-save-and-all-its-retries",
    "session_id": "optional-session",
    "project": "optional-project",
    "tool": "claude-code"
  }
}
```

Typical places: SessionEnd hook, after a verified fix, or when the agent records a decision. Generate `operationId` once for a logical save and reuse it for retries. When Auto-Memory is called without a caller ID, it uses the UUID of its durable claim as the Backend idempotency key and persists that exact key with the `UNKNOWN` transition. Receipt reconciliation after response loss reuses the stored key; a later new claim after the local content-deduplication window gets a new key, so the Backend receipt does not silently extend that window. Auto-Memory's local content-hash deduplication still applies, so `operationId` does not force duplicate observations to be saved.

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
| `DEDUP_IDENTITY_BINDING_REQUIRED` | Set to `1` in staging and persistent non-production deployments; forces SQLite and authenticated Backend scope binding; production enforces both automatically |
| `NODE_ENV` | In `production`, requires SQLite, an absolute persistent DB path, and authenticated tenant identity binding |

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

## License

MIT
