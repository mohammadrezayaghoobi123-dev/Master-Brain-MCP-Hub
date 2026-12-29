import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createDedupStore } from '../src/lib/dedup-store.js';

const require = createRequire(import.meta.url);

type SqliteStatement = {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): { changes: number };
};

type SqliteDatabase = {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
};

const RealDatabase = require('better-sqlite3') as new (
  path: string,
  options?: { timeout?: number }
) => SqliteDatabase;

describe('SQLite tenant admission with ambiguous COMMIT acknowledgement', () => {
  it('recovers the committed tenant scope after COMMIT succeeds but the adapter reports an error', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-ambiguous-commit-'));
    const dbPath = join(dir, 'dedup.sqlite');
    let acknowledgementLost = false;

    const ambiguousCommitDriver = () => class {
      private readonly db: SqliteDatabase;

      constructor(path: string, options?: { timeout?: number }) {
        this.db = new RealDatabase(path, options);
      }

      exec(sql: string): void {
        if (sql.trim() === 'COMMIT' && !acknowledgementLost) {
          this.db.exec(sql);
          acknowledgementLost = true;
          throw new Error('injected lost COMMIT acknowledgement after durable commit');
        }
        this.db.exec(sql);
      }

      prepare(sql: string): SqliteStatement {
        return this.db.prepare(sql);
      }

      close(): void {
        this.db.close();
      }
    };

    const store = createDedupStore(dbPath, {
      requireSqlite: true,
      requireTenantBinding: true,
      loadDriver: ambiguousCommitDriver,
    });

    try {
      expect(() => store.bindTenant('org-ambiguous', 'project-ambiguous')).toThrow(
        /lost COMMIT acknowledgement/
      );
      expect(acknowledgementLost).toBe(true);

      // The first caller observed an error, but SQLite committed the tenant row.
      // Reopening through the same store must reconcile against persisted authority.
      const verify = new RealDatabase(dbPath);
      try {
        const scope = verify.prepare(
          'SELECT org_id AS orgId, project_id AS projectId FROM dedup_scope WHERE singleton = 1'
        ).get() as { orgId: string; projectId: string } | undefined;
        expect(scope).toEqual({ orgId: 'org-ambiguous', projectId: 'project-ambiguous' });
      } finally {
        verify.close();
      }

      expect(() => store.bindTenant('org-ambiguous', 'project-ambiguous')).not.toThrow();
      expect(store.size()).toBe(0);

      // An ambiguous acknowledgement must never permit a different tenant to adopt
      // or overwrite the already committed scope.
      expect(() => store.bindTenant('org-other', 'project-ambiguous')).toThrow(
        /tenant identity mismatch/
      );
      expect(store.size()).toBe(0);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
