import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SQLitePendingJournal } from './sqlite-pending-journal.js';

describe('SQLite PENDING journal multi-process write races', () => {
  let directory: string | undefined;

  afterEach(() => {
    if (directory) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  });

  it('serializes competing processes reusing one transition ID with different payloads', async () => {
    directory = mkdtempSync(join(tmpdir(), 'sqlite-pending-race-'));
    const databasePath = join(directory, 'journal.sqlite');
    const childScriptPath = join(directory, 'racer.mjs');
    const helperUrl = pathToFileURL(
      join(process.cwd(), 'tests/security/sqlite-pending-journal.ts'),
    ).href;
    const journal = new SQLitePendingJournal(databasePath);
    journal.close();

    writeFileSync(childScriptPath, [
      "import { writeSync } from 'node:fs';",
      `const { SQLitePendingJournal } = await import(${JSON.stringify(helperUrl)});`,
      'const journal = new SQLitePendingJournal(process.argv[2]);',
      "writeSync(3, 'READY\\n');",
      "process.stdin.once('data', () => {",
      '  try {',
      '    journal.stage(JSON.parse(process.argv[3]));',
      "    process.stdout.write('RESULT:OK\\n');",
      '  } catch (error) {',
      "    process.stdout.write('RESULT:ERR:' + (error?.code ?? 'UNKNOWN') + '\\n');",
      '  } finally {',
      '    journal.close();',
      '  }',
      '});',
    ].join('\n'), 'utf8');

    const base = {
      tenant: 'tenant-race',
      transitionId: 'tx-same-id-race',
      previousSequence: 0,
      previousDigest: 'genesis',
      nextSequence: 1,
    };
    const payloads = [
      { ...base, nextDigest: 'digest-a', proof: 'TEST_ONLY:proof-a' },
      { ...base, nextDigest: 'digest-b', proof: 'TEST_ONLY:proof-b' },
    ];

    const startChild = (payload: typeof payloads[number]) => {
      const child = spawn(
        process.execPath,
        ['--import', 'tsx', childScriptPath, databasePath, JSON.stringify(payload)],
        { cwd: process.cwd(), stdio: ['pipe', 'pipe', 'pipe', 'pipe'] },
      ) as ChildProcessWithoutNullStreams;
      const closed = once(child, 'close');
      const barrier = child.stdio[3];
      if (!barrier) throw new Error('Child readiness pipe was not created');

      let barrierText = '';
      let stdout = '';
      let stderr = '';
      barrier.setEncoding('utf8');
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      const ready = new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Child readiness timed out')), 15_000);
        barrier.on('data', (chunk: string) => {
          barrierText += chunk;
          if (barrierText.includes('READY\\n')) {
            clearTimeout(timeout);
            resolve();
          }
        });
        child.once('error', (error) => {
          clearTimeout(timeout);
          reject(error);
        });
        child.once('close', (code, signal) => {
          if (!barrierText.includes('READY\\n')) {
            clearTimeout(timeout);
            reject(new Error(`Child exited before readiness: code=${code} signal=${signal} stderr=${stderr}`));
          }
        });
      });
      child.stdout.on('data', (chunk: string) => { stdout += chunk; });
      child.stderr.on('data', (chunk: string) => { stderr += chunk; });
      return {
        child,
        ready,
        result: async () => {
          const [code, signal] = await closed;
          return { code, signal, stdout, stderr };
        },
      };
    };

    const racers = payloads.map(startChild);
    try {
      await Promise.all(racers.map((racer) => racer.ready));
      for (const racer of racers) racer.child.stdin.end('GO\n');
      const results = await Promise.all(racers.map((racer) => racer.result()));

      expect(results.map((result) => result.code)).toEqual([0, 0]);
      const outcomes = results.map((result) => result.stdout.trim());
      expect(outcomes.filter((value) => value === 'RESULT:OK')).toHaveLength(1);
      expect(outcomes.filter((value) => value === 'RESULT:ERR:TRANSITION_ID_CONFLICT')).toHaveLength(1);
      expect(results.map((result) => result.stderr).join('\n')).toBe('');

      const reopened = new SQLitePendingJournal(databasePath);
      const stored = reopened.get(base.transitionId);
      reopened.close();
      expect(stored).toBeDefined();
      expect([payloads[0], payloads[1]]).toContainEqual({
        tenant: stored?.tenant,
        transitionId: stored?.transitionId,
        previousSequence: stored?.previousSequence,
        previousDigest: stored?.previousDigest,
        nextSequence: stored?.nextSequence,
        nextDigest: stored?.nextDigest,
        proof: stored?.proof,
      });
    } finally {
      for (const racer of racers) {
        if (racer.child.exitCode === null && racer.child.signalCode === null) {
          racer.child.kill('SIGKILL');
          await once(racer.child, 'close');
        }
      }
    }
  }, 30_000);
});
