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
  if (!child || child.exitCode !== null || child.signalCode !== null) return;

  const exited = await new Promise<boolean>((resolve) => {
    const finish = (value: boolean) => {
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), 5_000);
    child.once('exit', () => finish(true));
    child.once('error', () => finish(true));
    child.kill('SIGTERM');
  });

  if (!exited) {
    child.kill('SIGKILL');
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
      } else {
        child.once('exit', () => resolve());
        child.once('error', () => resolve());
      }
    });
  }
}

describe.skipIf(!integrationEnabled)('BrainClient against the pinned Master_Brain Backend', () => {
  it('proves concurrent replay, payload conflict, durable process restart, reads, auth, and delete', async () => {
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
    globalThis.fetch = async (input, init) => {
      const requestUrl = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
      if (requestUrl === endpoint && (init?.method ?? 'GET').toUpperCase() === 'POST') {
        observedIdempotencyKey = new Headers(init?.headers).get('Idempotency-Key') ?? undefined;
      }
      return originalFetch(input, init);
    };

    let backendProcess: ChildProcess | undefined;
    let persistedId: string | undefined;
    try {
      backendProcess = startBackend();
      await waitForBackend(backendProcess);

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
        metadata: { testPurpose: 'real-http-postgresql-restart-contract' },
      };

      const [first, concurrentReplay] = await Promise.all([
        client.save(request),
        client.save(request),
      ]);
      persistedId = first.id;
      expect(concurrentReplay).toEqual(first);
      expect(observedIdempotencyKey).toMatch(/^[a-f0-9]{64}$/);

      const sequentialReplay = await client.save(request);
      expect(sequentialReplay).toEqual(first);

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

      const recent = await client.recent(50);
      expect(recent.filter((entry) => entry.content === uniqueMarker)).toHaveLength(1);
      expect(recent.some((entry) => entry.id === first.id)).toBe(true);

      const search = await client.search(uniqueMarker, { mode: 'hybrid', limit: 50 });
      expect(search.entries.some((entry) => entry.id === first.id)).toBe(true);

      const stats = await client.stats();
      expect(stats.totalEntries).toBeGreaterThanOrEqual(1);
      expect(stats.entriesBySource.manual).toBeGreaterThanOrEqual(1);

      // Verify the durable receipt survives a clean Backend process restart.
      await stopBackend(backendProcess);
      backendProcess = startBackend();
      await waitForBackend(backendProcess);
      const replayAfterRestart = await client.save(request);
      expect(replayAfterRestart).toEqual(first);

      await client.delete(first.id);
      persistedId = undefined;
      const afterDelete = await client.recent(50);
      expect(afterDelete.some((entry) => entry.id === first.id)).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
      if (persistedId && backendProcess && backendProcess.exitCode === null && backendProcess.signalCode === null) {
        await client.delete(persistedId).catch(() => undefined);
      }
      await stopBackend(backendProcess);
    }
  });
});
