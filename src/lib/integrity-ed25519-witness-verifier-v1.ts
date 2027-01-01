import { createPublicKey, verify as verifySignature, type KeyObject } from 'node:crypto';
import { canonicalizeIntegrityPayloadV1, integrityPayloadDigestV1 } from './integrity-canonical-v1.js';
import type {
  CheckpointV1,
  DefinitiveRejectionV1,
  IntegrityTransitionEnvelopeV1,
  IntegrityTransitionLookupV1,
  TenantScopeV1,
  WitnessReceiptV1,
} from './integrity-local-store-v1.js';

export type IntegrityWitnessResponseTypeV1 =
  | 'CHECKPOINT'
  | 'RECEIPT'
  | 'TRANSITION_LOOKUP'
  | 'REJECTION';

export interface IntegrityWitnessSignedResponseV1<T> {
  protocol: 'master-brain-integrity-v1';
  responseType: IntegrityWitnessResponseTypeV1;
  tenant: TenantScopeV1;
  witnessId: string;
  keyId: string;
  algorithm: 'Ed25519';
  issuedAt: string;
  payloadDigest: string;
  payload: T;
  signature: string;
  /** Required only for lookup responses, including authenticated ABSENT results. */
  transitionId?: string;
}

export interface IntegrityEd25519WitnessTrustedKeyV1 {
  keyId: string;
  witnessId: string;
  tenant: TenantScopeV1;
  publicKeyPem: string;
  validFrom: string;
  validUntil: string;
}

export interface IntegrityEd25519WitnessVerifierOptionsV1 {
  trustedKeys: readonly IntegrityEd25519WitnessTrustedKeyV1[];
}

interface ParsedTrustedKeyV1 {
  keyId: string;
  witnessId: string;
  orgId: string;
  projectId: string;
  validFromMs: number;
  validUntilMs: number;
  publicKey: KeyObject;
}

export interface IntegrityEd25519WitnessResponseVerifierV1 {
  verifyCheckpoint(
    tenant: TenantScopeV1,
    response: IntegrityWitnessSignedResponseV1<CheckpointV1>
  ): boolean;
  verifyReceipt(
    envelope: IntegrityTransitionEnvelopeV1,
    response: IntegrityWitnessSignedResponseV1<WitnessReceiptV1>
  ): boolean;
  verifyTransitionLookup(
    tenant: TenantScopeV1,
    transitionId: string,
    response: IntegrityWitnessSignedResponseV1<IntegrityTransitionLookupV1>
  ): boolean;
  verifyRejection(
    envelope: IntegrityTransitionEnvelopeV1,
    response: IntegrityWitnessSignedResponseV1<DefinitiveRejectionV1>
  ): boolean;
}

const WITNESS_RESPONSE_DOMAIN_V1 = 'master-brain-integrity-witness-response-v1' as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasExactKeys(value: unknown, expected: readonly string[]): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index]);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function parseCanonicalTimestamp(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return null;
  return new Date(timestamp).toISOString() === value ? timestamp : null;
}

function decodeCanonicalSignature(value: unknown): Buffer | null {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(value)) return null;
  const decoded = Buffer.from(value, 'base64url');
  return decoded.length === 64 && decoded.toString('base64url') === value ? decoded : null;
}

function sameTenant(left: TenantScopeV1, right: TenantScopeV1): boolean {
  return left?.orgId === right?.orgId && left?.projectId === right?.projectId;
}

function validCheckpoint(value: unknown): value is CheckpointV1 {
  return hasExactKeys(value, ['sequence', 'digest'])
    && Number.isSafeInteger(value.sequence)
    && (value.sequence as number) >= 0
    && isNonEmptyString(value.digest);
}

function validReceiptForEnvelope(
  value: unknown,
  envelope: IntegrityTransitionEnvelopeV1,
  witnessId: string
): value is WitnessReceiptV1 {
  if (!hasExactKeys(value, [
    'protocol', 'tenant', 'transitionId', 'envelopeDigest', 'payloadDigest',
    'previous', 'next', 'outcome', 'witnessId', 'committedAt', 'authentication',
  ])) return false;
  return value.protocol === 'master-brain-integrity-v1'
    && isRecord(value.tenant)
    && value.tenant.orgId === envelope.tenant.orgId
    && value.tenant.projectId === envelope.tenant.projectId
    && value.transitionId === envelope.transitionId
    && value.envelopeDigest === integrityPayloadDigestV1(envelope)
    && value.payloadDigest === envelope.payloadDigest
    && validCheckpoint(value.previous)
    && value.previous.sequence === envelope.previous.sequence
    && value.previous.digest === envelope.previous.digest
    && validCheckpoint(value.next)
    && value.next.sequence === envelope.next.sequence
    && value.next.digest === envelope.next.digest
    && value.outcome === 'COMMITTED'
    && value.witnessId === witnessId
    && parseCanonicalTimestamp(value.committedAt) !== null
    && isNonEmptyString(value.authentication);
}

function validRejectionForEnvelope(
  value: unknown,
  envelope: IntegrityTransitionEnvelopeV1
): value is DefinitiveRejectionV1 {
  return hasExactKeys(value, [
    'authority', 'transitionId', 'envelopeDigest', 'payloadDigest', 'code', 'definitive',
  ])
    && value.authority === 'WITNESS'
    && value.transitionId === envelope.transitionId
    && value.envelopeDigest === integrityPayloadDigestV1(envelope)
    && value.payloadDigest === envelope.payloadDigest
    && isNonEmptyString(value.code)
    && value.definitive === true;
}

function parseTrustedKey(candidate: IntegrityEd25519WitnessTrustedKeyV1): ParsedTrustedKeyV1 {
  if (!candidate || !isNonEmptyString(candidate.keyId)
    || !isNonEmptyString(candidate.witnessId)
    || !isNonEmptyString(candidate.tenant?.orgId)
    || !isNonEmptyString(candidate.tenant?.projectId)
    || !isNonEmptyString(candidate.publicKeyPem)) {
    throw new TypeError('[IntegrityEd25519WitnessVerifierV1] malformed trusted key configuration');
  }
  const validFromMs = parseCanonicalTimestamp(candidate.validFrom);
  const validUntilMs = parseCanonicalTimestamp(candidate.validUntil);
  if (validFromMs === null || validUntilMs === null || validFromMs >= validUntilMs) {
    throw new TypeError('[IntegrityEd25519WitnessVerifierV1] invalid trusted key validity interval');
  }
  const publicKey = createPublicKey(candidate.publicKeyPem);
  if (publicKey.type !== 'public' || publicKey.asymmetricKeyType !== 'ed25519') {
    throw new TypeError('[IntegrityEd25519WitnessVerifierV1] trusted key must be an Ed25519 public key');
  }
  return {
    keyId: candidate.keyId,
    witnessId: candidate.witnessId,
    orgId: candidate.tenant.orgId,
    projectId: candidate.tenant.projectId,
    validFromMs,
    validUntilMs,
    publicKey,
  };
}

/** Canonical, domain-separated bytes that a witness signs for every response. */
export function integrityWitnessSigningPayloadV1<T>(
  response: Omit<IntegrityWitnessSignedResponseV1<T>, 'signature'>
): string {
  return canonicalizeIntegrityPayloadV1({
    domain: WITNESS_RESPONSE_DOMAIN_V1,
    protocol: response.protocol,
    responseType: response.responseType,
    tenant: response.tenant,
    witnessId: response.witnessId,
    keyId: response.keyId,
    algorithm: response.algorithm,
    issuedAt: response.issuedAt,
    payloadDigest: response.payloadDigest,
    transitionId: response.transitionId ?? null,
  });
}

/**
 * Builds fail-closed verifiers for signed witness responses. Public keys must
 * be provisioned independently and scoped to one witness and one tenant.
 * Authority-supplied keys and unsigned response bodies are never trusted.
 */
export function createIntegrityEd25519WitnessResponseVerifierV1(
  options: IntegrityEd25519WitnessVerifierOptionsV1
): IntegrityEd25519WitnessResponseVerifierV1 {
  if (!options || !Array.isArray(options.trustedKeys) || options.trustedKeys.length === 0) {
    throw new TypeError('[IntegrityEd25519WitnessVerifierV1] at least one independently trusted key is required');
  }

  const trustedKeys = new Map<string, ParsedTrustedKeyV1>();
  for (const candidate of options.trustedKeys) {
    const parsed = parseTrustedKey(candidate);
    if (trustedKeys.has(parsed.keyId)) {
      throw new TypeError('[IntegrityEd25519WitnessVerifierV1] duplicate trusted key id');
    }
    trustedKeys.set(parsed.keyId, parsed);
  }

  const verifyCommon = <T>(
    expectedType: IntegrityWitnessResponseTypeV1,
    tenant: TenantScopeV1,
    response: IntegrityWitnessSignedResponseV1<T>,
    expectedTransitionId?: string
  ): boolean => {
    try {
      const responseKeys = [
        'protocol', 'responseType', 'tenant', 'witnessId', 'keyId',
        'algorithm', 'issuedAt', 'payloadDigest', 'payload', 'signature',
        ...(response?.transitionId === undefined ? [] : ['transitionId']),
      ];
      if (!hasExactKeys(response, responseKeys)) return false;
      if (response.protocol !== 'master-brain-integrity-v1'
        || response.responseType !== expectedType
        || response.algorithm !== 'Ed25519'
        || !isRecord(response.tenant)
        || !sameTenant(response.tenant as TenantScopeV1, tenant)
        || !isNonEmptyString(response.witnessId)
        || !isNonEmptyString(response.keyId)
        || !isNonEmptyString(response.payloadDigest)) return false;
      if (expectedType === 'TRANSITION_LOOKUP') {
        if (!isNonEmptyString(expectedTransitionId) || response.transitionId !== expectedTransitionId) return false;
      } else if (response.transitionId !== undefined) return false;

      const issuedAtMs = parseCanonicalTimestamp(response.issuedAt);
      if (issuedAtMs === null || response.payloadDigest !== integrityPayloadDigestV1(response.payload)) return false;
      const trusted = trustedKeys.get(response.keyId);
      if (!trusted
        || trusted.witnessId !== response.witnessId
        || trusted.orgId !== tenant.orgId
        || trusted.projectId !== tenant.projectId
        || issuedAtMs < trusted.validFromMs
        || issuedAtMs >= trusted.validUntilMs) return false;

      const signature = decodeCanonicalSignature(response.signature);
      if (!signature) return false;
      return verifySignature(
        null,
        Buffer.from(integrityWitnessSigningPayloadV1(response), 'utf8'),
        trusted.publicKey,
        signature
      );
    } catch {
      return false;
    }
  };

  return {
    verifyCheckpoint(tenant, response) {
      return verifyCommon('CHECKPOINT', tenant, response) && validCheckpoint(response.payload);
    },
    verifyReceipt(envelope, response) {
      return verifyCommon('RECEIPT', envelope.tenant, response)
        && validReceiptForEnvelope(response.payload, envelope, response.witnessId);
    },
    verifyTransitionLookup(tenant, transitionId, response) {
      if (!verifyCommon('TRANSITION_LOOKUP', tenant, response, transitionId)) return false;
      const lookup = response.payload;
      if (!isRecord(lookup)) return false;
      if (lookup.state === 'ABSENT') return hasExactKeys(lookup, ['state']);
      if (lookup.state === 'COMMITTED') {
        if (!hasExactKeys(lookup, ['state', 'receipt']) || !isRecord(lookup.receipt)) return false;
        const nestedReceipt = lookup.receipt;
        if (!isRecord(nestedReceipt.tenant)) return false;
        return nestedReceipt.tenant.orgId === tenant.orgId
          && nestedReceipt.tenant.projectId === tenant.projectId
          && nestedReceipt.transitionId === transitionId
          && nestedReceipt.witnessId === response.witnessId
          && nestedReceipt.outcome === 'COMMITTED'
          && isNonEmptyString(nestedReceipt.authentication);
      }
      if (lookup.state === 'REJECTED') {
        if (!hasExactKeys(lookup, ['state', 'rejection']) || !isRecord(lookup.rejection)) return false;
        const nestedRejection = lookup.rejection;
        return nestedRejection.authority === 'WITNESS'
          && nestedRejection.transitionId === transitionId
          && nestedRejection.definitive === true
          && isNonEmptyString(nestedRejection.code);
      }
      return false;
    },
    verifyRejection(envelope, response) {
      return verifyCommon('REJECTION', envelope.tenant, response)
        && validRejectionForEnvelope(response.payload, envelope);
    },
  };
}
