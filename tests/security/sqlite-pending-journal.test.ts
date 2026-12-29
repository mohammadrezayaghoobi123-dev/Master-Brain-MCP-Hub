import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQLitePendingJournal } from './sqlite-pending-journal.js';

describe('SQLite PENDING journal durability', () => {
  let directory: string | undefined;
  let journal: SQLitePendingJournal | undefined;

  afterEach(() => {
    journal?.close();
    journal = undefined;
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
});
