import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BrainClient, getBrainClient, _resetBrainClientForTests } from '../src/brain/client.js';
import { AppError } from '../src/lib/errors.js';

describe('BrainClient', () => {
  it('rejects missing API credentials at construction', () => {
    expect(() => new BrainClient({ baseUrl: 'http://localhost:3001', apiKey: '' }))
      .toThrow('BRAIN_API_KEY is required');
  });
  it('fails closed when BRAIN_API_KEY is absent from process configuration', () => {
    const savedKey = process.env.BRAIN_API_KEY;
    const savedUrl = process.env.BRAIN_API_URL;
    process.env.BRAIN_API_URL = 'http://127.0.0.1:7071';
    delete process.env.BRAIN_API_KEY;
    _resetBrainClientForTests();
    try {
      expect(() => getBrainClient()).toThrow('BRAIN_API_KEY is required');
    } finally {
      if (savedKey === undefined) delete process.env.BRAIN_API_KEY;
      else process.env.BRAIN_API_KEY = savedKey;
      if (savedUrl === undefined) delete process.env.BRAIN_API_URL;
      else process.env.BRAIN_API_URL = savedUrl;
      _resetBrainClientForTests();
    }
  });

  it('fails closed when BRAIN_API_URL is absent instead of defaulting to localhost', () => {
    const savedKey = process.env.BRAIN_API_KEY;
    const savedUrl = process.env.BRAIN_API_URL;
    process.env.BRAIN_API_KEY = 'test-key';
    delete process.env.BRAIN_API_URL;
    _resetBrainClientForTests();
    try {
      expect(() => getBrainClient()).toThrow('BRAIN_API_URL is required');
    } finally {
      if (savedKey === undefined) delete process.env.BRAIN_API_KEY;
      else process.env.BRAIN_API_KEY = savedKey;
      if (savedUrl === undefined) delete process.env.BRAIN_API_URL;
      else process.env.BRAIN_API_URL = savedUrl;
      _resetBrainClientForTests();
    }
  });

  it('rejects an empty Backend URL at construction', () => {
    expect(() => new BrainClient({ baseUrl: '', apiKey: 'test-key' }))
      .toThrow('BRAIN_API_URL is required');
  });

  it('strips trailing slash from baseUrl', () => {
    const c = new BrainClient({ baseUrl: 'http://localhost:3001/', apiKey: 'test-key' });
    // @ts-expect-error private
    expect(c.baseUrl).toBe('http://localhost:3001');
  });

  it('returns ok:false when server unreachable', async () => {
    const client = new BrainClient({
      baseUrl: 'http://127.0.0.1:1',
      apiKey: 'test-key',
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
      expect.stringContaining('/api/brain/search?q=test+query&mode=keyword'),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer test-key',
        }),
      })
    );
    expect(result.query).toBe('test');
  });

  it('preserves an explicitly requested hybrid mode without silently downgrading it', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ entries: [], total: 0, query: 'test', mode: 'hybrid' }),
    });

    await client.search('test query', { mode: 'hybrid' });

    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('mode=hybrid'),
      expect.any(Object),
    );
  });

  it('sends a stable canonical idempotency key for equivalent JSON payloads', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({
        id: '123',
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

  it('uses a stable operation-scoped idempotency key when operationId is supplied', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({
        id: '123',
        type: 'decision',
        content: 'Stable payload',
        tags: ['stable'],
        timestamp: '2026-12-19T00:00:00.000Z',
        source: { tool: 'manual' },
      }),
    });
    const entry = {
      type: 'decision' as const,
      content: 'Stable payload',
      tags: ['stable'],
      source: { tool: 'manual' as const },
    };

    await client.save(entry, 'logical-operation-1');
    await client.save(entry, 'logical-operation-1');
    await client.save(entry, 'logical-operation-2');

    const keys = mockFetch.mock.calls.map((call) =>
      (call[1].headers as Record<string, string>)['Idempotency-Key'],
    );
    expect(keys[0]).toMatch(/^[a-f0-9]{64}$/);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it('rejects invalid operation IDs before dispatch', async () => {
    await expect(client.save({
      type: 'decision',
      content: 'Stable payload',
      tags: ['stable'],
      source: { tool: 'manual' },
    }, 'contains spaces')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('calls save endpoint', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 201,
      json: async () => ({
        id: '123',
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
    expect(result.id).toBe('123');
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


describe('BrainClient canonical v1.2 error contract', () => {
  let client: BrainClient;
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = vi.fn();
    global.fetch = mockFetch;
    client = new BrainClient({ baseUrl: 'http://localhost:3001', apiKey: 'test-key' });
  });

  it('preserves the Backend machine-readable code for unsupported search modes', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 501,
      json: async () => ({
        error: 'UNSUPPORTED_SEARCH_MODE',
        message: 'Only keyword search is currently supported',
        code: 'UNSUPPORTED_SEARCH_MODE',
      }),
    });

    await expect(client.search('contract probe', { mode: 'hybrid' })).rejects.toMatchObject({
      code: 'BRAIN_HTTP_ERROR',
      details: {
        status: 501,
        backendCode: 'UNSUPPORTED_SEARCH_MODE',
      },
    });
    expect(String(mockFetch.mock.calls[0][0])).toContain('mode=hybrid');
  });

  it('accepts null lastUpdated from an empty Backend store', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        totalEntries: 0,
        entriesByType: {},
        entriesBySource: {},
        lastUpdated: null,
        storageSize: '0 B',
      }),
    });

    await expect(client.stats()).resolves.toMatchObject({ lastUpdated: null });
  });
});
