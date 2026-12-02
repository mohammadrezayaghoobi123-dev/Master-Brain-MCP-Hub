import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { AutoMemoryMiddleware } from '../src/middleware/auto-memory.js';
import type { DedupStore } from '../src/lib/dedup-store.js';

function memoryDedup(): DedupStore {
  const map = new Map<string, number>();
  return {
    has: (h) => {
      const exp = map.get(h);
      if (exp === undefined) return false;
      if (Date.now() > exp) {
        map.delete(h);
        return false;
      }
      return true;
    },
    add: (h, ttl) => {
      map.set(h, Date.now() + ttl * 60_000);
    },
    purgeExpired: () => 0,
    size: () => map.size,
    close: () => map.clear(),
  };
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


describe('AutoMemoryMiddleware analysis tag boundary', () => {
  function installAnalyzer(middleware: AutoMemoryMiddleware, tags: string[]) {
    const create = vi.fn().mockResolvedValue({
      id: 'msg_test',
      type: 'message',
      role: 'assistant',
      model: 'test-model',
      content: [{
        type: 'text',
        text: JSON.stringify({
          isImportant: true,
          type: 'decision',
          summary: 'A durable decision',
          tags,
          confidence: 1,
        }),
      }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    vi.spyOn(middleware as any, 'getAnthropic').mockReturnValue({ messages: { create } });
    return create;
  }

  it.each([
    ['empty tag list', []],
    ['whitespace-only tag', ['   ']],
    ['tab/newline-only tag', ['\\t\\n']],
  ])('does not dispatch a Brain write for %s', async (_label, tags) => {
    const dedup = memoryDedup();
    const middleware = new AutoMemoryMiddleware({ enabled: true, minConfidence: 0.7 }, dedup);
    installAnalyzer(middleware, tags);
    const originalFetch = global.fetch;
    const fetchMock = vi.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
    const request = 'invalid-analysis-tags';
    const response = 'response';

    try {
      await expect(middleware.processInteraction(request, response, { tool: 'manual' }))
        .resolves.toMatchObject({ saved: false, reason: 'below_threshold' });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(dedup.has((await import('../src/lib/hash.js')).contentHash(request + '\\n---\\n' + response))).toBe(false);
    } finally {
      global.fetch = originalFetch;
      middleware.close();
    }
  });
});
