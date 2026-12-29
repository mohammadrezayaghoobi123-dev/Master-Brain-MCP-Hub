import { describe, expect, it } from 'vitest';
import {
  LocalReplica,
  MonotonicWitness,
  ProtocolError,
} from './sqlite-witness-protocol-model.js';

describe('SQLite witness protocol reference model', () => {
  it('does not expose a locally staged candidate before the witness commits it', async () => {
    const witness = new MonotonicWitness('tenant-a', 'genesis');
    const replica = new LocalReplica(witness);

    await expect(replica.transition({
      transitionId: 'tx-1',
      nextDigest: 'digest-1',
      crashAt: 'after-pending',
    })).rejects.toMatchObject({ code: 'INJECTED_CRASH' });

    expect(replica.localCheckpoint()).toEqual({ sequence: 0, digest: 'genesis' });
    expect(() => replica.protectedRead()).toThrow(ProtocolError);
    await replica.recover((transitionId, receipt) => ({ transitionId, status: 'COMMITTED' as const, witnessReceipt: JSON.stringify(receipt) }));
    expect(replica.protectedRead()).toEqual({ sequence: 1, digest: 'digest-1' });
  });

  it('recovers a witness-committed transition after a crash before local promotion', async () => {
    const witness = new MonotonicWitness('tenant-a', 'genesis');
    const replica = new LocalReplica(witness);

    await expect(replica.transition({
      transitionId: 'tx-2',
      nextDigest: 'digest-2',
      crashAt: 'after-witness',
    })).rejects.toMatchObject({ code: 'INJECTED_CRASH' });

    expect(witness.readCheckpoint()).toEqual({ sequence: 1, digest: 'digest-2' });
    expect(replica.localCheckpoint()).toEqual({ sequence: 0, digest: 'genesis' });
    await replica.recover((transitionId, receipt) => ({ transitionId, status: 'COMMITTED' as const, witnessReceipt: JSON.stringify(receipt) }));
    expect(replica.protectedRead()).toEqual({ sequence: 1, digest: 'digest-2' });
  });

  it('resolves an ambiguous witness response by querying the durable transition ID', async () => {
    const witness = new MonotonicWitness('tenant-a', 'genesis');
    const replica = new LocalReplica(witness);

    await expect(replica.transition({
      transitionId: 'tx-ambiguous',
      nextDigest: 'digest-ambiguous',
      crashAt: 'ambiguous-after-witness',
    })).rejects.toMatchObject({ code: 'AMBIGUOUS_WITNESS_OUTCOME' });

    await replica.recover((transitionId, receipt) => ({ transitionId, status: 'COMMITTED' as const, witnessReceipt: JSON.stringify(receipt) }));
    expect(replica.protectedRead()).toEqual({ sequence: 1, digest: 'digest-ambiguous' });
    expect(witness.getTransition('tx-ambiguous')?.status).toBe('committed');
  });

  it('rejects a restored older local snapshot before any protected read', async () => {
    const witness = new MonotonicWitness('tenant-a', 'genesis');
    const replica = new LocalReplica(witness);
    await replica.transition({ transitionId: 'tx-current', nextDigest: 'current' });

    replica.restoreLocalSnapshot({ sequence: 0, digest: 'genesis' });
    expect(() => replica.protectedRead()).toThrow(
      expect.objectContaining({ code: 'CHECKPOINT_MISMATCH' }),
    );
  });

  it('rejects malformed local snapshot restores atomically with a typed error', () => {
    const witness = new MonotonicWitness('tenant-a', 'genesis');
    const replica = new LocalReplica(witness);
    const malformed: unknown[] = [
      null,
      [],
      { sequence: -1, digest: 'bad' },
      { sequence: Number.NaN, digest: 'bad' },
      { sequence: Number.MAX_SAFE_INTEGER + 1, digest: 'bad' },
      { sequence: 0, digest: '' },
      { sequence: 0, digest: 17 },
    ];

    for (const snapshot of malformed) {
      expect(() => replica.restoreLocalSnapshot(snapshot as never)).toThrow(
        expect.objectContaining({ code: 'INVALID_LOCAL_SNAPSHOT' }),
      );
      expect(replica.localCheckpoint()).toEqual({ sequence: 0, digest: 'genesis' });
    }
    expect(replica.protectedRead()).toEqual({ sequence: 0, digest: 'genesis' });
  });

  it('rejects malformed constructor checkpoints instead of adopting untrusted local state', () => {
    const witness = new MonotonicWitness('tenant-a', 'genesis');
    const malformed: unknown[] = [
      null,
      [],
      { sequence: -1, digest: 'bad' },
      { sequence: Number.NaN, digest: 'bad' },
      { sequence: Number.MAX_SAFE_INTEGER + 1, digest: 'bad' },
      { sequence: 0, digest: '' },
      { sequence: 0, digest: 17 },
    ];

    for (const checkpoint of malformed) {
      expect(() => new LocalReplica(witness, checkpoint as never)).toThrow(
        expect.objectContaining({ code: 'INVALID_LOCAL_CHECKPOINT' }),
      );
      expect(witness.readCheckpoint()).toEqual({ sequence: 0, digest: 'genesis' });
    }
  });

  it('allows exactly one of two concurrent writers from the same predecessor', async () => {
    const witness = new MonotonicWitness('tenant-a', 'genesis');
    const first = new LocalReplica(witness);
    const second = new LocalReplica(witness);

    const results = await Promise.allSettled([
      first.transition({ transitionId: 'race-a', nextDigest: 'digest-a' }),
      second.transition({ transitionId: 'race-b', nextDigest: 'digest-b' }),
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);

    const winnerIndex = results.findIndex((result) => result.status === 'fulfilled');
    const loserIndex = 1 - winnerIndex;
    const replicas = [first, second];
    const winner = replicas[winnerIndex];
    const loser = replicas[loserIndex];
    const terminal = witness.readCheckpoint();

    expect(terminal.sequence).toBe(1);
    expect(winner.protectedRead()).toEqual(terminal);
    expect(results[loserIndex]).toMatchObject({
      status: 'rejected',
      reason: { code: 'STALE_PREDECESSOR' },
    });

    // The losing writer must retain its own PENDING evidence and must not
    // adopt the winner's transition as if it were its own.
    expect(loser.localCheckpoint()).toEqual({ sequence: 0, digest: 'genesis' });
    expect(() => loser.protectedRead()).toThrow(
      expect.objectContaining({ code: 'PENDING_TRANSITION' }),
    );
    await expect(loser.recover((transitionId, receipt) => ({ transitionId, status: 'COMMITTED' as const, witnessReceipt: JSON.stringify(receipt) }))).rejects.toMatchObject({
      code: 'UNRESOLVED_WITNESS_STATE',
    });
    expect(loser.localCheckpoint()).toEqual({ sequence: 0, digest: 'genesis' });
    expect(() => loser.protectedRead()).toThrow(
      expect.objectContaining({ code: 'PENDING_TRANSITION' }),
    );
  });

  it('makes identical transition replay idempotent and rejects ID reuse with a different payload', async () => {
    const witness = new MonotonicWitness('tenant-a', 'genesis');
    const replica = new LocalReplica(witness);
    await replica.transition({ transitionId: 'tx-replay', nextDigest: 'digest-replay' });

    expect(witness.advanceCheckpoint(witness.proofFor({
      transitionId: 'tx-replay',
      previousSequence: 0,
      previousDigest: 'genesis',
      nextSequence: 1,
      nextDigest: 'digest-replay',
    }))).toEqual({ sequence: 1, digest: 'digest-replay' });

    expect(() => witness.advanceCheckpoint(witness.proofFor({
      transitionId: 'tx-replay',
      previousSequence: 0,
      previousDigest: 'genesis',
      nextSequence: 1,
      nextDigest: 'different-digest',
    }))).toThrow(expect.objectContaining({ code: 'TRANSITION_ID_CONFLICT' }));
  });

  it('fails closed while the witness is unavailable and preserves pending evidence', async () => {
    const witness = new MonotonicWitness('tenant-a', 'genesis');
    const replica = new LocalReplica(witness);
    await expect(replica.transition({
      transitionId: 'tx-offline',
      nextDigest: 'digest-offline',
      crashAt: 'after-pending',
    })).rejects.toMatchObject({ code: 'INJECTED_CRASH' });
    witness.setAvailable(false);

    await expect(replica.recover((transitionId, receipt) => ({ transitionId, status: 'COMMITTED' as const, witnessReceipt: JSON.stringify(receipt) }))).rejects.toThrow(ProtocolError);
    expect(() => replica.protectedRead()).toThrow(ProtocolError);

    witness.setAvailable(true);
    await replica.recover((transitionId, receipt) => ({ transitionId, status: 'COMMITTED' as const, witnessReceipt: JSON.stringify(receipt) }));
    expect(replica.protectedRead()).toEqual({ sequence: 1, digest: 'digest-offline' });
  });

  it('rejects a proof signed for a different tenant', () => {
    const witness = new MonotonicWitness('tenant-a', 'genesis');
    const proof = witness.proofFor({
      transitionId: 'tx-cross-tenant',
      previousSequence: 0,
      previousDigest: 'genesis',
      nextSequence: 1,
      nextDigest: 'cross-tenant',
    });

    expect(() => witness.advanceCheckpoint({
      ...proof,
      tenant: 'tenant-b',
    })).toThrow(expect.objectContaining({ code: 'INVALID_PROOF' }));
    expect(witness.readCheckpoint()).toEqual({ sequence: 0, digest: 'genesis' });
  });

  it('rejects null, array, and malformed proof envelopes with a typed error', () => {
    const witness = new MonotonicWitness('tenant-a', 'genesis');
    const malformedProofs: unknown[] = [
      null,
      [],
      { tenant: 'tenant-a' },
      {
        tenant: 'tenant-a',
        transitionId: 'tx-invalid-sequence',
        previousSequence: Number.NaN,
        previousDigest: 'genesis',
        nextSequence: 1,
        nextDigest: 'digest',
        signature: 'TEST_ONLY:invalid',
      },
    ];

    for (const proof of malformedProofs) {
      expect(() => witness.verifyProof(proof as never)).toThrow(
        expect.objectContaining({ code: 'INVALID_PROOF' }),
      );
      expect(() => witness.advanceCheckpoint(proof as never)).toThrow(
        expect.objectContaining({ code: 'INVALID_PROOF' }),
      );
    }
    expect(witness.readCheckpoint()).toEqual({ sequence: 0, digest: 'genesis' });
  });

  it('rejects a proof whose signed payload is altered after signing', () => {
    const witness = new MonotonicWitness('tenant-a', 'genesis');
    const proof = witness.proofFor({
      transitionId: 'tx-altered-proof',
      previousSequence: 0,
      previousDigest: 'genesis',
      nextSequence: 1,
      nextDigest: 'original',
    });

    expect(() => witness.advanceCheckpoint({
      ...proof,
      nextDigest: 'altered',
    })).toThrow(expect.objectContaining({ code: 'INVALID_PROOF' }));
    expect(witness.readCheckpoint()).toEqual({ sequence: 0, digest: 'genesis' });
  });

  it('rejects sequence gaps and stale predecessor checkpoints', () => {
    const witness = new MonotonicWitness('tenant-a', 'genesis');
    const gap = witness.proofFor({
      transitionId: 'tx-gap',
      previousSequence: 0,
      previousDigest: 'genesis',
      nextSequence: 2,
      nextDigest: 'gap',
    });
    expect(() => witness.advanceCheckpoint(gap)).toThrow(
      expect.objectContaining({ code: 'INVALID_SUCCESSOR' }),
    );

    const stale = witness.proofFor({
      transitionId: 'tx-stale',
      previousSequence: 1,
      previousDigest: 'not-genesis',
      nextSequence: 2,
      nextDigest: 'stale',
    });
    expect(() => witness.advanceCheckpoint(stale)).toThrow(
      expect.objectContaining({ code: 'STALE_PREDECESSOR' }),
    );
    expect(witness.readCheckpoint()).toEqual({ sequence: 0, digest: 'genesis' });
  });

  it('accepts multiple contiguous transitions and preserves the exact terminal checkpoint', async () => {
    const witness = new MonotonicWitness('tenant-a', 'genesis');
    const replica = new LocalReplica(witness);

    await replica.transition({ transitionId: 'tx-chain-1', nextDigest: 'digest-1' });
    await replica.transition({ transitionId: 'tx-chain-2', nextDigest: 'digest-2' });
    await replica.transition({ transitionId: 'tx-chain-3', nextDigest: 'digest-3' });

    expect(replica.protectedRead()).toEqual({ sequence: 3, digest: 'digest-3' });
    expect(witness.readCheckpoint()).toEqual({ sequence: 3, digest: 'digest-3' });
  });
  it('fails closed when the witness has advanced beyond the pending transition being recovered', async () => {
    const witness = new MonotonicWitness('tenant-a', 'genesis');
    const interrupted = new LocalReplica(witness);

    await expect(interrupted.transition({
      transitionId: 'tx-recovery-stale-1',
      nextDigest: 'digest-1',
      crashAt: 'after-witness',
    })).rejects.toMatchObject({ code: 'INJECTED_CRASH' });

    const laterWriter = new LocalReplica(witness);
    await laterWriter.transition({
      transitionId: 'tx-recovery-later-2',
      nextDigest: 'digest-2',
    });

    await expect(interrupted.recover((transitionId, receipt) => ({ transitionId, status: 'COMMITTED' as const, witnessReceipt: JSON.stringify(receipt) }))).rejects.toMatchObject({
      code: 'WITNESS_AHEAD_OF_PENDING',
    });
    expect(interrupted.localCheckpoint()).toEqual({ sequence: 0, digest: 'genesis' });
    expect(() => interrupted.protectedRead()).toThrow(
      expect.objectContaining({ code: 'PENDING_TRANSITION' }),
    );
    expect(witness.readCheckpoint()).toEqual({ sequence: 2, digest: 'digest-2' });
  });

  it('rejects malformed persisted witness snapshot entries with a typed fail-closed error', () => {
    const witness = new MonotonicWitness('tenant-a', 'genesis');
    const snapshot = witness.exportSnapshot();
    (snapshot.transitions as unknown[]).push(null);

    expect(() => new MonotonicWitness('tenant-a', 'genesis', snapshot)).toThrow(
      expect.objectContaining({ code: 'INVALID_WITNESS_SNAPSHOT' }),
    );
  });

  it('rejects malformed snapshot transition payload and checkpoint fields with a typed error', () => {
    const malformedEntries: unknown[] = [
      { transitionId: 'tx-payload-number', status: 'committed', payload: 17, checkpoint: { sequence: 1, digest: 'digest-1' } },
      { transitionId: 'tx-checkpoint-null', status: 'committed', payload: '[]', checkpoint: null },
      { transitionId: 'tx-entry-array', status: 'committed', payload: '[]', checkpoint: [] },
    ];

    for (const entry of malformedEntries) {
      const snapshot = {
        tenant: 'tenant-a',
        checkpoint: { sequence: 0, digest: 'genesis' },
        transitions: [entry],
      };
      expect(() => new MonotonicWitness(
        'tenant-a',
        'genesis',
        snapshot as unknown as import('./sqlite-witness-protocol-model.js').WitnessSnapshot,
      )).toThrow(expect.objectContaining({ code: 'INVALID_WITNESS_SNAPSHOT' }));
    }
  });

  it('rejects malformed snapshot containers and terminal checkpoints with a typed error', () => {
    const valid = {
      tenant: 'tenant-a',
      checkpoint: { sequence: 0, digest: 'genesis' },
      transitions: [],
    };
    const malformedSnapshots: unknown[] = [
      { ...valid, transitions: null },
      { ...valid, checkpoint: null },
      { ...valid, checkpoint: [] },
      { ...valid, checkpoint: { sequence: -1, digest: 'genesis' } },
      { ...valid, checkpoint: { sequence: 0, digest: '' } },
    ];

    for (const snapshot of malformedSnapshots) {
      expect(() => new MonotonicWitness(
        'tenant-a',
        'genesis',
        snapshot as import('./sqlite-witness-protocol-model.js').WitnessSnapshot,
      )).toThrow(expect.objectContaining({ code: 'INVALID_WITNESS_SNAPSHOT' }));
    }
  });

  it('rejects an explicitly null persisted witness snapshot instead of silently resetting to genesis', () => {
    expect(() => new MonotonicWitness(
      'tenant-a',
      'genesis',
      null as unknown as import('./sqlite-witness-protocol-model.js').WitnessSnapshot,
    )).toThrow(expect.objectContaining({ code: 'INVALID_WITNESS_SNAPSHOT' }));
  });

  it('rejects non-string tenant and genesis identifiers at the witness boundary', () => {
    expect(() => new MonotonicWitness(
      17 as unknown as string,
      'genesis',
    )).toThrow(TypeError);
    expect(() => new MonotonicWitness(
      'tenant-a',
      { digest: 'genesis' } as unknown as string,
    )).toThrow(TypeError);
  });


  it('rejects malformed transition identifiers and digests before mutating local or witness state', async () => {
    const witness = new MonotonicWitness('tenant-a', 'genesis');
    const replica = new LocalReplica(witness);

    await expect(replica.transition({
      transitionId: '',
      nextDigest: 'digest-valid',
    })).rejects.toMatchObject({ code: 'INVALID_TRANSITION_INPUT' });

    await expect(replica.transition({
      transitionId: 'tx-empty-digest',
      nextDigest: '',
    })).rejects.toMatchObject({ code: 'INVALID_TRANSITION_INPUT' });

    await expect(replica.transition({
      transitionId: 17 as unknown as string,
      nextDigest: 'digest-valid',
    })).rejects.toMatchObject({ code: 'INVALID_TRANSITION_INPUT' });

    await expect(replica.transition({
      transitionId: 'tx-non-string-digest',
      nextDigest: 17 as unknown as string,
    })).rejects.toMatchObject({ code: 'INVALID_TRANSITION_INPUT' });

    expect(witness.readCheckpoint()).toEqual({ sequence: 0, digest: 'genesis' });
    expect(replica.localCheckpoint()).toEqual({ sequence: 0, digest: 'genesis' });
    expect(replica.protectedRead()).toEqual({ sequence: 0, digest: 'genesis' });
  });

  it('rejects an unsafe sequence successor before predecessor comparison or state mutation', () => {
    const witness = new MonotonicWitness('tenant-a', 'genesis');
    const proof = witness.proofFor({
      transitionId: 'tx-sequence-overflow',
      previousSequence: Number.MAX_SAFE_INTEGER,
      previousDigest: 'unreachable-predecessor',
      nextSequence: Number.MAX_SAFE_INTEGER + 1,
      nextDigest: 'digest-overflow',
    });

    expect(() => witness.advanceCheckpoint(proof)).toThrow(
      expect.objectContaining({ code: 'INVALID_SUCCESSOR' }),
    );
    expect(witness.readCheckpoint()).toEqual({ sequence: 0, digest: 'genesis' });
  });


  it('rejects null and array transition envelopes with a typed error before state mutation', async () => {
    const witness = new MonotonicWitness('tenant-a', 'genesis');
    const replica = new LocalReplica(witness);

    await expect(replica.transition(null as unknown as import('./sqlite-witness-protocol-model.js').TransitionInput))
      .rejects.toMatchObject({ code: 'INVALID_TRANSITION_INPUT' });
    await expect(replica.transition([] as unknown as import('./sqlite-witness-protocol-model.js').TransitionInput))
      .rejects.toMatchObject({ code: 'INVALID_TRANSITION_INPUT' });

    expect(witness.readCheckpoint()).toEqual({ sequence: 0, digest: 'genesis' });
    expect(replica.localCheckpoint()).toEqual({ sequence: 0, digest: 'genesis' });
    expect(replica.protectedRead()).toEqual({ sequence: 0, digest: 'genesis' });
  });

  it('rejects unknown crash-control values instead of silently committing a transition', async () => {
    const witness = new MonotonicWitness('tenant-a', 'genesis');
    const replica = new LocalReplica(witness);

    await expect(replica.transition({
      transitionId: 'tx-invalid-crash-control',
      nextDigest: 'digest-valid',
      crashAt: 'after-production' as unknown as import('./sqlite-witness-protocol-model.js').CrashPoint,
    })).rejects.toMatchObject({ code: 'INVALID_TRANSITION_INPUT' });

    expect(witness.readCheckpoint()).toEqual({ sequence: 0, digest: 'genesis' });
    expect(replica.localCheckpoint()).toEqual({ sequence: 0, digest: 'genesis' });
    expect(replica.protectedRead()).toEqual({ sequence: 0, digest: 'genesis' });
  });

});
