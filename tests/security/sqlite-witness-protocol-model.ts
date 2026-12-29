/**
 * Test-only reference model for ADR-002.
 *
 * This is deliberately NOT production cryptography, a provider adapter, or a
 * SQLite implementation. Its deterministic proof is a test double used only
 * to exercise protocol ordering, CAS, replay, recovery, and fail-closed rules.
 */

import type { PendingRecord } from './sqlite-pending-journal.js';
export interface Checkpoint {
  sequence: number;
  digest: string;
}

export interface WitnessSnapshotTransition {
  transitionId: string;
  status: 'committed';
  payload: string;
  checkpoint: Checkpoint;
}

export interface WitnessSnapshot {
  tenant: string;
  checkpoint: Checkpoint;
  transitions: WitnessSnapshotTransition[];
}

export type CrashPoint = 'after-pending' | 'after-witness' | 'ambiguous-after-witness';

export interface TransitionInput {
  transitionId: string;
  nextDigest: string;
  crashAt?: CrashPoint;
}

interface TransitionProof {
  tenant: string;
  transitionId: string;
  previousSequence: number;
  previousDigest: string;
  nextSequence: number;
  nextDigest: string;
  signature: string;
}

interface WitnessTransition {
  status: 'committed';
  payload: string;
  checkpoint: Checkpoint;
}

interface PendingTransition {
  proof: TransitionProof;
}

interface TerminalizationAcknowledgement {
  transitionId: string;
  status: 'COMMITTED';
  witnessReceipt: string;
}

function assertTerminalizationAcknowledgement(value: unknown, transitionId: string, receipt: WitnessSnapshotTransition): void {
  if (
    typeof value !== 'object' || value === null || Array.isArray(value) ||
    (value as Partial<TerminalizationAcknowledgement>).transitionId !== transitionId ||
    (value as Partial<TerminalizationAcknowledgement>).status !== 'COMMITTED' ||
    (value as Partial<TerminalizationAcknowledgement>).witnessReceipt !== JSON.stringify(receipt)
  ) {
    throw new ProtocolError('TERMINALIZATION_NOT_CONFIRMED', 'Local promotion requires an exact durable journal terminalization acknowledgement');
  }
}

export class ProtocolError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ProtocolError';
  }
}

function sameCheckpoint(a: Checkpoint, b: Checkpoint): boolean {
  return a.sequence === b.sequence && a.digest === b.digest;
}

function validateLocalCheckpoint(value: unknown, code: 'INVALID_LOCAL_CHECKPOINT' | 'INVALID_LOCAL_SNAPSHOT'): Checkpoint {
  if (
    typeof value !== 'object' || value === null || Array.isArray(value) ||
    !Number.isSafeInteger((value as Checkpoint).sequence) ||
    (value as Checkpoint).sequence < 0 ||
    typeof (value as Checkpoint).digest !== 'string' ||
    !(value as Checkpoint).digest
  ) {
    throw new ProtocolError(code, 'Local checkpoint has an invalid shape, sequence, or digest');
  }
  return {
    sequence: (value as Checkpoint).sequence,
    digest: (value as Checkpoint).digest,
  };
}

function proofPayload(proof: Omit<TransitionProof, 'signature'>): string {
  return JSON.stringify([
    'sqlite-witness-reference-model-v1',
    proof.tenant,
    proof.transitionId,
    proof.previousSequence,
    proof.previousDigest,
    proof.nextSequence,
    proof.nextDigest,
  ]);
}

export class MonotonicWitness {
  private checkpoint: Checkpoint = { sequence: 0, digest: 'genesis' };
  private readonly transitions = new Map<string, WitnessTransition>();
  private available = true;

  constructor(
    private readonly tenant: string,
    genesisDigest: string,
    snapshot?: WitnessSnapshot,
  ) {
    if (
      typeof tenant !== 'string' || !tenant ||
      typeof genesisDigest !== 'string' || !genesisDigest
    ) {
      throw new TypeError('tenant and genesis digest must be non-empty strings');
    }
    this.checkpoint = { sequence: 0, digest: genesisDigest };

    if (snapshot !== undefined) {
      if (
        typeof snapshot !== 'object' || snapshot === null || Array.isArray(snapshot) ||
        snapshot.tenant !== tenant ||
        !Array.isArray(snapshot.transitions) ||
        !Number.isSafeInteger(snapshot.checkpoint?.sequence) ||
        snapshot.checkpoint.sequence < 0 ||
        typeof snapshot.checkpoint.digest !== 'string' ||
        !snapshot.checkpoint.digest
      ) {
        throw new ProtocolError('INVALID_WITNESS_SNAPSHOT', 'Persisted witness snapshot has an invalid shape or tenant');
      }

      let expected: Checkpoint = { sequence: 0, digest: genesisDigest };
      for (const transition of snapshot.transitions) {
        if (
          typeof transition !== 'object' || transition === null || Array.isArray(transition) ||
          typeof transition.payload !== 'string' || !transition.payload ||
          typeof transition.checkpoint !== 'object' || transition.checkpoint === null ||
          Array.isArray(transition.checkpoint)
        ) {
          throw new ProtocolError('INVALID_WITNESS_SNAPSHOT', 'Persisted witness transition entry has an invalid shape');
        }

        let payload: unknown;
        try {
          payload = JSON.parse(transition.payload);
        } catch {
          throw new ProtocolError('INVALID_WITNESS_SNAPSHOT', 'Persisted witness transition payload is malformed');
        }
        if (
          transition.status !== 'committed' ||
          typeof transition.transitionId !== 'string' ||
          !transition.transitionId ||
          !Array.isArray(payload) ||
          payload.length !== 7 ||
          payload[0] !== 'sqlite-witness-reference-model-v1' ||
          payload[1] !== tenant ||
          payload[2] !== transition.transitionId ||
          payload[3] !== expected.sequence ||
          payload[4] !== expected.digest ||
          !Number.isSafeInteger(payload[5]) ||
          payload[5] !== expected.sequence + 1 ||
          typeof payload[6] !== 'string' ||
          !payload[6] ||
          transition.checkpoint?.sequence !== payload[5] ||
          transition.checkpoint?.digest !== payload[6] ||
          this.transitions.has(transition.transitionId)
        ) {
          throw new ProtocolError('INVALID_WITNESS_SNAPSHOT', 'Persisted witness transition chain is inconsistent');
        }
        expected = { sequence: payload[5], digest: payload[6] };
        this.transitions.set(transition.transitionId, {
          status: 'committed',
          payload: transition.payload,
          checkpoint: { ...expected },
        });
      }

      if (!sameCheckpoint(expected, snapshot.checkpoint)) {
        throw new ProtocolError('INVALID_WITNESS_SNAPSHOT', 'Persisted witness terminal checkpoint does not match its transition chain');
      }
      this.checkpoint = { ...snapshot.checkpoint };
    }
  }

  exportSnapshot(): WitnessSnapshot {
    return {
      tenant: this.tenant,
      checkpoint: { ...this.checkpoint },
      transitions: Array.from(this.transitions, ([transitionId, transition]) => ({
        transitionId,
        status: transition.status,
        payload: transition.payload,
        checkpoint: { ...transition.checkpoint },
      })),
    };
  }

  setAvailable(available: boolean): void {
    this.available = available;
  }

  readCheckpoint(): Checkpoint {
    this.assertAvailable();
    return { ...this.checkpoint };
  }

  getTransition(transitionId: string): WitnessTransition | undefined {
    this.assertAvailable();
    const transition = this.transitions.get(transitionId);
    return transition ? {
      status: transition.status,
      payload: transition.payload,
      checkpoint: { ...transition.checkpoint },
    } : undefined;
  }

  /**
   * Test-only deterministic signer. Never use this as a cryptographic proof.
   */
  proofFor(input: Omit<TransitionProof, 'tenant' | 'signature'>): TransitionProof {
    const unsigned = { ...input, tenant: this.tenant };
    return {
      ...unsigned,
      signature: `TEST_ONLY:${proofPayload(unsigned)}`,
    };
  }

  verifyProof(proof: TransitionProof): void {
    this.assertAvailable();
    if (
      typeof proof !== 'object' || proof === null || Array.isArray(proof) ||
      typeof proof.tenant !== 'string' || !proof.tenant ||
      typeof proof.transitionId !== 'string' || !proof.transitionId ||
      typeof proof.previousSequence !== 'number' ||
      typeof proof.previousDigest !== 'string' || !proof.previousDigest ||
      typeof proof.nextSequence !== 'number' ||
      typeof proof.nextDigest !== 'string' || !proof.nextDigest ||
      typeof proof.signature !== 'string' || !proof.signature
    ) {
      throw new ProtocolError('INVALID_PROOF', 'Witness rejected a malformed proof envelope');
    }
    const { signature, ...unsigned } = proof;
    const payload = proofPayload(unsigned);
    if (proof.tenant !== this.tenant || signature !== `TEST_ONLY:${payload}`) {
      throw new ProtocolError('INVALID_PROOF', 'Witness rejected tenant or signer proof');
    }
  }

  advanceCheckpoint(proof: TransitionProof): Checkpoint {
    this.verifyProof(proof);
    const { ...unsigned } = proof;
    const payload = proofPayload(unsigned);
    if (
      typeof proof.transitionId !== 'string' || !proof.transitionId ||
      !Number.isSafeInteger(proof.previousSequence) || proof.previousSequence < 0 ||
      !Number.isSafeInteger(proof.nextSequence) ||
      proof.nextSequence !== proof.previousSequence + 1 ||
      typeof proof.previousDigest !== 'string' || !proof.previousDigest ||
      typeof proof.nextDigest !== 'string' || !proof.nextDigest
    ) {
      throw new ProtocolError('INVALID_SUCCESSOR', 'Witness requires valid identifiers, digests, and a safe contiguous successor sequence');
    }

    const prior = this.transitions.get(proof.transitionId);
    if (prior) {
      if (prior.payload !== payload) {
        throw new ProtocolError('TRANSITION_ID_CONFLICT', 'Transition ID was reused with a different payload');
      }
      return { ...prior.checkpoint };
    }

    if (
      this.checkpoint.sequence !== proof.previousSequence ||
      this.checkpoint.digest !== proof.previousDigest
    ) {
      throw new ProtocolError('STALE_PREDECESSOR', 'Witness checkpoint no longer matches the proposed predecessor');
    }

    const next = { sequence: proof.nextSequence, digest: proof.nextDigest };
    this.checkpoint = next;
    this.transitions.set(proof.transitionId, {
      status: 'committed',
      payload,
      checkpoint: { ...next },
    });
    return { ...next };
  }

  private assertAvailable(): void {
    if (!this.available) {
      throw new ProtocolError('WITNESS_UNAVAILABLE', 'Witness is unavailable; protected operations must fail closed');
    }
  }
}

export class LocalReplica {
  private committed: Checkpoint;
  private pending: PendingTransition | null = null;

  constructor(
    private readonly witness: MonotonicWitness,
    initialCheckpoint?: Checkpoint,
  ) {
    this.committed = initialCheckpoint !== undefined
      ? validateLocalCheckpoint(initialCheckpoint, 'INVALID_LOCAL_CHECKPOINT')
      : witness.readCheckpoint();
  }

  localCheckpoint(): Checkpoint {
    return { ...this.committed };
  }

  restoreLocalSnapshot(snapshot: Checkpoint): void {
    const candidate = validateLocalCheckpoint(snapshot, 'INVALID_LOCAL_SNAPSHOT');
    this.committed = candidate;
  }

  /**
   * Restore a test-only PENDING journal row after restart.
   * Journal metadata must exactly match the serialized proof; recover() then
   * independently revalidates the proof and witness receipt before promotion.
   */
  restorePending(value: unknown): void {
    if (this.pending) {
      throw new ProtocolError('PENDING_TRANSITION', 'A pending transition is already loaded');
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new ProtocolError('INVALID_PENDING_RECORD', 'Persisted pending journal row must be an object');
    }

    const record = value as Partial<PendingRecord>;
    if (
      record.status !== 'PENDING' ||
      typeof record.tenant !== 'string' || !record.tenant ||
      typeof record.transitionId !== 'string' || !record.transitionId ||
      !Number.isSafeInteger(record.previousSequence) || record.previousSequence! < 0 ||
      typeof record.previousDigest !== 'string' || !record.previousDigest ||
      !Number.isSafeInteger(record.nextSequence) ||
      record.nextSequence !== record.previousSequence! + 1 ||
      typeof record.nextDigest !== 'string' || !record.nextDigest ||
      typeof record.proof !== 'string' || !record.proof
    ) {
      throw new ProtocolError('INVALID_PENDING_RECORD', 'Persisted pending journal row has an invalid shape');
    }

    let candidate: Partial<TransitionProof>;
    try {
      const parsed: unknown = JSON.parse(record.proof);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('proof must be an object');
      }
      candidate = parsed as Partial<TransitionProof>;
    } catch {
      throw new ProtocolError('INVALID_PENDING_RECORD', 'Persisted pending proof is not valid JSON');
    }

    if (
      typeof candidate.tenant !== 'string' || !candidate.tenant ||
      typeof candidate.transitionId !== 'string' || !candidate.transitionId ||
      !Number.isSafeInteger(candidate.previousSequence) || candidate.previousSequence! < 0 ||
      typeof candidate.previousDigest !== 'string' || !candidate.previousDigest ||
      !Number.isSafeInteger(candidate.nextSequence) ||
      candidate.nextSequence !== candidate.previousSequence! + 1 ||
      typeof candidate.nextDigest !== 'string' || !candidate.nextDigest ||
      typeof candidate.signature !== 'string' || !candidate.signature
    ) {
      throw new ProtocolError('INVALID_PENDING_RECORD', 'Persisted pending proof has an invalid shape');
    }

    if (
      record.tenant !== candidate.tenant ||
      record.transitionId !== candidate.transitionId ||
      record.previousSequence !== candidate.previousSequence ||
      record.previousDigest !== candidate.previousDigest ||
      record.nextSequence !== candidate.nextSequence ||
      record.nextDigest !== candidate.nextDigest
    ) {
      throw new ProtocolError('PENDING_RECORD_MISMATCH', 'SQLite pending metadata does not match its serialized proof');
    }

    this.pending = { proof: candidate as TransitionProof };
  }

  async transition(input: TransitionInput): Promise<Checkpoint> {
    if (
      typeof input !== 'object' || input === null || Array.isArray(input) ||
      typeof input.transitionId !== 'string' || !input.transitionId ||
      typeof input.nextDigest !== 'string' || !input.nextDigest ||
      (input.crashAt !== undefined &&
        input.crashAt !== 'after-pending' &&
        input.crashAt !== 'after-witness' &&
        input.crashAt !== 'ambiguous-after-witness')
    ) {
      throw new ProtocolError('INVALID_TRANSITION_INPUT', 'Transition envelope, identifiers, digest, or crash control are invalid');
    }
    if (this.pending) {
      throw new ProtocolError('PENDING_TRANSITION', 'A previous transition requires recovery');
    }

    const predecessor = this.witness.readCheckpoint();
    if (!sameCheckpoint(this.committed, predecessor)) {
      throw new ProtocolError('CHECKPOINT_MISMATCH', 'Local state does not match the witness checkpoint');
    }

    const proof = this.witness.proofFor({
      transitionId: input.transitionId,
      previousSequence: predecessor.sequence,
      previousDigest: predecessor.digest,
      nextSequence: predecessor.sequence + 1,
      nextDigest: input.nextDigest,
    });
    this.pending = { proof };

    // Yield so separate local replicas can race from the same predecessor.
    await Promise.resolve();

    if (input.crashAt === 'after-pending') {
      throw new ProtocolError('INJECTED_CRASH', 'Simulated crash after durable local PENDING stage');
    }

    const witnessed = this.witness.advanceCheckpoint(proof);
    if (input.crashAt === 'after-witness') {
      throw new ProtocolError('INJECTED_CRASH', 'Simulated crash after witness advance and before local promotion');
    }
    if (input.crashAt === 'ambiguous-after-witness') {
      throw new ProtocolError('AMBIGUOUS_WITNESS_OUTCOME', 'Simulated lost response after witness commit');
    }

    this.promote(proof, witnessed);
    return { ...this.committed };
  }

  async recover(
    terminalize: (
      transitionId: string,
      receipt: WitnessTransition & { transitionId: string },
    ) => unknown,
  ): Promise<Checkpoint> {
    if (!this.pending) {
      const current = this.witness.readCheckpoint();
      if (!sameCheckpoint(this.committed, current)) {
        throw new ProtocolError('CHECKPOINT_MISMATCH', 'No pending evidence can explain the witness/local mismatch');
      }
      return { ...this.committed };
    }

    const proof = this.pending.proof;
    // Re-validate the persisted proof after restart before trusting a prior receipt.
    this.witness.verifyProof(proof);
    const recorded = this.witness.getTransition(proof.transitionId);

    if (recorded) {
      const expectedPayload = proofPayload({
        tenant: proof.tenant,
        transitionId: proof.transitionId,
        previousSequence: proof.previousSequence,
        previousDigest: proof.previousDigest,
        nextSequence: proof.nextSequence,
        nextDigest: proof.nextDigest,
      });
      if (recorded.payload !== expectedPayload || !sameCheckpoint(recorded.checkpoint, {
        sequence: proof.nextSequence,
        digest: proof.nextDigest,
      })) {
        throw new ProtocolError('RECOVERY_EVIDENCE_MISMATCH', 'Witness transition does not match the durable local pending proof');
      }
      const currentCheckpoint = this.witness.readCheckpoint();
      if (!sameCheckpoint(currentCheckpoint, recorded.checkpoint)) {
        const isAhead = currentCheckpoint.sequence > recorded.checkpoint.sequence;
        throw new ProtocolError(
          isAhead ? 'WITNESS_AHEAD_OF_PENDING' : 'WITNESS_CHECKPOINT_MISMATCH',
          'The witness checkpoint no longer equals the pending transition receipt; local recovery must remain blocked',
        );
      }
      const receipt = {
        transitionId: proof.transitionId,
        status: recorded.status,
        payload: recorded.payload,
        checkpoint: { ...recorded.checkpoint },
      };
      const acknowledgement = terminalize(proof.transitionId, receipt);
      assertTerminalizationAcknowledgement(acknowledgement, proof.transitionId, receipt);
      this.promote(proof, recorded.checkpoint);
      return { ...this.committed };
    }

    const current = this.witness.readCheckpoint();
    if (
      current.sequence !== proof.previousSequence ||
      current.digest !== proof.previousDigest
    ) {
      throw new ProtocolError('UNRESOLVED_WITNESS_STATE', 'Witness advanced or diverged without matching transition evidence');
    }

    const advanced = this.witness.advanceCheckpoint(proof);
    const committedReceipt = this.witness.getTransition(proof.transitionId);
    if (!committedReceipt || !sameCheckpoint(committedReceipt.checkpoint, advanced)) {
      throw new ProtocolError('RECOVERY_EVIDENCE_MISMATCH', 'Witness did not return the exact committed transition receipt');
    }
    const receipt = { transitionId: proof.transitionId, ...committedReceipt };
    const acknowledgement = terminalize(proof.transitionId, receipt);
    assertTerminalizationAcknowledgement(acknowledgement, proof.transitionId, receipt);
    this.promote(proof, advanced);
    return { ...this.committed };
  }

  protectedRead(): Checkpoint {
    if (this.pending) {
      throw new ProtocolError('PENDING_TRANSITION', 'Protected read blocked while a transition is unresolved');
    }
    const witnessed = this.witness.readCheckpoint();
    if (!sameCheckpoint(this.committed, witnessed)) {
      throw new ProtocolError('CHECKPOINT_MISMATCH', 'Local checkpoint differs from the independent witness');
    }
    return { ...this.committed };
  }

  private promote(proof: TransitionProof, witnessed: Checkpoint): void {
    const expected = { sequence: proof.nextSequence, digest: proof.nextDigest };
    if (!sameCheckpoint(witnessed, expected)) {
      throw new ProtocolError('PROMOTION_MISMATCH', 'Local promotion requires the exact witness-committed checkpoint');
    }
    this.committed = { ...expected };
    this.pending = null;
  }
}
