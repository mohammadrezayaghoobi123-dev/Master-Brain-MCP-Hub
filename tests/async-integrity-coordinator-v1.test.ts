import { describe, expect, it, vi } from 'vitest';
import {
  createAsyncIntegrityCoordinatorV1,
  type IntegrityAuthorityResultV1,
  type IntegritySignerV1,
  type IntegrityWitnessV1,
} from '../src/lib/async-integrity-coordinator-v1.js';
import type {
  DefinitiveRejectionV1,
  IntegrityLocalStoreV1,
  IntegrityLocalTransitionRecordV1,
  IntegrityTransitionEnvelopeV1,
  SignerProofV1,
  WitnessReceiptV1,
} from '../src/lib/integrity-local-store-v1.js';

const tenant = { orgId: 'org-coordinator-test', projectId: 'project-coordinator-test' };
const envelope: IntegrityTransitionEnvelopeV1 = {
  protocol: 'master-brain-integrity-v1',
  tenant,
  transitionId: 'coordinator-transition-001',
  transitionType: 'CLAIM_RESERVED',
  previous: { sequence: 0, digest: 'genesis' },
  next: { sequence: 1, digest: 'next' },
  payloadDigest: 'a'.repeat(64),
  evidenceDigest: 'b'.repeat(64),
};
const proof: SignerProofV1 = {
  protocol: 'master-brain-integrity-v1',
  transitionId: envelope.transitionId,
  envelopeDigest: 'c'.repeat(64),
  payloadDigest: envelope.payloadDigest,
  signerKeyId: 'test-signer',
  algorithm: 'Ed25519',
  signature: 'signed-envelope',
  issuedAt: '2026-12-31T00:00:00.000Z',
};
const receipt: WitnessReceiptV1 = {
  protocol: 'master-brain-integrity-v1',
  tenant,
  transitionId: envelope.transitionId,
  envelopeDigest: 'c'.repeat(64),
  payloadDigest: envelope.payloadDigest,
  previous: envelope.previous,
  next: envelope.next,
  outcome: 'COMMITTED',
  witnessId: 'test-witness',
  committedAt: '2026-12-31T00:00:01.000Z',
  authentication: 'authenticated-receipt',
};
const signerRejection: DefinitiveRejectionV1 = {
  authority: 'SIGNER',
  transitionId: envelope.transitionId,
  envelopeDigest: 'c'.repeat(64),
  payloadDigest: envelope.payloadDigest,
  code: 'POLICY_DENIED',
  definitive: true,
};
const witnessRejection: DefinitiveRejectionV1 = {
  ...signerRejection,
  authority: 'WITNESS',
  code: 'WITNESS_NO_ADVANCE',
};

function record(state: IntegrityLocalTransitionRecordV1['state']): IntegrityLocalTransitionRecordV1 {
  return {
    state,
    envelope,
    canonicalEnvelope: JSON.stringify(envelope),
    envelopeDigest: 'c'.repeat(64),
    signerProof: state === 'PENDING' || state === 'COMMITTED' ? proof : null,
    witnessReceipt: state === 'COMMITTED' ? receipt : null,
    rejection: state === 'REJECTED' ? signerRejection : null,
  };
}

function makeStore(initial: IntegrityLocalTransitionRecordV1['state'] | null = null) {
  let current = initial ? record(initial) : null;
  const store = {
    readCommittedSnapshot: vi.fn(() => ({
      integrityMode: 'LOCAL_ONLY' as const,
      tenant,
      checkpoint: current?.state === 'COMMITTED' ? envelope.next : envelope.previous,
    })),
    prepareTransition: vi.fn((intent: IntegrityTransitionEnvelopeV1) => {
      if (current && current.canonicalEnvelope !== JSON.stringify(intent)) {
        throw new Error('transition ID reused with a different canonical envelope');
      }
      if (!current) current = record('PREPARED');
      return current;
    }),
    stageAuthorizedTransition: vi.fn(() => {
      current = record('PENDING');
      return current;
    }),
    promotePendingTransition: vi.fn(() => {
      current = record('COMMITTED');
      return current;
    }),
    recordDefinitiveRejection: vi.fn((_id: string, rejection: DefinitiveRejectionV1) => {
      current = { ...record('REJECTED'), rejection };
      return current;
    }),
    readUnresolvedTransition: vi.fn(() => current && ['PREPARED', 'PENDING'].includes(current.state) ? current : null),
    readPendingTransition: vi.fn(() => current?.state === 'PENDING' ? current : null),
    close: vi.fn(),
  } as unknown as IntegrityLocalStoreV1;
  return { store, current: () => current };
}

const confirmedSigner: IntegrityAuthorityResultV1<SignerProofV1> = {
  outcome: 'CONFIRMED',
  value: proof,
};
const confirmedWitness: IntegrityAuthorityResultV1<WitnessReceiptV1> = {
  outcome: 'CONFIRMED',
  value: receipt,
};
const unknown = (reason = 'response timed out'): IntegrityAuthorityResultV1<never> => ({
  outcome: 'UNKNOWN',
  reason,
});
const unavailable = (reason = 'authority unavailable'): IntegrityAuthorityResultV1<never> => ({
  outcome: 'UNAVAILABLE',
  reason,
});

function signer(result: IntegrityAuthorityResultV1<SignerProofV1>): IntegritySignerV1 {
  return { authorize: vi.fn(async () => result) };
}
function witness(result: IntegrityAuthorityResultV1<WitnessReceiptV1>): IntegrityWitnessV1 {
  return { commit: vi.fn(async () => result) };
}

describe('AsyncIntegrityCoordinatorV1 hostile authority boundary', () => {
  it('persists PREPARED before calling the signer and commits only after a confirmed witness receipt', async () => {
    const { store } = makeStore();
    const signing = signer(confirmedSigner);
    const witnessing = witness(confirmedWitness);
    const coordinator = createAsyncIntegrityCoordinatorV1({ store, signer: signing, witness: witnessing });

    const result = await coordinator.execute(envelope);

    expect(store.prepareTransition).toHaveBeenCalledOnce();
    expect(signing.authorize).toHaveBeenCalledOnce();
    expect(store.stageAuthorizedTransition).toHaveBeenCalledOnce();
    expect(witnessing.commit).toHaveBeenCalledOnce();
    expect(store.promotePendingTransition).toHaveBeenCalledOnce();
    expect(result.outcome).toBe('COMMITTED');
  });

  it('keeps PREPARED on signer timeout and never calls the witness', async () => {
    const { store, current } = makeStore();
    const signing = signer(unknown());
    const witnessing = witness(confirmedWitness);
    const coordinator = createAsyncIntegrityCoordinatorV1({ store, signer: signing, witness: witnessing });

    const result = await coordinator.execute(envelope);

    expect(result.outcome).toBe('UNKNOWN');
    expect(current()?.state).toBe('PREPARED');
    expect(store.stageAuthorizedTransition).not.toHaveBeenCalled();
    expect(witnessing.commit).not.toHaveBeenCalled();
  });

  it('keeps PREPARED when signer is unavailable; unavailability is not rejection', async () => {
    const { store, current } = makeStore();
    const coordinator = createAsyncIntegrityCoordinatorV1({
      store,
      signer: signer(unavailable()),
      witness: witness(confirmedWitness),
    });

    const result = await coordinator.execute(envelope);

    expect(result.outcome).toBe('UNAVAILABLE');
    expect(current()?.state).toBe('PREPARED');
    expect(store.recordDefinitiveRejection).not.toHaveBeenCalled();
  });

  it('retains PENDING on ambiguous witness timeout and retries the same proof without re-signing', async () => {
    const { store, current } = makeStore();
    const signing = signer(confirmedSigner);
    const witnessing = witness(unknown());
    const coordinator = createAsyncIntegrityCoordinatorV1({ store, signer: signing, witness: witnessing });

    const result = await coordinator.execute(envelope);

    expect(result.outcome).toBe('UNKNOWN');
    expect(current()?.state).toBe('PENDING');
    expect(signing.authorize).toHaveBeenCalledOnce();
    expect(store.promotePendingTransition).not.toHaveBeenCalled();
  });

  it('does not convert witness unavailability into a definitive rejection', async () => {
    const { store, current } = makeStore();
    const coordinator = createAsyncIntegrityCoordinatorV1({
      store,
      signer: signer(confirmedSigner),
      witness: witness(unavailable()),
    });

    const result = await coordinator.execute(envelope);

    expect(result.outcome).toBe('UNAVAILABLE');
    expect(current()?.state).toBe('PENDING');
    expect(store.recordDefinitiveRejection).not.toHaveBeenCalled();
  });

  it('records only an explicit definitive witness no-advance rejection', async () => {
    const { store, current } = makeStore();
    const rejected: IntegrityAuthorityResultV1<WitnessReceiptV1> = {
      outcome: 'REJECTED',
      rejection: witnessRejection,
    };
    const coordinator = createAsyncIntegrityCoordinatorV1({
      store,
      signer: signer(confirmedSigner),
      witness: witness(rejected),
    });

    const result = await coordinator.execute(envelope);

    expect(result.outcome).toBe('REJECTED');
    expect(current()?.state).toBe('REJECTED');
    expect(store.recordDefinitiveRejection).toHaveBeenCalledWith(envelope.transitionId, witnessRejection);
  });

  it('reports LOCAL_PROMOTION_UNKNOWN if the witness confirmed but local SQLite promotion failed', async () => {
    const { store, current } = makeStore();
    vi.mocked(store.promotePendingTransition).mockImplementation(() => {
      throw new Error('injected local commit failure');
    });
    const coordinator = createAsyncIntegrityCoordinatorV1({
      store,
      signer: signer(confirmedSigner),
      witness: witness(confirmedWitness),
    });

    const result = await coordinator.execute(envelope);

    expect(result.outcome).toBe('LOCAL_PROMOTION_UNKNOWN');
    expect(current()?.state).toBe('PENDING');
  });

  it('recovers PENDING by retrying the exact same witness request and does not re-run signer', async () => {
    const { store } = makeStore('PENDING');
    const signing = signer(confirmedSigner);
    const witnessing = witness(confirmedWitness);
    const coordinator = createAsyncIntegrityCoordinatorV1({ store, signer: signing, witness: witnessing });

    const result = await coordinator.recover();

    expect(result?.outcome).toBe('COMMITTED');
    expect(signing.authorize).not.toHaveBeenCalled();
    expect(witnessing.commit).toHaveBeenCalledOnce();
    expect(witnessing.commit).toHaveBeenCalledWith(envelope, proof);
    expect(store.promotePendingTransition).toHaveBeenCalledWith(envelope.transitionId, receipt);
  });

  it('recovers PREPARED by retrying signer with the original envelope and only then contacts witness', async () => {
    const { store } = makeStore('PREPARED');
    const signing = signer(confirmedSigner);
    const witnessing = witness(confirmedWitness);
    const coordinator = createAsyncIntegrityCoordinatorV1({ store, signer: signing, witness: witnessing });

    const result = await coordinator.recover();

    expect(result?.outcome).toBe('COMMITTED');
    expect(signing.authorize).toHaveBeenCalledWith(envelope);
    expect(witnessing.commit).toHaveBeenCalledWith(envelope, proof);
  });

  it('does not claim completion when there is no unresolved local transition to recover', async () => {
    const { store } = makeStore();
    const coordinator = createAsyncIntegrityCoordinatorV1({
      store,
      signer: signer(confirmedSigner),
      witness: witness(confirmedWitness),
    });

    expect(await coordinator.recover()).toBeNull();
  });
});
