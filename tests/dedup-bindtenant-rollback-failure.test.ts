import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createDedupStore } from '../src/lib/dedup-store.js';

const require = createRequire(import.meta.url);
const RealDatabase = require('better-sqlite3') as new (path: string, options?: { timeout?: number }) => {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
    run(...params: unknown[]): { changes: number };
  };
  pragma(source: string, options?: { simple?: boolean }): unknown;
  close(): void;
};

describe('SQLite tenant admission rollback failure recovery', () => {
  it('closes the failed connection so SQLite rolls back before retrying admission', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-tenant-rollback-failure-'));
    const dbPath = join(dir, 'dedup.sqlite');
    let failScopeInsertOnce = true;
    let failRollbackOnce = true;

    const failingRollbackDriver = () => class {
      private readonly db: InstanceType<typeof RealDatabase>;

      constructor(path: string, options?: { timeout?: number }) {
        this.db = new RealDatabase(path, options);
      }

      exec(sql: string): void {
        if (sql.trim() === 'ROLLBACK' && failRollbackOnce) {
          failRollbackOnce = false;
          throw new Error('injected ROLLBACK failure');
        }
        this.db.exec(sql);
      }

      prepare(sql: string) {
        const statement = this.db.prepare(sql);
        if (sql.includes('INSERT INTO dedup_scope')) {
          return {
            get: (...params: unknown[]) => statement.get(...params),
            all: (...params: unknown[]) => statement.all(...params),
            run: (...params: unknown[]) => {
              if (failScopeInsertOnce) {
                failScopeInsertOnce = false;
                throw new Error('injected dedup_scope insert failure');
              }
              return statement.run(...params);
            },
          };
        }
        return statement;
      }

      pragma(source: string, options?: { simple?: boolean }): unknown {
        return this.db.pragma(source, options);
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
      loadDriver: failingRollbackDriver,
    });

    try {
      expect(() => store.bindTenant('org-rollback', 'project-rollback'))
        .toThrow(/injected dedup_scope insert failure/);
      expect(failScopeInsertOnce).toBe(false);
      expect(failRollbackOnce).toBe(false);

      // The rollback call itself failed. The store's recovery path must close
      // the connection; SQLite close then rolls back the still-open transaction.
      const verifyRolledBack = new RealDatabase(dbPath);
      try {
        const tables = verifyRolledBack.prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
        ).all();
        expect(tables).toEqual([]);
        expect(verifyRolledBack.pragma('integrity_check', { simple: true })).toBe('ok');
      } finally {
        verifyRolledBack.close();
      }

      expect(() => store.size()).toThrow(/authenticated tenant binding is required/);

      // The failed handle was discarded. A new connection on the same store
      // object must be able to admit the tenant after the transient faults.
      expect(() => store.bindTenant('org-rollback', 'project-rollback')).not.toThrow();
      expect(store.size()).toBe(0);
      expect(() => store.bindTenant('org-other', 'project-rollback'))
        .toThrow(/tenant identity mismatch/);
    } finally {
      store.close();
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
