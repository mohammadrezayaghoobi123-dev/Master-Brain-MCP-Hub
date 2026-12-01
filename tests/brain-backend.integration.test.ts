import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { BrainClient } from '../src/brain/client.js';

const integrationUrl = process.env.BRAIN_INTEGRATION_URL;
const integrationToken = process.env.BRAIN_INTEGRATION_TOKEN;
const integrationEnabled = Boolean(integrationUrl && integrationToken);

describe.skipIf(!integrationEnabled)('BrainClient against the pinned Master_Brain Backend', () => {
  it('covers health, authenticated writes, deterministic replay, reads, auth rejection, and delete', async () => {
    const baseUrl = integrationUrl!;
    const token = integrationToken!;
    const client = new BrainClient({ baseUrl, apiKey: token, timeoutMs: 10_000 });
    const unauthenticatedClient = new BrainClient({ baseUrl, timeoutMs: 10_000 });
    const invalidCredentialClient = new BrainClient({
      baseUrl,
      apiKey: 'integration-test-invalid-credential',
      timeoutMs: 10_000,
    });

    expect(await unauthenticatedClient.health()).toMatchObject({ ok: true });

    await expect(invalidCredentialClient.recent()).rejects.toMatchObject({
      code: 'BRAIN_HTTP_ERROR',
    });

    const uniqueMarker = `hub-backend-integration-${randomUUID()}`;
    const request = {
      type: 'decision' as const,
      content: uniqueMarker,
      summary: 'Cross-repository contract verification',
      tags: ['integration', 'contract'],
      source: { tool: 'manual' as const, project: 'hub-backend-ci' },
      metadata: { testPurpose: 'real-http-postgresql-contract' },
    };

    let persistedId: string | undefined;
    try {
      const first = await client.save(request);
      persistedId = first.id;

      const replay = await client.save(request);
      expect(replay).toEqual(first);

      const recent = await client.recent(50);
      expect(recent.some((entry) => entry.id === first.id)).toBe(true);

      const search = await client.search(uniqueMarker, { mode: 'hybrid', limit: 50 });
      expect(search.entries.some((entry) => entry.id === first.id)).toBe(true);

      const stats = await client.stats();
      expect(stats.totalEntries).toBeGreaterThanOrEqual(1);
      expect(stats.entriesBySource.manual).toBeGreaterThanOrEqual(1);
    } finally {
      if (persistedId) {
        await client.delete(persistedId);
      }
    }

    const afterDelete = await client.recent(50);
    expect(afterDelete.some((entry) => entry.id === persistedId)).toBe(false);
  });
});
