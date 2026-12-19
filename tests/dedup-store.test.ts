import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { createDedupStore } from '../src/lib/dedup-store.js';

const require = createRequire(import.meta.url);
const Database = (() => {
  try {
    return require('better-sqlite3') as new (path: string) => {
      prepare(sql: string): { run(...params: unknown[]): unknown; get(...params: unknown[]): unknown };
      close(): void;
    };
  } catch {
    return null;
  }
})();

describe('SQLiteDedupStore integration', () => {
  it.skipIf(!Database)('opens a real SQLite database and persists hashes across reopen', () => {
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

  it.skipIf(!Database)('clears stale operation ids when a legacy writer moves UNKNOWN back to PENDING', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-dedup-legacy-writer-'));
    const dbPath = join(dir, 'dedup.sqlite');
    const hash = 'd'.repeat(64);
    const operationId = 'auto-memory-' + hash;
    try {
      const store = createDedupStore(dbPath);
      const token = store.claim(hash, 2)!;
      expect(store.markUnknown(hash, token, 1000, operationId, 'manual')).toBe(true);
      store.close();

      // Simulate a pre-PR binary: it updates state/lease metadata but does not
      // know that operation_id exists and therefore cannot clear that column.
      const legacyDb = new Database!(dbPath);
      try {
        legacyDb.prepare(
          "UPDATE content_hashes SET state = 'pending', owner = ?, expires_at = ?, unknown_since = NULL, resolve_not_before = NULL WHERE hash = ?"
        ).run('legacy-owner', Date.now() + 60_000, hash);
        const row = legacyDb.prepare(
          'SELECT operation_id, source_tool FROM content_hashes WHERE hash = ?'
        ).get(hash) as { operation_id: string | null; source_tool: string | null };
        expect(row.operation_id).toBeNull();
        expect(row.source_tool).toBeNull();
      } finally {
        legacyDb.close();
      }

      const reopened = createDedupStore(dbPath);
      try {
        expect(reopened.status(hash)).toBe('pending');
        expect(reopened.unknownOperationId(hash)).toBeNull();
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!Database)('atomically binds a SQLite Dedup file to one authenticated Backend scope', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-dedup-identity-'));
    const dbPath = join(dir, 'dedup.sqlite');
    const scopeA = JSON.stringify({ identityVersion: 1, orgId: 'org-a', projectId: 'project-a', role: 'service' });
    const scopeB = JSON.stringify({ identityVersion: 1, orgId: 'org-b', projectId: 'project-b', role: 'service' });
    try {
      const first = createDedupStore(dbPath);
      const second = createDedupStore(dbPath);
      try {
        first.bindIdentity(scopeA);
        expect(() => second.bindIdentity(scopeB)).toThrow(/identity mismatch/);
        expect(() => second.bindIdentity(scopeA)).not.toThrow();
        expect(first.claim('tenant-a-hash', 2)).not.toBeNull();
        expect(() => second.bindIdentity(scopeB)).toThrow(/identity mismatch/);
      } finally { first.close(); second.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it.skipIf(!Database)('refuses to assign a new identity to a legacy non-empty SQLite Dedup file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-dedup-legacy-identity-'));
    const dbPath = join(dir, 'dedup.sqlite');
    try {
      const legacy = createDedupStore(dbPath);
      legacy.add('legacy-unscoped-hash', 30);
      legacy.close();
      const reopened = createDedupStore(dbPath);
      try {
        expect(() => reopened.bindIdentity('scope-a')).toThrow(/non-empty legacy SQLite Dedup store/);
        expect(reopened.has('legacy-unscoped-hash')).toBe(true);
      } finally { reopened.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('fails closed instead of falling back to memory when SQLite is required', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-dedup-fail-'));
    const blocker = join(dir, 'not-a-directory');
    writeFileSync(blocker, 'file');
    const previous = process.env.DEDUP_REQUIRE_SQLITE;
    process.env.DEDUP_REQUIRE_SQLITE = '1';
    try {
      expect(() => createDedupStore(join(blocker, 'blocked.sqlite'))).toThrow(
        /SQLite is required \(production, DEDUP_IDENTITY_BINDING_REQUIRED, or DEDUP_REQUIRE_SQLITE\) but unavailable/
      );
    } finally {
      if (previous === undefined) delete process.env.DEDUP_REQUIRE_SQLITE;
      else process.env.DEDUP_REQUIRE_SQLITE = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  
  it('persists UNKNOWN operation ids across restart and reconciles only an exact receipt key', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-dedup-reconcile-'));
    const dbPath = join(dir, 'dedup.sqlite');
    const hash = 'c'.repeat(64);
    const operationId = 'auto-memory-' + hash;
    try {
      const first = createDedupStore(dbPath);
      const token = first.claim(hash, 2)!;
      expect(first.markUnknown(hash, token, 1000, operationId)).toBe(true);
      first.close();
      const reopened = createDedupStore(dbPath);
      try {
        expect(reopened.unknownOperationId(hash)).toBe(operationId);
        expect(reopened.reconcileUnknown(hash, 'wrong-operation', 30)).toBe(false);
        expect(reopened.status(hash)).toBe('unknown');
        expect(reopened.reconcileUnknown(hash, operationId, 30)).toBe(true);
        expect(reopened.status(hash)).toBe('committed');
        expect(reopened.unknownOperationId(hash)).toBeNull();
      } finally { reopened.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });


  it('requires SQLite when authenticated tenant identity binding is enabled', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-dedup-identity-required-'));
    const previous = process.env.DEDUP_IDENTITY_BINDING_REQUIRED;
    process.env.DEDUP_IDENTITY_BINDING_REQUIRED = '1';
    try {
      expect(() => createDedupStore(join(dir, 'dedup.sqlite'), {
        loadDriver: () => { throw new Error('simulated SQLite driver unavailable'); },
      })).toThrow(/SQLite is required.*unavailable/);
    } finally {
      if (previous === undefined) delete process.env.DEDUP_IDENTITY_BINDING_REQUIRED;
      else process.env.DEDUP_IDENTITY_BINDING_REQUIRED = previous;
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
    try {
      expect(() => createDedupStore(join(blocker, 'blocked.sqlite'), { requireSqlite: false })).toThrow(
        /SQLite is required/
      );
    } finally {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
      if (previousRequire === undefined) delete process.env.DEDUP_REQUIRE_SQLITE;
      else process.env.DEDUP_REQUIRE_SQLITE = previousRequire;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
