import { spawnSync } from 'node:child_process';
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
      ['--import', 'tsx/esm', childScriptPath, databasePath, JSON.stringify(pending)],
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
});
