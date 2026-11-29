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
      json: async () => ({ entries: [], total: 0, query: 'test', mode: 'hybrid' }),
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
  });

  it.each([200, 201])('accepts documented successful save status %i', async (status) => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status,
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
    const requestOptions = mockFetch.mock.calls[0][1] as RequestInit;
    expect(requestOptions.headers).toMatchObject({ 'Idempotency-Key': expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(result.id).toBe('123e4567-e89b-42d3-a456-426614174000');
  });

  it.each([
    {
      name: 'minimum documented lengths',
      content: '',
      summary: '',
      tags: ['x'],
    },
    {
      name: 'maximum documented lengths',
      content: 'c'.repeat(10_000),
      summary: 's'.repeat(200),
      // The domain contract constrains cardinality and non-empty values, but
      // deliberately does not invent a maximum tag length for Backend entries.
      tags: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 't'.repeat(65)],
    },
  ])('accepts valid BrainEntry domain boundaries: $name', async (boundary) => {
    const entry = {
      id: '123e4567-e89b-42d3-a456-426614174000',
      type: 'conversation',
      content: boundary.content,
      summary: boundary.summary,
      tags: boundary.tags,
      timestamp: '2026-11-28T12:00:00.000+04:00',
      source: {
        tool: 'manual',
        session_id: '',
        project: 'project',
        file: 'context.md',
        user_id: 'operator-1',
      },
      metadata: { confidence: 1 },
    };
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 201,
      json: async () => entry,
    });

    await expect(client.save({
      type: 'conversation',
      content: boundary.content,
      summary: boundary.summary,
      tags: boundary.tags,
      source: entry.source,
      metadata: entry.metadata,
    })).resolves.toMatchObject({
      id: entry.id,
      content: boundary.content,
      summary: boundary.summary,
      tags: boundary.tags,
    });
  });

  it('sends a deterministic full-request Idempotency-Key on saves', async () => {
    const responseEntry = {
      id: '123e4567-e89b-42d3-a456-426614174000',
      type: 'decision',
      content: 'Test content',
      tags: ['test'],
      timestamp: new Date().toISOString(),
      source: { tool: 'manual' },
    };
    mockFetch.mockResolvedValue({ ok: true, status: 201, json: async () => responseEntry });
    const firstRequest = {
      type: 'decision' as const,
      content: 'Test content',
      tags: ['test'],
      source: { tool: 'manual' },
      metadata: { z: 2, a: 1 },
    };
    const secondRequest = {
      metadata: { a: 1, z: 2 },
      source: { tool: 'manual' },
      tags: ['test'],
      content: 'Test content',
      type: 'decision' as const,
    };
    await client.save(firstRequest);
    await client.save(secondRequest);
    const firstHeaders = mockFetch.mock.calls[0][1].headers as Record<string, string>;
    const secondHeaders = mockFetch.mock.calls[1][1].headers as Record<string, string>;
    expect(firstHeaders['Idempotency-Key']).toMatch(/^[a-f0-9]{64}$/);
    expect(secondHeaders['Idempotency-Key']).toBe(firstHeaders['Idempotency-Key']);
  });

  it('derives the key from JSON wire semantics for Date metadata', async () => {
    const responseEntry = {
      id: '123e4567-e89b-42d3-a456-426614174000',
      type: 'decision',
      content: 'Test content',
      tags: ['test'],
      timestamp: new Date().toISOString(),
      source: { tool: 'manual' },
    };
    mockFetch.mockResolvedValue({ ok: true, status: 201, json: async () => responseEntry });
    const base = { type: 'decision' as const, content: 'Test content', tags: ['test'], source: { tool: 'manual' } };
    await client.save({ ...base, metadata: { occurredAt: new Date('2026-11-29T00:00:00.000Z') } });
    await client.save({ ...base, metadata: { occurredAt: '2026-11-29T00:00:00.000Z' } });
    const firstCall = mockFetch.mock.calls[0][1];
    const secondCall = mockFetch.mock.calls[1][1];
    expect(firstCall.body).toBe(secondCall.body);
    expect((firstCall.headers as Record<string, string>)['Idempotency-Key'])
      .toBe((secondCall.headers as Record<string, string>)['Idempotency-Key']);
  });

  it('uses different idempotency keys when the full save request changes', async () => {
    const responseEntry = {
      id: '123e4567-e89b-42d3-a456-426614174000',
      type: 'decision',
      content: 'Test content',
      tags: ['test'],
      timestamp: new Date().toISOString(),
      source: { tool: 'manual' },
    };
    mockFetch.mockResolvedValue({ ok: true, status: 201, json: async () => responseEntry });
    const base = { type: 'decision' as const, content: 'Test content', tags: ['test'], source: { tool: 'manual' } };
    await client.save(base);
    await client.save({ ...base, content: 'Changed content' });
    const first = (mockFetch.mock.calls[0][1].headers as Record<string, string>)['Idempotency-Key'];
    const second = (mockFetch.mock.calls[1][1].headers as Record<string, string>)['Idempotency-Key'];
    expect(first).not.toBe(second);
  });


  it('matches the versioned full-request canonicalization conformance vector', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 201,
      json: async () => ({
        id: '123e4567-e89b-42d3-a456-426614174000',
        type: 'decision',
        content: 'A',
        tags: ['x', 'y'],
        timestamp: '2026-11-29T00:00:00.000Z',
        source: { tool: 'manual' },
      }),
    });

    const request = {
      type: 'decision' as const,
      content: 'A',
      tags: ['x', 'y'],
      source: { tool: 'manual' },
    };
    await client.save(request);

    const init = mockFetch.mock.calls[0][1] as RequestInit;
    expect(init.body).toBe(JSON.stringify(request));
    expect((init.headers as Record<string, string>)['Idempotency-Key'])
      .toBe('15209cbab1cbf5e29197f79d9d6ac073af3873fdbdde5d369e7c3828d1997728');
  });

  it('preserves array order in full-request idempotency identity', async () => {
    const responseEntry = {
      id: '123e4567-e89b-42d3-a456-426614174000',
      type: 'decision',
      content: 'A',
      tags: ['x', 'y'],
      timestamp: '2026-11-29T00:00:00.000Z',
      source: { tool: 'manual' },
    };
    mockFetch.mockResolvedValue({ ok: true, status: 201, json: async () => responseEntry });
    const base = { type: 'decision' as const, content: 'A', source: { tool: 'manual' } };
    await client.save({ ...base, tags: ['x', 'y'] });
    await client.save({ ...base, tags: ['y', 'x'] });
    const first = (mockFetch.mock.calls[0][1].headers as Record<string, string>)['Idempotency-Key'];
    const second = (mockFetch.mock.calls[1][1].headers as Record<string, string>)['Idempotency-Key'];
    expect(first).not.toBe(second);
  });

  it.each([202, 204])('does not treat HTTP %i as a confirmed Brain save', async (status) => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status,
      json: status === 204
        ? async () => { throw new SyntaxError('Unexpected end of JSON input'); }
        : async () => ({
            id: '123e4567-e89b-42d3-a456-426614174000',
            type: 'decision',
            content: 'Test content',
            tags: ['test'],
            timestamp: new Date().toISOString(),
            source: { tool: 'claude-code' },
          }),
    });

    await expect(client.save({
      type: 'decision',
      content: 'Test content',
      tags: ['test'],
      source: { tool: 'claude-code' },
    })).rejects.toMatchObject({ code: 'BRAIN_HTTP_ERROR' });
  });

  it.each([
    { ok: true },
    { id: 'missing-required-fields' },
    {
      id: '123',
      type: 'not-a-memory-type',
      content: 'Test content',
      tags: [],
      timestamp: new Date().toISOString(),
      source: { tool: 'claude-code' },
    },
    {
      id: '123',
      type: 'decision',
      content: 'Test content',
      tags: [],
      timestamp: 'not-a-date',
      source: { tool: 'claude-code' },
    },
    {
      id: 'not-a-uuid',
      type: 'decision',
      content: 'Test content',
      tags: ['test'],
      timestamp: new Date().toISOString(),
      source: { tool: 'claude-code' },
    },
    {
      id: '123e4567-e89b-42d3-a456-426614174000',
      type: 'decision',
      content: 'x'.repeat(10_001),
      tags: ['test'],
      timestamp: new Date().toISOString(),
      source: { tool: 'claude-code' },
    },
    {
      id: '123e4567-e89b-42d3-a456-426614174000',
      type: 'decision',
      content: 'Test content',
      tags: [],
      timestamp: new Date().toISOString(),
      source: { tool: 'claude-code' },
    },
    {
      id: '123e4567-e89b-42d3-a456-426614174000',
      type: 'decision',
      content: 'Test content',
      tags: [' '],
      timestamp: new Date().toISOString(),
      source: { tool: 'claude-code' },
    },
    {
      id: '123e4567-e89b-42d3-a456-426614174000',
      type: 'decision',
      content: 'Test content',
      tags: Array.from({ length: 11 }, (_, i) => `tag-${i}`),
      timestamp: new Date().toISOString(),
      source: { tool: 'claude-code' },
    },
    {
      id: '123e4567-e89b-42d3-a456-426614174000',
      type: 'decision',
      content: 'Test content',
      summary: 's'.repeat(201),
      tags: ['test'],
      timestamp: new Date().toISOString(),
      source: { tool: 'claude-code' },
    },
  ])('rejects malformed 2xx BrainEntry response %#', async (body) => {
    mockFetch.mockResolvedValueOnce({ ok: true, status: 201, json: async () => body });
    await expect(client.save({
      type: 'decision',
      content: 'Test content',
      tags: ['test'],
      source: { tool: 'claude-code' },
    })).rejects.toMatchObject({ code: 'BRAIN_HTTP_ERROR' });
  });

  it('throws AppError BRAIN_HTTP_ERROR on 500', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => ({ error: 'boom' }),
    });

    await expect(client.stats()).rejects.toMatchObject({ code: 'BRAIN_HTTP_ERROR' });
  });
});


describe('BrainClient timeout validation', () => {
  it('uses the documented 30-second default only when timeout is omitted', async () => {
    let scheduledDelay: number | undefined;
    const timerSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      _handler: TimerHandler,
      timeout?: number
    ) => {
      scheduledDelay = Number(timeout);
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout);
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ totalEntries: 0 }),
    }) as unknown as typeof fetch;

    try {
      const client = new BrainClient({ baseUrl: 'http://localhost:3001' });
      await client.stats();
      expect(scheduledDelay).toBe(30_000);
    } finally {
      timerSpy.mockRestore();
    }
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid supplied timeout %s instead of silently normalizing it',
    (timeoutMs) => {
      expect(() => new BrainClient({ baseUrl: 'http://localhost:3001', timeoutMs })).toThrow(RangeError);
    }
  );
});

describe('BRAIN_TIMEOUT_MS environment validation', () => {
  it.each(['', 'abc', '0', '-1', '1.5', '2147483648', '9007199254740992'])(
    'fails closed for supplied invalid BRAIN_TIMEOUT_MS=%j',
    (raw) => {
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
