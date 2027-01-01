import { integrityPayloadDigestV1 } from './integrity-canonical-v1.js';
import type {
  AuthorizationEvidenceV1,
  CheckpointV1,
  DefinitiveRejectionV1,
  IntegrityLocalStoreV1,
  IntegrityLocalTransitionRecordV1,
  IntegrityTransitionEnvelopeV1,
  IntegrityTransitionLookupV1,
  SignerProofV1,
  WitnessReceiptV1,
} from './integrity-local-store-v1.js';

export type IntegrityAuthorityResultV1<T> =
  | { outcome: 'CONFIRMED'; value: T }
  | { outcome: 'REJECTED'; rejection: DefinitiveRejectionV1 }
  | { outcome: 'UNKNOWN'; reason: string }
  | { outcome: 'UNAVAILABLE'; reason: string; requestDisposition: 'NOT_DISPATCHED' };

export interface IntegritySignerV1 {
  /**
   * Must be idempotent for the same transition ID and canonical envelope.
   * Implementations must authenticate returned proofs before reporting CONFIRMED.
   */
  authorize(envelope: IntegrityTransitionEnvelopeV1, authorizationEvidence: AuthorizationEvidenceV1): Promise<IntegrityAuthorityResultV1<SignerProofV1>>;
}

export interface IntegrityWitnessV1 {
  /** Read-only checkpoint read. Implementations must authenticate the returned checkpoint. */
  readCheckpoint(
    tenant: IntegrityTransitionEnvelopeV1['tenant']
  ): Promise<IntegrityAuthorityResultV1<CheckpointV1>>;
  /** Read-only lookup. Implementations must authenticate the returned transition evidence. */
  getTransition(
    tenant: IntegrityTransitionEnvelopeV1['tenant'],
    transitionId: string
  ): Promise<IntegrityAuthorityResultV1<IntegrityTransitionLookupV1>>;
  /**
   * Must be idempotent for the same transition ID, envelope, and signer proof.
   * Implementations must authenticate returned receipts/rejections before reporting them.
   */
  commit(
    envelope: IntegrityTransitionEnvelopeV1,
    proof: SignerProofV1
  ): Promise<IntegrityAuthorityResultV1<WitnessReceiptV1>>;
}

export interface AsyncIntegrityCoordinatorOptionsV1 {
  store: IntegrityLocalStoreV1;
  signer: IntegritySignerV1;
  witness: IntegrityWitnessV1;
}

export type AsyncIntegrityCoordinatorResultV1 =
  | {
      outcome: 'COMMITTED';
      transition: IntegrityLocalTransitionRecordV1;
    }
  | {
      outcome: 'REJECTED';
      transition: IntegrityLocalTransitionRecordV1;
      rejection: DefinitiveRejectionV1;
    }
  | {
      outcome: 'UNKNOWN' | 'UNAVAILABLE';
      phase: 'SIGNER' | 'WITNESS';
      transitionId: string;
      reason: string;
    }
  | {
      outcome: 'LOCAL_PROMOTION_UNKNOWN';
      phase: 'LOCAL_PROMOTION';
      transitionId: string;
      receipt: WitnessReceiptV1;
      reason: string;
    };

export interface AsyncIntegrityCoordinatorV1 {
  execute(envelope: IntegrityTransitionEnvelopeV1, authorizationEvidence: AuthorizationEvidenceV1): Promise<AsyncIntegrityCoordinatorResultV1>;
  /** Resume exactly the persisted unresolved phase; returns null when there is no work. */
  recover(): Promise<AsyncIntegrityCoordinatorResultV1 | null>;
}

function isValidCheckpoint(value: CheckpointV1): boolean {
  return Number.isSafeInteger(value?.sequence)
    && value.sequence >= 0
    && typeof value.digest === 'string'
    && value.digest.trim().length > 0;
}

function sameCheckpoint(left: CheckpointV1, right: CheckpointV1): boolean {
  return left.sequence === right.sequence && left.digest === right.digest;
}

function safeReason(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  return 'authority operation failed without a usable diagnostic';
}

function isBoundSignerProof(
  proof: SignerProofV1,
  transition: IntegrityLocalTransitionRecordV1
): boolean {
  return proof?.protocol === 'master-brain-integrity-v1'
    && proof.transitionId === transition.envelope.transitionId
    && proof.envelopeDigest === transition.envelopeDigest
    && proof.envelopeDigest === integrityPayloadDigestV1(transition.envelope)
    && proof.payloadDigest === transition.envelope.payloadDigest
    && typeof proof.signerKeyId === 'string' && proof.signerKeyId.trim().length > 0
    && typeof proof.algorithm === 'string' && proof.algorithm.trim().length > 0
    && typeof proof.signature === 'string' && proof.signature.trim().length > 0
    && typeof proof.issuedAt === 'string' && proof.issuedAt.trim().length > 0;
}

function isBoundWitnessReceipt(
  receipt: WitnessReceiptV1,
  transition: IntegrityLocalTransitionRecordV1
): boolean {
  const envelope = transition.envelope;
  return receipt?.protocol === 'master-brain-integrity-v1'
    && receipt.tenant?.orgId === envelope.tenant.orgId
    && receipt.tenant?.projectId === envelope.tenant.projectId
    && receipt.transitionId === envelope.transitionId
    && receipt.envelopeDigest === transition.envelopeDigest
    && receipt.envelopeDigest === integrityPayloadDigestV1(envelope)
    && receipt.payloadDigest === envelope.payloadDigest
    && receipt.previous?.sequence === envelope.previous.sequence
    && receipt.previous?.digest === envelope.previous.digest
    && receipt.next?.sequence === envelope.next.sequence
    && receipt.next?.digest === envelope.next.digest
    && receipt.outcome === 'COMMITTED'
    && typeof receipt.witnessId === 'string' && receipt.witnessId.trim().length > 0
    && typeof receipt.committedAt === 'string' && receipt.committedAt.trim().length > 0
    && typeof receipt.authentication === 'string' && receipt.authentication.trim().length > 0;
}

function isBoundRejection(
  rejection: DefinitiveRejectionV1,
  authority: 'SIGNER' | 'WITNESS',
  transition: IntegrityLocalTransitionRecordV1
): boolean {
  return rejection?.authority === authority
    && rejection.transitionId === transition.envelope.transitionId
    && rejection.envelopeDigest === transition.envelopeDigest
    && rejection.payloadDigest === transition.envelope.payloadDigest
    && rejection.definitive === true;
}

class AsyncIntegrityCoordinatorImplV1 implements AsyncIntegrityCoordinatorV1 {
  private readonly store: IntegrityLocalStoreV1;
  private readonly signer: IntegritySignerV1;
  private readonly witness: IntegrityWitnessV1;
  private readonly inFlight = new Map<string, Promise<AsyncIntegrityCoordinatorResultV1>>();

  constructor(options: AsyncIntegrityCoordinatorOptionsV1) {
    this.store = options.store;
    this.signer = options.signer;
    this.witness = options.witness;
  }

  private runOnce(
    transitionId: string,
    operation: () => Promise<AsyncIntegrityCoordinatorResultV1>
  ): Promise<AsyncIntegrityCoordinatorResultV1> {
    const existing = this.inFlight.get(transitionId);
    if (existing) return existing;

    const pending = Promise.resolve().then(operation).finally(() => {
      if (this.inFlight.get(transitionId) === pending) this.inFlight.delete(transitionId);
    });
    this.inFlight.set(transitionId, pending);
    return pending;
  }

  execute(envelope: IntegrityTransitionEnvelopeV1, authorizationEvidence: AuthorizationEvidenceV1): Promise<AsyncIntegrityCoordinatorResultV1> {
    return Promise.resolve().then(() => {
      // Validate identity and immutable authorization evidence before coalescing by transition ID.
      const prepared = this.store.prepareTransition(envelope, authorizationEvidence);
      return this.runOnce(envelope.transitionId, () => this.advance(prepared));
    });
  }

  async recover(): Promise<AsyncIntegrityCoordinatorResultV1 | null> {
    const unresolved = this.store.readUnresolvedTransition();
    if (!unresolved) return null;
    return this.runOnce(unresolved.envelope.transitionId, () => this.advance(unresolved));
  }

  private async advance(
    initial: IntegrityLocalTransitionRecordV1
  ): Promise<AsyncIntegrityCoordinatorResultV1> {
    let transition = initial;
    const transitionId = transition.envelope.transitionId;

    if (transition.state === 'COMMITTED') {
      return { outcome: 'COMMITTED', transition };
    }
    if (transition.state === 'REJECTED') {
      if (!transition.rejection) {
        return {
          outcome: 'UNKNOWN',
          phase: transition.signerProof ? 'WITNESS' : 'SIGNER',
          transitionId,
          reason: 'rejected local transition is missing its definitive rejection evidence',
        };
      }
      return { outcome: 'REJECTED', transition, rejection: transition.rejection };
    }

    if (transition.state === 'PREPARED') {
      let checkpointResult: IntegrityAuthorityResultV1<CheckpointV1>;
      try {
        checkpointResult = await this.witness.readCheckpoint(transition.envelope.tenant);
      } catch (error) {
        return {
          outcome: 'UNAVAILABLE',
          phase: 'WITNESS',
          transitionId,
          reason: safeReason(error),
        };
      }
      if (checkpointResult.outcome !== 'CONFIRMED') {
        return {
          outcome: checkpointResult.outcome === 'UNAVAILABLE' ? 'UNAVAILABLE' : 'UNKNOWN',
          phase: 'WITNESS',
          transitionId,
          reason: checkpointResult.outcome === 'REJECTED' ? 'read-only checkpoint lookup returned a rejection' : checkpointResult.reason,
        };
      }
      let localCheckpoint: CheckpointV1;
      try {
        localCheckpoint = this.store.readCommittedSnapshot().checkpoint;
      } catch (error) {
        return {
          outcome: 'UNKNOWN',
          phase: 'WITNESS',
          transitionId,
          reason: safeReason(error),
        };
      }
      if (!isValidCheckpoint(checkpointResult.value)
        || !sameCheckpoint(checkpointResult.value, localCheckpoint)
        || !sameCheckpoint(checkpointResult.value, transition.envelope.previous)) {
        return {
          outcome: 'UNKNOWN',
          phase: 'WITNESS',
          transitionId,
          reason: 'authenticated witness checkpoint does not match the local and envelope predecessor checkpoints',
        };
      }

      let signerResult: IntegrityAuthorityResultV1<SignerProofV1>;
      try {
        signerResult = await this.signer.authorize(transition.envelope, transition.authorizationEvidence);
      } catch (error) {
        return {
          outcome: 'UNKNOWN',
          phase: 'SIGNER',
          transitionId,
          reason: safeReason(error),
        };
      }

      if (signerResult.outcome === 'UNKNOWN') {
        return {
          outcome: 'UNKNOWN',
          phase: 'SIGNER',
          transitionId,
          reason: signerResult.reason,
        };
      }
      if (signerResult.outcome === 'UNAVAILABLE') {
        if (signerResult.requestDisposition !== 'NOT_DISPATCHED') {
          return {
            outcome: 'UNKNOWN',
            phase: 'SIGNER',
            transitionId,
            reason: 'signer reported unavailability after possible dispatch; outcome remains unresolved',
          };
        }
        return {
          outcome: 'UNAVAILABLE',
          phase: 'SIGNER',
          transitionId,
          reason: signerResult.reason,
        };
      }
      if (signerResult.outcome === 'REJECTED') {
        if (!isBoundRejection(signerResult.rejection, 'SIGNER', transition)) {
          return {
            outcome: 'UNKNOWN',
            phase: 'SIGNER',
            transitionId,
            reason: 'signer rejection did not prove a definitive rejection for this transition',
          };
        }
        try {
          transition = this.store.recordDefinitiveRejection(transitionId, signerResult.rejection);
          return { outcome: 'REJECTED', transition, rejection: signerResult.rejection };
        } catch (error) {
          return { outcome: 'UNKNOWN', phase: 'SIGNER', transitionId, reason: safeReason(error) };
        }
      }

      if (!isBoundSignerProof(signerResult.value, transition)) {
        return {
          outcome: 'UNKNOWN',
          phase: 'SIGNER',
          transitionId,
          reason: 'confirmed signer proof is malformed or not bound to the exact canonical envelope',
        };
      }

      try {
        transition = this.store.stageAuthorizedTransition(transition.envelope, signerResult.value);
      } catch (error) {
        return {
          outcome: 'UNKNOWN',
          phase: 'SIGNER',
          transitionId,
          reason: `confirmed signer proof could not be staged locally: ${safeReason(error)}`,
        };
      }
    }

    if (transition.state !== 'PENDING' || !transition.signerProof) {
      return {
        outcome: 'UNKNOWN',
        phase: 'SIGNER',
        transitionId,
        reason: 'local transition is not a recoverable PENDING state with signer proof',
      };
    }

    // Resolve an earlier possibly-dispatched witness request before attempting another CAS.
    // A failed read-only lookup never resolves the durable PENDING transition.
    let lookupResult: IntegrityAuthorityResultV1<IntegrityTransitionLookupV1>;
    try {
      lookupResult = await this.witness.getTransition(transition.envelope.tenant, transitionId);
    } catch (error) {
      return {
        outcome: 'UNKNOWN',
        phase: 'WITNESS',
        transitionId,
        reason: safeReason(error),
      };
    }

    if (lookupResult.outcome === 'UNKNOWN' || lookupResult.outcome === 'UNAVAILABLE') {
      return {
        outcome: 'UNKNOWN',
        phase: 'WITNESS',
        transitionId,
        reason: lookupResult.reason,
      };
    }
    if (lookupResult.outcome === 'REJECTED') {
      if (!isBoundRejection(lookupResult.rejection, 'WITNESS', transition)) {
        return {
          outcome: 'UNKNOWN',
          phase: 'WITNESS',
          transitionId,
          reason: 'witness lookup rejection was not bound to this exact transition',
        };
      }
      try {
        transition = this.store.recordDefinitiveRejection(transitionId, lookupResult.rejection);
        return { outcome: 'REJECTED', transition, rejection: lookupResult.rejection };
      } catch (error) {
        return { outcome: 'UNKNOWN', phase: 'WITNESS', transitionId, reason: safeReason(error) };
      }
    }

    if (lookupResult.value.state === 'COMMITTED') {
      if (!isBoundWitnessReceipt(lookupResult.value.receipt, transition)) {
        return {
          outcome: 'UNKNOWN',
          phase: 'WITNESS',
          transitionId,
          reason: 'witness lookup returned a committed receipt not bound to the exact pending transition',
        };
      }
      try {
        transition = this.store.promotePendingTransition(transitionId, lookupResult.value.receipt);
        if (transition.state !== 'COMMITTED') {
          return {
            outcome: 'LOCAL_PROMOTION_UNKNOWN',
            phase: 'LOCAL_PROMOTION',
            transitionId,
            receipt: lookupResult.value.receipt,
            reason: 'witness lookup confirmed commit but local store did not expose COMMITTED',
          };
        }
        return { outcome: 'COMMITTED', transition };
      } catch (error) {
        return {
          outcome: 'LOCAL_PROMOTION_UNKNOWN',
          phase: 'LOCAL_PROMOTION',
          transitionId,
          receipt: lookupResult.value.receipt,
          reason: safeReason(error),
        };
      }
    }

    if (lookupResult.value.state === 'REJECTED') {
      if (!isBoundRejection(lookupResult.value.rejection, 'WITNESS', transition)) {
        return {
          outcome: 'UNKNOWN',
          phase: 'WITNESS',
          transitionId,
          reason: 'witness lookup returned a rejection not bound to the exact pending transition',
        };
      }
      try {
        transition = this.store.recordDefinitiveRejection(transitionId, lookupResult.value.rejection);
        return { outcome: 'REJECTED', transition, rejection: lookupResult.value.rejection };
      } catch (error) {
        return { outcome: 'UNKNOWN', phase: 'WITNESS', transitionId, reason: safeReason(error) };
      }
    }

    let checkpointAfterLookup: IntegrityAuthorityResultV1<CheckpointV1>;
    try {
      checkpointAfterLookup = await this.witness.readCheckpoint(transition.envelope.tenant);
    } catch (error) {
      return {
        outcome: 'UNKNOWN',
        phase: 'WITNESS',
        transitionId,
        reason: safeReason(error),
      };
    }
    if (checkpointAfterLookup.outcome !== 'CONFIRMED'
      || !isValidCheckpoint(checkpointAfterLookup.value)
      || !sameCheckpoint(checkpointAfterLookup.value, transition.envelope.previous)) {
      return {
        outcome: 'UNKNOWN',
        phase: 'WITNESS',
        transitionId,
        reason: 'witness checkpoint is unavailable or no longer matches the pending transition predecessor',
      };
    }

    let witnessResult: IntegrityAuthorityResultV1<WitnessReceiptV1>;
    try {
      witnessResult = await this.witness.commit(transition.envelope, transition.signerProof);
    } catch (error) {
      return {
        outcome: 'UNKNOWN',
        phase: 'WITNESS',
        transitionId,
        reason: safeReason(error),
      };
    }

    if (witnessResult.outcome === 'UNKNOWN') {
      return {
        outcome: 'UNKNOWN',
        phase: 'WITNESS',
        transitionId,
        reason: witnessResult.reason,
      };
    }
    if (witnessResult.outcome === 'UNAVAILABLE') {
      if (witnessResult.requestDisposition !== 'NOT_DISPATCHED') {
        return {
          outcome: 'UNKNOWN',
          phase: 'WITNESS',
          transitionId,
          reason: 'witness reported unavailability after possible dispatch; outcome remains unresolved',
        };
      }
      return {
        outcome: 'UNAVAILABLE',
        phase: 'WITNESS',
        transitionId,
        reason: witnessResult.reason,
      };
    }

    if (witnessResult.outcome === 'REJECTED') {
      if (!isBoundRejection(witnessResult.rejection, 'WITNESS', transition)) {
        return {
          outcome: 'UNKNOWN',
          phase: 'WITNESS',
          transitionId,
          reason: 'witness rejection did not prove a definitive no-advance outcome for this transition',
        };
      }
      try {
        transition = this.store.recordDefinitiveRejection(transitionId, witnessResult.rejection);
        return { outcome: 'REJECTED', transition, rejection: witnessResult.rejection };
      } catch (error) {
        return { outcome: 'UNKNOWN', phase: 'WITNESS', transitionId, reason: safeReason(error) };
      }
    }

    if (!isBoundWitnessReceipt(witnessResult.value, transition)) {
      return {
        outcome: 'UNKNOWN',
        phase: 'WITNESS',
        transitionId,
        reason: 'confirmed witness receipt is malformed or not bound to the exact tenant checkpoint transition',
      };
    }

    try {
      transition = this.store.promotePendingTransition(transitionId, witnessResult.value);
      if (transition.state !== 'COMMITTED') {
        return {
          outcome: 'LOCAL_PROMOTION_UNKNOWN',
          phase: 'LOCAL_PROMOTION',
          transitionId,
          receipt: witnessResult.value,
          reason: 'witness confirmed commit but local store did not expose COMMITTED',
        };
      }
      return { outcome: 'COMMITTED', transition };
    } catch (error) {
      return {
        outcome: 'LOCAL_PROMOTION_UNKNOWN',
        phase: 'LOCAL_PROMOTION',
        transitionId,
        receipt: witnessResult.value,
        reason: safeReason(error),
      };
    }
  }
}

/** Creates an injected, tenant-scoped coordinator; it does not select or qualify authority providers. */
export function createAsyncIntegrityCoordinatorV1(
  options: AsyncIntegrityCoordinatorOptionsV1
): AsyncIntegrityCoordinatorV1 {
  return new AsyncIntegrityCoordinatorImplV1(options);
}
