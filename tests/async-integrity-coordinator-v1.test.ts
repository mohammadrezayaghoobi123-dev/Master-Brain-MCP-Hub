import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { integrityPayloadDigestV1 } from '../src/lib/integrity-canonical-v1.js';
import {
  createSqliteIntegrityLocalStoreV1,
  integrityAuthorizationEvidenceDigestV1,
  type AuthorizationEvidenceClaimsV1,
  type AuthorizationEvidenceV1,
} from '../src/lib/integrity-local-store-v1.js';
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

const tenant = verifiedWitness({ orgId: 'org-coordinator-test', projectId: 'project-coordinator-test' ;)
const evidenceClaims: AuthorizationEvidenceClaimsV1 = {
  evidenceType: 'BACKEND_POSITIVE_RECEIPT',
  backendOperationId: 'coordinator-test-operation',
  claims: { operationId: 'coordinator-test-operation', receiptId: 'coordinator-test-receipt' },
};
const authorizationEvidence: AuthorizationEvidenceV1 = {
  ...evidenceClaims,
  evidenceDigest: integrityAuthorizationEvidenceDigestV1(evidenceClaims),
};
const envelope: IntegrityTransitionEnvelopeV1 = {
  protocol: 'master-brain-integrity-v1',
  tenant,
  transitionId: 'coordinator-transition-001',
  transitionType: 'CLAIM_RESERVED',
  previous: { sequence: 0, digest: 'genesis' },
  next: { sequence: 1, digest: 'next' },
  payloadDigest: 'a'.repeat(64),
  evidenceDigest: authorizationEvidence.evidenceDigest,
};
const proof: SignerProofV1 = {
  protocol: 'master-brain-integrity-v1',
  transitionId: envelope.transitionId,
  envelopeDigest: integrityPayloadDigestV1(envelope),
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
  envelopeDigest: integrityPayloadDigestV1(envelope),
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
  envelopeDigest: integrityPayloadDigestV1(envelope),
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
    envelopeDigest: integrityPayloadDigestV1(envelope),
    signerProof: state === 'PENDING' || state === 'COMMITTED' ? proof : null,
    witnessReceipt: state === 'COMMITTED' ? receipt : null,
    rejection: state === 'REJECTED' ? signerRejection : null,
    authorizationEvidence,
  };
}

function makeStore(initial: IntegrityLocalTransitionRecordV1['state'] | null = null) {
  let current = initial ? record(initial) : null;
  const store = verifiedWitness({
    readCommittedSnapshot: vi.fn(() => ({
      integrityMode: 'LOCAL_ONLY' as const,
      tenant,
      checkpoint: current?.state === 'COMMITTED' ? envelope.next : envelope.previous,
    })),
    prepareTransition: vi.fn((intent: IntegrityTransitionEnvelopeV1, evidence: AuthorizationEvidenceV1) => {
      if (current && current.canonicalEnvelope !== JSON.stringify(intent)) {
        throw new Error('transition ID reused with a different canonical envelope');
      }
      if (current && JSON.stringify(current.authorizationEvidence) !== JSON.stringify(evidence)) {
        throw new Error('transition ID reused with different authorization evidence');
      }
      if (!current) current = { ...record('PREPARED'), authorizationEvidence: evidence };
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
   )as unknown as IntegrityLocalStoreV1;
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
  requestDisposition: 'NOT_DISPATCHED',
});

function signer(result: IntegrityAuthorityResultV1<SignerProofV1>): IntegritySignerV1 {
  return {
    authorize: vi.fn(async () => result),
    verifyProof: vi.fn(async () => true),
    verifyRejection: vi.fn(async () => true),
  };
}
function witness(result: IntegrityAuthorityResultV1<WitnessReceiptV1>): IntegrityWitnessV1 {
  return {
    readCheckpoint: vi.fn(async () => ({ outcome: 'CONFIRMED' as const, value: envelope.previous })),
    verifyCheckpoint: vi.fn(async () => true),
    getTransition: vi.fn(async () => ({ outcome: 'CONFIRMED' as const, value: { state: 'ABSENT' as const } })),
    verifyTransitionLookup: vi.fn(async () => true),
    verifyReceipt: vi.fn(async () => true),
    verifyRejection: vi.fn(async () => true),
    commit: vi.fn(async () => result),
  };
}

function verifiedSigner(port: Pick<IntegritySignerV1, 'authorize'>): IntegritySignerV1 {
  return {
    ...port,
    verifyProof: vi.fn(async () => true),
    verifyRejection: vi.fn(async () => true),
  };
}
function verifiedWitness(
  port: Pick<IntegrityWitnessV1, 'readCheckpoint' | 'getTransition' | 'commit'>
): IntegrityWitnessV1 {
  return {
    ...port,
    verifyCheckpoint: vi.fn(async () => true),
    verifyTransitionLookup: vi.fn(async () => true),
    verifyReceipt: vi.fn(async () => true),
    verifyRejection: vi.fn(async () => true),
  };
}

describe('AsyncIntegrityCoordinatorV1 hostile authority boundary', () => {
  it('persists PREPARED before calling the signer and commits only after a confirmed witness receipt', async () => {
    const { store } = makeStore();
    const signing = signer(confirmedSigner);
    const witnessing = witness(confirmedWitness);
    const coordinator = createAsyncIntegrityCoordinatorV1({ store, signer: signing, witness: witnessing });

    const result = await coordinator.execute(envelope, authorizationEvidence);

    expect(store.prepareTransition).toHaveBeenCalledOnce();
    expect(signing.authorize).toHaveBeenCalledOnce();
    expect(signing.authorize).toHaveBeenCalledWith(envelope, authorizationEvidence);
    expect(store.stageAuthorizedTransition).toHaveBeenCalledOnce();
    expect(witnessing.commit).toHaveBeenCalledOnce();
    expect(store.promotePendingTransition).toHaveBeenCalledOnce();
    expect(result.outcome).toBe('COMMITTED');
  });

  it('fails closed when the signer cannot cryptographically authenticate its proof', async () => {
    const { store, current } = makeStore();
    const signing = signer(confirmedSigner);
    signing.verifyProof = vi.fn(async () => false);
    const witnessing = witness(confirmedWitness);
    const coordinator = createAsyncIntegrityCoordinatorV1({ store, signer: signing, witness: witnessing });

    const result = await coordinator.execute(envelope, authorizationEvidence);

    expect(result.outcome).toBe('UNKNOWN');
    expect(current()?.state).toBe('PREPARED');
    expect(store.stageAuthorizedTransition).not.toHaveBeenCalled();
    expect(witnessing.commit).not.toHaveBeenCalled();
  });

  it('fails closed when the witness cannot authenticate the predecessor checkpoint', async () => {
    const { store, current } = makeStore();
    const signing = signer(confirmedSigner);
    const witnessing = witness(confirmedWitness);
    witnessing.verifyCheckpoint = vi.fn(async () => false);
    const coordinator = createAsyncIntegrityCoordinatorV1({ store, signer: signing, witness: witnessing });

    const result = await coordinator.execute(envelope, authorizationEvidence);

    expect(result.outcome).toBe('UNKNOWN');
    expect(current()?.state).toBe('PREPARED');
    expect(signing.authorize).not.toHaveBeenCalled();
  });

  it('re-authenticates a persisted signer proof before any witness recovery request', async () => {
    const { store, current } = makeStore('PENDING');
    const signing = signer(confirmedSigner);
    signing.verifyProof = vi.fn(async () => false);
    const witnessing = witness(confirmedWitness);
    const coordinator = createAsyncIntegrityCoordinatorV1({ store, signer: signing, witness: witnessing });

    const result = await coordinator.recover();

    expect(result?.outcome).toBe('UNKNOWN');
    expect(current()?.state).toBe('PENDING');
    expect(witnessing.getTransition).not.toHaveBeenCalled();
    expect(witnessing.commit).not.toHaveBeenCalled();
  });

  it('fails closed when the witness cannot authenticate an ABSENT recovery lookup', async () => {
    const { store, current } = makeStore('PENDING');
    const signing = signer(confirmedSigner);
    const witnessing = witness(confirmedWitness);
    witnessing.verifyTransitionLookup = vi.fn(async () => false);
    const coordinator = createAsyncIntegrityCoordinatorV1({ store, signer: signing, witness: witnessing });

    const result = await coordinator.recover();

    expect(result?.outcome).toBe('UNKNOWN');
    expect(current()?.state).toBe('PENDING');
    expect(witnessing.commit).not.toHaveBeenCalled();
  });

  it('fails closed when a confirmed witness receipt fails cryptographic authentication', async () => {
    const { store, current } = makeStore();
    const signing = signer(confirmedSigner);
    const witnessing = witness(confirmedWitness);
    witnessing.verifyReceipt = vi.fn(async () => false);
    const coordinator = createAsyncIntegrityCoordinatorV1({ store, signer: signing, witness: witnessing });

    const result = await coordinator.execute(envelope, authorizationEvidence);

    expect(result.outcome).toBe('UNKNOWN');
    expect(current()?.state).toBe('PENDING');
    expect(store.promotePendingTransition).not.toHaveBeenCalled();
  });

  it('keeps PREPARED on signer timeout and never calls the witness', async () => {
    const { store, current } = makeStore();
    const signing = signer(unknown());
    const witnessing = witness(confirmedWitness);
    const coordinator = createAsyncIntegrityCoordinatorV1({ store, signer: signing, witness: witnessing });

    const result = await coordinator.execute(envelope, authorizationEvidence);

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

    const result = await coordinator.execute(envelope, authorizationEvidence);

    expect(result.outcome).toBe('UNAVAILABLE');
    expect(current()?.state).toBe('PREPARED');
    expect(store.recordDefinitiveRejection).not.toHaveBeenCalled();
  });

  it('retains PENDING on ambiguous witness timeout and retries the same proof without re-signing', async () => {
    const { store, current } = makeStore();
    const signing = signer(confirmedSigner);
    const witnessing = witness(unknown());
    const coordinator = createAsyncIntegrityCoordinatorV1({ store, signer: signing, witness: witnessing });

    const result = await coordinator.execute(envelope, authorizationEvidence);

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

    const result = await coordinator.execute(envelope, authorizationEvidence);

    expect(result.outcome).toBe('UNAVAILABLE');
    expect(current()?.state).toBe('PENDING');
    expect(store.recordDefinitiveRejection).not.toHaveBeenCalled();
  });

  it('does not persist a signer rejection that fails cryptographic authentication', async () => {
    const { store, current } = makeStore();
    const rejected: IntegrityAuthorityResultV1<SignerProofV1> = {
      outcome: 'REJECTED',
      rejection: signerRejection,
    };
    const signing = signer(rejected);
    signing.verifyRejection = vi.fn(async () => false);
    const witnessing = witness(confirmedWitness);
    const coordinator = createAsyncIntegrityCoordinatorV1({ store, signer: signing, witness: witnessing });

    const result = await coordinator.execute(envelope, authorizationEvidence);

    expect(result.outcome).toBe('UNKNOWN');
    expect(current()?.state).toBe('PREPARED');
    expect(store.recordDefinitiveRejection).not.toHaveBeenCalled();
  });

  it('does not persist a witness rejection that fails cryptographic authentication', async () => {
    const { store, current } = makeStore();
    const rejected: IntegrityAuthorityResultV1<WitnessReceiptV1> = {
      outcome: 'REJECTED',
      rejection: witnessRejection,
    };
    const witnessing = witness(rejected);
    witnessing.verifyRejection = vi.fn(async () => false);
    const coordinator = createAsyncIntegrityCoordinatorV1({
      store,
      signer: signer(confirmedSigner),
      witness: witnessing,
    });

    const result = await coordinator.execute(envelope, authorizationEvidence);

    expect(result.outcome).toBe('UNKNOWN');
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

    const result = await coordinator.execute(envelope, authorizationEvidence);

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

    const result = await coordinator.execute(envelope, authorizationEvidence);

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
    expect(signing.authorize).toHaveBeenCalledWith(envelope, authorizationEvidence);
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


interface IntegrationStatement {
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): { changes: number };
}
interface IntegrationDatabase {
  exec(sql: string): void;
  prepare(sql: string): IntegrationStatement;
  close(): void;
}
const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as new (path: string) => IntegrationDatabase;

function openBoundStore(path: string) {
  const db = new Database(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS dedup_scope (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
      org_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      bound_at INTEGER NOT NULL
    );
  `);
  const binding = db.prepare('SELECT singleton FROM dedup_scope WHERE singleton = 1').get();
  if (!binding) {
    db.prepare('INSERT INTO dedup_scope(singleton, org_id, project_id, bound_at) VALUES(1, ?, ?, ?)').run(
      tenant.orgId, tenant.projectId, Date.now()
    );
  }
  return { db, store: createSqliteIntegrityLocalStoreV1(db, tenant, envelope.previous) };
}

function proofForRealStore(value: IntegrityTransitionEnvelopeV1): SignerProofV1 {
  return {
    protocol: 'master-brain-integrity-v1',
    transitionId: value.transitionId,
    envelopeDigest: integrityPayloadDigestV1(value),
    payloadDigest: value.payloadDigest,
    signerKeyId: 'integration-test-signer',
    algorithm: 'Ed25519',
    signature: 'test-only-signature',
    issuedAt: '2026-12-31T00:00:00.000Z',
  };
}

function receiptForRealStore(value: IntegrityTransitionEnvelopeV1): WitnessReceiptV1 {
  return {
    protocol: 'master-brain-integrity-v1',
    tenant: value.tenant,
    transitionId: value.transitionId,
    envelopeDigest: integrityPayloadDigestV1(value),
    payloadDigest: value.payloadDigest,
    previous: value.previous,
    next: value.next,
    outcome: 'COMMITTED',
    witnessId: 'integration-test-witness',
    committedAt: '2026-12-31T00:00:01.000Z',
    authentication: 'test-only-authentication',
  };
}

describe('AsyncIntegrityCoordinatorV1 with real SQLite persistence', () => {
  it('recovers a PENDING witness timeout after closing and reopening the SQLite database', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-coordinator-recovery-'));
    const path = join(dir, 'integrity.sqlite');
    const intent = verifiedWitness({ ...envelope, transitionId: 'sqlite-recovery-pending-001' ;)
    let first: ReturnType<typeof openBoundStore> | null = null;
    let reopened: ReturnType<typeof openBoundStore> | null = null;

    try {
      first = openBoundStore(path);
      const signing: IntegritySignerV1 = verifiedSigner({
        authorize: vi.fn(async (value) => ({
          outcome: 'CONFIRMED' as const,
          value: proofForRealStore(value),
        })),
      ;)
      const witnessing: IntegrityWitnessV1 = verifiedWitness({
        readCheckpoint: vi.fn(async () => ({ outcome: 'CONFIRMED' as const, value: envelope.previous })),
        getTransition: vi.fn(async () => ({ outcome: 'CONFIRMED' as const, value: { state: 'ABSENT' as const } })),
        commit: vi.fn(async () => unknown('simulated lost witness response')),
      ;)
      const firstCoordinator = createAsyncIntegrityCoordinatorV1({
        store: first.store,
        signer: signing,
        witness: witnessing,
      });

      const interrupted = await firstCoordinator.execute(intent, authorizationEvidence);
      expect(interrupted.outcome).toBe('UNKNOWN');
      expect(first.store.readPendingTransition()?.state).toBe('PENDING');
      expect(first.store.readCommittedSnapshot().checkpoint).toEqual(intent.previous);
      first.store.close();
      first.db.close();
      first = null;

      reopened = openBoundStore(path);
      const recoveredWitness: IntegrityWitnessV1 = verifiedWitness({
        readCheckpoint: vi.fn(async () => ({ outcome: 'CONFIRMED' as const, value: envelope.previous })),
        getTransition: vi.fn(async () => ({ outcome: 'CONFIRMED' as const, value: { state: 'ABSENT' as const } })),
        commit: vi.fn(async (value, persistedProof) => {
          expect(persistedProof).toEqual(proofForRealStore(value));
          return {
            outcome: 'CONFIRMED' as const,
            value: receiptForRealStore(value),
          };
        }),
      ;)
      const recoveredSigner: IntegritySignerV1 = verifiedSigner({
        authorize: vi.fn(async () => confirmedSigner),
      ;)
      const recoveryCoordinator = createAsyncIntegrityCoordinatorV1({
        store: reopened.store,
        signer: recoveredSigner,
        witness: recoveredWitness,
      });

      const recovered = await recoveryCoordinator.recover();
      expect(recovered?.outcome).toBe('COMMITTED');
      expect(recoveredSigner.authorize).not.toHaveBeenCalled();
      expect(recoveredWitness.commit).toHaveBeenCalledOnce();
      expect(recoveredWitness.commit.mock.calls[0]?.[0]).toEqual(intent);
      expect(recoveredWitness.commit.mock.calls[0]?.[1]).toEqual(proofForRealStore(intent));
      expect(reopened.store.readCommittedSnapshot().checkpoint).toEqual(intent.next);
      expect(reopened.store.readPendingTransition()).toBeNull();
    } finally {
      if (first) {
        first.store.close();
        first.db.close();
      }
      if (reopened) {
        reopened.store.close();
        reopened.db.close();
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recovers PREPARED after a signer timeout across a real SQLite reopen', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-coordinator-prepared-'));
    const path = join(dir, 'integrity.sqlite');
    const intent = verifiedWitness({ ...envelope, transitionId: 'sqlite-recovery-prepared-001' ;)
    let first: ReturnType<typeof openBoundStore> | null = null;
    let reopened: ReturnType<typeof openBoundStore> | null = null;

    try {
      first = openBoundStore(path);
      const firstCoordinator = createAsyncIntegrityCoordinatorV1({
        store: first.store,
        signer: signer(unknown('simulated signer timeout')),
        witness: witness(confirmedWitness),
      });
      const interrupted = await firstCoordinator.execute(intent, authorizationEvidence);
      expect(interrupted.outcome).toBe('UNKNOWN');
      expect(first.store.readUnresolvedTransition()?.state).toBe('PREPARED');
      first.store.close();
      first.db.close();
      first = null;

      reopened = openBoundStore(path);
      const recoveredSigner: IntegritySignerV1 = verifiedSigner({
        authorize: vi.fn(async (value) => ({
          outcome: 'CONFIRMED' as const,
          value: proofForRealStore(value),
        })),
      ;)
      const recoveredWitness: IntegrityWitnessV1 = verifiedWitness({
        readCheckpoint: vi.fn(async () => ({ outcome: 'CONFIRMED' as const, value: envelope.previous })),
        getTransition: vi.fn(async () => ({ outcome: 'CONFIRMED' as const, value: { state: 'ABSENT' as const } })),
        commit: vi.fn(async (value) => ({
          outcome: 'CONFIRMED' as const,
          value: receiptForRealStore(value),
        })),
      ;)
      const recoveryCoordinator = createAsyncIntegrityCoordinatorV1({
        store: reopened.store,
        signer: recoveredSigner,
        witness: recoveredWitness,
      });

      const recovered = await recoveryCoordinator.recover();
      expect(recovered?.outcome).toBe('COMMITTED');
      expect(recoveredSigner.authorize).toHaveBeenCalledWith(intent, authorizationEvidence);
      expect(recoveredWitness.commit).toHaveBeenCalledWith(intent, proofForRealStore(intent));
      expect(reopened.store.readCommittedSnapshot().checkpoint).toEqual(intent.next);
    } finally {
      if (first) {
        first.store.close();
        first.db.close();
      }
      if (reopened) {
        reopened.store.close();
        reopened.db.close();
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe('AsyncIntegrityCoordinatorV1 local promotion crash recovery', () => {
  it('recovers after witness confirmation and atomic SQLite promotion rollback', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-coordinator-promotion-'));
    const path = join(dir, 'integrity.sqlite');
    const intent = verifiedWitness({ ...envelope, transitionId: 'sqlite-recovery-local-promotion-001' ;)
    let first: ReturnType<typeof openBoundStore> | null = null;
    let reopened: ReturnType<typeof openBoundStore> | null = null;

    try {
      first = openBoundStore(path);
      first.db.exec(`
        CREATE TRIGGER reject_coordinator_event BEFORE INSERT ON integrity_local_events
        BEGIN SELECT RAISE(ABORT, 'injected local event failure'); END;
      `);
      const signing: IntegritySignerV1 = verifiedSigner({
        authorize: vi.fn(async (value) => ({
          outcome: 'CONFIRMED' as const,
          value: proofForRealStore(value),
        })),
      ;)
      const witnessing: IntegrityWitnessV1 = verifiedWitness({
        readCheckpoint: vi.fn(async () => ({ outcome: 'CONFIRMED' as const, value: envelope.previous })),
        getTransition: vi.fn(async () => ({ outcome: 'CONFIRMED' as const, value: { state: 'ABSENT' as const } })),
        commit: vi.fn(async (value) => ({
          outcome: 'CONFIRMED' as const,
          value: receiptForRealStore(value),
        })),
      ;)
      const coordinator = createAsyncIntegrityCoordinatorV1({
        store: first.store,
        signer: signing,
        witness: witnessing,
      });

      const ambiguous = await coordinator.execute(intent, authorizationEvidence);
      expect(ambiguous.outcome).toBe('LOCAL_PROMOTION_UNKNOWN');
      expect(first.store.readPendingTransition()?.state).toBe('PENDING');
      expect(first.store.readCommittedSnapshot().checkpoint).toEqual(intent.previous);
      expect(first.db.prepare('SELECT transition_id FROM integrity_local_events').get()).toBeUndefined();
      first.store.close();
      first.db.close();
      first = null;

      reopened = openBoundStore(path);
      reopened.db.exec('DROP TRIGGER reject_coordinator_event');
      const recoveryWitness: IntegrityWitnessV1 = verifiedWitness({
        readCheckpoint: vi.fn(async () => ({ outcome: 'CONFIRMED' as const, value: envelope.previous })),
        getTransition: vi.fn(async () => ({ outcome: 'CONFIRMED' as const, value: { state: 'ABSENT' as const } })),
        commit: vi.fn(async (value, persistedProof) => {
          expect(persistedProof).toEqual(proofForRealStore(value));
          return {
            outcome: 'CONFIRMED' as const,
            value: receiptForRealStore(value),
          };
        }),
      ;)
      const recoveryCoordinator = createAsyncIntegrityCoordinatorV1({
        store: reopened.store,
        signer: signer(unknown('signer must not be called during PENDING recovery')),
        witness: recoveryWitness,
      });

      const recovered = await recoveryCoordinator.recover();
      expect(recovered?.outcome).toBe('COMMITTED');
      expect(recoveryWitness.commit).toHaveBeenCalledOnce();
      expect(reopened.store.readCommittedSnapshot().checkpoint).toEqual(intent.next);
      expect(reopened.store.readPendingTransition()).toBeNull();
    } finally {
      if (first) {
        first.store.close();
        first.db.close();
      }
      if (reopened) {
        reopened.store.close();
        reopened.db.close();
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe('AsyncIntegrityCoordinatorV1 confirmed response binding', () => {
  it('keeps PREPARED and does not contact witness when a confirmed signer proof is bound to another envelope', async () => {
    const { store, current } = makeStore();
    const malformed: IntegrityAuthorityResultV1<SignerProofV1> = {
      outcome: 'CONFIRMED',
      value: { ...proof, envelopeDigest: 'd'.repeat(64) },
    };
    const witnessing = witness(confirmedWitness);
    const coordinator = createAsyncIntegrityCoordinatorV1({
      store,
      signer: signer(malformed),
      witness: witnessing,
    });

    const result = await coordinator.execute(envelope, authorizationEvidence);

    expect(result).toMatchObject({ outcome: 'UNKNOWN', phase: 'SIGNER' });
    expect(current()?.state).toBe('PREPARED');
    expect(store.stageAuthorizedTransition).not.toHaveBeenCalled();
    expect(witnessing.commit).not.toHaveBeenCalled();
  });

  it('keeps PENDING and does not promote when a confirmed witness receipt has a mismatched checkpoint', async () => {
    const { store, current } = makeStore();
    const malformed: IntegrityAuthorityResultV1<WitnessReceiptV1> = {
      outcome: 'CONFIRMED',
      value: { ...receipt, next: { sequence: 2, digest: 'unexpected' } },
    };
    const coordinator = createAsyncIntegrityCoordinatorV1({
      store,
      signer: signer(confirmedSigner),
      witness: witness(malformed),
    });

    const result = await coordinator.execute(envelope, authorizationEvidence);

    expect(result).toMatchObject({ outcome: 'UNKNOWN', phase: 'WITNESS' });
    expect(current()?.state).toBe('PENDING');
    expect(store.promotePendingTransition).not.toHaveBeenCalled();
  });
});


describe('AsyncIntegrityCoordinatorV1 independent coordinator concurrency', () => {
  it('serializes duplicate same-envelope work across two SQLite connections and preserves one committed event', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-coordinator-multi-instance-'));
    const path = join(dir, 'integrity.sqlite');
    const intent = verifiedWitness({ ...envelope, transitionId: 'sqlite-multi-instance-same-id-001' ;)
    let first: ReturnType<typeof openBoundStore> | null = null;
    let second: ReturnType<typeof openBoundStore> | null = null;

    try {
      first = openBoundStore(path);
      second = openBoundStore(path);

      let signerCalls = 0;
      let releaseSigner!: () => void;
      const signerGate = new Promise<void>((resolve) => { releaseSigner = resolve; });
      const sharedSigner: IntegritySignerV1 = verifiedSigner({
        authorize: vi.fn(async (value) => {
          signerCalls += 1;
          if (signerCalls === 2) releaseSigner();
          await signerGate;
          return { outcome: 'CONFIRMED' as const, value: proofForRealStore(value) };
        }),
      ;)
      const sharedWitness: IntegrityWitnessV1 = verifiedWitness({
        readCheckpoint: vi.fn(async () => ({ outcome: 'CONFIRMED' as const, value: envelope.previous })),
        getTransition: vi.fn(async () => ({ outcome: 'CONFIRMED' as const, value: { state: 'ABSENT' as const } })),
        commit: vi.fn(async (value) => ({
          outcome: 'CONFIRMED' as const,
          value: receiptForRealStore(value),
        })),
      ;)
      const firstCoordinator = createAsyncIntegrityCoordinatorV1({
        store: first.store,
        signer: sharedSigner,
        witness: sharedWitness,
      });
      const secondCoordinator = createAsyncIntegrityCoordinatorV1({
        store: second.store,
        signer: sharedSigner,
        witness: sharedWitness,
      });

      const results = await Promise.all([
        firstCoordinator.execute(intent, authorizationEvidence),
        secondCoordinator.execute(intent, authorizationEvidence),
      ]);

      expect(results.map((result) => result.outcome)).toEqual(['COMMITTED', 'COMMITTED']);
      expect(sharedSigner.authorize).toHaveBeenCalledTimes(2);
      expect(sharedWitness.commit).toHaveBeenCalledTimes(2);
      expect(first.store.readCommittedSnapshot().checkpoint).toEqual(intent.next);
      expect(second.store.readCommittedSnapshot().checkpoint).toEqual(intent.next);
      expect(first.db.prepare(
        'SELECT COUNT(*) AS count FROM integrity_local_events WHERE transition_id = ?'
      ).get(intent.transitionId)).toEqual({ count: 1 });
      expect(first.store.readPendingTransition()).toBeNull();
    } finally {
      if (first) {
        first.store.close();
        first.db.close();
      }
      if (second) {
        second.store.close();
        second.db.close();
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe('AsyncIntegrityCoordinatorV1 competing transition admission', () => {
  it('fails closed when independent coordinators attempt different transitions from the same tenant checkpoint', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-coordinator-competing-'));
    const path = join(dir, 'integrity.sqlite');
    const firstIntent = verifiedWitness({ ...envelope, transitionId: 'sqlite-competing-transition-001' ;)
    const secondIntent = verifiedWitness({ ...envelope, transitionId: 'sqlite-competing-transition-002' ;)
    let first: ReturnType<typeof openBoundStore> | null = null;
    let second: ReturnType<typeof openBoundStore> | null = null;

    try {
      first = openBoundStore(path);
      second = openBoundStore(path);
      const sharedSigner: IntegritySignerV1 = verifiedSigner({
        authorize: vi.fn(async (value) => ({
          outcome: 'CONFIRMED' as const,
          value: proofForRealStore(value),
        })),
      ;)
      const sharedWitness: IntegrityWitnessV1 = verifiedWitness({
        readCheckpoint: vi.fn(async () => ({ outcome: 'CONFIRMED' as const, value: envelope.previous })),
        getTransition: vi.fn(async () => ({ outcome: 'CONFIRMED' as const, value: { state: 'ABSENT' as const } })),
        commit: vi.fn(async () => ({
          outcome: 'UNKNOWN' as const,
          reason: 'witness response is ambiguous',
        })),
      ;)
      const firstCoordinator = createAsyncIntegrityCoordinatorV1({
        store: first.store,
        signer: sharedSigner,
        witness: sharedWitness,
      });
      const secondCoordinator = createAsyncIntegrityCoordinatorV1({
        store: second.store,
        signer: sharedSigner,
        witness: sharedWitness,
      });

      const firstResult = await firstCoordinator.execute(firstIntent, authorizationEvidence);
      expect(firstResult).toMatchObject({
        outcome: 'UNKNOWN',
        phase: 'WITNESS',
        transitionId: firstIntent.transitionId,
      });
      await expect(secondCoordinator.execute(secondIntent, authorizationEvidence)).rejects.toThrow(
        'unresolved transition already exists for tenant checkpoint'
      );

      expect(sharedSigner.authorize).toHaveBeenCalledTimes(1);
      expect(sharedWitness.commit).toHaveBeenCalledTimes(1);
      expect(first.store.readPendingTransition()?.envelope.transitionId).toBe(firstIntent.transitionId);
      expect(second.store.readUnresolvedTransition()?.envelope.transitionId).toBe(firstIntent.transitionId);
      expect(first.db.prepare(
        "SELECT COUNT(*) AS count FROM integrity_local_transitions WHERE state IN ('PREPARED', 'PENDING')"
      ).get()).toEqual({ count: 1 });
      expect(first.store.readCommittedSnapshot().checkpoint).toEqual(firstIntent.previous);
    } finally {
      if (first) {
        first.store.close();
        first.db.close();
      }
      if (second) {
        second.store.close();
        second.db.close();
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe('AsyncIntegrityCoordinatorV1 cross-connection identity collision', () => {
  it('rejects same transition ID with a different canonical envelope before any authority call', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-coordinator-identity-collision-'));
    const path = join(dir, 'integrity.sqlite');
    const transitionId = 'sqlite-cross-connection-id-collision-001';
    const originalIntent = verifiedWitness({ ...envelope, transitionId ;)
    const conflictingIntent = verifiedWitness({
      ...originalIntent,
      transitionType: 'CLAIM_RELEASED' as const,
      next: { sequence: 1, digest: 'conflicting-next-digest' },
      payloadDigest: 'c'.repeat(64),
    ;)
    let first: ReturnType<typeof openBoundStore> | null = null;
    let second: ReturnType<typeof openBoundStore> | null = null;

    try {
      first = openBoundStore(path);
      second = openBoundStore(path);
      const firstSigner: IntegritySignerV1 = verifiedSigner({
        authorize: vi.fn(async () => unknown('simulated signer timeout')),
      ;)
      const firstWitness = witness(confirmedWitness);
      const firstCoordinator = createAsyncIntegrityCoordinatorV1({
        store: first.store,
        signer: firstSigner,
        witness: firstWitness,
      });
      const initial = await firstCoordinator.execute(originalIntent, authorizationEvidence);
      expect(initial).toMatchObject({
        outcome: 'UNKNOWN',
        phase: 'SIGNER',
        transitionId,
      });
      expect(first.store.readUnresolvedTransition()?.envelope).toEqual(originalIntent);

      const conflictingSigner: IntegritySignerV1 = verifiedSigner({
        authorize: vi.fn(async (value) => ({
          outcome: 'CONFIRMED' as const,
          value: proofForRealStore(value),
        })),
      ;)
      const conflictingWitness = verifiedWitness({
        readCheckpoint: vi.fn(async () => ({ outcome: 'CONFIRMED' as const, value: envelope.previous })),
        getTransition: vi.fn(async () => ({ outcome: 'CONFIRMED' as const, value: { state: 'ABSENT' as const } })),
        commit: vi.fn(async (value: IntegrityTransitionEnvelopeV1) => ({
          outcome: 'CONFIRMED' as const,
          value: receiptForRealStore(value),
        })),
      ;)
      const secondCoordinator = createAsyncIntegrityCoordinatorV1({
        store: second.store,
        signer: conflictingSigner,
        witness: conflictingWitness,
      });

      await expect(secondCoordinator.execute(conflictingIntent, authorizationEvidence)).rejects.toThrow(
        'transition ID reused with a different canonical envelope'
      );
      expect(conflictingSigner.authorize).not.toHaveBeenCalled();
      expect(conflictingWitness.commit).not.toHaveBeenCalled();
      expect(second.store.readUnresolvedTransition()?.envelope).toEqual(originalIntent);
      expect(first.store.readCommittedSnapshot().checkpoint).toEqual(originalIntent.previous);
    } finally {
      if (first) {
        first.store.close();
        first.db.close();
      }
      if (second) {
        second.store.close();
        second.db.close();
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe('AsyncIntegrityCoordinatorV1 unavailable dispatch disposition', () => {
  it('maps signer unavailability after possible dispatch to UNKNOWN and preserves PREPARED', async () => {
    const { store, current } = makeStore();
    const ambiguousUnavailable = verifiedWitness({
      outcome: 'UNAVAILABLE',
      reason: 'response lost after possible dispatch',
      requestDisposition: 'MAY_HAVE_BEEN_DISPATCHED',
     )as unknown as IntegrityAuthorityResultV1<SignerProofV1>;
    const witnessing = witness(confirmedWitness);
    const coordinator = createAsyncIntegrityCoordinatorV1({
      store,
      signer: { authorize: vi.fn(async () => ambiguousUnavailable) },
      witness: witnessing,
    });

    const result = await coordinator.execute(envelope, authorizationEvidence);

    expect(result).toMatchObject({ outcome: 'UNKNOWN', phase: 'SIGNER' });
    expect(current()?.state).toBe('PREPARED');
    expect(witnessing.commit).not.toHaveBeenCalled();
  });

  it('maps witness unavailability after possible dispatch to UNKNOWN and preserves PENDING', async () => {
    const { store, current } = makeStore();
    const ambiguousUnavailable = verifiedWitness({
      outcome: 'UNAVAILABLE',
      reason: 'response lost after possible dispatch',
      requestDisposition: 'MAY_HAVE_BEEN_DISPATCHED',
     )as unknown as IntegrityAuthorityResultV1<WitnessReceiptV1>;
    const coordinator = createAsyncIntegrityCoordinatorV1({
      store,
      signer: signer(confirmedSigner),
      witness: { readCheckpoint: vi.fn(async () => ({ outcome: 'CONFIRMED' as const, value: envelope.previous })), getTransition: vi.fn(async () => ({ outcome: 'CONFIRMED' as const, value: { state: 'ABSENT' as const } })), commit: vi.fn(async () => ambiguousUnavailable) },
    });

    const result = await coordinator.execute(envelope, authorizationEvidence);

    expect(result).toMatchObject({ outcome: 'UNKNOWN', phase: 'WITNESS' });
    expect(current()?.state).toBe('PENDING');
    expect(store.recordDefinitiveRejection).not.toHaveBeenCalled();
    expect(store.promotePendingTransition).not.toHaveBeenCalled();
  });
});


describe('AsyncIntegrityCoordinatorV1 witness transition lookup', () => {
  it('promotes the exact receipt returned by read-only lookup without issuing another witness commit', async () => {
    const { store } = makeStore('PENDING');
    const commit = vi.fn(async () => unknown('commit must not be called after a confirmed lookup'));
    const witnessing: IntegrityWitnessV1 = verifiedWitness({
      readCheckpoint: vi.fn(async () => ({ outcome: 'CONFIRMED' as const, value: envelope.previous })),
      getTransition: vi.fn(async () => ({
        outcome: 'CONFIRMED' as const,
        value: { state: 'COMMITTED' as const, receipt },
      })),
      commit,
    ;)
    const coordinator = createAsyncIntegrityCoordinatorV1({
      store,
      signer: signer(confirmedSigner),
      witness: witnessing,
    });

    const result = await coordinator.recover();

    expect(result?.outcome).toBe('COMMITTED');
    expect(witnessing.getTransition).toHaveBeenCalledWith(tenant, envelope.transitionId);
    expect(commit).not.toHaveBeenCalled();
    expect(store.promotePendingTransition).toHaveBeenCalledWith(envelope.transitionId, receipt);
  });

  it('keeps PENDING unresolved when the read-only witness lookup is unavailable', async () => {
    const { store, current } = makeStore('PENDING');
    const witnessing: IntegrityWitnessV1 = verifiedWitness({
      readCheckpoint: vi.fn(async () => ({ outcome: 'CONFIRMED' as const, value: envelope.previous })),
      getTransition: vi.fn(async () => unavailable('lookup unavailable')),
      commit: vi.fn(async () => confirmedWitness),
    ;)
    const coordinator = createAsyncIntegrityCoordinatorV1({
      store,
      signer: signer(confirmedSigner),
      witness: witnessing,
    });

    const result = await coordinator.recover();

    expect(result).toMatchObject({ outcome: 'UNKNOWN', phase: 'WITNESS' });
    expect(current()?.state).toBe('PENDING');
    expect(witnessing.commit).not.toHaveBeenCalled();
    expect(store.promotePendingTransition).not.toHaveBeenCalled();
  });

  it('fails closed when lookup returns a receipt for another transition', async () => {
    const { store, current } = makeStore('PENDING');
    const wrongReceipt = verifiedWitness({ ...receipt, transitionId: 'different-transition' ;)
    const witnessing: IntegrityWitnessV1 = verifiedWitness({
      readCheckpoint: vi.fn(async () => ({ outcome: 'CONFIRMED' as const, value: envelope.previous })),
      getTransition: vi.fn(async () => ({
        outcome: 'CONFIRMED' as const,
        value: { state: 'COMMITTED' as const, receipt: wrongReceipt },
      })),
      commit: vi.fn(async () => confirmedWitness),
    ;)
    const coordinator = createAsyncIntegrityCoordinatorV1({
      store,
      signer: signer(confirmedSigner),
      witness: witnessing,
    });

    const result = await coordinator.recover();

    expect(result).toMatchObject({ outcome: 'UNKNOWN', phase: 'WITNESS' });
    expect(current()?.state).toBe('PENDING');
    expect(witnessing.commit).not.toHaveBeenCalled();
    expect(store.promotePendingTransition).not.toHaveBeenCalled();
  });
});


describe('AsyncIntegrityCoordinatorV1 authenticated checkpoint preflight', () => {
  it('does not call the signer when the authenticated witness checkpoint differs from local state', async () => {
    const { store, current } = makeStore();
    const signing = signer(confirmedSigner);
    const witnessing: IntegrityWitnessV1 = verifiedWitness({
      readCheckpoint: vi.fn(async () => ({
        outcome: 'CONFIRMED' as const,
        value: { sequence: envelope.previous.sequence + 4, digest: 'f'.repeat(64) },
      })),
      getTransition: vi.fn(async () => ({
        outcome: 'CONFIRMED' as const,
        value: { state: 'ABSENT' as const },
      })),
      commit: vi.fn(async () => confirmedWitness),
    ;)
    const coordinator = createAsyncIntegrityCoordinatorV1({ store, signer: signing, witness: witnessing });

    const result = await coordinator.execute(envelope, authorizationEvidence);

    expect(result).toMatchObject({ outcome: 'UNKNOWN', phase: 'WITNESS' });
    expect(current()?.state).toBe('PREPARED');
    expect(signing.authorize).not.toHaveBeenCalled();
    expect(witnessing.commit).not.toHaveBeenCalled();
  });

  it('keeps PREPARED and does not dispatch signer authorization when checkpoint read is unavailable', async () => {
    const { store, current } = makeStore();
    const signing = signer(confirmedSigner);
    const witnessing: IntegrityWitnessV1 = verifiedWitness({
      readCheckpoint: vi.fn(async () => unavailable('checkpoint read unavailable')),
      getTransition: vi.fn(async () => ({
        outcome: 'CONFIRMED' as const,
        value: { state: 'ABSENT' as const },
      })),
      commit: vi.fn(async () => confirmedWitness),
    ;)
    const coordinator = createAsyncIntegrityCoordinatorV1({ store, signer: signing, witness: witnessing });

    const result = await coordinator.execute(envelope, authorizationEvidence);

    expect(result).toMatchObject({ outcome: 'UNAVAILABLE', phase: 'WITNESS' });
    expect(current()?.state).toBe('PREPARED');
    expect(signing.authorize).not.toHaveBeenCalled();
  });
});
