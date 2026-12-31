import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SQLitePendingJournal } from './sqlite-pending-journal.js';

async function waitForMarker(
  child: ReturnType<typeof spawn>,
  marker: string,
): Promise<{ stdout: string; stderr: string }> {
  if (!child.stdout || !child.stderr) throw new Error('Child output pipes were not created');
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: Buffer | string) => { stdout += chunk.toString(); });
  child.stderr.on('data', (chunk: Buffer | string) => { stderr += chunk.toString(); });

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('Child did not emit ' + marker + '. stdout=' + stdout + ' stderr=' + stderr));
    }, 15_000);
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve();
    };
    child.stdout?.on('data', () => {
      if (stdout.includes(marker)) finish();
    });
    child.once('error', (error) => finish(error));
    child.once('close', (code, signal) => {
      if (!stdout.includes(marker)) {
        finish(new Error(
          'Child exited before ' + marker + ': code=' + code +
          ' signal=' + signal + ' stderr=' + stderr,
        ));
      }
    });
  });

  return { stdout, stderr };
}

async function killChild(child: ReturnType<typeof spawn>): Promise<void> {
  const closed = once(child, 'close');
  if (!child.kill('SIGKILL')) throw new Error('Could not terminate the child process');
  const [exitCode, exitSignal] = await closed;
  if (exitCode !== null || exitSignal !== 'SIGKILL') {
    throw new Error('Unexpected child termination: code=' + exitCode + ' signal=' + exitSignal);
  }
}

describe('SQLite Witness terminalization process crash boundaries', () => {
  let directory: string | undefined;
  let journal: SQLitePendingJournal | undefined;

  afterEach(() => {
    journal?.close();
    journal = undefined;
    if (directory) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  });

  it('rolls back Witness terminalization when the writer is killed inside the SQLite transaction', async () => {
    directory = mkdtempSync(join(tmpdir(), 'sqlite-terminalization-crash-'));
    const databasePath = join(directory, 'journal.sqlite');
    const childScriptPath = join(directory, 'crash-terminalization.mjs');
    const proof = {
      tenant: 'tenant-terminalization-crash',
      transitionId: 'tx-terminalization-killed-before-commit',
      previousSequence: 20,
      previousDigest: 'digest-20',
      nextSequence: 21,
      nextDigest: 'digest-21',
    };
    const pending = { ...proof, proof: JSON.stringify(proof) };
    const receipt = {
      transitionId: proof.transitionId,
      status: 'committed' as const,
      payload: JSON.stringify([
        'sqlite-witness-reference-model-v1',
        proof.tenant,
        proof.transitionId,
        proof.previousSequence,
        proof.previousDigest,
        proof.nextSequence,
        proof.nextDigest,
      ]),
      checkpoint: { sequence: proof.nextSequence, digest: proof.nextDigest },
    };

    journal = new SQLitePendingJournal(databasePath);
    journal.stage(pending);
    journal.close();
    journal = undefined;

    const helperUrl = pathToFileURL(
      join(process.cwd(), 'tests/security/sqlite-pending-journal.ts'),
    ).href;
    writeFileSync(childScriptPath, [
      "import { writeSync } from 'node:fs';",
      'const { SQLitePendingJournal } = await import(' + JSON.stringify(helperUrl) + ');',
      'const journal = new SQLitePendingJournal(process.argv[2]);',
      "journal.database.function('hold_before_commit', () => {",
      "  writeSync(1, 'UPDATE_LOCKED\\n');",
      '  const wait = new Int32Array(new SharedArrayBuffer(4));',
      '  while (true) Atomics.wait(wait, 0, 0, 1000);',
      '});',
      "journal.database.exec(\"CREATE TRIGGER hold_commit BEFORE UPDATE ON pending_transitions WHEN OLD.status = 'PENDING' BEGIN SELECT hold_before_commit(); END;\");",
      'const receipt = JSON.parse(process.argv[3]);',
      'journal.recordWitnessCommit(receipt.transitionId, receipt);',
    ].join('\n'), 'utf8');

    const child = spawn(
      process.execPath,
      ['--import', 'tsx', childScriptPath, databasePath, JSON.stringify(receipt)],
      { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] },
    );
    try {
      await waitForMarker(child, 'UPDATE_LOCKED\n');
      await killChild(child);
    } catch (error) {
      if (child.exitCode === null && child.signalCode === null) {
        const closed = once(child, 'close');
        child.kill('SIGKILL');
        await closed;
      }
      throw error;
    }

    const cleanup = new Database(databasePath);
    cleanup.exec('DROP TRIGGER hold_commit');
    cleanup.close();
    journal = new SQLitePendingJournal(databasePath);
    expect(journal.get(proof.transitionId)).toEqual({ ...pending, status: 'PENDING' });
    expect(journal.listPending()).toEqual([{ ...pending, status: 'PENDING' }]);

    expect(journal.recordWitnessCommit(proof.transitionId, receipt)).toEqual({
      transitionId: proof.transitionId,
      status: 'COMMITTED',
      witnessReceipt: JSON.stringify(receipt),
    });
    expect(journal.get(proof.transitionId)?.status).toBe('COMMITTED');
    expect(journal.listPending()).toEqual([]);
  }, 20_000);

  it('replays durable Witness terminalization after the writer dies before caller acknowledgement', async () => {
    directory = mkdtempSync(join(tmpdir(), 'sqlite-terminalization-ack-'));
    const databasePath = join(directory, 'journal.sqlite');
    const childScriptPath = join(directory, 'terminalized-before-ack.mjs');
    const proof = {
      tenant: 'tenant-terminalization-ack',
      transitionId: 'tx-terminalization-before-ack',
      previousSequence: 30,
      previousDigest: 'digest-30',
      nextSequence: 31,
      nextDigest: 'digest-31',
    };
    const pending = { ...proof, proof: JSON.stringify(proof) };
    const receipt = {
      transitionId: proof.transitionId,
      status: 'committed' as const,
      payload: JSON.stringify([
        'sqlite-witness-reference-model-v1',
        proof.tenant,
        proof.transitionId,
        proof.previousSequence,
        proof.previousDigest,
        proof.nextSequence,
        proof.nextDigest,
      ]),
      checkpoint: { sequence: proof.nextSequence, digest: proof.nextDigest },
    };

    journal = new SQLitePendingJournal(databasePath);
    journal.stage(pending);
    journal.close();
    journal = undefined;

    const helperUrl = pathToFileURL(
      join(process.cwd(), 'tests/security/sqlite-pending-journal.ts'),
    ).href;
    writeFileSync(childScriptPath, [
      "import { writeSync } from 'node:fs';",
      'const { SQLitePendingJournal } = await import(' + JSON.stringify(helperUrl) + ');',
      'const journal = new SQLitePendingJournal(process.argv[2]);',
      'const receipt = JSON.parse(process.argv[3]);',
      'const acknowledgement = journal.recordWitnessCommit(receipt.transitionId, receipt);',
      "writeSync(1, 'TERMINALIZATION_RETURNED\\n' + JSON.stringify(acknowledgement) + '\\n');",
      'const wait = new Int32Array(new SharedArrayBuffer(4));',
      'while (true) Atomics.wait(wait, 0, 0, 1000);',
    ].join('\n'), 'utf8');

    const child = spawn(
      process.execPath,
      ['--import', 'tsx', childScriptPath, databasePath, JSON.stringify(receipt)],
      { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] },
    );
    try {
      const output = await waitForMarker(child, 'TERMINALIZATION_RETURNED\n');
      expect(output.stdout).toContain(JSON.stringify({
        transitionId: proof.transitionId,
        status: 'COMMITTED',
        witnessReceipt: JSON.stringify(receipt),
      }));
      await killChild(child);
    } catch (error) {
      if (child.exitCode === null && child.signalCode === null) {
        const closed = once(child, 'close');
        child.kill('SIGKILL');
        await closed;
      }
      throw error;
    }

    journal = new SQLitePendingJournal(databasePath);
    expect(journal.get(proof.transitionId)).toEqual({
      ...pending,
      status: 'COMMITTED',
      witnessReceipt: JSON.stringify(receipt),
    });
    expect(journal.listPending()).toEqual([]);
    expect(journal.recordWitnessCommit(proof.transitionId, receipt)).toEqual({
      transitionId: proof.transitionId,
      status: 'COMMITTED',
      witnessReceipt: JSON.stringify(receipt),
    });
    expect(journal.get(proof.transitionId)?.status).toBe('COMMITTED');
  }, 20_000);
});
