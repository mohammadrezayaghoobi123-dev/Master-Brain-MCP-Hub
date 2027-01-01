import { generateKeyPairSync, sign as signMessage, type KeyObject } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { integrityPayloadDigestV1 } from '../src/lib/integrity-canonical-v1.js';
import {
  createIntegrityEd25519WitnessResponseVerifierV1,
  integrityWitnessSigningPayloadV1,
  type IntegrityWitnessSignedResponseV1,
  type IntegrityEd25519WitnessTrustedKeyV1,
} from '../src/lib/integrity-ed25519-witness-verifier-v1.js';
import type {
  CheckpointV1,
  DefinitiveRejectionV1,
  IntegrityTransitionEnvelopeV1,
  IntegrityTransitionLookupV1,
  WitnessReceiptV1,
} from '../src/lib/integrity-local-store-v1.js';

const tenant = { orgId: 'org-witness-test', projectId: 'project-witness-test' };
const witnessId = 'witness-primary';
const envelope: IntegrityTransitionEnvelopeV1 = {
  protocol: 'master-brain-integrity-v1',
  tenant,
  transitionId: 'witness-transition-001',
  transitionType: 'CLAIM_RESERVED',
  previous: { sequence: 8, digest: 'prior-checkpoint' },
  next: { sequence: 9, digest: 'next-checkpoint' },
  payloadDigest: 'a'.repeat(64),
  evidenceDigest: 'b'.repeat(64),
};
const checkpoint: CheckpointV1 = envelope.previous;
const receipt: WitnessReceiptV1 = {
  protocol: 'master-brain-integrity-v1',
  tenant,
  transitionId: envelope.transitionId,
  envelopeDigest: integrityPayloadDigestV1(envelope),
  payloadDigest: envelope.payloadDigest,
  previous: envelope.previous,
  next: envelope.next,
  outcome: 'COMMITTED',
  witnessId,
  committedAt: '2027-01-02T00:00:01.000Z',
  authentication: 'legacy-authentication-field',
};
const rejection: DefinitiveRejectionV1 = {
  authority: 'WITNESS',
  transitionId: envelope.transitionId,
  envelopeDigest: integrityPayloadDigestV1(envelope),
  payloadDigest: envelope.payloadDigest,
  code: 'WITNESS_NO_ADVANCE',
  definitive: true,
};
const issuedAt = '2027-01-02T00:00:00.000Z';
type Ed25519KeyPair = { publicKey: KeyObject; privateKey: KeyObject };

function setup() {
  const pair = generateKeyPairSync('ed25519');
  const publicKeyPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const trustedKey: IntegrityEd25519WitnessTrustedKeyV1 = {
    keyId: 'witness-key-01',
    witnessId,
    tenant,
    publicKeyPem,
    validFrom: '2027-01-01T00:00:00.000Z',
    validUntil: '2028-01-01T00:00:00.000Z',
  };
  const verifier = createIntegrityEd25519WitnessResponseVerifierV1({ trustedKeys: [trustedKey] });
  return { pair, trustedKey, verifier };
}

function signed<T>(
  pair: Ed25519KeyPair,
  responseType: IntegrityWitnessSignedResponseV1<T>['responseType'],
  payload: T,
  overrides: Partial<IntegrityWitnessSignedResponseV1<T>> = {}
): IntegrityWitnessSignedResponseV1<T> {
  const unsigned = {
    protocol: 'master-brain-integrity-v1' as const,
    responseType,
    tenant,
    witnessId,
    keyId: 'witness-key-01',
    algorithm: 'Ed25519' as const,
    issuedAt,
    payloadDigest: integrityPayloadDigestV1(payload),
    ...(responseType === 'TRANSITION_LOOKUP' ? { transitionId: envelope.transitionId } : {}),
    payload,
    ...overrides,
  };
  return {
    ...unsigned,
    signature: signMessage(
      null,
      Buffer.from(integrityWitnessSigningPayloadV1(unsigned), 'utf8'),
      pair.privateKey
    ).toString('base64url'),
  };
}

describe('IntegrityEd25519WitnessVerifierV1', () => {
  it('authenticates a tenant-scoped checkpoint response', () => {
    const { pair, verifier } = setup();
    expect(verifier.verifyCheckpoint(tenant, signed(pair, 'CHECKPOINT', checkpoint))).toBe(true);
  });

  it('authenticates an exact committed receipt and rejects a receipt for another envelope', () => {
    const { pair, verifier } = setup();
    const response = signed(pair, 'RECEIPT', receipt);
    expect(verifier.verifyReceipt(envelope, response)).toBe(true);
    expect(verifier.verifyReceipt({ ...envelope, transitionId: 'other-transition' }, response)).toBe(false);
  });

  it('authenticates signed ABSENT lookup evidence and binds the requested transition', () => {
    const { pair, verifier } = setup();
    const response = signed(pair, 'TRANSITION_LOOKUP', { state: 'ABSENT' } satisfies IntegrityTransitionLookupV1);
    expect(verifier.verifyTransitionLookup(tenant, envelope.transitionId, response)).toBe(true);
    expect(verifier.verifyTransitionLookup(tenant, 'other-transition', response)).toBe(false);
  });

  it('authenticates committed and rejected lookup payloads only when their evidence is transition-bound', () => {
    const { pair, verifier } = setup();
    const committed = signed(pair, 'TRANSITION_LOOKUP', { state: 'COMMITTED', receipt } satisfies IntegrityTransitionLookupV1);
    const rejected = signed(pair, 'TRANSITION_LOOKUP', { state: 'REJECTED', rejection } satisfies IntegrityTransitionLookupV1);
    expect(verifier.verifyTransitionLookup(tenant, envelope.transitionId, committed)).toBe(true);
    expect(verifier.verifyTransitionLookup(tenant, 'other-transition', committed)).toBe(false);
    expect(verifier.verifyTransitionLookup(tenant, envelope.transitionId, rejected)).toBe(true);
    expect(verifier.verifyTransitionLookup(tenant, 'other-transition', rejected)).toBe(false);
  });

  it('authenticates a definitive witness rejection bound to the exact envelope', () => {
    const { pair, verifier } = setup();
    expect(verifier.verifyRejection(envelope, signed(pair, 'REJECTION', rejection))).toBe(true);
    expect(verifier.verifyRejection({ ...envelope, payloadDigest: 'c'.repeat(64) }, signed(pair, 'REJECTION', rejection))).toBe(false);
  });

  it('rejects modified payloads, signatures, response types, and non-canonical signatures', () => {
    const { pair, verifier } = setup();
    const response = signed(pair, 'CHECKPOINT', checkpoint);
    expect(verifier.verifyCheckpoint(tenant, { ...response, payload: { ...checkpoint, sequence: 99 } })).toBe(false);
    expect(verifier.verifyCheckpoint(tenant, { ...response, signature: `A${response.signature.slice(1)}` })).toBe(false);
    expect(verifier.verifyCheckpoint(tenant, { ...response, responseType: 'RECEIPT' })).toBe(false);
    expect(verifier.verifyCheckpoint(tenant, { ...response, signature: 'not-a-signature' })).toBe(false);
  });

  it('rejects unknown keys, wrong tenants, wrong witnesses, and expired trust', () => {
    const { pair, trustedKey } = setup();
    const response = signed(pair, 'CHECKPOINT', checkpoint);
    const unknown = createIntegrityEd25519WitnessResponseVerifierV1({
      trustedKeys: [{ ...trustedKey, keyId: 'other-key' }],
    });
    const wrongTenant = createIntegrityEd25519WitnessResponseVerifierV1({
      trustedKeys: [{ ...trustedKey, tenant: { orgId: 'other-org', projectId: tenant.projectId } }],
    });
    const wrongWitness = createIntegrityEd25519WitnessResponseVerifierV1({
      trustedKeys: [{ ...trustedKey, witnessId: 'other-witness' }],
    });
    const expired = createIntegrityEd25519WitnessResponseVerifierV1({
      trustedKeys: [{ ...trustedKey, validUntil: '2027-01-01T12:00:00.000Z' }],
    });
    expect(unknown.verifyCheckpoint(tenant, response)).toBe(false);
    expect(wrongTenant.verifyCheckpoint(tenant, response)).toBe(false);
    expect(wrongWitness.verifyCheckpoint(tenant, response)).toBe(false);
    expect(expired.verifyCheckpoint(tenant, response)).toBe(false);
  });

  it('rejects malformed, empty, duplicate, and non-Ed25519 trust configurations', () => {
    const { trustedKey } = setup();
    expect(() => createIntegrityEd25519WitnessResponseVerifierV1({ trustedKeys: [] })).toThrow();
    expect(() => createIntegrityEd25519WitnessResponseVerifierV1({ trustedKeys: [trustedKey, trustedKey] })).toThrow();
    expect(() => createIntegrityEd25519WitnessResponseVerifierV1({
      trustedKeys: [{ ...trustedKey, publicKeyPem: 'invalid' }],
    })).toThrow();
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    expect(() => createIntegrityEd25519WitnessResponseVerifierV1({
      trustedKeys: [{ ...trustedKey, publicKeyPem: rsa.publicKey.export({ type: 'spki', format: 'pem' }).toString() }],
    })).toThrow();
  });
});
