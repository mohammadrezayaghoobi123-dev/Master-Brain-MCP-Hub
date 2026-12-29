import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const RealDatabase = require('better-sqlite3') as new (path: string) => {
  prepare(sql: string): { get(...params: unknown[]): unknown };
  pragma(source: string): unknown;
  close(): void;
};

const delay = (ms: number) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms));

async function waitForFiles(paths: string[], timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (paths.every((path) => existsSync(path))) return;
    await delay(10);
  }
  throw new Error(`Timed out waiting for child readiness: ${paths.join(', ')}`);
}

function runCrashAdmissionChild(args: {
  dbPath: string;
  readyPath: string;
  barrierPath: string;
  orgId: string;
  projectId: string;
}): Promise<{ code: number | null; stderr: string }> {
  const moduleUrl = pathToFileURL(resolve('src/lib/dedup-store.ts')).href;
  const source = `
    import { writeFileSync } from 'node:fs';
    const { createDedupStore } = await import(${JSON.stringify(moduleUrl)});
    process.env.NODE_ENV = 'production';
    const store = createDedupStore(${JSON.stringify(args.dbPath)}, {
      requireSqlite: true,
      requireTenantBinding: true,
    });
    writeFileSync(${JSON.stringify(args.readyPath)}, 'ready');
    const deadline = Date.now() + 8000;
    while (! (await import('node:fs')).existsSync(${JSON.stringify(args.barrierPath)})) {
      if (Date.now() > deadline) throw new Error('barrier timeout');
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 5));
    }
    const retryDeadline = Date.now() + 5000;
    while (true) {
      try {
        store.bindTenant(${JSON.stringify(args.orgId)}, ${JSON.stringify(args.projectId)});
        process.exit(91);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/SQLITE_BUSY|database is locked/i.test(message) && Date.now() < retryDeadline) {
          await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
          continue;
        }
        if (/tenant identity mismatch/i.test(message)) process.exit(2);
        process.exit(3);
      }
    }
  `;

  return new Promise((resolveResult, rejectResult) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source], {
      cwd: process.cwd(),
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env },
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', rejectResult);
    child.once('close', (code) => resolveResult({ code, stderr }));
  });
}

describe('SQLite concurrent tenant admission with winner crash', () => {
  it('keeps the winning tenant immutable when its process exits immediately after commit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-tenant-crash-race-'));
    const dbPath = join(dir, 'dedup.sqlite');
    const barrierPath = join(dir, 'start');
    const readyA = join(dir, 'ready-a');
    const readyB = join(dir, 'ready-b');
    const tenants = [
      { orgId: 'org-crash-race-a', projectId: 'project-crash-race', readyPath: readyA },
      { orgId: 'org-crash-race-b', projectId: 'project-crash-race', readyPath: readyB },
    ];

    try {
      const first = runCrashAdmissionChild({ dbPath, barrierPath, ...tenants[0] });
      const second = runCrashAdmissionChild({ dbPath, barrierPath, ...tenants[1] });
      await waitForFiles([readyA, readyB]);
      writeFileSync(barrierPath, 'go');

      const results = await Promise.all([first, second]);
      expect(results.map((result) => result.code).sort()).toEqual([2, 91]);
      expect(results.every((result) => result.stderr === '')).toBe(true);
      const winnerIndex = results.findIndex((result) => result.code === 91);
      expect(winnerIndex).toBeGreaterThanOrEqual(0);
      const winner = tenants[winnerIndex];

      const verify = new RealDatabase(dbPath);
      try {
        const scope = verify.prepare(
          'SELECT org_id AS orgId, project_id AS projectId FROM dedup_scope WHERE singleton = 1'
        ).get() as { orgId: string; projectId: string } | undefined;
        expect(scope).toEqual({ orgId: winner.orgId, projectId: winner.projectId });
        expect(verify.pragma('integrity_check', { simple: true })).toBe('ok');
      } finally {
        verify.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
