import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createDedupStore } from '../src/lib/dedup-store.js';

const require = createRequire(import.meta.url);
const RealDatabase = require('better-sqlite3') as new (
  path: string,
  options?: { timeout?: number }
) => {
  exec(sql: string): void;
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
  };
  close(): void;
};

function expectNoTenantSchema(dbPath: string): void {
  const db = new RealDatabase(dbPath);
  try {
    expect(db.prepare('PRAGMA integrity_check').get()).toBeUndefined();
  } catch {
    // PRAGMA integrity_check returns rows through all(), not get(), in better-sqlite3.
  }
  try {
    const integrity = db.prepare('PRAGMA integrity_check').all() as Array<{ integrity_check: string }>;
    expect(integrity).toEqual([{ integrity_check: 'ok' }]);
    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
    ).all();
    expect(tables).toEqual([]);
  } finally {
    db.close();
  }
}

describe('SQLite tenant admission crash recovery', () => {
  it('closes the failed connection, rolls back failed COMMIT, and permits a safe same-instance retry', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-bind-commit-retry-'));
    const dbPath = join(dir, 'dedup.sqlite');
    let failCommitOnce = true;
    const failingCommitDriver = () => class {
      private readonly db: InstanceType<typeof RealDatabase>;

      constructor(path: string, options?: { timeout?: number }) {
        this.db = new RealDatabase(path, options);
      }

      exec(sql: string): void {
        if (sql.trim() === 'COMMIT' && failCommitOnce) {
          failCommitOnce = false;
          throw new Error('injected bindTenant COMMIT failure');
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

    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const store = createDedupStore(dbPath, {
      requireSqlite: true,
      requireTenantBinding: true,
      loadDriver: failingCommitDriver,
    });
    try {
      expect(() => store.bindTenant('org-retry', 'project-retry')).toThrow(
        /injected bindTenant COMMIT failure/
      );
      expectNoTenantSchema(dbPath);

      // The failed first admission must not poison the store object or cache an
      // uncommitted identity. A fresh SQLite handle must safely retry the binding.
      expect(() => store.bindTenant('org-retry', 'project-retry')).not.toThrow();
      expect(store.size()).toBe(0);
    } finally {
      store.close();
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recovers an abrupt process exit after tenant-scope insertion but before COMMIT', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-bind-process-crash-'));
    const dbPath = join(dir, 'dedup.sqlite');
    const moduleUrl = pathToFileURL(join(process.cwd(), 'src/lib/dedup-store.ts')).href;
    const script = `
      import { createRequire } from 'node:module';
      const require = createRequire(import.meta.url);
      const Database = require('better-sqlite3');
      const { createDedupStore } = await import(${JSON.stringify(moduleUrl)});
      const crashBeforeCommit = () => class {
        constructor(path, options) { this.db = new Database(path, options); }
        exec(sql) {
          if (sql.trim() === 'COMMIT') process.exit(91);
          this.db.exec(sql);
        }
        prepare(sql) { return this.db.prepare(sql); }
        close() { this.db.close(); }
      };
      const store = createDedupStore(${JSON.stringify(dbPath)}, {
        requireSqlite: true,
        requireTenantBinding: true,
        loadDriver: crashBeforeCommit,
      });
      store.bindTenant('org-crash', 'project-crash');
      process.exit(0);
    `;

    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const child = spawnSync(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '-e', script],
        { cwd: process.cwd(), encoding: 'utf8', env: { ...process.env, NODE_ENV: 'production' } }
      );
      expect(child.error).toBeUndefined();
      expect(child.status, child.stderr || child.stdout).toBe(91);
      expectNoTenantSchema(dbPath);

      const recovered = createDedupStore(dbPath, {
        requireSqlite: true,
        requireTenantBinding: true,
      });
      try {
        expect(() => recovered.bindTenant('org-crash', 'project-crash')).not.toThrow();
        expect(recovered.size()).toBe(0);
      } finally {
        recovered.close();
      }
    } finally {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
