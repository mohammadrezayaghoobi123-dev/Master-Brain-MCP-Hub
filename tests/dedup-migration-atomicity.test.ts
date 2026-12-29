import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDedupStore } from '../src/lib/dedup-store.js';

const require = createRequire(import.meta.url);
const RealDatabase = require('better-sqlite3') as new (
  path: string,
  options?: { timeout?: number }
) => {
  exec(sql: string): void;
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    run(...params: unknown[]): { changes: number };
  };
  close(): void;
};

function seedLegacyDatabase(dbPath: string, expiresAt = 1_700_000_000_000): void {
  const legacy = new RealDatabase(dbPath);
  try {
    legacy.exec('CREATE TABLE content_hashes (hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)');
    legacy.prepare('INSERT INTO content_hashes(hash, expires_at) VALUES(?, ?)').run(
      'legacy-row-preserved',
      expiresAt
    );
  } finally {
    legacy.close();
  }
}

function expectLegacyStatePreserved(dbPath: string, expiresAt = 1_700_000_000_000): void {
  const verify = new RealDatabase(dbPath);
  try {
    const columns = verify.prepare('PRAGMA table_info(content_hashes)').all() as Array<{ name: string }>;
    expect(columns.map((column) => column.name)).toEqual(['hash', 'expires_at']);

    const rows = verify.prepare('SELECT hash, expires_at FROM content_hashes').all() as Array<{
      hash: string;
      expires_at: number;
    }>;
    expect(rows).toEqual([{ hash: 'legacy-row-preserved', expires_at: expiresAt }]);

    const indexes = verify.prepare("PRAGMA index_list('content_hashes')").all() as Array<{ name: string }>;
    expect(indexes.map((index) => index.name)).not.toContain('idx_hashes_expires');
    expect(indexes.map((index) => index.name)).not.toContain('idx_hashes_state_unknown_since');

    const auditTable = verify.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'unknown_resolutions'"
    ).all();
    expect(auditTable).toHaveLength(0);

    const triggers = verify.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{ name: string }>;
    expect(triggers.map((trigger) => trigger.name)).not.toContain('protect_unknown_expiry_update');
    expect(triggers.map((trigger) => trigger.name)).not.toContain('protect_unknown_delete');
    expect(triggers.map((trigger) => trigger.name)).not.toContain('protect_unknown_resolutions_update');
    expect(triggers.map((trigger) => trigger.name)).not.toContain('protect_unknown_resolutions_delete');
  } finally {
    verify.close();
  }
}

describe('SQLite schema migration atomicity', () => {

  it('rolls back the complete schema migration when authenticated tenant admission rejects legacy unscoped data', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-tenant-migration-rollback-'));
    const dbPath = join(dir, 'dedup.sqlite');
    const activeExpiry = Date.now() + 60_000;
    seedLegacyDatabase(dbPath, activeExpiry);

    const store = createDedupStore(dbPath, {
      requireSqlite: true,
      requireTenantBinding: true,
    });
    try {
      expect(() => store.bindTenant('org-migration', 'project-migration')).toThrow(
        /legacy persistent state has no tenant binding/
      );
    } finally {
      store.close();
    }

    // The failed admission must roll back every additive DDL change, not only
    // the tenant row, while preserving the original legacy content.
    expectLegacyStatePreserved(dbPath, activeExpiry);
  });

  it('protects UNKNOWN quarantines from the legacy expiry-only UPSERT and unscoped purge SQL', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-legacy-writer-'));
    const dbPath = join(dir, 'dedup.sqlite');
    const hash = 'legacy-writer-unknown';
    const current = createDedupStore(dbPath, { requireSqlite: true });
    const token = current.claim(hash, 5);
    expect(token).not.toBeNull();
    expect(current.markUnknown(hash, token as string)).toBe(true);

    const legacyWriter = new RealDatabase(dbPath);
    try {
      // Exact conflict clause used by the original add(hash, ttlMinutes) implementation.
      expect(() => legacyWriter.prepare(
        `INSERT INTO content_hashes(hash, expires_at) VALUES(?, ?)
         ON CONFLICT(hash) DO UPDATE SET expires_at = excluded.expires_at`
      ).run(hash, Date.now() + 60_000)).toThrow(/UNKNOWN quarantine expiry is immutable/);

      // The original purgeExpired() deletes solely by expiry, without filtering state.
      // A realistic cutoff leaves the non-expiring row alone; a direct legacy-style delete
      // is nevertheless rejected by the immutable-quarantine guard.
      expect(legacyWriter.prepare(
        'DELETE FROM content_hashes WHERE expires_at < ?'
      ).run(Date.now()).changes).toBe(0);
      expect(() => legacyWriter.prepare(
        'DELETE FROM content_hashes WHERE hash = ?'
      ).run(hash)).toThrow(/UNKNOWN quarantine cannot be deleted/);
    } finally {
      legacyWriter.close();
    }

    try {
      expect(current.status(hash)).toBe('unknown');
      expect(current.listUnknown()).toMatchObject([
        { hashPrefix: hash.slice(0, 12) },
      ]);
      expect(current.claim(hash, 5)).toBeNull();
    } finally {
      current.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rolls back all DDL, indexes, and audit tables when a later additive migration step fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-migration-atomic-'));
    const dbPath = join(dir, 'dedup.sqlite');
    seedLegacyDatabase(dbPath);

    const failingDriver = () => class {
      private readonly db: InstanceType<typeof RealDatabase>;

      constructor(path: string, options?: { timeout?: number }) {
        this.db = new RealDatabase(path, options);
      }

      exec(sql: string): void {
        if (sql.includes('ALTER TABLE content_hashes ADD COLUMN owner TEXT')) {
          throw new Error('injected migration failure');
        }
        this.db.exec(sql);
      }

      prepare(sql: string) {
        return this.db.prepare(sql);
      }

      close(): void {
        this.db.close();
      }
    };

    try {
      expect(() =>
        createDedupStore(dbPath, { requireSqlite: true, loadDriver: failingDriver })
      ).toThrow(/injected migration failure/);

      expectLegacyStatePreserved(dbPath);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rolls back the complete migration when COMMIT itself fails after all DDL succeeds', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-migration-commit-'));
    const dbPath = join(dir, 'dedup.sqlite');
    seedLegacyDatabase(dbPath);

    const failingCommitDriver = () => class {
      private readonly db: InstanceType<typeof RealDatabase>;

      constructor(path: string, options?: { timeout?: number }) {
        this.db = new RealDatabase(path, options);
      }

      exec(sql: string): void {
        if (sql.trim() === 'COMMIT') {
          throw new Error('injected late COMMIT failure');
        }
        this.db.exec(sql);
      }

      prepare(sql: string) {
        return this.db.prepare(sql);
      }

      close(): void {
        this.db.close();
      }
    };

    try {
      expect(() =>
        createDedupStore(dbPath, { requireSqlite: true, loadDriver: failingCommitDriver })
      ).toThrow(/injected late COMMIT failure/);

      expectLegacyStatePreserved(dbPath);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
