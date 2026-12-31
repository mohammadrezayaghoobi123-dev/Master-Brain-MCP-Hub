import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { SQLitePendingJournal } from './sqlite-pending-journal.js';
import { LocalReplica, MonotonicWitness } from './sqlite-witness-protocol-model.js';

describe('SQLite witness protocol process restart', () => {
  let directory: string | undefined;
  let journal: SQLitePendingJournal | undefined;

  afterEach(() => {
    journal?.close();
    journal = undefined;
    if (directory) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  });

  it('recovers a witness-committed PENDING transition in a fresh process after the writer is killed', async () => {
    directory = mkdtempSync(join(tmpdir(), 'sqlite-witness-process-restart-'));
    const databasePath = join(directory, 'journal.sqlite');
    const witnessPath = join(directory, 'witness.json');
    const childScriptPath = join(directory, 'witness-writer.mjs');
    const modelUrl = pathToFileURL(
      join(process.cwd(), 'tests/security/sqlite-witness-protocol-model.ts'),
    ).href;
    const journalUrl = pathToFileURL(
      join(process.cwd(), 'tests/security/sqlite-pending-journal.ts'),
    ).href;

    writeFileSync(childScriptPath, [
      "import { writeFileSync, renameSync, writeSync } from 'node:fs';",
      `const { MonotonicWitness } = await import(${JSON.stringify(modelUrl)});`,
      `const { SQLitePendingJournal } = await import(${JSON.stringify(journalUrl)});`,
      "const witness = new MonotonicWitness('tenant-process', 'genesis');",
      "const proof = witness.proofFor({ transitionId: 'tx-process-restart', previousSequence: 0, previousDigest: 'genesis', nextSequence: 1, nextDigest: 'digest-after-restart' });",
      'const journal = new SQLitePendingJournal(process.argv[2]);',
      "journal.stage({ tenant: proof.tenant, transitionId: proof.transitionId, previousSequence: proof.previousSequence, previousDigest: proof.previousDigest, nextSequence: proof.nextSequence, nextDigest: proof.nextDigest, proof: JSON.stringify(proof) });",
      'witness.advanceCheckpoint(proof);',
      'const snapshot = witness.exportSnapshot();',
      'const temporaryPath = process.argv[3] + ".tmp";',
      'writeFileSync(temporaryPath, JSON.stringify(snapshot), { mode: 0o600 });',
      'renameSync(temporaryPath, process.argv[3]);',
      "writeSync(3, 'WITNESS_COMMITTED\\n');",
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
          reject(new Error('Writer did not persist the witness checkpoint. stderr=' + stderr));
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
          if (barrierOutput.includes('WITNESS_COMMITTED\n')) finish();
        });
        child.once('error', (error) => finish(error));
        child.once('close', (code, signal) => {
          if (!barrierOutput.includes('WITNESS_COMMITTED\n')) {
            finish(new Error(
              'Writer exited before witness commit barrier: code=' + code +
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

    journal = new SQLitePendingJournal(databasePath);
    const pending = journal.get('tx-process-restart');
    expect(pending).toMatchObject({
      tenant: 'tenant-process',
      transitionId: 'tx-process-restart',
      previousSequence: 0,
      previousDigest: 'genesis',
      nextSequence: 1,
      nextDigest: 'digest-after-restart',
      status: 'PENDING',
    });
    expect(pending).toBeDefined();

    const snapshot = JSON.parse(readFileSync(witnessPath, 'utf8')) as unknown;
    const restartedWitness = new (MonotonicWitness as any)(
      'tenant-process',
      'genesis',
      snapshot,
    ) as MonotonicWitness;
    const restartedReplica = new LocalReplica(restartedWitness, {
      sequence: 0,
      digest: 'genesis',
    });
    restartedReplica.restorePending(pending);
    await restartedReplica.recover((transitionId, receipt) => journal!.recordWitnessCommit(transitionId, receipt));

    expect(restartedReplica.protectedRead()).toEqual({
      sequence: 1,
      digest: 'digest-after-restart',
    });
    expect(restartedWitness.readCheckpoint()).toEqual({
      sequence: 1,
      digest: 'digest-after-restart',
    });
  }, 20_000);
});
