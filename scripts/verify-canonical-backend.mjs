import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BrainClient } from '../dist/brain/client.js';

function runNode(args, cwd, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Command ${args.join(' ')} exited with ${code}`));
    });
  });
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Unable to allocate local port');
  const port = address.port;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function waitForHealth(url, child) {
  const deadline = Date.now() + 15_000;
  let lastError;
  while (Date.now() < deadline) {
    if (child?.exitCode !== null && child?.exitCode !== undefined) {
      throw new Error(`Backend exited before becoming healthy (code ${child.exitCode})`);
    }
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1_000) });
      if (response.ok) return;
      lastError = new Error(`Health endpoint returned HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Backend health timeout: ${lastError instanceof Error ? lastError.message : 'unknown error'}`);
}

const backendPath = process.env.THE_BRAIN_PATH;
const explicitApiKey = process.env.API_TOKEN ?? process.env.THE_BRAIN_TOKEN;
const apiKey = explicitApiKey ?? (backendPath ? `${randomUUID()}-${randomUUID()}` : undefined);
let baseUrl = process.env.THE_BRAIN_URL;
// This verifier creates and deletes a record. Never point it at a configured service
// unless the operator explicitly opts into mutating that external Backend.
if (baseUrl && process.env.ALLOW_MUTATING_BACKEND_URL !== 'true') {
  throw new Error('Refusing to mutate THE_BRAIN_URL without ALLOW_MUTATING_BACKEND_URL=true');
}
let backendProcess;
let temporaryDirectory;

try {
  if (!baseUrl && backendPath) {
    temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'master-brain-contract-'));
    const port = await freePort();
    baseUrl = `http://127.0.0.1:${port}`;
    const backendEnv = {
      ...process.env,
      SQLITE_PATH: path.join(temporaryDirectory, 'brain.sqlite'),
      API_TOKEN: apiKey,
      BRAIN_API_ORG_ID: 'contract-verification-org',
      BRAIN_API_ORG_NAME: 'Contract Verification Org',
      BRAIN_API_USER_ID: 'contract-verification-service',
      BRAIN_API_USER_EMAIL: 'contract-verification@example.invalid',
      BRAIN_API_PROJECT_ID: 'contract-verification-project',
      BRAIN_API_PROJECT_NAME: 'Contract Verification Project',
      BRAIN_PORT: String(port),
    };
    await runNode(['dist/provision-service.js'], backendPath, backendEnv);
    backendProcess = spawn(process.execPath, ['dist/http.js'], {
      cwd: backendPath,
      env: backendEnv,
      stdio: 'ignore',
    });
    backendProcess.once('error', (error) => {
      process.stderr.write(`Backend spawn error: ${error.message}\n`);
    });
    await waitForHealth(`${baseUrl}/api/brain/health`, backendProcess);
  }

  if (!baseUrl) throw new Error('Set THE_BRAIN_URL or THE_BRAIN_PATH');
  if (!apiKey) throw new Error('API_TOKEN or THE_BRAIN_TOKEN is required when THE_BRAIN_URL is set');
  const client = new BrainClient({ baseUrl, apiKey, timeoutMs: 10_000 });
  const marker = `canonical-the-brain-contract-${randomUUID()}`;
  const operationId = `canonical-operation-${randomUUID()}`;
  const payload = {
    type: 'decision',
    content: marker,
    summary: 'Canonical Backend contract verification',
    tags: ['integration', 'contract'],
    source: { tool: 'manual', project: 'hub-canonical-smoke' },
    metadata: { nested: { b: 2, a: 1 }, purpose: 'cross-repository-verification' },
  };

  const savedIds = new Set();
  try {
    const health = await client.health();
    assert.equal(health.ok, true, 'public Brain health endpoint must be ready');

    const [first, concurrentReplay] = await Promise.all([
      client.save(payload, operationId),
      client.save(payload, operationId),
    ]);
    savedIds.add(first.id);
    assert.deepEqual(concurrentReplay, first, 'concurrent retry must replay the original BrainEntry');
    assert.equal(first.summary, payload.summary);
    assert.deepEqual(first.metadata, payload.metadata);

    const search = await client.search(marker);
    assert.equal(search.mode, 'keyword', 'default search must use the supported keyword mode');
    assert.ok(search.entries.some((entry) => entry.id === first.id));

    const filteredSearch = await client.search(marker, {
      mode: 'keyword',
      type: 'decision',
      tags: ['integration', 'contract'],
    });
    assert.ok(filteredSearch.entries.some((entry) => entry.id === first.id));
    const andTagMiss = await client.search(marker, {
      mode: 'keyword',
      tags: ['integration', 'not-present'],
    });
    assert.equal(andTagMiss.total, 0, 'multiple tags must use AND semantics');

    const recent = await client.recent(50);
    assert.ok(recent.some((entry) => entry.id === first.id));
    const recentByType = await client.recent(50, 'decision');
    assert.ok(recentByType.some((entry) => entry.id === first.id));

    const stats = await client.stats();
    assert.ok(stats.totalEntries >= 1);
    assert.equal(typeof stats.storageSize, 'string');
    assert.ok(stats.entriesBySource.manual >= 1);

    for (const mode of ['semantic', 'hybrid']) {
      await assert.rejects(
        client.search(marker, { mode }),
        (error) => error?.details?.status === 501
          && error?.details?.backendCode === 'UNSUPPORTED_SEARCH_MODE',
        `unsupported ${mode} mode must be rejected explicitly without fallback`,
      );
    }

    await client.delete(first.id);
    savedIds.delete(first.id);
    const afterDelete = await client.recent(50);
    assert.ok(!afterDelete.some((entry) => entry.id === first.id));

    await assert.rejects(
      client.save(payload, operationId),
      (error) => error?.details?.status === 410,
      'replaying a deleted operation must fail with HTTP 410',
    );
    const intentionalResave = await client.save(payload, `${operationId}-after-delete`);
    assert.notEqual(intentionalResave.id, first.id, 'a new operation ID must create a new active entry');
    savedIds.add(intentionalResave.id);

    process.stdout.write(JSON.stringify({
      ok: true,
      savedId: first.id,
      intentionalResaveId: intentionalResave.id,
      deletedOperationReplayRejected: true,
      defaultSearchMode: search.mode,
      statsEntries: stats.totalEntries,
      softDeleteHidden: true,
      unsupportedHybridRejected: true,
      operationScopedIdempotency: true,
      backendMode: backendPath ? 'isolated-local-backend' : 'configured-url',
    }) + '\n');
  } finally {
    for (const id of savedIds) await client.delete(id).catch(() => undefined);
  }
} finally {
  if (backendProcess && backendProcess.exitCode === null) {
    backendProcess.kill('SIGTERM');
    await Promise.race([
      new Promise((resolve) => backendProcess.once('exit', resolve)),
      new Promise((resolve) => setTimeout(resolve, 3_000)),
    ]);
    if (backendProcess.exitCode === null) backendProcess.kill('SIGKILL');
  }
  if (temporaryDirectory) {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}
