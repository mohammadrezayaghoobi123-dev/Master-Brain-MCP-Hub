# Change Authorization Record

## Record AUTH-2026-11-29-01

- **Date:** 2026-11-29
- **Authorizing principal:** Project owner, via explicit instruction in the ChatGPT conversation.
- **Authorization statement:** “Exactly-once کنش تضمین؛ مجوز صریح را ثبت کن؛ تمام اصلاحات لازم را مهندسی شده و اتمیک انجام بده سپس خصمانه و سختگیرانه بررسی کن بعد ثبت کن”
- **Scope authorized:** Engineering corrections and documentation/contract updates in the PR5 dependent chain and related idempotency/dedup behavior; recording authorization; creating a review branch and draft pull request for the changes; adding or modifying tests/specification and Hub client implementation needed to validate the corrected guarantee boundary, including stable full-request idempotency-key derivation and its tests.
- **Specifically authorized contract files:** `CONTRACTS/api_contract.md` and `CONTRACTS/data_contract.md`, including versioned revisions and changelog entries.
- **Excluded:** Merge, deployment, changes to default/main branches, secrets/credentials, external Backend mutation, production data or migrations, and claiming an end-to-end exactly-once guarantee without verified Backend-side idempotency.
- **Execution policy:** Changes must be isolated on a new branch, committed as one atomic commit where practicable, and subjected to hostile review. No existing PR branch or main/default branch is to be rewritten.
- **Evidence:** This authorization record is part of the review commit. The 2026-11-29 implementation follow-up adds canonical full-request idempotency keys in `src/brain/client.ts`, tests in `tests/brain-client.test.ts`, and matching contract/spec revisions. The source instruction is in the current conversation dated 2026-11-29.

## Meaning of “Exactly-once”

This authorization does not authorize an unsupported guarantee. The engineering target is end-to-end effectively-once persistence conditional on a Backend protocol that atomically reserves the idempotency key, persists the entry and replay result, and returns deterministic same-key replay. The Hub alone can provide local at-most-one dispatch behavior plus UNKNOWN quarantine, not exactly-once external persistence.

