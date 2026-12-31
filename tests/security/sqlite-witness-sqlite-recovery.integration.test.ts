import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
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
    await expect(restartedReplica.recover((transitionId, receipt) => restartedJournal.recordWitnessCommit(transitionId, receipt))).resolves.toEqual({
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
    await expect(restartedReplica.recover((transitionId, receipt) => restartedJournal.recordWitnessCommit(transitionId, receipt))).resolves.toEqual({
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

  it('serializes asynchronous competing transitions from two replicas at the witness checkpoint', async () => {
    const witness = new MonotonicWitness('tenant-a', 'genesis');
    const firstReplica = new LocalReplica(witness);
    const secondReplica = new LocalReplica(witness);

    const results = await Promise.allSettled([
      firstReplica.transition({
        transitionId: 'tx-concurrent-replica-a',
        nextDigest: 'digest-concurrent-a',
      }),
      secondReplica.transition({
        transitionId: 'tx-concurrent-replica-b',
        nextDigest: 'digest-concurrent-b',
      }),
    ]);

    const fulfilled = results.filter(
      (result): result is PromiseFulfilledResult<{ sequence: number; digest: string }> =>
        result.status === 'fulfilled',
    );
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toMatchObject({ code: 'STALE_PREDECESSOR' });

    const winner = fulfilled[0].value;
    expect(witness.readCheckpoint()).toEqual(winner);
    const loser = winner.digest === 'digest-concurrent-a' ? secondReplica : firstReplica;
    expect(() => loser.protectedRead()).toThrow(
      expect.objectContaining({ code: 'PENDING_TRANSITION' }),
    );
    await expect(loser.recover(() => {
      throw new Error('Terminalization must not run for a stale predecessor');
    })).rejects.toMatchObject({
      code: 'UNRESOLVED_WITNESS_STATE',
    });
    expect(() => loser.protectedRead()).toThrow(
      expect.objectContaining({ code: 'PENDING_TRANSITION' }),
    );
  });

  it('terminalizes the durable PENDING row only after recovery matches the current Witness receipt', async () => {
    const activeJournal = openJournal();
    const witness = new MonotonicWitness('tenant-a', 'genesis');
    const proof = stageProof(
      activeJournal,
      witness,
      'tx-sqlite-terminal-recovery',
      'digest-terminal',
    );
    witness.advanceCheckpoint(proof);
    const persistedWitnessSnapshot = witness.exportSnapshot();

    activeJournal.close();
    journal = undefined;
    const restartedJournal = openJournal();
    const restartedWitness = new MonotonicWitness(
      'tenant-a',
      'genesis',
      persistedWitnessSnapshot,
    );
    const restartedReplica = new LocalReplica(restartedWitness);
    const stored = restartedJournal.get(proof.transitionId);
    expect(stored?.status).toBe('PENDING');
    restartedReplica.restorePending(stored);

    const recovered = await restartedReplica.recover((transitionId, receipt) =>
      restartedJournal.recordWitnessCommit(transitionId, receipt),
    );
    const receipt = restartedWitness.getTransition(proof.transitionId);
    const currentCheckpoint = restartedWitness.readCheckpoint();
    expect(receipt).toBeDefined();
    expect(receipt?.checkpoint).toEqual(recovered);
    expect(currentCheckpoint).toEqual(recovered);

    expect(restartedJournal.get(proof.transitionId)).toMatchObject({
      status: 'COMMITTED',
      witnessReceipt: JSON.stringify({
        transitionId: proof.transitionId,
        status: 'committed',
        payload: receipt!.payload,
        checkpoint: receipt!.checkpoint,
      }),
    });
    expect(restartedJournal.listPending()).toEqual([]);
    expect(restartedReplica.protectedRead()).toEqual(recovered);
  });

  it('keeps Replica blocked when durable terminalization fails after Witness commit', async () => {
    const activeJournal = openJournal();
    const witness = new MonotonicWitness('tenant-a', 'genesis');
    const proof = stageProof(
      activeJournal,
      witness,
      'tx-terminalization-crash-window',
      'digest-terminalization',
    );
    const replica = new LocalReplica(witness);
    replica.restorePending(activeJournal.get(proof.transitionId));

    await expect(replica.recover(() => {
      throw new Error('simulated durable journal write failure');
    })).rejects.toThrow('simulated durable journal write failure');

    expect(replica.localCheckpoint()).toEqual({ sequence: 0, digest: 'genesis' });
    expect(() => replica.protectedRead()).toThrow(
      expect.objectContaining({ code: 'PENDING_TRANSITION' }),
    );
    expect(activeJournal.get(proof.transitionId)?.status).toBe('PENDING');

    const recovered = await replica.recover((transitionId, receipt) =>
      activeJournal.recordWitnessCommit(transitionId, receipt),
    );
    expect(recovered).toEqual({ sequence: 1, digest: 'digest-terminalization' });
    expect(activeJournal.get(proof.transitionId)?.status).toBe('COMMITTED');
    expect(replica.protectedRead()).toEqual(recovered);
  });

  it('keeps recovery idempotent after the exact receipt has been terminalized', async () => {
    const activeJournal = openJournal();
    const witness = new MonotonicWitness('tenant-a', 'genesis');
    const proof = stageProof(
      activeJournal,
      witness,
      'tx-terminal-recovery-idempotent',
      'digest-idempotent',
    );
    witness.advanceCheckpoint(proof);
    const replica = new LocalReplica(witness);
    replica.restorePending(activeJournal.get(proof.transitionId));

    let terminalizationCalls = 0;
    const terminalize = (transitionId: string, receipt: {
      transitionId: string;
      status: 'committed';
      payload: string;
      checkpoint: { sequence: number; digest: string };
    }) => {
      terminalizationCalls += 1;
      return activeJournal.recordWitnessCommit(transitionId, receipt);
    };

    const first = await replica.recover(terminalize);
    const second = await replica.recover(() => {
      throw new Error('Terminalization must not repeat after local promotion');
    });

    expect(first).toEqual({ sequence: 1, digest: 'digest-idempotent' });
    expect(second).toEqual(first);
    expect(terminalizationCalls).toBe(1);
    expect(activeJournal.get(proof.transitionId)?.status).toBe('COMMITTED');
    expect(activeJournal.listPending()).toEqual([]);
    expect(replica.protectedRead()).toEqual(first);
  });

  it('fails closed when two writers stage competing successors from the same witness predecessor', async () => {
    const firstJournal = openJournal();
    const secondJournal = new SQLitePendingJournal(join(directory!, 'pending.sqlite'));
    const witness = new MonotonicWitness('tenant-a', 'genesis');
    try {
      const firstProof = stageProof(
        firstJournal,
        witness,
        'tx-competing-writer-a',
        'digest-writer-a',
      );
      const secondProof = stageProof(
        secondJournal,
        witness,
        'tx-competing-writer-b',
        'digest-writer-b',
      );

      const firstReplica = new LocalReplica(witness);
      const secondReplica = new LocalReplica(witness);
      firstReplica.restorePending(firstJournal.get(firstProof.transitionId));
      secondReplica.restorePending(secondJournal.get(secondProof.transitionId));

      await expect(firstReplica.recover((transitionId, receipt) => firstJournal.recordWitnessCommit(transitionId, receipt))).resolves.toEqual({
        sequence: 1,
        digest: 'digest-writer-a',
      });
      await expect(secondReplica.recover((transitionId, receipt) => secondJournal.recordWitnessCommit(transitionId, receipt))).rejects.toMatchObject({
        code: 'UNRESOLVED_WITNESS_STATE',
      });
      expect(() => secondReplica.protectedRead()).toThrow(
        expect.objectContaining({ code: 'PENDING_TRANSITION' }),
      );
      expect(witness.readCheckpoint()).toEqual({
        sequence: 1,
        digest: 'digest-writer-a',
      });
      expect(firstJournal.get(firstProof.transitionId)?.status).toBe('COMMITTED');
      expect(firstJournal.listPending()).toHaveLength(1);
      expect(firstJournal.listPending()[0]?.transitionId).toBe(secondProof.transitionId);
      expect(secondJournal.get(secondProof.transitionId)).toEqual({
        tenant: 'tenant-a',
        transitionId: 'tx-competing-writer-b',
        previousSequence: 0,
        previousDigest: 'genesis',
        nextSequence: 1,
        nextDigest: 'digest-writer-b',
        proof: JSON.stringify(secondProof),
        status: 'PENDING',
      });
    } finally {
      secondJournal.close();
    }
  });

  it('fails closed on a cross-tenant proof restored from SQLite without advancing the witness', async () => {
    const activeJournal = openJournal();
    const sourceWitness = new MonotonicWitness('tenant-b', 'genesis');
    stageProof(activeJournal, sourceWitness, 'tx-sqlite-cross-tenant', 'digest-for-b', 'tenant-b');

    activeJournal.close();
    journal = undefined;
    const restartedJournal = openJournal();
    const restartedWitness = new MonotonicWitness('tenant-a', 'genesis');
    const restartedReplica = new LocalReplica(restartedWitness);
    const stored = restartedJournal.get('tx-sqlite-cross-tenant');

    expect(stored).toBeDefined();
    restartedReplica.restorePending(stored);
    await expect(restartedReplica.recover((transitionId, receipt) => restartedJournal.recordWitnessCommit(transitionId, receipt))).rejects.toMatchObject({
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

    const database = new Database(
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

  it('rejects replay of a committed receipt when SQLite metadata has been tampered with', async () => {
    const activeJournal = openJournal();
    const witness = new MonotonicWitness('tenant-a', 'genesis');
    const proof = stageProof(
      activeJournal,
      witness,
      'tx-committed-metadata-tamper',
      'digest-committed',
    );
    witness.advanceCheckpoint(proof);
    const witnessed = witness.getTransition(proof.transitionId);
    expect(witnessed).toBeDefined();
    const receipt = {
      transitionId: proof.transitionId,
      ...witnessed!,
    };
    activeJournal.recordWitnessCommit(proof.transitionId, receipt);
    expect(activeJournal.get(proof.transitionId)?.status).toBe('COMMITTED');

    const database = new Database(join(directory!, 'pending.sqlite'));
    database.prepare(
      'UPDATE pending_transitions SET next_digest = ? WHERE transition_id = ?',
    ).run('digest-tampered-after-commit', proof.transitionId);
    database.close();

    expect(() => activeJournal.recordWitnessCommit(proof.transitionId, receipt)).toThrow(
      expect.objectContaining({ code: 'WITNESS_RECEIPT_MISMATCH' }),
    );
  });


  it('rejects a terminalization acknowledgement with a non-identical Witness receipt', async () => {
    const activeJournal = openJournal();
    const witness = new MonotonicWitness('tenant-a', 'genesis');
    const proof = stageProof(activeJournal, witness, 'tx-terminalization-forged-ack', 'digest-forged-ack');
    witness.advanceCheckpoint(proof);
    const replica = new LocalReplica(witness, { sequence: 0, digest: 'genesis' });
    replica.restorePending(activeJournal.get(proof.transitionId));

    await expect(replica.recover((transitionId, receipt) => ({
      transitionId,
      status: 'COMMITTED' as const,
      witnessReceipt: JSON.stringify({
        ...receipt,
        payload: `${receipt.payload}:tampered`,
      }),
    }))).rejects.toMatchObject({
      code: 'TERMINALIZATION_NOT_CONFIRMED',
    });

    expect(replica.localCheckpoint()).toEqual({ sequence: 0, digest: 'genesis' });
    expect(activeJournal.get(proof.transitionId)?.status).toBe('PENDING');
    expect(() => replica.protectedRead()).toThrow(
      expect.objectContaining({ code: 'PENDING_TRANSITION' }),
    );

    await expect(replica.recover((transitionId, receipt) =>
      activeJournal.recordWitnessCommit(transitionId, receipt),
    )).resolves.toEqual({ sequence: 1, digest: 'digest-forged-ack' });
    expect(activeJournal.get(proof.transitionId)?.status).toBe('COMMITTED');
    expect(replica.protectedRead()).toEqual({ sequence: 1, digest: 'digest-forged-ack' });
  });

  it('does not promote when terminalization returns without an exact durable acknowledgement', async () => {
    const activeJournal = openJournal();
    const witness = new MonotonicWitness('tenant-a', 'genesis');
    const proof = stageProof(activeJournal, witness, 'tx-terminalization-no-ack', 'digest-no-ack');
    witness.advanceCheckpoint(proof);
    const replica = new LocalReplica(witness, { sequence: 0, digest: 'genesis' });
    replica.restorePending(activeJournal.get(proof.transitionId));

    await expect(replica.recover(() => undefined)).rejects.toMatchObject({
      code: 'TERMINALIZATION_NOT_CONFIRMED',
    });
    expect(replica.localCheckpoint()).toEqual({ sequence: 0, digest: 'genesis' });
    expect(activeJournal.get(proof.transitionId)?.status).toBe('PENDING');
    expect(() => replica.protectedRead()).toThrow(
      expect.objectContaining({ code: 'PENDING_TRANSITION' }),
    );

    await expect(replica.recover((transitionId, receipt) =>
      activeJournal.recordWitnessCommit(transitionId, receipt),
    )).resolves.toEqual({ sequence: 1, digest: 'digest-no-ack' });
    expect(activeJournal.get(proof.transitionId)?.status).toBe('COMMITTED');
    expect(replica.protectedRead()).toEqual({ sequence: 1, digest: 'digest-no-ack' });
  });
});
