// Persistent content-hash store for auto-memory deduplication (two-phase).
//
//   pending   = pre-dispatch reservation; expires after its lease.
//   unknown   = a write may have been dispatched; durable quarantine, no expiry.
//   committed = the save is confirmed; retained for the dedup window.
//
// A possibly dispatched write must never become claimable merely because its
// lease elapsed. UNKNOWN is intentionally non-expiring until authoritative
// reconciliation is available. This favors duplicate-write safety over liveness.
//
// Uses better-sqlite3 when available; falls back to in-process Map.
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { leaseMinutesToMs, MAX_EFFECTIVE_LEASE_MS } from './time-budget.js';

const require = createRequire(import.meta.url);

export type DedupState = 'pending' | 'unknown' | 'committed';

/** What an operator established, out of band, about a quarantined (UNKNOWN) write. */
export type UnknownOutcome = 'not_stored' | 'stored';

export interface UnknownEntrySummary {
  /** First 12 hex characters of the content hash; the full hash is never exposed. */
  hashPrefix: string;
  unknownSince: number | null;
}

export interface ResolveUnknownOptions {
  outcome: UnknownOutcome;
  /** Operator identity recorded in the audit trail. */
  operator: string;
  /** Minimum age guard. This is only a delay, not proof that the external request completed. */
  minAgeMs: number;
  /** Retention of a `stored` outcome as a committed entry (minutes). Defaults to 30. */
  ttlMinutes?: number;
  note?: string;
  now?: number;
}

export type ResolveUnknownResult =
  | { ok: true; hashPrefix: string; outcome: UnknownOutcome }
  | { ok: false; reason: 'invalid_prefix' | 'not_found' | 'ambiguous' | 'too_recent' | 'in_flight' | 'missing_timestamp' };

/** Read-only preview of what `resolveUnknown` would do; never changes state. */
export type InspectUnknownResult =
  | { ok: true; hashPrefix: string; unknownSince: number; eligibleAt: number; budgetKnown: boolean }
  | { ok: false; reason: 'invalid_prefix' | 'not_found' | 'ambiguous' | 'too_recent' | 'in_flight' | 'missing_timestamp' };

export interface ResolutionRecord {
  at: number;
  hashPrefix: string;
  outcome: UnknownOutcome;
  operator: string;
  note: string | null;
}

const HASH_PREFIX_PATTERN = /^[0-9a-f]{8,64}$/;
export const DEFAULT_RESOLVE_TTL_MINUTES = 30;

export interface DedupStore {
  /** Which backend is actually in use (observability: memory means no cross-process dedup). */
  readonly backend: 'sqlite' | 'memory';
  /** True when a committed, pending, or quarantined unknown entry exists. */
  has(hash: string): boolean;
  /** State of the live entry for `hash`, or null. */
  status(hash: string): DedupState | null;
  /** Atomically reserve `hash` for `leaseMinutes`. Returns an owner token, or null when blocked. */
  claim(hash: string, leaseMinutes: number): string | null;
  /** Atomically quarantine the current owner's pending claim before external write dispatch. */
  markUnknown(hash: string, token: string, inFlightBudgetMs?: number): boolean;
  /** Read-only: which single UNKNOWN row a prefix identifies and when an operator may resolve it. */
  inspectUnknown(hashPrefix: string, options: { minAgeMs: number; now?: number }): InspectUnknownResult;
  /** Remove UNKNOWN only when the same owner proves the request was never dispatched. */
  revertUnknown(hash: string, token: string): boolean;
  /** Commit only the matching current owner; stale owners must never overwrite another claim. */
  commit(hash: string, token: string, ttlMinutes: number): boolean;
  /** Deletes the entry only if it is still the caller's PENDING reservation. UNKNOWN is never released. */
  release(hash: string, token: string): void;
  /** Record a committed entry only when no reservation or quarantine currently exists. */
  add(hash: string, ttlMinutes: number): void;
  /** Safe operational summary of quarantined UNKNOWN rows; never exposes hashes or owner tokens. */
  unknownStats(): { count: number; oldestAt: number | null };
  /** Operator-only (CLI, never an MCP tool): quarantined rows, oldest first, hash prefixes only. */
  listUnknown(limit?: number): UnknownEntrySummary[];
  /**
   * Operator-only, atomic and audited resolution of exactly one UNKNOWN row identified by a unique
   * hash prefix. `not_stored` makes the content claimable again; `stored` commits it. Never touches
   * pending or committed rows.
   */
  resolveUnknown(hashPrefix: string, options: ResolveUnknownOptions): ResolveUnknownResult;
  /** Operator-only: most recent resolutions first. */
  listResolutions(limit?: number): ResolutionRecord[];
  purgeExpired(): number;
  size(): number;
  close(): void;
}

interface MemoryEntry {
  exp: number;
  state: DedupState;
  owner: string | null;
  unknownSince: number | null;
  /** Earliest time an operator may resolve this UNKNOWN (the request cannot still be in flight). */
  resolveNotBefore?: number | null;
}

class MemoryDedupStore implements DedupStore {
  readonly backend = 'memory' as const;
  private readonly entries = new Map<string, MemoryEntry>();
  private readonly resolutions: ResolutionRecord[] = [];

  private live(hash: string): MemoryEntry | undefined {
    const e = this.entries.get(hash);
    if (!e) return undefined;
    if (e.state !== 'unknown' && Date.now() > e.exp) {
      this.entries.delete(hash);
      return undefined;
    }
    return e;
  }

  has(hash: string): boolean {
    return this.live(hash) !== undefined;
  }

  status(hash: string): DedupState | null {
    return this.live(hash)?.state ?? null;
  }

  claim(hash: string, leaseMinutes: number): string | null {
    assertValidLease(leaseMinutes);
    if (this.live(hash)) return null;
    const owner = randomUUID();
    this.entries.set(hash, { exp: Date.now() + leaseMinutes * 60_000, state: 'pending', owner, unknownSince: null });
    return owner;
  }

  markUnknown(hash: string, token: string, inFlightBudgetMs?: number): boolean {
    const e = this.live(hash);
    if (!e || e.state !== 'pending' || e.owner !== token) return false;
    const now = Date.now();
    const resolveNotBefore = notBefore(now, inFlightBudgetMs); // may throw: validate before mutating
    e.state = 'unknown';
    e.exp = Number.POSITIVE_INFINITY;
    e.unknownSince = now;
    e.resolveNotBefore = resolveNotBefore;
    return true;
  }

  revertUnknown(hash: string, token: string): boolean {
    const entry = this.entries.get(hash);
    if (!entry || entry.state !== 'unknown' || entry.owner !== token) return false;
    this.entries.delete(hash);
    return true;
  }

  commit(hash: string, token: string, ttlMinutes: number): boolean {
    const expiresAt = expiresAtForTtl(ttlMinutes);
    const e = this.live(hash);
    if (!e || e.state !== 'unknown' || e.owner !== token) {
      return false;
    }
    this.entries.set(hash, {
      exp: expiresAt,
      state: 'committed',
      owner: null,
      unknownSince: null,
    });
    return true;
  }

  release(hash: string, token: string): void {
    const e = this.entries.get(hash);
    if (e && e.state === 'pending' && e.owner === token) this.entries.delete(hash);
  }

  add(hash: string, ttlMinutes: number): void {
    const expiresAt = expiresAtForTtl(ttlMinutes);
    if (this.live(hash)) return;
    this.entries.set(hash, {
      exp: expiresAt,
      state: 'committed',
      owner: null,
      unknownSince: null,
    });
  }

  unknownStats(): { count: number; oldestAt: number | null } {
    let count = 0;
    let oldestAt: number | null = null;
    for (const entry of this.entries.values()) {
      if (entry.state !== 'unknown') continue;
      count += 1;
      if (entry.unknownSince !== null && (oldestAt === null || entry.unknownSince < oldestAt)) {
        oldestAt = entry.unknownSince;
      }
    }
    return { count, oldestAt };
  }

  listUnknown(limit = 100): UnknownEntrySummary[] {
    return [...this.entries.entries()]
      .filter(([, entry]) => entry.state === 'unknown')
      .map(([hash, entry]) => ({ hashPrefix: hash.slice(0, 12), unknownSince: entry.unknownSince }))
      .sort((a, b) => (a.unknownSince ?? 0) - (b.unknownSince ?? 0))
      .slice(0, normalizeLimit(limit));
  }

  resolveUnknown(hashPrefix: string, options: ResolveUnknownOptions): ResolveUnknownResult {
    const prefix = normalizePrefix(hashPrefix);
    if (!prefix) return { ok: false, reason: 'invalid_prefix' };
    const matches = [...this.entries.entries()].filter(
      ([hash, entry]) => entry.state === 'unknown' && hash.startsWith(prefix)
    );
    if (matches.length === 0) return { ok: false, reason: 'not_found' };
    if (matches.length > 1) return { ok: false, reason: 'ambiguous' };
    const [hash, entry] = matches[0];
    const now = options.now ?? Date.now();
    const blocked = resolveBlock(entry.unknownSince, entry.resolveNotBefore ?? null, now, options.minAgeMs);
    if (blocked) return { ok: false, reason: blocked };
    const expiresAt =
      options.outcome === 'stored'
        ? expiresAtForTtl(options.ttlMinutes ?? DEFAULT_RESOLVE_TTL_MINUTES, now)
        : 0;
    if (options.outcome === 'stored') {
      this.entries.set(hash, { exp: expiresAt, state: 'committed', owner: null, unknownSince: null });
    } else {
      this.entries.delete(hash);
    }
    this.resolutions.unshift({
      at: now,
      hashPrefix: hash.slice(0, 12),
      outcome: options.outcome,
      operator: normalizeOperator(options.operator),
      note: normalizeNote(options.note),
    });
    return { ok: true, hashPrefix: hash.slice(0, 12), outcome: options.outcome };
  }

  inspectUnknown(hashPrefix: string, options: { minAgeMs: number; now?: number }): InspectUnknownResult {
    const prefix = normalizePrefix(hashPrefix);
    if (!prefix) return { ok: false, reason: 'invalid_prefix' };
    const matches = [...this.entries.entries()].filter(
      ([hash, entry]) => entry.state === 'unknown' && hash.startsWith(prefix)
    );
    if (matches.length === 0) return { ok: false, reason: 'not_found' };
    if (matches.length > 1) return { ok: false, reason: 'ambiguous' };
    const [hash, entry] = matches[0];
    return inspectRow(hash, entry.unknownSince, entry.resolveNotBefore ?? null, options);
  }

  listResolutions(limit = 100): ResolutionRecord[] {
    return this.resolutions.slice(0, normalizeLimit(limit));
  }

  purgeExpired(): number {
    const now = Date.now();
    let n = 0;
    for (const [h, e] of this.entries) {
      if (e.state !== 'unknown' && now > e.exp) {
        this.entries.delete(h);
        n++;
      }
    }
    return n;
  }

  size(): number {
    return this.entries.size;
  }

  close(): void {
    this.entries.clear();
  }
}

class SqliteDedupStore implements DedupStore {
  readonly backend = 'sqlite' as const;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private db: any;

  constructor(dbPath: string, loadDriver: () => unknown = () => require('better-sqlite3')) {
    const Database = loadDriver() as new (
      path: string,
      opts?: { readonly?: boolean; timeout?: number }
    ) => {
      exec(sql: string): void;
      prepare(sql: string): {
        get(...params: unknown[]): unknown;
        all(...params: unknown[]): unknown[];
        run(...params: unknown[]): { changes: number };
      };
      close(): void;
    };

    mkdirSync(dirname(dbPath), { recursive: true });
    // better-sqlite3 defaults to a 5s synchronous busy wait, which can stall the Node event loop.
    // Bound lock contention to 100ms; callers fail closed on SQLITE_BUSY and may retry at the operation boundary.
    this.db = new Database(dbPath, { timeout: 100 });
    try {
      // Serialize additive schema changes and make the entire migration atomic.
      this.db.exec('BEGIN IMMEDIATE');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS content_hashes (
          hash TEXT PRIMARY KEY,
          expires_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_hashes_expires ON content_hashes(expires_at);
      `);
      // Additive, idempotent migration: rows written by older versions become 'committed'.
      for (const ddl of [
        "ALTER TABLE content_hashes ADD COLUMN state TEXT NOT NULL DEFAULT 'committed'",
        'ALTER TABLE content_hashes ADD COLUMN owner TEXT',
        'ALTER TABLE content_hashes ADD COLUMN unknown_since INTEGER',
        'ALTER TABLE content_hashes ADD COLUMN resolve_not_before INTEGER',
      ]) {
        try {
          this.db.exec(ddl);
        } catch (err) {
          if (!/duplicate column/i.test(err instanceof Error ? err.message : String(err))) throw err;
        }
      }
      this.db.exec(
        'CREATE INDEX IF NOT EXISTS idx_hashes_state_unknown_since ON content_hashes(state, unknown_since)'
      );
      // Append-only operator audit trail; additive, so older binaries ignore it.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS unknown_resolutions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          at INTEGER NOT NULL,
          hash_prefix TEXT NOT NULL,
          outcome TEXT NOT NULL,
          operator TEXT NOT NULL,
          note TEXT
        );
      `);
      this.db.exec('COMMIT');
    } catch (error) {
      // If any DDL step fails, restore the pre-migration schema before closing.
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // BEGIN may have failed; preserve the original error.
      }
      // A partially initialized native SQLite handle must never leak on schema/migration failure.
      try {
        this.db.close();
      } catch {
        // Preserve the original schema/migration error.
      }
      throw error;
    }
  }

  has(hash: string): boolean {
    return this.status(hash) !== null;
  }

  status(hash: string): DedupState | null {
    // Status is a read path: do not run a global DELETE here. In particular,
    // a read following a contended claim must not acquire another write lock.
    const row = this.db
      .prepare('SELECT state, expires_at AS expiresAt FROM content_hashes WHERE hash = ?')
      .get(hash) as { state: DedupState; expiresAt: number } | undefined;
    if (!row) return null;
    if (row.state !== 'unknown' && row.expiresAt < Date.now()) return null;
    return row.state;
  }

  claim(hash: string, leaseMinutes: number): string | null {
    assertValidLease(leaseMinutes);
    const now = Date.now();
    const owner = randomUUID();
    // One atomic statement replaces an expired row for this hash or inserts a
    // new reservation. Avoid a separate global purge DELETE before the claim:
    // concurrent processes otherwise contend on two writes and can raise SQLITE_BUSY.
    const result = this.db
      .prepare(
        `INSERT INTO content_hashes(hash, expires_at, state, owner, unknown_since)
         VALUES(?, ?, 'pending', ?, NULL)
         ON CONFLICT(hash) DO UPDATE SET
           expires_at = excluded.expires_at,
           state = 'pending',
           owner = excluded.owner,
           unknown_since = NULL,
           resolve_not_before = NULL
         WHERE content_hashes.state != 'unknown'
           AND content_hashes.expires_at < ?`
      )
      .run(hash, now + leaseMinutes * 60_000, owner, now);
    return result.changes === 1 ? owner : null;
  }

  markUnknown(hash: string, token: string, inFlightBudgetMs?: number): boolean {
    const now = Date.now();
    const result = this.db
      .prepare(
        `UPDATE content_hashes SET state = 'unknown', expires_at = ?, unknown_since = ?, resolve_not_before = ?
         WHERE hash = ? AND state = 'pending' AND owner = ? AND expires_at >= ?`
      )
      .run(Number.MAX_SAFE_INTEGER, now, notBefore(now, inFlightBudgetMs), hash, token, now);
    return result.changes === 1;
  }

  revertUnknown(hash: string, token: string): boolean {
    const result = this.db
      .prepare("DELETE FROM content_hashes WHERE hash = ? AND state = 'unknown' AND owner = ?")
      .run(hash, token);
    return result.changes === 1;
  }

  commit(hash: string, token: string, ttlMinutes: number): boolean {
    const now = Date.now();
    const expiresAt = expiresAtForTtl(ttlMinutes, now);
    const result = this.db
      .prepare(
        `UPDATE content_hashes SET state = 'committed', owner = NULL, expires_at = ?, unknown_since = NULL, resolve_not_before = NULL
         WHERE hash = ? AND owner = ?
           AND state = 'unknown'`
      )
      .run(expiresAt, hash, token);
    return result.changes === 1;
  }

  release(hash: string, token: string): void {
    this.db
      .prepare("DELETE FROM content_hashes WHERE hash = ? AND state = 'pending' AND owner = ?")
      .run(hash, token);
  }

  add(hash: string, ttlMinutes: number): void {
    const now = Date.now();
    const expiresAt = expiresAtForTtl(ttlMinutes, now);
    this.db
      .prepare(
        `INSERT INTO content_hashes(hash, expires_at, state, owner, unknown_since)
         VALUES(?, ?, 'committed', NULL, NULL)
         ON CONFLICT(hash) DO UPDATE SET
           expires_at = excluded.expires_at,
           state = 'committed',
           owner = NULL,
           unknown_since = NULL,
           resolve_not_before = NULL
         WHERE content_hashes.state != 'unknown'
           AND content_hashes.expires_at < ?`
      )
      .run(hash, expiresAt, now);
  }

  unknownStats(): { count: number; oldestAt: number | null } {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count, MIN(unknown_since) AS oldestAt FROM content_hashes WHERE state = 'unknown'")
      .get() as { count: number; oldestAt: number | null };
    return { count: row.count, oldestAt: row.oldestAt ?? null };
  }

  listUnknown(limit = 100): UnknownEntrySummary[] {
    const rows = this.db
      .prepare(
        "SELECT substr(hash, 1, 12) AS hashPrefix, unknown_since AS unknownSince FROM content_hashes WHERE state = 'unknown' ORDER BY unknown_since ASC LIMIT ?"
      )
      .all(normalizeLimit(limit)) as Array<{ hashPrefix: string; unknownSince: number | null }>;
    return rows.map((row) => ({ hashPrefix: row.hashPrefix, unknownSince: row.unknownSince ?? null }));
  }

  resolveUnknown(hashPrefix: string, options: ResolveUnknownOptions): ResolveUnknownResult {
    const prefix = normalizePrefix(hashPrefix);
    if (!prefix) return { ok: false, reason: 'invalid_prefix' };
    const now = options.now ?? Date.now();
    const ttlExpiry =
      options.outcome === 'stored'
        ? expiresAtForTtl(options.ttlMinutes ?? DEFAULT_RESOLVE_TTL_MINUTES, now)
        : null;

    // Keep ordinary DB operations on the short default busy timeout. Operator resolution is a
    // multi-statement atomic transaction, so allow a bounded 1s wait for a competing writer.
    const previousBusyTimeout = this.db.pragma('busy_timeout', { simple: true }) as number;
    this.db.pragma('busy_timeout = 1000');
    try {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const rows = this.db
          .prepare(
            "SELECT hash, unknown_since AS unknownSince, resolve_not_before AS resolveNotBefore FROM content_hashes WHERE state = 'unknown' AND substr(hash, 1, ?) = ? LIMIT 2"
          )
          .all(prefix.length, prefix) as Array<{
          hash: string;
          unknownSince: number | null;
          resolveNotBefore: number | null;
        }>;
        let result: ResolveUnknownResult;
        if (rows.length === 0) result = { ok: false, reason: 'not_found' };
        else if (rows.length > 1) result = { ok: false, reason: 'ambiguous' };
        else if (
          resolveBlock(rows[0].unknownSince, rows[0].resolveNotBefore ?? null, now, options.minAgeMs) !== null
        ) {
          result = {
            ok: false,
            reason: resolveBlock(rows[0].unknownSince, rows[0].resolveNotBefore ?? null, now, options.minAgeMs) as
              | 'too_recent'
              | 'in_flight'
              | 'missing_timestamp',
          };
        } else {
          const { hash } = rows[0];
          const changed =
            ttlExpiry === null
              ? this.db.prepare("DELETE FROM content_hashes WHERE hash = ? AND state = 'unknown'").run(hash)
              : this.db
                  .prepare(
                    \`UPDATE content_hashes SET state = 'committed', owner = NULL, expires_at = ?, unknown_since = NULL, resolve_not_before = NULL
                     WHERE hash = ? AND state = 'unknown'\`
                  )
                  .run(ttlExpiry, hash);
          if (changed.changes !== 1) {
            result = { ok: false, reason: 'not_found' };
          } else {
            this.db
              .prepare(
                'INSERT INTO unknown_resolutions(at, hash_prefix, outcome, operator, note) VALUES(?, ?, ?, ?, ?)'
              )
              .run(now, hash.slice(0, 12), options.outcome, normalizeOperator(options.operator), normalizeNote(options.note));
            result = { ok: true, hashPrefix: hash.slice(0, 12), outcome: options.outcome };
          }
        }
        this.db.exec('COMMIT');
        return result;
      } catch (error) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // Preserve the original failure.
        }
        throw error;
      }
    } finally {
      this.db.pragma(\`busy_timeout = \${previousBusyTimeout}\`);
    }
  }

  inspectUnknown(hashPrefix: string, options: { minAgeMs: number; now?: number }): InspectUnknownResult {
    const prefix = normalizePrefix(hashPrefix);
    if (!prefix) return { ok: false, reason: 'invalid_prefix' };
    const rows = this.db
      .prepare(
        "SELECT hash, unknown_since AS unknownSince, resolve_not_before AS resolveNotBefore FROM content_hashes WHERE state = 'unknown' AND substr(hash, 1, ?) = ? LIMIT 2"
      )
      .all(prefix.length, prefix) as Array<{
      hash: string;
      unknownSince: number | null;
      resolveNotBefore: number | null;
    }>;
    if (rows.length === 0) return { ok: false, reason: 'not_found' };
    if (rows.length > 1) return { ok: false, reason: 'ambiguous' };
    return inspectRow(rows[0].hash, rows[0].unknownSince, rows[0].resolveNotBefore ?? null, options);
  }

  listResolutions(limit = 100): ResolutionRecord[] {
    const rows = this.db
      .prepare(
        'SELECT at, hash_prefix AS hashPrefix, outcome, operator, note FROM unknown_resolutions ORDER BY id DESC LIMIT ?'
      )
      .all(normalizeLimit(limit)) as Array<{
      at: number;
      hashPrefix: string;
      outcome: UnknownOutcome;
      operator: string;
      note: string | null;
    }>;
    return rows.map((row) => ({ ...row, note: row.note ?? null }));
  }

  purgeExpired(): number {
    const result = this.db
      .prepare("DELETE FROM content_hashes WHERE state != 'unknown' AND expires_at < ?")
      .run(Date.now());
    return result.changes as number;
  }

  size(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM content_hashes').get() as {
      c: number;
    };
    return row.c;
  }

  close(): void {
    this.db.close();
  }
}

/** C0/C1 controls, DEL, line/paragraph separators and bidi overrides (log, terminal and display spoofing). */
// ZWNJ (U+200C) is deliberately kept: it is legitimate in Persian text.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u00ad\u180e\u200b\u200e\u200f\u2028\u2029\u061c\u2060-\u2064\u202a-\u202e\u2066-\u2069\ufeff\ufff9-\ufffb\u{e0000}-\u{e007f}]/gu;

/** Print-time sanitiser: rows written by older binaries or directly into the file may hold control characters. */
export function sanitizeForDisplay(value: unknown): string {
  return String(value ?? '').replace(CONTROL_CHARS, ' ');
}

/** `resolveNotBefore` for an UNKNOWN row: when the request's own timeout budget has certainly elapsed. */
function notBefore(now: number, inFlightBudgetMs: number | undefined): number | null {
  if (inFlightBudgetMs === undefined) return null;
  const at = now + inFlightBudgetMs;
  // A silent NULL would fail open (the entry would look like a legacy row), so reject bad budgets.
  if (!Number.isFinite(inFlightBudgetMs) || inFlightBudgetMs <= 0 || !Number.isSafeInteger(at)) {
    throw new RangeError('markUnknown: inFlightBudgetMs must be a positive finite number');
  }
  return at;
}

/** Why an operator may NOT resolve this row yet, or null when it is eligible. */
function resolveBlock(
  unknownSince: number | null,
  resolveNotBefore: number | null,
  now: number,
  minAgeMs: number
): 'missing_timestamp' | 'too_recent' | 'in_flight' | null {
  if (unknownSince === null) return 'missing_timestamp';
  if (resolveNotBefore !== null && now < resolveNotBefore) return 'in_flight';
  if (now - unknownSince < minAgeMs) return 'too_recent';
  return null;
}

function inspectRow(
  hash: string,
  unknownSince: number | null,
  resolveNotBefore: number | null,
  options: { minAgeMs: number; now?: number }
): InspectUnknownResult {
  const now = options.now ?? Date.now();
  const blocked = resolveBlock(unknownSince, resolveNotBefore, now, options.minAgeMs);
  if (blocked === 'missing_timestamp') return { ok: false, reason: blocked };
  const eligibleAt = Math.max((unknownSince as number) + options.minAgeMs, resolveNotBefore ?? 0);
  if (blocked) return { ok: false, reason: blocked };
  return {
    ok: true,
    hashPrefix: hash.slice(0, 12),
    unknownSince: unknownSince as number,
    eligibleAt,
    budgetKnown: resolveNotBefore !== null,
  };
}

function normalizePrefix(value: string): string | null {
  const prefix = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return HASH_PREFIX_PATTERN.test(prefix) ? prefix : null;
}

function normalizeLimit(limit: number): number {
  return Number.isInteger(limit) && limit > 0 ? Math.min(limit, 1000) : 100;
}

/** Audit fields are bounded and stripped of control characters (log/terminal injection). */
function normalizeOperator(value: string): string {
  const cleaned = String(value ?? '').replace(CONTROL_CHARS, ' ').trim().slice(0, 64);
  return cleaned || 'unknown';
}

function normalizeNote(value: string | undefined): string | null {
  if (value === undefined) return null;
  const cleaned = String(value).replace(CONTROL_CHARS, ' ').trim().slice(0, 200);
  return cleaned || null;
}

/** Claim leases must be exactly representable and never exceed the protocol's 24-hour bound. */
function assertValidLease(leaseMinutes: number): void {
  const milliseconds = leaseMinutesToMs(leaseMinutes, 'lease');
  if (milliseconds > MAX_EFFECTIVE_LEASE_MS) {
    throw new RangeError(`[DedupStore] lease must not exceed ${MAX_EFFECTIVE_LEASE_MS} milliseconds`);
  }
}

/** Deduplication TTLs may exceed the claim cap, but the absolute expiry must remain a safe integer. */
function expiresAtForTtl(ttlMinutes: number, now = Date.now()): number {
  const expiresAt = now + leaseMinutesToMs(ttlMinutes, 'ttlMinutes');
  if (!Number.isSafeInteger(expiresAt)) {
    throw new RangeError('[DedupStore] absolute TTL expiry exceeds the safe integer timestamp range');
  }
  return expiresAt;
}

/** In-process store (tests, or explicit opt-out of persistence). */
export function createMemoryDedupStore(): DedupStore {
  return new MemoryDedupStore();
}

export interface CreateDedupStoreOptions {
  /**
   * Fail closed: throw instead of falling back to the in-memory store when SQLite is unavailable.
   * Required in NODE_ENV=production, or when DEDUP_REQUIRE_SQLITE=1|true. Production cannot
   * override this with requireSqlite:false. The in-memory store has no cross-process or restart persistence.
   */
  requireSqlite?: boolean;
  /** Test seam: replaces `require('better-sqlite3')`. */
  loadDriver?: () => unknown;
}

/**
 * Where the dedup database lives (the same resolution `createDedupStore` uses), and whether the
 * location was configured explicitly rather than falling back to the cwd-dependent default.
 */
export function locateDedupDb(explicitPath?: string): { path: string; configured: boolean } {
  const configuredDbPath = process.env.DEDUP_DB_PATH?.trim();
  const configuredDataDir = process.env.DATA_DIR?.trim();
  const configuredEnvPath = configuredDbPath ||
    (configuredDataDir ? join(configuredDataDir, '.data', 'auto-memory-dedup.sqlite') : undefined);
  const configuredPath = explicitPath || configuredEnvPath;
  const path =
    configuredPath ||
    join(process.cwd(), '.data', 'auto-memory-dedup.sqlite');

  if (process.env.NODE_ENV === 'production' && (!configuredPath || !isAbsolute(configuredPath))) {
    throw new Error(
      '[DedupStore] production requires an absolute DEDUP_DB_PATH or DATA_DIR; refusing a cwd-dependent SQLite location'
    );
  }
  return { path, configured: Boolean(configuredPath) };
}

export function createDedupStore(explicitPath?: string, options: CreateDedupStoreOptions = {}): DedupStore {
  const requireSqlite =
    process.env.NODE_ENV === 'production' ||
    options.requireSqlite === true ||
    ['1', 'true'].includes((process.env.DEDUP_REQUIRE_SQLITE ?? '').toLowerCase());
  const { path } = locateDedupDb(explicitPath);

  try {
    return new SqliteDedupStore(path, options.loadDriver);
  } catch (err) {
    if (requireSqlite) {
      throw new Error(
        `[DedupStore] SQLite is required (production or DEDUP_REQUIRE_SQLITE) but unavailable: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err }
      );
    }
    console.error(
      '[DedupStore] SQLite unavailable, using in-memory fallback (no cross-process dedup):',
      err instanceof Error ? err.message : err
    );
    return new MemoryDedupStore();
  }
}