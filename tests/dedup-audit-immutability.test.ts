import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createDedupStore } from '../src/lib/dedup-store.js';
import { autoMemoryOperationId } from '../src/lib/hash.js';

const require = createRequire(import.meta.url);
const RealDatabase = require('better-sqlite3') as new (path: string) => {
  prepare(sql: string): {
    run(...params: unknown[]): { changes: number };
    all(...params: unknown[]): unknown[];
  };
  exec(sql: string): void;
  close(): void;
};

describe('SQLite operator audit immutability', () => {
  it('rejects direct UPDATE and DELETE while preserving the original resolution record', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dedup-audit-immutable-'));
    const dbPath = join(dir, 'dedup.sqlite');
    const hash = 'a'.repeat(64);
    const store = createDedupStore(dbPath, { requireSqlite: true });
    let raw: InstanceType<typeof RealDatabase> | undefined;

    try {
      const token = store.claim(hash, 5);
      expect(token).not.toBeNull();
      expect(store.markUnknown(hash, token as string)).toBe(true);
      expect(store.resolveUnknown(hash, {
        outcome: 'stored',
        operator: 'audit-test',
        minAgeMs: 0,
        note: 'verified absent',
      })).toMatchObject({ ok: true, outcome: 'stored' });

      raw = new RealDatabase(dbPath);
      expect(() => raw!.prepare(
        'UPDATE unknown_resolutions SET note = ? WHERE hash_prefix = ?'
      ).run('tampered', hash.slice(0, 12))).toThrow(/operator audit is append-only/);
      expect(() => raw!.prepare(
        'DELETE FROM unknown_resolutions WHERE hash_prefix = ?'
      ).run(hash.slice(0, 12))).toThrow(/operator audit is append-only/);

      expect(store.listResolutions()).toMatchObject([
        { hashPrefix: hash.slice(0, 12), outcome: 'stored', operator: 'audit-test', note: 'verified absent' },
      ]);
    } finally {
      raw?.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('additively migrates an existing audit table to store Backend terminalization provenance', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dedup-terminalize-migration-'));
    const dbPath = join(dir, 'dedup.sqlite');
    const legacy = new RealDatabase(dbPath);
    try {
      legacy.exec(`
        CREATE TABLE unknown_resolutions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          at INTEGER NOT NULL,
          hash_prefix TEXT NOT NULL,
          outcome TEXT NOT NULL,
          operator TEXT NOT NULL,
          note TEXT
        );
      `);
    } finally {
      legacy.close();
    }

    const store = createDedupStore(dbPath, { requireSqlite: true });
    const check = new RealDatabase(dbPath);
    try {
      const columns = check.prepare('PRAGMA table_info(unknown_resolutions)').all() as Array<{ name: string }>;
      expect(columns.map((column) => column.name)).toContain('backend_operation_id');
      expect(columns.map((column) => column.name)).toContain('backend_fence_id');
      expect(columns.map((column) => column.name)).toContain('backend_terminalized_at');
      expect(store.listResolutions()).toEqual([]);
    } finally {
      check.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rolls back terminalized UNKNOWN deletion when the local audit insert fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dedup-terminalize-rollback-'));
    const dbPath = join(dir, 'dedup.sqlite');
    const hash = 'b'.repeat(64);
    const store = createDedupStore(dbPath, { requireSqlite: true });
    const owner = store.claim(hash, 5);
    if (!owner) throw new Error('claim unexpectedly blocked');
    const operationId = autoMemoryOperationId(owner);
    expect(store.markUnknown(hash, owner)).toBe(true);
    let raw: InstanceType<typeof RealDatabase> | undefined;
    try {
      raw = new RealDatabase(dbPath);
      raw.exec("CREATE TRIGGER fail_terminalized_audit BEFORE INSERT ON unknown_resolutions WHEN NEW.outcome = 'not_stored' BEGIN SELECT RAISE(ABORT, 'injected terminalization audit failure'); END;");
      expect(() => store.reconcileUnknown(operationId, {
        operationId,
        found: false,
        terminalized: true,
        fenceId: '123e4567-e89b-42d3-a456-426614174000',
        terminalizedAt: '2026-12-23T12:00:00.000Z',
      }, { operator: 'ops', minAgeMs: 0 })).toThrow(/injected terminalization audit failure/);
      expect(store.status(hash)).toBe('unknown');
      expect(store.listResolutions()).toHaveLength(0);
    } finally {
      raw?.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

});