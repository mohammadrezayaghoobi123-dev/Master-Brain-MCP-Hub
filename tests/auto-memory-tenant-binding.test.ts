import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { _resetBrainClientForTests } from '../src/brain/client.js';
import { AutoMemoryMiddleware } from '../src/middleware/auto-memory.js';
import { createDedupStore } from '../src/lib/dedup-store.js';
import { autoMemoryOperationId } from '../src/lib/hash.js';

const require = createRequire(import.meta.url);
const RealDatabase = require('better-sqlite3') as new (path: string) => {
  prepare(sql: string): {
    run(...params: unknown[]): { changes: number };
    get(...params: unknown[]): unknown;
  };
  exec(sql: string): void;
  close(): void;
};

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
  it('prevents direct SQL mutation or deletion of the persistent tenant binding', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-auto-memory-scope-immutable-'));
    const dbPath = join(dir, 'dedup.sqlite');
    const store = createDedupStore(dbPath, { requireSqlite: true });
    let raw: InstanceType<typeof RealDatabase> | undefined;
    try {
      store.bindTenant(identity.orgId, identity.projectId);
      raw = new RealDatabase(dbPath);
      expect(() => raw!.prepare(
        'UPDATE dedup_scope SET project_id = ? WHERE singleton = 1'
      ).run('rewritten-project')).toThrow(/dedup tenant binding is immutable/);
      expect(() => raw!.prepare(
        'DELETE FROM dedup_scope WHERE singleton = 1'
      ).run()).toThrow(/dedup tenant binding is immutable/);
      expect(() => store.bindTenant(identity.orgId, identity.projectId)).not.toThrow();
      expect(() => store.bindTenant(identity.orgId, 'different-project'))
        .toThrow(/tenant identity mismatch/);
    } finally {
      raw?.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses automatic adoption of a legacy UNKNOWN quarantine and preserves it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-auto-memory-legacy-unknown-'));
    const dbPath = join(dir, 'dedup.sqlite');
    const legacy = createDedupStore(dbPath, { requireSqlite: true });
    const hash = 'b'.repeat(64);
    try {
      const owner = legacy.claim(hash, 5);
      expect(owner).toBeTruthy();
      expect(legacy.markUnknown(hash, owner as string)).toBe(true);
    } finally {
      legacy.close();
    }

    const reopened = createDedupStore(dbPath, { requireSqlite: true });
    try {
      expect(() => reopened.bindTenant(identity.orgId, identity.projectId))
        .toThrow(/legacy persistent state has no tenant binding/);
      expect(reopened.status(hash)).toBe('unknown');
      expect(reopened.unknownStats().count).toBe(1);
    } finally {
      reopened.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses automatic adoption when an expired legacy row still has an operator audit record', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-auto-memory-legacy-audit-'));
    const dbPath = join(dir, 'dedup.sqlite');
    const legacy = createDedupStore(dbPath, { requireSqlite: true });
    const hash = 'c'.repeat(64);
    try {
      const owner = legacy.claim(hash, 5);
      expect(owner).toBeTruthy();
      expect(legacy.markUnknown(hash, owner as string)).toBe(true);
      const operationId = autoMemoryOperationId(owner as string);
      expect(legacy.reconcileUnknown(operationId, {
        operationId,
        found: true,
        contentHash: hash,
      }, {
        operator: 'tenant-binding-migration-test',
        minAgeMs: 0,
        ttlMinutes: 1,
      })).toMatchObject({ ok: true, outcome: 'stored' });
    } finally {
      legacy.close();
    }

    const raw = new RealDatabase(dbPath);
    try {
      raw.prepare('UPDATE content_hashes SET expires_at = 0 WHERE hash = ?').run(hash);
    } finally {
      raw.close();
    }

    const reopened = createDedupStore(dbPath, { requireSqlite: true });
    try {
      expect(() => reopened.bindTenant(identity.orgId, identity.projectId))
        .toThrow(/legacy persistent state has no tenant binding/);
      expect(reopened.status(hash)).toBeNull();
      expect(reopened.listResolutions()).toHaveLength(1);
    } finally {
      reopened.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not purge persistent SQLite rows before authenticated tenant binding', () => {
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-auto-memory-unbound-maintenance-'));
    const dbPath = join(dir, 'dedup.sqlite');
    const store = createDedupStore(dbPath, { requireSqlite: true });
    const hash = 'd'.repeat(64);
    let raw: InstanceType<typeof RealDatabase> | undefined;
    let middleware: AutoMemoryMiddleware | undefined;

    try {
      store.add(hash, 30);
      raw = new RealDatabase(dbPath);
      raw.prepare('UPDATE content_hashes SET expires_at = 0 WHERE hash = ?').run(hash);

      middleware = new AutoMemoryMiddleware({ enabled: true }, store);
      vi.advanceTimersByTime(5 * 60_000);

      const row = raw.prepare('SELECT hash FROM content_hashes WHERE hash = ?').get(hash);
      expect(row).toBeTruthy();
    } finally {
      middleware?.close();
      raw?.close();
      if (!middleware) store.close();
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not expose persistent dedup metrics before authenticated tenant binding', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-auto-memory-unverified-status-'));
    const store = createDedupStore(join(dir, 'dedup.sqlite'), { requireSqlite: true });
    const size = vi.spyOn(store, 'size');
    const unknownStats = vi.spyOn(store, 'unknownStats');
    const middleware = new AutoMemoryMiddleware({ enabled: true }, store);

    try {
      const status = middleware.getStatus();
      expect(status.dedupScopeVerified).toBe(false);
      expect(status.dedupSize).toBeNull();
      expect(status.unknownClaims).toBeNull();
      expect(size).not.toHaveBeenCalled();
      expect(unknownStats).not.toHaveBeenCalled();
    } finally {
      middleware.close();
      vi.restoreAllMocks();
      rmSync(dir, { recursive: true, force: true });
    }
  });

});
