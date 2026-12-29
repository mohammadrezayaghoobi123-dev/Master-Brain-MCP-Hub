// Operator resolution of quarantined (UNKNOWN) writes: store semantics, audit trail, CLI, and the
// quarantine log line. Every store behavior runs against BOTH the in-memory and SQLite backends.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
import { createDedupStore, createMemoryDedupStore, type DedupStore } from '../src/lib/dedup-store.js';
import { runCli, runResolveCli, EXIT_CONFIRM, EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from '../src/cli/dedup-admin.js';
import { AutoMemoryMiddleware } from '../src/middleware/auto-memory.js';
import { _resetBrainClientForTests } from '../src/brain/client.js';
import { autoMemoryOperationId } from '../src/lib/hash.js';
import { runReconcileCli } from '../src/cli/dedup-reconcile.js';

const hex = (n: number, lead = 'ab12cd34'): string => lead + n.toString(16).padStart(64 - lead.length, '0');
const MIN = 60_000;

/** Quarantine `hash` exactly as the middleware does: claim, then markUnknown. Returns the owner token. */
function quarantine(store: DedupStore, hash: string): string {
  const token = store.claim(hash, 5);
  if (token === null) throw new Error('claim unexpectedly blocked');
  if (!store.markUnknown(hash, token)) throw new Error('markUnknown unexpectedly failed');
  return token;
}

const backends: Array<{ name: string; open: (dir: string) => DedupStore }> = [
  { name: 'memory', open: () => createMemoryDedupStore() },
  { name: 'sqlite', open: (dir) => createDedupStore(join(dir, 'dedup.sqlite'), { requireSqlite: true }) },
];

for (const backend of backends) {
  describe(`operator resolution — ${backend.name} store`, () => {
    let dir: string;
    let store: DedupStore;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'dedup-op-'));
      store = backend.open(dir);
    });

    afterEach(() => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it('lists only UNKNOWN rows as 12-character prefixes', () => {
      const ownerOne = quarantine(store, hex(1));
      const ownerTwo = quarantine(store, hex(2));
      store.claim(hex(3), 5); // pending: must not be listed
      const committedToken = store.claim(hex(4), 5) as string;
      store.markUnknown(hex(4), committedToken);
      store.commit(hex(4), committedToken, 30); // committed: must not be listed

      const listed = store.listUnknown();
      expect(listed).toHaveLength(2);
      for (const row of listed) expect(row.hashPrefix).toHaveLength(12);
      expect(listed.map((row) => row.hashPrefix).sort()).toEqual([hex(1).slice(0, 12), hex(2).slice(0, 12)]);
      expect(listed.map((row) => row.operationId).sort()).toEqual([
        autoMemoryOperationId(ownerOne),
        autoMemoryOperationId(ownerTwo),
      ].sort());
      expect(listed.map((row) => row.operationId)).not.toContain(ownerOne);
      expect(listed.map((row) => row.operationId)).not.toContain(ownerTwo);
    });

    it('keeps the in-flight deadline guard for positive stored resolution', () => {
      const now = 1_700_000_000_000;
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      try {
        const hash = hex(101);
        const token = store.claim(hash, 5);
        expect(token).not.toBeNull();
        expect((store as any).markUnknown(hash, token, 120_000)).toBe(true);

        expect(store.resolveUnknown(hash, {
          outcome: 'stored',
          operator: 'ops',
          minAgeMs: 0,
          now: now + 119_999,
        })).toEqual({ ok: false, reason: 'in_flight' });
        expect(store.status(hash)).toBe('unknown');

        expect(store.resolveUnknown(hash, {
          outcome: 'stored',
          operator: 'ops',
          minAgeMs: 0,
          now: now + 120_000,
        })).toMatchObject({ ok: true, hashPrefix: hash.slice(0, 12), outcome: 'stored' });
      } finally {
        clock.mockRestore();
      }
    });

    it('rejects invalid in-flight budgets without changing the pending claim', () => {
      const hash = hex(102);
      const token = store.claim(hash, 5);
      expect(token).not.toBeNull();

      expect(() => (store as any).markUnknown(hash, token, 0)).toThrow(/inFlightBudgetMs must be a positive finite number/);
      expect(store.status(hash)).toBe('pending');
      expect((store as any).markUnknown(hash, token, 1_000)).toBe(true);
      expect(store.status(hash)).toBe('unknown');
    });

    it('refuses NOT_STORED without Backend terminalization proof and preserves the quarantine', () => {
      const token = quarantine(store, hex(10));
      const result = store.resolveUnknown(hex(10).slice(0, 16), {
        outcome: 'not_stored',
        operator: 'alice',
        minAgeMs: 0,
        note: 'checked backend: absent',
      });
      expect(result).toEqual({ ok: false, reason: 'terminalization_required' });
      expect(store.status(hex(10))).toBe('unknown');
      expect(store.unknownStats().count).toBe(1);
      expect(store.listResolutions()).toHaveLength(0);
      // The exact in-flight owner may still commit after its own successful Backend response.
      expect(store.claim(hex(10), 5)).toBeNull();
    });

    it('stored commits the entry: it stays blocked and is no longer quarantined', () => {
      quarantine(store, hex(11));
      const result = store.resolveUnknown(hex(11).slice(0, 10), {
        outcome: 'stored',
        operator: 'bob',
        minAgeMs: 0,
        ttlMinutes: 30,
      });
      expect(result).toMatchObject({ ok: true, outcome: 'stored' });
      expect(store.status(hex(11))).toBe('committed');
      expect(store.unknownStats().count).toBe(0);
      expect(store.claim(hex(11), 5)).toBeNull();
    });

    it('rejects invalid runtime resolution options without changing UNKNOWN or writing audit', () => {
      quarantine(store, hex(22));

      expect(() => store.resolveUnknown(hex(22), {
        outcome: 'erase',
        operator: 'operator',
        minAgeMs: 0,
      } as never)).toThrow(/outcome must be not_stored or stored/);

      expect(() => store.resolveUnknown(hex(22), {
        outcome: 'not_stored',
        operator: 'operator',
        minAgeMs: -1,
      })).toThrow(/minAgeMs must be a non-negative safe integer/);

      expect(() => store.resolveUnknown(hex(22), {
        outcome: 'not_stored',
        operator: 'operator',
        minAgeMs: 0,
        now: Number.NaN,
      })).toThrow(/now must be a safe integer timestamp/);

      const unknownSince = store.listUnknown().find((entry) => entry.hashPrefix === hex(22).slice(0, 12))?.unknownSince;
      expect(unknownSince).not.toBeNull();
      expect(() => store.resolveUnknown(hex(22), {
        outcome: 'stored',
        operator: 'operator',
        minAgeMs: MIN,
        ttlMinutes: -1,
        now: unknownSince as number,
      })).toThrow(/ttlMinutes must be a positive finite number/);

      expect(store.status(hex(22))).toBe('unknown');
      expect(store.listResolutions()).toHaveLength(0);
    });

    it('never touches pending or committed rows', () => {
      const pendingToken = store.claim(hex(20), 5) as string;
      const committedToken = quarantine(store, hex(21));
      store.commit(hex(21), committedToken, 30);

      for (const hash of [hex(20), hex(21)]) {
        for (const outcome of ['not_stored', 'stored'] as const) {
          expect(store.resolveUnknown(hash.slice(0, 12), { outcome, operator: 'x', minAgeMs: 0 })).toEqual({
            ok: false,
            reason: 'not_found',
          });
        }
      }
      expect(store.status(hex(20))).toBe('pending');
      expect(store.status(hex(21))).toBe('committed');
      expect(store.markUnknown(hex(20), pendingToken)).toBe(true); // the owner is unaffected
      expect(store.listResolutions()).toHaveLength(0);
    });

    it.each([[''], ['abc'], ['zzzzzzzz'], ['ab12cd3%'], ['ab12cd3_'], ["'; DROP TABLE content_hashes;--"], ['a'.repeat(65)]])(
      'rejects the invalid prefix %s without changing anything',
      (prefix) => {
        quarantine(store, hex(30));
        expect(store.resolveUnknown(prefix, { outcome: 'not_stored', operator: 'x', minAgeMs: 0 })).toEqual({
          ok: false,
          reason: 'invalid_prefix',
        });
        expect(store.status(hex(30))).toBe('unknown');
        expect(store.listResolutions()).toHaveLength(0);
      }
    );

    it('refuses an ambiguous prefix and resolves nothing', () => {
      quarantine(store, hex(40));
      quarantine(store, hex(41));
      expect(store.resolveUnknown('ab12cd34', { outcome: 'not_stored', operator: 'x', minAgeMs: 0 })).toEqual({
        ok: false,
        reason: 'ambiguous',
      });
      expect(store.unknownStats().count).toBe(2);
      expect(store.listResolutions()).toHaveLength(0);
    });

    it('keeps the minimum-age guard for positive stored resolution', () => {
      quarantine(store, hex(50));
      const since = store.listUnknown()[0].unknownSince as number;
      const tooSoon = store.resolveUnknown(hex(50), {
        outcome: 'stored',
        operator: 'x',
        minAgeMs: 10 * MIN,
        now: since + 9 * MIN,
      });
      expect(tooSoon).toEqual({ ok: false, reason: 'too_recent' });
      expect(store.status(hex(50))).toBe('unknown');

      const old = store.resolveUnknown(hex(50), {
        outcome: 'stored',
        operator: 'x',
        minAgeMs: 10 * MIN,
        now: since + 10 * MIN,
      });
      expect(old).toMatchObject({ ok: true, outcome: 'stored' });
      expect(store.status(hex(50))).toBe('committed');
    });

    it('a refused NOT_STORED attempt leaves UNKNOWN available for a later positive receipt', () => {
      quarantine(store, hex(60));
      const first = store.resolveUnknown(hex(60), { outcome: 'not_stored', operator: 'x', minAgeMs: 0 });
      expect(first).toEqual({ ok: false, reason: 'terminalization_required' });
      expect(store.status(hex(60))).toBe('unknown');
      const second = store.resolveUnknown(hex(60), { outcome: 'stored', operator: 'y', minAgeMs: 0 });
      expect(second).toMatchObject({ ok: true, outcome: 'stored' });
      expect(store.listResolutions()).toHaveLength(1);
    });

    it('bounds and sanitises audit fields (no control characters, length limits)', () => {
      quarantine(store, hex(70));
      store.resolveUnknown(hex(70), {
        outcome: 'stored',
        operator: `ev\nil\u0007${'o'.repeat(100)}`,
        minAgeMs: 0,
        note: `line1\nline2\r\n\u001b[31m${'n'.repeat(500)}`,
      });
      const [record] = store.listResolutions();
      expect(record.operator).not.toMatch(/[\u0000-\u001f\u007f]/);
      expect(record.operator.length).toBeLessThanOrEqual(64);
      expect(record.note).not.toMatch(/[\u0000-\u001f\u007f]/);
      expect((record.note as string).length).toBeLessThanOrEqual(200);
    });

    it('never exposes a full hash or an owner token through the operator surface', () => {
      const token = quarantine(store, hex(80));
      store.resolveUnknown(hex(80), { outcome: 'stored', operator: 'x', minAgeMs: 0 });
      const dump = JSON.stringify([store.listUnknown(), store.listResolutions()]);
      expect(dump).not.toContain(hex(80));
      expect(dump).not.toContain(token);
    });
  });
}

describe('operator resolution — SQLite durability', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dedup-op-dur-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('persists the per-write in-flight deadline across a SQLite restart', () => {
    const path = join(dir, 'dedup.sqlite');
    const now = 1_700_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    let first: DedupStore | undefined;
    let reopened: DedupStore | undefined;
    try {
      first = createDedupStore(path, { requireSqlite: true });
      const hash = hex(94);
      const token = first.claim(hash, 5);
      expect(token).not.toBeNull();
      expect((first as any).markUnknown(hash, token, 90_000)).toBe(true);
      first.close();
      first = undefined;

      reopened = createDedupStore(path, { requireSqlite: true });
      expect(reopened.resolveUnknown(hash, {
        outcome: 'stored',
        operator: 'ops',
        minAgeMs: 0,
        now: now + 89_999,
      })).toEqual({ ok: false, reason: 'in_flight' });
      expect(reopened.status(hash)).toBe('unknown');
      expect(reopened.resolveUnknown(hash, {
        outcome: 'stored',
        operator: 'ops',
        minAgeMs: 0,
        now: now + 90_000,
      })).toMatchObject({ ok: true, hashPrefix: hash.slice(0, 12), outcome: 'stored' });
    } finally {
      first?.close();
      reopened?.close();
      clock.mockRestore();
    }
  });

  it('additively opens a pre-deadline SQLite schema and keeps legacy UNKNOWN rows resolvable only after the supplied minimum age', () => {
    const path = join(dir, 'legacy-dedup.sqlite');
    const Database = require('better-sqlite3') as new (filename: string) => {
      exec(sql: string): void;
      close(): void;
    };
    const legacy = new Database(path);
    const hash = hex(95);
    const unknownSince = 1_700_000_000_000;
    try {
      legacy.exec(`
        CREATE TABLE content_hashes (
          hash TEXT PRIMARY KEY,
          expires_at INTEGER NOT NULL,
          state TEXT NOT NULL DEFAULT 'committed',
          owner TEXT,
          unknown_since INTEGER
        );
        INSERT INTO content_hashes(hash, expires_at, state, owner, unknown_since)
        VALUES ('${hash}', ${Number.MAX_SAFE_INTEGER}, 'unknown', 'legacy-owner', ${unknownSince});
      `);
    } finally {
      legacy.close();
    }

    const migrated = createDedupStore(path, { requireSqlite: true });
    try {
      expect(migrated.resolveUnknown(hash, {
        outcome: 'stored',
        operator: 'ops',
        minAgeMs: 1_000,
        now: unknownSince + 999,
      })).toEqual({ ok: false, reason: 'too_recent' });
      expect(migrated.resolveUnknown(hash, {
        outcome: 'stored',
        operator: 'ops',
        minAgeMs: 1_000,
        now: unknownSince + 1_000,
      })).toMatchObject({ ok: true, hashPrefix: hash.slice(0, 12), outcome: 'stored' });
    } finally {
      migrated.close();
    }
  });

  it('survives a restart: unresolved UNKNOWN stays quarantined, resolutions and audit persist', () => {
    const path = join(dir, 'dedup.sqlite');
    let store = createDedupStore(path, { requireSqlite: true });
    quarantine(store, hex(90));
    quarantine(store, hex(91));
    store.resolveUnknown(hex(90), { outcome: 'stored', operator: 'carol', minAgeMs: 0, note: 'verified' });
    store.close();

    store = createDedupStore(path, { requireSqlite: true });
    try {
      expect(store.status(hex(90))).toBe('committed');
      expect(store.status(hex(91))).toBe('unknown');
      expect(store.claim(hex(91), 5)).toBeNull();
      expect(store.listResolutions()).toMatchObject([{ operator: 'carol', outcome: 'stored', note: 'verified' }]);
    } finally {
      store.close();
    }
  });

  it('opens a database created before the audit table existed (additive migration)', () => {
    const path = join(dir, 'dedup.sqlite');
    const first = createDedupStore(path, { requireSqlite: true });
    quarantine(first, hex(92));
    first.close();
    const again = createDedupStore(path, { requireSqlite: true });
    try {
      expect(again.listResolutions()).toEqual([]);
      expect(again.unknownStats().count).toBe(1);
    } finally {
      again.close();
    }
  });

  it('fails closed when a SQLite UNKNOWN row has no quarantine timestamp', () => {
    const path = join(dir, 'dedup.sqlite');
    const first = createDedupStore(path, { requireSqlite: true });
    quarantine(first, hex(93));
    first.close();

    // Simulate a damaged/legacy row. The production schema intentionally allows NULL here.
    const Database = require('better-sqlite3') as new (filename: string) => {
      prepare(sql: string): { run(...params: unknown[]): unknown };
      close(): void;
    };
    const raw = new Database(path);
    try {
      raw.prepare('UPDATE content_hashes SET unknown_since = NULL WHERE hash = ?').run(hex(93));
    } finally {
      raw.close();
    }

    const reopened = createDedupStore(path, { requireSqlite: true });
    try {
      expect(reopened.resolveUnknown(hex(93), {
        outcome: 'not_stored',
        operator: 'ops',
        minAgeMs: 0,
      })).toEqual({ ok: false, reason: 'missing_timestamp' });
      expect(reopened.status(hex(93))).toBe('unknown');
      expect(reopened.listResolutions()).toEqual([]);
    } finally {
      reopened.close();
    }
  });
});


describe('SQLite operator-resolution concurrency and rollback', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dedup-op-atomicity-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('concurrent NOT_STORED attempts both refuse and preserve UNKNOWN', async () => {
    const path = join(dir, 'race.sqlite');
    const hash = hex(110);
    const seed = createDedupStore(path, { requireSqlite: true });
    quarantine(seed, hash);
    seed.close();

    const childScript = [
      "import { createDedupStore } from './src/lib/dedup-store.ts';",
      "const path = process.argv[1];",
      "const prefix = process.argv[2];",
      "const operator = process.argv[3];",
      "const store = createDedupStore(path, { requireSqlite: true });",
      "process.stdout.write('READY\\n');",
      "let input = '';",
      "for await (const chunk of process.stdin) {",
      "  input += chunk.toString();",
      "  if (input.includes('\\n')) break;",
      "}",
      "if (input.trim() !== 'GO') {",
      "  store.close();",
      "  process.exitCode = 2;",
      "} else {",
      "  const result = store.resolveUnknown(prefix, { outcome: 'not_stored', operator, minAgeMs: 0 });",
      "  process.stdout.write('RESULT:' + JSON.stringify(result) + '\\n');",
      "  store.close();",
      "}",
    ].join('\n');

    const startWorker = (operator: string) => {
      const child = spawn(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '-e', childScript, path, hash.slice(0, 24), operator],
        { cwd: process.cwd(), env: process.env, stdio: ['pipe', 'pipe', 'pipe'] }
      );
      let stdout = '';
      let stderr = '';
      let resolveReady!: () => void;
      let rejectReady!: (error: Error) => void;
      let resolveResult!: (value: { ok: boolean; reason?: string }) => void;
      let rejectResult!: (error: Error) => void;
      const readyPromise = new Promise<void>((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
      });
      const resultPromise = new Promise<{ ok: boolean; reason?: string }>((resolve, reject) => {
        resolveResult = resolve;
        rejectResult = reject;
      });

      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        stdout += chunk;
        const lines = stdout.split('\n');
        if (lines.includes('READY')) resolveReady();
        const resultLine = lines.find((line) => line.startsWith('RESULT:'));
        if (resultLine) {
          resolveResult(JSON.parse(resultLine.slice('RESULT:'.length)) as { ok: boolean; reason?: string });
        }
      });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.once('error', (error) => {
        rejectReady(error);
        rejectResult(error);
      });
      child.once('close', (code) => {
        if (code !== 0) {
          const error = new Error('resolution worker failed (' + code + '): ' + stderr);
          rejectReady(error);
          rejectResult(error);
        } else if (!stdout.split('\n').some((line) => line.startsWith('RESULT:'))) {
          rejectResult(new Error('resolution worker exited without a result: ' + stdout));
        }
      });
      return { child, readyPromise, resultPromise };
    };

    const workers = [startWorker('operator-a'), startWorker('operator-b')];
    const timeout = setTimeout(() => {
      for (const worker of workers) worker.child.kill('SIGKILL');
    }, 10_000);

    try {
      await Promise.all(workers.map((worker) => worker.readyPromise));
      for (const worker of workers) worker.child.stdin.write('GO\n');

      const results = await Promise.all(workers.map((worker) => worker.resultPromise));
      expect(results.filter((result) => result.ok)).toHaveLength(0);
      expect(results.filter((result) => !result.ok && result.reason === 'terminalization_required')).toHaveLength(2);

      const verification = createDedupStore(path, { requireSqlite: true });
      try {
        expect(verification.status(hash)).toBe('unknown');
        expect(verification.listResolutions()).toHaveLength(0);
      } finally {
        verification.close();
      }
    } finally {
      clearTimeout(timeout);
      for (const worker of workers) {
        if (worker.child.exitCode === null && !worker.child.killed) worker.child.kill('SIGTERM');
      }
    }
  }, 20_000);

  it('races two independent processes reconciling one operationId and appends exactly one audit', async () => {
    const path = join(dir, 'reconcile-race.sqlite');
    const hash = hex(130);
    const seed = createDedupStore(path, { requireSqlite: true });
    const owner = quarantine(seed, hash);
    const operationId = autoMemoryOperationId(owner);
    seed.close();

    const childScript = [
      "import { createDedupStore } from './src/lib/dedup-store.ts';",
      "const path = process.argv[1];",
      "const hash = process.argv[2];",
      "const operationId = process.argv[3];",
      "const operator = process.argv[4];",
      "const store = createDedupStore(path, { requireSqlite: true });",
      "process.stdout.write('READY\\n');",
      "let input = '';",
      "for await (const chunk of process.stdin) { input += chunk.toString(); if (input.includes('\\n')) break; }",
      "if (input.trim() !== 'GO') { store.close(); process.exitCode = 2; }",
      "else {",
      "  const result = store.reconcileUnknown(operationId, { operationId, found: true, contentHash: hash }, { operator, minAgeMs: 0 });",
      "  process.stdout.write('RESULT:' + JSON.stringify(result) + '\\n');",
      "  store.close();",
      "}",
    ].join('\n');

    const startWorker = (operator: string) => {
      const child = spawn(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '-e', childScript, path, hash, operationId, operator],
        { cwd: process.cwd(), env: process.env, stdio: ['pipe', 'pipe', 'pipe'] }
      );
      let stdout = '';
      let stderr = '';
      let resolveReady!: () => void;
      let rejectReady!: (error: Error) => void;
      let resolveResult!: (value: { ok: boolean; reason?: string }) => void;
      let rejectResult!: (error: Error) => void;
      const readyPromise = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
      const resultPromise = new Promise<{ ok: boolean; reason?: string }>((resolve, reject) => { resolveResult = resolve; rejectResult = reject; });

      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        stdout += chunk;
        const lines = stdout.split('\n');
        if (lines.includes('READY')) resolveReady();
        const resultLine = lines.find((line) => line.startsWith('RESULT:'));
        if (resultLine) resolveResult(JSON.parse(resultLine.slice('RESULT:'.length)) as { ok: boolean; reason?: string });
      });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
      child.once('error', (error) => { rejectReady(error); rejectResult(error); });
      child.once('close', (code) => {
        if (code !== 0) {
          const error = new Error('reconciliation worker failed (' + code + '): ' + stderr);
          rejectReady(error);
          rejectResult(error);
        } else if (!stdout.split('\\n').some((line) => line.startsWith('RESULT:'))) {
          rejectResult(new Error('reconciliation worker exited without a result: ' + stdout));
        }
      });
      return { child, readyPromise, resultPromise };
    };

    const workers = [startWorker('operator-a'), startWorker('operator-b')];
    const timeout = setTimeout(() => { for (const worker of workers) worker.child.kill('SIGKILL'); }, 10_000);
    try {
      await Promise.all(workers.map((worker) => worker.readyPromise));
      for (const worker of workers) worker.child.stdin.write('GO\n');
      const results = await Promise.all(workers.map((worker) => worker.resultPromise));
      expect(results.filter((result) => result.ok)).toHaveLength(1);
      expect(results.filter((result) => !result.ok && result.reason === 'not_found')).toHaveLength(1);

      const verification = createDedupStore(path, { requireSqlite: true });
      try {
        expect(verification.status(hash)).toBe('committed');
        expect(verification.listResolutions()).toHaveLength(1);
        expect(verification.listResolutions()[0]).toMatchObject({
          hashPrefix: hash.slice(0, 12),
          outcome: 'stored',
        });
      } finally {
        verification.close();
      }
    } finally {
      clearTimeout(timeout);
      for (const worker of workers) {
        if (worker.child.exitCode === null && !worker.child.killed) worker.child.kill('SIGTERM');
      }
    }
  }, 20_000);

  it('races two independent processes consuming one terminalization fence and appends exactly one audit', async () => {
    const path = join(dir, 'terminalize-race.sqlite');
    const hash = hex(131);
    const seed = createDedupStore(path, { requireSqlite: true });
    const owner = quarantine(seed, hash);
    const operationId = autoMemoryOperationId(owner);
    seed.close();

    const fenceId = '123e4567-e89b-42d3-a456-426614174000';
    const terminalizedAt = '2026-12-23T12:00:00.000Z';
    const childScript = [
      "import { createDedupStore } from './src/lib/dedup-store.ts';",
      "const [path, operationId, fenceId, terminalizedAt, operator] = process.argv.slice(1);",
      "const store = createDedupStore(path, { requireSqlite: true });",
      "process.stdout.write('READY\\n');",
      "let input = '';",
      "for await (const chunk of process.stdin) { input += chunk.toString(); if (input.includes('\\n')) break; }",
      "if (input.trim() !== 'GO') { store.close(); process.exitCode = 2; }",
      "else {",
      "  const result = store.reconcileUnknown(operationId, { operationId, found: false, terminalized: true, fenceId, terminalizedAt }, { operator, minAgeMs: 0 });",
      "  process.stdout.write('RESULT:' + JSON.stringify(result) + '\\n');",
      "  store.close();",
      "}",
    ].join('\n');

    const startWorker = (operator: string) => {
      const child = spawn(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '-e', childScript, path, operationId, fenceId, terminalizedAt, operator],
        { cwd: process.cwd(), env: process.env, stdio: ['pipe', 'pipe', 'pipe'] },
      );
      let stdout = '';
      let stderr = '';
      let resolveReady!: () => void;
      let rejectReady!: (error: Error) => void;
      let resolveResult!: (value: { ok: boolean; reason?: string; outcome?: string }) => void;
      let rejectResult!: (error: Error) => void;
      const readyPromise = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
      const resultPromise = new Promise<{ ok: boolean; reason?: string; outcome?: string }>((resolve, reject) => { resolveResult = resolve; rejectResult = reject; });
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        stdout += chunk;
        const lines = stdout.split('\n');
        if (lines.includes('READY')) resolveReady();
        const resultLine = lines.find((line) => line.startsWith('RESULT:'));
        if (resultLine) resolveResult(JSON.parse(resultLine.slice('RESULT:'.length)) as { ok: boolean; reason?: string; outcome?: string });
      });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
      child.once('error', (error) => { rejectReady(error); rejectResult(error); });
      child.once('close', (code) => {
        if (code !== 0) {
          const error = new Error('terminalization worker failed (' + code + '): ' + stderr);
          rejectReady(error);
          rejectResult(error);
        } else if (!stdout.split('\n').some((line) => line.startsWith('RESULT:'))) {
          rejectResult(new Error('terminalization worker exited without a result: ' + stdout));
        }
      });
      return { child, readyPromise, resultPromise };
    };

    const workers = [startWorker('operator-a'), startWorker('operator-b')];
    const timeout = setTimeout(() => { for (const worker of workers) worker.child.kill('SIGKILL'); }, 10_000);
    try {
      await Promise.all(workers.map((worker) => worker.readyPromise));
      for (const worker of workers) worker.child.stdin.write('GO\n');
      const results = await Promise.all(workers.map((worker) => worker.resultPromise));
      expect(results.filter((result) => result.ok && result.outcome === 'not_stored')).toHaveLength(1);
      expect(results.filter((result) => !result.ok && result.reason === 'not_found')).toHaveLength(1);

      const verification = createDedupStore(path, { requireSqlite: true });
      try {
        expect(verification.status(hash)).toBeNull();
        expect(verification.listUnknown()).toHaveLength(0);
        expect(verification.listResolutions()).toMatchObject([{
          hashPrefix: hash.slice(0, 12),
          outcome: 'not_stored',
          backendOperationId: operationId,
          backendFenceId: fenceId,
          backendTerminalizedAt: terminalizedAt,
        }]);
      } finally {
        verification.close();
      }
    } finally {
      clearTimeout(timeout);
      for (const worker of workers) {
        if (worker.child.exitCode === null && !worker.child.killed) worker.child.kill('SIGTERM');
      }
    }
  }, 20_000);

  it.each(['stored'] as const)(
    'rolls back the UNKNOWN state mutation when the audit INSERT fails (%s)',
    (outcome) => {
      const path = join(dir, 'rollback-' + outcome + '.sqlite');
      const hash = hex(outcome === 'stored' ? 112 : 111);
      const store = createDedupStore(path, { requireSqlite: true });
      quarantine(store, hash);

      const Database = require('better-sqlite3') as new (filename: string) => {
        exec(sql: string): void;
        close(): void;
      };
      const raw = new Database(path);
      try {
        raw.exec("CREATE TRIGGER fail_unknown_audit_insert BEFORE INSERT ON unknown_resolutions BEGIN SELECT RAISE(ABORT, 'injected audit insert failure'); END;");
      } finally {
        raw.close();
      }

      try {
        expect(() => store.resolveUnknown(hash, {
          outcome,
          operator: 'test-operator',
          minAgeMs: 0,
        })).toThrow(/injected audit insert failure/);
        expect(store.status(hash)).toBe('unknown');
        expect(store.unknownStats().count).toBe(1);
        expect(store.listResolutions()).toHaveLength(0);
      } finally {
        store.close();
      }
    }
  );
});


for (const backend of backends) {
  describe(`Backend receipt reconciliation — ${backend.name} store`, () => {
    let dir: string;
    let store: DedupStore;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'dedup-reconcile-'));
      store = backend.open(dir);
    });

    afterEach(() => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it('keeps UNKNOWN quarantined when a found receipt has a different content hash', () => {
      const hash = hex(120);
      const owner = quarantine(store, hash);
      const operationId = autoMemoryOperationId(owner);

      expect(store.reconcileUnknown(operationId, { operationId, found: true, contentHash: hex(121) }, {
        operator: 'ops',
        minAgeMs: 0,
      })).toEqual({ ok: false, reason: 'receipt_mismatch' });
      expect(store.status(hash)).toBe('unknown');
      expect(store.listResolutions()).toHaveLength(0);
    });

    it.each([
      ['missing contentHash', undefined],
      ['malformed contentHash', 'not-a-sha256-digest'],
      ['empty contentHash', ''],
    ])('fails closed for a %s Backend receipt without changing UNKNOWN or audit', (_label, contentHash) => {
      const hash = hex(124);
      const owner = quarantine(store, hash);
      const operationId = autoMemoryOperationId(owner);
      const receipt = { operationId, found: true, contentHash };

      expect(() => store.reconcileUnknown(operationId, receipt as never, {
        operator: 'ops',
        minAgeMs: 0,
      })).toThrow(/valid contentHash/);
      expect(store.status(hash)).toBe('unknown');
      expect(store.listResolutions()).toHaveLength(0);
    });

    it('commits UNKNOWN only when the Backend receipt content hash exactly matches the quarantined claim', () => {
      const hash = hex(122);
      const owner = quarantine(store, hash);
      const operationId = autoMemoryOperationId(owner);

      expect(store.reconcileUnknown(operationId, { operationId, found: true, contentHash: hash }, {
        operator: 'ops',
        minAgeMs: 60_000,
      })).toEqual({ ok: true, hashPrefix: hash.slice(0, 12), outcome: 'stored' });
      expect(store.status(hash)).toBe('committed');
      expect(store.listResolutions()).toMatchObject([{
        outcome: 'stored',
        operator: 'ops',
        backendOperationId: operationId,
      }]);
    });

    it.each([
      ['in_flight', 120_000, 119_999, 0],
      ['too_recent', 120_000, 120_000, 180_000],
    ] as const)(
      'reports %s from the read-only eligibility check without mutating UNKNOWN',
      (reason, inFlightBudgetMs, elapsedMs, minAgeMs) => {
        const hash = hex(reason === 'in_flight' ? 132 : 133);
        const owner = store.claim(hash, 5);
        if (owner === null) throw new Error('claim unexpectedly blocked');
        const startedAt = 1_700_000_000_000;
        vi.spyOn(Date, 'now').mockReturnValue(startedAt);
        try {
          expect(store.markUnknown(hash, owner, inFlightBudgetMs)).toBe(true);
          const operationId = autoMemoryOperationId(owner);
          expect(store.checkReconcileEligibility(operationId, {
            operator: 'ops',
            minAgeMs,
            now: startedAt + elapsedMs,
          })).toEqual({ ok: false, reason });
          expect(store.status(hash)).toBe('unknown');
          expect(store.listResolutions()).toHaveLength(0);
        } finally {
          vi.restoreAllMocks();
        }
      }
    );

    it('preserves UNKNOWN on a negative Backend lookup even after all time guards have elapsed', () => {
      const hash = hex(123);
      const owner = store.claim(hash, 5);
      if (owner === null) throw new Error('claim unexpectedly blocked');
      const now = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      try {
        expect(store.markUnknown(hash, owner, 120_000)).toBe(true);
        const operationId = autoMemoryOperationId(owner);
        expect(store.reconcileUnknown(operationId, { found: false }, {
          operator: 'ops',
          minAgeMs: 60_000,
          now: now + 119_999,
        })).toEqual({ ok: false, reason: 'terminalization_required' });
        expect(store.status(hash)).toBe('unknown');
        expect(store.reconcileUnknown(operationId, { found: false }, {
          operator: 'ops',
          minAgeMs: 60_000,
          now: now + 120_000,
        })).toEqual({ ok: false, reason: 'terminalization_required' });
        expect(store.status(hash)).toBe('unknown');
        expect(store.listResolutions()).toHaveLength(0);
      } finally {
        vi.restoreAllMocks();
      }
    });

    it.each([
      ['in_flight', 119_999, 0, 120_000],
      ['too_recent', 120_000, 180_000, 1_000],
    ] as const)(
      'preserves UNKNOWN and audit when a terminalization fence arrives before the %s guard expires',
      (reason, elapsedMs, minAgeMs, inFlightBudgetMs) => {
        const hash = hex(reason === 'in_flight' ? 129 : 130);
        const owner = store.claim(hash, 5);
        if (owner === null) throw new Error('claim unexpectedly blocked');
        const startedAt = 1_700_000_000_000;
        vi.spyOn(Date, 'now').mockReturnValue(startedAt);
        try {
          expect(store.markUnknown(hash, owner, inFlightBudgetMs)).toBe(true);
          const operationId = autoMemoryOperationId(owner);
          expect(store.reconcileUnknown(operationId, {
            operationId,
            found: false,
            terminalized: true,
            fenceId: '123e4567-e89b-42d3-a456-426614174000',
            terminalizedAt: '2026-12-23T12:00:00.000Z',
          }, {
            operator: 'ops',
            minAgeMs,
            now: startedAt + elapsedMs,
          })).toEqual({ ok: false, reason });
          expect(store.status(hash)).toBe('unknown');
          expect(store.unknownStats().count).toBe(1);
          expect(store.listResolutions()).toHaveLength(0);
        } finally {
          vi.restoreAllMocks();
        }
      }
    );

    it('releases UNKNOWN only with a valid Backend terminalization fence and audits its provenance', () => {
      const hash = hex(125);
      const owner = quarantine(store, hash);
      const operationId = autoMemoryOperationId(owner);
      const fenceId = '123e4567-e89b-42d3-a456-426614174000';
      const terminalizedAt = '2026-12-23T12:00:00.000Z';
      expect(store.reconcileUnknown(operationId, {
        operationId,
        found: false,
        terminalized: true,
        fenceId,
        terminalizedAt,
      }, { operator: 'ops', minAgeMs: 0 })).toEqual({
        ok: true, hashPrefix: hash.slice(0, 12), outcome: 'not_stored',
      });
      expect(store.status(hash)).toBeNull();
      expect(store.listUnknown()).toHaveLength(0);
      expect(store.listResolutions()).toMatchObject([{
        hashPrefix: hash.slice(0, 12),
        outcome: 'not_stored',
        backendFenceId: fenceId,
        backendTerminalizedAt: terminalizedAt,
      }]);
    });


    it('rejects a validly-shaped Backend fence bound to a different operation ID', () => {
      const hash = hex(127);
      const owner = quarantine(store, hash);
      const operationId = autoMemoryOperationId(owner);
      expect(() => store.reconcileUnknown(operationId, {
        operationId: 'auto-memory-' + 'f'.repeat(64),
        found: false,
        terminalized: true,
        fenceId: '123e4567-e89b-42d3-a456-426614174000',
        terminalizedAt: '2026-12-23T12:00:00.000Z',
      }, { operator: 'ops', minAgeMs: 0 })).toThrow(/operationId does not match/);
      expect(store.status(hash)).toBe('unknown');
      expect(store.listResolutions()).toHaveLength(0);
    });


    it('rejects a positive receipt bound to a different operation ID before comparing content hashes', () => {
      const hash = hex(128);
      const owner = quarantine(store, hash);
      const operationId = autoMemoryOperationId(owner);
      expect(() => store.reconcileUnknown(operationId, {
        operationId: 'auto-memory-' + 'e'.repeat(64),
        found: true,
        contentHash: hash,
      }, { operator: 'ops', minAgeMs: 0 })).toThrow(/operationId does not match/);
      expect(store.status(hash)).toBe('unknown');
      expect(store.listResolutions()).toHaveLength(0);
    });

    it.each([
      { found: false, terminalized: true, fenceId: 'not-a-uuid', terminalizedAt: '2026-12-23T12:00:00.000Z' },
      { found: false, terminalized: true, fenceId: '123e4567-e89b-42d3-a456-426614174000', terminalizedAt: 'not-a-date' },
      { found: false, terminalized: false, fenceId: '123e4567-e89b-42d3-a456-426614174000', terminalizedAt: '2026-12-23T12:00:00.000Z' },
    ])('refuses malformed terminalization evidence without changing UNKNOWN or audit %#', (receipt) => {
      const hash = hex(126);
      const owner = quarantine(store, hash);
      const operationId = autoMemoryOperationId(owner);
      const boundReceipt = receipt.terminalized === true ? { ...receipt, operationId } : receipt;
      if (receipt.terminalized === true && receipt.fenceId === 'not-a-uuid') {
        expect(() => store.reconcileUnknown(operationId, boundReceipt as never, { operator: 'ops', minAgeMs: 0 }))
          .toThrow(/fenceId/);
      } else if (receipt.terminalized === true) {
        expect(() => store.reconcileUnknown(operationId, boundReceipt as never, { operator: 'ops', minAgeMs: 0 }))
          .toThrow(/terminalizedAt/);
      } else {
        expect(store.reconcileUnknown(operationId, receipt as never, { operator: 'ops', minAgeMs: 0 }))
          .toEqual({ ok: false, reason: 'terminalization_required' });
      }
      expect(store.status(hash)).toBe('unknown');
      expect(store.listResolutions()).toHaveLength(0);
    });
  });
}

describe('dedup-admin CLI', () => {
  let store: DedupStore;
  let out: string[];
  let err: string[];
  const io = { out: (l: string) => out.push(l), err: (l: string) => err.push(l) };

  beforeEach(() => {
    store = createMemoryDedupStore();
    out = [];
    err = [];
  });
  afterEach(() => store.close());

  it('list shows prefixes only and handles the empty case', () => {
    expect(runCli(['list'], { store, io })).toBe(EXIT_OK);
    expect(out.join('\n')).toContain('No quarantined');
    out.length = 0;
    const owner = quarantine(store, hex(100));
    expect(runCli(['list'], { store, io })).toBe(EXIT_OK);
    expect(out.join('\n')).toContain(hex(100).slice(0, 12));
    expect(out.join('\n')).not.toContain(hex(100));
    expect(out.join('\n')).toContain(`operationId ${autoMemoryOperationId(owner)}`);
    expect(out.join('\n')).not.toContain(owner);
  });

  it('refuses NOT_STORED dry runs because Backend terminalization is required', () => {
    quarantine(store, hex(101));
    const code = runCli(['resolve', hex(101).slice(0, 12), '--outcome', 'not_stored'], { store, io, now: Date.now() + 60 * MIN });
    expect(code).toBe(EXIT_REFUSED);
    expect(store.status(hex(101))).toBe('unknown');
    expect(store.listResolutions()).toHaveLength(0);
    expect(err.join('\n')).toContain('terminalization');
  });

  it('treats explicit --yes false as a dry run and preserves UNKNOWN plus audit state', () => {
    const hash = hex(105);
    quarantine(store, hash);
    const code = runCli(
      ['resolve', hash.slice(0, 12), '--outcome', 'not_stored', '--yes', 'false'],
      { store, io, operator: 'dana', now: Date.now() + 60 * MIN }
    );

    expect(code).toBe(EXIT_REFUSED);
    expect(store.status(hash)).toBe('unknown');
    expect(store.listResolutions()).toHaveLength(0);
    expect(err.join('\\n')).toContain('terminalization');
  });

  it('uses the configured Brain timeout as a conservative floor for legacy UNKNOWN rows', () => {
    const savedTimeout = process.env.BRAIN_TIMEOUT_MS;
    process.env.BRAIN_TIMEOUT_MS = String(30 * MIN);
    try {
      const hash = hex(106);
      quarantine(store, hash);
      const unknownSince = store.listUnknown().find((row) => row.hashPrefix === hash.slice(0, 12))?.unknownSince as number;
      const args = ['resolve', hash.slice(0, 12), '--outcome', 'stored', '--yes'];

      expect(runCli(args, { store, io, operator: 'ops', now: unknownSince + 20 * MIN })).toBe(EXIT_REFUSED);
      expect(err.join('\n')).toContain('61-minute safety age');
      expect(store.status(hash)).toBe('unknown');

      expect(runCli(args, { store, io, operator: 'ops', now: unknownSince + 60 * MIN + 1_000 })).toBe(EXIT_OK);
      expect(store.status(hash)).toBe('committed');
    } finally {
      if (savedTimeout === undefined) delete process.env.BRAIN_TIMEOUT_MS;
      else process.env.BRAIN_TIMEOUT_MS = savedTimeout;
    }
  });

  it('refuses NOT_STORED with --yes and preserves UNKNOWN plus audit state', () => {
    quarantine(store, hex(102));
    const code = runCli(
      ['resolve', hex(102).slice(0, 12), '--outcome', 'not_stored', '--yes', '--note', 'absent in backend'],
      { store, io, operator: 'dana', now: Date.now() + 60 * MIN }
    );
    expect(code).toBe(EXIT_REFUSED);
    expect(store.status(hex(102))).toBe('unknown');
    expect(store.listResolutions()).toHaveLength(0);
    expect(err.join('\n')).toContain('terminalization');
  });

  it('refuses attempts to lower the operator age guard', () => {
    quarantine(store, hex(103));
    const args = ['resolve', hex(103).slice(0, 12), '--outcome', 'stored', '--yes'];
    expect(runCli(args, { store, io })).toBe(EXIT_REFUSED);
    expect(err.join('\n')).toContain('minimum 10-minute safety age');
    expect(store.status(hex(103))).toBe('unknown');
    expect(runCli([...args, '--min-age-minutes', '0.0001'], { store, io, now: Date.now() + MIN })).toBe(EXIT_USAGE);
    expect(err.join('\n')).toContain('cannot be lowered');
    expect(store.status(hex(103))).toBe('unknown');
  });

  it.each([
    [[]],
    [['bogus']],
    [['resolve']],
    [['resolve', 'ab12cd34']],
    [['resolve', 'ab12cd34', '--outcome', 'maybe']],
    [['audit', '--limit', '-5']],
  ])('usage errors exit %s with code 1 and change nothing', (argv) => {
    quarantine(store, hex(104));
    expect(runCli(argv as string[], { store, io })).toBe(EXIT_USAGE);
    expect(store.status(hex(104))).toBe('unknown');
  });
});

describe('targeted Backend reconciliation selection', () => {
  it('finds a requested operation ID even when it is beyond the default UNKNOWN listing page', async () => {
    const store = createMemoryDedupStore();
    const hashes: string[] = [];
    let targetOperationId = '';
    let targetHash = '';
    try {
      for (let i = 0; i < 101; i += 1) {
        const hash = hex(200 + i, 'cd34ef56');
        const owner = quarantine(store, hash);
        hashes.push(hash);
        if (i === 100) {
          targetOperationId = autoMemoryOperationId(owner);
          targetHash = hash;
        }
      }
      const entry = {
        id: '123e4567-e89b-42d3-a456-426614174000',
        type: 'decision' as const,
        content: 'target content',
        tags: ['verified'],
        source: { tool: 'auto-memory' as const },
        timestamp: '2026-12-21T12:00:00.000Z',
        metadata: { contentHash: targetHash },
      };
      const code = await runReconcileCli(['--yes', '--operation-id', targetOperationId], {
        store,
        brain: {
          resolveOperation: async () => ({ found: true, entry, status: 201 }),
          terminalizeOperation: async () => { throw new Error('terminalization must not run when a positive receipt exists'); },
        },
        operator: 'ops',
        minAgeMs: 0,
        io: { out: () => undefined, err: () => undefined },
      });

      expect(code).toBe(0);
      expect(store.status(targetHash)).toBe('committed');
      expect(hashes.slice(0, 100).every((hash) => store.status(hash) === 'unknown')).toBe(true);
    } finally {
      store.close();
    }
  });

  it('does not request a Backend fence while the original write is still in flight', async () => {
    const store = createMemoryDedupStore();
    const hash = 'f'.repeat(64);
    const startedAt = 1_700_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
    const owner = store.claim(hash, 5);
    if (owner === null) throw new Error('claim unexpectedly blocked');
    expect(store.markUnknown(hash, owner, 120_000)).toBe(true);
    const operationId = autoMemoryOperationId(owner);
    let terminalizeCalls = 0;
    try {
      const code = await runReconcileCli(['--yes', '--operation-id', operationId], {
        store,
        brain: {
          resolveOperation: async () => ({ found: false }),
          terminalizeOperation: async (requestedId) => {
            expect(requestedId).toBe(operationId);
            terminalizeCalls += 1;
            return { operationId: requestedId, found: false, terminalized: true, fenceId: '123e4567-e89b-42d3-a456-426614174000', terminalizedAt: '2026-12-23T12:00:00.000Z' };
          },
        },
        operator: 'ops',
        minAgeMs: 0,
        now: startedAt + 119_999,
        io: { out: () => undefined, err: () => undefined },
      });
      expect(code).toBe(2);
      expect(terminalizeCalls).toBe(0);
      expect(store.status(hash)).toBe('unknown');
      expect(store.listResolutions()).toHaveLength(0);
    } finally {
      vi.restoreAllMocks();
      store.close();
    }
  });

  it('does not request a Backend fence before the minimum safety age elapses', async () => {
    const store = createMemoryDedupStore();
    const hash = '9'.repeat(64);
    const startedAt = 1_700_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
    const owner = store.claim(hash, 5);
    if (owner === null) throw new Error('claim unexpectedly blocked');
    expect(store.markUnknown(hash, owner)).toBe(true);
    const operationId = autoMemoryOperationId(owner);
    let terminalizeCalls = 0;
    try {
      const code = await runReconcileCli(['--yes', '--operation-id', operationId], {
        store,
        brain: {
          resolveOperation: async () => ({ found: false }),
          terminalizeOperation: async (requestedId) => {
            terminalizeCalls += 1;
            return { operationId: requestedId, found: false, terminalized: true, fenceId: '123e4567-e89b-42d3-a456-426614174000', terminalizedAt: '2026-12-23T12:00:00.000Z' };
          },
        },
        operator: 'ops',
        minAgeMs: 60_000,
        now: startedAt + 59_999,
        io: { out: () => undefined, err: () => undefined },
      });
      expect(code).toBe(2);
      expect(terminalizeCalls).toBe(0);
      expect(store.status(hash)).toBe('unknown');
      expect(store.listResolutions()).toHaveLength(0);
    } finally {
      vi.restoreAllMocks();
      store.close();
    }
  });

  it('releases only the exact UNKNOWN operation after Backend returns an atomic terminalization fence', async () => {
    const store = createMemoryDedupStore();
    const hash = 'd'.repeat(64);
    const owner = quarantine(store, hash);
    const operationId = autoMemoryOperationId(owner);
    const fenceId = '123e4567-e89b-42d3-a456-426614174000';
    const terminalizedAt = '2026-12-23T12:00:00.000Z';
    const code = await runReconcileCli(['--yes', '--operation-id', operationId], {
      store,
      brain: {
        resolveOperation: async () => ({ found: false }),
        terminalizeOperation: async (requestedId) => {
          expect(requestedId).toBe(operationId);
          return { operationId: requestedId, found: false, terminalized: true, fenceId, terminalizedAt };
        },
      },
      operator: 'ops',
      minAgeMs: 0,
      io: { out: () => undefined, err: () => undefined },
    });
    expect(code).toBe(0);
    expect(store.status(hash)).toBeNull();
    expect(store.listUnknown()).toHaveLength(0);
    expect(store.listResolutions()).toMatchObject([{
      hashPrefix: hash.slice(0, 12),
      outcome: 'not_stored',
      backendOperationId: operationId,
      backendFenceId: fenceId,
      backendTerminalizedAt: terminalizedAt,
    }]);
  });

  it('preserves UNKNOWN and audit state when Backend terminalization is unavailable', async () => {
    const store = createMemoryDedupStore();
    const hash = 'e'.repeat(64);
    const owner = quarantine(store, hash);
    const operationId = autoMemoryOperationId(owner);
    let calls = 0;
    const errors: string[] = [];
    const code = await runReconcileCli(['--yes', '--operation-id', operationId], {
      store,
      brain: {
        resolveOperation: async () => ({ found: false }),
        terminalizeOperation: async (requestedId) => {
          expect(requestedId).toBe(operationId);
          calls += 1;
          throw new Error('simulated Backend unavailable');
        },
      },
      operator: 'ops',
      minAgeMs: 0,
      io: { out: () => undefined, err: (line) => errors.push(line) },
    });
    expect(code).toBe(2);
    expect(calls).toBe(1);
    expect(store.status(hash)).toBe('unknown');
    expect(store.listResolutions()).toHaveLength(0);
    expect(errors.join('\n')).toContain('simulated Backend unavailable');
  });
});

describe('dedup-admin Backend reconciliation command', () => {
  let dir: string;
  let server: Server;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dedup-admin-reconcile-'));
  });

  afterEach(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('uses the Backend operation receipt and commits only the matching UNKNOWN content hash', async () => {
    const path = join(dir, 'dedup.sqlite');
    const hash = 'a'.repeat(64);
    const seed = createDedupStore(path, { requireSqlite: true });
    seed.bindTenant('org-reconcile-test', 'project-reconcile-test');
    const owner = seed.claim(hash, 5);
    if (owner === null) throw new Error('claim unexpectedly blocked');
    expect(seed.markUnknown(hash, owner, 120_000)).toBe(true);
    seed.close();

    let identityCalls = 0;
    let observedMethod = '';
    let observedUrl = '';
    let observedBody: unknown;
    server = createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        if (req.method === 'GET' && req.url === '/api/brain/identity') {
          identityCalls += 1;
          res.end(JSON.stringify({ identityVersion: 1, orgId: 'org-reconcile-test', projectId: 'project-reconcile-test', role: 'service' }));
          return;
        }
        observedMethod = req.method ?? '';
        observedUrl = req.url ?? '';
        try { observedBody = JSON.parse(body); } catch { observedBody = body; }
        if (observedUrl === '/api/brain/operations/resolve') {
          res.end(JSON.stringify({ found: true, status: 201, entry: {
            id: '123e4567-e89b-42d3-a456-426614174000',
            type: 'decision', content: 'verified content', tags: ['verified'],
            timestamp: '2026-12-21T12:00:00.000Z', source: { tool: 'auto-memory' },
            metadata: { contentHash: hash },
          }}));
          return;
        }
        res.end(JSON.stringify({
          operationId: (observedBody as { operationId: string }).operationId,
          found: true,
          status: 201,
          entry: {
            id: '123e4567-e89b-42d3-a456-426614174000',
            type: 'decision',
            content: 'verified content',
            tags: ['verified'],
            timestamp: '2026-12-21T12:00:00.000Z',
            source: { tool: 'auto-memory' },
            metadata: { contentHash: hash },
          },
        }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/dedup-admin.ts', 'reconcile', '--yes'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        DEDUP_REQUIRE_SQLITE: '1',
        DEDUP_DB_PATH: path,
        BRAIN_API_URL: `http://127.0.0.1:${address.port}`,
        BRAIN_API_KEY: 'test-key',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    const exitCode = await new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve(code ?? -1));
    });

    expect(exitCode, stderr + stdout).toBe(0);
    expect(identityCalls).toBe(1);
    expect(observedMethod).toBe('POST');
    expect(observedUrl).toBe('/api/brain/operations/resolve');
    expect(observedBody).toEqual({ operationId: autoMemoryOperationId(owner) });
    const verify = createDedupStore(path, { requireSqlite: true });
    try {
      expect(verify.status(hash)).toBe('committed');
      expect(verify.listResolutions()).toMatchObject([{ outcome: 'stored' }]);
    } finally {
      verify.close();
    }
  });

  it('refuses reconciliation when the authenticated Backend tenant differs from the persisted SQLite scope', async () => {
    const path = join(dir, 'tenant-mismatch.sqlite');
    const hash = 'b'.repeat(64);
    const store = createDedupStore(path, { requireSqlite: true });
    store.bindTenant('org-original', 'project-original');
    const owner = store.claim(hash, 5);
    if (owner === null) throw new Error('claim unexpectedly blocked');
    expect(store.markUnknown(hash, owner, 120_000)).toBe(true);

    let resolverCalls = 0;
    const code = await runReconcileCli(['--yes', '--operation-id', autoMemoryOperationId(owner)], {
      store,
      brain: {
        identity: async () => ({ identityVersion: 1, orgId: 'org-other', projectId: 'project-other', role: 'service' }),
        resolveOperation: async () => { throw new Error('must not resolve before tenant binding'); },
        terminalizeOperation: async () => {
          resolverCalls += 1;
          return { operationId, found: false, terminalized: true, fenceId: '123e4567-e89b-42d3-a456-426614174000', terminalizedAt: '2026-12-23T12:00:00.000Z' };
        },
      },
      operator: 'ops',
      minAgeMs: 0,
      io: { out: () => undefined, err: () => undefined },
    });

    expect(code).toBe(2);
    expect(resolverCalls).toBe(0);
    expect(store.status(hash)).toBe('unknown');
    expect(store.listResolutions()).toHaveLength(0);
    store.close();
  });
});


describe('tenant-bound manual operator resolution', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dedup-manual-tenant-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuses manual UNKNOWN resolution when Backend identity differs from persisted SQLite scope', async () => {
    const path = join(dir, 'dedup.sqlite');
    const hash = 'c'.repeat(64);
    const store = createDedupStore(path, { requireSqlite: true });
    store.bindTenant('org-original', 'project-original');
    const owner = store.claim(hash, 5);
    if (owner === null) throw new Error('claim unexpectedly blocked');
    expect(store.markUnknown(hash, owner, 120_000)).toBe(true);

    const code = await runResolveCli(
      ['resolve', hash.slice(0, 12), '--outcome', 'not_stored', '--yes'],
      {
        store,
        brain: {
          identity: async () => ({
            identityVersion: 1,
            orgId: 'org-other',
            projectId: 'project-other',
            role: 'service',
          }),
        },
        operator: 'ops',
        io: { out: () => undefined, err: () => undefined },
      }
    );

    expect(code).toBe(EXIT_REFUSED);
    expect(store.status(hash)).toBe('unknown');
    expect(store.listResolutions()).toHaveLength(0);
    store.close();
  });
});

describe('quarantine log line', () => {
  let server: Server;
  let received = 0;
  let status = 500;
  let responseBody = '{}';
  const savedUrl = process.env.BRAIN_API_URL;

  beforeEach(async () => {
    received = 0;
    status = 500;
    responseBody = '{}';
    server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        received += 1;
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(responseBody);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    process.env.BRAIN_API_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    _resetBrainClientForTests();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (savedUrl === undefined) delete process.env.BRAIN_API_URL;
    else process.env.BRAIN_API_URL = savedUrl;
    _resetBrainClientForTests();
  });

  it('logs only a 12-character hash prefix and preserves UNKNOWN after a negative observation', async () => {
    const savedTimeout = process.env.BRAIN_TIMEOUT_MS;
    process.env.BRAIN_TIMEOUT_MS = '1000';
    const lines: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
    const dedup = createMemoryDedupStore();
    const middleware = new AutoMemoryMiddleware({ enabled: true }, dedup);
    (middleware as unknown as { analyzeImportance: () => Promise<unknown> }).analyzeImportance = async () => ({
      isImportant: true,
      type: 'decision',
      summary: 's',
      tags: [],
      confidence: 0.95,
    });
    try {
      await expect(middleware.processInteraction('log-req', 'log-res', { tool: 'api' })).rejects.toMatchObject({
        code: 'BRAIN_HTTP_ERROR',
      });
      const quarantineLines = lines.filter((line) => line.includes('UNKNOWN quarantine'));
      expect(quarantineLines).toHaveLength(1);
      expect(quarantineLines[0]).not.toMatch(/[0-9a-f]{13,}/);
      const [entry] = dedup.listUnknown();
      expect(quarantineLines[0]).toContain(entry.hashPrefix);

      // A negative observation is not terminal proof: keep the quarantine and do not dispatch a retry.
      expect(await middleware.processInteraction('log-req', 'log-res', { tool: 'api' })).toMatchObject({
        reason: 'outcome_unknown',
      });
      expect(received).toBe(1);
      expect(
        dedup.resolveUnknown(entry.hashPrefix, {
          outcome: 'not_stored',
          operator: 'ops',
          minAgeMs: 0,
          now: (entry.unknownSince as number) + 3_000,
        })
      ).toEqual({ ok: false, reason: 'terminalization_required' });
      expect(dedup.listUnknown().map((row) => row.hashPrefix)).toContain(entry.hashPrefix);
      expect(dedup.listResolutions()).toHaveLength(0);
      expect(await middleware.processInteraction('log-req', 'log-res', { tool: 'api' })).toMatchObject({
        reason: 'outcome_unknown',
      });
      expect(received).toBe(1);
    } finally {
      middleware.close();
      status = 500;
      if (savedTimeout === undefined) delete process.env.BRAIN_TIMEOUT_MS;
      else process.env.BRAIN_TIMEOUT_MS = savedTimeout;
    }
  });
});


describe('SQLite post-commit crash recovery', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dedup-post-commit-crash-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('preserves the committed state and single audit record if the operator process dies before acknowledging success', async () => {
    const path = join(dir, 'post-commit-crash.sqlite');
    const hash = hex(140);
    const seed = createDedupStore(path, { requireSqlite: true });
    const owner = quarantine(seed, hash);
    const operationId = autoMemoryOperationId(owner);
    seed.close();

    const childScript = [
      "import { createDedupStore } from './src/lib/dedup-store.ts';",
      "const [path, hash, operationId] = process.argv.slice(1);",
      "const store = createDedupStore(path, { requireSqlite: true });",
      "const result = store.reconcileUnknown(operationId, { operationId, found: true, contentHash: hash }, { operator: 'crash-worker', minAgeMs: 0 });",
      "if (!result.ok) { process.stderr.write('unexpected reconciliation result: ' + JSON.stringify(result)); process.exit(2); }",
      "// Simulate process death after SQLite COMMIT but before the CLI can print its success acknowledgement.",
      "process.kill(process.pid, 'SIGKILL');",
    ].join('\n');

    const child = spawn(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', childScript, path, hash, operationId],
      { cwd: process.cwd(), env: process.env, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    const termination = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    });

    expect(termination.signal, stderr + stdout).toBe('SIGKILL');

    const recovered = createDedupStore(path, { requireSqlite: true });
    try {
      expect(recovered.status(hash)).toBe('committed');
      expect(recovered.listResolutions()).toHaveLength(1);
      expect(recovered.listResolutions()[0]).toMatchObject({
        hashPrefix: hash.slice(0, 12),
        outcome: 'stored',
        operator: 'crash-worker',
      });

      // A retry after lost acknowledgement must be idempotently refused; it must not append a second audit row.
      expect(recovered.reconcileUnknown(operationId, { operationId, found: true, contentHash: hash }, {
        operator: 'retry-worker',
        minAgeMs: 0,
      })).toEqual({ ok: false, reason: 'not_found' });
      expect(recovered.listResolutions()).toHaveLength(1);
    } finally {
      recovered.close();
    }
  }, 20_000);
});


describe('SQLite terminalization reconciliation rollback', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dedup-terminalization-rollback-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('rolls back the terminalized transition and preserves UNKNOWN when fence-audit insertion fails', () => {
    const path = join(dir, 'terminalization-rollback.sqlite');
    const hash = hex(140);
    const store = createDedupStore(path, { requireSqlite: true });
    const owner = quarantine(store, hash);
    const operationId = autoMemoryOperationId(owner);
    const fenceId = '123e4567-e89b-42d3-a456-426614174000';
    const terminalizedAt = '2026-12-23T12:00:00.000Z';

    const Database = require('better-sqlite3') as new (filename: string) => {
      exec(sql: string): void;
      close(): void;
    };
    const raw = new Database(path);
    try {
      raw.exec(
        "CREATE TRIGGER fail_terminalization_audit_insert BEFORE INSERT ON unknown_resolutions " +
        "WHEN NEW.outcome = 'not_stored' BEGIN " +
        "SELECT RAISE(ABORT, 'injected terminalization audit failure'); END;"
      );
    } finally {
      raw.close();
    }

    try {
      expect(() => store.reconcileUnknown(operationId, {
        operationId,
        found: false,
        terminalized: true,
        fenceId,
        terminalizedAt,
      }, {
        operator: 'rollback-test',
        minAgeMs: 0,
      })).toThrow(/injected terminalization audit failure/);

      expect(store.status(hash)).toBe('unknown');
      expect(store.unknownStats().count).toBe(1);
      expect(store.listUnknown()).toMatchObject([{ operationId }]);
      expect(store.listResolutions()).toEqual([]);
    } finally {
      store.close();
    }
  });
});


describe('tenant-bound operator read commands', () => {
  let dir: string;
  let server: Server;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dedup-admin-read-tenant-'));
  });

  afterEach(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuses list before exposing UNKNOWN rows when Backend tenant identity mismatches', async () => {
    const path = join(dir, 'dedup.sqlite');
    const hash = 'f'.repeat(64);
    const seed = createDedupStore(path, { requireSqlite: true });
    seed.bindTenant('org-original', 'project-original');
    quarantine(seed, hash);
    seed.close();

    let identityCalls = 0;
    server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (req.method === 'GET' && req.url === '/api/brain/identity') {
          identityCalls += 1;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            identityVersion: 1,
            orgId: 'org-other',
            projectId: 'project-other',
            role: 'service',
          }));
          return;
        }
        res.writeHead(404);
        res.end('{}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/dedup-admin.ts', 'list'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        DEDUP_REQUIRE_SQLITE: '1',
        DEDUP_DB_PATH: path,
        BRAIN_API_URL: `http://127.0.0.1:${address.port}`,
        BRAIN_API_KEY: 'test-key',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    const exitCode = await new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve(code ?? -1));
    });

    expect(exitCode, stderr + stdout).toBe(EXIT_REFUSED);
    expect(identityCalls).toBe(1);
    expect(stdout).not.toContain(hash.slice(0, 12));
    const verify = createDedupStore(path, { requireSqlite: true });
    try {
      expect(verify.status(hash)).toBe('unknown');
    } finally {
      verify.close();
    }
  });
  it('lists UNKNOWN rows only after the configured Backend tenant is verified', async () => {
    const path = join(dir, 'dedup-matching-tenant.sqlite');
    const hash = 'e'.repeat(64);
    const seed = createDedupStore(path, { requireSqlite: true });
    seed.bindTenant('org-matching', 'project-matching');
    quarantine(seed, hash);
    seed.close();

    let identityCalls = 0;
    server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (req.method === 'GET' && req.url === '/api/brain/identity') {
          identityCalls += 1;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            identityVersion: 1,
            orgId: 'org-matching',
            projectId: 'project-matching',
            role: 'service',
          }));
          return;
        }
        res.writeHead(404);
        res.end('{}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/dedup-admin.ts', 'list'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        DEDUP_REQUIRE_SQLITE: '1',
        DEDUP_DB_PATH: path,
        BRAIN_API_URL: `http://127.0.0.1:${address.port}`,
        BRAIN_API_KEY: 'test-key',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    const exitCode = await new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve(code ?? -1));
    });

    expect(exitCode, stderr + stdout).toBe(EXIT_OK);
    expect(identityCalls).toBe(1);
    expect(stdout).toContain(hash.slice(0, 12));
  });

});
