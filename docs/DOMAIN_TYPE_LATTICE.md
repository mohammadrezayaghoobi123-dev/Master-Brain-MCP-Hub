# Domain Type Lattice — Hub vs Pinned Runtime

Baseline:
- Hub main: e6f7d0828ab1fd8c23f2bcb01f7d585a36453d66
- Official Runtime: Activi-AI/Master_Brain@e3a238ce0dc56a0556cbbad84f9c25a196c3d8b8
- Hub canonical contract: Hub source types at src/types/index.ts and save schema at src/tools/save.ts
- Runtime authority: infra/src/index.js and infra/init.sql

## 1. Type sets

Hub MemoryType (9):
- decision
- fix
- learning
- pattern
- preference
- config
- error
- context
- conversation

Pinned Runtime VALID_TYPES (8):
- policy
- decision
- learning
- code
- error
- fix
- note
- task

### Exact token intersection

| Type token | Hub | Runtime | Mapping disposition |
|---|---|---|---|
| decision | yes | yes | Token overlap only; semantic equivalence still requires domain-owner acceptance |
| learning | yes | yes | Token overlap only; semantic equivalence still requires domain-owner acceptance |
| error | yes | yes | Token overlap only; semantic equivalence still requires domain-owner acceptance |
| fix | yes | yes | Token overlap only; semantic equivalence still requires domain-owner acceptance |

### Runtime-only tokens

| Type | Hub representation | Safe automatic mapping |
|---|---|---|
| policy | none | NO |
| code | none | NO |
| note | none | NO |
| task | none | NO |

### Hub-only tokens

| Type | Runtime representation | Safe automatic mapping |
|---|---|---|
| pattern | none | NO |
| preference | none | NO |
| config | none | NO |
| context | none | NO |
| conversation | none | NO |

No mapping such as policy→decision, code→learning, task→note, or pattern→learning is authorized by the source. Same-name tokens are not, by themselves, proof of identical semantics.

## 2. Field and constraint lattice

| Concept | Hub domain / tool | Pinned Runtime | Risk |
|---|---|---|---|
| id | UUID string | SERIAL numeric | Wire identity mismatch |
| type | 9-value Hub enum | 8-value Runtime enum | Partial, non-total overlap |
| content | 1-10,000 chars in save tool | 1-50,000 chars | Hub is more restrictive |
| summary | optional, max 200 | not persisted | Silent loss if mapped to legacy append |
| tags | required, 1-10; tool normalizes lowercase/trim | optional, 0-20; each <=255; empty strings accepted | Requiredness and item semantics differ |
| refs | not exposed in brain_save input | optional, 0-20 strings <=255 | Runtime field has no direct Hub save field |
| source | required object with tool and optional provenance fields | not persisted | Provenance loss |
| metadata | optional object | not persisted | Confidence/contentHash/context loss |
| timestamp | timestamp string | created_at | Name/representation adapter required |
| stats | totalEntries/by type/by source/storage size | total/by_type with last_entry | Response shape incomplete |
| delete | Hub client calls DELETE by UUID | absent | Unsupported operation |
| search mode | keyword/hybrid/semantic | no mode; tag and q only | Capability mismatch |

## 3. Required adapter invariants

A future ACL/Transport may proceed only after the Runtime target is chosen and the following rules are accepted:

1. Never silently coerce a type from one set into the other.
2. Reject unsupported types before network dispatch; do not create a partial write.
3. Do not silently drop summary, source, metadata, or refs. Either persist them through an explicitly adopted contract or return a structured unsupported-field error.
4. Keep Hub UUID identity distinct from Runtime numeric identity if a compatibility layer is adopted; never stringify a numeric ID and present it as a UUID.
5. Preserve timestamps with explicit mapping from created_at; never synthesize source or timestamp values.
6. Align limits conservatively and publish one contract at the MCP boundary.
7. Search can expose only capabilities actually implemented by the chosen Runtime.
8. No automatic append retry after ambiguous dispatch unless the selected Backend has verified receiver-side idempotency.
9. Keep ordinary interaction non-persistent; Auto-Memory writes remain explicit through brain_observe.
10. Contract tests must prove both the positive mapping and every rejected/lossy mapping.

## 4. Separate fork candidate

Backend PR #1 at 45b120... adds a separate canonical BrainEntry surface with the Hub's 9-type enum, UUID identifiers, summary/source/metadata, and idempotency. It retains the old memory table and /memory/* routes. The inspected SQL/source uses brain_entries for /api/brain/* and memory for /memory/*, with no cross-table synchronization observed.

The current PR35 head is 2cdd0c883b157214b985ddcb256264f0dc4f615d. E2E run 46735554180 (job 142958327978) checked out Backend 45b120ab5040656cddafb445c34086d8164b4111, verified that exact SHA, and passed 1 real Hub BrainClient integration test against disposable PostgreSQL 16. Hub CI run 46735554257 also passed. The previous PR35 head 224a80... and run 46731803407 are HISTORICAL. This E2E evidence covers the canonical candidate API path only; it does not prove legacy-to-canonical visibility or migrate legacy rows. The fork candidate remains separate from the official read-only Runtime authority.

## 5. Domain decision required before implementation

No lossless total mapping exists between the Hub domain and the pinned Runtime legacy model. The project must choose one of:

- Adopt the fork candidate as the successor Runtime and explicitly decide how legacy memory rows converge into canonical BrainEntry storage; or
- Keep the official legacy Runtime authoritative and constrain the Hub-facing capability set to what that Runtime can truly persist; or
- Define a versioned superset domain and an explicit compatibility migration before exposing one unified memory surface.

This document does not select or implement one of these alternatives.
