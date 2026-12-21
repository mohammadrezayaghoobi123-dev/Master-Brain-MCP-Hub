import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { BrainClient, _resetBrainClientForTests } from '../src/brain/client.js';
import { AutoMemoryMiddleware } from '../src/middleware/auto-memory.js';
import { createDedupStore } from '../src/lib/dedup-store.js';
import { contentHash } from '../src/lib/hash.js';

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

  it('binds persistent Auto-Memory dedup to the real authenticated Backend scope across restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hub-backend-tenant-dedup-'));
    const dbPath = join(dir, 'dedup.sqlite');
    const previousUrl = process.env.BRAIN_API_URL;
    const previousKey = process.env.BRAIN_API_KEY;
    process.env.BRAIN_API_URL = baseUrl!;
    process.env.BRAIN_API_KEY = apiKey!;
    _resetBrainClientForTests();

    const client = new BrainClient({ baseUrl: baseUrl!, apiKey: apiKey!, timeoutMs: 10_000 });
    const originalFetch = global.fetch;
    const observedOperationIds: string[] = [];
    global.fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/brain/entries' && init?.method === 'POST') {
        const operationId = new Headers(init.headers).get('Idempotency-Key');
        if (operationId) observedOperationIds.push(operationId);
      }
      return originalFetch(input, init);
    };
    const store = createDedupStore(dbPath);
    let storeOpen = true;
    expect(store.backend).toBe('sqlite');
    const marker = 'auto-memory-real-tenant-dedup-' + randomUUID();
    const request = marker + '-request';
    const responseText = marker + '-response';
    const analysis = {
      isImportant: true,
      type: 'decision' as const,
      summary: marker,
      tags: ['tenant-binding', 'exact-pair'],
      confidence: 1,
      context: 'Exact-pair integration of persistent dedup scope',
    };
    let middleware: AutoMemoryMiddleware | undefined;
    let restarted: AutoMemoryMiddleware | undefined;
    let savedId: string | undefined;
    let reopenedStore: ReturnType<typeof createDedupStore> | undefined;

    try {
      const identity = await client.identity();
      expect(identity).toMatchObject({
        identityVersion: 1,
        orgId: 'org-hub-integration',
        projectId: 'project-hub-integration',
        role: 'service',
      });
      const spoofedIdentityResponse = await fetch(`${baseUrl}/api/brain/identity`, {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'x-org-id': 'attacker-org',
          'x-project-id': 'attacker-project',
          'x-user-id': 'attacker-user',
          'x-user-role': 'admin',
        },
      });
      expect(spoofedIdentityResponse.status).toBe(200);
      await expect(spoofedIdentityResponse.json()).resolves.toMatchObject({
        identityVersion: 1,
        orgId: 'org-hub-integration',
        projectId: 'project-hub-integration',
        role: 'service',
      });
      middleware = new AutoMemoryMiddleware({ enabled: true }, store);
      vi.spyOn(middleware as any, 'analyzeImportance').mockResolvedValue(analysis);

      await expect(middleware.processInteraction(request, responseText, {
        tool: 'manual',
        project: 'hub-fork-integration',
        session_id: marker,
      })).resolves.toMatchObject({ saved: true });

      const firstRead = (await client.recent(50)).filter(entry => entry.content === marker);
      expect(firstRead).toHaveLength(1);
      savedId = firstRead[0].id;

      expect(observedOperationIds).toHaveLength(1);
      expect(observedOperationIds[0]).toMatch(/^auto-memory-[a-f0-9]{64}$/);
      const operationReceipt = await client.resolveOperation(observedOperationIds[0]);
      expect(operationReceipt.found).toBe(true);
      if (operationReceipt.found) {
        expect(operationReceipt.entry.metadata?.contentHash)
          .toBe(contentHash(request + '\\n---\\n' + responseText));
      }

      await expect(middleware.processInteraction(request, responseText, {
        tool: 'manual',
        project: 'hub-fork-integration',
        session_id: marker,
      })).resolves.toMatchObject({ saved: false, reason: 'duplicate' });
      expect((await client.recent(50)).filter(entry => entry.content === marker)).toHaveLength(1);
      expect(observedOperationIds).toHaveLength(1);

      middleware.close();
      storeOpen = false;
      middleware = undefined;

      reopenedStore = createDedupStore(dbPath);
      expect(reopenedStore.backend).toBe('sqlite');
      expect(() => reopenedStore!.bindTenant(identity.orgId, identity.projectId)).not.toThrow();
      expect(() => reopenedStore!.bindTenant('foreign-org', 'foreign-project'))
        .toThrow(/tenant identity mismatch/);

      restarted = new AutoMemoryMiddleware({ enabled: true }, reopenedStore);
      reopenedStore = undefined;
      vi.spyOn(restarted as any, 'analyzeImportance').mockResolvedValue(analysis);
      await expect(restarted.processInteraction(request, responseText, {
        tool: 'manual',
        project: 'hub-fork-integration',
        session_id: marker,
      })).resolves.toMatchObject({ saved: false, reason: 'duplicate' });
      expect((await client.recent(50)).filter(entry => entry.content === marker)).toHaveLength(1);
      expect(observedOperationIds).toHaveLength(1);
    } finally {
      global.fetch = originalFetch;
      restarted?.close();
      if (middleware) {
        middleware.close();
        storeOpen = false;
      }
      if (storeOpen) store.close();
      reopenedStore?.close();
      if (savedId) await client.delete(savedId).catch(() => undefined);
      _resetBrainClientForTests();
      if (previousUrl === undefined) delete process.env.BRAIN_API_URL;
      else process.env.BRAIN_API_URL = previousUrl;
      if (previousKey === undefined) delete process.env.BRAIN_API_KEY;
      else process.env.BRAIN_API_KEY = previousKey;
      rmSync(dir, { recursive: true, force: true });
    }
  });

});
