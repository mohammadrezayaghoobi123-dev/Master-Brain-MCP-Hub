import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { _resetBrainClientForTests } from '../src/brain/client.js';
import { AutoMemoryMiddleware } from '../src/middleware/auto-memory.js';
import { createDedupStore } from '../src/lib/dedup-store.js';

const previous = {
  url: process.env.BRAIN_API_URL,
  key: process.env.BRAIN_API_KEY,
};

afterEach(() => {
  _resetBrainClientForTests();
  if (previous.url === undefined) delete process.env.BRAIN_API_URL;
  else process.env.BRAIN_API_URL = previous.url;
  if (previous.key === undefined) delete process.env.BRAIN_API_KEY;
  else process.env.BRAIN_API_KEY = previous.key;
  vi.restoreAllMocks();
});

const identity = {
  identityVersion: 1,
  orgId: 'org-persistent-test',
  projectId: 'project-persistent-test',
  role: 'service',
};

const analysis = {
  isImportant: true,
  type: 'decision' as const,
  summary: 'A durable decision for tenant binding',
  tags: ['tenant-binding'],
  confidence: 1,
};

function response(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

describe('Auto-Memory persistent dedup tenant binding', () => {
  it('authenticates and binds SQLite dedup state before the first analysis or Brain write', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-auto-memory-scope-'));
    const dbPath = join(dir, 'dedup.sqlite');
    const store = createDedupStore(dbPath);
    expect(store.backend).toBe('sqlite');
    process.env.BRAIN_API_URL = 'http://localhost:3001';
    process.env.BRAIN_API_KEY = 'test-service-token';
    _resetBrainClientForTests();

    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(200, identity))
      .mockResolvedValueOnce(response(201, {
        id: '123e4567-e89b-42d3-a456-426614174000',
        type: 'decision',
        content: analysis.summary,
        tags: analysis.tags,
        timestamp: '2026-12-21T00:00:00.000Z',
        source: { tool: 'auto-memory' },
      }));
    global.fetch = fetchMock as unknown as typeof fetch;
    const middleware = new AutoMemoryMiddleware({ enabled: true }, store);
    vi.spyOn(middleware as any, 'analyzeImportance').mockResolvedValue(analysis);

    try {
      await expect(middleware.processInteraction('tenant request', 'tenant response', {
        tool: 'manual',
        session_id: 'tenant-session',
      })).resolves.toMatchObject({ saved: true });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:3001/api/brain/identity');
      expect(fetchMock.mock.calls[1][0]).toBe('http://localhost:3001/api/brain/entries');
    } finally {
      middleware.close();
    }

    const reopened = createDedupStore(dbPath);
    try {
      expect(() => reopened.bindTenant(identity.orgId, identity.projectId)).not.toThrow();
      expect(() => reopened.bindTenant('different-org', 'different-project'))
        .toThrow(/tenant identity mismatch/);
    } finally {
      reopened.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses legacy unscoped SQLite rows before analysis and before dispatch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-auto-memory-legacy-'));
    const dbPath = join(dir, 'dedup.sqlite');
    const legacy = createDedupStore(dbPath);
    expect(legacy.backend).toBe('sqlite');
    legacy.add('legacy-unscoped-hash', 30);
    legacy.close();

    const store = createDedupStore(dbPath);
    process.env.BRAIN_API_URL = 'http://localhost:3001';
    process.env.BRAIN_API_KEY = 'test-service-token';
    _resetBrainClientForTests();
    const fetchMock = vi.fn().mockResolvedValueOnce(response(200, identity));
    global.fetch = fetchMock as unknown as typeof fetch;
    const middleware = new AutoMemoryMiddleware({ enabled: true }, store);
    const analyze = vi.spyOn(middleware as any, 'analyzeImportance').mockResolvedValue(analysis);

    try {
      await expect(middleware.processInteraction('legacy request', 'legacy response', {
        tool: 'manual',
      })).rejects.toThrow(/legacy persistent state has no tenant binding/);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(analyze).not.toHaveBeenCalled();
      expect(store.has('legacy-unscoped-hash')).toBe(true);
    } finally {
      middleware.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
