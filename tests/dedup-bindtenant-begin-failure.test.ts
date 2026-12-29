import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createDedupStore } from '../src/lib/dedup-store.js';

const require = createRequire(import.meta.url);
const RealDatabase = require('better-sqlite3') as new (path: string, options?: { timeout?: number }) => {
  exec(sql: string): void;
  prepare(sql: string): { get(...params: unknown[]): unknown; all(...params: unknown[]): unknown[] };
  close(): void;
};

describe('SQLite tenant admission transaction-start failure', () => {
  it('remains unbound after BEGIN IMMEDIATE fails and safely retries on the same connection', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-tenant-begin-failure-'));
    const dbPath = join(dir, 'dedup.sqlite');
    let failBeginOnce = true;

    const failingBeginDriver = () => class {
      private readonly db: InstanceType<typeof RealDatabase>;

      constructor(path: string, options?: { timeout?: number }) {
        this.db = new RealDatabase(path, options);
      }

      exec(sql: string): void {
        if (sql.trim() === 'BEGIN IMMEDIATE' && failBeginOnce) {
          failBeginOnce = false;
          throw new Error('injected BEGIN IMMEDIATE failure');
        }
        this.db.exec(sql);
      }

      prepare(sql: string) {
        return this.db.prepare(sql);
      }

      pragma(source: string, options?: { simple?: boolean }): unknown {
        return (this.db as unknown as { pragma(source: string, options?: { simple?: boolean }): unknown })
          .pragma(source, options);
      }

      close(): void {
        this.db.close();
      }
    };

    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const store = createDedupStore(dbPath, {
      requireSqlite: true,
      requireTenantBinding: true,
      loadDriver: failingBeginDriver,
    });

    try {
      expect(() => store.bindTenant('org-begin', 'project-begin')).toThrow(/injected BEGIN IMMEDIATE failure/);
      expect(failBeginOnce).toBe(false);

      // The database file may exist because openDatabase ran, but no DDL or
      // tenant scope may be visible and the store must remain inaccessible.
      const verifyEmpty = new RealDatabase(dbPath);
      try {
        const tables = verifyEmpty.prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
        ).all();
        expect(tables).toEqual([]);
      } finally {
        verifyEmpty.close();
      }
      expect(() => store.size()).toThrow(/authenticated tenant binding is required/);

      // A transient transaction-start failure must not poison the open handle
      // or cache an identity; retrying the same admission should succeed.
      expect(() => store.bindTenant('org-begin', 'project-begin')).not.toThrow();
      expect(store.size()).toBe(0);
      expect(() => store.bindTenant('org-other', 'project-begin')).toThrow(/tenant identity mismatch/);
    } finally {
      store.close();
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
