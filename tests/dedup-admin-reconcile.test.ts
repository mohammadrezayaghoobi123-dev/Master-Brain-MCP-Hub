import { afterEach, describe, expect, it } from 'vitest';
import { createDedupStore, createMemoryDedupStore } from '../src/lib/dedup-store.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { autoMemoryOperationId } from '../src/lib/hash.js';

const MINUTE = 60_000;
const HASH = 'ab'.repeat(32);

async function invokeReconcile(
  store: ReturnType<typeof createMemoryDedupStore>,
  resolver: (operationId: string) => Promise<unknown>,
  now: number,
  apply = true,
) {
  const { runCliAsync } = await import('../src/cli/dedup-admin.js') as unknown as {
    runCliAsync: (argv: string[], options: Record<string, unknown>) => Promise<number>;
  };
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCliAsync(
    ['reconcile', HASH.slice(0, 12), ...(apply ? ['--yes'] : [])],
    {
      store,
      now,
      operator: 'test-operator',
      brainResolver: resolver,
      io: { out: (line: string) => out.push(line), err: (line: string) => err.push(line) },
    },
  );
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('dedup-admin backend reconciliation', () => {
  const stores: Array<ReturnType<typeof createMemoryDedupStore>> = [];
  afterEach(() => {
    for (const store of stores.splice(0)) store.close();
  });

  function setup(inFlightBudgetMs = 20 * MINUTE) {
    const store = createMemoryDedupStore();
    stores.push(store);
    const owner = store.claim(HASH, 5);
    if (!owner || !store.markUnknown(HASH, owner, inFlightBudgetMs)) {
      throw new Error('failed to create UNKNOWN fixture');
    }
    const row = store.listUnknown()[0];
    return { store, operationId: autoMemoryOperationId(owner), since: row.unknownSince as number };
  }

  it('commits only when the verified Backend receipt contentHash matches the current claim', async () => {
    const { store, operationId, since } = setup();
    const result = await invokeReconcile(
      store,
      async (receivedId) => {
        expect(receivedId).toBe(operationId);
        return { found: true, status: 201, entry: { metadata: { contentHash: HASH } } };
      },
      since + 21 * MINUTE,
    );
    expect(result.code).toBe(0);
    expect(store.status(HASH)).toBe('committed');
    expect(store.listResolutions()).toMatchObject([{ outcome: 'stored', operator: 'test-operator' }]);
  });

  it('keeps UNKNOWN when a positive receipt has a different contentHash', async () => {
    const { store, since } = setup();
    const result = await invokeReconcile(
      store,
      async () => ({ found: true, status: 201, entry: { metadata: { contentHash: 'cd'.repeat(32) } } }),
      since + 21 * MINUTE,
    );
    expect(result.code).toBe(2);
    expect(result.err).toMatch(/contentHash/i);
    expect(store.status(HASH)).toBe('unknown');
    expect(store.listResolutions()).toHaveLength(0);
  });

  it('keeps UNKNOWN when the Backend reports no receipt before resolve_not_before', async () => {
    const { store, since } = setup();
    const result = await invokeReconcile(store, async () => ({ found: false }), since + 15 * MINUTE);
    expect(result.code).toBe(2);
    expect(result.err).toMatch(/resolve_not_before|in-flight|in flight/i);
    expect(store.status(HASH)).toBe('unknown');
    expect(store.listResolutions()).toHaveLength(0);
  });

  it('releases UNKNOWN after a negative receipt only after both safety deadlines', async () => {
    const { store, since } = setup();
    const result = await invokeReconcile(store, async () => ({ found: false }), since + 21 * MINUTE);
    expect(result.code).toBe(0);
    expect(store.status(HASH)).toBeNull();
    expect(store.listResolutions()).toMatchObject([{ outcome: 'not_stored', operator: 'test-operator' }]);
  });

  it('does not mutate on dry-run even when the Backend receipt is positive', async () => {
    const { store, since } = setup();
    const result = await invokeReconcile(
      store,
      async () => ({ found: true, status: 201, entry: { metadata: { contentHash: HASH } } }),
      since + 21 * MINUTE,
      false,
    );
    expect(result.code).toBe(3);
    expect(result.out).toMatch(/dry run/i);
    expect(store.status(HASH)).toBe('unknown');
    expect(store.listResolutions()).toHaveLength(0);
  });

  it('keeps UNKNOWN on resolver errors, including tombstone/conflict responses', async () => {
    const { store, since } = setup();
    const result = await invokeReconcile(
      store,
      async () => { throw new Error('HTTP 409 IDEMPOTENCY_RESULT_TOMBSTONED'); },
      since + 21 * MINUTE,
    );
    expect(result.code).toBe(2);
    expect(store.status(HASH)).toBe('unknown');
    expect(store.listResolutions()).toHaveLength(0);
  });
});

  it('SQLite atomically checks the current claim operation ID and receipt contentHash', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dedup-proof-sqlite-'));
    const store = createDedupStore(join(dir, 'dedup.sqlite'), { requireSqlite: true });
    try {
      const owner = store.claim(HASH, 5);
      if (!owner || !store.markUnknown(HASH, owner, 1_000)) throw new Error('failed to create UNKNOWN fixture');
      const operationId = autoMemoryOperationId(owner);
      const common = { operator: 'test-operator', minAgeMs: 0, expectedOperationId: operationId, now: Date.now() + 2_000 };

      expect(store.resolveUnknown(HASH, {
        ...common,
        outcome: 'stored',
        receiptContentHash: 'cd'.repeat(32),
      })).toEqual({ ok: false, reason: 'receipt_hash_mismatch' });
      expect(store.resolveUnknown(HASH, {
        ...common,
        outcome: 'stored',
        expectedOperationId: 'auto-memory-stale-claim',
        receiptContentHash: HASH,
      })).toEqual({ ok: false, reason: 'operation_mismatch' });
      expect(store.status(HASH)).toBe('unknown');
      expect(store.listResolutions()).toHaveLength(0);

      expect(store.resolveUnknown(HASH, {
        ...common,
        outcome: 'stored',
        receiptContentHash: HASH,
      })).toMatchObject({ ok: true, outcome: 'stored' });
      expect(store.status(HASH)).toBe('committed');
      expect(store.listResolutions()).toMatchObject([{ outcome: 'stored' }]);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
