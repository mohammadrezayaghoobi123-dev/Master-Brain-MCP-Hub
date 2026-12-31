import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { SQLitePendingJournal } from './sqlite-pending-journal.js';
import { LocalReplica, MonotonicWitness } from './sqlite-witness-protocol-model.js';

describe('SQLite PENDING recovery when process dies before witness advance', () => {
  let directory: string | undefined;
  let journal: SQLitePendingJournal | undefined;

  afterEach(() => {
    journal?.close();
    journal = undefined;
    if (directory) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  });

  it('replays a durable PENDING proof from a fresh process while witness remains at predecessor', async () => {
    directory = mkdtempSync(join(tmpdir(), 'sqlite-witness-pre-advance-'));
    const databasePath = join(directory, 'pending.sqlite');
    const witnessPath = join(directory, 'witness.json');
    const childScriptPath = join(directory, 'pending-writer.mjs');
    const modelUrl = pathToFileURL(
      join(process.cwd(), 'tests/security/sqlite-witness-protocol-model.ts'),
    ).href;
    const journalUrl = pathToFileURL(
      join(process.cwd(), 'tests/security/sqlite-pending-journal.ts'),
    ).href;

    writeFileSync(childScriptPath, [
      "import { writeFileSync, writeSync } from 'node:fs';",
      `const { MonotonicWitness } = await import(${JSON.stringify(modelUrl)});`,
      `const { SQLitePendingJournal } = await import(${JSON.stringify(journalUrl)});`,
      "const witness = new MonotonicWitness('tenant-pre-advance', 'genesis');",
      "const proof = witness.proofFor({ transitionId: 'tx-pre-advance-crash', previousSequence: 0, previousDigest: 'genesis', nextSequence: 1, nextDigest: 'digest-replayed-after-crash' });",
      'const journal = new SQLitePendingJournal(process.argv[2]);',
      "journal.stage({ tenant: proof.tenant, transitionId: proof.transitionId, previousSequence: proof.previousSequence, previousDigest: proof.previousDigest, nextSequence: proof.nextSequence, nextDigest: proof.nextDigest, proof: JSON.stringify(proof) });",
      'writeFileSync(process.argv[3], JSON.stringify(witness.exportSnapshot()), { mode: 0o600 });',
      "writeSync(3, 'PENDING_DURABLE_WITNESS_UNCHANGED\\n');",
      'const wait = new Int32Array(new SharedArrayBuffer(4));',
      'while (true) Atomics.wait(wait, 0, 0, 1000);',
    ].join('\n'), 'utf8');

    const child = spawn(
      process.execPath,
      ['--import', 'tsx', childScriptPath, databasePath, witnessPath],
      { cwd: process.cwd(), stdio: ['ignore', 'ignore', 'pipe', 'pipe'] },
    );
    const barrier = child.stdio[3];
    if (!barrier) throw new Error('Child synchronization pipe was not created');

    let barrierOutput = '';
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });

    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const timeout = setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(new Error('Writer did not reach durable PENDING barrier. stderr=' + stderr));
        }, 15_000);
        const finish = (error?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          if (error) reject(error);
          else resolve();
        };
        barrier.on('data', (chunk: Buffer | string) => {
          barrierOutput += chunk.toString();
          if (barrierOutput.includes('PENDING_DURABLE_WITNESS_UNCHANGED\n')) finish();
        });
        child.once('error', (error) => finish(error));
        child.once('close', (code, signal) => {
          if (!barrierOutput.includes('PENDING_DURABLE_WITNESS_UNCHANGED\n')) {
            finish(new Error(
              'Writer exited before durable PENDING barrier: code=' + code +
              ' signal=' + signal + ' stderr=' + stderr,
            ));
          }
        });
      });
    } catch (error) {
      if (child.exitCode === null && child.signalCode === null) {
        const closed = once(child, 'close');
        child.kill('SIGKILL');
        await closed;
      }
      throw error;
    }

    const closed = once(child, 'close');
    expect(child.kill('SIGKILL')).toBe(true);
    const [exitCode, exitSignal] = await closed;
    expect(exitCode).toBeNull();
    expect(exitSignal).toBe('SIGKILL');

    const snapshot = JSON.parse(readFileSync(witnessPath, 'utf8')) as unknown;
    const restartedWitness = new (MonotonicWitness as any)(
      'tenant-pre-advance',
      'genesis',
      snapshot,
    ) as MonotonicWitness;
    expect(restartedWitness.readCheckpoint()).toEqual({ sequence: 0, digest: 'genesis' });

    journal = new SQLitePendingJournal(databasePath);
    const pending = journal.get('tx-pre-advance-crash');
    expect(pending).toBeDefined();
    const restartedReplica = new LocalReplica(restartedWitness, {
      sequence: 0,
      digest: 'genesis',
    });
    restartedReplica.restorePending(pending);

    await expect(restartedReplica.recover((transitionId, receipt) => journal!.recordWitnessCommit(transitionId, receipt))).resolves.toEqual({
      sequence: 1,
      digest: 'digest-replayed-after-crash',
    });
    expect(restartedReplica.protectedRead()).toEqual({
      sequence: 1,
      digest: 'digest-replayed-after-crash',
    });
    expect(restartedWitness.readCheckpoint()).toEqual({
      sequence: 1,
      digest: 'digest-replayed-after-crash',
    });
  }, 20_000);
});
