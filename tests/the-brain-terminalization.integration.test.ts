import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { BrainClient } from '../src/brain/client.js';

const baseUrl = process.env.BRAIN_TERMINALIZATION_URL;
const token = process.env.BRAIN_TERMINALIZATION_TOKEN;
const required = process.env.BRAIN_TERMINALIZATION_REQUIRED === 'true';

if (required && (!baseUrl || !token)) {
  throw new Error('Terminalization integration requires BRAIN_TERMINALIZATION_URL and BRAIN_TERMINALIZATION_TOKEN');
}

const enabled = Boolean(baseUrl && token);
const client = enabled
  ? new BrainClient({ baseUrl: baseUrl!, apiKey: token!, timeoutMs: 10_000 })
  : null;

function operationId(): string {
  return `auto-memory-${randomBytes(32).toString('hex')}`;
}

function entry(content: string) {
  return {
    type: 'decision' as const,
    content,
    summary: 'Cross-repository terminalization integration test',
    tags: ['integration', 'terminalization'],
    source: { tool: 'manual' as const, project: 'hub-the-brain-terminalization-ci' },
    metadata: { contentHash: createHash('sha256').update(content, 'utf8').digest('hex') },
  };
}

describe.skipIf(!enabled)('Hub BrainClient against the pinned The-Brain Backend', () => {
  it('atomically fences an absent operation, replays the same fence, and rejects a delayed create', async () => {
    const brain = client!;
    const id = operationId();
    const payload = entry(`terminalization-fence-${randomBytes(16).toString('hex')}`);

    const first = await brain.terminalizeOperation(id);
    expect(first).toMatchObject({ operationId: id, found: false, terminalized: true });
    if (first.found) throw new Error('Expected a negative terminalization fence');
    const replay = await brain.terminalizeOperation(id);
    expect(replay).toEqual(first);

    await expect(brain.save(payload, id)).rejects.toMatchObject({ code: 'BRAIN_HTTP_ERROR' });
  });

  it('returns the exact committed positive receipt and preserves idempotent replay', async () => {
    const brain = client!;
    const id = operationId();
    const payload = entry(`terminalization-positive-${randomBytes(16).toString('hex')}`);

    const saved = await brain.save(payload, id);
    const terminalized = await brain.terminalizeOperation(id);
    expect(terminalized).toMatchObject({ operationId: id, found: true, status: 201, entry: saved });
    if (!terminalized.found) throw new Error('Expected the committed positive receipt');

    const replay = await brain.save(payload, id);
    expect(replay).toEqual(saved);
  });

  it('serializes a create-versus-terminalize race into exactly one valid terminal state', async () => {
    const brain = client!;
    const id = operationId();
    const payload = entry(`terminalization-race-${randomBytes(16).toString('hex')}`);

    const [createResult, terminalizeResult] = await Promise.allSettled([
      brain.save(payload, id),
      brain.terminalizeOperation(id),
    ]);

    expect(terminalizeResult.status).toBe('fulfilled');
    if (terminalizeResult.status !== 'fulfilled') throw terminalizeResult.reason;
    const terminal = terminalizeResult.value;

    if (terminal.found) {
      expect(createResult.status).toBe('fulfilled');
      if (createResult.status !== 'fulfilled') throw createResult.reason;
      expect(createResult.value).toEqual(terminal.entry);
      expect(terminal.entry.metadata?.contentHash).toBe(payload.metadata.contentHash);
    } else {
      expect(terminal.terminalized).toBe(true);
      expect(createResult.status).toBe('rejected');
      await expect(brain.save(payload, id)).rejects.toMatchObject({ code: 'BRAIN_HTTP_ERROR' });
    }

    expect(await brain.terminalizeOperation(id)).toEqual(terminal);
  });
});
