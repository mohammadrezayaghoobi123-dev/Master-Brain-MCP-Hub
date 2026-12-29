import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AutoMemoryMiddleware } from '../src/middleware/auto-memory.js';
import { createDedupStore } from '../src/lib/dedup-store.js';
import { contentHash } from '../src/lib/hash.js';
import { getBrainClient, _resetBrainClientForTests } from '../src/brain/client.js';
import { runReconcileCli } from '../src/cli/dedup-reconcile.js';

const baseUrl = process.env.BRAIN_AUTO_MEMORY_E2E_URL;
const token = process.env.BRAIN_AUTO_MEMORY_E2E_TOKEN;
const orgId = process.env.BRAIN_AUTO_MEMORY_E2E_ORG_ID;
const projectId = process.env.BRAIN_AUTO_MEMORY_E2E_PROJECT_ID;
const required = process.env.BRAIN_AUTO_MEMORY_E2E_REQUIRED === 'true';

if (required && (!baseUrl || !token || !orgId || !projectId)) {
  throw new Error('Auto-Memory E2E requires Backend URL, token, org ID, and project ID');
}

const enabled = Boolean(baseUrl && token && orgId && projectId);

describe.skipIf(!enabled)('Auto-Memory to Backend lost-acknowledgement recovery', () => {
  const previous = {
    url: process.env.BRAIN_API_URL,
    key: process.env.BRAIN_API_KEY,
  };
  let originalFetch: typeof global.fetch | undefined;
  let middleware: AutoMemoryMiddleware | undefined;
  let restarted: AutoMemoryMiddleware | undefined;
  let store: ReturnType<typeof createDedupStore> | undefined;
  let recoveredStore: ReturnType<typeof createDedupStore> | undefined;
  let directory: string | undefined;

  afterEach(() => {
    if (originalFetch) global.fetch = originalFetch;
    restarted?.close();
    middleware?.close();
    store?.close();
    recoveredStore?.close();
    _resetBrainClientForTests();
    if (previous.url === undefined) delete process.env.BRAIN_API_URL;
    else process.env.BRAIN_API_URL = previous.url;
    if (previous.key === undefined) delete process.env.BRAIN_API_KEY;
    else process.env.BRAIN_API_KEY = previous.key;
    if (directory) rmSync(directory, { recursive: true, force: true });
    originalFetch = undefined;
    middleware = undefined;
    restarted = undefined;
    store = undefined;
    recoveredStore = undefined;
    directory = undefined;
  });

  it('recovers the exact committed Backend receipt after the POST acknowledgement is lost and the process restarts', async () => {
    process.env.BRAIN_API_URL = baseUrl!;
    process.env.BRAIN_API_KEY = token!;
    _resetBrainClientForTests();

    directory = mkdtempSync(join(tmpdir(), 'auto-memory-lost-ack-'));
    const dbPath = join(directory, 'dedup.sqlite');
    store = createDedupStore(dbPath, { requireSqlite: true, requireTenantBinding: true });
    expect(store.backend).toBe('sqlite');

    const client = getBrainClient();
    await expect(client.identity()).resolves.toMatchObject({
      identityVersion: 1,
      orgId,
      projectId,
      role: 'service',
    });

    const marker = `auto-memory-lost-ack-${randomUUID()}`;
    const request = `${marker}-request`;
    const responseText = `${marker}-response`;
    const expectedHash = contentHash(request + '\n---\n' + responseText);
    const analysis = {
      isImportant: true,
      type: 'decision' as const,
      summary: marker,
      tags: ['auto-memory', 'lost-ack-recovery'],
      confidence: 1,
      context: 'End-to-end lost acknowledgement recovery against the pinned Backend',
    };

    let capturedOperationId: string | null = null;
    let injectedLoss = false;
    originalFetch = global.fetch;
    global.fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/brain/entries' && init?.method === 'POST' && !injectedLoss) {
        const response = await originalFetch!(input, init);
        expect(response.status).toBe(201);
        // Drain a clone so the Backend response has been produced after commit,
        // then discard only the caller's acknowledgement.
        await response.clone().text();
        capturedOperationId = new Headers(init.headers).get('Idempotency-Key');
        injectedLoss = true;
        const cause = Object.assign(new Error('simulated socket reset after remote commit'), { code: 'ECONNRESET' });
        throw Object.assign(new Error('simulated lost HTTP acknowledgement'), { cause });
      }
      return originalFetch!(input, init);
    };

    middleware = new AutoMemoryMiddleware({ enabled: true }, store);
    vi.spyOn(middleware as unknown as { analyzeImportance: (request: string, response: string) => Promise<typeof analysis> }, 'analyzeImportance').mockResolvedValue(analysis);

    await expect(middleware.processInteraction(request, responseText, {
      tool: 'manual',
      project: 'master-brain-auto-memory-e2e',
      session_id: marker,
    })).rejects.toMatchObject({ code: 'BRAIN_UNREACHABLE' });

    expect(injectedLoss).toBe(true);
    expect(capturedOperationId).toMatch(/^auto-memory-[0-9a-f]{64}$/);
    const quarantined = store.listUnknown(10);
    expect(quarantined).toHaveLength(1);
    expect(quarantined[0]).toMatchObject({ operationId: capturedOperationId });
    expect(store.status(expectedHash)).toBe('unknown');

    // Simulate process restart: discard the middleware/store handles and reopen
    // the same on-disk database before querying the Backend receipt.
    middleware.close();
    middleware = undefined;
    store = undefined;
    const childScript = [
      "import { createDedupStore } from './src/lib/dedup-store.ts';",
      "import { runReconcileCli } from './src/cli/dedup-reconcile.ts';",
      "const [dbPath, operationId] = process.argv.slice(1);",
      "const store = createDedupStore(dbPath, { requireSqlite: true, requireTenantBinding: true });",
      "try { process.exitCode = await runReconcileCli(['--yes', '--operation-id', operationId], { store, operator: 'ci-auto-memory-e2e', minAgeMs: 0 }); }",
      "finally { store.close(); }",
    ].join('\n');
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', childScript, dbPath, capturedOperationId!],
      {
        cwd: process.cwd(),
        env: { ...process.env, BRAIN_API_URL: baseUrl!, BRAIN_API_KEY: token! },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let childOutput = '';
    let childErrors = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { childOutput += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { childErrors += chunk; });
    const childExitCode = await new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve(code ?? -1));
    });
    expect(childExitCode, childErrors + childOutput).toBe(0);
    expect(childOutput).toContain('verified Backend receipt');

    // Verify the independently restarted process durably reconciled the exact claim.
    recoveredStore = createDedupStore(dbPath, { requireSqlite: true, requireTenantBinding: true });
    const recoveredIdentity = await client.identity();
    recoveredStore.bindTenant(recoveredIdentity.orgId, recoveredIdentity.projectId);
    expect(recoveredStore.status(expectedHash)).toBe('committed');
    expect(recoveredStore.unknownStats().count).toBe(0);
    expect(recoveredStore.listResolutions()).toMatchObject([{
      outcome: 'stored',
      operator: 'ci-auto-memory-e2e',
    }]);

    // A fresh middleware instance must recognize the recovered local commit
    // and must not issue a second POST for the same interaction.
    restarted = new AutoMemoryMiddleware({ enabled: true }, recoveredStore);
    recoveredStore = undefined;
    const analysisSpy = vi.spyOn(restarted as unknown as { analyzeImportance: (request: string, response: string) => Promise<typeof analysis> }, 'analyzeImportance');
    await expect(restarted.processInteraction(request, responseText, {
      tool: 'manual',
      project: 'master-brain-auto-memory-e2e',
      session_id: marker,
    })).resolves.toMatchObject({ saved: false, reason: 'duplicate' });
    expect(analysisSpy).not.toHaveBeenCalled();

    const persisted = await client.recent(50);
    expect(persisted.filter((entry) => entry.content === marker)).toHaveLength(1);
    expect(capturedOperationId).toBeTruthy();
    await expect(client.resolveOperation(capturedOperationId!)).resolves.toMatchObject({
      found: true,
      entry: { metadata: { contentHash: expectedHash } },
    });
  });
  it('uses an atomic Backend fence before retrying an ambiguous write with no receipt', async () => {
    process.env.BRAIN_API_URL = baseUrl!;
    process.env.BRAIN_API_KEY = token!;
    _resetBrainClientForTests();

    directory = mkdtempSync(join(tmpdir(), 'auto-memory-negative-fence-'));
    const dbPath = join(directory, 'dedup.sqlite');
    store = createDedupStore(dbPath, { requireSqlite: true, requireTenantBinding: true });
    const client = getBrainClient();
    const identity = await client.identity();
    expect(identity).toMatchObject({ orgId, projectId, role: 'service' });

    const marker = `auto-memory-negative-fence-${randomUUID()}`;
    const request = `${marker}-request`;
    const responseText = `${marker}-response`;
    const expectedHash = contentHash(request + '\n---\n' + responseText);
    const analysis = {
      isImportant: true,
      type: 'decision' as const,
      summary: marker,
      tags: ['auto-memory', 'negative-fence-recovery'],
      confidence: 1,
      context: 'End-to-end negative terminalization and safe retry',
    };

    const operationIds: string[] = [];
    originalFetch = global.fetch;
    global.fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/brain/entries' && init?.method === 'POST') {
        const id = new Headers(init.headers).get('Idempotency-Key');
        if (id) operationIds.push(id);
        if (operationIds.length === 1) {
          // The transport outcome is ambiguous to the caller, while this test
          // deliberately withholds the request from Backend: no receipt exists.
          const cause = Object.assign(new Error('simulated reset before remote dispatch'), { code: 'ECONNRESET' });
          throw Object.assign(new Error('simulated ambiguous write outcome'), { cause });
        }
      }
      return originalFetch!(input, init);
    };

    middleware = new AutoMemoryMiddleware({ enabled: true }, store);
    vi.spyOn(middleware as unknown as { analyzeImportance: (request: string, response: string) => Promise<typeof analysis> }, 'analyzeImportance').mockResolvedValue(analysis);
    await expect(middleware.processInteraction(request, responseText, {
      tool: 'manual',
      project: 'master-brain-auto-memory-e2e',
      session_id: marker,
    })).rejects.toMatchObject({ code: 'BRAIN_UNREACHABLE' });

    expect(operationIds).toHaveLength(1);
    expect(operationIds[0]).toMatch(/^auto-memory-[0-9a-f]{64}$/);
    expect(store.status(expectedHash)).toBe('unknown');
    expect(store.listUnknown(10)).toMatchObject([{ operationId: operationIds[0] }]);

    middleware.close();
    middleware = undefined;
    store = undefined;

    const childScript = [
      "import { createDedupStore } from './src/lib/dedup-store.ts';",
      "import { runReconcileCli } from './src/cli/dedup-reconcile.ts';",
      "const [dbPath, operationId] = process.argv.slice(1);",
      "const store = createDedupStore(dbPath, { requireSqlite: true, requireTenantBinding: true });",
      "const now = Date.now() + 10 * 60 * 1000;",
      "try { process.exitCode = await runReconcileCli(['--yes', '--operation-id', operationId], { store, operator: 'ci-auto-memory-negative-e2e', minAgeMs: 0, now }); }",
      "finally { store.close(); }",
    ].join('\n');
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', childScript, dbPath, operationIds[0]],
      {
        cwd: process.cwd(),
        env: { ...process.env, BRAIN_API_URL: baseUrl!, BRAIN_API_KEY: token! },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let childOutput = '';
    let childErrors = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { childOutput += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { childErrors += chunk; });
    const childExitCode = await new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve(code ?? -1));
    });
    expect(childExitCode, childErrors + childOutput).toBe(0);
    expect(childOutput).toContain('Backend fence');

    recoveredStore = createDedupStore(dbPath, { requireSqlite: true, requireTenantBinding: true });
    recoveredStore.bindTenant(identity.orgId, identity.projectId);
    expect(recoveredStore.status(expectedHash)).toBeNull();
    expect(recoveredStore.unknownStats().count).toBe(0);
    expect(recoveredStore.listResolutions()).toMatchObject([{
      outcome: 'not_stored',
      operator: 'ci-auto-memory-negative-e2e',
      backendOperationId: operationIds[0],
    }]);
    const oldFence = recoveredStore.listResolutions()[0];
    expect(oldFence.backendFenceId).toBeTruthy();

    restarted = new AutoMemoryMiddleware({ enabled: true }, recoveredStore);
    recoveredStore = undefined;
    vi.spyOn(restarted as unknown as { analyzeImportance: (request: string, response: string) => Promise<typeof analysis> }, 'analyzeImportance').mockResolvedValue(analysis);
    await expect(restarted.processInteraction(request, responseText, {
      tool: 'manual',
      project: 'master-brain-auto-memory-e2e',
      session_id: marker,
    })).resolves.toMatchObject({ saved: true });

    expect(operationIds).toHaveLength(2);
    expect(operationIds[1]).toMatch(/^auto-memory-[0-9a-f]{64}$/);
    expect(operationIds[1]).not.toBe(operationIds[0]);
    const persisted = await client.recent(50);
    expect(persisted.filter((entry) => entry.content === marker)).toHaveLength(1);
    await expect(client.save({
      type: 'decision',
      content: marker,
      tags: ['auto-memory', 'negative-fence-recovery'],
      source: { tool: 'manual', project: 'master-brain-auto-memory-e2e' },
      metadata: { contentHash: expectedHash },
    }, operationIds[0])).rejects.toMatchObject({ code: 'BRAIN_HTTP_ERROR' });
  });

});
