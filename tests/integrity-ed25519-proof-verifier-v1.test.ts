import { generateKeyPairSync, sign as signMessage } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonicalizeIntegrityPayloadV1, integrityPayloadDigestV1 } from '../src/lib/integrity-canonical-v1.js';
import {
  createIntegrityEd25519ProofVerifierV1,
  type IntegrityEd25519TrustedKeyV1,
} from '../src/lib/integrity-ed25519-proof-verifier-v1.js';
import type { IntegrityTransitionEnvelopeV1, SignerProofV1 } from '../src/lib/integrity-local-store-v1.js';

const tenant = { orgId: 'org-ed25519-test', projectId: 'project-ed25519-test' };
const envelope: IntegrityTransitionEnvelopeV1 = {
  protocol: 'master-brain-integrity-v1',
  tenant,
  transitionId: 'ed25519-transition-001',
  transitionType: 'CLAIM_RESERVED',
  previous: { sequence: 4, digest: 'previous-checkpoint' },
  next: { sequence: 5, digest: 'next-checkpoint' },
  payloadDigest: 'a'.repeat(64),
  evidenceDigest: 'b'.repeat(64),
};
const issuedAt = '2027-01-02T00:00:00.000Z';

function makeKey() {
  return generateKeyPairSync('ed25519');
}

function trustedKey(
  keyId: string,
  publicKeyPem: string,
  scope = tenant
): IntegrityEd25519TrustedKeyV1 {
  return {
    keyId,
    tenant: scope,
    publicKeyPem,
    validFrom: '2027-01-01T00:00:00.000Z',
    validUntil: '2028-01-01T00:00:00.000Z',
  };
}

function signProof(
  privateKey: ReturnType<typeof makeKey>['privateKey'],
  overrides: Partial<SignerProofV1> = {}
): SignerProofV1 {
  const unsigned = {
    protocol: 'master-brain-integrity-v1' as const,
    transitionId: envelope.transitionId,
    envelopeDigest: integrityPayloadDigestV1(envelope),
    payloadDigest: envelope.payloadDigest,
    signerKeyId: 'signer-key-01',
    algorithm: 'Ed25519',
    issuedAt,
    ...overrides,
  };
  const message = canonicalizeIntegrityPayloadV1({
    domain: 'master-brain-integrity-signer-proof-v1',
    protocol: unsigned.protocol,
    tenant: envelope.tenant,
    transitionId: unsigned.transitionId,
    envelopeDigest: unsigned.envelopeDigest,
    payloadDigest: unsigned.payloadDigest,
    signerKeyId: unsigned.signerKeyId,
    algorithm: unsigned.algorithm,
    issuedAt: unsigned.issuedAt,
  });
  return {
    ...unsigned,
    signature: signMessage(null, Buffer.from(message, 'utf8'), privateKey).toString('base64url'),
  };
}

describe('IntegrityEd25519ProofVerifierV1', () => {
  it('accepts a valid proof signed by a tenant-scoped trusted Ed25519 key', () => {
    const pair = makeKey();
    const publicKeyPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const verifyProof = createIntegrityEd25519ProofVerifierV1({
      trustedKeys: [trustedKey('signer-key-01', publicKeyPem)],
    });

    expect(verifyProof(envelope, signProof(pair.privateKey))).toBe(true);
  });

  it('rejects a proof with a modified signature or signed field', () => {
    const pair = makeKey();
    const publicKeyPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const verifyProof = createIntegrityEd25519ProofVerifierV1({
      trustedKeys: [trustedKey('signer-key-01', publicKeyPem)],
    });
    const valid = signProof(pair.privateKey);

    expect(verifyProof(envelope, { ...valid, signature: `${valid.signature[0] === 'A' ? 'B' : 'A'}${valid.signature.slice(1)}` })).toBe(false);
    expect(verifyProof(envelope, { ...valid, payloadDigest: 'c'.repeat(64) })).toBe(false);
  });

  it('rejects unknown keys and keys provisioned for another tenant', () => {
    const pair = makeKey();
    const publicKeyPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const proof = signProof(pair.privateKey);
    const unknownKeyVerifier = createIntegrityEd25519ProofVerifierV1({
      trustedKeys: [trustedKey('different-key', publicKeyPem)],
    });
    const wrongTenantVerifier = createIntegrityEd25519ProofVerifierV1({
      trustedKeys: [trustedKey('signer-key-01', publicKeyPem, { orgId: 'other-org', projectId: tenant.projectId })],
    });

    expect(unknownKeyVerifier(envelope, proof)).toBe(false);
    expect(wrongTenantVerifier(envelope, proof)).toBe(false);
  });

  it('rejects signatures outside the trusted key validity interval', () => {
    const pair = makeKey();
    const publicKeyPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const verifyProof = createIntegrityEd25519ProofVerifierV1({
      trustedKeys: [{
        ...trustedKey('signer-key-01', publicKeyPem),
        validUntil: '2027-01-01T12:00:00.000Z',
      }],
    });

    expect(verifyProof(envelope, signProof(pair.privateKey))).toBe(false);
  });

  it('rejects unsupported algorithms and non-canonical signatures', () => {
    const pair = makeKey();
    const publicKeyPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const verifyProof = createIntegrityEd25519ProofVerifierV1({
      trustedKeys: [trustedKey('signer-key-01', publicKeyPem)],
    });
    const valid = signProof(pair.privateKey);

    expect(verifyProof(envelope, { ...valid, algorithm: 'Ed448' })).toBe(false);
    expect(verifyProof(envelope, { ...valid, signature: 'not-a-signature' })).toBe(false);
  });

  it('rejects empty, duplicate, malformed, or non-Ed25519 trust configuration', () => {
    const pair = makeKey();
    const publicKeyPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const key = trustedKey('signer-key-01', publicKeyPem);

    expect(() => createIntegrityEd25519ProofVerifierV1({ trustedKeys: [] })).toThrow();
    expect(() => createIntegrityEd25519ProofVerifierV1({ trustedKeys: [key, key] })).toThrow();
    expect(() => createIntegrityEd25519ProofVerifierV1({
      trustedKeys: [{ ...key, publicKeyPem: 'not a public key' }],
    })).toThrow();
  });
});
