import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BrainClient, _resetBrainClientForTests, getBrainClient } from '../src/brain/client.js';
import { AppError } from '../src/lib/errors.js';

describe('BrainClient', () => {
  it('strips trailing slash from baseUrl', () => {
    const c = new BrainClient({ baseUrl: 'http://localhost:3001/' });
    // @ts-expect-error private
    expect(c.baseUrl).toBe('http://localhost:3001');
  });

  it('returns ok:false when server unreachable', async () => {
    const client = new BrainClient({
      baseUrl: 'http://127.0.0.1:1',
      timeoutMs: 200,
    });
    const result = await client.health();
    expect(result.ok).toBe(false);
  });
});

describe('BrainClient — API calls', () => {
  let client: BrainClient;
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = vi.fn();
    global.fetch = mockFetch;
    client = new BrainClient({
      baseUrl: 'http://localhost:3001',
      apiKey: 'test-key',
    });
  });

  it('calls search with auth header', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ entries: [], total: 0, query: 'test', mode: 'keyword' }),
    });

    const result = await client.search('test query');

    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/brain/search'),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer test-key',
        }),
      })
    );
    expect(result.query).toBe('test');
    expect(String(mockFetch.mock.calls[0][0])).toContain('mode=keyword');
  });

  it('sends a stable canonical idempotency key for equivalent JSON payloads', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({
        id: '123e4567-e89b-42d3-a456-426614174000',
        type: 'decision',
        content: 'Stable payload',
        tags: ['stable'],
        timestamp: '2026-12-02T00:00:00.000Z',
        source: { tool: 'manual' },
      }),
    });

    const first = {
      type: 'decision' as const,
      content: 'Stable payload',
      tags: ['stable'],
      source: { tool: 'manual' as const },
      metadata: { z: 1, a: 2 },
    };
    const second = {
      ...first,
      metadata: { a: 2, z: 1 },
    };

    await client.save(first);
    await client.save(second);

    const firstHeaders = mockFetch.mock.calls[0][1].headers as Record<string, string>;
    const secondHeaders = mockFetch.mock.calls[1][1].headers as Record<string, string>;
    expect(firstHeaders['Idempotency-Key']).toMatch(/^[a-f0-9]{64}$/);
    expect(secondHeaders['Idempotency-Key']).toBe(firstHeaders['Idempotency-Key']);
  });

  it('matches the v1 legacy fallback SHA-256 golden vector', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 201,
      json: async () => ({
        id: '123e4567-e89b-42d3-a456-426614174000',
        type: 'decision',
        content: 'café',
        tags: ['z', 'a'],
        timestamp: '2026-12-21T00:00:00.000Z',
        source: { tool: 'manual', project: 'alpha' },
        metadata: { b: 2, a: 1 },
      }),
    });

    await client.save({
      type: 'decision',
      content: 'café',
      tags: ['z', 'a'],
      source: { tool: 'manual', project: 'alpha' },
      metadata: { b: 2, a: 1 },
    });

    expect((mockFetch.mock.calls[0][1].headers as Record<string, string>)['Idempotency-Key'])
      .toBe('8d1233ffdbb480b7b8e719921a6b3349546dfe0c174b756349c5266ca3233462');
  });

  it('forwards a caller-stable operationId unchanged and keeps legacy fallback when omitted', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({
        id: '123e4567-e89b-42d3-a456-426614174000',
        type: 'decision',
        content: 'Test content',
        tags: ['test'],
        timestamp: new Date().toISOString(),
        source: { tool: 'manual' },
      }),
    });
    const entry = {
      type: 'decision' as const,
      content: 'Test content',
      tags: ['test'],
      source: { tool: 'manual' as const },
    };
    await client.save(entry, 'caller-operation-001');
    await client.save(entry);
    expect((mockFetch.mock.calls[0][1].headers as Record<string, string>)['Idempotency-Key'])
      .toBe('caller-operation-001');
    expect((mockFetch.mock.calls[1][1].headers as Record<string, string>)['Idempotency-Key'])
      .toMatch(/^[a-f0-9]{64}$/);
  });

  it.each(['', 'contains space', 'x'.repeat(256), 'ümlaut'])(
    'rejects invalid caller operationId %j before dispatch',
    async (operationId) => {
      await expect(client.save({
        type: 'decision',
        content: 'Test content',
        tags: ['test'],
        source: { tool: 'manual' },
      }, operationId)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      expect(mockFetch).not.toHaveBeenCalled();
    },
  );

  it('reads fixed authenticated service identity', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true, status: 200,
      json: async () => ({ identityVersion: 1, orgId: 'org-a', projectId: 'project-a', role: 'service' }),
    });
    await expect(client.identity()).resolves.toEqual({
      identityVersion: 1, orgId: 'org-a', projectId: 'project-a', role: 'service',
    });
    expect(mockFetch.mock.calls[0][0]).toBe('http://localhost:3001/api/brain/identity');
    expect(mockFetch.mock.calls[0][1].headers.Authorization).toBe('Bearer test-key');
  });

  it('resolves an operation receipt read-only using the caller operationId', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true, status: 200,
      json: async () => ({ found: false }),
    });
    await expect(client.resolveOperation('caller-operation-001')).resolves.toEqual({ found: false });
    expect(mockFetch.mock.calls[0][0]).toBe('http://localhost:3001/api/brain/operations/resolve');
    expect(mockFetch.mock.calls[0][1]).toMatchObject({
      method: 'POST',
      body: JSON.stringify({ operationId: 'caller-operation-001' }),
      headers: { Authorization: 'Bearer test-key' },
    });
  });

  it('rejects invalid operation resolution response bodies', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ found: true, entry: {} }) });
    await expect(client.resolveOperation('caller-operation-001'))
      .rejects.toMatchObject({ code: 'BRAIN_HTTP_ERROR' });
  });

  it('accepts a Backend terminalization fence only with a UUID and valid timestamp', async () => {
    const fence = {
      operationId: 'auto-memory-' + 'a'.repeat(64),
      found: false,
      terminalized: true,
      fenceId: '123e4567-e89b-42d3-a456-426614174000',
      terminalizedAt: '2026-12-23T12:00:00.000Z',
    };
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => fence });
    await expect(client.terminalizeOperation('auto-memory-' + 'a'.repeat(64))).resolves.toEqual(fence);
    expect(mockFetch.mock.calls[0][0]).toBe('http://localhost:3001/api/brain/operations/terminalize');
    expect(mockFetch.mock.calls[0][1]).toMatchObject({
      method: 'POST',
      body: JSON.stringify({ operationId: 'auto-memory-' + 'a'.repeat(64) }),
      headers: { Authorization: 'Bearer test-key' },
    });
  });

  it('accepts a verified positive receipt from terminalization without a fence', async () => {
    const entry = {
      id: '123e4567-e89b-42d3-a456-426614174000',
      type: 'decision',
      content: 'verified',
      tags: ['verified'],
      timestamp: '2026-12-23T12:00:00.000Z',
      source: { tool: 'auto-memory' },
      metadata: { contentHash: 'a'.repeat(64) },
    };
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ operationId: 'auto-memory-' + 'a'.repeat(64), found: true, entry, status: 201 }) });
    await expect(client.terminalizeOperation('auto-memory-' + 'a'.repeat(64)))
      .resolves.toMatchObject({ found: true, entry, status: 201 });
  });

  it.each([
    { operationId: 'auto-memory-' + 'a'.repeat(64), found: false },
    { found: false, terminalized: true, fenceId: 'not-a-uuid', terminalizedAt: '2026-12-23T12:00:00.000Z' },
    { found: false, terminalized: true, fenceId: '123e4567-e89b-42d3-a456-426614174000', terminalizedAt: 'not-a-date' },
  ])('rejects incomplete or malformed terminalization evidence %#', async (body) => {
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => body });
    await expect(client.terminalizeOperation('auto-memory-' + 'a'.repeat(64)))
      .rejects.toMatchObject({ code: 'BRAIN_HTTP_ERROR' });
  });


  it('rejects terminalization evidence echoed for a different operation ID', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        operationId: 'auto-memory-' + 'b'.repeat(64),
        found: false,
        terminalized: true,
        fenceId: '123e4567-e89b-42d3-a456-426614174000',
        terminalizedAt: '2026-12-23T12:00:00.000Z',
      }),
    });
    await expect(client.terminalizeOperation('auto-memory-' + 'a'.repeat(64)))
      .rejects.toMatchObject({ code: 'BRAIN_HTTP_ERROR' });
  });

  it('rejects an invalid operation ID before terminalization dispatch', async () => {
    await expect(client.terminalizeOperation('contains space'))
      .rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('calls save endpoint', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 201,
      json: async () => ({
        id: '123e4567-e89b-42d3-a456-426614174000',
        type: 'decision',
        content: 'Test content',
        tags: ['test'],
        timestamp: new Date().toISOString(),
        source: { tool: 'claude-code' },
      }),
    });

    const result = await client.save({
      type: 'decision',
      content: 'Test content',
      tags: ['test'],
      source: { tool: 'claude-code' },
    });

    expect(mockFetch).toHaveBeenCalledWith(
      'http://localhost:3001/api/brain/entries',
      expect.objectContaining({ method: 'POST' })
    );
    expect(result.id).toBe('123e4567-e89b-42d3-a456-426614174000');
  });

  it('rejects a non-UUID BrainEntry id before confirming a save', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 201,
      json: async () => ({
        id: 'not-a-uuid',
        type: 'decision',
        content: 'Test content',
        tags: ['test'],
        timestamp: new Date().toISOString(),
        source: { tool: 'manual' },
      }),
    });

    await expect(client.save({
      type: 'decision',
      content: 'Test content',
      tags: ['test'],
      source: { tool: 'manual' },
    })).rejects.toMatchObject({ code: 'BRAIN_HTTP_ERROR' });
  });

  it.each([201, 202, 204, 206])(
    'rejects undocumented successful GET status %i',
    async (status) => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status,
        json: async () => ({ totalEntries: 0 }),
      });
      await expect(client.stats()).rejects.toMatchObject({
        code: 'BRAIN_HTTP_ERROR',
        details: { status },
      });
    }
  );

  it('accepts a documented DELETE JSON acknowledgement', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true }),
    });
    await expect(client.delete('entry-id')).resolves.toBeUndefined();
  });

  it('accepts a documented empty HTTP 200 DELETE response', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => '',
    });
    await expect(client.delete('entry-id')).resolves.toBeUndefined();
  });

  it.each([201, 202, 204])(
    'rejects undocumented DELETE success status %i',
    async (status) => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status,
        text: async () => '',
      });
      await expect(client.delete('entry-id')).rejects.toMatchObject({
        code: 'BRAIN_HTTP_ERROR',
        details: { status },
      });
    }
  );

  it.each(['{malformed', JSON.stringify({ ok: false })])(
    'rejects invalid DELETE acknowledgement %s',
    async (body) => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => body,
      });
      await expect(client.delete('entry-id')).rejects.toMatchObject({
        code: 'BRAIN_HTTP_ERROR',
      });
    }
  );

  it('throws AppError BRAIN_HTTP_ERROR on 500', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => ({ error: 'boom' }),
    });

    await expect(client.stats()).rejects.toMatchObject({ code: 'BRAIN_HTTP_ERROR' });
  });
});

describe('BrainClient domain response boundaries', () => {
  const validEntry = {
    id: '123e4567-e89b-42d3-a456-426614174000',
    type: 'conversation',
    content: 'c'.repeat(10_000),
    summary: 's'.repeat(200),
    tags: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 't'.repeat(65)],
    timestamp: '2026-11-28T12:00:00.000+04:00',
    source: { tool: 'manual', session_id: '', project: 'project', file: 'context.md', user_id: 'operator-1' },
    metadata: { confidence: 1 },
  };

  it('accepts documented maximum content, summary, and tag cardinality boundaries', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 201, json: async () => validEntry });
    global.fetch = fetchMock as unknown as typeof fetch;
    const client = new BrainClient({ baseUrl: 'http://localhost:3001' });
    await expect(client.save({
      type: 'conversation', content: validEntry.content, summary: validEntry.summary,
      tags: validEntry.tags, source: validEntry.source, metadata: validEntry.metadata,
    })).resolves.toMatchObject({ id: validEntry.id, content: validEntry.content });
  });

  it.each([
    { ...validEntry, id: '123' },
    { ...validEntry, type: 'not-a-memory-type' },
    { ...validEntry, timestamp: 'not-a-date' },
    { ...validEntry, content: 'x'.repeat(10_001) },
    { ...validEntry, tags: [] },
    { ...validEntry, tags: [' '] },
    { ...validEntry, tags: Array.from({ length: 11 }, (_, i) => `tag-${i}`) },
    { ...validEntry, summary: 's'.repeat(201) },
    { ...validEntry, source: { tool: 'unknown-tool' } },
  ])('rejects malformed BrainEntry response %#', async (body) => {
    global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 201, json: async () => body }) as unknown as typeof fetch;
    const client = new BrainClient({ baseUrl: 'http://localhost:3001' });
    await expect(client.save({ type: 'decision', content: 'test', tags: ['test'], source: { tool: 'manual' } }))
      .rejects.toMatchObject({ code: 'BRAIN_HTTP_ERROR' });
  });
});

describe('BrainClient timeout validation', () => {
  it('uses the documented 30-second default only when timeout is omitted', async () => {
    let scheduledDelay: number | undefined;
    const timerSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      _handler: TimerHandler, timeout?: number
    ) => {
      scheduledDelay = Number(timeout);
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout);
    global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ totalEntries: 0 }) }) as unknown as typeof fetch;
    try {
      const client = new BrainClient({ baseUrl: 'http://localhost:3001' });
      await client.stats();
      expect(scheduledDelay).toBe(30_000);
    } finally { timerSpy.mockRestore(); }
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, 2_147_483_648])(
    'rejects invalid supplied timeout %s instead of silently normalizing it',
    (timeoutMs) => {
      expect(() => new BrainClient({ baseUrl: 'http://localhost:3001', timeoutMs })).toThrow(RangeError);
    }
  );
});

describe('BRAIN_TIMEOUT_MS environment validation', () => {
  it.each(['', 'abc', '0', '-1', '1.5', '2147483648', '9007199254740992'])(
    'fails closed for supplied invalid BRAIN_TIMEOUT_MS=%j', (raw) => {
      const previous = process.env.BRAIN_TIMEOUT_MS;
      try {
        process.env.BRAIN_TIMEOUT_MS = raw;
        _resetBrainClientForTests();
        expect(() => getBrainClient()).toThrow(RangeError);
      } finally {
        _resetBrainClientForTests();
        if (previous === undefined) delete process.env.BRAIN_TIMEOUT_MS;
        else process.env.BRAIN_TIMEOUT_MS = previous;
      }
    }
  );
});
describe('BrainClient search capability errors', () => {
  it('surfaces semantic unavailability without retrying or falling back', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 501,
      json: async () => ({ error: 'SEMANTIC_SEARCH_UNAVAILABLE' }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    const client = new BrainClient({ baseUrl: 'http://localhost:3001', apiKey: 'test-key' });

    await expect(client.search('semantic-contract-probe', { mode: 'semantic' }))
      .rejects.toMatchObject({
        code: 'SEMANTIC_SEARCH_UNAVAILABLE',
        details: {
          status: 501,
          endpoint: expect.stringContaining('/api/brain/search?'),
          backendCode: 'SEMANTIC_SEARCH_UNAVAILABLE',
        },
      });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain('mode=semantic');
  });
});

describe('BrainClient — operation resolver HTTP status contract', () => {
  let client: BrainClient;
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = vi.fn();
    global.fetch = mockFetch;
    client = new BrainClient({ baseUrl: 'http://localhost:3001', apiKey: 'test-key' });
  });

  it('rejects HTTP 201 with found:false because only HTTP 200 proves no receipt', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 201,
      json: async () => ({ found: false }),
    });

    await expect(client.resolveOperation('caller-operation-001')).rejects.toMatchObject({
      code: 'BRAIN_HTTP_ERROR',
    });
  });
});


describe('BrainClient — verified resolver receipt status', () => {
  it('accepts HTTP 200 resolver response when the original create status was 201', async () => {
    const mockFetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        found: true,
        status: 201,
        entry: {
          id: '123e4567-e89b-42d3-a456-426614174000',
          type: 'decision',
          content: 'verified receipt',
          tags: ['verified'],
          timestamp: '2026-12-21T12:00:00.000Z',
          source: { tool: 'auto-memory' },
          metadata: { contentHash: 'a'.repeat(64) },
        },
      }),
    });
    global.fetch = mockFetch;
    const client = new BrainClient({ baseUrl: 'http://localhost:3001', apiKey: 'test-key' });

    await expect(client.resolveOperation('caller-operation-001')).resolves.toMatchObject({
      found: true,
      status: 201,
      entry: { content: 'verified receipt' },
    });
  });
});
