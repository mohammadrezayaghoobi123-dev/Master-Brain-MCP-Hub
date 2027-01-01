import { createPublicKey, verify as verifySignature, type KeyObject } from 'node:crypto';
import {
  canonicalizeIntegrityPayloadV1,
  integrityPayloadDigestV1,
} from './integrity-canonical-v1.js';
import type {
  IntegrityTransitionEnvelopeV1,
  SignerProofV1,
  TenantScopeV1,
} from './integrity-local-store-v1.js';

export interface IntegrityEd25519TrustedKeyV1 {
  keyId: string;
  tenant: TenantScopeV1;
  publicKeyPem: string;
  validFrom: string;
  validUntil: string;
}

export interface IntegrityEd25519ProofVerifierOptionsV1 {
  trustedKeys: readonly IntegrityEd25519TrustedKeyV1[];
}

interface ParsedTrustedKeyV1 {
  keyId: string;
  orgId: string;
  projectId: string;
  validFromMs: number;
  validUntilMs: number;
  publicKey: KeyObject;
}

const SIGNER_PROOF_DOMAIN_V1 = 'master-brain-integrity-signer-proof-v1' as const;

function requiredString(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`[IntegrityEd25519ProofVerifierV1] ${label} must be a non-empty string`);
  }
}

function parseCanonicalTimestamp(value: string, label: string): number {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString() !== value) {
    throw new TypeError(`[IntegrityEd25519ProofVerifierV1] ${label} must be a canonical UTC ISO-8601 timestamp`);
  }
  return timestamp;
}

function parseTrustedKey(key: IntegrityEd25519TrustedKeyV1): ParsedTrustedKeyV1 {
  requiredString(key?.keyId, 'trusted key id');
  requiredString(key?.tenant?.orgId, 'trusted key tenant.orgId');
  requiredString(key?.tenant?.projectId, 'trusted key tenant.projectId');
  requiredString(key?.publicKeyPem, 'trusted key publicKeyPem');
  const validFromMs = parseCanonicalTimestamp(key.validFrom, 'trusted key validFrom');
  const validUntilMs = parseCanonicalTimestamp(key.validUntil, 'trusted key validUntil');
  if (validFromMs >= validUntilMs) {
    throw new TypeError('[IntegrityEd25519ProofVerifierV1] trusted key validity interval must be non-empty');
  }

  const publicKey = createPublicKey(key.publicKeyPem);
  if (publicKey.type !== 'public' || publicKey.asymmetricKeyType !== 'ed25519') {
    throw new TypeError('[IntegrityEd25519ProofVerifierV1] trusted key must be an Ed25519 public key');
  }

  return {
    keyId: key.keyId,
    orgId: key.tenant.orgId,
    projectId: key.tenant.projectId,
    validFromMs,
    validUntilMs,
    publicKey,
  };
}

function signerProofSigningPayload(
  envelope: IntegrityTransitionEnvelopeV1,
  proof: SignerProofV1
): string {
  return canonicalizeIntegrityPayloadV1({
    domain: SIGNER_PROOF_DOMAIN_V1,
    protocol: proof.protocol,
    tenant: envelope.tenant,
    transitionId: proof.transitionId,
    envelopeDigest: proof.envelopeDigest,
    payloadDigest: proof.payloadDigest,
    signerKeyId: proof.signerKeyId,
    algorithm: proof.algorithm,
    issuedAt: proof.issuedAt,
  });
}

function decodeCanonicalEd25519Signature(value: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]{86}$/.test(value)) return null;
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.length !== 64 || decoded.toString('base64url') !== value) return null;
  return decoded;
}

/**
 * Builds a fail-closed Ed25519 proof verifier.
 *
 * Trust is explicitly tenant-scoped and time-bounded. No key is discovered from
 * an authority response, and no key is trusted merely because its key ID is
 * present in a proof. The caller must supply its independently provisioned
 * public-key trust set.
 */
export function createIntegrityEd25519ProofVerifierV1(
  options: IntegrityEd25519ProofVerifierOptionsV1
): (envelope: IntegrityTransitionEnvelopeV1, proof: SignerProofV1) => boolean {
  if (!options || !Array.isArray(options.trustedKeys) || options.trustedKeys.length === 0) {
    throw new TypeError('[IntegrityEd25519ProofVerifierV1] at least one independently trusted key is required');
  }

  const trustedKeys = new Map<string, ParsedTrustedKeyV1>();
  for (const candidate of options.trustedKeys) {
    const parsed = parseTrustedKey(candidate);
    if (trustedKeys.has(parsed.keyId)) {
      throw new TypeError('[IntegrityEd25519ProofVerifierV1] duplicate trusted key id');
    }
    trustedKeys.set(parsed.keyId, parsed);
  }

  return (envelope, proof): boolean => {
    try {
      if (
        !envelope ||
        !proof ||
        proof.protocol !== 'master-brain-integrity-v1' ||
        proof.algorithm !== 'Ed25519' ||
        proof.transitionId !== envelope.transitionId ||
        proof.payloadDigest !== envelope.payloadDigest ||
        proof.envelopeDigest !== integrityPayloadDigestV1(envelope) ||
        typeof proof.signerKeyId !== 'string' ||
        typeof proof.signature !== 'string'
      ) {
        return false;
      }

      requiredString(proof.signerKeyId, 'proof signerKeyId');
      const issuedAtMs = parseCanonicalTimestamp(proof.issuedAt, 'proof issuedAt');
      const trustedKey = trustedKeys.get(proof.signerKeyId);
      if (!trustedKey) return false;
      if (
        trustedKey.orgId !== envelope.tenant.orgId ||
        trustedKey.projectId !== envelope.tenant.projectId ||
        issuedAtMs < trustedKey.validFromMs ||
        issuedAtMs >= trustedKey.validUntilMs
      ) {
        return false;
      }

      const signature = decodeCanonicalEd25519Signature(proof.signature);
      if (!signature) return false;

      const message = Buffer.from(signerProofSigningPayload(envelope, proof), 'utf8');
      return verifySignature(null, message, trustedKey.publicKey, signature);
    } catch {
      return false;
    }
  };
}
