import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createDedupStore } from '../src/lib/dedup-store.js';

const require = createRequire(import.meta.url);
const RealDatabase = require('better-sqlite3') as new (path: string) => {
  prepare(sql: string): { run(...params: unknown[]): { changes: number } };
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
        outcome: 'not_stored',
        operator: 'audit-test',
        minAgeMs: 0,
        note: 'verified absent',
      })).toMatchObject({ ok: true, outcome: 'not_stored' });

      raw = new RealDatabase(dbPath);
      expect(() => raw!.prepare(
        'UPDATE unknown_resolutions SET note = ? WHERE hash_prefix = ?'
      ).run('tampered', hash.slice(0, 12))).toThrow(/operator audit is append-only/);
      expect(() => raw!.prepare(
        'DELETE FROM unknown_resolutions WHERE hash_prefix = ?'
      ).run(hash.slice(0, 12))).toThrow(/operator audit is append-only/);

      expect(store.listResolutions()).toMatchObject([
        { hashPrefix: hash.slice(0, 12), outcome: 'not_stored', operator: 'audit-test', note: 'verified absent' },
      ]);
    } finally {
      raw?.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});