# ADR-002 — Search Capability Scope

Status: ACCEPTED FOR CONTRACT BASELINE
Date: 2026-12-01

## Context

The Hub currently advertises semantic, keyword, and hybrid search modes. The pinned Runtime source implements only tag equality and case-insensitive substring matching over memory.content through GET /memory/search, with an optional bounded result limit. It does not accept a search mode or type filter on this route.

## Decision

The Runtime-facing Hub surface may claim only the behavior established by the pinned Runtime source:

- exact tag membership filter;
- case-insensitive substring query over content;
- bounded limit from 1 to 100;
- newest-first ordering.

The semantic, hybrid, embedding, vector, and relevance-ranking modes are unsupported by this snapshot and must not be sent to it or advertised as working Runtime capabilities.

## Consequences

- WP-02 records the exact query semantics and parameter limits.
- WP-03 defines the search contract and stable unsupported-capability errors.
- Any future semantic/hybrid implementation is a separate capability decision requiring a real backend, evaluation dataset, measured quality/latency/cost, and a separate ADR.

## Rejected alternatives

- Accept a mode parameter and silently ignore it.
- Label substring search as semantic or hybrid search.
- Implement client-side fake ranking to preserve the old label.
