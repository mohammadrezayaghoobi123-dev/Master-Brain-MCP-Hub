import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDedupStore } from '../src/lib/dedup-store.js';
import Database from 'better-sqlite3';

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

  it('migrates a legacy on-disk database and installs the required indexes and guards', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-dedup-legacy-'));
    const dbPath = join(dir, 'legacy.sqlite');
    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE content_hashes (
        hash TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );
      INSERT INTO content_hashes(hash, expires_at) VALUES('legacy-hash', 4102444800000);
    `);
    legacy.close();

    try {
      const store = createDedupStore(dbPath);
      try {
        expect(store.status('legacy-hash')).toBe('committed');

        const db = new Database(dbPath);
        try {
          const columns = db.pragma('table_info(content_hashes)') as Array<{
            name: string; type: string; notnull: number; dflt_value: string | null;
          }>;
          expect(columns.map((column) => column.name)).toEqual([
            'hash', 'expires_at', 'state', 'owner', 'unknown_since', 'resolve_not_before',
          ]);
          expect(columns.find((column) => column.name === 'state')).toMatchObject({
            type: 'TEXT', notnull: 1, dflt_value: "'committed'",
          });
          expect(columns.find((column) => column.name === 'resolve_not_before')).toMatchObject({
            type: 'INTEGER', notnull: 0, dflt_value: null,
          });

          const indexes = db.prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'content_hashes'"
          ).all().map((row: { name: string }) => row.name);
          expect(indexes).toContain('idx_hashes_expires');
          expect(indexes).toContain('idx_hashes_state_unknown_since');

          const triggers = db.prepare(
            "SELECT name FROM sqlite_master WHERE type = 'trigger'"
          ).all().map((row: { name: string }) => row.name);
          expect(triggers).toEqual(expect.arrayContaining([
            'protect_unknown_expiry_update',
            'protect_unknown_delete',
            'protect_unknown_resolutions_update',
            'protect_unknown_resolutions_delete',
          ]));
        } finally {
          db.close();
        }
      } finally {
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces UNKNOWN quarantine and append-only audit triggers in live SQLite', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-dedup-triggers-'));
    const dbPath = join(dir, 'dedup.sqlite');

    try {
      const store = createDedupStore(dbPath);
      const db = new Database(dbPath);
      try {
        const token = store.claim('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', 5);
        expect(token).toBeTruthy();
        expect(store.markUnknown('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', token!)).toBe(true);

        expect(() => db.prepare(
          "UPDATE content_hashes SET expires_at = expires_at + 1 WHERE hash = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'"
        ).run()).toThrow(/UNKNOWN quarantine expiry is immutable/);
        expect(() => db.prepare(
          "DELETE FROM content_hashes WHERE hash = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'"
        ).run()).toThrow(/UNKNOWN quarantine cannot be deleted/);
        expect(store.status('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef')).toBe('unknown');

        const resolved = store.resolveUnknown(''.padEnd(12, '0'), {
          outcome: 'stored', operator: 'integration-test', minAgeMs: 0,
        });
        expect(resolved).toMatchObject({ ok: false, reason: 'not_found' });

        const exactPrefix = db.prepare(
          "SELECT substr(hash, 1, 12) AS prefix FROM content_hashes WHERE hash = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'"
        ).get() as { prefix: string };
        expect(store.resolveUnknown(exactPrefix.prefix, {
          outcome: 'stored', operator: 'integration-test', minAgeMs: 0,
        })).toMatchObject({ ok: true, outcome: 'stored' });

        expect(() => db.prepare(
          "UPDATE unknown_resolutions SET note = 'tampered' WHERE hash_prefix = ?"
        ).run(exactPrefix.prefix)).toThrow(/operator audit is append-only/);
        expect(() => db.prepare(
          "DELETE FROM unknown_resolutions WHERE hash_prefix = ?"
        ).run(exactPrefix.prefix)).toThrow(/operator audit is append-only/);
      } finally {
        db.close();
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

});
