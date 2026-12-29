import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrainClient } from '../src/brain/client.js';

const originalFetch = global.fetch;

afterEach(() => {
  global.fetch = originalFetch;
  vi.restoreAllMocks();
});

const validEntry = {
  id: '123e4567-e89b-42d3-a456-426614174000',
  type: 'decision' as const,
  content: 'receipt-backed memory',
  tags: ['receipt'],
  timestamp: '2026-12-29T00:00:00.000Z',
  source: { tool: 'auto-memory' as const },
  metadata: { contentHash: 'a'.repeat(64) },
};

describe('BrainClient authoritative operation receipt boundary', () => {
  it('reads the authenticated fixed service identity without caller-supplied scope', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        identityVersion: 1,
        orgId: 'org-a',
        projectId: 'project-a',
        role: 'service',
      }),
    }));
    global.fetch = fetchMock as unknown as typeof fetch;
    const client = new BrainClient({ baseUrl: 'http://localhost:3001', apiKey: 'service-key' });

    await expect(client.identity()).resolves.toEqual({
      identityVersion: 1,
      orgId: 'org-a',
      projectId: 'project-a',
      role: 'service',
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:3001/api/brain/identity',
      expect.objectContaining({
        method: undefined,
        headers: expect.objectContaining({ Authorization: 'Bearer service-key' }),
      }),
    );
  });

  it('rejects malformed service identity instead of binding a local store', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ identityVersion: 1, orgId: 'org-a', projectId: '', role: 'admin' }),
    }));
    global.fetch = fetchMock as unknown as typeof fetch;
    const client = new BrainClient({ baseUrl: 'http://localhost:3001', apiKey: 'service-key' });

    await expect(client.identity()).rejects.toMatchObject({ code: 'BRAIN_HTTP_ERROR' });
  });

  it('returns an explicit negative receipt without treating it as proof of non-commit', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ found: false }),
    }));
    global.fetch = fetchMock as unknown as typeof fetch;
    const client = new BrainClient({ baseUrl: 'http://localhost:3001', apiKey: 'service-key' });

    await expect(client.resolveOperation('auto-memory-' + 'a'.repeat(64))).resolves.toEqual({ found: false });
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:3001/api/brain/operations/resolve',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ operationId: 'auto-memory-' + 'a'.repeat(64) }),
        headers: expect.objectContaining({ Authorization: 'Bearer service-key' }),
        redirect: 'error',
      }),
    );
  });

  it('returns only a structurally valid positive receipt', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ found: true, entry: validEntry, status: 201 }),
    }));
    global.fetch = fetchMock as unknown as typeof fetch;
    const client = new BrainClient({ baseUrl: 'http://localhost:3001', apiKey: 'service-key' });

    await expect(client.resolveOperation('auto-memory-' + 'a'.repeat(64))).resolves.toEqual({
      found: true,
      entry: validEntry,
      status: 201,
    });
  });

  it('preserves typed tombstone conflicts so recovery cannot mistake them for absence', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 409,
      json: async () => ({ error: 'IDEMPOTENCY_RESULT_TOMBSTONED', code: 'IDEMPOTENCY_RESULT_TOMBSTONED' }),
    }));
    global.fetch = fetchMock as unknown as typeof fetch;
    const client = new BrainClient({ baseUrl: 'http://localhost:3001', apiKey: 'service-key' });

    await expect(client.resolveOperation('auto-memory-' + 'a'.repeat(64))).rejects.toMatchObject({
      code: 'BRAIN_HTTP_ERROR',
      details: {
        status: 409,
        backendCode: 'IDEMPOTENCY_RESULT_TOMBSTONED',
        endpoint: '/api/brain/operations/resolve',
      },
    });
  });

  it.each(['', 'contains space', 'x'.repeat(256), 'ümlaut'])(
    'rejects malformed operation IDs before dispatch: %j',
    async (operationId) => {
      const fetchMock = vi.fn();
      global.fetch = fetchMock as unknown as typeof fetch;
      const client = new BrainClient({ baseUrl: 'http://localhost:3001', apiKey: 'service-key' });

      await expect(client.resolveOperation(operationId)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it('rejects malformed positive receipt bodies', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ found: true, entry: {}, status: 201 }),
    }));
    global.fetch = fetchMock as unknown as typeof fetch;
    const client = new BrainClient({ baseUrl: 'http://localhost:3001', apiKey: 'service-key' });

    await expect(client.resolveOperation('auto-memory-' + 'a'.repeat(64))).rejects.toMatchObject({
      code: 'BRAIN_HTTP_ERROR',
    });
  });
});
