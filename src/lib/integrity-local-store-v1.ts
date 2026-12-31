import {
  canonicalizeIntegrityPayloadV1,
  integrityPayloadDigestV1,
} from './integrity-canonical-v1.js';

export interface TenantScopeV1 {
  orgId: string;
  projectId: string;
}

export interface CheckpointV1 {
  sequence: number;
  digest: string;
}

export type IntegrityTransitionTypeV1 =
  | 'TENANT_ADMITTED'
  | 'CLAIM_RESERVED'
  | 'UNKNOWN_QUARANTINED'
  | 'CLAIM_RELEASED'
  | 'UNKNOWN_REVERTED'
  | 'ENTRY_COMMITTED'
  | 'UNKNOWN_RECONCILED_NOT_STORED'
  | 'UNKNOWN_RECONCILED_STORED'
  | 'EXPIRED_BATCH_PURGED'
  | 'OPERATOR_STORED_RESOLUTION'
  | 'SCHEMA_UPGRADED';

const INTEGRITY_TRANSITION_TYPES_V1 = new Set<IntegrityTransitionTypeV1>([
  'TENANT_ADMITTED',
  'CLAIM_RESERVED',
  'UNKNOWN_QUARANTINED',
  'CLAIM_RELEASED',
  'UNKNOWN_REVERTED',
  'ENTRY_COMMITTED',
  'UNKNOWN_RECONCILED_NOT_STORED',
  'UNKNOWN_RECONCILED_STORED',
  'EXPIRED_BATCH_PURGED',
  'OPERATOR_STORED_RESOLUTION',
  'SCHEMA_UPGRADED',
]);

export type AuthorizationEvidenceTypeV1 =
  | 'OWNER_PROOF'
  | 'BACKEND_POSITIVE_RECEIPT'
  | 'BACKEND_TERMINALIZATION_FENCE'
  | 'OPERATOR_APPROVAL'
  | 'MAINTENANCE_BATCH'
  | 'SCHEMA_MIGRATION';

export interface AuthorizationEvidenceClaimsV1 {
  evidenceType: AuthorizationEvidenceTypeV1;
  backendOperationId?: string;
  claims: Record<string, unknown>;
}
export interface AuthorizationEvidenceV1 extends AuthorizationEvidenceClaimsV1 {
  evidenceDigest: string;
}
export function integrityAuthorizationEvidenceDigestV1(evidence: AuthorizationEvidenceClaimsV1): string {
  return integrityPayloadDigestV1({
    evidenceType: evidence.evidenceType,
    ...(evidence.backendOperationId === undefined ? {} : { backendOperationId: evidence.backendOperationId }),
    claims: evidence.claims,
  });
}
export interface IntegrityTransitionEnvelopeV1 {
  protocol: 'master-brain-integrity-v1';
  tenant: TenantScopeV1;
  transitionId: string;
  transitionType: IntegrityTransitionTypeV1;
  previous: CheckpointV1;
  next: CheckpointV1;
  payloadDigest: string;
  evidenceDigest: string;
}

export interface SignerProofV1 {
  protocol: 'master-brain-integrity-v1';
  transitionId: string;
  envelopeDigest: string;
  payloadDigest: string;
  signerKeyId: string;
  algorithm: string;
  signature: string;
  issuedAt: string;
}

export interface WitnessReceiptV1 {
  protocol: 'master-brain-integrity-v1';
  tenant: TenantScopeV1;
  transitionId: string;
  envelopeDigest: string;
  payloadDigest: string;
  previous: CheckpointV1;
  next: CheckpointV1;
  outcome: 'COMMITTED';
  witnessId: string;
  committedAt: string;
  authentication: string;
}

export interface DefinitiveRejectionV1 {
  authority: 'SIGNER' | 'WITNESS';
  transitionId: string;
  envelopeDigest: string;
  payloadDigest: string;
  code: string;
  definitive: true;
}

export type IntegrityTransitionLookupV1 =
  | { state: 'ABSENT' }
  | { state: 'COMMITTED'; receipt: WitnessReceiptV1 }
  | { state: 'REJECTED'; rejection: DefinitiveRejectionV1 };

export type IntegrityLocalTransitionStateV1 =
  | 'PREPARED'
  | 'PENDING'
  | 'COMMITTED'
  | 'REJECTED';

export interface IntegrityLocalTransitionRecordV1 {
  state: IntegrityLocalTransitionStateV1;
  envelope: IntegrityTransitionEnvelopeV1;
  canonicalEnvelope: string;
  envelopeDigest: string;
  signerProof: SignerProofV1 | null;
  witnessReceipt: WitnessReceiptV1 | null;
  rejection: DefinitiveRejectionV1 | null;
  authorizationEvidence: AuthorizationEvidenceV1;
}

export interface IntegrityLocalSnapshotV1 {
  integrityMode: 'LOCAL_ONLY';
  tenant: TenantScopeV1;
  checkpoint: CheckpointV1;
}

interface SqliteRunResult {
  changes: number;
}

interface SqliteStatement {
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): SqliteRunResult;
}

export interface IntegritySqliteDatabaseV1 {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
}

export interface IntegrityLocalStoreV1 {
  readCommittedSnapshot(): IntegrityLocalSnapshotV1;
  prepareTransition(envelope: IntegrityTransitionEnvelopeV1, authorizationEvidence: AuthorizationEvidenceV1): IntegrityLocalTransitionRecordV1;
  /** Caller must cryptographically authenticate the signer proof before staging it. */
  stageAuthorizedTransition(
    envelope: IntegrityTransitionEnvelopeV1,
    proof: SignerProofV1
  ): IntegrityLocalTransitionRecordV1;
  /** Caller must authenticate the witness receipt before local promotion. */
  promotePendingTransition(
    transitionId: string,
    receipt: WitnessReceiptV1
  ): IntegrityLocalTransitionRecordV1;
  /** Caller must authenticate that the authority's rejection is definitive and proves no advance. */
  recordDefinitiveRejection(
    transitionId: string,
    rejection: DefinitiveRejectionV1
  ): IntegrityLocalTransitionRecordV1;
  readUnresolvedTransition(): IntegrityLocalTransitionRecordV1 | null;
  readPendingTransition(): IntegrityLocalTransitionRecordV1 | null;
  close(): void;
}

interface ScopeRow {
  org_id: string;
  project_id: string;
  committed_sequence: number;
  committed_digest: string;
}

interface TransitionRow {
  transition_id: string;
  state: IntegrityLocalTransitionStateV1;
  canonical_envelope: string;
  envelope_digest: string;
  signer_proof_json: string | null;
  witness_receipt_json: string | null;
  rejection_json: string | null;
  authorization_evidence_json: string | null;
  authorization_evidence_digest: string | null;
}

function requireString(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`[IntegrityLocalStoreV1] ${label} must be a non-empty string`);
  }
}

function validateTenant(tenant: TenantScopeV1): TenantScopeV1 {
  requireString(tenant?.orgId, 'tenant.orgId');
  requireString(tenant?.projectId, 'tenant.projectId');
  return { orgId: tenant.orgId, projectId: tenant.projectId };
}

function validateCheckpoint(checkpoint: CheckpointV1, label: string): void {
  if (!Number.isSafeInteger(checkpoint?.sequence) || checkpoint.sequence < 0) {
    throw new TypeError(`[IntegrityLocalStoreV1] ${label}.sequence must be a non-negative safe integer`);
  }
  requireString(checkpoint?.digest, `${label}.digest`);
}

function sameCheckpoint(left: CheckpointV1, right: CheckpointV1): boolean {
  return left.sequence === right.sequence && left.digest === right.digest;
}
function validateAuthorizationEvidence(evidence: AuthorizationEvidenceV1, envelope: IntegrityTransitionEnvelopeV1): { canonicalEvidence: string; evidenceDigest: string } {
  if (!evidence || ![
    'OWNER_PROOF',
    'BACKEND_POSITIVE_RECEIPT',
    'BACKEND_TERMINALIZATION_FENCE',
    'OPERATOR_APPROVAL',
    'MAINTENANCE_BATCH',
    'SCHEMA_MIGRATION',
  ].includes(evidence.evidenceType)) {
    throw new TypeError('[IntegrityLocalStoreV1] unsupported authorization evidence type');
  }
  if (evidence.backendOperationId !== undefined) {
    requireString(evidence.backendOperationId, 'authorizationEvidence.backendOperationId');
  }
  if (!evidence.claims || typeof evidence.claims !== 'object' || Array.isArray(evidence.claims)) {
    throw new TypeError('[IntegrityLocalStoreV1] authorizationEvidence.claims must be an object');
  }
  const claims: AuthorizationEvidenceClaimsV1 = {
    evidenceType: evidence.evidenceType,
    ...(evidence.backendOperationId === undefined ? {} : { backendOperationId: evidence.backendOperationId }),
    claims: evidence.claims,
  };
  const evidenceDigest = integrityAuthorizationEvidenceDigestV1(claims);
  if (evidence.evidenceDigest !== evidenceDigest || envelope.evidenceDigest !== evidenceDigest) {
    throw new Error('[IntegrityLocalStoreV1] authorization evidence digest does not match evidence claims and envelope');
  }
  const canonicalEvidence = canonicalizeIntegrityPayloadV1({ ...claims, evidenceDigest });
  if (canonicalizeIntegrityPayloadV1(evidence) !== canonicalEvidence) {
    throw new Error('[IntegrityLocalStoreV1] authorization evidence contains unsupported fields');
  }
  return { canonicalEvidence, evidenceDigest };
}

function parseJson<T>(value: string | null): T | null {
  return value === null ? null : JSON.parse(value) as T;
}

class SqliteIntegrityLocalStoreV1 implements IntegrityLocalStoreV1 {
  private closed = false;
  private poisoned = false;
  private readonly tenant: TenantScopeV1;
  private readonly db: IntegritySqliteDatabaseV1;

  constructor(
    db: IntegritySqliteDatabaseV1,
    tenant: TenantScopeV1,
    initialCheckpoint: CheckpointV1
  ) {
    this.db = db;
    this.tenant = validateTenant(tenant);
    validateCheckpoint(initialCheckpoint, 'initialCheckpoint');
    this.initialize(initialCheckpoint);
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('[IntegrityLocalStoreV1] store is closed');
    if (this.poisoned) {
      throw new Error('[IntegrityLocalStoreV1] store is poisoned after rollback failure; discard and reopen the database connection');
    }
  }

  private transaction<T>(work: () => T): T {
    this.assertOpen();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // The connection state is unknown; fail closed and preserve the original failure.
        this.poisoned = true;
      }
      throw error;
    }
  }

  private initialize(initialCheckpoint: CheckpointV1): void {
    this.transaction(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS integrity_local_scope (
          singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
          org_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          committed_sequence INTEGER NOT NULL CHECK(committed_sequence >= 0),
          committed_digest TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS integrity_local_transitions (
          transition_id TEXT PRIMARY KEY,
          org_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          transition_type TEXT NOT NULL,
          previous_sequence INTEGER NOT NULL,
          previous_digest TEXT NOT NULL,
          next_sequence INTEGER NOT NULL,
          next_digest TEXT NOT NULL,
          payload_digest TEXT NOT NULL,
          canonical_envelope TEXT NOT NULL,
          envelope_digest TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('PREPARED', 'PENDING', 'COMMITTED', 'REJECTED')),
          signer_proof_json TEXT,
          witness_receipt_json TEXT,
          rejection_json TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_integrity_one_unresolved_per_tenant
          ON integrity_local_transitions(org_id, project_id)
          WHERE state IN ('PREPARED', 'PENDING');
        CREATE TABLE IF NOT EXISTS integrity_local_authorization_evidence (
          transition_id TEXT PRIMARY KEY,
          org_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          evidence_digest TEXT NOT NULL,
          evidence_json TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE TRIGGER IF NOT EXISTS protect_integrity_local_authorization_evidence_insert
          BEFORE INSERT ON integrity_local_authorization_evidence
          WHEN NOT EXISTS (
            SELECT 1 FROM integrity_local_transitions t
            WHERE t.transition_id = NEW.transition_id AND t.org_id = NEW.org_id
              AND t.project_id = NEW.project_id AND t.state = 'PREPARED'
              AND NOT EXISTS (SELECT 1 FROM integrity_local_authorization_evidence a WHERE a.transition_id = NEW.transition_id)
          )
          BEGIN SELECT RAISE(ABORT, 'authorization evidence requires a new matching PREPARED transition'); END;
        CREATE TRIGGER IF NOT EXISTS protect_integrity_local_authorization_evidence_update
          BEFORE UPDATE ON integrity_local_authorization_evidence
          BEGIN SELECT RAISE(ABORT, 'authorization evidence is append-only'); END;
        CREATE TRIGGER IF NOT EXISTS protect_integrity_local_authorization_evidence_delete
          BEFORE DELETE ON integrity_local_authorization_evidence
          BEGIN SELECT RAISE(ABORT, 'authorization evidence is append-only'); END;
        CREATE TABLE IF NOT EXISTS integrity_local_events (
          transition_id TEXT PRIMARY KEY,
          org_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          envelope_digest TEXT NOT NULL,
          receipt_json TEXT NOT NULL,
          committed_at TEXT NOT NULL
        );
        CREATE TRIGGER IF NOT EXISTS protect_integrity_local_events_update
          BEFORE UPDATE ON integrity_local_events
          BEGIN SELECT RAISE(ABORT, 'integrity local events are append-only'); END;
        CREATE TRIGGER IF NOT EXISTS protect_integrity_local_events_delete
          BEFORE DELETE ON integrity_local_events
          BEGIN SELECT RAISE(ABORT, 'integrity local events are append-only'); END;
        CREATE TRIGGER IF NOT EXISTS protect_integrity_local_events_insert
          BEFORE INSERT ON integrity_local_events
          WHEN NOT EXISTS (
            SELECT 1 FROM integrity_local_transitions t
            WHERE t.transition_id = NEW.transition_id
              AND t.org_id = NEW.org_id
              AND t.project_id = NEW.project_id
              AND t.envelope_digest = NEW.envelope_digest
              AND t.state = 'PENDING'
              AND t.signer_proof_json IS NOT NULL
          )
          BEGIN SELECT RAISE(ABORT, 'integrity event requires a matching authorized pending transition'); END;
        CREATE TRIGGER IF NOT EXISTS protect_integrity_local_transitions_update
          BEFORE UPDATE ON integrity_local_transitions
          WHEN OLD.transition_id IS NOT NEW.transition_id
            OR OLD.org_id IS NOT NEW.org_id
            OR OLD.project_id IS NOT NEW.project_id
            OR OLD.transition_type IS NOT NEW.transition_type
            OR OLD.previous_sequence IS NOT NEW.previous_sequence
            OR OLD.previous_digest IS NOT NEW.previous_digest
            OR OLD.next_sequence IS NOT NEW.next_sequence
            OR OLD.next_digest IS NOT NEW.next_digest
            OR OLD.payload_digest IS NOT NEW.payload_digest
            OR OLD.canonical_envelope IS NOT NEW.canonical_envelope
            OR OLD.envelope_digest IS NOT NEW.envelope_digest
            OR OLD.created_at IS NOT NEW.created_at
            OR NOT EXISTS (
              SELECT 1 FROM integrity_local_authorization_evidence a
              WHERE a.transition_id = OLD.transition_id
                AND a.org_id = OLD.org_id
                AND a.project_id = OLD.project_id
            )
            OR NOT (
              (
                OLD.state = 'PREPARED'
                AND NEW.state = 'PENDING'
                AND OLD.signer_proof_json IS NULL
                AND NEW.signer_proof_json IS NOT NULL
                AND OLD.witness_receipt_json IS NULL
                AND NEW.witness_receipt_json IS NULL
                AND OLD.rejection_json IS NULL
                AND NEW.rejection_json IS NULL
              )
              OR (
                OLD.state = 'PREPARED'
                AND NEW.state = 'REJECTED'
                AND OLD.signer_proof_json IS NULL
                AND NEW.signer_proof_json IS NULL
                AND OLD.witness_receipt_json IS NULL
                AND NEW.witness_receipt_json IS NULL
                AND OLD.rejection_json IS NULL
                AND NEW.rejection_json IS NOT NULL
              )
              OR (
                OLD.state = 'PENDING'
                AND NEW.state = 'COMMITTED'
                AND OLD.signer_proof_json IS NOT NULL
                AND NEW.signer_proof_json IS OLD.signer_proof_json
                AND OLD.witness_receipt_json IS NULL
                AND NEW.witness_receipt_json IS NOT NULL
                AND OLD.rejection_json IS NULL
                AND NEW.rejection_json IS NULL
              )
              OR (
                OLD.state = 'PENDING'
                AND NEW.state = 'REJECTED'
                AND OLD.signer_proof_json IS NOT NULL
                AND NEW.signer_proof_json IS OLD.signer_proof_json
                AND OLD.witness_receipt_json IS NULL
                AND NEW.witness_receipt_json IS NULL
                AND OLD.rejection_json IS NULL
                AND NEW.rejection_json IS NOT NULL
              )
            )
          BEGIN SELECT RAISE(ABORT, 'invalid integrity transition state change or immutable field mutation'); END;
        CREATE TRIGGER IF NOT EXISTS protect_integrity_local_transitions_delete
          BEFORE DELETE ON integrity_local_transitions
          BEGIN SELECT RAISE(ABORT, 'integrity transition journal is append-only'); END;
        CREATE TRIGGER IF NOT EXISTS protect_integrity_local_scope_update
          BEFORE UPDATE ON integrity_local_scope
          WHEN OLD.org_id IS NOT NEW.org_id
            OR OLD.project_id IS NOT NEW.project_id
            OR (
              (OLD.committed_sequence IS NOT NEW.committed_sequence
                OR OLD.committed_digest IS NOT NEW.committed_digest)
              AND NOT EXISTS (
                SELECT 1
                FROM integrity_local_events e
                JOIN integrity_local_transitions t ON t.transition_id = e.transition_id
                WHERE e.org_id = OLD.org_id
                  AND e.project_id = OLD.project_id
                  AND e.envelope_digest = t.envelope_digest
                  AND t.org_id = OLD.org_id
                  AND t.project_id = OLD.project_id
                  AND t.state = 'PENDING'
                  AND t.signer_proof_json IS NOT NULL
                  AND t.previous_sequence = OLD.committed_sequence
                  AND t.previous_digest = OLD.committed_digest
                  AND t.next_sequence = NEW.committed_sequence
                  AND t.next_digest = NEW.committed_digest
              )
            )
          BEGIN SELECT RAISE(ABORT, 'checkpoint advancement requires a matching pending event'); END;
        CREATE TRIGGER IF NOT EXISTS protect_integrity_local_scope_delete
          BEFORE DELETE ON integrity_local_scope
          BEGIN SELECT RAISE(ABORT, 'integrity local scope is append-only'); END;
      `);

      const bindingTable = this.db.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'dedup_scope'"
      ).get();
      if (!bindingTable) {
        throw new Error('[IntegrityLocalStoreV1] authenticated dedup_scope binding is required before integrity initialization');
      }
      const binding = this.db.prepare(
        'SELECT org_id, project_id FROM dedup_scope WHERE singleton = 1'
      ).get() as { org_id: string; project_id: string } | undefined;
      if (!binding || binding.org_id !== this.tenant.orgId || binding.project_id !== this.tenant.projectId) {
        throw new Error('[IntegrityLocalStoreV1] authenticated dedup_scope tenant identity mismatch');
      }

      const existing = this.db.prepare(
        'SELECT org_id, project_id, committed_sequence, committed_digest FROM integrity_local_scope WHERE singleton = 1'
      ).get() as ScopeRow | undefined;
      if (existing) {
        if (existing.org_id !== this.tenant.orgId || existing.project_id !== this.tenant.projectId) {
          throw new Error('[IntegrityLocalStoreV1] tenant identity mismatch; refusing to reuse local integrity state');
        }
        return;
      }

      this.db.prepare(
        'INSERT INTO integrity_local_scope(singleton, org_id, project_id, committed_sequence, committed_digest, created_at, updated_at) VALUES(1, ?, ?, ?, ?, ?, ?)'
      ).run(
        this.tenant.orgId,
        this.tenant.projectId,
        initialCheckpoint.sequence,
        initialCheckpoint.digest,
        Date.now(),
        Date.now()
      );
    });
  }

  private validateEnvelope(envelope: IntegrityTransitionEnvelopeV1): {
    canonicalEnvelope: string;
    envelopeDigest: string;
  } {
    if (envelope?.protocol !== 'master-brain-integrity-v1') {
      throw new TypeError('[IntegrityLocalStoreV1] unsupported transition protocol');
    }
    const scope = validateTenant(envelope.tenant);
    if (scope.orgId !== this.tenant.orgId || scope.projectId !== this.tenant.projectId) {
      throw new Error('[IntegrityLocalStoreV1] transition tenant does not match local scope');
    }
    requireString(envelope.transitionId, 'transitionId');
    requireString(envelope.transitionType, 'transitionType');
    if (!INTEGRITY_TRANSITION_TYPES_V1.has(envelope.transitionType)) {
      throw new TypeError('[IntegrityLocalStoreV1] unsupported transition type');
    }
    validateCheckpoint(envelope.previous, 'previous');
    validateCheckpoint(envelope.next, 'next');
    requireString(envelope.payloadDigest, 'payloadDigest');
    requireString(envelope.evidenceDigest, 'evidenceDigest');
    if (envelope.next.sequence !== envelope.previous.sequence + 1) {
      throw new Error('[IntegrityLocalStoreV1] next sequence must be exactly predecessor + 1');
    }
    const canonicalEnvelope = canonicalizeIntegrityPayloadV1(envelope);
    return {
      canonicalEnvelope,
      envelopeDigest: integrityPayloadDigestV1(envelope),
    };
  }

  private getScope(): ScopeRow {
    const row = this.db.prepare(
      'SELECT org_id, project_id, committed_sequence, committed_digest FROM integrity_local_scope WHERE singleton = 1'
    ).get() as ScopeRow | undefined;
    if (!row || row.org_id !== this.tenant.orgId || row.project_id !== this.tenant.projectId) {
      throw new Error('[IntegrityLocalStoreV1] local tenant scope is missing or mismatched');
    }
    return row;
  }

  private getTransition(transitionId: string): TransitionRow | undefined {
    return this.db.prepare(
      'SELECT t.transition_id, t.state, t.canonical_envelope, t.envelope_digest, t.signer_proof_json, t.witness_receipt_json, t.rejection_json, a.evidence_json AS authorization_evidence_json, a.evidence_digest AS authorization_evidence_digest FROM integrity_local_transitions t LEFT JOIN integrity_local_authorization_evidence a ON a.transition_id = t.transition_id AND a.org_id = t.org_id AND a.project_id = t.project_id WHERE t.transition_id = ? AND t.org_id = ? AND t.project_id = ?'
    ).get(transitionId, this.tenant.orgId, this.tenant.projectId) as TransitionRow | undefined;
  }

  private mapTransition(row: TransitionRow): IntegrityLocalTransitionRecordV1 {
    const envelope = JSON.parse(row.canonical_envelope) as IntegrityTransitionEnvelopeV1;
    if (!row.authorization_evidence_json || !row.authorization_evidence_digest) {
      throw new Error('[IntegrityLocalStoreV1] transition is missing persisted authorization evidence; refusing legacy recovery');
    }
    const authorizationEvidence = JSON.parse(row.authorization_evidence_json) as AuthorizationEvidenceV1;
    const validated = validateAuthorizationEvidence(authorizationEvidence, envelope);
    if (validated.canonicalEvidence !== row.authorization_evidence_json || validated.evidenceDigest !== row.authorization_evidence_digest) {
      throw new Error('[IntegrityLocalStoreV1] persisted authorization evidence failed integrity validation');
    }
    return {
      state: row.state, envelope, canonicalEnvelope: row.canonical_envelope, envelopeDigest: row.envelope_digest,
      signerProof: parseJson<SignerProofV1>(row.signer_proof_json),
      witnessReceipt: parseJson<WitnessReceiptV1>(row.witness_receipt_json),
      rejection: parseJson<DefinitiveRejectionV1>(row.rejection_json), authorizationEvidence,
    };
  }

  readCommittedSnapshot(): IntegrityLocalSnapshotV1 {
    this.assertOpen();
    const row = this.getScope();
    return {
      integrityMode: 'LOCAL_ONLY',
      tenant: { ...this.tenant },
      checkpoint: { sequence: row.committed_sequence, digest: row.committed_digest },
    };
  }

  prepareTransition(envelope: IntegrityTransitionEnvelopeV1, authorizationEvidence: AuthorizationEvidenceV1): IntegrityLocalTransitionRecordV1 {
    this.assertOpen();
    const { canonicalEnvelope, envelopeDigest } = this.validateEnvelope(envelope);
    const { canonicalEvidence, evidenceDigest } = validateAuthorizationEvidence(authorizationEvidence, envelope);
    return this.transaction(() => {
      const existing = this.getTransition(envelope.transitionId);
      if (existing) {
        if (existing.canonical_envelope !== canonicalEnvelope || existing.envelope_digest !== envelopeDigest) {
          throw new Error('[IntegrityLocalStoreV1] transition ID reused with a different canonical envelope');
        }
        if (existing.authorization_evidence_json !== canonicalEvidence || existing.authorization_evidence_digest !== evidenceDigest) {
          throw new Error('[IntegrityLocalStoreV1] transition ID reused with different authorization evidence');
        }
        return this.mapTransition(existing);
      }

      const scope = this.getScope();
      const current = { sequence: scope.committed_sequence, digest: scope.committed_digest };
      if (!sameCheckpoint(current, envelope.previous)) {
        throw new Error('[IntegrityLocalStoreV1] predecessor checkpoint does not match committed local checkpoint');
      }

      const unresolved = this.db.prepare(
        "SELECT transition_id FROM integrity_local_transitions WHERE org_id = ? AND project_id = ? AND state IN ('PREPARED', 'PENDING') LIMIT 1"
      ).get(this.tenant.orgId, this.tenant.projectId) as { transition_id: string } | undefined;
      if (unresolved) {
        throw new Error('[IntegrityLocalStoreV1] unresolved transition already exists for tenant checkpoint');
      }

      const now = Date.now();
      this.db.prepare(
        'INSERT INTO integrity_local_transitions(transition_id, org_id, project_id, transition_type, previous_sequence, previous_digest, next_sequence, next_digest, payload_digest, canonical_envelope, envelope_digest, state, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, \'PREPARED\', ?, ?)'
      ).run(
        envelope.transitionId,
        this.tenant.orgId,
        this.tenant.projectId,
        envelope.transitionType,
        envelope.previous.sequence,
        envelope.previous.digest,
        envelope.next.sequence,
        envelope.next.digest,
        envelope.payloadDigest,
        canonicalEnvelope,
        envelopeDigest,
        now,
        now
      );
      this.db.prepare(
        'INSERT INTO integrity_local_authorization_evidence(transition_id, org_id, project_id, evidence_digest, evidence_json, created_at) VALUES(?, ?, ?, ?, ?, ?)'
      ).run(envelope.transitionId, this.tenant.orgId, this.tenant.projectId, evidenceDigest, canonicalEvidence, now);
      const inserted = this.getTransition(envelope.transitionId);
      if (!inserted) throw new Error('[IntegrityLocalStoreV1] PREPARED intent and authorization evidence were not observable');
      return this.mapTransition(inserted);
    });
  }

  stageAuthorizedTransition(
    envelope: IntegrityTransitionEnvelopeV1,
    proof: SignerProofV1
  ): IntegrityLocalTransitionRecordV1 {
    this.assertOpen();
    const { canonicalEnvelope, envelopeDigest } = this.validateEnvelope(envelope);
    if (
      proof?.protocol !== 'master-brain-integrity-v1' ||
      proof.transitionId !== envelope.transitionId ||
      proof.envelopeDigest !== envelopeDigest ||
      proof.payloadDigest !== envelope.payloadDigest
    ) {
      throw new Error('[IntegrityLocalStoreV1] signer proof is not bound to the exact envelope');
    }
    requireString(proof.signerKeyId, 'proof.signerKeyId');
    requireString(proof.algorithm, 'proof.algorithm');
    requireString(proof.signature, 'proof.signature');
    requireString(proof.issuedAt, 'proof.issuedAt');
    const proofJson = canonicalizeIntegrityPayloadV1(proof);

    return this.transaction(() => {
      const row = this.getTransition(envelope.transitionId);
      if (!row || row.canonical_envelope !== canonicalEnvelope || row.envelope_digest !== envelopeDigest) {
        throw new Error('[IntegrityLocalStoreV1] signer proof has no matching PREPARED intent');
      }
      if (row.state === 'PENDING') {
        if (row.signer_proof_json !== proofJson) {
          throw new Error('[IntegrityLocalStoreV1] PENDING transition cannot change signer proof');
        }
        return this.mapTransition(row);
      }
      if (row.state !== 'PREPARED') {
        throw new Error('[IntegrityLocalStoreV1] only PREPARED transitions can be staged');
      }
      this.db.prepare(
        "UPDATE integrity_local_transitions SET state = 'PENDING', signer_proof_json = ?, updated_at = ? WHERE transition_id = ? AND state = 'PREPARED'"
      ).run(proofJson, Date.now(), envelope.transitionId);
      const updated = this.getTransition(envelope.transitionId);
      if (!updated || updated.state !== 'PENDING') {
        throw new Error('[IntegrityLocalStoreV1] authorized PENDING stage was not observable');
      }
      return this.mapTransition(updated);
    });
  }

  promotePendingTransition(
    transitionId: string,
    receipt: WitnessReceiptV1
  ): IntegrityLocalTransitionRecordV1 {
    this.assertOpen();
    requireString(transitionId, 'transitionId');
    requireString(receipt?.witnessId, 'receipt.witnessId');
    requireString(receipt?.committedAt, 'receipt.committedAt');
    requireString(receipt?.authentication, 'receipt.authentication');
    const receiptJson = canonicalizeIntegrityPayloadV1(receipt);

    return this.transaction(() => {
      const row = this.getTransition(transitionId);
      if (!row) throw new Error('[IntegrityLocalStoreV1] pending transition was not found');
      const envelope = JSON.parse(row.canonical_envelope) as IntegrityTransitionEnvelopeV1;
      const expected = {
        protocol: 'master-brain-integrity-v1',
        tenant: this.tenant,
        transitionId,
        envelopeDigest: row.envelope_digest,
        payloadDigest: envelope.payloadDigest,
        previous: envelope.previous,
        next: envelope.next,
        outcome: 'COMMITTED',
      };
      const actual = {
        protocol: receipt.protocol,
        tenant: receipt.tenant,
        transitionId: receipt.transitionId,
        envelopeDigest: receipt.envelopeDigest,
        payloadDigest: receipt.payloadDigest,
        previous: receipt.previous,
        next: receipt.next,
        outcome: receipt.outcome,
      };
      if (canonicalizeIntegrityPayloadV1(actual) !== canonicalizeIntegrityPayloadV1(expected)) {
        throw new Error('[IntegrityLocalStoreV1] witness receipt does not match the exact pending envelope');
      }

      if (row.state === 'COMMITTED') {
        if (row.witness_receipt_json !== receiptJson) {
          throw new Error('[IntegrityLocalStoreV1] committed transition receipt cannot be replaced');
        }
        return this.mapTransition(row);
      }
      if (row.state !== 'PENDING' || !row.signer_proof_json) {
        throw new Error('[IntegrityLocalStoreV1] only authorized PENDING transitions can be promoted');
      }

      const scope = this.getScope();
      const current = { sequence: scope.committed_sequence, digest: scope.committed_digest };
      if (!sameCheckpoint(current, envelope.previous)) {
        throw new Error('[IntegrityLocalStoreV1] local checkpoint changed before pending promotion');
      }

      this.db.prepare(
        'INSERT INTO integrity_local_events(transition_id, org_id, project_id, envelope_digest, receipt_json, committed_at) VALUES(?, ?, ?, ?, ?, ?)'
      ).run(
        transitionId,
        this.tenant.orgId,
        this.tenant.projectId,
        row.envelope_digest,
        receiptJson,
        receipt.committedAt
      );
      this.db.prepare(
        'UPDATE integrity_local_scope SET committed_sequence = ?, committed_digest = ?, updated_at = ? WHERE singleton = 1 AND org_id = ? AND project_id = ?'
      ).run(
        envelope.next.sequence,
        envelope.next.digest,
        Date.now(),
        this.tenant.orgId,
        this.tenant.projectId
      );
      this.db.prepare(
        "UPDATE integrity_local_transitions SET state = 'COMMITTED', witness_receipt_json = ?, updated_at = ? WHERE transition_id = ? AND state = 'PENDING'"
      ).run(receiptJson, Date.now(), transitionId);
      const committed = this.getTransition(transitionId);
      if (!committed || committed.state !== 'COMMITTED') {
        throw new Error('[IntegrityLocalStoreV1] local COMMITTED promotion was not observable');
      }
      return this.mapTransition(committed);
    });
  }

  recordDefinitiveRejection(
    transitionId: string,
    rejection: DefinitiveRejectionV1
  ): IntegrityLocalTransitionRecordV1 {
    this.assertOpen();
    requireString(transitionId, 'transitionId');
    requireString(rejection?.code, 'rejection.code');
    if (
      rejection.definitive !== true ||
      rejection.transitionId !== transitionId ||
      (rejection.authority !== 'SIGNER' && rejection.authority !== 'WITNESS')
    ) {
      throw new Error('[IntegrityLocalStoreV1] rejection is not a definitive transition-bound outcome');
    }
    const rejectionJson = canonicalizeIntegrityPayloadV1(rejection);

    return this.transaction(() => {
      const row = this.getTransition(transitionId);
      if (!row) throw new Error('[IntegrityLocalStoreV1] rejected transition was not found');
      if (
        rejection.envelopeDigest !== row.envelope_digest ||
        rejection.payloadDigest !== (JSON.parse(row.canonical_envelope) as IntegrityTransitionEnvelopeV1).payloadDigest
      ) {
        throw new Error('[IntegrityLocalStoreV1] rejection does not match the exact transition envelope');
      }
      if (row.state === 'REJECTED') {
        if (row.rejection_json !== rejectionJson) {
          throw new Error('[IntegrityLocalStoreV1] definitive rejection cannot be replaced');
        }
        return this.mapTransition(row);
      }
      if (row.state !== 'PREPARED' && row.state !== 'PENDING') {
        throw new Error('[IntegrityLocalStoreV1] only unresolved transitions can be rejected');
      }
      if (row.state === 'PREPARED' && rejection.authority !== 'SIGNER') {
        throw new Error('[IntegrityLocalStoreV1] PREPARED transitions require a definitive signer rejection');
      }
      if (row.state === 'PENDING' && rejection.authority !== 'WITNESS') {
        throw new Error('[IntegrityLocalStoreV1] PENDING transitions require a definitive witness no-advance rejection');
      }
      this.db.prepare(
        "UPDATE integrity_local_transitions SET state = 'REJECTED', rejection_json = ?, updated_at = ? WHERE transition_id = ? AND state IN ('PREPARED', 'PENDING')"
      ).run(rejectionJson, Date.now(), transitionId);
      const rejected = this.getTransition(transitionId);
      if (!rejected || rejected.state !== 'REJECTED') {
        throw new Error('[IntegrityLocalStoreV1] definitive rejection was not observable');
      }
      return this.mapTransition(rejected);
    });
  }

  readUnresolvedTransition(): IntegrityLocalTransitionRecordV1 | null {
    this.assertOpen();
    const selected = this.db.prepare(
      "SELECT transition_id FROM integrity_local_transitions WHERE org_id = ? AND project_id = ? AND state IN ('PREPARED', 'PENDING') ORDER BY created_at ASC LIMIT 1"
    ).get(this.tenant.orgId, this.tenant.projectId) as { transition_id: string } | undefined;
    if (!selected) return null;
    const row = this.getTransition(selected.transition_id);
    if (!row) throw new Error('[IntegrityLocalStoreV1] unresolved transition disappeared during read');
    return this.mapTransition(row);
  }

  readPendingTransition(): IntegrityLocalTransitionRecordV1 | null {
    this.assertOpen();
    const selected = this.db.prepare(
      "SELECT transition_id FROM integrity_local_transitions WHERE org_id = ? AND project_id = ? AND state = 'PENDING' ORDER BY created_at ASC LIMIT 1"
    ).get(this.tenant.orgId, this.tenant.projectId) as { transition_id: string } | undefined;
    if (!selected) return null;
    const row = this.getTransition(selected.transition_id);
    if (!row) throw new Error('[IntegrityLocalStoreV1] pending transition disappeared during read');
    return this.mapTransition(row);
  }

  close(): void {
    this.closed = true;
  }
}

/**
 * Creates a tenant-scoped SQLite persistence adapter. The caller must obtain
 * and validate the authenticated tenant identity before constructing it.
 * The database handle is caller-owned; close() closes this adapter, not db.
 */
export function createSqliteIntegrityLocalStoreV1(
  db: IntegritySqliteDatabaseV1,
  tenant: TenantScopeV1,
  initialCheckpoint: CheckpointV1
): IntegrityLocalStoreV1 {
  return new SqliteIntegrityLocalStoreV1(db, tenant, initialCheckpoint);
}
