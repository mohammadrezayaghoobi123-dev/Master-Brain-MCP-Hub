import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { BrainClient, getBrainClient, _resetBrainClientForTests } from '../src/brain/client.js';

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

function startBackend(): ChildProcess | undefined {
  if (process.env.BRAIN_INTEGRATION_EXTERNAL === 'true') return undefined;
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

async function waitForBackend(child: ChildProcess | undefined): Promise<void> {
  let lastFailure = 'health endpoint did not become ready';
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (child && (child.exitCode !== null || child.signalCode !== null)) {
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

describe.skipIf(!integrationEnabled)('BrainClient against canonical The-Brain v1.2', () => {
  it('proves concurrent replay, conflict, post-commit response loss, reads, auth, delete, and managed-process restart durability', async () => {
    const baseUrl = integrationUrl!;
    const token = integrationToken!;
    const endpoint = `${baseUrl.replace(/\/$/, '')}/api/brain/entries`;
    const savedApiUrl = process.env.BRAIN_API_URL;
    const savedApiKey = process.env.BRAIN_API_KEY;
    process.env.BRAIN_API_URL = baseUrl;
    process.env.BRAIN_API_KEY = token;
    _resetBrainClientForTests();
    const client = getBrainClient();

    const invalidCredentialClient = new BrainClient({
      baseUrl,
      apiKey: 'integration-test-invalid-credential',
      timeoutMs: 10_000,
    });

    const originalFetch = globalThis.fetch;
    let observedIdempotencyKey: string | undefined;
    let dropNextPostResponse = false;
    globalThis.fetch = async (input, init) => {
      const requestUrl = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
      const isBrainPost = requestUrl === endpoint && (init?.method ?? 'GET').toUpperCase() === 'POST';
      if (isBrainPost) {
        observedIdempotencyKey = new Headers(init?.headers).get('Idempotency-Key') ?? undefined;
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

      // Protected routes reject a missing credential before any client can issue a request.
      const missingCredentialResponse = await originalFetch(`${baseUrl}/api/brain/recent?limit=10`);
      expect(missingCredentialResponse.status).toBe(401);
      await missingCredentialResponse.body?.cancel();

      await expect(invalidCredentialClient.recent()).rejects.toMatchObject({
        code: 'BRAIN_HTTP_ERROR',
      });

      const uniqueMarker = `hub-backend-integration-${randomUUID()}`;
      const logicalOperationId = `operation-${randomUUID()}`;
      const lostResponseOperationId = `operation-${randomUUID()}`;
      const request = {
        type: 'decision' as const,
        content: uniqueMarker,
        summary: 'Cross-repository contract verification',
        tags: ['integration', 'contract'],
        source: { tool: 'manual' as const, project: 'hub-backend-ci' },
        metadata: { testPurpose: 'real-http-postgresql-restart-contract' },
      };

      const [first, concurrentReplay] = await Promise.all([
        client.save(request, logicalOperationId),
        client.save(request, logicalOperationId),
      ]);
      persistedIds.add(first.id);
      expect(concurrentReplay).toEqual(first);
      expect(observedIdempotencyKey).toMatch(/^[a-f0-9]{64}$/);

      const sequentialReplay = await client.save(request, logicalOperationId);
      expect(sequentialReplay).toEqual(first);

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
      expect(recent.filter((entry) => entry.content === uniqueMarker)).toHaveLength(1);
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

      // Verify durable receiver-side replay immediately after a lost post-commit response.
      const replayAfterLostResponse = await client.save(lostResponseRequest, lostResponseOperationId);
      expect(replayAfterLostResponse).toEqual(lostResponseEntry);

      // The managed-process job proves replay durability across a Backend restart.
      // The private-container job uses an externally managed Backend container and
      // verifies cross-network replay only; it does not exercise a Backend restart.
      if (process.env.BRAIN_INTEGRATION_EXTERNAL !== 'true') {
        await stopBackend(backendProcess);
        backendProcess = startBackend();
        await waitForBackend(backendProcess);
        const replayAfterRestart = await client.save(lostResponseRequest, lostResponseOperationId);
        expect(replayAfterRestart).toEqual(lostResponseEntry);
      }

      // Replaying the same logical operation after soft delete must fail closed;
      // a distinct operationId allows a new intentional save of identical content.
      await client.delete(first.id);
      persistedIds.delete(first.id);
      await expect(client.save(request, logicalOperationId)).rejects.toMatchObject({
        code: 'BRAIN_HTTP_ERROR',
        details: { status: 410 },
      });
      const newLogicalSave = await client.save(request, `${logicalOperationId}-after-delete`);
      expect(newLogicalSave.id).not.toBe(first.id);
      persistedIds.add(newLogicalSave.id);

      for (const id of persistedIds) {
        await client.delete(id);
      }
      const deletedIds = new Set(persistedIds);
      persistedIds.clear();
      const afterDelete = await client.recent(50);
      expect(afterDelete.some((entry) => deletedIds.has(entry.id))).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
      _resetBrainClientForTests();
      if (savedApiUrl === undefined) delete process.env.BRAIN_API_URL;
      else process.env.BRAIN_API_URL = savedApiUrl;
      if (savedApiKey === undefined) delete process.env.BRAIN_API_KEY;
      else process.env.BRAIN_API_KEY = savedApiKey;
      for (const id of persistedIds) {
        await client.delete(id).catch(() => undefined);
      }
      await stopBackend(backendProcess);
    }
  });
});
