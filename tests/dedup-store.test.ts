import { describe, it, expect } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDedupStore } from '../src/lib/dedup-store.js';

describe('SQLiteDedupStore integration', () => {
  it('opens a real SQLite database and persists hashes across reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-dedup-'));
    const dbPath = join(dir, 'dedup.sqlite');

    try {
      const first = createDedupStore(dbPath);
      try {
        first.add('integration-hash', 30);
        expect(first.has('integration-hash')).toBe(true);
        expect(first.size()).toBe(1);
      } finally {
        first.close();
      }

      const reopened = createDedupStore(dbPath);
      try {
        expect(reopened.has('integration-hash')).toBe(true);
        expect(reopened.size()).toBe(1);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed instead of falling back to memory when SQLite is required', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-dedup-fail-'));
    const blocker = join(dir, 'not-a-directory');
    writeFileSync(blocker, 'file');
    const previous = process.env.DEDUP_REQUIRE_SQLITE;
    process.env.DEDUP_REQUIRE_SQLITE = '1';
    try {
      expect(() => createDedupStore(join(blocker, 'blocked.sqlite'))).toThrow(
        /SQLite is required.*unavailable/
      );
    } finally {
      if (previous === undefined) delete process.env.DEDUP_REQUIRE_SQLITE;
      else process.env.DEDUP_REQUIRE_SQLITE = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  
  it('fails closed by default in production even if DEDUP_REQUIRE_SQLITE is not enabled', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-dedup-production-'));
    const blocker = join(dir, 'not-a-directory');
    writeFileSync(blocker, 'file');
    const previousNodeEnv = process.env.NODE_ENV;
    const previousRequire = process.env.DEDUP_REQUIRE_SQLITE;
    process.env.NODE_ENV = 'production';
    process.env.DEDUP_REQUIRE_SQLITE = '0';
    let store: ReturnType<typeof createDedupStore> | undefined;
    try {
      store = createDedupStore(join(blocker, 'blocked.sqlite'), { requireSqlite: false });
      expect(store.backend).toBe('sqlite');
      expect(() => store!.bindTenant('org-production', 'project-production')).toThrow();
    } finally {
      store?.close();
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
      if (previousRequire === undefined) delete process.env.DEDUP_REQUIRE_SQLITE;
      else process.env.DEDUP_REQUIRE_SQLITE = previousRequire;
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('binds persistent state to one authenticated org/project and preserves the binding across reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-dedup-scope-'));
    const dbPath = join(dir, 'dedup.sqlite');
    try {
      const first = createDedupStore(dbPath);
      expect(first.backend).toBe('sqlite');
      try {
        first.bindTenant('org-a', 'project-a');
        first.add('tenant-a-hash', 30);
        expect(() => first.bindTenant('org-a', 'project-a')).not.toThrow();
      } finally {
        first.close();
      }

      const reopened = createDedupStore(dbPath);
      try {
        expect(() => reopened.bindTenant('org-a', 'project-a')).not.toThrow();
        expect(() => reopened.bindTenant('org-b', 'project-a')).toThrow(/tenant identity mismatch/);
        expect(reopened.has('tenant-a-hash')).toBe(true);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses to auto-adopt legacy persistent rows without a tenant binding', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-dedup-legacy-scope-'));
    const dbPath = join(dir, 'dedup.sqlite');
    try {
      const legacy = createDedupStore(dbPath);
      expect(legacy.backend).toBe('sqlite');
      try {
        legacy.add('legacy-unscoped-hash', 30);
      } finally {
        legacy.close();
      }

      const reopened = createDedupStore(dbPath);
      try {
        expect(() => reopened.bindTenant('org-a', 'project-a')).toThrow(/legacy persistent state has no tenant binding/);
        expect(reopened.has('legacy-unscoped-hash')).toBe(true);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces authenticated tenant binding inside the SQLite store before reads and writes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-dedup-store-boundary-'));
    const dbPath = join(dir, 'dedup.sqlite');
    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const store = createDedupStore(dbPath, { requireSqlite: true, requireTenantBinding: false });
    try {
      expect(store.backend).toBe('sqlite');
      expect(() => store.size()).toThrow(/tenant binding is required/);
      expect(() => store.status('unbound-hash')).toThrow(/tenant binding is required/);
      expect(() => store.claim('unbound-hash', 5)).toThrow(/tenant binding is required/);
      expect(() => store.unknownStats()).toThrow(/tenant binding is required/);
      expect(() => store.listUnknown()).toThrow(/tenant binding is required/);
      expect(() => store.listResolutions()).toThrow(/tenant binding is required/);
      expect(() => store.purgeExpired()).toThrow(/tenant binding is required/);

      store.bindTenant('org-boundary', 'project-boundary');
      expect(() => store.size()).not.toThrow();
      expect(() => store.status('unbound-hash')).not.toThrow();
      expect(() => store.claim('bound-hash', 5)).not.toThrow();
    } finally {
      store.close();
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
      rmSync(dir, { recursive: true, force: true });
    }
  });


  it('does not create directories or open the SQLite file before authenticated tenant binding in production', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-dedup-lazy-open-'));
    const dbPath = join(dir, 'deferred', 'dedup.sqlite');
    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    let store: ReturnType<typeof createDedupStore> | undefined;
    try {
      store = createDedupStore(dbPath, { requireSqlite: true });
      expect(store.backend).toBe('sqlite');
      expect(existsSync(join(dir, 'deferred'))).toBe(false);
      expect(existsSync(dbPath)).toBe(false);

      store.bindTenant('org-lazy-open', 'project-lazy-open');
      expect(existsSync(join(dir, 'deferred'))).toBe(true);
      expect(existsSync(dbPath)).toBe(true);
      expect(store.size()).toBe(0);
    } finally {
      store?.close();
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
      rmSync(dir, { recursive: true, force: true });
    }
  });


});
