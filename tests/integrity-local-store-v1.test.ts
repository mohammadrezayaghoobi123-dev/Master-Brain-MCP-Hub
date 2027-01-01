import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { integrityPayloadDigestV1 } from '../src/lib/integrity-canonical-v1.js';
import {
  createSqliteIntegrityLocalStoreV1,
  integrityAuthorizationEvidenceDigestV1,
  type AuthorizationEvidenceClaimsV1,
  type AuthorizationEvidenceV1,
  type IntegrityTransitionEnvelopeV1,
  type SignerProofV1,
  type WitnessReceiptV1,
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
const tenant = { orgId: 'org-local-test', projectId: 'project-local-test' };
const genesis = { sequence: 0, digest: 'genesis' };
const databases: TestDatabase[] = [];
const stores: Array<{ close(): void }> = [];
const evidenceClaims: AuthorizationEvidenceClaimsV1 = {
  evidenceType: 'BACKEND_POSITIVE_RECEIPT',
  backendOperationId: 'local-store-test-operation',
  claims: { operationId: 'local-store-test-operation', receiptId: 'local-store-test-receipt' },
};
const authorizationEvidence: AuthorizationEvidenceV1 = {
  ...evidenceClaims,
  evidenceDigest: integrityAuthorizationEvidenceDigestV1(evidenceClaims),
};

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const db of databases.splice(0)) db.close();
});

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

function envelope(overrides: Partial<IntegrityTransitionEnvelopeV1> = {}): IntegrityTransitionEnvelopeV1 {
  return {
    protocol: 'master-brain-integrity-v1',
    tenant,
    transitionId: 'transition-0001',
    transitionType: 'CLAIM_RESERVED',
    previous: genesis,
    next: { sequence: 1, digest: 'next-checkpoint' },
    payloadDigest: 'a'.repeat(64),
    evidenceDigest: authorizationEvidence.evidenceDigest,
    ...overrides,
  };
}

function proofFor(value: IntegrityTransitionEnvelopeV1): SignerProofV1 {
  return {
    protocol: 'master-brain-integrity-v1',
    transitionId: value.transitionId,
    envelopeDigest: integrityPayloadDigestV1(value),
    payloadDigest: value.payloadDigest,
    signerKeyId: 'test-key-1',
    algorithm: 'Ed25519',
    signature: 'test-signature',
    issuedAt: '2026-12-31T00:00:00.000Z',
  };
}

function receiptFor(value: IntegrityTransitionEnvelopeV1): WitnessReceiptV1 {
  return {
    protocol: 'master-brain-integrity-v1',
    tenant: value.tenant,
    transitionId: value.transitionId,
    envelopeDigest: integrityPayloadDigestV1(value),
    payloadDigest: value.payloadDigest,
    previous: value.previous,
    next: value.next,
    outcome: 'COMMITTED',
    witnessId: 'hostile-test-witness',
    committedAt: '2026-12-31T00:00:01.000Z',
    authentication: 'test-authentication',
  };
}

describe('SQLite IntegrityLocalStoreV1', () => {
  it('initializes a local-only tenant checkpoint without claiming external verification', () => {
    const { store } = createStore();
    expect(store.readCommittedSnapshot()).toEqual({
      integrityMode: 'LOCAL_ONLY',
      tenant,
      checkpoint: genesis,
    });
  });

  it('persists PREPARED intent across reopen and makes same-ID replay idempotent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-integrity-local-'));
    const path = join(dir, 'integrity.sqlite');
    try {
      const firstDb = new Database(path);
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
      const first = createSqliteIntegrityLocalStoreV1(firstDb, tenant, genesis);
      const intent = envelope();
      const prepared = first.prepareTransition(intent, authorizationEvidence);
      expect(prepared.state).toBe('PREPARED');
      first.close();
      firstDb.close();

      const reopenedDb = new Database(path);
      const reopened = createSqliteIntegrityLocalStoreV1(reopenedDb, tenant, genesis);
      try {
        expect(reopened.readUnresolvedTransition()).toEqual(prepared);
        expect(reopened.prepareTransition(intent, authorizationEvidence)).toEqual(prepared);
        expect(() => reopened.prepareTransition(envelope({ payloadDigest: 'c'.repeat(64) }), authorizationEvidence))
          .toThrow(/transition ID.*different|different.*transition ID/i);
      } finally {
        reopened.close();
        reopenedDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces the unresolved-transition fence across independent SQLite connections', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-integrity-race-'));
    const path = join(dir, 'integrity.sqlite');
    let firstDb: TestDatabase | null = null;
    let secondDb: TestDatabase | null = null;
    let first: ReturnType<typeof createSqliteIntegrityLocalStoreV1> | null = null;
    let second: ReturnType<typeof createSqliteIntegrityLocalStoreV1> | null = null;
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
      secondDb = new Database(path);
      second = createSqliteIntegrityLocalStoreV1(secondDb, tenant, genesis);

      first.prepareTransition(envelope(), authorizationEvidence);
      expect(() => second.prepareTransition(envelope({
        transitionId: 'transition-0002',
        next: { sequence: 1, digest: 'other-next' },
      }), authorizationEvidence)).toThrow(/unresolved transition/i);
    } finally {
      first?.close();
      second?.close();
      firstDb?.close();
      secondDb?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects stale predecessors and non-consecutive checkpoints', () => {
    const { store } = createStore();
    expect(() => store.prepareTransition(envelope({
      previous: { sequence: 9, digest: 'stale' },
      next: { sequence: 10, digest: 'future' },
    }), authorizationEvidence)).toThrow(/predecessor checkpoint/i);
    expect(() => store.prepareTransition(envelope({
      next: { sequence: 2, digest: 'gap' },
    }), authorizationEvidence)).toThrow(/next sequence/i);
  });

  it('stages only a signer proof bound to the exact prepared envelope', () => {
    const { store } = createStore();
    const intent = envelope();
    store.prepareTransition(intent, authorizationEvidence);
    const mismatched = { ...proofFor(intent), envelopeDigest: 'f'.repeat(64) };
    expect(() => store.stageAuthorizedTransition(intent, mismatched)).toThrow(/proof.*envelope|envelope.*proof/i);
    expect(store.readUnresolvedTransition()?.state).toBe('PREPARED');

    const staged = store.stageAuthorizedTransition(intent, proofFor(intent));
    expect(staged.state).toBe('PENDING');
    expect(staged.signerProof).toEqual(proofFor(intent));
    expect(store.readPendingTransition()).toEqual(staged);
    expect(store.stageAuthorizedTransition(intent, proofFor(intent))).toEqual(staged);
    expect(() => store.stageAuthorizedTransition(intent, {
      ...proofFor(intent),
      signature: 'different-signature',
    })).toThrow(/cannot change signer proof/i);
  });

  it('promotes only an exact witness receipt and advances the checkpoint atomically', () => {
    const { db, store } = createStore();
    const intent = envelope();
    store.prepareTransition(intent, authorizationEvidence);
    store.stageAuthorizedTransition(intent, proofFor(intent));
    const committed = store.promotePendingTransition(intent.transitionId, receiptFor(intent));

    expect(committed.state).toBe('COMMITTED');
    expect(store.readCommittedSnapshot().checkpoint).toEqual(intent.next);
    expect(store.readPendingTransition()).toBeNull();
    expect(store.promotePendingTransition(intent.transitionId, receiptFor(intent))).toEqual(committed);
    expect(() => db.prepare(
      'UPDATE integrity_local_events SET receipt_json = ? WHERE transition_id = ?'
    ).run('{}', intent.transitionId)).toThrow(/append-only/i);
    expect(() => db.prepare(
      'DELETE FROM integrity_local_events WHERE transition_id = ?'
    ).run(intent.transitionId)).toThrow(/append-only/i);
  });

  it('persists PENDING proof evidence across process-style reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-integrity-pending-'));
    const path = join(dir, 'integrity.sqlite');
    try {
      const firstDb = new Database(path);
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
      const first = createSqliteIntegrityLocalStoreV1(firstDb, tenant, genesis);
      const intent = envelope();
      first.prepareTransition(intent, authorizationEvidence);
      const pending = first.stageAuthorizedTransition(intent, proofFor(intent));
      first.close();
      firstDb.close();

      const reopenedDb = new Database(path);
      const reopened = createSqliteIntegrityLocalStoreV1(reopenedDb, tenant, genesis);
      try {
        expect(reopened.readPendingTransition()).toEqual(pending);
      } finally {
        reopened.close();
        reopenedDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retains PENDING and the prior checkpoint when a receipt does not match', () => {
    const { store } = createStore();
    const intent = envelope();
    store.prepareTransition(intent, authorizationEvidence);
    store.stageAuthorizedTransition(intent, proofFor(intent));
    const badReceipt = { ...receiptFor(intent), payloadDigest: 'd'.repeat(64) };

    expect(() => store.promotePendingTransition(intent.transitionId, badReceipt)).toThrow(/receipt/i);
    expect(store.readPendingTransition()?.state).toBe('PENDING');
    expect(store.readCommittedSnapshot().checkpoint).toEqual(genesis);
  });

  it('rolls back event, checkpoint, and state promotion together on local failure', () => {
    const { db, store } = createStore();
    const intent = envelope();
    store.prepareTransition(intent, authorizationEvidence);
    store.stageAuthorizedTransition(intent, proofFor(intent));
    db.exec(`CREATE TRIGGER reject_integrity_event BEFORE INSERT ON integrity_local_events
      BEGIN SELECT RAISE(ABORT, 'injected event failure'); END;`);

    expect(() => store.promotePendingTransition(intent.transitionId, receiptFor(intent)))
      .toThrow(/injected event failure/);
    expect(store.readPendingTransition()?.state).toBe('PENDING');
    expect(store.readCommittedSnapshot().checkpoint).toEqual(genesis);
  });

  it('records definitive rejection without moving the committed checkpoint', () => {
    const { store } = createStore();
    const intent = envelope();
    store.prepareTransition(intent, authorizationEvidence);
    const rejected = store.recordDefinitiveRejection(intent.transitionId, {
      authority: 'SIGNER',
      transitionId: intent.transitionId,
      envelopeDigest: integrityPayloadDigestV1(intent),
      payloadDigest: intent.payloadDigest,
      code: 'POLICY_DENIED',
      definitive: true,
    });

    expect(rejected.state).toBe('REJECTED');
    expect(store.readUnresolvedTransition()).toBeNull();
    expect(store.readCommittedSnapshot().checkpoint).toEqual(genesis);
  });

  it('requires rejection authority to match the PREPARED or PENDING phase', () => {
    const { store } = createStore();
    const intent = envelope();
    store.prepareTransition(intent, authorizationEvidence);
    const signerRejection = {
      authority: 'SIGNER' as const,
      transitionId: intent.transitionId,
      envelopeDigest: integrityPayloadDigestV1(intent),
      payloadDigest: intent.payloadDigest,
      code: 'POLICY_DENIED',
      definitive: true as const,
    };
    expect(() => store.recordDefinitiveRejection(intent.transitionId, {
      ...signerRejection,
      authority: 'WITNESS',
    })).toThrow(/PREPARED.*signer rejection/i);

    store.stageAuthorizedTransition(intent, proofFor(intent));
    expect(() => store.recordDefinitiveRejection(intent.transitionId, signerRejection))
      .toThrow(/PENDING.*witness/i);
    const witnessRejection = { ...signerRejection, authority: 'WITNESS' as const };
    expect(store.recordDefinitiveRejection(intent.transitionId, witnessRejection).state).toBe('REJECTED');
  });

  it('refuses integrity initialization before authenticated DedupStore tenant binding', () => {
    const db = new Database(':memory:');
    databases.push(db);
    expect(() => createSqliteIntegrityLocalStoreV1(db, tenant, genesis))
      .toThrow(/authenticated dedup_scope binding is required/i);
  });

  it('rejects transition types outside the closed v1 taxonomy', () => {
    const { store } = createStore();
    expect(() => store.prepareTransition(envelope({
      transitionType: 'UNSUPPORTED_TRANSITION' as IntegrityTransitionEnvelopeV1['transitionType'],
    }), authorizationEvidence)).toThrow(/unsupported transition type/i);
  });

  it('prevents direct mutation of immutable transition envelope fields', () => {
    const { db, store } = createStore();
    const intent = envelope();
    store.prepareTransition(intent, authorizationEvidence);

    expect(() => db.prepare(
      'UPDATE integrity_local_transitions SET canonical_envelope = ? WHERE transition_id = ?'
    ).run('{}', intent.transitionId)).toThrow(/immutable/i);
  });

  it('prevents deletion of transition journal records', () => {
    const { db, store } = createStore();
    const intent = envelope();
    store.prepareTransition(intent, authorizationEvidence);

    expect(() => db.prepare(
      'DELETE FROM integrity_local_transitions WHERE transition_id = ?'
    ).run(intent.transitionId)).toThrow(/append-only/i);
  });

  it('rejects illegal direct state transitions that bypass signer and witness phases', () => {
    const { db, store } = createStore();
    const intent = envelope();
    store.prepareTransition(intent, authorizationEvidence);

    expect(() => db.prepare(
      "UPDATE integrity_local_transitions SET state = 'COMMITTED' WHERE transition_id = ?"
    ).run(intent.transitionId)).toThrow(/invalid integrity transition state change/i);
  });

  it('rejects checkpoint advancement without a matching pending transition and event', () => {
    const { db } = createStore();

    expect(() => db.prepare(
      'UPDATE integrity_local_scope SET committed_sequence = ?, committed_digest = ?, updated_at = ? WHERE singleton = 1'
    ).run(1, 'forged-checkpoint', Date.now())).toThrow(/checkpoint advancement requires a matching pending event/i);
  });

  it('refuses a different tenant when reopening the same local database', () => {
    const dir = mkdtempSync(join(tmpdir(), 'master-brain-integrity-tenant-'));
    const path = join(dir, 'integrity.sqlite');
    try {
      const firstDb = new Database(path);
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
      const first = createSqliteIntegrityLocalStoreV1(firstDb, tenant, genesis);
      first.close();
      firstDb.close();

      const otherDb = new Database(path);
      try {
        expect(() => createSqliteIntegrityLocalStoreV1(
          otherDb,
          { orgId: 'org-other', projectId: tenant.projectId },
          genesis
        )).toThrow(/tenant identity mismatch/i);
      } finally {
        otherDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('SQLite IntegrityLocalStoreV1 rollback failure containment', () => {
  it('refuses further database access when rollback fails after a transaction error', () => {
    const db = new Database(':memory:');
    databases.push(db);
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

    let failRollback = false;
    let databaseCalls = 0;
    const guardedDb = {
      exec(sql: string): void {
        databaseCalls += 1;
        if (failRollback && sql.trim().toUpperCase() === 'ROLLBACK') {
          throw new Error('injected rollback failure');
        }
        db.exec(sql);
      },
      prepare(sql: string): TestStatement {
        databaseCalls += 1;
        return db.prepare(sql);
      },
    };
    const store = createSqliteIntegrityLocalStoreV1(guardedDb, tenant, genesis);
    stores.push(store);
    db.exec(`CREATE TRIGGER reject_integrity_transition BEFORE INSERT ON integrity_local_transitions
      BEGIN SELECT RAISE(ABORT, 'injected transition failure'); END;`);
    failRollback = true;

    expect(() => store.prepareTransition(envelope(), authorizationEvidence)).toThrow(/injected transition failure/);
    const callsAfterRollbackFailure = databaseCalls;
    const poisonedOperations: Array<() => unknown> = [
      () => store.readCommittedSnapshot(),
      () => store.prepareTransition(envelope(), authorizationEvidence),
      () => store.stageAuthorizedTransition(envelope(), proofFor(envelope())),
      () => store.promotePendingTransition('transition-0001', receiptFor(envelope())),
      () => store.recordDefinitiveRejection('transition-0001', {} as never),
      () => store.readUnresolvedTransition(),
      () => store.readPendingTransition(),
    ];

    for (const operation of poisonedOperations) {
      expect(operation).toThrow(/poisoned.*rollback/i);
    }
    expect(databaseCalls).toBe(callsAfterRollbackFailure);
  });
});
