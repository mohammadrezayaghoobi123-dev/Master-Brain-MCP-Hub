import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BrainClient, _resetBrainClientForTests } from '../src/brain/client.js';
import { AutoMemoryMiddleware } from '../src/middleware/auto-memory.js';
import { createDedupStore } from '../src/lib/dedup-store.js';
import { contentHash } from '../src/lib/hash.js';

const integrationUrl = process.env.BRAIN_INTEGRATION_URL;
const integrationToken = process.env.BRAIN_INTEGRATION_TOKEN;
const backendDirectory = process.env.BRAIN_BACKEND_DIR;
const backendSqlitePath = process.env.BRAIN_BACKEND_SQLITE_PATH;
const integrationEnabled = Boolean(
  integrationUrl && integrationToken && backendDirectory && backendSqlitePath,
);

// Local runs may skip without an integration environment; CI must never turn missing
// integration configuration into a green, silently skipped contract test.
if (process.env.BRAIN_INTEGRATION_REQUIRED === 'true' && !integrationEnabled) {
  throw new Error('Backend integration CI requires URL, token, Backend directory, and SQLite path');
}

function startBackend(): ChildProcess {
  const port = new URL(integrationUrl!).port || '8080';
  return spawn(process.execPath, ['dist/http.js'], {
    cwd: backendDirectory!,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      API_TOKEN: integrationToken!,
      SQLITE_PATH: backendSqlitePath!,
      BRAIN_PORT: port,
      BRAIN_API_ORG_ID: 'ci-org',
      BRAIN_API_USER_ID: 'ci-service',
      BRAIN_API_PROJECT_ID: 'ci-project',
    },
    stdio: 'ignore',
  });
}

async function waitForBackend(child: ChildProcess): Promise<void> {
  let lastFailure = 'health endpoint did not become ready';
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Backend exited before readiness (code=${child.exitCode}, signal=${child.signalCode})`);
    }
    try {
      const response = await fetch(`${integrationUrl}/api/brain/health`);
      if (response.status === 200) {
        await response.body?.cancel();
        return;
      }
      lastFailure = `health endpoint returned HTTP ${response.status}`;
      await response.body?.cancel();
    } catch (error) {
      lastFailure = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Backend readiness failed: ${lastFailure}`);
}

async function stopBackend(child: ChildProcess | undefined): Promise<void> {
  if (!child) return;

  if (child.exitCode !== null || child.signalCode !== null) {
    if (child.exitCode !== 0 || child.signalCode !== null) {
      throw new Error(
        `Backend did not exit cleanly (code=${child.exitCode}, signal=${child.signalCode})`,
      );
    }
    return;
  }

  const exitResult = await new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  } | null>((resolve, reject) => {
    let settled = false;
    const finish = (result: { code: number | null; signal: NodeJS.Signals | null } | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener('error', onError);
      child.removeListener('exit', onExit);
      resolve(result);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => finish({ code, signal });
    const onError = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener('exit', onExit);
      reject(error);
    };
    const timer = setTimeout(() => finish(null), 5_000);

    child.once('exit', onExit);
    child.once('error', onError);
    const signalSent = child.kill('SIGTERM');
    if (!signalSent && (child.exitCode !== null || child.signalCode !== null)) {
      finish({ code: child.exitCode, signal: child.signalCode });
    }
  });

  if (exitResult === null) {
    child.kill('SIGKILL');
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
      } else {
        child.once('exit', () => resolve());
      }
    });
    throw new Error('Backend did not gracefully exit after SIGTERM; it had to be force-killed');
  }

  if (exitResult.code !== 0 || exitResult.signal !== null) {
    throw new Error(
      `Backend did not exit cleanly after SIGTERM (code=${exitResult.code}, signal=${exitResult.signal})`,
    );
  }
}

describe.skipIf(!integrationEnabled)('BrainClient against pinned fork Backend PR #11 v1.2', () => {
  it('proves concurrent replay, conflict, post-commit response loss, restart durability, reads, auth, and delete', async () => {
    const baseUrl = integrationUrl!;
    const token = integrationToken!;
    const endpoint = `${baseUrl.replace(/\/$/, '')}/api/brain/entries`;
    const client = new BrainClient({ baseUrl, apiKey: token, timeoutMs: 10_000 });

    const invalidCredentialClient = new BrainClient({
      baseUrl,
      apiKey: 'integration-test-invalid-credential',
      timeoutMs: 10_000,
    });

    const originalFetch = globalThis.fetch;
    let observedIdempotencyKey: string | undefined;
    let dropNextPostResponse = false;
    let autoMemoryPostCount = 0;
    let resolverCount = 0;
    globalThis.fetch = async (input, init) => {
      const requestUrl = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
      const isBrainPost = requestUrl === endpoint && (init?.method ?? 'GET').toUpperCase() === 'POST';
      if (isBrainPost) {
        observedIdempotencyKey = new Headers(init?.headers).get('Idempotency-Key') ?? undefined;
        autoMemoryPostCount += 1;
      }
      if (requestUrl.endsWith('/api/brain/operations/resolve') && (init?.method ?? 'GET').toUpperCase() === 'POST') {
        resolverCount += 1;
      }

      const response = await originalFetch(input, init);
      if (isBrainPost && dropNextPostResponse) {
        // The Backend has already returned its committed response to this transport boundary.
        // Drop it before BrainClient sees it to emulate a post-commit connection reset.
        dropNextPostResponse = false;
        await response.body?.cancel();
        const lostResponse = new TypeError('Simulated response loss after Backend commit');
        Object.defineProperty(lostResponse, 'cause', { value: { code: 'ECONNRESET' } });
        throw lostResponse;
      }
      return response;
    };

    let backendProcess: ChildProcess | undefined;
    const persistedIds = new Set<string>();
    try {
      backendProcess = startBackend();
      await waitForBackend(backendProcess);

      const authenticatedIdentity = await client.identity();
      expect(authenticatedIdentity).toEqual({
        identityVersion: 1, orgId: 'ci-org', projectId: 'ci-project', role: 'service',
      });
      const forgedIdentity = await originalFetch(`${baseUrl}/api/brain/identity`, {
        headers: {
          Authorization: `Bearer ${token}`,
          'x-org-id': 'attacker-org',
          'x-project-id': 'attacker-project',
          'x-user-role': 'admin',
        },
      });
      expect(forgedIdentity.status).toBe(200);
      expect(await forgedIdentity.json()).toEqual(authenticatedIdentity);

      // Protected routes reject a missing credential before any client can issue a request.
      const missingCredentialResponse = await originalFetch(`${baseUrl}/api/brain/recent?limit=10`);
      expect(missingCredentialResponse.status).toBe(401);
      await missingCredentialResponse.body?.cancel();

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
        metadata: { testPurpose: 'real-http-postgresql-restart-contract' },
      };

      const [first, concurrentReplay] = await Promise.all([
        client.save(request),
        client.save(request),
      ]);
      persistedIds.add(first.id);
      expect(concurrentReplay).toEqual(first);
      expect(observedIdempotencyKey).toMatch(/^[a-f0-9]{64}$/);

      const sequentialReplay = await client.save(request);
      expect(sequentialReplay).toEqual(first);

      // Distinct caller operation IDs permit two intentional identical-content saves.
      const operationIdA = `hub-op-${randomUUID()}`;
      const operationIdB = `hub-op-${randomUUID()}`;
      const intentionalDuplicateA = await client.save(request, operationIdA);
      const intentionalDuplicateB = await client.save(request, operationIdB);
      persistedIds.add(intentionalDuplicateA.id);
      persistedIds.add(intentionalDuplicateB.id);
      expect(intentionalDuplicateA.id).not.toBe(intentionalDuplicateB.id);
      const replayOperationA = await client.save(request, operationIdA);
      expect(replayOperationA).toEqual(intentionalDuplicateA);

      const sameIdDifferentPayloadError = await client.save({
        ...request,
        content: `${uniqueMarker}-same-id-conflict`,
      }, operationIdA).then(
        () => null,
        (error: unknown) => error,
      );
      expect(sameIdDifferentPayloadError).toMatchObject({
        code: 'BRAIN_HTTP_ERROR',
        details: { status: 409 },
      });

      // Canonical The-Brain accepts the idempotency header as an optional extension.
      // BrainClient still sends it so retries receive durable receiver-side replay.
      const noHeaderPayload = { ...request, content: `${uniqueMarker}-without-idempotency-header` };
      const noHeaderResponse = await originalFetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(noHeaderPayload),
      });
      expect(noHeaderResponse.status).toBe(201);
      const noHeaderEntry = await noHeaderResponse.json() as { id: string; content: string };
      expect(noHeaderEntry.content).toBe(noHeaderPayload.content);
      persistedIds.add(noHeaderEntry.id);

      if (!observedIdempotencyKey) {
        throw new Error('BrainClient did not send an Idempotency-Key');
      }
      const conflictingPayload = { ...request, content: `${uniqueMarker}-different-payload` };
      const conflict = await originalFetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': observedIdempotencyKey,
        },
        body: JSON.stringify(conflictingPayload),
      });
      expect(conflict.status).toBe(409);
      await conflict.body?.cancel();

      const lostResponseMarker = `${uniqueMarker}-lost-response`;
      const lostResponseRequest = { ...request, content: lostResponseMarker };
      const lostResponseOperationId = `hub-op-lost-${randomUUID()}`;
      dropNextPostResponse = true;
      await expect(client.save(lostResponseRequest, lostResponseOperationId)).rejects.toMatchObject({
        code: 'BRAIN_UNREACHABLE',
      });
      expect(dropNextPostResponse).toBe(false);

      const committedDespiteLostResponse = (await client.recent(50))
        .filter((entry) => entry.content === lostResponseMarker);
      expect(committedDespiteLostResponse).toHaveLength(1);
      const lostResponseEntry = committedDespiteLostResponse[0];
      persistedIds.add(lostResponseEntry.id);

      const recent = await client.recent(50);
      expect(recent.filter((entry) => entry.content === uniqueMarker)).toHaveLength(3);
      expect(recent.some((entry) => entry.id === first.id)).toBe(true);

      const search = await client.search(uniqueMarker, { mode: 'keyword', limit: 50 });
      expect(search.mode).toBe('keyword');
      expect(search.entries.some((entry) => entry.id === first.id)).toBe(true);

      // The canonical Backend does not claim semantic/vector retrieval. Explicit
      // unsupported modes must surface the receiver's 501 instead of being masked.
      await expect(client.search(uniqueMarker, { mode: 'hybrid', limit: 50 })).rejects.toMatchObject({
        code: 'BRAIN_HTTP_ERROR',
        details: { status: 501 },
      });

      const stats = await client.stats();
      expect(stats.totalEntries).toBeGreaterThanOrEqual(2);
      expect(stats.entriesBySource.manual).toBeGreaterThanOrEqual(2);

      // Verify a lost post-commit response can be recovered after Backend process restart.
      await stopBackend(backendProcess);
      backendProcess = startBackend();
      await waitForBackend(backendProcess);
      const replayAfterRestart = await client.save(lostResponseRequest, lostResponseOperationId);
      expect(replayAfterRestart).toEqual(lostResponseEntry);

      const resolvedAfterRestart = await client.resolveOperation(lostResponseOperationId);
      expect(resolvedAfterRestart).toMatchObject({ found: true, entry: lostResponseEntry, status: 201 });
      await client.delete(lostResponseEntry.id);
      persistedIds.delete(lostResponseEntry.id);
      await expect(client.resolveOperation(lostResponseOperationId)).rejects.toMatchObject({
        code: 'BRAIN_HTTP_ERROR',
        details: { status: 409 },
      });

      // End-to-end AutoMemory recovery: the Backend commits the write, the HTTP
      // response is dropped, then a fresh middleware instance reconciles via the
      // durable receipt without issuing a second create.
      const savedBrainUrl = process.env.BRAIN_API_URL;
      const savedBrainKey = process.env.BRAIN_API_KEY;
      const dedupDirectory = mkdtempSync(join(tmpdir(), 'master-brain-auto-memory-e2e-'));
      const dedupPath = join(dedupDirectory, 'dedup.sqlite');
      const autoRequest = `auto-memory-receipt-request-${randomUUID()}`;
      const autoResponse = `auto-memory-receipt-response-${randomUUID()}`;
      const autoHash = contentHash(`${autoRequest}\n---\n${autoResponse}`);
      const autoSummary = `AutoMemory receipt ${randomUUID()}`;
      let autoOperationId: string | null = null;
      const beforeAutoPosts = autoMemoryPostCount;
      const beforeResolvers = resolverCount;
      process.env.BRAIN_API_URL = baseUrl;
      process.env.BRAIN_API_KEY = token;
      _resetBrainClientForTests();
      let firstAuto: AutoMemoryMiddleware | undefined;
      let restartedAuto: AutoMemoryMiddleware | undefined;
      try {
        const firstAutoDedup = createDedupStore(dedupPath);
        firstAuto = new AutoMemoryMiddleware({ enabled: true, minConfidence: 0.7 }, firstAutoDedup);
        (firstAuto as unknown as { analyzeImportance: () => Promise<unknown> }).analyzeImportance = async () => ({
          isImportant: true, type: 'decision', summary: autoSummary, tags: ['integration'], confidence: 1,
        });
        dropNextPostResponse = true;
        await expect(firstAuto.processInteraction(autoRequest, autoResponse, { tool: 'api', session_id: 'receipt-e2e' }))
          .rejects.toMatchObject({ code: 'BRAIN_UNREACHABLE' });
        expect(dropNextPostResponse).toBe(false);
        expect(autoMemoryPostCount - beforeAutoPosts).toBe(1);
        autoOperationId = firstAutoDedup.unknownOperationId(autoHash);
        expect(autoOperationId).toMatch(/^[0-9a-f-]{36}$/i);
        firstAuto.close();
        firstAuto = undefined;
        _resetBrainClientForTests(); // recreate the HTTP client as well as the middleware/store

        restartedAuto = new AutoMemoryMiddleware({ enabled: true, minConfidence: 0.7 }, createDedupStore(dedupPath));
        (restartedAuto as unknown as { analyzeImportance: () => Promise<unknown> }).analyzeImportance = async () => {
          throw new Error('analysis must not run when a durable positive receipt exists');
        };
        await expect(restartedAuto.processInteraction(autoRequest, autoResponse, { tool: 'api', session_id: 'receipt-e2e' }))
          .resolves.toMatchObject({ saved: false, reason: 'duplicate_reconciled' });
        expect(autoMemoryPostCount - beforeAutoPosts).toBe(1);
        expect(resolverCount - beforeResolvers).toBe(1);
        expect(observedIdempotencyKey).toBe(autoOperationId);
        const autoStored = (await client.recent(50)).filter((entry) => entry.content === autoSummary);
        expect(autoStored).toHaveLength(1);
        persistedIds.add(autoStored[0].id);
      } finally {
        firstAuto?.close();
        restartedAuto?.close();
        _resetBrainClientForTests();
        if (savedBrainUrl === undefined) delete process.env.BRAIN_API_URL;
        else process.env.BRAIN_API_URL = savedBrainUrl;
        if (savedBrainKey === undefined) delete process.env.BRAIN_API_KEY;
        else process.env.BRAIN_API_KEY = savedBrainKey;
        rmSync(dedupDirectory, { recursive: true, force: true });
      }

      // A replay whose durable result has been soft-deleted must surface as a
      // conflict, never as a success-shaped BrainEntry.
      await client.delete(first.id);
      persistedIds.delete(first.id);
      await expect(client.save(request)).rejects.toMatchObject({
        code: 'BRAIN_HTTP_ERROR',
        details: { status: 409 },
      });
      const afterTombstoneReplay = await client.recent(50);
      expect(afterTombstoneReplay.some((entry) => entry.id === first.id)).toBe(false);
      const afterTombstoneSearch = await client.search(uniqueMarker, { mode: 'keyword', limit: 50 });
      expect(afterTombstoneSearch.entries.some((entry) => entry.id === first.id)).toBe(false);

      for (const id of persistedIds) {
        await client.delete(id);
      }
      const deletedIds = new Set(persistedIds);
      persistedIds.clear();
      const afterDelete = await client.recent(50);
      expect(afterDelete.some((entry) => deletedIds.has(entry.id))).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
      for (const id of persistedIds) {
        await client.delete(id).catch(() => undefined);
      }
      await stopBackend(backendProcess);
    }
  });
});
