import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDedupStore } from '../src/lib/dedup-store.js';

const require = createRequire(import.meta.url);
const hash = 'ab12cd34' + '1'.repeat(56);

describe('SQLite operator resolution under writer contention', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dedup-resolution-lock-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('waits for a short competing writer transaction and commits the resolution atomically', async () => {
    const path = join(dir, 'dedup.sqlite');
    const seed = createDedupStore(path, { requireSqlite: true });
    const owner = seed.claim(hash, 5);
    expect(owner).not.toBeNull();
    expect(seed.markUnknown(hash, owner as string)).toBe(true);
    seed.close();

    const childScript = [
      "import { createDedupStore } from './src/lib/dedup-store.ts';",
      'const store = createDedupStore(process.argv[1], { requireSqlite: true });',
      "process.stdout.write('READY\\n');",
      "let input = '';",
      'for await (const chunk of process.stdin) {',
      '  input += chunk.toString();',
      "  if (input.includes('\\n')) break;",
      '}',
      "if (input.trim() !== 'GO') { store.close(); process.exitCode = 2; }",
      'else {',
      "  try { const result = store.resolveUnknown(process.argv[2], { outcome: 'not_stored', operator: 'lock-test', minAgeMs: 0 });",
      "    process.stdout.write('RESULT:' + JSON.stringify(result) + '\\n');",
      '  } finally { store.close(); }',
      '}',
    ].join('\n');

    const child = spawn(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', childScript, path, hash.slice(0, 24)],
      { cwd: process.cwd(), env: process.env, stdio: ['pipe', 'pipe', 'pipe'] },
    );

    let stdout = '';
    let stderr = '';
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    let resolveResult!: (value: { ok: boolean; reason?: string }) => void;
    let rejectResult!: (error: Error) => void;
    const result = new Promise<{ ok: boolean; reason?: string }>((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });
    void result.catch(() => undefined);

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
        const error = new Error('resolution worker failed (' + code + '): ' + stderr);
        rejectReady(error);
        rejectResult(error);
      } else if (!stdout.split('\n').some((line) => line.startsWith('RESULT:'))) {
        rejectResult(new Error('resolution worker exited without a result: ' + stdout));
      }
    });

    const Database = require('better-sqlite3') as new (filename: string, options?: { timeout?: number }) => {
      exec(sql: string): void;
      close(): void;
    };
    const blocker = new Database(path, { timeout: 100 });
    let releaseTimer: ReturnType<typeof setTimeout> | undefined;
    const workerTimeout = setTimeout(() => child.kill('SIGKILL'), 10_000);

    try {
      await ready;
      blocker.exec('BEGIN IMMEDIATE');
      child.stdin.write('GO\n');
      releaseTimer = setTimeout(() => {
        blocker.exec('COMMIT');
        blocker.close();
      }, 150);

      expect(await result).toEqual({ ok: true, hashPrefix: hash.slice(0, 12), outcome: 'not_stored' });

      const verification = createDedupStore(path, { requireSqlite: true });
      try {
        expect(verification.status(hash)).toBeNull();
        expect(verification.listResolutions()).toMatchObject([
          { hashPrefix: hash.slice(0, 12), outcome: 'not_stored', operator: 'lock-test' },
        ]);
      } finally {
        verification.close();
      }
    } finally {
      clearTimeout(workerTimeout);
      if (releaseTimer) clearTimeout(releaseTimer);
      try { blocker.exec('ROLLBACK'); } catch { /* transaction may already have committed */ }
      try { blocker.close(); } catch { /* already closed after release */ }
      if (child.exitCode === null && !child.killed) child.kill('SIGTERM');
    }
  }, 15_000);
});
