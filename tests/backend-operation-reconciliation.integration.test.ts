import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDedupStore } from '../src/lib/dedup-store.js';
import { runReconcileCli } from '../src/cli/dedup-reconcile.js';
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

describe.skipIf(!enabled)('Hub BrainClient against the pinned Master Brain Backend', () => {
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

  it('reconciles a real SQLite UNKNOWN claim through the pinned Backend fence and persists the local audit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hub-backend-negative-reconcile-'));
    const store = createDedupStore(join(dir, 'dedup.sqlite'), { requireSqlite: true });
    const output: string[] = [];
    const errors: string[] = [];
    let terminalizeCalls = 0;
    let terminalizationEvidence: Awaited<ReturnType<BrainClient['terminalizeOperation']>> | undefined;
    try {
      const identity = await client!.identity();
      store.bindTenant(identity.orgId, identity.projectId);

      const content = `negative-reconcile-${randomBytes(16).toString('hex')}`;
      const hash = createHash('sha256').update(content, 'utf8').digest('hex');
      const owner = store.claim(hash, 5);
      expect(owner).toBeTruthy();
      expect(store.markUnknown(hash, owner!, 1)).toBe(true);
      const operationId = store.listUnknown(1)[0]?.operationId;
      expect(operationId).toMatch(/^auto-memory-[0-9a-f]{64}$/);

      const brain = {
        identity: () => client!.identity(),
        resolveOperation: (id: string) => client!.resolveOperation(id),
        terminalizeOperation: async (id: string) => {
          terminalizeCalls += 1;
          terminalizationEvidence = await client!.terminalizeOperation(id);
          return terminalizationEvidence;
        },
      };
      const exitCode = await runReconcileCli(['--yes', '--operation-id', operationId!], {
        store,
        brain,
        operator: 'ci-e2e',
        minAgeMs: 0,
        now: Date.now() + 1_000,
        io: { out: (line) => output.push(line), err: (line) => errors.push(line) },
      });

      expect(exitCode, errors.join('\\n')).toBe(0);
      expect(terminalizeCalls).toBe(1);
      expect(store.status(hash)).toBeNull();
      expect(store.unknownStats().count).toBe(0);
      if (!terminalizationEvidence || terminalizationEvidence.found) {
        throw new Error('Expected the Backend to return a negative terminalization fence');
      }
      const [audit] = store.listResolutions();
      expect(audit).toMatchObject({
        outcome: 'not_stored',
        operator: 'ci-e2e',
        backendOperationId: operationId,
        backendFenceId: terminalizationEvidence.fenceId,
        backendTerminalizedAt: terminalizationEvidence.terminalizedAt,
      });
      expect(output.join('\\n')).toContain('Reconciled');
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reconciles a positive Backend receipt into SQLite immediately without waiting for negative age guards', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hub-backend-positive-reconcile-'));
    const store = createDedupStore(join(dir, 'dedup.sqlite'), { requireSqlite: true });
    const output: string[] = [];
    const errors: string[] = [];
    let terminalizeCalls = 0;
    try {
      const identity = await client!.identity();
      store.bindTenant(identity.orgId, identity.projectId);

      const content = `positive-reconcile-${randomBytes(16).toString('hex')}`;
      const hash = createHash('sha256').update(content, 'utf8').digest('hex');
      const owner = store.claim(hash, 5);
      expect(owner).toBeTruthy();
      // The negative path is deliberately still inside its per-write safety window.
      expect(store.markUnknown(hash, owner!, 120_000)).toBe(true);
      const operationId = store.listUnknown(1)[0]?.operationId;
      expect(operationId).toMatch(/^auto-memory-[0-9a-f]{64}$/);

      const payload = entry(content);
      expect(payload.metadata.contentHash).toBe(hash);
      await client!.save(payload, operationId!);

      const brain = {
        identity: () => client!.identity(),
        resolveOperation: (id: string) => client!.resolveOperation(id),
        terminalizeOperation: (id: string) => {
          terminalizeCalls += 1;
          return client!.terminalizeOperation(id);
        },
      };
      const exitCode = await runReconcileCli(['--yes', '--operation-id', operationId!], {
        store,
        brain,
        operator: 'ci-e2e',
        minAgeMs: 600_000,
        now: Date.now(),
        io: { out: (line) => output.push(line), err: (line) => errors.push(line) },
      });

      expect(exitCode, errors.join('\\n')).toBe(0);
      expect(terminalizeCalls).toBe(0);
      expect(store.status(hash)).toBe('committed');
      expect(store.unknownStats().count).toBe(0);
      expect(store.listResolutions()).toMatchObject([{
        outcome: 'stored',
        operator: 'ci-e2e',
        backendOperationId: operationId,
      }]);
      expect(output.join('\\n')).toContain('verified Backend receipt');
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });


  it('fails closed on a Backend tenant identity mismatch and preserves the SQLite UNKNOWN claim', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hub-backend-identity-mismatch-'));
    const store = createDedupStore(join(dir, 'dedup.sqlite'), { requireSqlite: true });
    const output: string[] = [];
    const errors: string[] = [];
    let resolveCalls = 0;
    let terminalizeCalls = 0;
    try {
      const identity = await client!.identity();
      store.bindTenant(identity.orgId, identity.projectId);

      const content = `identity-mismatch-${randomBytes(16).toString('hex')}`;
      const hash = createHash('sha256').update(content, 'utf8').digest('hex');
      const owner = store.claim(hash, 5);
      expect(owner).toBeTruthy();
      expect(store.markUnknown(hash, owner!, 1)).toBe(true);
      const operationId = store.listUnknown(1)[0]?.operationId;
      expect(operationId).toMatch(/^auto-memory-[0-9a-f]{64}$/);

      const brain = {
        identity: async () => ({ ...identity, projectId: `${identity.projectId}-wrong-tenant` }),
        resolveOperation: async () => {
          resolveCalls += 1;
          return { found: false as const };
        },
        terminalizeOperation: async () => {
          terminalizeCalls += 1;
          throw new Error('Terminalization must not run after identity mismatch');
        },
      };
      const exitCode = await runReconcileCli(['--yes', '--operation-id', operationId!], {
        store,
        brain,
        operator: 'ci-e2e',
        minAgeMs: 0,
        now: Date.now() + 1_000,
        io: { out: (line) => output.push(line), err: (line) => errors.push(line) },
      });

      expect(exitCode).toBe(2);
      expect(errors.join('\\n')).toContain('Backend tenant identity could not be verified');
      expect(resolveCalls).toBe(0);
      expect(terminalizeCalls).toBe(0);
      expect(store.status(hash)).toBe('unknown');
      expect(store.unknownStats().count).toBe(1);
      expect(store.listUnknown(1)).toMatchObject([{ operationId }]);
      expect(store.listResolutions()).toEqual([]);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

});
