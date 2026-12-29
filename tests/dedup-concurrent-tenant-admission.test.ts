import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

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

function runAdmissionChild(args: {
  dbPath: string;
  readyPath: string;
  barrierPath: string;
  orgId: string;
  projectId: string;
}): Promise<{ code: number | null; stdout: string; stderr: string }> {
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
    try {
      const retryDeadline = Date.now() + 5000;
      while (true) {
        try {
          store.bindTenant(${JSON.stringify(args.orgId)}, ${JSON.stringify(args.projectId)});
          process.stdout.write(JSON.stringify({ outcome: 'bound' }));
          break;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (/SQLITE_BUSY|database is locked/i.test(message) && Date.now() < retryDeadline) {
            await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
            continue;
          }
          process.stdout.write(JSON.stringify({ outcome: 'rejected', message }));
          process.exitCode = 2;
          break;
        }
      }
    } finally {
      store.close();
    }
  `;

  return new Promise((resolveResult, rejectResult) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source], {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', rejectResult);
    child.once('close', (code) => resolveResult({ code, stdout, stderr }));
  });
}

describe('SQLite concurrent authenticated tenant admission', () => {
  it('admits exactly one of two simultaneous processes and permanently rejects the other scope', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-tenant-race-'));
    const dbPath = join(dir, 'dedup.sqlite');
    const barrierPath = join(dir, 'start');
    const readyA = join(dir, 'ready-a');
    const readyB = join(dir, 'ready-b');

    try {
      const first = runAdmissionChild({
        dbPath, readyPath: readyA, barrierPath,
        orgId: 'org-race-a', projectId: 'project-race',
      });
      const second = runAdmissionChild({
        dbPath, readyPath: readyB, barrierPath,
        orgId: 'org-race-b', projectId: 'project-race',
      });

      await waitForFiles([readyA, readyB]);
      writeFileSync(barrierPath, 'go');

      const results = await Promise.all([first, second]);
      expect(results.map((result) => result.code).sort()).toEqual([0, 2]);
      const outcomes = results.map((result) => {
        expect(result.stderr).toBe('');
        return JSON.parse(result.stdout) as { outcome: string; message?: string };
      });
      expect(outcomes.filter((result) => result.outcome === 'bound')).toHaveLength(1);
      const rejected = outcomes.find((result) => result.outcome === 'rejected');
      expect(rejected?.message).toMatch(/tenant identity mismatch/);

      const verify = new RealDatabase(dbPath);
      try {
        const scope = verify.prepare(
          'SELECT org_id AS orgId, project_id AS projectId FROM dedup_scope WHERE singleton = 1'
        ).get() as { orgId: string; projectId: string } | undefined;
        expect(scope).toBeDefined();
        expect(['org-race-a', 'org-race-b']).toContain(scope?.orgId);
        expect(scope?.projectId).toBe('project-race');
        const integrity = verify.pragma('integrity_check', { simple: true });
        expect(integrity).toBe('ok');
      } finally {
        verify.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
