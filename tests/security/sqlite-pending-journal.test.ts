import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SQLitePendingJournal } from './sqlite-pending-journal.js';

describe('SQLite PENDING journal durability and replay safety', () => {
  let directory: string | undefined;
  let journal: SQLitePendingJournal | undefined;
  let secondaryJournal: SQLitePendingJournal | undefined;

  afterEach(() => {
    journal?.close();
    journal = undefined;
    secondaryJournal?.close();
    secondaryJournal = undefined;
    if (directory) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  });

  it('rejects malformed PENDING records before opening a SQLite transaction', () => {
    directory = mkdtempSync(join(tmpdir(), 'sqlite-pending-journal-'));
    const databasePath = join(directory, 'journal.sqlite');
    journal = new SQLitePendingJournal(databasePath);
    const valid = {
      tenant: 'tenant-a',
      transitionId: 'tx-valid',
      previousSequence: 0,
      previousDigest: 'genesis',
      nextSequence: 1,
      nextDigest: 'digest-1',
      proof: 'TEST_ONLY:proof',
    };
    const malformed: unknown[] = [
      null,
      [],
      { ...valid, tenant: 17 },
      { ...valid, transitionId: {} },
      { ...valid, previousDigest: 17 },
      { ...valid, nextDigest: false },
      { ...valid, proof: [] },
      { ...valid, previousSequence: Number.MAX_SAFE_INTEGER },
      { ...valid, nextSequence: Number.MAX_SAFE_INTEGER },
    ];

    for (const record of malformed) {
      expect(() => journal?.stage(record as never)).toThrow(
        expect.objectContaining({ code: 'INVALID_PENDING_RECORD' }),
      );
    }
    expect(journal.listPending()).toEqual([]);
  });

  it('retains the exact PENDING proof across database close and process-style reopen', () => {
    directory = mkdtempSync(join(tmpdir(), 'sqlite-pending-journal-'));
    const databasePath = join(directory, 'journal.sqlite');
    const pending = {
      tenant: 'tenant-a',
      transitionId: 'tx-durable-1',
      previousSequence: 4,
      previousDigest: 'digest-4',
      nextSequence: 5,
      nextDigest: 'digest-5',
      proof: 'TEST_ONLY:proof-payload',
    };

    journal = new SQLitePendingJournal(databasePath);
    journal.stage(pending);
    expect(journal.get(pending.transitionId)).toEqual({
      ...pending,
      status: 'PENDING',
    });

    journal.close();
    journal = new SQLitePendingJournal(databasePath);

    expect(journal.get(pending.transitionId)).toEqual({
      ...pending,
      status: 'PENDING',
    });
    expect(journal.listPending()).toEqual([{
      ...pending,
      status: 'PENDING',
    }]);
  });

  it('retains a committed PENDING record after the writer process exits without closing SQLite', () => {
    directory = mkdtempSync(join(tmpdir(), 'sqlite-pending-journal-'));
    const databasePath = join(directory, 'journal.sqlite');
    const childScriptPath = join(directory, 'writer.mjs');
    const pending = {
      tenant: 'tenant-process',
      transitionId: 'tx-process-exit-1',
      previousSequence: 8,
      previousDigest: 'digest-8',
      nextSequence: 9,
      nextDigest: 'digest-9',
      proof: 'TEST_ONLY:process-exit-proof',
    };
    const helperUrl = pathToFileURL(
      join(process.cwd(), 'tests/security/sqlite-pending-journal.ts'),
    ).href;
    writeFileSync(childScriptPath, [
      `const { SQLitePendingJournal } = await import(${JSON.stringify(helperUrl)});`,
      'const journal = new SQLitePendingJournal(process.argv[2]);',
      'journal.stage(JSON.parse(process.argv[3]));',
      'process.exit(0);',
    ].join('\n'), 'utf8');

    const child = spawnSync(
      process.execPath,
      ['--import', 'tsx', childScriptPath, databasePath, JSON.stringify(pending)],
      { cwd: process.cwd(), encoding: 'utf8', timeout: 15_000 },
    );
    expect(child.error, child.stderr).toBeUndefined();
    expect(child.status, `stdout: ${child.stdout}\nstderr: ${child.stderr}`).toBe(0);

    journal = new SQLitePendingJournal(databasePath);
    expect(journal.get(pending.transitionId)).toEqual({
      ...pending,
      status: 'PENDING',
    });
    expect(journal.listPending()).toEqual([{
      ...pending,
      status: 'PENDING',
    }]);
  });

  it('treats an identical transition ID and payload as an idempotent retry', () => {
    directory = mkdtempSync(join(tmpdir(), 'sqlite-pending-journal-'));
    journal = new SQLitePendingJournal(join(directory, 'journal.sqlite'));
    const pending = {
      tenant: 'tenant-a',
      transitionId: 'tx-idempotent-1',
      previousSequence: 0,
      previousDigest: 'genesis',
      nextSequence: 1,
      nextDigest: 'digest-1',
      proof: 'TEST_ONLY:proof-1',
    };

    journal.stage(pending);
    expect(() => journal?.stage({ ...pending })).not.toThrow();
    expect(journal.listPending()).toEqual([{ ...pending, status: 'PENDING' }]);
  });


  it('rejects an idempotent stage retry when the committed Witness receipt was tampered with', () => {
    directory = mkdtempSync(join(tmpdir(), 'sqlite-pending-journal-'));
    const databasePath = join(directory, 'journal.sqlite');
    journal = new SQLitePendingJournal(databasePath);
    const proof = {
      tenant: 'tenant-stage-replay',
      transitionId: 'tx-stage-replay-tampered-receipt',
      previousSequence: 0,
      previousDigest: 'genesis',
      nextSequence: 1,
      nextDigest: 'digest-stage-replay',
      signature: 'TEST_ONLY:signature',
    };
    const pending = {
      tenant: proof.tenant,
      transitionId: proof.transitionId,
      previousSequence: proof.previousSequence,
      previousDigest: proof.previousDigest,
      nextSequence: proof.nextSequence,
      nextDigest: proof.nextDigest,
      proof: JSON.stringify(proof),
    };
    journal.stage(pending);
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
      checkpoint: { sequence: 1, digest: proof.nextDigest },
    };
    journal.recordWitnessCommit(proof.transitionId, receipt);

    const tamper = new Database(databasePath);
    tamper.prepare(
      'UPDATE pending_transitions SET witness_receipt = ? WHERE transition_id = ?',
    ).run(
      JSON.stringify({ ...receipt, payload: `${receipt.payload}:tampered` }),
      proof.transitionId,
    );
    tamper.close();

    expect(() => journal?.stage(pending)).toThrow(
      expect.objectContaining({ code: 'WITNESS_RECEIPT_MISMATCH' }),
    );
  });

  it('atomically records the exact Witness receipt and removes the row from the PENDING set', () => {
    directory = mkdtempSync(join(tmpdir(), 'sqlite-pending-journal-'));
    const databasePath = join(directory, 'journal.sqlite');
    journal = new SQLitePendingJournal(databasePath);
    const proof = {
      tenant: 'tenant-a',
      transitionId: 'tx-terminal-1',
      previousSequence: 0,
      previousDigest: 'genesis',
      nextSequence: 1,
      nextDigest: 'digest-1',
      signature: 'TEST_ONLY:signature',
    };
    journal.stage({
      tenant: proof.tenant,
      transitionId: proof.transitionId,
      previousSequence: proof.previousSequence,
      previousDigest: proof.previousDigest,
      nextSequence: proof.nextSequence,
      nextDigest: proof.nextDigest,
      proof: JSON.stringify(proof),
    });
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
      checkpoint: { sequence: 1, digest: 'digest-1' },
    };

    journal.recordWitnessCommit(proof.transitionId, receipt);
    expect(journal.get(proof.transitionId)).toEqual({
      tenant: proof.tenant,
      transitionId: proof.transitionId,
      previousSequence: 0,
      previousDigest: 'genesis',
      nextSequence: 1,
      nextDigest: 'digest-1',
      proof: JSON.stringify(proof),
      status: 'COMMITTED',
      witnessReceipt: JSON.stringify(receipt),
    });
    expect(journal.listPending()).toEqual([]);
    expect(() => journal?.recordWitnessCommit(proof.transitionId, receipt)).not.toThrow();

    journal.close();
    journal = new SQLitePendingJournal(databasePath);
    expect(journal.get(proof.transitionId)?.status).toBe('COMMITTED');
    expect(journal.listPending()).toEqual([]);
  });

  it('fails closed when a persisted pending proof is not a JSON object', () => {
    directory = mkdtempSync(join(tmpdir(), 'sqlite-pending-journal-'));
    journal = new SQLitePendingJournal(join(directory, 'journal.sqlite'));
    journal.stage({
      tenant: 'tenant-a',
      transitionId: 'tx-terminal-malformed-proof',
      previousSequence: 0,
      previousDigest: 'genesis',
      nextSequence: 1,
      nextDigest: 'digest-1',
      proof: 'null',
    });
    const receipt = {
      transitionId: 'tx-terminal-malformed-proof',
      status: 'committed' as const,
      payload: '[]',
      checkpoint: { sequence: 1, digest: 'digest-1' },
    };

    expect(() => journal?.recordWitnessCommit(
      'tx-terminal-malformed-proof',
      receipt,
    )).toThrow(expect.objectContaining({ code: 'WITNESS_RECEIPT_MISMATCH' }));
    expect(journal.get('tx-terminal-malformed-proof')?.status).toBe('PENDING');
    expect(journal.listPending()).toHaveLength(1);
  });

  it('rejects a Witness receipt that does not match the PENDING proof without terminalizing it', () => {
    directory = mkdtempSync(join(tmpdir(), 'sqlite-pending-journal-'));
    journal = new SQLitePendingJournal(join(directory, 'journal.sqlite'));
    const proof = {
      tenant: 'tenant-a',
      transitionId: 'tx-terminal-mismatch',
      previousSequence: 2,
      previousDigest: 'digest-2',
      nextSequence: 3,
      nextDigest: 'digest-3',
      signature: 'TEST_ONLY:signature',
    };
    journal.stage({
      tenant: proof.tenant,
      transitionId: proof.transitionId,
      previousSequence: proof.previousSequence,
      previousDigest: proof.previousDigest,
      nextSequence: proof.nextSequence,
      nextDigest: proof.nextDigest,
      proof: JSON.stringify(proof),
    });
    const wrongReceipt = {
      transitionId: proof.transitionId,
      status: 'committed' as const,
      payload: JSON.stringify([
        'sqlite-witness-reference-model-v1',
        proof.tenant,
        proof.transitionId,
        proof.previousSequence,
        proof.previousDigest,
        proof.nextSequence,
        'attacker-digest',
      ]),
      checkpoint: { sequence: 3, digest: 'attacker-digest' },
    };

    expect(() => journal?.recordWitnessCommit(proof.transitionId, wrongReceipt)).toThrow(
      expect.objectContaining({ code: 'WITNESS_RECEIPT_MISMATCH' }),
    );
    expect(journal.get(proof.transitionId)?.status).toBe('PENDING');
    expect(journal.listPending()).toHaveLength(1);
  });

  it('rejects reuse of a transition ID with a different payload without changing the original record', () => {
    directory = mkdtempSync(join(tmpdir(), 'sqlite-pending-journal-'));
    journal = new SQLitePendingJournal(join(directory, 'journal.sqlite'));
    const pending = {
      tenant: 'tenant-a',
      transitionId: 'tx-conflict-1',
      previousSequence: 0,
      previousDigest: 'genesis',
      nextSequence: 1,
      nextDigest: 'digest-1',
      proof: 'TEST_ONLY:proof-1',
    };

    journal.stage(pending);
    expect(() => journal?.stage({ ...pending, nextDigest: 'attacker-digest' }))
      .toThrowError(expect.objectContaining({ code: 'TRANSITION_ID_CONFLICT' }));
    expect(journal.get(pending.transitionId)).toEqual({ ...pending, status: 'PENDING' });
    expect(journal.listPending()).toHaveLength(1);
  });

  it('rejects a conflicting transition ID submitted through a second SQLite connection', () => {
    directory = mkdtempSync(join(tmpdir(), 'sqlite-pending-journal-'));
    const databasePath = join(directory, 'journal.sqlite');
    const first = new SQLitePendingJournal(databasePath);
    secondaryJournal = new SQLitePendingJournal(databasePath);
    const second = secondaryJournal;
    journal = first;

    const firstPayload = {
      tenant: 'tenant-a',
      transitionId: 'tx-competing-id-1',
      previousSequence: 0,
      previousDigest: 'genesis',
      nextSequence: 1,
      nextDigest: 'digest-first',
      proof: 'TEST_ONLY:proof-first',
    };
    const secondPayload = {
      ...firstPayload,
      nextDigest: 'digest-second',
      proof: 'TEST_ONLY:proof-second',
    };

    first.stage(firstPayload);
    expect(() => second.stage(secondPayload)).toThrowError(
      expect.objectContaining({ code: 'TRANSITION_ID_CONFLICT' }),
    );
    const stored = first.get(firstPayload.transitionId);
    expect(stored).toBeDefined();
    expect([firstPayload, secondPayload]).toContainEqual({
      tenant: stored?.tenant,
      transitionId: stored?.transitionId,
      previousSequence: stored?.previousSequence,
      previousDigest: stored?.previousDigest,
      nextSequence: stored?.nextSequence,
      nextDigest: stored?.nextDigest,
      proof: stored?.proof,
    });
    expect(second.get(firstPayload.transitionId)).toEqual(stored);
    expect(first.listPending()).toHaveLength(1);
    second.close();
    secondaryJournal = undefined;
  });

  it('preserves the committed row when the writer is killed after stage returns but before caller acknowledgement', async () => {
    directory = mkdtempSync(join(tmpdir(), 'sqlite-pending-journal-'));
    const databasePath = join(directory, 'journal.sqlite');
    const childScriptPath = join(directory, 'commit-before-ack.mjs');
    const pending = {
      tenant: 'tenant-commit-ack',
      transitionId: 'tx-commit-before-ack-1',
      previousSequence: 14,
      previousDigest: 'digest-14',
      nextSequence: 15,
      nextDigest: 'digest-15',
      proof: 'TEST_ONLY:commit-before-ack-proof',
    };
    const helperUrl = pathToFileURL(
      join(process.cwd(), 'tests/security/sqlite-pending-journal.ts'),
    ).href;

    journal = new SQLitePendingJournal(databasePath);
    journal.close();
    journal = undefined;

    writeFileSync(childScriptPath, [
      "import { writeSync } from 'node:fs';",
      "const { SQLitePendingJournal } = await import(" + JSON.stringify(helperUrl) + ");",
      'const journal = new SQLitePendingJournal(process.argv[2]);',
      'journal.stage(JSON.parse(process.argv[3]));',
      "writeSync(3, 'STAGE_RETURNED\\n');",
      'const wait = new Int32Array(new SharedArrayBuffer(4));',
      'while (true) Atomics.wait(wait, 0, 0, 1000);',
    ].join('\n'), 'utf8');

    const child = spawn(
      process.execPath,
      ['--import', 'tsx', childScriptPath, databasePath, JSON.stringify(pending)],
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
          reject(new Error('Writer did not return from stage(). stderr=' + stderr));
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
          if (barrierOutput.includes('STAGE_RETURNED\n')) finish();
        });
        child.once('error', (error) => finish(error));
        child.once('close', (code, signal) => {
          if (!barrierOutput.includes('STAGE_RETURNED\n')) {
            finish(new Error(
              'Writer exited before stage() returned: code=' + code +
              ' signal=' + signal + ' stderr=' + stderr,
            ));
          }
        });
      });
    } catch (error) {
      if (child.exitCode === null && child.signalCode === null) {
        const failedChildClosed = once(child, 'close');
        child.kill('SIGKILL');
        await failedChildClosed;
      }
      throw error;
    }

    const closed = once(child, 'close');
    expect(child.kill('SIGKILL')).toBe(true);
    const [exitCode, exitSignal] = await closed;
    expect(exitCode).toBeNull();
    expect(exitSignal).toBe('SIGKILL');

    journal = new SQLitePendingJournal(databasePath);
    const committed = { ...pending, status: 'PENDING' as const };
    expect(journal.get(pending.transitionId)).toEqual(committed);
    expect(journal.listPending()).toEqual([committed]);

    journal.stage(pending);
    expect(journal.get(pending.transitionId)).toEqual(committed);
    expect(journal.listPending()).toEqual([committed]);
  }, 20_000);

  it('leaves no PENDING row when the writer process is forcibly terminated during an uncommitted write', async () => {
    directory = mkdtempSync(join(tmpdir(), 'sqlite-pending-journal-'));
    const databasePath = join(directory, 'journal.sqlite');
    const childScriptPath = join(directory, 'crash-writer.mjs');
    const pending = {
      tenant: 'tenant-crash',
      transitionId: 'tx-killed-before-commit-1',
      previousSequence: 11,
      previousDigest: 'digest-11',
      nextSequence: 12,
      nextDigest: 'digest-12',
      proof: 'TEST_ONLY:crash-boundary-proof',
    };

    journal = new SQLitePendingJournal(databasePath);
    journal.close();
    journal = undefined;

    writeFileSync(childScriptPath, [
      "import { createRequire } from 'node:module';",
      "const require = createRequire(" + JSON.stringify(join(process.cwd(), 'package.json')) + ");",
      "const Database = require('better-sqlite3');",
      "const { writeSync } = require('node:fs');",
      'const db = new Database(process.argv[2]);',
      "db.pragma('journal_mode = WAL');",
      "db.pragma('synchronous = FULL');",
      "db.function('hold_before_commit', () => {",
      "  writeSync(1, 'TRANSACTION_OPEN\\n');",
      '  const wait = new Int32Array(new SharedArrayBuffer(4));',
      '  while (true) Atomics.wait(wait, 0, 0, 1000);',
      '});',
      "db.exec('CREATE TRIGGER hold_pending_insert BEFORE INSERT ON pending_transitions BEGIN SELECT hold_before_commit(); END;');",
      "const insert = db.prepare(\"INSERT INTO pending_transitions (transition_id, tenant, previous_sequence, previous_digest, next_sequence, next_digest, proof, status) VALUES (@transitionId, @tenant, @previousSequence, @previousDigest, @nextSequence, @nextDigest, @proof, 'PENDING')\");",
      'const write = db.transaction((record) => insert.run(record));',
      'write(JSON.parse(process.argv[3]));',
    ].join('\n'), 'utf8');

    const child = spawn(
      process.execPath,
      [childScriptPath, databasePath, JSON.stringify(pending)],
      { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });

    try {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(
          new Error(`Writer did not reach the open-transaction barrier. stdout=${stdout} stderr=${stderr}`),
        ), 15_000);
        child.once('error', (error) => {
          clearTimeout(timeout);
          reject(error);
        });
        child.stdout.on('data', () => {
          if (stdout.includes('TRANSACTION_OPEN\n')) {
            clearTimeout(timeout);
            resolve();
          }
        });
        child.once('close', (code, signal) => {
          if (!stdout.includes('TRANSACTION_OPEN\n')) {
            clearTimeout(timeout);
            reject(new Error(`Writer exited before transaction barrier: code=${code} signal=${signal} stderr=${stderr}`));
          }
        });
      });

      child.kill('SIGKILL');
      const [exitCode, exitSignal] = await once(child, 'close');
      expect(exitCode).toBeNull();
      expect(exitSignal).toBe('SIGKILL');
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await once(child, 'close');
      }
    }

    journal = new SQLitePendingJournal(databasePath);
    expect(journal.get(pending.transitionId)).toBeUndefined();
    expect(journal.listPending()).toEqual([]);
  });

  it('leaves no partial PENDING row when SQLite aborts the insert transaction', () => {
    directory = mkdtempSync(join(tmpdir(), 'sqlite-pending-journal-'));
    const databasePath = join(directory, 'journal.sqlite');
    journal = new SQLitePendingJournal(databasePath);
    const injector = new Database(databasePath);
    injector.exec(`
      CREATE TRIGGER reject_pending_insert
      BEFORE INSERT ON pending_transitions
      BEGIN
        SELECT RAISE(ABORT, 'injected insert failure');
      END;
    `);

    const pending = {
      tenant: 'tenant-a',
      transitionId: 'tx-aborted-insert-1',
      previousSequence: 0,
      previousDigest: 'genesis',
      nextSequence: 1,
      nextDigest: 'digest-never-committed',
      proof: 'TEST_ONLY:proof-aborted',
    };

    expect(() => journal?.stage(pending)).toThrow(/injected insert failure/);
    injector.exec('DROP TRIGGER reject_pending_insert');
    injector.close();
    expect(journal.get(pending.transitionId)).toBeUndefined();

    journal.close();
    journal = new SQLitePendingJournal(databasePath);
    expect(journal.get(pending.transitionId)).toBeUndefined();
    expect(journal.listPending()).toEqual([]);
  });

  it('serializes concurrent stage and commit retries across independent processes', async () => {
    directory = mkdtempSync(join(tmpdir(), 'sqlite-pending-journal-'));
    const databasePath = join(directory, 'journal.sqlite');
    const childScriptPath = join(directory, 'concurrent-journal.mjs');
    const proof = {
      tenant: 'tenant-concurrent-stage',
      transitionId: 'tx-concurrent-identical-stage',
      previousSequence: 0,
      previousDigest: 'genesis',
      nextSequence: 1,
      nextDigest: 'digest-concurrent-stage',
      signature: 'TEST_ONLY:concurrent-stage-proof',
    };
    const pending = {
      tenant: proof.tenant,
      transitionId: proof.transitionId,
      previousSequence: proof.previousSequence,
      previousDigest: proof.previousDigest,
      nextSequence: proof.nextSequence,
      nextDigest: proof.nextDigest,
      proof: JSON.stringify(proof),
    };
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
    journal.close();
    journal = undefined;

    const helperUrl = pathToFileURL(
      join(process.cwd(), 'tests/security/sqlite-pending-journal.ts'),
    ).href;
    writeFileSync(childScriptPath, [
      "import { writeSync } from 'node:fs';",
      'const { SQLitePendingJournal } = await import(' + JSON.stringify(helperUrl) + ');',
      'const journal = new SQLitePendingJournal(process.argv[2]);',
      'const record = JSON.parse(process.argv[3]);',
      "const hold = process.argv[4] === 'hold';",
      'const action = process.argv[5];',
      'const receipt = JSON.parse(process.argv[6]);',
      'const database = journal.database;',
      'database.function(\'hold_before_write\', () => {',
      '  if (hold) {',
      "    writeSync(1, 'WRITE_LOCKED\\n');",
      '    const wait = new Int32Array(new SharedArrayBuffer(4));',
      '    Atomics.wait(wait, 0, 0, 1500);',
      '  }',
      '});',
      "if (hold && action === 'stage') database.exec('CREATE TRIGGER hold_stage_insert BEFORE INSERT ON pending_transitions BEGIN SELECT hold_before_write(); END;');",
      "if (hold && action === 'commit') database.exec(\"CREATE TRIGGER hold_stage_commit BEFORE UPDATE ON pending_transitions WHEN OLD.status = 'PENDING' BEGIN SELECT hold_before_write(); END;\");",
      "writeSync(1, 'READY\\n');",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.once('data', () => {",
      '  try {',
      "    if (action === 'stage') journal.stage(record);",
      "    else if (action === 'commit') journal.recordWitnessCommit(record.transitionId, receipt);",
      "    else throw new Error('Unknown journal action');",
      "    writeSync(1, 'OP_OK\\n');",
      '    journal.close();',
      '    process.exit(0);',
      '  } catch (error) {',
      "    writeSync(1, 'OP_ERROR:' + (error?.message ?? String(error)) + '\\n');",
      '    process.exit(1);',
      '  }',
      '});',
    ].join('\n'), 'utf8');

    const spawnWriter = (mode: string, action: string) => {
      const child = spawn(
        process.execPath,
        [
          '--import', 'tsx', childScriptPath, databasePath,
          JSON.stringify(pending), mode, action, JSON.stringify(receipt),
        ],
        { cwd: process.cwd(), stdio: ['pipe', 'pipe', 'pipe'] },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => { stdout += chunk; });
      child.stderr.on('data', (chunk: string) => { stderr += chunk; });
      return { child, get stdout() { return stdout; }, get stderr() { return stderr; } };
    };
    const waitForMarker = async (
      writer: ReturnType<typeof spawnWriter>,
      marker: string,
    ): Promise<void> => {
      if (writer.stdout.includes(marker)) return;
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(
          new Error('Writer did not emit ' + marker + '. stdout=' + writer.stdout + ' stderr=' + writer.stderr),
        ), 10_000);
        const check = () => {
          if (!writer.stdout.includes(marker)) return;
          clearTimeout(timeout);
          resolve();
        };
        writer.child.stdout.on('data', check);
        writer.child.once('error', (error) => {
          clearTimeout(timeout);
          reject(error);
        });
        writer.child.once('close', (code, signal) => {
          if (!writer.stdout.includes(marker)) {
            clearTimeout(timeout);
            reject(new Error(
              'Writer closed before ' + marker + ': code=' + code + ' signal=' + signal +
              ' stderr=' + writer.stderr,
            ));
          }
        });
        check();
      });
    };
    const runConcurrentPair = async (action: string): Promise<void> => {
      const first = spawnWriter('hold', action);
      const second = spawnWriter('normal', action);
      try {
        await Promise.all([waitForMarker(first, 'READY\n'), waitForMarker(second, 'READY\n')]);
        first.child.stdin.write('GO\n');
        await waitForMarker(first, 'WRITE_LOCKED\n');
        second.child.stdin.write('GO\n');

        const [firstExit, secondExit] = await Promise.all([
          once(first.child, 'close'),
          once(second.child, 'close'),
        ]);
        expect(firstExit[0], 'first stdout=' + first.stdout + ' stderr=' + first.stderr).toBe(0);
        expect(secondExit[0], 'second stdout=' + second.stdout + ' stderr=' + second.stderr).toBe(0);
        expect(first.stdout).toContain('OP_OK\n');
        expect(second.stdout).toContain('OP_OK\n');
      } finally {
        for (const writer of [first, second]) {
          if (writer.child.exitCode === null && writer.child.signalCode === null) {
            const closed = once(writer.child, 'close');
            writer.child.kill('SIGKILL');
            await closed;
          }
        }
      }
    };

    await runConcurrentPair('stage');
    const stageCleanup = new Database(databasePath);
    stageCleanup.exec('DROP TRIGGER IF EXISTS hold_stage_insert');
    stageCleanup.close();

    await runConcurrentPair('commit');
    const commitCleanup = new Database(databasePath);
    commitCleanup.exec('DROP TRIGGER IF EXISTS hold_stage_commit');
    commitCleanup.close();

    journal = new SQLitePendingJournal(databasePath);
    expect(journal.get(pending.transitionId)).toEqual({
      ...pending,
      status: 'COMMITTED',
      witnessReceipt: JSON.stringify(receipt),
    });
    expect(journal.listPending()).toEqual([]);
  }, 25_000);

});
