import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LocalReplica,
  MonotonicWitness,
  ProtocolError,
} from './sqlite-witness-protocol-model.js';
import { SQLitePendingJournal } from './sqlite-pending-journal.js';

describe('SQLite PENDING journal and witness recovery integration (test-only model)', () => {
  let directory: string | undefined;
  let journal: SQLitePendingJournal | undefined;

  afterEach(() => {
    journal?.close();
    journal = undefined;
    if (directory) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  });

  function openJournal(): SQLitePendingJournal {
    directory ??= mkdtempSync(join(tmpdir(), 'sqlite-witness-recovery-'));
    journal = new SQLitePendingJournal(join(directory, 'pending.sqlite'));
    return journal;
  }

  function stageProof(
    activeJournal: SQLitePendingJournal,
    witness: MonotonicWitness,
    transitionId: string,
    nextDigest: string,
    tenant = 'tenant-a',
  ): ReturnType<MonotonicWitness['proofFor']> {
    const predecessor = witness.readCheckpoint();
    const proof = witness.proofFor({
      transitionId,
      previousSequence: predecessor.sequence,
      previousDigest: predecessor.digest,
      nextSequence: predecessor.sequence + 1,
      nextDigest,
    });
    activeJournal.stage({
      tenant,
      transitionId,
      previousSequence: proof.previousSequence,
      previousDigest: proof.previousDigest,
      nextSequence: proof.nextSequence,
      nextDigest: proof.nextDigest,
      proof: JSON.stringify(proof),
    });
    return proof;
  }

  it('recovers a SQLite PENDING row when the witness committed before process restart', async () => {
    const activeJournal = openJournal();
    const witness = new MonotonicWitness('tenant-a', 'genesis');
    const proof = stageProof(activeJournal, witness, 'tx-sqlite-after-witness', 'digest-1');

    witness.advanceCheckpoint(proof);
    const persistedWitnessSnapshot = witness.exportSnapshot();

    activeJournal.close();
    journal = undefined;
    const restartedJournal = openJournal();
    const restartedWitness = new MonotonicWitness('tenant-a', 'genesis', persistedWitnessSnapshot);
    const restartedReplica = new LocalReplica(restartedWitness);
    const stored = restartedJournal.get('tx-sqlite-after-witness');

    expect(stored).toBeDefined();
    restartedReplica.restorePending(stored);
    await expect(restartedReplica.recover()).resolves.toEqual({
      sequence: 1,
      digest: 'digest-1',
    });
    expect(restartedReplica.protectedRead()).toEqual({
      sequence: 1,
      digest: 'digest-1',
    });
  });

  it('replays a durable SQLite PENDING proof when the process stopped before witness advance', async () => {
    const activeJournal = openJournal();
    const witness = new MonotonicWitness('tenant-a', 'genesis');
    stageProof(activeJournal, witness, 'tx-sqlite-before-witness', 'digest-replayed');
    const persistedWitnessSnapshot = witness.exportSnapshot();

    activeJournal.close();
    journal = undefined;
    const restartedJournal = openJournal();
    const restartedWitness = new MonotonicWitness('tenant-a', 'genesis', persistedWitnessSnapshot);
    const restartedReplica = new LocalReplica(restartedWitness);
    const stored = restartedJournal.get('tx-sqlite-before-witness');

    expect(stored).toBeDefined();
    restartedReplica.restorePending(stored);
    await expect(restartedReplica.recover()).resolves.toEqual({
      sequence: 1,
      digest: 'digest-replayed',
    });
    expect(restartedWitness.readCheckpoint()).toEqual({
      sequence: 1,
      digest: 'digest-replayed',
    });
    expect(restartedReplica.protectedRead()).toEqual({
      sequence: 1,
      digest: 'digest-replayed',
    });
  });

  it('fails closed on a cross-tenant proof restored from SQLite without advancing the witness', async () => {
    const activeJournal = openJournal();
    const witness = new MonotonicWitness('tenant-a', 'genesis');
    stageProof(activeJournal, witness, 'tx-sqlite-cross-tenant', 'digest-for-b', 'tenant-b');
    const persistedWitnessSnapshot = witness.exportSnapshot();

    activeJournal.close();
    journal = undefined;
    const restartedJournal = openJournal();
    const restartedWitness = new MonotonicWitness('tenant-a', 'genesis', persistedWitnessSnapshot);
    const restartedReplica = new LocalReplica(restartedWitness);
    const stored = restartedJournal.get('tx-sqlite-cross-tenant');

    expect(stored).toBeDefined();
    restartedReplica.restorePending(stored);
    await expect(restartedReplica.recover()).rejects.toMatchObject({
      code: 'INVALID_PROOF',
    });
    expect(restartedWitness.readCheckpoint()).toEqual({
      sequence: 0,
      digest: 'genesis',
    });
    expect(() => restartedReplica.protectedRead()).toThrow(ProtocolError);
  });

  it('rejects SQLite metadata that does not match the serialized witness proof', async () => {
    const activeJournal = openJournal();
    const witness = new MonotonicWitness('tenant-a', 'genesis');
    stageProof(activeJournal, witness, 'tx-sqlite-metadata-mismatch', 'digest-expected');

    const database = new (await import('better-sqlite3')).default(
      join(directory!, 'pending.sqlite'),
    );
    database.prepare(
      'UPDATE pending_transitions SET next_digest = ? WHERE transition_id = ?',
    ).run('digest-tampered', 'tx-sqlite-metadata-mismatch');
    database.close();

    const stored = activeJournal.get('tx-sqlite-metadata-mismatch');
    const replica = new LocalReplica(witness);
    expect(() => replica.restorePending(stored)).toThrow(
      expect.objectContaining({ code: 'PENDING_RECORD_MISMATCH' }),
    );
    expect(witness.readCheckpoint()).toEqual({
      sequence: 0,
      digest: 'genesis',
    });
  });
});
