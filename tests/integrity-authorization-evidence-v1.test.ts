import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSqliteIntegrityLocalStoreV1,
  integrityAuthorizationEvidenceDigestV1,
  type AuthorizationEvidenceClaimsV1,
  type AuthorizationEvidenceV1,
  type IntegrityTransitionEnvelopeV1,
} from '../src/lib/integrity-local-store-v1.js';

interface TestStatement {
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): { changes: number };
}
interface TestDatabase {
  exec(sql: string): void;
  prepare(sql: string): TestStatement;
  close(): void;
}

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as new (path: string) => TestDatabase;
const tenant = { orgId: 'org-authorization-evidence-test', projectId: 'project-authorization-evidence-test' };
const genesis = { sequence: 0, digest: 'genesis' };
const databases: TestDatabase[] = [];
const stores: Array<{ close(): void }> = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const db of databases.splice(0)) db.close();
});

const claims: AuthorizationEvidenceClaimsV1 = {
  evidenceType: 'BACKEND_POSITIVE_RECEIPT',
  backendOperationId: 'backend-operation-001',
  claims: {
    operationId: 'backend-operation-001',
    contentHash: 'a'.repeat(64),
    receiptId: 'backend-receipt-001',
  },
};

function evidence(overrides: Partial<AuthorizationEvidenceV1> = {}): AuthorizationEvidenceV1 {
  const evidenceDigest = integrityAuthorizationEvidenceDigestV1(claims);
  return { ...claims, evidenceDigest, ...overrides };
}

function envelope(value: AuthorizationEvidenceV1 = evidence()): IntegrityTransitionEnvelopeV1 {
  return {
    protocol: 'master-brain-integrity-v1',
    tenant,
    transitionId: 'authorization-evidence-transition-001',
    transitionType: 'ENTRY_COMMITTED',
    previous: genesis,
    next: { sequence: 1, digest: 'next-checkpoint' },
    payloadDigest: 'b'.repeat(64),
    evidenceDigest: value.evidenceDigest,
  };
}

function createStore(path = ':memory:') {
  const db = new Database(path);
  db.exec(`
    CREATE TABLE dedup_scope (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
      org_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      bound_at INTEGER NOT NULL
    );
  `);
  db.prepare('INSERT INTO dedup_scope(singleton, org_id, project_id, bound_at) VALUES(1, ?, ?, ?)').run(
    tenant.orgId, tenant.projectId, Date.now()
  );
  databases.push(db);
  const store = createSqliteIntegrityLocalStoreV1(db, tenant, genesis);
  stores.push(store);
  return { db, store };
}

describe('SQLite IntegrityLocalStoreV1 authorization evidence binding', () => {
  it('persists the exact canonical authorization evidence atomically with PREPARED and restores it after reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-authorization-evidence-'));
    const path = join(dir, 'integrity.sqlite');
    let firstDb: TestDatabase | null = null;
    let first: ReturnType<typeof createSqliteIntegrityLocalStoreV1> | null = null;
    try {
      firstDb = new Database(path);
      firstDb.exec(`
        CREATE TABLE dedup_scope (
          singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
          org_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          bound_at INTEGER NOT NULL
        );
      `);
      firstDb.prepare('INSERT INTO dedup_scope(singleton, org_id, project_id, bound_at) VALUES(1, ?, ?, ?)').run(
        tenant.orgId, tenant.projectId, Date.now()
      );
      first = createSqliteIntegrityLocalStoreV1(firstDb, tenant, genesis);
      const intent = envelope();
      const prepared = first.prepareTransition(intent, evidence());
      expect(prepared.state).toBe('PREPARED');
      expect(prepared.authorizationEvidence).toEqual(evidence());
      first.close();
      firstDb.close();
      first = null;
      firstDb = null;

      const reopenedDb = new Database(path);
      const reopened = createSqliteIntegrityLocalStoreV1(reopenedDb, tenant, genesis);
      try {
        expect(reopened.readUnresolvedTransition()?.authorizationEvidence).toEqual(evidence());
      } finally {
        reopened.close();
        reopenedDb.close();
      }
    } finally {
      first?.close();
      firstDb?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects evidence whose canonical claims digest does not match both evidence and envelope before persisting PREPARED', () => {
    const { db, store } = createStore();
    const invalid = evidence({ evidenceDigest: 'f'.repeat(64) });
    expect(() => store.prepareTransition(envelope(), invalid)).toThrow(/evidence digest/i);
    expect(db.prepare('SELECT COUNT(*) AS count FROM integrity_local_transitions').get()).toEqual({ count: 0 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM integrity_local_authorization_evidence').get()).toEqual({ count: 0 });
  });

  it('rejects changed evidence for a replay of the same transition ID', () => {
    const { store } = createStore();
    const original = evidence();
    store.prepareTransition(envelope(original), original);
    const changedClaims: AuthorizationEvidenceClaimsV1 = {
      ...claims,
      claims: { ...claims.claims, contentHash: 'c'.repeat(64) },
    };
    const changed: AuthorizationEvidenceV1 = {
      ...changedClaims,
      evidenceDigest: integrityAuthorizationEvidenceDigestV1(changedClaims),
    };
    expect(() => store.prepareTransition(envelope(changed), changed)).toThrow(/different canonical envelope|different authorization evidence/i);
  });

  it('protects persisted authorization evidence against update and delete', () => {
    const { db, store } = createStore();
    const intent = envelope();
    store.prepareTransition(intent, evidence());
    expect(() => db.prepare(
      "UPDATE integrity_local_authorization_evidence SET evidence_json = '{}' WHERE transition_id = ?"
    ).run(intent.transitionId)).toThrow(/append-only|immutable/i);
    expect(() => db.prepare(
      'DELETE FROM integrity_local_authorization_evidence WHERE transition_id = ?'
    ).run(intent.transitionId)).toThrow(/append-only|immutable/i);
  });

  it('accepts OWNER_PROOF evidence without a backend operation ID', () => {
    const ownerClaims: AuthorizationEvidenceClaimsV1 = {
      evidenceType: 'OWNER_PROOF',
      claims: { ownerKeyId: 'owner-key-001', challengeId: 'challenge-001' },
    };
    const ownerEvidence: AuthorizationEvidenceV1 = {
      ...ownerClaims,
      evidenceDigest: integrityAuthorizationEvidenceDigestV1(ownerClaims),
    };
    const { store } = createStore();
    const intent = envelope(ownerEvidence);
    expect(store.prepareTransition(intent, ownerEvidence).authorizationEvidence).toEqual(ownerEvidence);
  });

  it('rejects unsupported evidence types even when their claims digest is internally consistent', () => {
    const unsupportedClaims = {
      evidenceType: 'UNRECOGNIZED_EVIDENCE',
      backendOperationId: 'backend-operation-001',
      claims: { operationId: 'backend-operation-001' },
    } as unknown as AuthorizationEvidenceClaimsV1;
    const unsupportedEvidence = {
      ...unsupportedClaims,
      evidenceDigest: integrityAuthorizationEvidenceDigestV1(unsupportedClaims),
    };
    const { store } = createStore();
    expect(() => store.prepareTransition(envelope(unsupportedEvidence), unsupportedEvidence))
      .toThrow(/unsupported authorization evidence type/i);
  });
});
