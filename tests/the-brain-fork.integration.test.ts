import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { BrainClient } from '../src/brain/client.js';

const baseUrl = process.env.BRAIN_FORK_INTEGRATION_URL;
const apiKey = process.env.BRAIN_FORK_INTEGRATION_TOKEN;
const enabled = Boolean(baseUrl && apiKey);

describe.skipIf(!enabled)('Hub ↔ The-Brain fork exact-pair contract', () => {
  it('proves identity, caller-stable replay, read-only receipt resolution, keyword default, and tombstone behavior', async () => {
    const client = new BrainClient({ baseUrl: baseUrl!, apiKey: apiKey!, timeoutMs: 10_000 });
    const unauthenticated = new BrainClient({ baseUrl: baseUrl!, timeoutMs: 10_000 });
    const operationId = 'hub-fork-integration-' + randomUUID();
    let savedId: string | undefined;

    try {
      await expect(unauthenticated.identity()).rejects.toMatchObject({
        code: 'BRAIN_HTTP_ERROR',
        details: { status: 401 },
      });

      await expect(client.identity()).resolves.toMatchObject({
        identityVersion: 1,
        orgId: 'org-hub-integration',
        projectId: 'project-hub-integration',
        role: 'service',
      });

      await expect(client.resolveOperation(operationId)).resolves.toEqual({ found: false });

      const payload = {
        type: 'decision' as const,
        content: 'exact-pair-operation-reconciliation-' + randomUUID(),
        summary: 'Hub fork integration verification',
        tags: ['hub-integration', 'operation-receipt'],
        source: { tool: 'manual' as const, project: 'hub-fork-integration' },
        metadata: { verification: 'exact-backend-sha' },
      };

      const first = await client.save(payload, operationId);
      savedId = first.id;
      const replay = await client.save(payload, operationId);
      expect(replay).toEqual(first);

      await expect(client.resolveOperation(operationId)).resolves.toEqual({
        found: true,
        entry: first,
        status: 201,
      });

      const search = await client.search(payload.content);
      expect(search.mode).toBe('keyword');
      expect(search.entries.some((entry) => entry.id === first.id)).toBe(true);

      await client.delete(first.id);
      await expect(client.resolveOperation(operationId)).rejects.toMatchObject({
        code: 'BRAIN_HTTP_ERROR',
        details: {
          status: 409,
          backendCode: 'IDEMPOTENCY_RESULT_TOMBSTONED',
        },
      });
    } finally {
      if (savedId) await client.delete(savedId).catch(() => undefined);
    }
  });
});
