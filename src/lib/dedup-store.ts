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
import { autoMemoryOperationId } from './hash.js';
import { mkdirSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { leaseMinutesToMs, MAX_EFFECTIVE_LEASE_MS } from './time-budget.js';

const require = createRequire(import.meta.url);

export type DedupState = 'pending' | 'unknown' | 'committed';

/** Historical outcome label; new NOT_STORED transitions require Backend terminalization and are currently refused. */
export type UnknownOutcome = 'not_stored' | 'stored';

export interface UnknownEntrySummary {
  /** First 12 hex characters of the content hash; the full hash is never exposed. */
  hashPrefix: string;
  unknownSince: number | null;
  /** Derived receipt key for the claim; never exposes the persisted owner token. */
  operationId: string | null;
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
  | { ok: false; reason: 'invalid_prefix' | 'not_found' | 'ambiguous' | 'too_recent' | 'in_flight' | 'missing_timestamp' | 'receipt_mismatch' | 'terminalization_required' };

export type ReconcileUnknownReceipt =
  | { found: false; terminalized?: false }
  | { operationId: string; found: false; terminalized: true; fenceId: string; terminalizedAt: string }
  | { operationId: string; found: true; contentHash: string };

export type ReconcileUnknownOptions = Omit<ResolveUnknownOptions, 'outcome'>;

export type ReconcileEligibilityResult =
  | { ok: true; hashPrefix: string }
  | { ok: false; reason: 'not_found' | 'ambiguous' | 'missing_timestamp' | 'in_flight' | 'too_recent' };

export interface ResolutionRecord {
  at: number;
  hashPrefix: string;
  outcome: UnknownOutcome;
  operator: string;
  note: string | null;
  backendOperationId?: string | null;
  backendFenceId?: string | null;
  backendTerminalizedAt?: string | null;
}

const HASH_PREFIX_PATTERN = /^[0-9a-f]{8,64}$/;
export const DEFAULT_RESOLVE_TTL_MINUTES = 30;

export interface DedupStore {
  /** Bind persistent local state to the authenticated Backend service scope; fail closed on legacy/unmatched state. */
  bindTenant(orgId: string, projectId: string): void;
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
   * hash prefix. Manual `not_stored` is refused; operation-ID-bound reconciliation may release
   * only after a validated atomic Backend terminalization proof. Never touches pending or committed rows.
   */
  resolveUnknown(hashPrefix: string, options: ResolveUnknownOptions): ResolveUnknownResult;
  /** Read-only age and ownership check before an irreversible Backend terminalization request. */
  checkReconcileEligibility(operationId: string, options: ReconcileUnknownOptions): ReconcileEligibilityResult;
  /** Reconcile exactly one UNKNOWN claim against an authoritative Backend operation receipt. */
  reconcileUnknown(operationId: string, receipt: ReconcileUnknownReceipt, options: ReconcileUnknownOptions): ResolveUnknownResult;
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
}

class MemoryDedupStore implements DedupStore {
  readonly backend = 'memory' as const;
  private tenantScope: { orgId: string; projectId: string } | null = null;
  private readonly entries = new Map<string, MemoryEntry>();
  private readonly resolutions: ResolutionRecord[] = [];

  bindTenant(orgId: string, projectId: string): void {
    assertTenantIdentity(orgId, projectId);
    if (this.tenantScope === null) {
      if (this.entries.size > 0) {
        throw new Error('[DedupStore] cannot bind a non-empty unscoped memory store to a tenant');
      }
      this.tenantScope = { orgId, projectId };
      return;
    }
    if (this.tenantScope.orgId !== orgId || this.tenantScope.projectId !== projectId) {
      throw new Error('[DedupStore] tenant identity mismatch; refusing to reuse local dedup state');
    }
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

  markUnknown(hash: string, token: string, inFlightBudgetMs?: number): boolean {
    const e = this.live(hash);
    if (!e || e.state !== 'pending' || e.owner !== token) return false;
    const now = Date.now();
    const resolveNotBefore = notBefore(now, inFlightBudgetMs); // validate before mutating PENDING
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
      .map(([hash, entry]) => ({
        hashPrefix: hash.slice(0, 12),
        unknownSince: entry.unknownSince,
        operationId: entry.owner ? autoMemoryOperationId(entry.owner) : null,
      }))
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
    if (entry.unknownSince === null) return { ok: false, reason: 'missing_timestamp' };
    if (options.outcome === 'not_stored') return { ok: false, reason: 'terminalization_required' };
    const blocked = resolveBlock(entry.unknownSince, entry.resolveNotBefore ?? null, now, options.minAgeMs);
    if (blocked) return { ok: false, reason: blocked };
    const expiresAt = expiresAtForTtl(options.ttlMinutes ?? DEFAULT_RESOLVE_TTL_MINUTES, now);
    this.entries.set(hash, { exp: expiresAt, state: 'committed', owner: null, unknownSince: null, resolveNotBefore: null });
    this.resolutions.unshift({
      at: now,
      hashPrefix: hash.slice(0, 12),
      outcome: 'stored',
      operator: normalizeOperator(options.operator),
      note: normalizeNote(options.note),
    });
    return { ok: true, hashPrefix: hash.slice(0, 12), outcome: 'stored' };
  }
  checkReconcileEligibility(operationId: string, options: ReconcileUnknownOptions): ReconcileEligibilityResult {
    assertResolveOptions({ ...options, outcome: 'not_stored' });
    if (typeof operationId !== 'string' || !/^auto-memory-[0-9a-f]{64}$/.test(operationId)) {
      throw new TypeError('[DedupStore] invalid Auto-Memory operation ID');
    }
    const matches = [...this.entries.entries()].filter(
      ([, entry]) => entry.state === 'unknown' && entry.owner !== null && safeOperationId(entry.owner) === operationId
    );
    if (matches.length === 0) return { ok: false, reason: 'not_found' };
    if (matches.length > 1) return { ok: false, reason: 'ambiguous' };
    const [hash, entry] = matches[0];
    const blocked = resolveBlock(entry.unknownSince, entry.resolveNotBefore ?? null, options.now ?? Date.now(), options.minAgeMs);
    return blocked ? { ok: false, reason: blocked } : { ok: true, hashPrefix: hash.slice(0, 12) };
  }

  reconcileUnknown(operationId: string, receipt: ReconcileUnknownReceipt, options: ReconcileUnknownOptions): ResolveUnknownResult {
    assertReconcileOptions(operationId, receipt, options);
    const matches = [...this.entries.entries()].filter(
      ([, entry]) => entry.state === 'unknown' && entry.owner !== null && safeOperationId(entry.owner) === operationId
    );
    if (matches.length === 0) return { ok: false, reason: 'not_found' };
    if (matches.length > 1) return { ok: false, reason: 'ambiguous' };
    const [hash, entry] = matches[0];
    const now = options.now ?? Date.now();
    if (entry.unknownSince === null) return { ok: false, reason: 'missing_timestamp' };
    if (!receipt.found) {
      if (receipt.terminalized !== true) return { ok: false, reason: 'terminalization_required' };
      const blocked = resolveBlock(entry.unknownSince, entry.resolveNotBefore ?? null, now, options.minAgeMs);
      if (blocked) return { ok: false, reason: blocked };
      this.entries.delete(hash);
      this.resolutions.unshift({
        at: now,
        hashPrefix: hash.slice(0, 12),
        outcome: 'not_stored',
        operator: normalizeOperator(options.operator),
        note: normalizeNote(options.note),
        backendOperationId: operationId,
        backendFenceId: receipt.fenceId,
        backendTerminalizedAt: receipt.terminalizedAt,
      });
      return { ok: true, hashPrefix: hash.slice(0, 12), outcome: 'not_stored' };
    }
    if (receipt.contentHash !== hash) return { ok: false, reason: 'receipt_mismatch' };
    const expiresAt = expiresAtForTtl(options.ttlMinutes ?? DEFAULT_RESOLVE_TTL_MINUTES, now);
    this.entries.set(hash, { exp: expiresAt, state: 'committed', owner: null, unknownSince: null, resolveNotBefore: null });
    this.resolutions.unshift({
      at: now,
      hashPrefix: hash.slice(0, 12),
      outcome: 'stored',
      operator: normalizeOperator(options.operator),
      note: normalizeNote(options.note),
      backendOperationId: operationId,
    });
    return { ok: true, hashPrefix: hash.slice(0, 12), outcome: 'stored' };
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
  private readonly requireTenantBinding: boolean;
  private readonly dbPath: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly Database: new (
    path: string,
    opts?: { readonly?: boolean; timeout?: number }
  ) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private db: any | null = null;
  private tenantBound = false;
  private schemaInitialized = false;
  private closed = false;

  constructor(
    dbPath: string,
    loadDriver: () => unknown = () => require('better-sqlite3'),
    requireTenantBinding = false
  ) {
    this.dbPath = dbPath;
    this.requireTenantBinding = requireTenantBinding;
    // Loading the native driver is side-effect-free with respect to the database path.
    // Keep this in the constructor so createDedupStore can preserve its existing
    // fail-closed / in-memory fallback decision when the optional driver is absent.
    this.Database = loadDriver() as typeof this.Database;
    // Preserve eager initialization for explicitly unbound/non-production stores.
    // Production tenant-bound stores defer every filesystem and DDL side effect to bindTenant().
    if (!this.requireTenantBinding) this.initializeSchema();
  }

  private openDatabase(): void {
    if (this.closed) {
      throw new Error('[DedupStore] store is closed');
    }
    if (this.db) return;
    mkdirSync(dirname(this.dbPath), { recursive: true });
    // better-sqlite3 defaults to a 5s synchronous busy wait, which can stall the Node event loop.
    // Bound lock contention to 100ms; callers fail closed on SQLITE_BUSY and may retry at the operation boundary.
    this.db = new this.Database(this.dbPath, { timeout: 100 });
  }

  private migrateSchema(): void {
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
    // One persistent dedup database belongs to exactly one authenticated service scope.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS dedup_scope (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
        org_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        bound_at INTEGER NOT NULL
      );
    `);
    this.db.exec(`
      CREATE TRIGGER IF NOT EXISTS protect_dedup_scope_update
      BEFORE UPDATE ON dedup_scope
      BEGIN
        SELECT RAISE(ABORT, 'dedup tenant binding is immutable');
      END;
    `);
    this.db.exec(`
      CREATE TRIGGER IF NOT EXISTS protect_dedup_scope_delete
      BEFORE DELETE ON dedup_scope
      BEGIN
        SELECT RAISE(ABORT, 'dedup tenant binding is immutable');
      END;
    `);
    // Append-only operator audit trail; additive, so older binaries ignore it.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS unknown_resolutions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        hash_prefix TEXT NOT NULL,
        outcome TEXT NOT NULL,
        operator TEXT NOT NULL,
        note TEXT,
        backend_operation_id TEXT,
        backend_fence_id TEXT,
        backend_terminalized_at TEXT
      );
    `);
    // Additive migration for stores created before terminalization provenance was recorded.
    for (const ddl of [
      'ALTER TABLE unknown_resolutions ADD COLUMN backend_operation_id TEXT',
      'ALTER TABLE unknown_resolutions ADD COLUMN backend_fence_id TEXT',
      'ALTER TABLE unknown_resolutions ADD COLUMN backend_terminalized_at TEXT',
    ]) {
      try {
        this.db.exec(ddl);
      } catch (err) {
        if (!/duplicate column/i.test(err instanceof Error ? err.message : String(err))) throw err;
      }
    }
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
    // Make the local operator audit append-only for ordinary SQL writers.
    // This is a database guard, not tamper-proof storage against a privileged actor
    // who can drop triggers or replace the SQLite file.
    this.db.exec(`
      CREATE TRIGGER IF NOT EXISTS protect_unknown_resolutions_update
      BEFORE UPDATE ON unknown_resolutions
      BEGIN
        SELECT RAISE(ABORT, 'operator audit is append-only');
      END;
    `);
    this.db.exec(`
      CREATE TRIGGER IF NOT EXISTS protect_unknown_resolutions_delete
      BEFORE DELETE ON unknown_resolutions
      BEGIN
        SELECT RAISE(ABORT, 'operator audit is append-only');
      END;
    `);

  }

  private initializeSchema(): void {
    if (this.schemaInitialized) return;
    this.openDatabase();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.migrateSchema();
      this.db.exec('COMMIT');
      this.schemaInitialized = true;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Preserve the original migration error.
      }
      try {
        this.db.close();
      } catch {
        // Preserve the original migration error.
      }
      this.db = null;
      throw error;
    }
  }

  bindTenant(orgId: string, projectId: string): void {
    assertTenantIdentity(orgId, projectId);
    this.openDatabase();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // For tenant-bound stores, schema migration and tenant admission are one
      // transaction. No DDL is committed unless this exact identity is admitted.
      if (!this.schemaInitialized) this.migrateSchema();

      const row = this.db
        .prepare('SELECT org_id AS orgId, project_id AS projectId FROM dedup_scope WHERE singleton = 1')
        .get() as { orgId: string; projectId: string } | undefined;
      if (row) {
        if (row.orgId !== orgId || row.projectId !== projectId) {
          throw new Error('[DedupStore] tenant identity mismatch; refusing to reuse local dedup state');
        }
      } else {
        const contentRows = this.db.prepare("SELECT COUNT(*) AS count FROM content_hashes WHERE state = 'unknown' OR expires_at >= ?").get(Date.now()) as { count: number };
        const auditRows = this.db.prepare('SELECT COUNT(*) AS count FROM unknown_resolutions').get() as { count: number };
        if (contentRows.count > 0 || auditRows.count > 0) {
          throw new Error(
            '[DedupStore] legacy persistent state has no tenant binding; refusing automatic adoption. Reconcile or migrate it explicitly before reuse.'
          );
        }
        this.db.prepare(
          'INSERT INTO dedup_scope(singleton, org_id, project_id, bound_at) VALUES(1, ?, ?, ?)'
        ).run(orgId, projectId, Date.now());
      }
      this.db.exec('COMMIT');
      this.schemaInitialized = true;
      this.tenantBound = true;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Preserve the original binding or migration failure.
      }
      if (!this.schemaInitialized) {
        try {
          this.db.close();
        } catch {
          // Preserve the original binding or migration failure.
        }
        this.db = null;
      }
      throw error;
    }
  }

  has(hash: string): boolean {
    this.assertTenantBound();
    return this.status(hash) !== null;
  }

  status(hash: string): DedupState | null {
    this.assertTenantBound();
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
    this.assertTenantBound();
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
           resolve_not_before = NULL
         WHERE content_hashes.state != 'unknown'
           AND content_hashes.expires_at < ?`
      )
      .run(hash, now + leaseMinutes * 60_000, owner, now);
    return result.changes === 1 ? owner : null;
  }

  markUnknown(hash: string, token: string, inFlightBudgetMs?: number): boolean {
    this.assertTenantBound();
    const now = Date.now();
    const resolveNotBefore = notBefore(now, inFlightBudgetMs); // validate before mutating PENDING
    const result = this.db
      .prepare(
        `UPDATE content_hashes SET state = 'unknown', expires_at = ?, unknown_since = ?, resolve_not_before = ?
         WHERE hash = ? AND state = 'pending' AND owner = ? AND expires_at >= ?`
      )
      .run(Number.MAX_SAFE_INTEGER, now, resolveNotBefore, hash, token, now);
    return result.changes === 1;
  }

  revertUnknown(hash: string, token: string): boolean {
    this.assertTenantBound();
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
    this.assertTenantBound();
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
    this.assertTenantBound();
    this.db
      .prepare("DELETE FROM content_hashes WHERE hash = ? AND state = 'pending' AND owner = ?")
      .run(hash, token);
  }

  add(hash: string, ttlMinutes: number): void {
    this.assertTenantBound();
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
           resolve_not_before = NULL
         WHERE content_hashes.state != 'unknown'
           AND content_hashes.expires_at < ?`
      )
      .run(hash, expiresAt, now);
  }

  unknownStats(): { count: number; oldestAt: number | null } {
    this.assertTenantBound();
    const row = this.db
      .prepare("SELECT COUNT(*) AS count, MIN(unknown_since) AS oldestAt FROM content_hashes WHERE state = 'unknown'")
      .get() as { count: number; oldestAt: number | null };
    return { count: row.count, oldestAt: row.oldestAt ?? null };
  }

  listUnknown(limit = 100): UnknownEntrySummary[] {
    this.assertTenantBound();
    const rows = this.db
      .prepare(
        "SELECT substr(hash, 1, 12) AS hashPrefix, unknown_since AS unknownSince, owner FROM content_hashes WHERE state = 'unknown' ORDER BY unknown_since ASC LIMIT ?"
      )
      .all(normalizeLimit(limit)) as Array<{ hashPrefix: string; unknownSince: number | null; owner: string | null }>;
    return rows.map((row) => ({
      hashPrefix: row.hashPrefix,
      unknownSince: row.unknownSince ?? null,
      operationId: row.owner ? autoMemoryOperationId(row.owner) : null,
    }));
  }

  resolveUnknown(hashPrefix: string, options: ResolveUnknownOptions): ResolveUnknownResult {
    this.assertTenantBound();
    assertResolveOptions(options);
    const prefix = normalizePrefix(hashPrefix);
    if (!prefix) return { ok: false, reason: 'invalid_prefix' };
    const now = options.now ?? Date.now();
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
        if (rows.length === 0) {
          result = { ok: false, reason: 'not_found' };
        } else if (rows.length > 1) {
          result = { ok: false, reason: 'ambiguous' };
        } else if (rows[0].unknownSince === null) {
          result = { ok: false, reason: 'missing_timestamp' };
        } else if (options.outcome === 'not_stored') {
          result = { ok: false, reason: 'terminalization_required' };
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
            const ttlExpiry = expiresAtForTtl(options.ttlMinutes ?? DEFAULT_RESOLVE_TTL_MINUTES, now);
            const changed = this.db
              .prepare(
                `UPDATE content_hashes SET state = 'committed', owner = NULL, expires_at = ?, unknown_since = NULL, resolve_not_before = NULL
                 WHERE hash = ? AND state = 'unknown'`
              )
              .run(ttlExpiry, hash);
            if (changed.changes !== 1) {
              result = { ok: false, reason: 'not_found' };
            } else {
              this.db
                .prepare(
                  'INSERT INTO unknown_resolutions(at, hash_prefix, outcome, operator, note) VALUES(?, ?, ?, ?, ?)'
                )
                .run(now, hash.slice(0, 12), 'stored', normalizeOperator(options.operator), normalizeNote(options.note));
              result = { ok: true, hashPrefix: hash.slice(0, 12), outcome: 'stored' };
            }
          }
        }
        this.db.exec('COMMIT');
        return result;
      } catch (error) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          /* preserve original error */
        }
        throw error;
      }
    } finally {
      this.db.pragma('busy_timeout = ' + previousBusyTimeout);
    }
  }
  checkReconcileEligibility(operationId: string, options: ReconcileUnknownOptions): ReconcileEligibilityResult {
    this.assertTenantBound();
    assertResolveOptions({ ...options, outcome: 'not_stored' });
    if (typeof operationId !== 'string' || !/^auto-memory-[0-9a-f]{64}$/.test(operationId)) {
      throw new TypeError('[DedupStore] invalid Auto-Memory operation ID');
    }
    const rows = this.db
      .prepare("SELECT hash, owner, unknown_since AS unknownSince, resolve_not_before AS resolveNotBefore FROM content_hashes WHERE state = 'unknown' AND owner IS NOT NULL")
      .all() as Array<{ hash: string; owner: string; unknownSince: number | null; resolveNotBefore: number | null }>;
    const matches = rows.filter((row) => safeOperationId(row.owner) === operationId);
    if (matches.length === 0) return { ok: false, reason: 'not_found' };
    if (matches.length > 1) return { ok: false, reason: 'ambiguous' };
    const row = matches[0];
    const blocked = resolveBlock(row.unknownSince, row.resolveNotBefore, options.now ?? Date.now(), options.minAgeMs);
    return blocked ? { ok: false, reason: blocked } : { ok: true, hashPrefix: row.hash.slice(0, 12) };
  }

  reconcileUnknown(operationId: string, receipt: ReconcileUnknownReceipt, options: ReconcileUnknownOptions): ResolveUnknownResult {
    this.assertTenantBound();
    assertReconcileOptions(operationId, receipt, options);
    const now = options.now ?? Date.now();
    const previousBusyTimeout = this.db.pragma('busy_timeout', { simple: true }) as number;
    this.db.pragma('busy_timeout = 1000');
    try {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const rows = this.db
          .prepare("SELECT hash, owner, unknown_since AS unknownSince, resolve_not_before AS resolveNotBefore FROM content_hashes WHERE state = 'unknown' AND owner IS NOT NULL")
          .all() as Array<{ hash: string; owner: string; unknownSince: number | null; resolveNotBefore: number | null }>;
        const matches = rows.filter((row) => safeOperationId(row.owner) === operationId);
        let result: ResolveUnknownResult;
        if (matches.length === 0) {
          result = { ok: false, reason: 'not_found' };
        } else if (matches.length > 1) {
          result = { ok: false, reason: 'ambiguous' };
        } else {
          const row = matches[0];
          if (row.unknownSince === null) {
            result = { ok: false, reason: 'missing_timestamp' };
          } else if (!receipt.found && receipt.terminalized !== true) {
            result = { ok: false, reason: 'terminalization_required' };
          } else if (receipt.found && receipt.contentHash !== row.hash) {
            result = { ok: false, reason: 'receipt_mismatch' };
          } else if (receipt.found) {
            const ttlExpiry = expiresAtForTtl(options.ttlMinutes ?? DEFAULT_RESOLVE_TTL_MINUTES, now);
            const changed = this.db
              .prepare("UPDATE content_hashes SET state = 'committed', owner = NULL, expires_at = ?, unknown_since = NULL, resolve_not_before = NULL WHERE hash = ? AND state = 'unknown' AND owner = ?")
              .run(ttlExpiry, row.hash, row.owner);
            if (changed.changes !== 1) {
              result = { ok: false, reason: 'not_found' };
            } else {
              this.db.prepare('INSERT INTO unknown_resolutions(at, hash_prefix, outcome, operator, note, backend_operation_id) VALUES(?, ?, ?, ?, ?, ?)')
                .run(now, row.hash.slice(0, 12), 'stored', normalizeOperator(options.operator), normalizeNote(options.note), operationId);
              result = { ok: true, hashPrefix: row.hash.slice(0, 12), outcome: 'stored' };
            }
          } else if (resolveBlock(row.unknownSince, row.resolveNotBefore, now, options.minAgeMs)) {
            result = { ok: false, reason: resolveBlock(row.unknownSince, row.resolveNotBefore, now, options.minAgeMs)! };
          } else {
            // The fence proves this exact operation can no longer commit.
            // Transition first so the database-level UNKNOWN delete guard remains
            // for every other writer; deletion and audit append share this transaction.
            const changed = this.db
              .prepare("UPDATE content_hashes SET state = 'terminalized' WHERE hash = ? AND state = 'unknown' AND owner = ?")
              .run(row.hash, row.owner);
            if (changed.changes !== 1) {
              result = { ok: false, reason: 'not_found' };
            } else {
              this.db.prepare('INSERT INTO unknown_resolutions(at, hash_prefix, outcome, operator, note, backend_operation_id, backend_fence_id, backend_terminalized_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)')
                .run(
                  now,
                  row.hash.slice(0, 12),
                  'not_stored',
                  normalizeOperator(options.operator),
                  normalizeNote(options.note),
                  operationId,
                  receipt.fenceId,
                  receipt.terminalizedAt,
                );
              const removed = this.db
                .prepare("DELETE FROM content_hashes WHERE hash = ? AND state = 'terminalized' AND owner = ?")
                .run(row.hash, row.owner);
              if (removed.changes !== 1) {
                throw new Error('[DedupStore] terminalized UNKNOWN row could not be removed after audit append');
              }
              result = { ok: true, hashPrefix: row.hash.slice(0, 12), outcome: 'not_stored' };
            }
          }
        }
        this.db.exec('COMMIT');
        return result;
      } catch (error) {
        try { this.db.exec('ROLLBACK'); } catch { /* preserve original error */ }
        throw error;
      }
    } finally {
      this.db.pragma('busy_timeout = ' + previousBusyTimeout);
    }
  }
  listResolutions(limit = 100): ResolutionRecord[] {
    this.assertTenantBound();
    const rows = this.db
      .prepare(
        'SELECT at, hash_prefix AS hashPrefix, outcome, operator, note, backend_operation_id AS backendOperationId, backend_fence_id AS backendFenceId, backend_terminalized_at AS backendTerminalizedAt FROM unknown_resolutions ORDER BY id DESC LIMIT ?'
      )
      .all(normalizeLimit(limit)) as Array<{
      at: number;
      hashPrefix: string;
      outcome: UnknownOutcome;
      operator: string;
      note: string | null;
      backendOperationId: string | null;
      backendFenceId: string | null;
      backendTerminalizedAt: string | null;
    }>;
    return rows.map((row) => ({
      ...row,
      note: row.note ?? null,
      ...(row.backendOperationId === null ? {} : { backendOperationId: row.backendOperationId }),
      ...(row.backendFenceId === null ? {} : { backendFenceId: row.backendFenceId }),
      ...(row.backendTerminalizedAt === null ? {} : { backendTerminalizedAt: row.backendTerminalizedAt }),
    }));
  }

  purgeExpired(): number {
    this.assertTenantBound();
    const result = this.db
      .prepare("DELETE FROM content_hashes WHERE state != 'unknown' AND expires_at < ?")
      .run(Date.now());
    return result.changes as number;
  }

  size(): number {
    this.assertTenantBound();
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM content_hashes').get() as {
      c: number;
    };
    return row.c;
  }

  private assertTenantBound(): void {
    if (this.closed) {
      throw new Error('[DedupStore] store is closed');
    }
    if (this.requireTenantBinding && !this.tenantBound) {
      throw new Error('[DedupStore] authenticated tenant binding is required before SQLite access');
    }
    // Non-tenant-bound environments retain their prior lazy-use behavior:
    // initialize schema on first actual data access, never at construction.
    if (!this.schemaInitialized) this.initializeSchema();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }
}

function assertTenantIdentity(orgId: string, projectId: string): void {
  if (typeof orgId !== 'string' || orgId.trim().length === 0) {
    throw new TypeError('[DedupStore] orgId must be a non-empty string');
  }
  if (typeof projectId !== 'string' || projectId.trim().length === 0) {
    throw new TypeError('[DedupStore] projectId must be a non-empty string');
  }
}

function safeOperationId(owner: string): string | null {
  try { return autoMemoryOperationId(owner); } catch { return null; }
}

function isValidIsoTimestamp(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const maximumDay = month >= 1 && month <= 12 ? days[month - 1] : 0;
  return day >= 1 && day <= maximumDay && Number.isFinite(Date.parse(value));
}

function assertReconcileOptions(
  operationId: string,
  receipt: ReconcileUnknownReceipt,
  options: ReconcileUnknownOptions
): void {
  if (typeof operationId !== 'string' || !/^auto-memory-[0-9a-f]{64}$/.test(operationId)) {
    throw new TypeError('[DedupStore] invalid Auto-Memory operation ID');
  }
  if (!receipt || typeof receipt !== 'object' || typeof receipt.found !== 'boolean') {
    throw new TypeError('[DedupStore] invalid Backend operation receipt');
  }
  if (receipt.found || receipt.terminalized === true) {
    if (typeof receipt.operationId !== 'string' || receipt.operationId !== operationId) {
      throw new TypeError('[DedupStore] Backend evidence operationId does not match the UNKNOWN owner');
    }
  }
  if (receipt.found) {
    if (typeof receipt.contentHash !== 'string' || !/^[0-9a-f]{64}$/.test(receipt.contentHash)) {
      throw new TypeError('[DedupStore] Backend receipt must contain a valid contentHash');
    }
  } else if (receipt.terminalized === true) {
    if (
      typeof receipt.fenceId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(receipt.fenceId)
    ) {
      throw new TypeError('[DedupStore] Backend terminalization evidence must contain a valid fenceId UUID');
    }
    if (typeof receipt.terminalizedAt !== 'string' || !isValidIsoTimestamp(receipt.terminalizedAt)) {
      throw new TypeError('[DedupStore] Backend terminalization evidence must contain a valid terminalizedAt timestamp');
    }
  } else if (receipt.terminalized !== undefined && receipt.terminalized !== false) {
    throw new TypeError('[DedupStore] invalid Backend terminalization state');
  }
  assertResolveOptions({ ...options, outcome: receipt.found ? 'stored' : 'not_stored' });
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
   * Require a successful authenticated bindTenant() before any SQLite data access.
   * Defaults to true in production; available as an explicit test seam elsewhere.
   */
  requireTenantBinding?: boolean;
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
  const requireSqlite =
    process.env.NODE_ENV === 'production' ||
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
    return new SqliteDedupStore(path, options.loadDriver, process.env.NODE_ENV === 'production' || options.requireTenantBinding === true);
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