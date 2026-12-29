import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { BrainClient } from '../src/brain/client.js';

const baseUrl = process.env.BRAIN_TERMINALIZATION_URL;
const token = process.env.BRAIN_TERMINALIZATION_TOKEN;
const required = process.env.BRAIN_TERMINALIZATION_REQUIRED === 'true';
const orgId = process.env.BRAIN_TERMINALIZATION_ORG_ID;
const projectId = process.env.BRAIN_TERMINALIZATION_PROJECT_ID;

if (required && (!baseUrl || !token || !orgId || !projectId)) {
  throw new Error('Backend operation API integration requires URL, token, org ID, and project ID');
}

const enabled = required && Boolean(baseUrl && token && orgId && projectId);
const brain = enabled
  ? new BrainClient({ baseUrl: baseUrl!, apiKey: token!, timeoutMs: 10_000 })
  : null;

function operationId(): string {
  return `auto-memory-${randomBytes(32).toString('hex')}`;
}

function entry(content: string) {
  return {
    type: 'decision' as const,
    content,
    summary: 'Backend operation API integration test',
    tags: ['integration', 'idempotency'],
    source: { tool: 'manual' as const, project: 'hub-backend-operation-api-ci' },
    metadata: { contentHash: createHash('sha256').update(content, 'utf8').digest('hex') },
  };
}

describe.skipIf(!enabled)('Hub BrainClient against the pinned Master Brain Backend', () => {
  it('reads the authenticated deployment identity and performs read-only absent resolution', async () => {
    const client = brain!;
    await expect(client.identity()).resolves.toEqual({
      identityVersion: 1,
      orgId,
      projectId,
      role: 'service',
    });
    const observed = await client.resolveOperation(operationId());
    expect(observed).toEqual({ found: false });
  });

  it('atomically fences an absent operation, replays the same fence, and rejects a delayed write', async () => {
    const client = brain!;
    const id = operationId();
    const payload = entry(`terminalized-write-${randomBytes(16).toString('hex')}`);

    const first = await client.terminalizeOperation(id);
    expect(first).toMatchObject({ operationId: id, found: false, terminalized: true });
    if (first.found) throw new Error('Expected a negative terminalization fence');
    const replay = await client.terminalizeOperation(id);
    expect(replay).toEqual(first);
    await expect(client.resolveOperation(id)).resolves.toEqual({ found: false });
    await expect(client.save(payload, id)).rejects.toMatchObject({ code: 'BRAIN_HTTP_ERROR' });
  });

  it('returns the exact committed receipt and preserves idempotent replay', async () => {
    const client = brain!;
    const id = operationId();
    const payload = entry(`committed-receipt-${randomBytes(16).toString('hex')}`);

    const saved = await client.save(payload, id);
    const resolved = await client.resolveOperation(id);
    expect(resolved).toEqual({ found: true, status: 201, entry: saved });

    const terminalized = await client.terminalizeOperation(id);
    expect(terminalized).toEqual({ operationId: id, found: true, status: 201, entry: saved });

    const replay = await client.save(payload, id);
    expect(replay).toEqual(saved);
  });

  it('does not disclose or replay a deleted BrainEntry receipt', async () => {
    const client = brain!;
    const id = operationId();
    const payload = entry(`deleted-receipt-${randomBytes(16).toString('hex')}`);

    const saved = await client.save(payload, id);
    await client.delete(saved.id);

    const tombstone = {
      code: 'BRAIN_HTTP_ERROR',
      details: {
        status: 409,
        backendCode: 'IDEMPOTENCY_RESULT_TOMBSTONED',
      },
    };
    await expect(client.resolveOperation(id)).rejects.toMatchObject(tombstone);
    await expect(client.terminalizeOperation(id)).rejects.toMatchObject(tombstone);
    await expect(client.save(payload, id)).rejects.toMatchObject(tombstone);
  });

  it('serializes a create-versus-terminalize race into exactly one valid terminal state', async () => {
    const client = brain!;
    const id = operationId();
    const payload = entry(`write-terminalize-race-${randomBytes(16).toString('hex')}`);

    const [createResult, terminalizeResult] = await Promise.allSettled([
      client.save(payload, id),
      client.terminalizeOperation(id),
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
      await expect(client.save(payload, id)).rejects.toMatchObject({ code: 'BRAIN_HTTP_ERROR' });
    }
    expect(await client.terminalizeOperation(id)).toEqual(terminal);
  });
});
