import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQLitePendingJournal } from './sqlite-pending-journal.js';
import { LocalReplica, MonotonicWitness } from './sqlite-witness-protocol-model.js';

describe('SQLite witness recovery after application process restart', () => {
  let directory: string | undefined;
  let journal: SQLitePendingJournal | undefined;

  afterEach(() => {
    journal?.close();
    journal = undefined;
    if (directory) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  });

  it('rehydrates a committed witness transition from the durable PENDING journal after restart', async () => {
    directory = mkdtempSync(join(tmpdir(), 'sqlite-witness-restart-'));
    const databasePath = join(directory, 'pending.sqlite');
    const witness = new MonotonicWitness('tenant-restart', 'genesis');
    const proof = witness.proofFor({
      transitionId: 'tx-restart-after-witness',
      previousSequence: 0,
      previousDigest: 'genesis',
      nextSequence: 1,
      nextDigest: 'digest-after-restart',
    });

    // Process A: commit the complete local PENDING record, then advance the
    // independent witness and terminate before local promotion.
    journal = new SQLitePendingJournal(databasePath);
    journal.stage({
      tenant: proof.tenant,
      transitionId: proof.transitionId,
      previousSequence: proof.previousSequence,
      previousDigest: proof.previousDigest,
      nextSequence: proof.nextSequence,
      nextDigest: proof.nextDigest,
      proof: JSON.stringify(proof),
    });
    expect(witness.advanceCheckpoint(proof)).toEqual({
      sequence: 1,
      digest: 'digest-after-restart',
    });
    journal.close();
    journal = undefined;

    // Process B: reconstruct local state from SQLite while the witness
    // remains the separately held authority across the application restart.
    journal = new SQLitePendingJournal(databasePath);
    const durablePending = journal.get(proof.transitionId);
    expect(durablePending).toBeDefined();
    expect(durablePending).toMatchObject({
      tenant: 'tenant-restart',
      transitionId: 'tx-restart-after-witness',
      status: 'PENDING',
    });

    const restarted = new LocalReplica(witness, {
      sequence: 0,
      digest: 'genesis',
    });
    const restorePending = Reflect.get(restarted, 'restorePending') as
      ((value: unknown) => void) | undefined;
    expect(restorePending).toBeTypeOf('function');
    Reflect.apply(restorePending, restarted, [JSON.parse(durablePending!.proof)]);

    await expect(restarted.recover()).resolves.toEqual({
      sequence: 1,
      digest: 'digest-after-restart',
    });
    expect(restarted.protectedRead()).toEqual({
      sequence: 1,
      digest: 'digest-after-restart',
    });
    expect(witness.readCheckpoint()).toEqual({
      sequence: 1,
      digest: 'digest-after-restart',
    });
  });
});
