import { spawn } from 'node:child_process';
import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { createDedupStore } from '../src/lib/dedup-store.js';

const require = createRequire(import.meta.url);
const Database = (() => {
  try {
    return require('better-sqlite3') as new (path: string) => {
      exec(sql: string): void;
      prepare(sql: string): { run(...params: unknown[]): unknown; get(...params: unknown[]): unknown };
      close(): void;
    };
  } catch {
    return null;
  }
})();

describe('SQLiteDedupStore integration', () => {
  it.skipIf(!Database)('opens a real SQLite database and persists hashes across reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-dedup-'));
    const dbPath = join(dir, 'dedup.sqlite');

    try {
      const first = createDedupStore(dbPath);
      try {
        first.add('integration-hash', 30);
        expect(first.has('integration-hash')).toBe(true);
        expect(first.size()).toBe(1);
      } finally {
        first.close();
      }

      const reopened = createDedupStore(dbPath);
      try {
        expect(reopened.has('integration-hash')).toBe(true);
        expect(reopened.size()).toBe(1);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!Database)('clears stale operation ids when a legacy writer moves UNKNOWN back to PENDING', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-dedup-legacy-writer-'));
    const dbPath = join(dir, 'dedup.sqlite');
    const hash = 'd'.repeat(64);
    const operationId = 'auto-memory-' + hash;
    try {
      const store = createDedupStore(dbPath);
      const token = store.claim(hash, 2)!;
      expect(store.markUnknown(hash, token, 1000, operationId, 'manual')).toBe(true);
      store.close();

      // Simulate a pre-PR binary: it updates state/lease metadata but does not
      // know that operation_id exists and therefore cannot clear that column.
      const legacyDb = new Database!(dbPath);
      try {
        legacyDb.prepare(
          "UPDATE content_hashes SET state = 'pending', owner = ?, expires_at = ?, unknown_since = NULL, resolve_not_before = NULL WHERE hash = ?"
        ).run('legacy-owner', Date.now() + 60_000, hash);
        const row = legacyDb.prepare(
          'SELECT operation_id, source_tool FROM content_hashes WHERE hash = ?'
        ).get(hash) as { operation_id: string | null; source_tool: string | null };
        expect(row.operation_id).toBeNull();
        expect(row.source_tool).toBeNull();
      } finally {
        legacyDb.close();
      }

      const reopened = createDedupStore(dbPath);
      try {
        expect(reopened.status(hash)).toBe('pending');
        expect(reopened.unknownOperationId(hash)).toBeNull();
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!Database)('atomically binds a SQLite Dedup file to one authenticated Backend scope', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-dedup-identity-'));
    const dbPath = join(dir, 'dedup.sqlite');
    const scopeA = JSON.stringify({ identityVersion: 1, orgId: 'org-a', projectId: 'project-a', role: 'service' });
    const scopeB = JSON.stringify({ identityVersion: 1, orgId: 'org-b', projectId: 'project-b', role: 'service' });
    try {
      const first = createDedupStore(dbPath);
      const second = createDedupStore(dbPath);
      try {
        first.bindIdentity(scopeA);
        expect(() => second.bindIdentity(scopeB)).toThrow(/identity mismatch/);
        expect(() => second.bindIdentity(scopeA)).not.toThrow();
        expect(first.claim('tenant-a-hash', 2)).not.toBeNull();
        expect(() => second.bindIdentity(scopeB)).toThrow(/identity mismatch/);
      } finally { first.close(); second.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it.skipIf(!Database)('serializes competing first identity binds across independent Node processes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-dedup-identity-race-'));
    const dbPath = join(dir, 'dedup.sqlite');
    const scopeA = JSON.stringify({ identityVersion: 1, orgId: 'org-a', projectId: 'project-a', role: 'service' });
    const scopeB = JSON.stringify({ identityVersion: 1, orgId: 'org-b', projectId: 'project-b', role: 'service' });

    try {
      // Initialize the schema before the race so this test isolates first binding.
      const initialized = createDedupStore(dbPath);
      initialized.close();

      const childScript = `
        import { createDedupStore } from './src/lib/dedup-store.ts';
        const [dbPath, identity] = process.argv.slice(1);
        const store = createDedupStore(dbPath, { requireSqlite: true });
        process.stdout.write('READY' + String.fromCharCode(10));
        let input = '';
        for await (const chunk of process.stdin) {
          input += chunk.toString();
          if (input.includes(String.fromCharCode(10))) break;
        }
        try {
          if (input.trim() !== 'GO') throw new Error('missing race barrier');
          store.bindIdentity(identity);
          process.stdout.write('RESULT:bound' + String.fromCharCode(10));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (message.includes('identity mismatch')) process.stdout.write('RESULT:mismatch' + String.fromCharCode(10));
          else {
            process.stderr.write(message + String.fromCharCode(10));
            process.stdout.write('RESULT:error' + String.fromCharCode(10));
            process.exitCode = 2;
          }
        } finally {
          store.close();
        }
      `;

      const startChild = (identity: string) => {
        const child = spawn(
          process.execPath,
          ['--import', 'tsx', '--input-type=module', '-e', childScript, dbPath, identity],
          { cwd: process.cwd(), env: process.env, stdio: ['pipe', 'pipe', 'pipe'] }
        );
        let stdout = '';
        let stderr = '';
        let resultValue: string | null = null;
        let ready = false;
        let resolveReady!: () => void;
        let rejectReady!: (error: Error) => void;
        let resolveResult!: (value: string) => void;
        let rejectResult!: (error: Error) => void;
        const readyPromise = new Promise<void>((resolve, reject) => {
          resolveReady = resolve;
          rejectReady = reject;
        });
        const resultPromise = new Promise<string>((resolve, reject) => {
          resolveResult = resolve;
          rejectResult = reject;
        });
        // Attach a rejection handler immediately; readiness can fail before the result is awaited.
        // Awaiting resultPromise later still observes its original rejection.
        void resultPromise.catch(() => undefined);

        child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
          stdout += chunk;
          const lines = stdout.split(String.fromCharCode(10));
          if (!ready && lines.includes('READY')) {
            ready = true;
            resolveReady();
          }
          const resultLine = lines.find((line) => line.startsWith('RESULT:'));
          if (resultLine) resultValue = resultLine.slice('RESULT:'.length);
        });
        child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
        child.once('error', (error) => {
          rejectReady(error);
          rejectResult(error);
        });
        child.once('close', (code) => {
          if (code !== 0) {
            const error = new Error(`identity-bind child failed (${code}): ${stderr}`);
            rejectReady(error);
            rejectResult(error);
          } else if (resultValue === null) {
            rejectResult(new Error(`identity-bind child exited without a result: ${stdout}`));
          } else {
            resolveResult(resultValue);
          }
        });
        return { child, readyPromise, resultPromise };
      };

      const workers = [startChild(scopeA), startChild(scopeB)];
      const timeout = setTimeout(() => {
        for (const worker of workers) worker.child.kill('SIGKILL');
      }, 10_000);

      try {
        await Promise.all(workers.map((worker) => worker.readyPromise));
        for (const worker of workers) worker.child.stdin.write('GO' + String.fromCharCode(10));

        const results = await Promise.all(workers.map((worker) => worker.resultPromise));
        expect(results.filter((result) => result === 'bound')).toHaveLength(1);
        expect(results.filter((result) => result === 'mismatch')).toHaveLength(1);
        expect(results.every((result) => result === 'bound' || result === 'mismatch')).toBe(true);

        // A fresh third connection must observe exactly the winner and reject the loser.
        const verification = createDedupStore(dbPath);
        try {
          const winner = results[0] === 'bound' ? scopeA : scopeB;
          const loser = results[0] === 'mismatch' ? scopeA : scopeB;
          expect(() => verification.bindIdentity(winner)).not.toThrow();
          expect(() => verification.bindIdentity(loser)).toThrow(/identity mismatch/);
        } finally {
          verification.close();
        }
      } finally {
        clearTimeout(timeout);
        for (const worker of workers) {
          if (worker.child.exitCode === null && !worker.child.killed) worker.child.kill('SIGTERM');
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it.skipIf(!Database)('refuses to assign a new identity to a legacy non-empty SQLite Dedup file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-dedup-legacy-identity-'));
    const dbPath = join(dir, 'dedup.sqlite');
    try {
      const legacy = createDedupStore(dbPath);
      legacy.add('legacy-unscoped-hash', 30);
      legacy.close();
      const reopened = createDedupStore(dbPath);
      try {
        expect(() => reopened.bindIdentity('scope-a')).toThrow(/non-empty legacy SQLite Dedup store/);
        expect(reopened.has('legacy-unscoped-hash')).toBe(true);
      } finally { reopened.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('fails closed instead of falling back to memory when SQLite is required', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-dedup-fail-'));
    const blocker = join(dir, 'not-a-directory');
    writeFileSync(blocker, 'file');
    const previous = process.env.DEDUP_REQUIRE_SQLITE;
    process.env.DEDUP_REQUIRE_SQLITE = '1';
    try {
      expect(() => createDedupStore(join(blocker, 'blocked.sqlite'))).toThrow(
        /SQLite is required \(production, DEDUP_IDENTITY_BINDING_REQUIRED, or DEDUP_REQUIRE_SQLITE\) but unavailable/
      );
    } finally {
      if (previous === undefined) delete process.env.DEDUP_REQUIRE_SQLITE;
      else process.env.DEDUP_REQUIRE_SQLITE = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  
  it('persists UNKNOWN operation ids across restart and reconciles only an exact receipt key', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-dedup-reconcile-'));
    const dbPath = join(dir, 'dedup.sqlite');
    const hash = 'c'.repeat(64);
    const operationId = 'auto-memory-' + hash;
    try {
      const first = createDedupStore(dbPath);
      const token = first.claim(hash, 2)!;
      expect(first.markUnknown(hash, token, 1000, operationId)).toBe(true);
      first.close();
      const reopened = createDedupStore(dbPath);
      try {
        expect(reopened.unknownOperationId(hash)).toBe(operationId);
        expect(reopened.reconcileUnknown(hash, 'wrong-operation', 30)).toBe(false);
        expect(reopened.status(hash)).toBe('unknown');
        expect(reopened.reconcileUnknown(hash, operationId, 30)).toBe(true);
        expect(reopened.status(hash)).toBe('committed');
        expect(reopened.unknownOperationId(hash)).toBeNull();
      } finally { reopened.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });


  it('requires SQLite when authenticated tenant identity binding is enabled', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-dedup-identity-required-'));
    const previous = process.env.DEDUP_IDENTITY_BINDING_REQUIRED;
    process.env.DEDUP_IDENTITY_BINDING_REQUIRED = '1';
    try {
      expect(() => createDedupStore(join(dir, 'dedup.sqlite'), {
        loadDriver: () => { throw new Error('simulated SQLite driver unavailable'); },
      })).toThrow(/SQLite is required.*unavailable/);
    } finally {
      if (previous === undefined) delete process.env.DEDUP_IDENTITY_BINDING_REQUIRED;
      else process.env.DEDUP_IDENTITY_BINDING_REQUIRED = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed by default in production even if DEDUP_REQUIRE_SQLITE is not enabled', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-dedup-production-'));
    const blocker = join(dir, 'not-a-directory');
    writeFileSync(blocker, 'file');
    const previousNodeEnv = process.env.NODE_ENV;
    const previousRequire = process.env.DEDUP_REQUIRE_SQLITE;
    process.env.NODE_ENV = 'production';
    process.env.DEDUP_REQUIRE_SQLITE = '0';
    try {
      expect(() => createDedupStore(join(blocker, 'blocked.sqlite'), { requireSqlite: false })).toThrow(
        /SQLite is required/
      );
    } finally {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
      if (previousRequire === undefined) delete process.env.DEDUP_REQUIRE_SQLITE;
      else process.env.DEDUP_REQUIRE_SQLITE = previousRequire;
      rmSync(dir, { recursive: true, force: true });
    }
  });
  
  it.skipIf(!Database)('legacy expiry-only UPSERT and DELETE cannot release an UNKNOWN quarantine', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-dedup-legacy-quarantine-'));
    const dbPath = join(dir, 'dedup.sqlite');
    const hash = 'e'.repeat(64);
    const operationId = 'auto-memory-' + hash;
    try {
      const current = createDedupStore(dbPath);
      const owner = current.claim(hash, 2)!;
      expect(current.markUnknown(hash, owner, 1000, operationId, 'manual')).toBe(true);
      current.close();

      // Simulate the old Hub writer: it knows only hash + expires_at and
      // attempts to extend/overwrite the row without knowing UNKNOWN metadata.
      const legacyDb = new Database!(dbPath);
      try {
        expect(() => legacyDb.prepare(
          'INSERT INTO content_hashes(hash, expires_at) VALUES (?, ?) ON CONFLICT(hash) DO UPDATE SET expires_at = excluded.expires_at'
        ).run(hash, Date.now() + 60_000)).toThrow(/UNKNOWN quarantine expiry is immutable/);
        expect(() => legacyDb.prepare(
          'DELETE FROM content_hashes WHERE hash = ?'
        ).run(hash)).toThrow(/UNKNOWN quarantine cannot be deleted/);

        const row = legacyDb.prepare(
          'SELECT state, operation_id, source_tool FROM content_hashes WHERE hash = ?'
        ).get(hash) as { state: string; operation_id: string | null; source_tool: string | null };
        expect(row).toEqual({ state: 'unknown', operation_id: operationId, source_tool: 'manual' });
      } finally {
        legacyDb.close();
      }

      const reopened = createDedupStore(dbPath);
      try {
        expect(reopened.status(hash)).toBe('unknown');
        expect(reopened.unknownOperationId(hash)).toBe(operationId);
        expect(reopened.unknownSourceTool(hash)).toBe('manual');
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  
  it.skipIf(!Database)('migrates a genuine pre-state SQLite schema and preserves legacy rows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-dedup-pre-state-migration-'));
    const dbPath = join(dir, 'dedup.sqlite');
    const legacyHash = 'legacy-pre-state-hash';
    try {
      // Recreate the actual two-column schema used before stateful Dedup migrations.
      const legacy = new Database!(dbPath);
      try {
        legacy.exec(`
          CREATE TABLE content_hashes (
            hash TEXT PRIMARY KEY,
            expires_at INTEGER NOT NULL
          );
          CREATE INDEX idx_hashes_expires ON content_hashes(expires_at);
        `);
        legacy.prepare('INSERT INTO content_hashes(hash, expires_at) VALUES (?, ?)').run(
          legacyHash,
          Date.now() + 60_000
        );
      } finally {
        legacy.close();
      }

      // First open performs the additive migration; old rows must become committed,
      // never silently disappear or acquire a tenant identity by inference.
      const migrated = createDedupStore(dbPath);
      try {
        expect(migrated.status(legacyHash)).toBe('committed');
        expect(migrated.has(legacyHash)).toBe(true);
        expect(() => migrated.bindIdentity('scope-a')).toThrow(/non-empty legacy SQLite Dedup store/);
      } finally {
        migrated.close();
      }

      // A second open proves the migration is idempotent and preserves the same row.
      const reopened = createDedupStore(dbPath);
      try {
        expect(reopened.status(legacyHash)).toBe('committed');
        expect(reopened.has(legacyHash)).toBe(true);
        expect(reopened.size()).toBe(1);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

});
