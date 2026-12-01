# ADR-003 — Explicit Auto-Memory

Status: ACCEPTED AS A HUB-SIDE POLICY; WIRE MAPPING BLOCKED ON WP-03
Date: 2026-12-01

## Context

MCP stdio does not provide passive access to the full conversation transcript. The Hub brain_observe tool is the explicit request/response ingestion path. The current Auto-Memory implementation submits fields such as source and metadata, but the pinned Runtime append handler destructures and persists only type, content, tags, and refs.

## Decision

1. Ordinary interaction must not trigger ambient persistence.
2. Durable observation is explicit and occurs only when an authorized caller invokes brain_observe (or an explicitly approved equivalent).
3. Analysis failure, missing credentials, low confidence, deduplication, or policy exclusion must never cause a fallback write.
4. The Runtime-facing append payload may contain only fields verified in the pinned Runtime contract.
5. Until WP-03 defines an explicit mapping for provenance/confidence/context, those fields must not be claimed as persisted. They may be retained internally only if a non-leakage test proves they are not sent as unsupported wire fields.

## Consequences

- WP-02 extracts the actual Runtime data model and supported types.
- WP-03 records the loss or omission of unsupported provenance fields and defines stable behavior.
- WP-06 later tests both the explicit positive path and the negative ordinary-interaction-no-write path.

## Rejected alternatives

- Infer passive transcript access from MCP stdio.
- Silently rely on the Runtime to persist source, summary, or metadata.
- Convert an analysis failure into a generic memory write.
