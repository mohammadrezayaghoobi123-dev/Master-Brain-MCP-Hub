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

describe('SQLite tenant scope insert failure atomicity', () => {
  it('rolls back migration and retries tenant admission after a transient scope insert failure', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-tenant-scope-insert-'));
    const dbPath = join(dir, 'dedup.sqlite');
    let failScopeInsertOnce = true;

    const failingScopeInsertDriver = () => class {
      private readonly db: InstanceType<typeof RealDatabase>;

      constructor(path: string, options?: { timeout?: number }) {
        this.db = new RealDatabase(path, options);
      }

      exec(sql: string): void {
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
      loadDriver: failingScopeInsertDriver,
    });

    try {
      expect(() => store.bindTenant('org-scope-insert', 'project-scope-insert'))
        .toThrow(/injected dedup_scope insert failure/);
      expect(failScopeInsertOnce).toBe(false);

      // Migration DDL and tenant scope insertion share one transaction.
      // After the failed insert, an independent connection must see no
      // application schema, no scope row, and an intact empty SQLite file.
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

      // The failed first admission must not poison the store or cache identity.
      expect(() => store.bindTenant('org-scope-insert', 'project-scope-insert')).not.toThrow();
      expect(store.size()).toBe(0);
      expect(() => store.bindTenant('org-other', 'project-scope-insert'))
        .toThrow(/tenant identity mismatch/);

      const verifyCommitted = new RealDatabase(dbPath);
      try {
        const scope = verifyCommitted.prepare(
          'SELECT org_id AS orgId, project_id AS projectId FROM dedup_scope WHERE singleton = 1'
        ).get();
        expect(scope).toEqual({
          orgId: 'org-scope-insert',
          projectId: 'project-scope-insert',
        });
        expect(verifyCommitted.pragma('integrity_check', { simple: true })).toBe('ok');
      } finally {
        verifyCommitted.close();
      }
    } finally {
      store.close();
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
