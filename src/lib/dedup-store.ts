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
  /** Bind this local store to one authenticated Backend identity; mismatch fails closed. */
  bindIdentity(identity: string): void;
  /** Which backend is actually in use (observability: memory means no cross-process dedup). */
  readonly backend: 'sqlite' | 'memory';
  /** True when a committed, pending, or quarantined unknown entry exists. */
  has(hash: string): boolean;
  /** State of the live entry for `hash`, or null. */
  status(hash: string): DedupState | null;
  /** Atomically reserve `hash` for `leaseMinutes`. Returns an owner token, or null when blocked. */
  claim(hash: string, leaseMinutes: number): string | null;
  /** Atomically quarantine the current owner's pending claim before external write dispatch. */
  markUnknown(hash: string, token: string, inFlightBudgetMs?: number, operationId?: string, sourceTool?: 'manual' | 'auto-memory'): boolean;
  /** Read the stable receiver idempotency key from an UNKNOWN row; null for legacy rows. */
  unknownOperationId(hash: string): string | null;
  /** Read the normalized source tool of the original UNKNOWN write; null for legacy rows. */
  unknownSourceTool(hash: string): 'manual' | 'auto-memory' | null;
  /** Promote only the UNKNOWN row carrying this exact operation id after a positive backend receipt. */
  reconcileUnknown(hash: string, operationId: string, ttlMinutes: number): boolean;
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
  /** Earliest time an operator may resolve this row while the original Brain request may still complete. */
  resolveNotBefore?: number | null;
  operationId?: string | null;
  sourceTool?: 'manual' | 'auto-memory' | null;
}

class MemoryDedupStore implements DedupStore {
  readonly backend = 'memory' as const;
  private boundIdentity: string | null = null;
  private readonly entries = new Map<string, MemoryEntry>();
  private readonly resolutions: ResolutionRecord[] = [];

  bindIdentity(identity: string): void {
    if (typeof identity !== 'string' || identity.length < 1 || identity.length > 1024) {
      throw new Error('[DedupStore] invalid authenticated identity binding');
    }
    if (this.boundIdentity !== null && this.boundIdentity !== identity) {
      throw new Error('[DedupStore] identity mismatch; refusing cross-tenant Dedup access');
    }
    if (this.boundIdentity === null && this.entries.size > 0) {
      throw new Error('[DedupStore] refusing to bind a non-empty legacy Dedup store without proven identity');
    }
    this.boundIdentity = identity;
  }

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
    this.entries.set(hash, { exp: Date.now() + leaseMinutes * 60_000, state: 'pending', owner, unknownSince: null, resolveNotBefore: null });
    return owner;
  }

  markUnknown(hash: string, token: string, inFlightBudgetMs?: number, operationId?: string, sourceTool?: 'manual' | 'auto-memory'): boolean {
    if (operationId !== undefined && (operationId.length < 1 || operationId.length > 255 || operationId.trim().length === 0 || !/^[\x21-\x7E]+$/.test(operationId))) throw new Error('Invalid operationId');
    if (sourceTool !== undefined && sourceTool !== 'manual' && sourceTool !== 'auto-memory') throw new Error('Invalid sourceTool');
    const e = this.live(hash);
    if (!e || e.state !== 'pending' || e.owner !== token) return false;
    const now = Date.now();
    const resolveNotBefore = notBefore(now, inFlightBudgetMs); // validate before mutating PENDING
    e.state = 'unknown';
    e.exp = Number.POSITIVE_INFINITY;
    e.unknownSince = now;
    e.resolveNotBefore = resolveNotBefore;
    e.operationId = operationId ?? null;
    e.sourceTool = sourceTool ?? null;
    return true;
  }

  unknownOperationId(hash: string): string | null {
    const entry = this.live(hash);
    return entry?.state === 'unknown' ? entry.operationId ?? null : null;
  }

  unknownSourceTool(hash: string): 'manual' | 'auto-memory' | null {
    const entry = this.live(hash);
    return entry?.state === 'unknown' ? entry.sourceTool ?? null : null;
  }

  reconcileUnknown(hash: string, operationId: string, ttlMinutes: number): boolean {
    const expiresAt = expiresAtForTtl(ttlMinutes);
    const entry = this.entries.get(hash);
    if (!entry || entry.state !== 'unknown' || entry.operationId !== operationId) return false;
    this.entries.set(hash, { exp: expiresAt, state: 'committed', owner: null, unknownSince: null, resolveNotBefore: null, operationId: null });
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
      resolveNotBefore: null,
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
      resolveNotBefore: null,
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
    assertResolveOptions(options);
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
      this.entries.set(hash, { exp: expiresAt, state: 'committed', owner: null, unknownSince: null, resolveNotBefore: null });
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
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS dedup_identity (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          identity TEXT NOT NULL
        );
      `);
      // Additive, idempotent migration: rows written by older versions become 'committed'.
      for (const ddl of [
        "ALTER TABLE content_hashes ADD COLUMN state TEXT NOT NULL DEFAULT 'committed'",
        'ALTER TABLE content_hashes ADD COLUMN owner TEXT',
        'ALTER TABLE content_hashes ADD COLUMN unknown_since INTEGER',
        'ALTER TABLE content_hashes ADD COLUMN resolve_not_before INTEGER',
        'ALTER TABLE content_hashes ADD COLUMN operation_id TEXT',
        'ALTER TABLE content_hashes ADD COLUMN source_tool TEXT',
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
      // Enforce UNKNOWN's non-expiring quarantine at the database boundary too.
      // Legacy writers only know (hash, expires_at): their expiry-only UPSERT
      // must not weaken quarantine, and legacy unscoped purges must not erase it.
      this.db.exec(`
        CREATE TRIGGER IF NOT EXISTS protect_unknown_expiry_update
        BEFORE UPDATE OF expires_at ON content_hashes
        WHEN OLD.state = 'unknown'
          AND NEW.state = 'unknown'
          AND NEW.expires_at != OLD.expires_at
        BEGIN
          SELECT RAISE(ABORT, 'UNKNOWN quarantine expiry is immutable');
        END;
      `);
      this.db.exec(`
        CREATE TRIGGER IF NOT EXISTS protect_unknown_delete
        BEFORE DELETE ON content_hashes
        WHEN OLD.state = 'unknown'
        BEGIN
          SELECT RAISE(ABORT, 'UNKNOWN quarantine cannot be deleted');
        END;
      `);
      // Older Hub binaries predate operation_id and therefore do not clear it
      // in their UPDATE statements. If such a binary moves an UNKNOWN row back
      // to PENDING (or COMMITTED), discard the old receiver key at the DB
      // boundary so a later write can never inherit a stale receipt identity.
      this.db.exec(`
        CREATE TRIGGER IF NOT EXISTS clear_source_tool_outside_unknown
        AFTER UPDATE OF state ON content_hashes
        WHEN NEW.state != 'unknown' AND NEW.source_tool IS NOT NULL
        BEGIN
          UPDATE content_hashes SET source_tool = NULL
          WHERE hash = NEW.hash AND source_tool = NEW.source_tool;
        END;
      `);
      this.db.exec(`
        CREATE TRIGGER IF NOT EXISTS clear_operation_id_outside_unknown
        AFTER UPDATE OF state ON content_hashes
        WHEN NEW.state != 'unknown' AND NEW.operation_id IS NOT NULL
        BEGIN
          UPDATE content_hashes SET operation_id = NULL
          WHERE hash = NEW.hash AND operation_id = NEW.operation_id;
        END;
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

  bindIdentity(identity: string): void {
    if (typeof identity !== 'string' || identity.length < 1 || identity.length > 1024) {
      throw new Error('[DedupStore] invalid authenticated identity binding');
    }
    // BEGIN IMMEDIATE serializes first-bind attempts across every process sharing this file.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db.prepare('SELECT identity FROM dedup_identity WHERE singleton = 1').get() as { identity: string } | undefined;
      if (existing) {
        if (existing.identity !== identity) {
          throw new Error('[DedupStore] identity mismatch; refusing cross-tenant Dedup access');
        }
      } else {
        const rows = this.db.prepare('SELECT COUNT(*) AS count FROM content_hashes').get() as { count: number };
        if (rows.count !== 0) {
          throw new Error('[DedupStore] refusing to bind a non-empty legacy SQLite Dedup store without proven identity');
        }
        this.db.prepare('INSERT INTO dedup_identity(singleton, identity) VALUES (1, ?)').run(identity);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* preserve original error */ }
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
        `INSERT INTO content_hashes(hash, expires_at, state, owner, unknown_since, resolve_not_before)
         VALUES(?, ?, 'pending', ?, NULL, NULL)
         ON CONFLICT(hash) DO UPDATE SET
           expires_at = excluded.expires_at,
           state = 'pending',
           owner = excluded.owner,
           unknown_since = NULL,
           resolve_not_before = NULL,
           operation_id = NULL
         WHERE content_hashes.state != 'unknown'
           AND content_hashes.expires_at < ?`
      )
      .run(hash, now + leaseMinutes * 60_000, owner, now);
    return result.changes === 1 ? owner : null;
  }

  markUnknown(hash: string, token: string, inFlightBudgetMs?: number, operationId?: string, sourceTool?: 'manual' | 'auto-memory'): boolean {
    if (operationId !== undefined && (operationId.length < 1 || operationId.length > 255 || operationId.trim().length === 0 || !/^[\x21-\x7E]+$/.test(operationId))) throw new Error('Invalid operationId');
    if (sourceTool !== undefined && sourceTool !== 'manual' && sourceTool !== 'auto-memory') throw new Error('Invalid sourceTool');
    const now = Date.now();
    const resolveNotBefore = notBefore(now, inFlightBudgetMs); // validate before mutating PENDING
    const result = this.db
      .prepare(
        `UPDATE content_hashes SET state = 'unknown', expires_at = ?, unknown_since = ?, resolve_not_before = ?, operation_id = ?, source_tool = ?
         WHERE hash = ? AND state = 'pending' AND owner = ? AND expires_at >= ?`
      )
      .run(Number.MAX_SAFE_INTEGER, now, resolveNotBefore, operationId ?? null, sourceTool ?? null, hash, token, now);
    return result.changes === 1;
  }

  unknownOperationId(hash: string): string | null {
    const row = this.db.prepare("SELECT operation_id AS operationId FROM content_hashes WHERE hash = ? AND state = 'unknown'").get(hash) as { operationId: string | null } | undefined;
    return row?.operationId ?? null;
  }

  unknownSourceTool(hash: string): 'manual' | 'auto-memory' | null {
    const row = this.db.prepare("SELECT source_tool AS sourceTool FROM content_hashes WHERE hash = ? AND state = 'unknown'").get(hash) as { sourceTool: 'manual' | 'auto-memory' | null } | undefined;
    return row?.sourceTool ?? null;
  }

  reconcileUnknown(hash: string, operationId: string, ttlMinutes: number): boolean {
    const expiresAt = expiresAtForTtl(ttlMinutes);
    const result = this.db.prepare("UPDATE content_hashes SET state = 'committed', owner = NULL, expires_at = ?, unknown_since = NULL, resolve_not_before = NULL, operation_id = NULL WHERE hash = ? AND state = 'unknown' AND operation_id = ?").run(expiresAt, hash, operationId);
    return result.changes === 1;
  }

  revertUnknown(hash: string, token: string): boolean {
    // Preserve the database-level UNKNOWN delete guard for legacy clients.
    // The owner-aware recovery path first transitions inside one write transaction;
    // only the transaction-local marker is deletable, and rollback restores UNKNOWN.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const changed = this.db
        .prepare(
          "UPDATE content_hashes SET state = 'owner_reverted' WHERE hash = ? AND state = 'unknown' AND owner = ?"
        )
        .run(hash, token);
      if (changed.changes !== 1) {
        this.db.exec('COMMIT');
        return false;
      }
      const removed = this.db
        .prepare("DELETE FROM content_hashes WHERE hash = ? AND state = 'owner_reverted' AND owner = ?")
        .run(hash, token);
      if (removed.changes !== 1) {
        throw new Error('[DedupStore] owner recovery could not remove its transitioned UNKNOWN row');
      }
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Preserve the original failure.
      }
      throw error;
    }
  }

  commit(hash: string, token: string, ttlMinutes: number): boolean {
    const now = Date.now();
    const expiresAt = expiresAtForTtl(ttlMinutes, now);
    const result = this.db
      .prepare(
        `UPDATE content_hashes SET state = 'committed', owner = NULL, expires_at = ?, unknown_since = NULL, resolve_not_before = NULL, operation_id = NULL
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
        `INSERT INTO content_hashes(hash, expires_at, state, owner, unknown_since, resolve_not_before)
         VALUES(?, ?, 'committed', NULL, NULL, NULL)
         ON CONFLICT(hash) DO UPDATE SET
           expires_at = excluded.expires_at,
           state = 'committed',
           owner = NULL,
           unknown_since = NULL,
           resolve_not_before = NULL,
           operation_id = NULL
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
    assertResolveOptions(options);
    const prefix = normalizePrefix(hashPrefix);
    if (!prefix) return { ok: false, reason: 'invalid_prefix' };
    const now = options.now ?? Date.now();
    const ttlExpiry =
      options.outcome === 'stored'
        ? expiresAtForTtl(options.ttlMinutes ?? DEFAULT_RESOLVE_TTL_MINUTES, now)
        : null;

    // Operator resolution is a bounded, multi-statement write transaction.
    // Keep normal DB operations on the 100 ms timeout, but let this isolated
    // path wait up to 1000 ms for a competing SQLite writer. Restore the exact
    // prior connection timeout even when BEGIN, COMMIT or a statement fails.
    const previousBusyTimeout = this.db.pragma('busy_timeout', { simple: true }) as number;
    this.db.pragma('busy_timeout = 1000');
    try {
      // One immediate (write-locked) transaction: lookup, deadline check,
      // state transition and audit insertion commit together.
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
        if (rows.length === 0) {
          result = { ok: false, reason: 'not_found' };
        } else if (rows.length > 1) {
          result = { ok: false, reason: 'ambiguous' };
        } else {
          const blocked = resolveBlock(
            rows[0].unknownSince,
            rows[0].resolveNotBefore ?? null,
            now,
            options.minAgeMs
          );
          if (blocked) {
            result = { ok: false, reason: blocked };
          } else {
            const { hash } = rows[0];
            const changed =
              ttlExpiry === null
                ? this.db
                    .prepare("UPDATE content_hashes SET state = 'operator_resolved' WHERE hash = ? AND state = 'unknown'")
                    .run(hash)
                : this.db
                    .prepare(
                      `UPDATE content_hashes SET state = 'committed', owner = NULL, expires_at = ?, unknown_since = NULL, resolve_not_before = NULL, operation_id = NULL
                       WHERE hash = ? AND state = 'unknown'`
                    )
                    .run(ttlExpiry, hash);
            if (changed.changes !== 1) {
              result = { ok: false, reason: 'not_found' };
            } else {
              if (ttlExpiry === null) {
                const removed = this.db
                  .prepare("DELETE FROM content_hashes WHERE hash = ? AND state = 'operator_resolved'")
                  .run(hash);
                if (removed.changes !== 1) {
                  throw new Error('[DedupStore] operator resolution could not remove its transitioned UNKNOWN row');
                }
              }
              this.db
                .prepare(
                  'INSERT INTO unknown_resolutions(at, hash_prefix, outcome, operator, note) VALUES(?, ?, ?, ?, ?)'
                )
                .run(now, hash.slice(0, 12), options.outcome, normalizeOperator(options.operator), normalizeNote(options.note));
              result = { ok: true, hashPrefix: hash.slice(0, 12), outcome: options.outcome };
            }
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
      this.db.pragma('busy_timeout = ' + previousBusyTimeout);
    }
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

function assertResolveOptions(options: ResolveUnknownOptions): void {
  if (!options || typeof options !== 'object') {
    throw new TypeError('[DedupStore] resolve options must be an object');
  }
  if (options.outcome !== 'not_stored' && options.outcome !== 'stored') {
    throw new RangeError('[DedupStore] outcome must be not_stored or stored');
  }
  if (!Number.isSafeInteger(options.minAgeMs) || options.minAgeMs < 0) {
    throw new RangeError('[DedupStore] minAgeMs must be a non-negative safe integer');
  }
  if (options.now !== undefined && !Number.isSafeInteger(options.now)) {
    throw new RangeError('[DedupStore] now must be a safe integer timestamp');
  }
  // Validate stored TTLs before looking up or age-checking a row so Memory and
  // SQLite reject the same malformed operator input without backend-dependent
  // outcomes (for example, SQLite used to throw while Memory returned too_recent).
  if (options.outcome === 'stored') {
    expiresAtForTtl(options.ttlMinutes ?? DEFAULT_RESOLVE_TTL_MINUTES, options.now ?? Date.now());
  }
  if (typeof options.operator !== 'string') {
    throw new TypeError('[DedupStore] operator must be a string');
  }
  if (options.note !== undefined && typeof options.note !== 'string') {
    throw new TypeError('[DedupStore] note must be a string when supplied');
  }
}

function normalizePrefix(value: string): string | null {
  const prefix = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return HASH_PREFIX_PATTERN.test(prefix) ? prefix : null;
}
/** Compute the per-write deadline before transitioning PENDING to UNKNOWN. */
function notBefore(now: number, inFlightBudgetMs: number | undefined): number | null {
  if (inFlightBudgetMs === undefined) return null;
  const at = now + inFlightBudgetMs;
  if (!Number.isSafeInteger(inFlightBudgetMs) || inFlightBudgetMs <= 0 || !Number.isSafeInteger(at)) {
    throw new RangeError('markUnknown: inFlightBudgetMs must be a positive finite number');
  }
  return at;
}

/** Missing per-row deadlines are legacy rows and rely on the caller's conservative minimum age. */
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


function normalizeLimit(limit: number): number {
  return Number.isInteger(limit) && limit > 0 ? Math.min(limit, 1000) : 100;
}

/** Audit fields are bounded and stripped of control characters (log/terminal injection). */
function normalizeOperator(value: string): string {
  const cleaned = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 64);
  return cleaned || 'unknown';
}

function normalizeNote(value: string | undefined): string | null {
  if (value === undefined) return null;
  const cleaned = String(value).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200);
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

export function createDedupStore(explicitPath?: string, options: CreateDedupStoreOptions = {}): DedupStore {
  const identityBindingRequired =
    process.env.NODE_ENV === 'production' ||
    ['1', 'true'].includes((process.env.DEDUP_IDENTITY_BINDING_REQUIRED ?? '').toLowerCase());
  const requireSqlite =
    identityBindingRequired ||
    options.requireSqlite === true ||
    ['1', 'true'].includes((process.env.DEDUP_REQUIRE_SQLITE ?? '').toLowerCase());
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

  try {
    return new SqliteDedupStore(path, options.loadDriver);
  } catch (err) {
    if (requireSqlite) {
      throw new Error(
        `[DedupStore] SQLite is required (production, DEDUP_IDENTITY_BINDING_REQUIRED, or DEDUP_REQUIRE_SQLITE) but unavailable: ${err instanceof Error ? err.message : String(err)}`,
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