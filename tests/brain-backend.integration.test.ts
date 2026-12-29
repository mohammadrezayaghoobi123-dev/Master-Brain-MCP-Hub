import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { BrainClient } from '../src/brain/client.js';

const integrationUrl = process.env.BRAIN_INTEGRATION_URL;
const integrationToken = process.env.BRAIN_INTEGRATION_TOKEN;
const backendDirectory = process.env.BRAIN_BACKEND_DIR;
const backendDatabaseUrl = process.env.BRAIN_BACKEND_DATABASE_URL;
const integrationEnabled = Boolean(
  integrationUrl && integrationToken && backendDirectory && backendDatabaseUrl,
);

// Local runs may skip without an integration environment; CI must never turn missing
// integration configuration into a green, silently skipped contract test.
if (process.env.BRAIN_INTEGRATION_REQUIRED === 'true' && !integrationEnabled) {
  throw new Error('Backend integration CI requires URL, token, Backend directory, and database URL');
}

function startBackend(): ChildProcess {
  const port = new URL(integrationUrl!).port || '8080';
  return spawn(process.execPath, ['src/index.js'], {
    cwd: backendDirectory!,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      API_TOKEN: integrationToken!,
      DATABASE_URL: backendDatabaseUrl!,
      PORT: port,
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

describe.skipIf(!integrationEnabled)('BrainClient against the pinned Master_Brain Backend', () => {
  it('proves concurrent replay, conflict, post-commit response loss, restart durability, reads, auth, and delete', async () => {
    const baseUrl = integrationUrl!;
    const token = integrationToken!;
    const endpoint = `${baseUrl.replace(/\/$/, '')}/api/brain/entries`;
    const client = new BrainClient({ baseUrl, apiKey: token, timeoutMs: 10_000 });
    const unauthenticatedClient = new BrainClient({ baseUrl, timeoutMs: 10_000 });
    const invalidCredentialClient = new BrainClient({
      baseUrl,
      apiKey: 'integration-test-invalid-credential',
      timeoutMs: 10_000,
    });

    const originalFetch = globalThis.fetch;
    let observedIdempotencyKey: string | undefined;
    let dropNextPostResponse = false;
    let semanticRequestCount = 0;
    globalThis.fetch = async (input, init) => {
      const requestUrl = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
      const isBrainPost = requestUrl === endpoint && (init?.method ?? 'GET').toUpperCase() === 'POST';
      const isSemanticSearch =
        requestUrl.includes('/api/brain/search?') &&
        new URL(requestUrl).searchParams.get('mode') === 'semantic';
      if (isSemanticSearch) semanticRequestCount += 1;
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

      await expect(
        client.search('semantic-contract-probe', { mode: 'semantic' })
      ).rejects.toMatchObject({ code: 'SEMANTIC_SEARCH_UNAVAILABLE' });
      expect(semanticRequestCount).toBe(1);

      expect(await unauthenticatedClient.health()).toMatchObject({ ok: true });
      // Health is public, but protected Brain operations must reject a missing token.
      await expect(unauthenticatedClient.recent()).rejects.toMatchObject({
        code: 'BRAIN_HTTP_ERROR',
      });

      const allowedOrigin = await originalFetch(`${baseUrl}/api/brain/health`, {
        headers: { Origin: 'https://app.example' },
      });
      expect(allowedOrigin.headers.get('access-control-allow-origin')).toBe('https://app.example');
      await allowedOrigin.body?.cancel();

      const deniedOrigin = await originalFetch(`${baseUrl}/api/brain/health`, {
        headers: { Origin: 'https://untrusted.example' },
      });
      expect(deniedOrigin.headers.get('access-control-allow-origin')).toBeNull();
      await deniedOrigin.body?.cancel();

      const preflight = await originalFetch(`${baseUrl}/api/brain/health`, {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://admin.example',
          'Access-Control-Request-Method': 'DELETE',
          'Access-Control-Request-Headers': 'authorization,content-type',
        },
      });
      const allowedMethods = preflight.headers.get('access-control-allow-methods') ?? '';
      expect(allowedMethods).toContain('GET');
      expect(allowedMethods).toContain('POST');
      expect(allowedMethods).toContain('DELETE');
      expect(allowedMethods).not.toContain('PUT');
      await preflight.body?.cancel();

      await expect(invalidCredentialClient.recent()).rejects.toMatchObject({
        code: 'BRAIN_HTTP_ERROR',
      });

      // The disposable PostgreSQL schema starts empty: the Backend must preserve
      // the nullable lastUpdated contract before the first BrainEntry is written.
      const emptyStats = await client.stats();
      expect(emptyStats).toMatchObject({
        totalEntries: 0,
        lastUpdated: null,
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

      // Current Backend main treats Idempotency-Key as an optional extension.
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
      const callerOperationId = `auto-memory-${'b'.repeat(64)}`;
      dropNextPostResponse = true;
      await expect(client.save(lostResponseRequest, callerOperationId)).rejects.toMatchObject({
        code: 'BRAIN_UNREACHABLE',
      });
      expect(dropNextPostResponse).toBe(false);
      expect(observedIdempotencyKey).toBe(callerOperationId);

      const committedDespiteLostResponse = (await client.recent(50))
        .filter((entry) => entry.content === lostResponseMarker);
      expect(committedDespiteLostResponse).toHaveLength(1);
      const lostResponseEntry = committedDespiteLostResponse[0];
      persistedIds.add(lostResponseEntry.id);

      const recent = await client.recent(50);
      expect(recent.filter((entry) => entry.content === uniqueMarker)).toHaveLength(1);
      expect(recent.some((entry) => entry.id === first.id)).toBe(true);

      const search = await client.search(uniqueMarker, { mode: 'hybrid', limit: 50 });
      expect(search.entries.some((entry) => entry.id === first.id)).toBe(true);

      const stats = await client.stats();
      expect(stats.totalEntries).toBeGreaterThanOrEqual(2);
      expect(stats.entriesBySource.manual).toBeGreaterThanOrEqual(2);
      expect(typeof stats.lastUpdated).toBe('string');

      // Verify a lost post-commit response can be recovered after Backend process restart.
      await stopBackend(backendProcess);
      backendProcess = startBackend();
      await waitForBackend(backendProcess);
      const replayAfterRestart = await client.save(lostResponseRequest, callerOperationId);
      expect(replayAfterRestart).toEqual(lostResponseEntry);
      const afterRestartReplay = (await client.recent(50))
        .filter((entry) => entry.content === lostResponseMarker);
      expect(afterRestartReplay).toHaveLength(1);
      expect(afterRestartReplay[0].id).toBe(lostResponseEntry.id);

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
