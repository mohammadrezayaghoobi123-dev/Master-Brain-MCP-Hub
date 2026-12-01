# Master Brain MCP Hub — Architecture Baseline

Status: WP-01 baseline; documentation only
Implementation repository: mohammadrezayaghoobi123-dev/Master-Brain-MCP-Hub
Runtime reference: Activi-AI/Master_Brain (read-only for this execution)
Runtime snapshot: e3a238ce0dc56a0556cbbad84f9c25a196c3d8b8
As-of: 2026-12-01

## Mission

The Hub is an MCP edge/client for the Brain Memory API. It is not the storage engine, vector database, or authority for Runtime behavior. The API implementation at the pinned Runtime commit is authoritative; Swagger is a secondary description and any difference must be recorded rather than silently normalized.

## Logical request flow

MCP Client / Agent
  -> MCP EDGE: input schemas, tool registry, structured results
  -> POLICY: supported operations, types, auth and timeout policy
  -> DOMAIN: Hub-owned memory types and stable error semantics
  -> ACL: explicit mapping between Hub domain and Runtime DTOs
  -> TRANSPORT: the only HTTP boundary; bounded timeouts, no unsafe retries
  -> Brain Runtime API (pinned, read-only reference)
  -> PostgreSQL
  -> Observable response / classified error

This is a logical architecture, not a requirement to create folders for every box. A physical module is justified only when it enforces a real dependency boundary or invariant.

## Repository responsibilities

- Hub repository: all implementation and documentation changes for this work package.
- Runtime reference: read-only source used to extract the contract.
- Runtime fork/candidate: mohammadrezayaghoobi123-dev/Master_Brain is a separate proposed implementation line. It is not silently promoted to the canonical Runtime reference by the existence of PR #1 or by a green CI result. Adoption remains a recorded project decision.
- Integration tests may check a pinned candidate against a disposable database; they do not prove a deployed service or change the canonical source of truth.

## Current observed architecture

- The Hub exposes MCP tools for save, recent, search, stats, health, and explicit observation.
- BrainClient is the HTTP boundary.
- Zod schemas guard tool inputs.
- AutoMemoryMiddleware is invoked through brain_observe; MCP stdio does not passively observe the whole conversation.
- A local SQLite-backed dedup store is separate from the authoritative Brain database.
- The current main branch endpoint and data assumptions do not match the pinned Runtime reference. See RUNTIME_DISCREPANCY_REGISTER.md.

## Dependency constraints

1. Domain modules must not import HTTP, MCP SDK, Zod, or database drivers.
2. Tool handlers must not construct raw Runtime HTTP payloads.
3. Only ACL/Transport may know Runtime paths and wire DTOs.
4. Mapping must be explicit, total where required, and tested in both directions where responses are transformed.
5. Unsupported Runtime types/capabilities must fail clearly; no silent type coercion or fabricated feature support.
6. No automatic retry of a non-idempotent append after timeout, connection reset, or ambiguous response.
7. No implicit memory write during ordinary tool use. Persistence is explicit through the approved observation/save paths.
8. Tests must distinguish mocks, candidate-to-candidate integration, pinned-reference conformance, and deployed-system evidence.

## Evolution boundary

The current work is limited to extracting and conforming to the pinned Runtime. Semantic/vector search, new agents/playbooks, UI, knowledge-base enrichment, and other future expansions are not implemented by WP-01. Any later expansion requires evidence, an ADR, a measured evaluation plan, and a separate authorized work package.

## Acceptance state

WP-01 establishes architecture documentation and an immutable source snapshot. It does not claim API conformance, production readiness, deployment readiness, or completion of WP-02 through WP-10.
