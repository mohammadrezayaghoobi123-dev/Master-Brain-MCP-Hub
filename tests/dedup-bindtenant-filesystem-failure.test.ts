import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createDedupStore } from '../src/lib/dedup-store.js';

const require = createRequire(import.meta.url);
const RealDatabase = require('better-sqlite3') as new (path: string) => {
  prepare(sql: string): { get(...params: unknown[]): unknown };
  pragma(source: string): unknown;
  close(): void;
};

describe('SQLite tenant admission filesystem failure recovery', () => {
  it('fails closed when the database parent is not a directory and safely retries after repair', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-tenant-filesystem-'));
    const blockerPath = join(dir, 'not-a-directory');
    const dbPath = join(blockerPath, 'nested', 'dedup.sqlite');
    writeFileSync(blockerPath, 'filesystem fault injection');

    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const store = createDedupStore(dbPath, {
      requireSqlite: true,
      requireTenantBinding: true,
    });

    try {
      // Production construction is lazy: no attempt to create/open SQLite occurs
      // until the authenticated tenant is supplied.
      expect(existsSync(dbPath)).toBe(false);
      expect(() => store.bindTenant('org-filesystem', 'project-filesystem')).toThrow();
      expect(existsSync(blockerPath)).toBe(true);
      expect(existsSync(dbPath)).toBe(false);

      // A failed filesystem admission must not cache tenant identity or permit
      // any SQLite operation. It must remain recoverable on the same store object.
      expect(() => store.size()).toThrow(/authenticated tenant binding is required/);

      rmSync(blockerPath);
      expect(() => store.bindTenant('org-filesystem', 'project-filesystem')).not.toThrow();
      expect(existsSync(dbPath)).toBe(true);
      expect(store.size()).toBe(0);

      const verify = new RealDatabase(dbPath);
      try {
        const scope = verify.prepare(
          'SELECT org_id AS orgId, project_id AS projectId FROM dedup_scope WHERE singleton = 1'
        ).get();
        expect(scope).toEqual({ orgId: 'org-filesystem', projectId: 'project-filesystem' });
        expect(verify.pragma('integrity_check', { simple: true })).toBe('ok');
      } finally {
        verify.close();
      }

      expect(() => store.bindTenant('org-other', 'project-filesystem')).toThrow(/tenant identity mismatch/);
    } finally {
      store.close();
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
