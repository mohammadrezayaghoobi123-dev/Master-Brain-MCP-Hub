import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrainClient } from '../src/brain/client.js';
import type { BrainEntry } from '../src/types/index.js';

const originalFetch = global.fetch;
const operationId = `auto-memory-${'a'.repeat(64)}`;
const entry: Omit<BrainEntry, 'id' | 'timestamp'> = {
  type: 'decision',
  content: 'stable operation identity',
  tags: ['idempotency'],
  source: { tool: 'manual' },
};

afterEach(() => {
  global.fetch = originalFetch;
  vi.restoreAllMocks();
});

function successfulResponse(): Response {
  return {
    ok: true,
    status: 201,
    json: async () => ({
      id: '123e4567-e89b-42d3-a456-426614174000',
      type: 'decision',
      content: entry.content,
      tags: entry.tags,
      timestamp: '2026-12-29T00:00:00.000Z',
      source: entry.source,
    }),
  } as Response;
}

describe('BrainClient caller-stable operation identity', () => {
  it('forwards a supplied operation ID unchanged as the Backend Idempotency-Key', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => successfulResponse());
    global.fetch = fetchMock as unknown as typeof fetch;
    const client = new BrainClient({ baseUrl: 'http://localhost:3001' });
    const saveWithOperationId = client.save.bind(client) as unknown as (
      value: Omit<BrainEntry, 'id' | 'timestamp'>,
      callerOperationId: string,
    ) => Promise<BrainEntry>;

    await saveWithOperationId(entry, operationId);

    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>)['Idempotency-Key']).toBe(operationId);
  });

  it.each(['contains space', 'x'.repeat(256), 'ümlaut'])(
    'rejects invalid caller operation IDs before dispatch: %j',
    async (invalidOperationId) => {
      const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => successfulResponse());
      global.fetch = fetchMock as unknown as typeof fetch;
      const client = new BrainClient({ baseUrl: 'http://localhost:3001' });
      const saveWithOperationId = client.save.bind(client) as unknown as (
        value: Omit<BrainEntry, 'id' | 'timestamp'>,
        callerOperationId: string,
      ) => Promise<BrainEntry>;

      await expect(saveWithOperationId(entry, invalidOperationId)).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
      });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );
});
