import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { BrainClient } from '../dist/brain/client.js';

const baseUrl = process.env.THE_BRAIN_URL;
const apiKey = process.env.API_TOKEN ?? process.env.THE_BRAIN_TOKEN;
if (!baseUrl || !apiKey) {
  throw new Error('THE_BRAIN_URL and THE_BRAIN_TOKEN are required');
}

const client = new BrainClient({ baseUrl, apiKey, timeoutMs: 10_000 });
const marker = `canonical-the-brain-contract-${randomUUID()}`;
const payload = {
  type: 'decision',
  content: marker,
  summary: 'Canonical Backend contract verification',
  tags: ['integration', 'contract'],
  source: { tool: 'manual', project: 'hub-canonical-smoke' },
  metadata: { nested: { b: 2, a: 1 }, purpose: 'cross-repository-verification' },
};

let savedId;
try {
  const health = await client.health();
  assert.equal(health.ok, true, 'public Brain health endpoint must be ready');

  const [first, concurrentReplay] = await Promise.all([
    client.save(payload),
    client.save(payload),
  ]);
  savedId = first.id;
  assert.deepEqual(concurrentReplay, first, 'concurrent retry must replay the original BrainEntry');

  const search = await client.search(marker);
  assert.equal(search.mode, 'keyword', 'default search must use the supported keyword mode');
  assert.ok(search.entries.some((entry) => entry.id === savedId));

  const recent = await client.recent(50);
  assert.ok(recent.some((entry) => entry.id === savedId));

  const stats = await client.stats();
  assert.ok(stats.totalEntries >= 1);
  assert.equal(typeof stats.storageSize, 'string');
  assert.ok(stats.entriesBySource.manual >= 1);

  await assert.rejects(
    client.search(marker, { mode: 'hybrid' }),
    (error) => error?.details?.status === 501,
    'unsupported hybrid mode must be rejected explicitly',
  );

  await client.delete(savedId);
  const afterDelete = await client.recent(50);
  assert.ok(!afterDelete.some((entry) => entry.id === savedId));

  process.stdout.write(JSON.stringify({
    ok: true,
    savedId,
    defaultSearchMode: search.mode,
    statsEntries: stats.totalEntries,
    softDeleteHidden: true,
    unsupportedHybridRejected: true,
  }) + '\n');
} finally {
  if (savedId) await client.delete(savedId).catch(() => undefined);
}
