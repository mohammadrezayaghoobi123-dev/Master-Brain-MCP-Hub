import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { AutoMemoryMiddleware } from '../src/middleware/auto-memory.js';
import type { DedupStore } from '../src/lib/dedup-store.js';
import { _resetBrainClientForTests } from '../src/brain/client.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDedupStore, createMemoryDedupStore } from '../src/lib/dedup-store.js';
import { contentHash } from '../src/lib/hash.js';

const originalFetch = global.fetch;

afterEach(() => {
  global.fetch = originalFetch;
  _resetBrainClientForTests();
});

// Use the production in-memory implementation so these tests exercise the real two-phase semantics.
function memoryDedup(): DedupStore {
  return createMemoryDedupStore();
}

describe('AutoMemoryMiddleware', () => {
  let mw: AutoMemoryMiddleware;

  beforeEach(() => {
    mw = new AutoMemoryMiddleware(
      { enabled: true, minConfidence: 0.7, maxEntriesPerSession: 2 },
      memoryDedup()
    );
  });

  afterEach(() => {
    mw.close();
  });

  it('skips when disabled', async () => {
    mw.updateConfig({ enabled: false });
    const r = await mw.processInteraction('q', 'a', { tool: 'manual' });
    expect(r.saved).toBe(false);
    expect(r.reason).toBe('disabled');
  });

  it('updateConfig clamps minConfidence into [0,1]', () => {
    mw.updateConfig({ minConfidence: 2 });
    expect(mw.getStatus().config.minConfidence).toBe(1);
    mw.updateConfig({ minConfidence: -1 });
    expect(mw.getStatus().config.minConfidence).toBe(0);
  });
});

describe('content hash integration (dedup)', () => {
  it('second identical interaction is rejected as duplicate after hash is recorded', async () => {
    const dedup = memoryDedup();
    const mw = new AutoMemoryMiddleware({ enabled: true, minConfidence: 0.99 }, dedup);

    const { contentHash } = await import('../src/lib/hash.js');
    const h = contentHash('same request\n---\nsame response');
    dedup.add(h, 30);

    const r = await mw.processInteraction('same request', 'same response', {
      tool: 'manual',
      session_id: 's1',
    });
    expect(r.saved).toBe(false);
    expect(r.reason).toBe('duplicate');
    mw.close();
  });
});


describe('AutoMemoryMiddleware concurrent deduplication', () => {
  it('allows only one concurrent save for the same request/response pair', async () => {
    const dedup = memoryDedup();
    const mw = new AutoMemoryMiddleware({ enabled: true, minConfidence: 0.5 }, dedup);
    const analysis = {
      isImportant: true,
      type: 'decision' as const,
      summary: 'A durable decision',
      tags: ['decision'],
      confidence: 0.99,
    };

    let releaseAnalysis!: () => void;
    const analysisGate = new Promise<void>((resolve) => {
      releaseAnalysis = resolve;
    });
    const analyze = vi.spyOn(mw as any, 'analyzeImportance').mockImplementation(async () => {
      await analysisGate;
      return analysis;
    });

    _resetBrainClientForTests();
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({
        id: '123e4567-e89b-42d3-a456-426614174000',
        type: 'decision',
        content: 'A durable decision',
        tags: ['decision'],
        timestamp: new Date().toISOString(),
        source: { tool: 'manual' },
      }),
    }) as unknown as typeof fetch;

    const first = mw.processInteraction('same request', 'same response', {
      tool: 'manual',
      session_id: 'concurrent-session',
    });
    const second = mw.processInteraction('same request', 'same response', {
      tool: 'manual',
      session_id: 'concurrent-session',
    });

    await Promise.resolve();
    releaseAnalysis();
    const results = await Promise.all([first, second]);

    expect(analyze).toHaveBeenCalledTimes(1);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(results.filter((result) => result.saved)).toHaveLength(1);
    // The loser raced an in-flight interaction: it is retryable, not a final duplicate.
    expect(results.filter((result) => result.reason === 'duplicate_in_flight')).toHaveLength(1);
    expect(results.find((result) => result.reason === 'duplicate_in_flight')?.retryable).toBe(true);

    mw.close();
    _resetBrainClientForTests();
  });
});



describe('AutoMemoryMiddleware concurrent session limits', () => {
  it('reserves per-session capacity before concurrent analysis starts', async () => {
    const mw = new AutoMemoryMiddleware({ enabled: true, minConfidence: 0.7, maxEntriesPerSession: 1 }, memoryDedup());

    let releaseAnalysis!: () => void;
    const analysisGate = new Promise<void>((resolve) => {
      releaseAnalysis = resolve;
    });
    const analyze = vi.spyOn(mw as any, 'analyzeImportance').mockImplementation(async () => {
      await analysisGate;
      return {
        isImportant: true,
        type: 'decision',
        summary: 'One allowed session entry',
        tags: ['test'],
        confidence: 1,
      };
    });

    _resetBrainClientForTests();
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({
        id: '123e4567-e89b-42d3-a456-426614174000',
        type: 'decision',
        content: 'One allowed session entry',
        tags: ['test'],
        timestamp: new Date().toISOString(),
        source: { tool: 'manual' },
      }),
    }) as unknown as typeof fetch;

    const first = mw.processInteraction('request one', 'response one', {
      tool: 'manual',
      session_id: 'limited-session',
    });
    const second = await mw.processInteraction('request two', 'response two', {
      tool: 'manual',
      session_id: 'limited-session',
    });

    expect(second.saved).toBe(false);
    expect(second.reason).toBe('session_rate_limit');
    expect(analyze).toHaveBeenCalledTimes(1);

    releaseAnalysis();
    const firstResult = await first;
    expect(firstResult.saved).toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(mw.getStatus().sessionCounts['limited-session']).toBe(1);

    _resetBrainClientForTests();
  });
});


describe('AutoMemoryMiddleware reservation recovery', () => {
  const analysis = {
    isImportant: true,
    type: 'decision' as const,
    summary: 'Retryable durable decision',
    tags: ['recovery'],
    confidence: 1,
  };

  it('releases dedup and session reservations after analysis failure', async () => {
    const dedup = memoryDedup();
    const mw = new AutoMemoryMiddleware(
      { enabled: true, minConfidence: 0.7, maxEntriesPerSession: 2 },
      dedup
    );
    const analyze = vi.spyOn(mw as any, 'analyzeImportance')
      .mockRejectedValueOnce(new Error('temporary analysis failure'))
      .mockResolvedValueOnce(analysis);
    _resetBrainClientForTests();
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({
        id: '123e4567-e89b-42d3-a456-426614174000',
        type: 'decision',
        content: analysis.summary,
        tags: analysis.tags,
        timestamp: new Date().toISOString(),
        source: { tool: 'manual', session_id: 'recovery-session' },
      }),
    }) as unknown as typeof fetch;

    try {
      await expect(mw.processInteraction('retry request', 'retry response', {
        tool: 'manual',
        session_id: 'recovery-session',
      })).rejects.toThrow('temporary analysis failure');

      await expect(mw.processInteraction('retry request', 'retry response', {
        tool: 'manual',
        session_id: 'recovery-session',
      })).resolves.toMatchObject({ saved: true });

      expect(analyze).toHaveBeenCalledTimes(2);
      expect(global.fetch).toHaveBeenCalledTimes(1);
      expect(mw.getStatus().sessionCounts['recovery-session']).toBe(1);
    } finally {
      mw.close();
      _resetBrainClientForTests();
    }
  });

  it('retains the dedup claim after an HTTP save failure without a backend non-persistence guarantee', async () => {
    const dedup = memoryDedup();
    const mw = new AutoMemoryMiddleware(
      { enabled: true, minConfidence: 0.7, maxEntriesPerSession: 1 },
      dedup
    );
    const analyze = vi.spyOn(mw as any, 'analyzeImportance').mockResolvedValue(analysis);
    _resetBrainClientForTests();
    global.fetch = vi.fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: async () => ({ message: 'definitive backend rejection' }),
      })
      .mockResolvedValueOnce({ status: 200, json: async () => ({ found: false }) }) as unknown as typeof fetch;

    try {
      await expect(mw.processInteraction('save retry request', 'save retry response', {
        tool: 'manual',
        session_id: 'save-recovery-session',
      })).rejects.toThrow('definitive backend rejection');

      await expect(mw.processInteraction('save retry request', 'save retry response', {
        tool: 'manual',
        session_id: 'save-recovery-session',
      })).resolves.toMatchObject({
        saved: false,
        reason: 'outcome_unknown',
        retryable: false,
      });

      expect(analyze).toHaveBeenCalledTimes(1);
      expect(global.fetch).toHaveBeenCalledTimes(2);
      expect(mw.getStatus().sessionCounts['save-recovery-session']).toBeUndefined();
    } finally {
      mw.close();
      _resetBrainClientForTests();
    }
  });
});

describe('Auto-Memory backend receipt reconciliation', () => {
  it('uses the durable claim owner token as the default Backend operation ID', async () => {
    const dedup = memoryDedup();
    const markUnknown = vi.spyOn(dedup, 'markUnknown');
    const mw = new AutoMemoryMiddleware({ enabled: true, minConfidence: 0.7 }, dedup);
    const analysis = {
      isImportant: true,
      type: 'decision' as const,
      summary: 'Owner-scoped backend operation',
      tags: ['idempotency'],
      confidence: 1,
    };
    vi.spyOn(mw as any, 'analyzeImportance').mockResolvedValue(analysis);
    _resetBrainClientForTests();
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({
        id: '123e4567-e89b-42d3-a456-426614174099',
        type: 'decision',
        content: analysis.summary,
        tags: analysis.tags,
        timestamp: new Date().toISOString(),
        source: { tool: 'auto-memory' },
      }),
    }) as unknown as typeof fetch;

    try {
      await expect(mw.processInteraction(
        'owner-scoped request',
        'owner-scoped response',
        { tool: 'api', session_id: 'owner-scoped-operation' },
      )).resolves.toMatchObject({ saved: true });

      expect(markUnknown).toHaveBeenCalledTimes(1);
      const [, ownerToken, , storedOperationId] = markUnknown.mock.calls[0];
      expect(ownerToken).toMatch(/^[0-9a-f-]{36}$/i);
      expect(storedOperationId).toBe(ownerToken);
      expect(global.fetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          headers: expect.objectContaining({
            'Idempotency-Key': ownerToken,
          }),
        }),
      );
    } finally {
      mw.close();
      _resetBrainClientForTests();
    }
  });

  it('recovers a committed write after response loss and process restart without another create', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-auto-reconcile-'));
    const dbPath = join(dir, 'dedup.sqlite');
    const request = 'reconciliation request';
    const response = 'reconciliation response';
    const hash = contentHash(request + '\n---\n' + response);
    let operationId = '';
    const analysis = { isImportant: true, type: 'decision' as const, summary: 'Recovered committed decision', tags: ['recovery'], confidence: 1 };
    const entry = {
      id: '123e4567-e89b-42d3-a456-426614174000',
      type: 'decision', content: analysis.summary, tags: analysis.tags,
      timestamp: new Date().toISOString(), source: { tool: 'manual' },
      metadata: { contentHash: hash },
    };
    const firstStore = createDedupStore(dbPath);
    const first = new AutoMemoryMiddleware({ enabled: true, minConfidence: 0.7 }, firstStore);
    vi.spyOn(first as any, 'analyzeImportance').mockResolvedValue(analysis);
    _resetBrainClientForTests();
    global.fetch = vi.fn().mockRejectedValue(new TypeError('socket reset after backend commit')) as unknown as typeof fetch;
    try {
      await expect(first.processInteraction(request, response, { tool: 'manual', session_id: 'receipt-restart' })).rejects.toThrow();
      expect(firstStore.status(hash)).toBe('unknown');
      operationId = firstStore.unknownOperationId(hash) ?? '';
      expect(operationId).toMatch(/^[0-9a-f-]{36}$/i);
    } finally { first.close(); _resetBrainClientForTests(); }

    const secondStore = createDedupStore(dbPath);
    const second = new AutoMemoryMiddleware({ enabled: true, minConfidence: 0.7 }, secondStore);
    const analyze = vi.spyOn(second as any, 'analyzeImportance');
    global.fetch = vi.fn().mockResolvedValue({ status: 200, json: async () => ({ found: true, entry, status: 201 }) }) as unknown as typeof fetch;
    try {
      // A retry can arrive through a different caller tool. Reconciliation
      // must compare against the original persisted source, not this retry.
      await expect(second.processInteraction(request, response, { tool: 'api', session_id: 'receipt-restart' }))
        .resolves.toMatchObject({ saved: false, reason: 'duplicate_reconciled' });
      expect(global.fetch).toHaveBeenCalledTimes(1);
      const [url, init] = (global.fetch as any).mock.calls[0];
      expect(String(url)).toContain('/api/brain/operations/resolve');
      expect(JSON.parse(String(init.body))).toEqual({ operationId });
      expect(analyze).not.toHaveBeenCalled();
      expect(secondStore.status(hash)).toBe('committed');
    } finally { second.close(); _resetBrainClientForTests(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('keeps UNKNOWN when the resolver reports no receipt', async () => {
    const dedup = memoryDedup();
    const hash = contentHash('unknown request\n---\nunknown response');
    const token = dedup.claim(hash, 2)!;
    dedup.markUnknown(hash, token, 1000, token);
    const mw = new AutoMemoryMiddleware({ enabled: true }, dedup);
    _resetBrainClientForTests();
    global.fetch = vi.fn().mockResolvedValue({ status: 200, json: async () => ({ found: false }) }) as unknown as typeof fetch;
    try {
      await expect(mw.processInteraction('unknown request', 'unknown response', { tool: 'api' }))
        .resolves.toMatchObject({ saved: false, reason: 'outcome_unknown', retryable: false });
      expect(dedup.status(hash)).toBe('unknown');
    } finally { mw.close(); _resetBrainClientForTests(); }
  });
});

describe('Auto-Memory UNKNOWN observability', () => {
  it('exposes unknown claim count and oldest timestamp without exposing owner tokens', () => {
    const dedup = memoryDedup();
    const owner = dedup.claim('observability-hash', 5)!;
    dedup.markUnknown('observability-hash', owner);
    const mw = new AutoMemoryMiddleware({ enabled: true }, dedup);
    try {
      const status = mw.getStatus();
      expect(status.unknownClaims.count).toBe(1);
      expect(status.unknownClaims.oldestAt).toEqual(expect.any(Number));
      expect(status.unknownClaims.oldestAt).toBeLessThanOrEqual(Date.now());
      expect(status.effectiveLeaseMs).toBeGreaterThan(0);
      expect(JSON.stringify(status)).not.toContain(owner);
    } finally {
      mw.close();
    }
  });
});

describe('SQLite dedup reservations', () => {
  it('allows only one reservation across store instances sharing the same database', () => {
    const directory = mkdtempSync(join(tmpdir(), 'master-brain-dedup-'));
    const databasePath = join(directory, 'dedup.sqlite');
    const first = createDedupStore(databasePath);
    const second = createDedupStore(databasePath);
    const hash = 'a'.repeat(64);

    try {
      const firstToken = first.claim(hash, 1);
      expect(firstToken).toEqual(expect.any(String));
      expect(second.claim(hash, 1)).toBeNull();
      first.release(hash, firstToken!);
      const secondToken = second.claim(hash, 1);
      expect(secondToken).toEqual(expect.any(String));
      second.release(hash, secondToken!);
    } finally {
      first.close();
      second.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not let an expired reservation release delete a newer claim', () => {
    const directory = mkdtempSync(join(tmpdir(), 'master-brain-dedup-lease-'));
    const databasePath = join(directory, 'dedup.sqlite');
    const first = createDedupStore(databasePath);
    const second = createDedupStore(databasePath);
    const hash = 'b'.repeat(64);
    const now = vi.spyOn(Date, 'now');
    try {
      now.mockReturnValue(1_700_000_000_000);
      const oldToken = first.claim(hash, 1);
      expect(oldToken).toEqual(expect.any(String));

      now.mockReturnValue(1_700_000_060_001);
      const newToken = second.claim(hash, 1);
      expect(newToken).toEqual(expect.any(String));
      expect(newToken).not.toBe(oldToken);

      first.release(hash, oldToken!);
      expect(second.has(hash)).toBe(true);

      second.release(hash, newToken!);
      expect(second.has(hash)).toBe(false);
    } finally {
      now.mockRestore();
      first.close();
      second.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});


describe('AutoMemoryMiddleware concurrent session limits', () => {
  it('does not allow concurrent distinct interactions to exceed the per-session save limit', async () => {
    const mw = new AutoMemoryMiddleware({ enabled: true, minConfidence: 0.7, maxEntriesPerSession: 1 }, memoryDedup());

    let releaseAnalysis!: () => void;
    let signalFirstAnalysis!: () => void;
    let signalSecondAnalysis!: () => void;
    const analysisGate = new Promise<void>((resolve) => { releaseAnalysis = resolve; });
    const firstStarted = new Promise<void>((resolve) => { signalFirstAnalysis = resolve; });
    const secondStarted = new Promise<void>((resolve) => { signalSecondAnalysis = resolve; });

    let analysisCalls = 0;
    vi.spyOn(mw as any, 'analyzeImportance').mockImplementation(async () => {
      analysisCalls += 1;
      if (analysisCalls === 1) signalFirstAnalysis();
      else signalSecondAnalysis();
      await analysisGate;
      return {
        isImportant: true,
        type: 'decision',
        summary: 'A durable decision',
        tags: ['test'],
        confidence: 1,
      };
    });

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({
        id: '123e4567-e89b-42d3-a456-426614174000',
        type: 'decision',
        content: 'A durable decision',
        tags: ['test'],
        source: { tool: 'manual', session_id: 'session-1' },
        timestamp: '2026-11-09T00:00:00.000Z',
      }),
    });
    global.fetch = fetchMock as any;

    const first = mw.processInteraction('request one', 'response one', {
      tool: 'manual',
      session_id: 'session-1',
    });
    await firstStarted;

    const secondPromise = mw.processInteraction('request two', 'response two', {
      tool: 'manual',
      session_id: 'session-1',
    });
    const secondOutcome = await Promise.race([
      secondPromise.then((result) => ({ kind: 'result' as const, result })),
      secondStarted.then(() => ({ kind: 'analysis' as const })),
    ]);

    expect(secondOutcome).toEqual({
      kind: 'result',
      result: { saved: false, reason: 'session_rate_limit' },
    });

    releaseAnalysis();
    expect(await first).toMatchObject({ saved: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});


describe('AutoMemoryMiddleware durable-save recovery', () => {
  it('retains UNKNOWN when local commit fails after a confirmed durable save', async () => {
    const dedup = memoryDedup();
    const commit = vi.spyOn(dedup, 'commit').mockImplementation(() => {
      throw new Error('temporary dedup store failure');
    });
    const add = vi.spyOn(dedup, 'add');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const mw = new AutoMemoryMiddleware(
      { enabled: true, minConfidence: 0.7, maxEntriesPerSession: 2 },
      dedup
    );
    const analysis = {
      isImportant: true,
      type: 'decision' as const,
      summary: 'Durably saved despite dedup refresh failure',
      tags: ['recovery'],
      confidence: 1,
    };
    vi.spyOn(mw as any, 'analyzeImportance').mockResolvedValue(analysis);
    _resetBrainClientForTests();
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({
        id: '123e4567-e89b-42d3-a456-426614174000',
        type: 'decision',
        content: analysis.summary,
        tags: analysis.tags,
        timestamp: new Date().toISOString(),
        source: { tool: 'manual', session_id: 'durable-save-session' },
      }),
    }) as unknown as typeof fetch;

    try {
      await expect(mw.processInteraction('durable request', 'durable response', {
        tool: 'manual',
        session_id: 'durable-save-session',
      })).resolves.toMatchObject({ saved: true });

      const hash = contentHash('durable request\n---\ndurable response');
      expect(commit).toHaveBeenCalledTimes(1);
      expect(add).not.toHaveBeenCalled();
      expect(dedup.status(hash)).toBe('unknown');
      expect(mw.getStatus().sessionCounts['durable-save-session']).toBe(1);
      await expect(mw.processInteraction('durable request', 'durable response', {
        tool: 'manual',
        session_id: 'durable-save-session',
      })).resolves.toMatchObject({ saved: false, reason: 'outcome_unknown', retryable: false });
      expect(global.fetch).toHaveBeenCalledTimes(2);
    } finally {
      mw.close();
      _resetBrainClientForTests();
    }
  });
});

describe('pre-dispatch transport recovery', () => {
  const analysis = {
    isImportant: true,
    type: 'decision' as const,
    summary: 'Retry after a proven pre-dispatch failure',
    tags: ['pre-dispatch'],
    confidence: 1,
  };

  it('releases UNKNOWN only for a transport error proving no connection was established', async () => {
    const dedup = memoryDedup();
    const mw = new AutoMemoryMiddleware({ enabled: true, minConfidence: 0.7 }, dedup);
    vi.spyOn(mw as any, 'analyzeImportance').mockResolvedValue(analysis);
    _resetBrainClientForTests();

    const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const fetchFailure = Object.assign(new TypeError('fetch failed'), { cause: refused });
    global.fetch = vi.fn()
      .mockRejectedValueOnce(fetchFailure)
      .mockResolvedValueOnce({
        ok: true,
        status: 201,
        json: async () => ({
          id: '123e4567-e89b-42d3-a456-426614174000',
          type: 'decision',
          content: analysis.summary,
          tags: analysis.tags,
          timestamp: new Date().toISOString(),
          source: { tool: 'manual' },
        }),
      }) as unknown as typeof fetch;

    try {
      await expect(mw.processInteraction('pre-dispatch req', 'res', { tool: 'manual' }))
        .rejects.toMatchObject({
          code: 'BRAIN_UNREACHABLE',
          details: { networkCode: 'ECONNREFUSED', requestDisposition: 'not_dispatched' },
        });
      expect(dedup.status(contentHash('pre-dispatch req\n---\nres'))).toBeNull();

      await expect(mw.processInteraction('pre-dispatch req', 'res', { tool: 'manual' }))
        .resolves.toMatchObject({ saved: true });
      expect(global.fetch).toHaveBeenCalledTimes(2);
    } finally {
      mw.close();
      _resetBrainClientForTests();
    }
  });

  it('reverts the matching UNKNOWN claim after EAI_AGAIN and allows one successful retry', async () => {
    const dedup = memoryDedup();
    const mw = new AutoMemoryMiddleware({ enabled: true, minConfidence: 0.7 }, dedup);
    vi.spyOn(mw as any, 'analyzeImportance').mockResolvedValue(analysis);
    _resetBrainClientForTests();

    const dnsFailure = Object.assign(new Error('temporary name resolution failure'), {
      code: 'EAI_AGAIN',
    });
    const fetchFailure = Object.assign(new TypeError('fetch failed'), { cause: dnsFailure });
    const savedEntry = {
      id: '123e4567-e89b-42d3-a456-426614174000',
      type: 'decision',
      content: analysis.summary,
      tags: analysis.tags,
      timestamp: new Date().toISOString(),
      source: { tool: 'manual' },
    };
    global.fetch = vi.fn()
      .mockRejectedValueOnce(fetchFailure)
      .mockResolvedValueOnce({
        ok: true,
        status: 201,
        json: async () => savedEntry,
      }) as unknown as typeof fetch;

    const hash = contentHash('eai-again request\n---\nresponse');
    try {
      await expect(mw.processInteraction('eai-again request', 'response', { tool: 'manual' }))
        .rejects.toMatchObject({
          code: 'BRAIN_UNREACHABLE',
          details: { networkCode: 'EAI_AGAIN', requestDisposition: 'not_dispatched' },
        });
      expect(dedup.status(hash)).toBeNull();

      await expect(mw.processInteraction('eai-again request', 'response', { tool: 'manual' }))
        .resolves.toMatchObject({ saved: true });
      expect(global.fetch).toHaveBeenCalledTimes(2);
      expect(dedup.status(hash)).toBe('committed');
    } finally {
      mw.close();
      _resetBrainClientForTests();
    }
  });

  it('does not reopen retry after ECONNRESET because dispatch may already have happened', async () => {
    const dedup = memoryDedup();
    const mw = new AutoMemoryMiddleware({ enabled: true, minConfidence: 0.7 }, dedup);
    vi.spyOn(mw as any, 'analyzeImportance').mockResolvedValue(analysis);
    _resetBrainClientForTests();

    const reset = Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
    global.fetch = vi.fn().mockRejectedValue(
      Object.assign(new TypeError('fetch failed'), { cause: reset })
    ) as unknown as typeof fetch;

    try {
      await expect(mw.processInteraction('ambiguous reset req', 'res', { tool: 'manual' }))
        .rejects.toMatchObject({ code: 'BRAIN_UNREACHABLE' });
      expect(dedup.status(contentHash('ambiguous reset req\n---\nres'))).toBe('unknown');
      await expect(mw.processInteraction('ambiguous reset req', 'res', { tool: 'manual' }))
        .resolves.toMatchObject({ reason: 'outcome_unknown', retryable: false });
      expect(global.fetch).toHaveBeenCalledTimes(2);
    } finally {
      mw.close();
      _resetBrainClientForTests();
    }
  });
});

describe('Auto-Memory producer contract', () => {
  it.each([[], [' '], ['\t']])(
    'does not dispatch a Brain POST when model tags are invalid (%#)',
    async (tags) => {
      const mw = new AutoMemoryMiddleware(
        { enabled: true, minConfidence: 0.7 },
        memoryDedup()
      );
      const create = vi.fn().mockResolvedValue({
        content: [{
          type: 'text',
          text: JSON.stringify({
            isImportant: true,
            type: 'decision',
            summary: 'A durable decision with invalid tags',
            tags,
            confidence: 1,
          }),
        }],
      });
      vi.spyOn(mw as any, 'getAnthropic').mockReturnValue({ messages: { create } });
      const fetchMock = vi.fn();
      global.fetch = fetchMock as unknown as typeof fetch;

      try {
        await expect(mw.processInteraction('invalid-tags request', 'response', {
          tool: 'manual',
        })).resolves.toMatchObject({
          saved: false,
          reason: 'below_threshold',
        });
        expect(create).toHaveBeenCalledTimes(1);
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        mw.close();
      }
    }
  );
});

describe('caller-stable operation identity', () => {
  it('forwards an explicit operation ID to the canonical Brain save request', async () => {
    const dedup = memoryDedup();
    const mw = new AutoMemoryMiddleware({ enabled: true, minConfidence: 0.7 }, dedup);
    const analysis = {
      isImportant: true,
      type: 'decision' as const,
      summary: 'Stable operation identity',
      tags: ['operation-id'],
      confidence: 1,
    };
    vi.spyOn(mw as any, 'analyzeImportance').mockResolvedValue(analysis);
    _resetBrainClientForTests();
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({
        id: '123e4567-e89b-42d3-a456-426614174000',
        type: 'decision',
        content: analysis.summary,
        tags: analysis.tags,
        timestamp: new Date().toISOString(),
        source: { tool: 'auto-memory' },
      }),
    }) as unknown as typeof fetch;

    try {
      await expect(mw.processInteraction(
        'operation identity request',
        'operation identity response',
        { tool: 'manual', session_id: 'operation-id-session' },
        'caller-observe-op-001',
      )).resolves.toMatchObject({ saved: true });

      expect(global.fetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          headers: expect.objectContaining({
            'Idempotency-Key': 'caller-observe-op-001',
          }),
        }),
      );
    } finally {
      mw.close();
      _resetBrainClientForTests();
    }
  });
});

describe('direct Auto-Memory save operation identity', () => {
  it('forwards an explicit operation ID through saveDirectly', async () => {
    const mw = new AutoMemoryMiddleware({ enabled: true }, memoryDedup());
    _resetBrainClientForTests();
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({
        id: '123e4567-e89b-42d3-a456-426614174001',
        type: 'decision',
        content: 'Direct stable save',
        tags: ['direct'],
        timestamp: new Date().toISOString(),
        source: { tool: 'manual' },
      }),
    }) as unknown as typeof fetch;

    try {
      await mw.saveDirectly(
        'Direct stable save',
        'decision',
        ['direct'],
        { tool: 'manual' },
        'caller-direct-op-001',
      );
      expect(global.fetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          headers: expect.objectContaining({
            'Idempotency-Key': 'caller-direct-op-001',
          }),
        }),
      );
    } finally {
      mw.close();
      _resetBrainClientForTests();
    }
  });
});


describe('tenant identity binding enforcement', () => {
  it('rejects an in-memory Dedup store when authenticated identity binding is required', async () => {
    const previousBinding = process.env.DEDUP_IDENTITY_BINDING_REQUIRED;
    process.env.DEDUP_IDENTITY_BINDING_REQUIRED = '1';
    const dedup = createMemoryDedupStore();
    const guarded = new AutoMemoryMiddleware({ enabled: true, minConfidence: 0.7 }, dedup);
    const fetchMock = vi.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
    const analyze = vi.spyOn(guarded as any, 'analyzeImportance');

    try {
      await expect(guarded.processInteraction('identity guard request', 'identity guard response', {
        tool: 'manual',
      })).rejects.toMatchObject({ code: 'CONFIGURATION_ERROR' });
      expect(analyze).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(dedup.size()).toBe(0);
    } finally {
      guarded.close();
      if (previousBinding === undefined) delete process.env.DEDUP_IDENTITY_BINDING_REQUIRED;
      else process.env.DEDUP_IDENTITY_BINDING_REQUIRED = previousBinding;
    }
  });
});
