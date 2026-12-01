# Exactly-once / Effectively-once Protocol — Requirements and Verification

**Status:** Normative protocol specification with candidate Backend implementation and PostgreSQL CI evidence; deployed-backend conformance remains unverified.  
**Authorized:** AUTH-2026-11-29-01  
**Scope:** Hub-to-Brain POST persistence.

## Required Backend transaction

The Backend MUST, in a single durable transaction or equivalent atomic operation:

1. Validate request and idempotency key.
2. Scope the key to the documented tenant/auth principal and endpoint operation.
3. If key is new, reserve it and persist the BrainEntry plus the canonical replay result.
4. Commit all three (key, entry, replay result) atomically.
5. Return the full persisted BrainEntry.

If the transaction aborts, none of the key reservation, entry, or replay-result records may remain. A crash after durable commit but before the response must be recoverable by replaying the same key.

## Replay rules

- Same key + same canonical request: return the same logical persisted BrainEntry; do not create a second entry.
- Same key + different canonical request: deterministic conflict (HTTP 409 recommended); no mutation.
- Concurrent same-key requests: exactly one entry may be created; all successful callers receive the same logical entry.
- Key retention must exceed the maximum client retry and operator reconciliation horizon. If key expiration is possible, it must be explicit and tested; after expiry, replay is not protected.
- Keys are not credentials. Authorization must be independently enforced.
- Canonical request comparison must be versioned and deterministic. Include every field whose difference should create a distinct logical write. The Hub serializes the request body once using `JSON.stringify`, sends that exact body, and derives a SHA-256 key from the parsed JSON wire value (`brain-entry-request-v1`, recursive object-key sorting, array order preserved). This keeps key identity aligned with actual wire semantics, including `toJSON` conversions. Auto-Memory's local interaction-content dedup key is separate and may suppress equivalent interactions across source/type.

## Canonicalization v1 (normative)

The Hub first computes `body = JSON.stringify(entry)` and sends that exact body. It then parses that body as JSON and canonicalizes the resulting JSON value as follows:

1. `null`, booleans, numbers, and strings are serialized with ECMAScript `JSON.stringify` semantics. This includes ECMAScript number formatting and string escaping; no Unicode normalization is applied.
2. For each object, sort member names using ECMAScript's default string sort (UTF-16 code-unit order), serialize each member name with `JSON.stringify`, and recursively canonicalize its value. No insignificant whitespace is emitted.
3. For arrays, preserve element order and recursively canonicalize each element.
4. UTF-8 encode `brain-entry-request-v1\\n` followed by the canonical JSON string, then compute SHA-256 and encode the digest as 64 lowercase hexadecimal characters.

The algorithm is intentionally defined over the parsed JSON wire value, not the pre-serialization JavaScript object. Backend implementations MUST pass the conformance vector below before claiming compatibility.

**Conformance vector**

- Request object: `{ type: "decision", content: "A", tags: ["x", "y"], source: { tool: "manual" } }`
- Canonical JSON: `{"content":"A","source":{"tool":"manual"},"tags":["x","y"],"type":"decision"}`
- SHA-256 input: UTF-8 bytes of `brain-entry-request-v1\\n{"content":"A","source":{"tool":"manual"},"tags":["x","y"],"type":"decision"}`
- Expected `Idempotency-Key`: `15209cbab1cbf5e29197f79d9d6ac073af3873fdbdde5d369e7c3828d1997728`

## Hub behavior and safety invariants

- Persistent SQLite is required in production; in-memory fallback cannot claim cross-process or restart safety.
- Claim and transition to UNKNOWN must succeed before dispatch. Failure before this point must not dispatch.
- UNKNOWN is durable, non-expiring, and not retried automatically.
- A response is confirmed only for HTTP 200/201 and a valid complete BrainEntry.
- Ambiguous post-dispatch failures remain UNKNOWN.
- Only an operator with out-of-band evidence may resolve UNKNOWN as stored/not_stored; resolution is audited transactionally.
- Never claim exactly-once from client tests alone.

## Candidate Backend implementation evidence

A candidate implementation of the canonical contract is present in Draft PR #1 in repository mohammadrezayaghoobi123-dev/Master_Brain, branch fix/runtime-hardening-20261201, source commit a8718d4ca865a6932264dc64f7cd750bb0cd1cbe.

- Runtime Build and Contract CI run 46670817987 completed successfully on that exact commit.
- CI applied a disposable PostgreSQL 16 schema and both additive migrations, then passed 13 tests with 0 failures and 0 skipped tests.
- The contract integration test exercised concurrent same-key writes (one row and one replay), same-key/different-request conflict, full BrainEntry response shape, recent/search/stats reads, delete, and explicit 501 handling for unsupported semantic search.
- The same workflow completed the production dependency audit, built the container, and passed the container health smoke test.

Evidence boundary: this is a Draft branch against a disposable CI database. It does not prove that the branch has been independently reviewed, merged, deployed, or configured in any live Backend environment. The current adapter is a single-service-token design with a global idempotency-key namespace; multi-tenant key scoping is not implemented. A process-crash/restart-after-commit test and a live deployed-version conformance test remain outstanding. Therefore end-to-end effectively-once persistence is still NOT VERIFIED for a deployed environment.

## Verification plan (Backend integration tests required)

| Test | Expected |
|---|---|
| New key | Exactly one entry + durable replay record |
| Same key, same payload, sequential replay | Same entry ID; count remains 1 |
| Same key, same payload, concurrent requests | One entry ID; count remains 1 |
| Same key, different payload | Conflict; no second entry; original unchanged |
| Inject failure before commit | No entry and no key/replay record |
| Inject crash after commit before response | Replay returns committed entry; no duplicate |
| Restart Backend after commit | Replay remains protected |
| Expiration/retention boundary | Defined behavior; no silent early expiry |
| Unauthorized caller | Cannot use another principal's key/result |
| Canonicalization version change | Explicit compatibility behavior |

## Evidence required before production claim

- Backend repository, deployed version/commit, and environment identity.
- Test output and CI run IDs for the above cases against that exact version.
- Database uniqueness/transaction evidence (schema and transaction code review).
- Retention and key-scope configuration.
- Concurrency test and crash/restart test.
- Independent review of Backend implementation and integration tests.

Until these artifacts exist, status is **NOT VERIFIED** and end-to-end exactly-once is **NOT GUARANTEED**. The Hub-only guarantee is limited to local at-most-one active dispatch per content hash under the stated SQLite assumptions plus durable UNKNOWN quarantine.
