import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { createDedupStore } from '../src/lib/dedup-store.js';

const require = createRequire(import.meta.url);
const RealDatabase = require('better-sqlite3') as new (path: string) => {
  prepare(sql: string): { get(...params: unknown[]): unknown };
  pragma(source: string): unknown;
  close(): void;
};

function crashAfterTenantCommit(args: {
  dbPath: string;
  orgId: string;
  projectId: string;
}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const moduleUrl = pathToFileURL(resolve('src/lib/dedup-store.ts')).href;
  const source = `
    const { createDedupStore } = await import(${JSON.stringify(moduleUrl)});
    process.env.NODE_ENV = 'production';
    const store = createDedupStore(${JSON.stringify(args.dbPath)}, {
      requireSqlite: true,
      requireTenantBinding: true,
    });
    store.bindTenant(${JSON.stringify(args.orgId)}, ${JSON.stringify(args.projectId)});
    process.stdout.write('TENANT_COMMIT_RETURNED');
    process.exit(91);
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

describe('SQLite tenant admission after process crash', () => {
  it('preserves the committed tenant scope after the admitting process exits abruptly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-tenant-crash-'));
    const dbPath = join(dir, 'dedup.sqlite');
    const admitted = { orgId: 'org-crash-winner', projectId: 'project-crash' };

    try {
      const crashed = await crashAfterTenantCommit({ dbPath, ...admitted });
      expect(crashed.code).toBe(91);
      expect(crashed.stdout).toBe('TENANT_COMMIT_RETURNED');
      expect(crashed.stderr).toBe('');

      const verify = new RealDatabase(dbPath);
      try {
        const scope = verify.prepare(
          'SELECT org_id AS orgId, project_id AS projectId FROM dedup_scope WHERE singleton = 1'
        ).get() as { orgId: string; projectId: string } | undefined;
        expect(scope).toEqual(admitted);
        expect(verify.pragma('integrity_check', { simple: true })).toBe('ok');
      } finally {
        verify.close();
      }

      const sameTenant = createDedupStore(dbPath, {
        requireSqlite: true,
        requireTenantBinding: true,
      });
      try {
        expect(() => sameTenant.bindTenant(admitted.orgId, admitted.projectId)).not.toThrow();
      } finally {
        sameTenant.close();
      }

      const differentTenant = createDedupStore(dbPath, {
        requireSqlite: true,
        requireTenantBinding: true,
      });
      try {
        expect(() => differentTenant.bindTenant('org-crash-attacker', admitted.projectId))
          .toThrow(/tenant identity mismatch/);
      } finally {
        differentTenant.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
