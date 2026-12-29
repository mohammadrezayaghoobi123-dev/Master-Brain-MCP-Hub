import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDedupStore, createMemoryDedupStore } from '../src/lib/dedup-store.js';

const hash = 'a'.repeat(64);
const operationIdPattern = /^auto-memory-[0-9a-f]{64}$/;

describe('stable Backend operation identity', () => {
  it('exposes a derived operation ID for an UNKNOWN memory claim without exposing its owner token', () => {
    const store = createMemoryDedupStore();
    try {
      const owner = store.claim(hash, 5);
      expect(owner).not.toBeNull();
      expect(store.markUnknown(hash, owner as string)).toBe(true);

      const row = store.listUnknown()[0] as unknown as { operationId?: string };
      expect(row.operationId).toMatch(operationIdPattern);
      expect(row.operationId).not.toBe(owner);
    } finally {
      store.close();
    }
  });

  it('preserves the same operation ID across a SQLite store restart', () => {
    const directory = mkdtempSync(join(tmpdir(), 'dedup-operation-id-'));
    const databasePath = join(directory, 'dedup.sqlite');
    let store = createDedupStore(databasePath, { requireSqlite: true });
    let operationId: string | undefined;
    try {
      const owner = store.claim(hash, 5);
      expect(owner).not.toBeNull();
      expect(store.markUnknown(hash, owner as string)).toBe(true);
      operationId = (store.listUnknown()[0] as unknown as { operationId?: string }).operationId;
      expect(operationId).toMatch(operationIdPattern);
    } finally {
      store.close();
    }

    store = createDedupStore(databasePath, { requireSqlite: true });
    try {
      expect((store.listUnknown()[0] as unknown as { operationId?: string }).operationId).toBe(operationId);
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
